import unittest
from copy import deepcopy
from unittest.mock import Mock, patch

import main


class ReservationFlowTests(unittest.TestCase):
    def test_concrete_reschedule_uses_authoritative_backend_before_sales_or_handoff(self):
        for mode, information_only in [("site", False), ("whatsapp", False), ("whatsapp", True)]:
            phone = "5562999999751"
            session_id = f"reschedule_{mode}_{information_only}"
            actual_session = f"whatsapp_{phone}" if mode == "whatsapp" else session_id
            main.sessions.pop(actual_session, None)
            result = {"status": "aguardando_autorizacao", "resposta": "Seu pedido está aguardando autorização do Uirá. 🌿", "solicitacaoId": "PR12345678"}
            with self.subTest(mode=mode, info=information_only), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_hydrate_reservation_draft") as hydrate, \
                    patch.object(main, "_save_lead_snapshot") as lead, \
                    patch.object(main, "deepseek_chat") as ai, \
                    patch.object(main, "_vagafogo_request", return_value=result) as request:
                response = main.ask(main.AskRequest(
                    pergunta="Minha reserva é de 30/10/2026 às 09:00, mas quero remarcar para 31/10/2026 às 11h30",
                    telefone=phone, session_id=session_id, mode=mode, information_only=information_only,
                ))
            self.assertEqual(response.resposta, result["resposta"])
            self.assertEqual(response.remarcacao, {"status": "aguardando_autorizacao", "solicitacaoId": "PR12345678"})
            self.assertIsNone(response.handoff)
            self.assertIsNone(response.booking_ui)
            self.assertNotIn("ligue", response.resposta)
            ai.assert_not_called()
            lead.assert_not_called()
            if information_only:
                hydrate.assert_not_called()
            else:
                # Restore an unpaid PIX before deciding whether this really is
                # a paid-reservation reschedule, including after an IA restart.
                hydrate.assert_called_once()
            payload = request.call_args.args[2]
            self.assertEqual(request.call_args.args[:2], ("POST", "/internal/agente/ferramentas/remarcacao"))
            self.assertEqual(payload["telefone"], phone)
            self.assertEqual(payload["sessionId"], actual_session)
            self.assertEqual(payload["canal"], mode)
            self.assertEqual(payload["novaData"], "2026-10-31")
            self.assertEqual(payload["novoHorario"], "11:30")
            main.sessions.pop(actual_session, None)

    def test_reschedule_collection_resumes_with_durable_context_and_only_new_fields(self):
        cases = [
            ("site", "cpf", "529.982.247-25", {"cpf": "52998224725"}),
            ("whatsapp", "codigo", "ABC12345", {"codigo": "ABC12345"}),
            ("site", "novaData", "01/11/2026", {"novaData": "2026-11-01"}),
            ("whatsapp", "novoHorario", "11", {"novoHorario": "11:00"}),
            ("site", "reserva", "Minha reserva atual é de 31/10/2026", {"dataAtual": "2026-10-31"}),
            ("site", "codigo", "7a332f80-17dd-456a-b1f4-1d22ff332789", {"codigo": "7a332f80-17dd-456a-b1f4-1d22ff332789"}),
        ]
        for index, (mode, field, message, expected) in enumerate(cases):
            phone = str(5562999999760 + index)
            sid = f"reschedule_restart_{index}"
            actual_sid = f"whatsapp_{phone}" if mode == "whatsapp" else sid
            main.sessions.pop(actual_sid, None)
            result = {"status": "dados_pendentes", "proximoCampo": "novoHorario", "resposta": "Qual o novo horário desejado?"}
            with self.subTest(field=field), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value=result) as request, \
                    patch.object(main, "deepseek_chat") as ai:
                response = main.ask(main.AskRequest(
                    pergunta=message, telefone=phone, session_id=sid, mode=mode, information_only=mode == "whatsapp",
                    remarcacao_pendente=True,
                    remarcacao_contexto={"status": "dados_pendentes", "proximoCampo": field, "novaData": "2026-11-01"},
                ))
            self.assertEqual(response.resposta, result["resposta"])
            self.assertEqual(response.remarcacao["proximoCampo"], "novoHorario")
            self.assertIsNone(response.handoff)
            ai.assert_not_called()
            payload = request.call_args.args[2]
            for key, value in expected.items():
                self.assertEqual(payload[key], value)
            self.assertNotIn("reservaId", payload)
            main.sessions.pop(actual_sid, None)

    def test_reschedule_statuses_preserve_material_reply_and_never_create_generic_handoff(self):
        for status in ("dados_pendentes", "sem_disponibilidade", "aguardando_autorizacao", "aprovada", "negada", "erro", "exige_atendimento", "inexistente"):
            state = main.SessionState(verified_phone="5562999999770", current_user_message="Quero alterar só o horário da minha reserva")
            result = {"status": status, "resposta": f"Resposta determinística: {status}.", "solicitacaoId": "PR87654321"}
            with self.subTest(status=status), patch.object(main, "_vagafogo_request", return_value=result) as request:
                received = main._execute_agent_tool("solicitar_remarcacao_reserva", {"novoHorario": "11:00"}, state, "session_material", "site")
                response = main._reschedule_response(state, "session_material")
                main._execute_agent_tool("encaminhar_atendimento_humano", {"motivo": "alteracao_reserva"}, state, "session_material", "site")
            self.assertEqual(received, result)
            self.assertEqual(response.resposta, result["resposta"])
            self.assertIsNone(state.handoff_request)
            request.assert_called_once()

    def test_reschedule_tool_rejects_spoofed_identity_and_untrusted_reservation_id(self):
        state = main.SessionState(verified_phone="5562999999771", current_user_message="Quero remarcar minha reserva", contact_name_hint="Cliente")
        args = {"telefone": "5562991150376", "sessionId": "other", "canal": "site", "cpf": "52998224725", "reservaId": "victim", "codigo": "ABC12345", "mensagemCliente": "fake"}
        result = {"status": "dados_pendentes", "resposta": "Qual a nova data?", "proximoCampo": "novaData"}
        with patch.object(main, "_vagafogo_request", return_value=result) as request:
            main._execute_agent_tool("solicitar_remarcacao_reserva", args, state, "safe_session", "whatsapp")
        payload = request.call_args.args[2]
        self.assertEqual(payload["telefone"], "5562999999771")
        self.assertEqual(payload["sessionId"], "safe_session")
        self.assertEqual(payload["canal"], "whatsapp")
        self.assertEqual(payload["mensagemCliente"], state.current_user_message)
        self.assertNotIn("cpf", payload)
        self.assertNotIn("reservaId", payload)

    def test_reschedule_policy_and_other_operations_keep_their_original_routes(self):
        for question in ["Como funciona a remarcação?", "Qual o prazo para remarcar minha reserva?", "Até quantos dias pode alterar o horário da reserva?", "Como poderia remarcar minha reserva?", "Gostaria de saber se pode alterar o horário da reserva", "Se eu precisar mudar a data, como funciona?", "Não quero remarcar minha reserva", "Quero alterar o nome do titular da reserva"]:
            with self.subTest(message=question), patch.object(main, "_vagafogo_request") as request:
                state = main.SessionState(current_user_message=question)
                self.assertFalse(main._message_requests_reschedule(question))
                result = main._execute_agent_tool("solicitar_remarcacao_reserva", {}, state, "policy", "whatsapp")
                self.assertEqual(result["status"], "inexistente")
                self.assertIsNone(state.reschedule_result)
                request.assert_not_called()
        self.assertEqual(main._detect_human_support_reason("Quero cancelar minha reserva"), "cancelamento_reserva")
        self.assertEqual(main._detect_human_support_reason("Preciso alterar o nome do titular da reserva"), "alteracao_reserva")
        self.assertIn("solicitar_remarcacao_reserva", main.WHATSAPP_INFORMATION_TOOLS)

    def test_pending_reschedule_does_not_consume_unrelated_faq_date(self):
        state = main.SessionState(current_mode="site", reschedule_context={"status": "dados_pendentes", "proximoCampo": "novaData"})
        self.assertFalse(main._reschedule_turn_requested("Quanto custa o brunch em 01/11/2026?", state))
        self.assertTrue(main._reschedule_turn_requested("Pode ser 01/11/2026?", state))
        self.assertEqual(main._reschedule_arguments("Minha reserva é 31/10/2026 mas quero remarcar para amanhã", {}, "site")["novaData"],
                         (main.datetime.now(main.ZoneInfo("America/Sao_Paulo")) + main.timedelta(days=1)).date().isoformat())
        today = main.datetime.now(main.ZoneInfo("America/Sao_Paulo"))
        sunday = (today + main.timedelta(days=(6 - today.weekday()) % 7)).date().isoformat()
        self.assertEqual(main._reschedule_arguments("Quero remarcar minha reserva para domingo às 11h", {}, "whatsapp")["novaData"], sunday)

    def test_reschedule_selection_keeps_current_and_requested_dates_separate(self):
        context = {"status": "dados_pendentes", "proximoCampo": "reserva"}
        for mode in ("site", "whatsapp"):
            with self.subTest(mode=mode):
                self.assertEqual(main._reschedule_arguments(
                    "Minha reserva atual é 31/10/2026, quero remarcar para 01/11/2026", context, mode,
                ), {"dataAtual": "2026-10-31", "novaData": "2026-11-01"})
                self.assertEqual(main._reschedule_arguments(
                    "Minha reserva atual é 31/10/2026", context, mode,
                ), {"dataAtual": "2026-10-31"})
                self.assertEqual(main._reschedule_arguments(
                    "Quero remarcar para 01/11/2026", context, mode,
                ), {"novaData": "2026-11-01"})

    def test_legacy_handoff_tool_redirects_date_change_to_reschedule(self):
        state = main.SessionState(verified_phone="5562999999772", current_user_message="Preciso mudar a data da minha reserva para 01/11/2026")
        result = {"status": "dados_pendentes", "proximoCampo": "codigo", "resposta": "Qual o código da sua reserva?"}
        with patch.object(main, "_vagafogo_request", return_value=result) as request:
            actual = main._execute_agent_tool("encaminhar_atendimento_humano", {"motivo": "alteracao_reserva"}, state, "legacy", "whatsapp")
        self.assertEqual(actual, result)
        self.assertIsNone(state.handoff_request)
        self.assertEqual(request.call_args.args[2]["novaData"], "2026-11-01")

    def test_reschedule_failure_and_test_mode_never_claim_a_persisted_change(self):
        for result in ({"status": "aprovada"}, {"status": "inventado", "resposta": "Remarcado!"}, RuntimeError("unavailable")):
            state = main.SessionState(verified_phone="5562999999773", current_user_message="Quero remarcar minha reserva")
            with self.subTest(result=result), patch.object(main, "_vagafogo_request", side_effect=result if isinstance(result, Exception) else None, return_value=result):
                actual = main._execute_agent_tool("solicitar_remarcacao_reserva", {}, state, "failure", "site")
            self.assertEqual(actual["status"], "erro")
            self.assertIn("Nenhuma mudança foi confirmada", actual["resposta"])
            self.assertIsNone(state.handoff_request)
        state = main.SessionState(current_user_message="Quero remarcar minha reserva")
        with patch.object(main, "_vagafogo_request") as request:
            actual = main._execute_agent_tool("solicitar_remarcacao_reserva", {}, state, "test_reschedule", "test")
        request.assert_not_called()
        self.assertIn("simulação", actual["resposta"])

    def test_reschedule_status_poll_uses_pending_lookup_without_repeating_identity(self):
        phone = "5562999999774"
        result = {"status": "aguardando_autorizacao", "resposta": "Seu pedido continua aguardando autorização."}
        with patch.object(main, "_load_operator_context", return_value={}), patch.object(main, "_vagafogo_request", return_value=result) as request:
            response = main.ask(main.AskRequest(pergunta="Alguma novidade da autorização?", telefone=phone, mode="whatsapp", information_only=True, remarcacao_pendente=True, remarcacao_contexto={"status": "aguardando_autorizacao", "solicitacaoId": "PR12345678"}))
        self.assertTrue(request.call_args.args[2]["consultarPendente"])
        self.assertNotIn("codigo", request.call_args.args[2])
        self.assertIsNone(response.handoff)
        self.assertEqual(response.resposta, result["resposta"])
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_reschedule_terminal_context_survives_restart_without_claiming_pending(self):
        for index, status in enumerate(["aprovada", "negada", "exige_atendimento"]):
            phone = str(5562999999750 + index)
            result = {"status": status, "resposta": f"Resultado confirmado: {status}."}
            with self.subTest(status=status), patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value=result) as request, \
                    patch.object(main, "deepseek_chat") as ai:
                response = main.ask(main.AskRequest(pergunta="Alguma novidade da autorização?", telefone=phone,
                    mode="whatsapp", information_only=True, remarcacao_pendente=False,
                    remarcacao_contexto={"status": status, "solicitacaoId": "PR12345678"}))
            self.assertTrue(request.call_args.args[2]["consultarPendente"])
            self.assertEqual(response.resposta, result["resposta"])
            self.assertIsNone(response.handoff)
            ai.assert_not_called()
            main.sessions.pop(f"whatsapp_{phone}", None)

    def test_indirect_whatsapp_questions_are_answered_instead_of_opening_booking_choice(self):
        exact_message = "Gostaria de saber como funciona o ambiente para café da manhã de domingo, se preciso fazer reserva e tudo mais 😁"
        questions = [
            exact_message,
            "Bom dia\n" + exact_message,
            "Queria saber se precisa fazer reserva para o brunch",
            "Queria saber se posso reservar",
            "Gostaria de saber se é preciso fazer reserva para o brunch",
            "Quero saber se vocês podem reservar no balcão",
            "Quero saber como funciona o brunch e se é necessário fazer reserva",
            "Preciso de informações sobre o ambiente e reservas",
            "Brunch para 2 pessoas, como funciona",
            "Me explica como fazer uma reserva",
        ]
        expected = (
            "O Brunch Gastronômico é uma experiência com produtos da fazenda e sabores do Cerrado. "
            "Para o brunch, é necessário reservar e pagar antecipadamente. "
            "Para domingo, consulte as datas, horários e vagas na agenda do site."
        )
        for index, message in enumerate(questions):
            phone = str(5562999999800 + index)
            session_id = f"whatsapp_{phone}"
            main.sessions[session_id] = main.SessionState(messages=[
                {"role": "user", "content": "Olá, bom dia"},
                {"role": "assistant", "content": "Olá! Como posso te ajudar?"},
            ])
            with self.subTest(message=message), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_save_lead_snapshot"), \
                    patch.object(main, "_execute_agent_tool", return_value={"enviadas": 0}), \
                    patch.object(main, "deepseek_chat", return_value=expected) as ai:
                self.assertTrue(main._message_is_direct_question(message))
                self.assertFalse(main._whatsapp_new_booking_intent(message))
                response = main.ask(main.AskRequest(pergunta=message, telefone=phone, mode="whatsapp", information_only=True))
            ai.assert_called_once()
            self.assertEqual(response.resposta, expected)
            self.assertIsNone(response.handoff)
            self.assertIn("listar_experiencias", ai.call_args.kwargs["allowed_tool_names"])
            self.assertTrue(any(item.get("role") == "user" and item.get("content") == message
                                for item in ai.call_args.kwargs["history_messages"]))
            self.assertNotIn("Como prefere seguir", response.resposta)
            main.sessions.pop(session_id, None)

    def test_pending_booking_choice_does_not_swallow_new_information_request(self):
        phone = "5562999999810"
        session_id = f"whatsapp_{phone}"
        main.sessions[session_id] = main.SessionState(messages=[
            {"role": "assistant", "content": main._whatsapp_booking_choice_reply(False)},
        ])
        expected = "O brunch exige reserva e pagamento antecipados; as vagas devem ser consultadas na agenda."
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "_execute_agent_tool", return_value={"enviadas": 0}), \
                patch.object(main, "deepseek_chat", return_value=expected) as ai:
            response = main.ask(main.AskRequest(
                pergunta="Gostaria de saber como funciona o brunch e se preciso fazer reserva",
                telefone=phone, mode="whatsapp", information_only=True,
            ))
        ai.assert_called_once()
        self.assertEqual(response.resposta, expected)
        self.assertIsNone(response.handoff)
        main.sessions.pop(session_id, None)

    def test_selected_booking_destination_follows_answer_to_question_in_same_turn(self):
        for index, message in enumerate([
            "Prefiro o formulário. É necessário pagar antecipadamente",
            "Prefiro preencher o formulário por conta própria. Precisa fazer reserva?",
        ]):
            phone = str(5562999999811 + index)
            session_id = f"whatsapp_{phone}"
            main.sessions[session_id] = main.SessionState(messages=[
                {"role": "assistant", "content": main._whatsapp_booking_choice_reply(False)},
            ])
            expected = "Para o brunch, a reserva e o pagamento devem ser feitos antecipadamente."
            with self.subTest(message=message), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_save_lead_snapshot"), \
                    patch.object(main, "_execute_agent_tool", return_value={"enviadas": 0}), \
                    patch.object(main, "deepseek_chat", return_value=expected) as ai:
                response = main.ask(main.AskRequest(pergunta=message, telefone=phone, mode="whatsapp", information_only=True))
            ai.assert_called_once()
            self.assertTrue(response.resposta.startswith(expected))
            self.assertIn("https://vagafogo.com.br/reservar?source_channel=whatsapp", response.resposta)
            self.assertNotIn("Como prefere", response.resposta)
            self.assertIsNone(response.handoff)
            main.sessions.pop(session_id, None)

    def test_explicit_booking_is_preserved_but_mixed_question_is_answered_first(self):
        for message in ["Quero fazer uma reserva", "Gostaria de reservar para domingo", "Me ajuda a reservar o brunch?", "Pode reservar para mim"]:
            self.assertTrue(main._whatsapp_new_booking_intent(message), message)
        phone = "5562999999815"
        session_id = f"whatsapp_{phone}"
        expected = "O brunch reúne sabores do Cerrado e produtos preparados na fazenda."
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "_execute_agent_tool", return_value={"enviadas": 0}), \
                patch.object(main, "deepseek_chat", return_value=expected) as ai:
            response = main.ask(main.AskRequest(
                pergunta="Quero reservar o brunch, mas antes queria saber como é o ambiente",
                telefone=phone, mode="whatsapp", information_only=True,
            ))
        ai.assert_called_once()
        self.assertTrue(response.resposta.startswith(expected))
        self.assertIn("prefere reservar", response.resposta)
        self.assertIsNone(response.handoff)
        main.sessions.pop(session_id, None)

    def test_reservation_handoff_asks_for_whatsapp_call_even_when_ai_omits_it(self):
        omitted_call_reply = (
            "Mara, seu pedido de alteração está registrado para 31/10 às 09:00, para 2 pessoas. "
            "Ainda não consigo confirmar a mudança por aqui. A equipe continuará neste mesmo WhatsApp."
        )

        def answer_with_handoff(**kwargs):
            kwargs["state"].handoff_request = {"motivo": "alteracao_reserva", "resumo": "Alterar para 31/10 às 09:00, para 2 pessoas."}
            return omitted_call_reply

        for mode, information_only in [("whatsapp", True), ("whatsapp", False), ("site", False)]:
            session_id = f"site_handoff_call_{mode}_{information_only}_test"
            phone = "5562999999871"
            with self.subTest(mode=mode, information_only=information_only), \
                    patch.object(main, "_hydrate_reservation_draft"), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_save_lead_snapshot"), \
                    patch.object(main, "deepseek_chat", side_effect=answer_with_handoff) as ai:
                response = main.ask(main.AskRequest(
                    pergunta="31/10 às 09:00, para 2 pessoas.", telefone=phone, session_id=session_id,
                    mode=mode, information_only=information_only,
                ))
            ai.assert_called_once()
            self.assertEqual(response.handoff["motivo"], "alteracao_reserva")
            self.assertIn("por favor, ligue", response.resposta)
            self.assertIn("08h às 17h", response.resposta)
            self.assertIn("botão de chamada", response.resposta)
            self.assertIn("31/10", response.resposta)
            if mode == "site":
                self.assertIn("https://wa.me/5562992225471", response.resposta)
            else:
                self.assertIn("deste WhatsApp", response.resposta)
            main.sessions.pop(session_id if mode == "site" else f"whatsapp_{phone}", None)

    def test_call_guard_preserves_unanswered_call_owner_and_does_not_repeat_instruction(self):
        handoff = {"motivo": "alteracao_reserva"}
        answer = main._ensure_handoff_call_instruction("Pedido registrado.", handoff, "whatsapp")
        self.assertEqual(main._ensure_handoff_call_instruction(answer, handoff, "whatsapp"), answer)
        self.assertEqual(main._ensure_handoff_call_instruction("Uma dúvida informativa.", None, "whatsapp"), "Uma dúvida informativa.")
        owner_reply = main._owner_contact_reply()
        self.assertEqual(main._ensure_handoff_call_instruction(owner_reply, {"motivo": "ligacao_nao_atendida"}, "whatsapp"), owner_reply)
        self.assertNotIn("botão de chamada", owner_reply)

    def test_unanswered_call_routes_directly_to_owner_without_ai(self):
        messages = [
            "Estou tentando ligar, mas não atende",
            "Liguei e ninguém atendeu o telefone",
            "Estou ligando e não estão atendendo",
            "Não consegui falar por telefone",
            "O telefone só cai na caixa postal",
        ]
        for message in messages:
            with self.subTest(message=message):
                self.assertTrue(main._message_reports_unanswered_call(message))
                self.assertEqual(main._detect_human_support_reason(message), "ligacao_nao_atendida")
        for message in ["Oi", "...", "Que horas atendem as ligações?", "Posso ligar para vocês?",
                        "Se eu ligar e ninguém atender, o que faço?", "Liguei e não atendeu, mas agora consegui falar",
                        "Liguei e não atendeu, mas agora atendeu", "E caso eu ligar e ninguém atender?",
                        "Liguei e não atendeu, mas já me atenderam",
                        "Não tentei ligar, o telefone não atende"]:
            self.assertFalse(main._message_reports_unanswered_call(message), message)
        for mode in ["site", "whatsapp"]:
            session_id = f"site_owner_contact_{mode}_test"
            phone = "5562999999882"
            with patch.object(main, "_hydrate_reservation_draft"), \
                    patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_save_lead_snapshot"), \
                    patch.object(main, "deepseek_chat") as ai:
                response = main.ask(main.AskRequest(
                    pergunta=messages[0], telefone=phone, mode=mode, information_only=mode == "whatsapp",
                    session_id=session_id,
                ))
            self.assertIn("Uirá", response.resposta)
            self.assertIn("dono da Fazenda", response.resposta)
            self.assertIn("https://wa.me/5562991150376", response.resposta)
            self.assertEqual(response.handoff["motivo"], "ligacao_nao_atendida")
            self.assertEqual(response.handoff["resumo"], messages[0])
            self.assertNotIn("já respondeu", response.resposta)
            ai.assert_not_called()
            main.sessions.pop(session_id if mode == "site" else f"whatsapp_{phone}", None)

    def test_owner_call_complaint_does_not_forward_to_himself(self):
        for mode in ["site", "whatsapp"]:
            for phone in ["5562991150376", "556291150376"]:
                session_id = f"owner_own_contact_{mode}_{phone}"
                with self.subTest(mode=mode, phone=phone), \
                        patch.object(main, "_hydrate_reservation_draft"), \
                        patch.object(main, "_load_operator_context", return_value={}), \
                        patch.object(main, "deepseek_chat") as ai:
                    response = main.ask(main.AskRequest(
                        pergunta="Estou tentando ligar, mas não atende", telefone=phone,
                        mode=mode, information_only=mode == "whatsapp", session_id=session_id,
                    ))
                self.assertIsNone(response.handoff)
                self.assertNotIn(main.OWNER_WHATSAPP_URL, response.resposta)
                ai.assert_not_called()
                main.sessions.pop(session_id if mode == "site" else f"whatsapp_{phone}", None)

    def test_lost_property_requests_call_and_hands_off_on_whatsapp(self):
        message = ("Bom dia. Ontem estive aí com minha família. Minha filha perdeu "
                   "uma mochila preta pequena com orelhas de coelho. Vocês a encontraram?")
        self.assertTrue(main._message_reports_lost_item(message))
        self.assertTrue(main._message_reports_lost_item("Esqueci meus óculos na fazenda"))
        self.assertFalse(main._message_reports_lost_item("Perdi minha reserva"))
        phone = "5562999999881"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta=message, telefone=phone, mode="whatsapp", information_only=True,
            ))
        self.assertIn("ligue", response.resposta)
        self.assertNotIn("(62) 99222-5471", response.resposta)
        self.assertIn("08h às 17h", response.resposta)
        self.assertIn("botão de chamada aqui neste WhatsApp", response.resposta)
        self.assertIn("Não consigo confirmar", response.resposta)
        handoff = response.handoff or {}
        self.assertEqual(handoff["motivo"], "objeto_perdido")
        self.assertIn("mochila preta pequena", handoff["resumo"])
        ai.assert_not_called()
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_lost_property_on_site_also_requests_call_and_hands_off(self):
        session_id = "site_lost_property_test_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="Deixei minha bolsa aí ontem. Vocês acharam?",
                mode="site", session_id=session_id,
            ))
        self.assertIn("ligue", response.resposta)
        self.assertIn("(62) 99222-5471", response.resposta)
        self.assertNotIn("botão de chamada", response.resposta)
        self.assertEqual((response.handoff or {})["motivo"], "objeto_perdido")
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_late_arrival_notice_asks_for_a_call_without_handoff(self):
        self.assertTrue(main._message_reports_late_arrival("Talvez eu me atrase por causa do trânsito"))
        self.assertTrue(main._message_reports_late_arrival("Vamos chegar mais tarde"))
        self.assertFalse(main._message_reports_late_arrival("Não vamos nos atrasar"))
        self.assertFalse(main._message_reports_late_arrival("Meu pagamento está atrasado"))
        phone = "5562999999887"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="Talvez eu me atrase por causa do trânsito",
                telefone=phone, mode="whatsapp", information_only=True,
            ))
        self.assertIn("ligue", response.resposta)
        self.assertNotIn("(62) 99222-5471", response.resposta)
        self.assertIn("botão de chamada aqui neste WhatsApp", response.resposta)
        self.assertIsNone(response.handoff)
        ai.assert_not_called()
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_site_late_arrival_notice_asks_for_a_call(self):
        session_id = "site_late_arrival_test_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="Vou me atrasar para a minha reserva",
                mode="site", session_id=session_id,
            ))
        self.assertIn("ligue", response.resposta)
        self.assertIn("(62) 99222-5471", response.resposta)
        self.assertIsNone(response.handoff)
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_whatsapp_information_mode_greets_without_a_numbered_menu(self):
        phone = "5562999999888"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(pergunta="Bom dia", telefone=phone, mode="whatsapp", information_only=True))
        self.assertIn("Eu sou a Jatobá", response.resposta)
        self.assertIn("Como posso te ajudar?", response.resposta)
        self.assertNotIn("1.", response.resposta)
        ai.assert_not_called()
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_whatsapp_booking_asks_then_opens_self_service_form(self):
        phone = "5562999999889"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat") as ai:
            first = main.ask(main.AskRequest(pergunta="Quero fazer uma reserva", telefone=phone, mode="whatsapp", information_only=True))
            second = main.ask(main.AskRequest(pergunta="Prefiro preencher o formulário por conta própria", telefone=phone, mode="whatsapp", information_only=True))
        self.assertIn("passo a passo", first.resposta)
        self.assertNotIn("https://vagafogo.com.br/reservar", first.resposta)
        self.assertIn("https://vagafogo.com.br/reservar", second.resposta)
        self.assertNotIn("CPF", second.resposta)
        self.assertNotIn("1.", first.resposta)
        ai.assert_not_called()
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_whatsapp_guided_choice_opens_site_chat_with_phone(self):
        phone = "5562999999892"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat") as ai:
            main.ask(main.AskRequest(pergunta="Quero fazer uma reserva", telefone=phone, mode="whatsapp", information_only=True))
            response = main.ask(main.AskRequest(pergunta="Quero a reserva guiada pela Jatobá", telefone=phone, mode="whatsapp", information_only=True))
        self.assertIn("atendimento=1", response.resposta)
        self.assertIn(f"telefone={phone}", response.resposta)
        ai.assert_not_called()
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_site_booking_choice_opens_card_and_form_link(self):
        session_id = "site_booking_mode_form_test_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat") as ai:
            first = main.ask(main.AskRequest(pergunta="Quero fazer uma reserva", mode="site", session_id=session_id))
            second = main.ask(main.AskRequest(pergunta="Prefiro preencher o formulário por conta própria", mode="site", session_id=session_id))
        self.assertEqual(first.booking_ui["step"], "booking_mode")
        self.assertIn("passo a passo", first.resposta)
        self.assertIn("https://vagafogo.com.br/reservar", second.resposta)
        self.assertIsNone(second.booking_ui)
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_site_guided_choice_continues_in_chat(self):
        state = main.SessionState(verified_phone="5562999999893", current_mode="site")
        state.current_user_message = "Quero fazer a reserva guiada pela Jatobá"
        state.reservation_draft = {"siteBookingStarted": True}
        self.assertEqual(main._site_booking_ui(state)["step"], "booking_mode")
        self.assertEqual(main._booking_mode_from_message(state.current_user_message), "site_chat")
        state.reservation_draft["canalConclusao"] = "site_chat"
        self.assertEqual(main._site_booking_ui(state)["step"], "experiences")

    def test_booking_mode_recognizes_natural_choices(self):
        self.assertEqual(main._booking_mode_from_message("Quero reservar com a Jatobá"), "site_chat")
        self.assertEqual(main._booking_mode_from_message("Prefiro preencher o formulário por conta própria"), "site")
        self.assertEqual(main._booking_mode_from_message("Quero fazer uma reserva"), "")

    def test_site_mode_selection_uses_explicit_text_or_structured_choice_only(self):
        exact = "Prefiro preencher o formulário da reserva por conta própria."
        self.assertEqual(main._site_booking_mode_selection(exact), "site")
        self.assertEqual(main._site_booking_mode_selection("Escolhi", {"step": "booking_mode", "mode": "self_service"}), "site")
        self.assertEqual(main._site_booking_mode_selection("Escolhi", {"step": "booking_mode", "mode": "guided"}), "site_chat")
        self.assertEqual(main._site_booking_mode_selection("Escolhi", {"step": "booking_mode", "mode": []}), "")
        self.assertEqual(main._site_booking_mode_selection("Por aqui"), "")
        self.assertEqual(main._site_booking_mode_selection("Por aqui", draft={"ofertaId": "combo-1"}), "site_chat")
        for message in ("Como funciona o formulário?", "Quero saber como preencher o formulário",
                        "Não quero preencher o formulário", "Prefiro não fazer a reserva guiada",
                        "Prefiro formulário ou reserva guiada?", "O formulário aceita cartão?"):
            self.assertEqual(main._booking_mode_from_message(message), "", message)
        self.assertEqual(main._booking_mode_from_message("Não quero formulário; prefiro fazer a reserva guiada"), "site_chat")
        self.assertEqual(main._booking_mode_from_message("Agora prefiro preencher o formulário"), "site")

    def test_explicit_form_choice_preserves_legacy_combo_without_started_flag(self):
        session_id = "site_legacy_combo_mode_choice_123"
        legacy = {"tipoOferta": "combo", "ofertaId": "combo-brunch-trilha", "data": "2026-12-04",
                  "horario": "09:00", "horariosPorPacote": {"brunch": "09:00"},
                  "participantesPorTipo": {"adultos": 2, "crianca_1_ano": 1}}
        persisted = []
        def hydrate(state, *_):
            state.reservation_draft = deepcopy(legacy)
        with patch.object(main, "_hydrate_reservation_draft", side_effect=hydrate), \
                patch.object(main, "_persist_reservation_draft", side_effect=lambda state, *_: persisted.append(deepcopy(state.reservation_draft))), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="Prefiro preencher o formulário da reserva por conta própria.",
                mode="site", session_id=session_id,
            ))
        ai.assert_not_called()
        self.assertIn("https://vagafogo.com.br/reservar", response.resposta)
        self.assertIsNone(response.booking_ui)
        self.assertIsNone(response.handoff)
        self.assertTrue(persisted[-1]["siteBookingStarted"])
        self.assertEqual(persisted[-1]["canalConclusao"], "site")
        for key, value in legacy.items():
            self.assertEqual(persisted[-1][key], value, key)
        main.sessions.pop(session_id, None)

    def test_structured_choice_survives_restart_and_explicit_switch_to_guided(self):
        session_id = "site_structured_mode_restart_123"
        remote = {"data": "2026-12-04", "participantesPorTipo": {"adultos": 2}}
        def hydrate(state, *_):
            state.reservation_draft = deepcopy(remote)
        def persist(state, *_):
            remote.clear()
            remote.update(deepcopy(state.reservation_draft))
        with patch.object(main, "_hydrate_reservation_draft", side_effect=hydrate), \
                patch.object(main, "_persist_reservation_draft", side_effect=persist), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", return_value="Combinado! Seguimos pelo chat com os dados já informados.") as ai:
            first = main.ask(main.AskRequest(
                pergunta="Escolhi essa opção", mode="site", session_id=session_id,
                resposta_interativa={"step": "booking_mode", "mode": "self_service"},
            ))
            main.sessions.pop(session_id, None)
            restored = main.ask(main.AskRequest(pergunta="Oi", mode="site", session_id=session_id))
            self.assertEqual(ai.call_count, 0)
            switched = main.ask(main.AskRequest(
                pergunta="Agora quero a reserva guiada", telefone="5562999999893", mode="site", session_id=session_id,
                resposta_interativa={"step": "booking_mode", "mode": "guided"},
            ))
        self.assertIn("/reservar", first.resposta)
        self.assertIn("/reservar", restored.resposta)
        self.assertIsNone(restored.booking_ui)
        self.assertEqual(remote["canalConclusao"], "site_chat")
        self.assertEqual(remote["data"], "2026-12-04")
        self.assertEqual(remote["participantesPorTipo"], {"adultos": 2})
        self.assertIsNotNone(switched.booking_ui)
        self.assertNotEqual(switched.booking_ui["step"], "booking_mode")
        main.sessions.pop(session_id, None)

    def test_legacy_history_restores_form_choice_without_started_flag(self):
        session_id = "site_mode_from_history_123"
        def hydrate(state, *_):
            state.reservation_draft = {"ofertaId": "combo-1", "data": "2026-12-04"}
        history = [
            {"role": "assistant", "content": "Prefere reserva guiada no chat ou formulário?"},
            {"role": "user", "content": "Prefiro preencher o formulário da reserva por conta própria."},
            {"role": "assistant", "content": "Posso acompanhar a reserva ou você pode preencher o formulário. Como prefere seguir?"},
        ]
        with patch.object(main, "_hydrate_reservation_draft", side_effect=hydrate), \
                patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(pergunta="Eu já escolhi", mode="site", session_id=session_id, historico=history))
        ai.assert_not_called()
        self.assertIn("/reservar", response.resposta)
        self.assertIsNone(response.booking_ui)
        self.assertEqual(main.sessions[session_id].reservation_draft["canalConclusao"], "site")
        self.assertEqual(main.sessions[session_id].reservation_draft["ofertaId"], "combo-1")
        main.sessions.pop(session_id, None)

    def test_guided_choice_cannot_be_replaced_by_an_ai_mode_question(self):
        session_id = "site_guided_mode_echo_test_123"
        echo = "Posso acompanhar sua reserva passo a passo aqui no chat, ou você pode preencher o formulário no seu ritmo. Como prefere seguir?"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", return_value=echo):
            response = main.ask(main.AskRequest(
                pergunta="Escolhi essa opção", telefone="5562999999893", mode="site", session_id=session_id,
                resposta_interativa={"step": "booking_mode", "mode": "guided"},
            ))
        self.assertNotIn("Como prefere", response.resposta)
        self.assertIn("seguimos com a reserva aqui no chat", response.resposta)
        self.assertEqual(response.booking_ui["step"], "experiences")
        main.sessions.pop(session_id, None)

    def test_selected_booking_mode_does_not_replace_answer_to_current_question(self):
        session_id = "site_mode_keeps_current_question_123"
        def hydrate(state, *_):
            state.reservation_draft = {"canalConclusao": "site_chat", "siteBookingStarted": True}
        answer = "Não tenho uma regra oficial de desconto para aniversariante disponível para confirmar esse benefício."
        with patch.object(main, "_hydrate_reservation_draft", side_effect=hydrate), \
                patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", return_value=answer):
            response = main.ask(main.AskRequest(
                pergunta="O aniversariante tem desconto?", telefone="5562999999893", mode="site", session_id=session_id,
            ))
        self.assertEqual(response.resposta, answer)
        self.assertIsNone(response.handoff)
        self.assertFalse(main._reply_repeats_booking_choice("Você escolheu o formulário e pode voltar ao chat quando quiser."))
        main.sessions.pop(session_id, None)

    def test_whatsapp_questions_use_only_information_tools(self):
        phone = "5562999999890"
        with patch.object(main, "_load_operator_context", return_value={}), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", return_value="Claro! Posso explicar a experiência.") as ai:
            response = main.ask(main.AskRequest(pergunta="Qual o valor da experiência?", telefone=phone, mode="whatsapp", information_only=True))
        self.assertIn("Posso explicar", response.resposta)
        allowed = ai.call_args.kwargs["allowed_tool_names"]
        self.assertIn("listar_experiencias", allowed)
        self.assertNotIn("criar_pix", allowed)
        self.assertNotIn("gerar_link_cartao", allowed)
        main.sessions.pop(f"whatsapp_{phone}", None)

    def test_information_mode_rejects_payment_tool_even_if_model_requests_it(self):
        requested_payment = Mock(status_code=200, text="")
        requested_payment.json.return_value = {"choices": [{"message": {"content": "", "tool_calls": [
            {"id": "call-1", "function": {"name": "criar_pix", "arguments": "{}"}}
        ]}}]}
        final_answer = Mock(status_code=200, text="")
        final_answer.json.return_value = {"choices": [{"message": {"content": "Posso tirar sua dúvida."}}]}
        with patch.object(main, "DEEPSEEK_API_KEY", "test"), \
                patch.object(main.requests, "post", side_effect=[requested_payment, final_answer]), \
                patch.object(main, "_execute_agent_tool") as execute:
            answer = main.deepseek_chat("Atendimento informativo", [{"role": "user", "content": "Olá"}],
                                        main.SessionState(), "whatsapp_5562999999890", "whatsapp",
                                        allowed_tool_names={"listar_experiencias"})
        self.assertEqual(answer, "Posso tirar sua dúvida.")
        execute.assert_not_called()

    def test_whatsapp_assisted_booking_opens_site_chat_with_phone(self):
        link = main._whatsapp_booking_link("Quero reservar com você, passo a passo", "5562999999891")
        self.assertIn("atendimento=1", link)
        self.assertIn("telefone=5562999999891", link)
        self.assertNotIn("WhatsApp já vai preenchido", main._whatsapp_booking_reply("Quero reservar com você", "", False))

    def test_existing_reservation_is_not_treated_as_new_booking(self):
        self.assertTrue(main._whatsapp_existing_reservation_context("Tenho uma reserva para amanhã"))
        self.assertTrue(main._whatsapp_existing_reservation_context("Quero mudar minha reserva para amanhã"))
        self.assertFalse(main._whatsapp_existing_reservation_context("Quero fazer uma reserva para amanhã"))
        self.assertFalse(main._whatsapp_new_booking_intent("Quero mudar minha reserva para amanhã"))
        self.assertTrue(main._whatsapp_new_booking_intent("Me ajuda a reservar o brunch?"))
        self.assertTrue(main._whatsapp_new_booking_intent("Quero fazer a reserva contigo"))

    def test_customer_reservation_lookup_does_not_claim_pending_is_confirmed(self):
        reply = main._customer_reservation_lookup_reply({
            "encontrada": True, "situacao": "aguardando_pagamento",
            "atividade": "Brunch Gastronômico", "data": "2026-10-20",
            "horario": "11:00", "participantes": 2, "codigo": "reserva-123",
        }, "site")
        self.assertIn("ainda não está confirmada", reply)
        self.assertIn("20/10/2026", reply)
        self.assertNotIn("CPF", reply)

    def test_customer_reservation_lookup_hides_unmatched_data(self):
        reply = main._customer_reservation_lookup_reply({"encontrada": False, "motivo": "nao_localizada"}, "site")
        self.assertIn("Não encontrei", reply)
        self.assertNotIn("confirmada", reply)

    def test_site_reservation_lookup_requires_code_and_cpf_then_summarizes_in_chat(self):
        session_id = "site_consulta_cpf_teste_123"
        reservation = {
            "encontrada": True,
            "reservas": [{
                "situacao": "confirmada", "atividade": "Brunch Gastronômico",
                "data": "2026-10-20", "horario": "11:00", "participantes": 2,
            }],
        }
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_execute_agent_tool", return_value=reservation) as lookup, \
                patch.object(main, "deepseek_chat") as ai:
            first = main.ask(main.AskRequest(
                pergunta="Quero consultar minha reserva", mode="site", session_id=session_id,
            ))
            second = main.ask(main.AskRequest(
                pergunta="CPF: 529.982.247-25", mode="site", session_id=session_id,
            ))
            lookup.assert_not_called()
            third = main.ask(main.AskRequest(
                pergunta="Código: 7a332f80-17dd-456a-b1f4-1d22ff332789", mode="site", session_id=session_id,
            ))
        self.assertIn("CPF do titular", first.resposta)
        self.assertIn("código", first.resposta.lower())
        self.assertIn("código", second.resposta.lower())
        self.assertIn("20/10/2026", third.resposta)
        self.assertIn("confirmada", third.resposta)
        self.assertNotIn("529", third.resposta)
        self.assertNotIn("7a332f80", third.resposta)
        lookup.assert_called_once()
        self.assertEqual(lookup.call_args.args[1], {"cpf": "52998224725", "codigo": "7a332f80-17dd-456a-b1f4-1d22ff332789"})
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_site_lookup_cpf_as_first_message_only_asks_for_code(self):
        session_id = "site_consulta_direta_teste_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_execute_agent_tool", return_value={"encontrada": False}) as lookup, \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="52998224725", mode="site", session_id=session_id,
            ))
        self.assertIn("código", response.resposta)
        lookup.assert_not_called()
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_site_lookup_accepts_code_before_cpf_or_both_in_one_message(self):
        code = "7a332f80-17dd-456a-b1f4-1d22ff332789"
        for index, messages in enumerate([[f"Quero consultar minha reserva, código {code}", "CPF 52998224725"],
                                          [f"Quero consultar minha reserva: {code}, CPF 529.982.247-25"]]):
            sid = f"site_lookup_code_first_{index}"
            with self.subTest(messages=messages), patch.object(main, "_hydrate_reservation_draft"), \
                    patch.object(main, "_execute_agent_tool", return_value={"encontrada": False}) as lookup, \
                    patch.object(main, "deepseek_chat") as ai:
                for message in messages:
                    response = main.ask(main.AskRequest(pergunta=message, mode="site", session_id=sid))
            lookup.assert_called_once()
            self.assertEqual(lookup.call_args.args[1], {"cpf": "52998224725", "codigo": code})
            self.assertIn("Não encontrei", response.resposta)
            self.assertNotIn("529982", response.resposta)
            ai.assert_not_called()
            self.assertEqual(main.sessions[sid].reservation_lookup_credentials, {})
            main.sessions.pop(sid, None)

    def test_site_lookup_tool_blocks_cpf_only_code_only_and_invalid_cpf_without_backend(self):
        code = "7a332f80-17dd-456a-b1f4-1d22ff332789"
        for args in [{"cpf": "52998224725"}, {"codigo": code}, {"codigo": "SHORT123", "cpf": "52998224725"},
                     {"codigo": code, "cpf": "11111111111"}]:
            state = main.SessionState(trusted_reservation_ids=["old-id"])
            with self.subTest(args=args), patch.object(main, "_vagafogo_request") as request:
                result = main._execute_agent_tool("consultar_reserva_cliente", args, state, "site_lookup_guard", "site")
            self.assertFalse(result["encontrada"])
            request.assert_not_called()
            self.assertEqual(state.trusted_reservation_ids, [])
            self.assertIn("consultar sua reserva", state.forced_reply)

    def test_site_lookup_invalid_cpf_retains_code_and_requests_only_corrected_cpf(self):
        sid = "site_lookup_correct_cpf"
        code = "7a332f80-17dd-456a-b1f4-1d22ff332789"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_execute_agent_tool", return_value={"encontrada": False}) as lookup, \
                patch.object(main, "deepseek_chat") as ai:
            invalid = main.ask(main.AskRequest(pergunta=f"Quero consultar minha reserva {code}, CPF 11111111111", mode="site", session_id=sid))
            lookup.assert_not_called()
            self.assertIn("11 números corretos", invalid.resposta)
            main.ask(main.AskRequest(pergunta="CPF 52998224725", mode="site", session_id=sid))
        lookup.assert_called_once()
        self.assertEqual(lookup.call_args.args[1], {"codigo": code, "cpf": "52998224725"})
        ai.assert_not_called()
        main.sessions.pop(sid, None)

    def test_whatsapp_reservation_lookup_keeps_code_and_verified_phone_without_cpf(self):
        state = main.SessionState(verified_phone="5562999999751")
        with patch.object(main, "_vagafogo_request", return_value={"encontrada": False}) as request:
            main._execute_agent_tool("consultar_reserva_cliente", {"codigo": "ABC12345", "cpf": "52998224725"}, state,
                                     "whatsapp_5562999999751", "whatsapp")
        payload = request.call_args.args[2]
        self.assertEqual(payload["codigo"], "ABC12345")
        self.assertEqual(payload["telefone"], "5562999999751")
        self.assertEqual(payload["cpf"], "")

    def test_existing_reservation_lookup_does_not_start_a_new_lead(self):
        message = "Quero consultar uma reserva que já fiz"
        self.assertTrue(main._message_requests_existing_reservation_lookup(message))
        self.assertFalse(main._message_has_commercial_lead_signal(message))
        self.assertFalse(main._message_has_booking_intent(message))

    def test_site_questions_do_not_open_booking_fields(self):
        state = main.SessionState()
        state.current_user_message = "Qual o valor da trilha?"
        state.reservation_draft = {"canalConclusao": "site_chat"}
        self.assertEqual(main._reservation_flow_snapshot(state.reservation_draft, state)["etapa"], "atender_duvida")
        self.assertIsNone(main._site_booking_ui(state))

    def test_site_booking_fields_follow_server_stage(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.current_user_message = "Quero fazer uma reserva"
        state.reservation_draft = {"canalConclusao": "site_chat", "siteBookingStarted": True}
        self.assertEqual(main._site_booking_ui(state)["step"], "experiences")
        state.reservation_draft.update({"tipoOferta": "pacote", "ofertaId": "brunch-1"})
        self.assertEqual(main._site_booking_ui(state)["step"], "date")
        state.reservation_draft["data"] = "2026-10-20"
        self.assertEqual(main._site_booking_ui(state)["step"], "participants")

    def test_site_time_survives_participants_and_availability_stage(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.current_user_message = "Prefiro o brunch às 11h"
        state.reservation_draft = {
            "canalConclusao": "site_chat", "siteBookingStarted": True,
            "tipoOferta": "combo", "ofertaId": "combo-1", "data": "2026-10-20",
        }
        selection = {
            "step": "time", "tipoOferta": "combo", "ofertaId": "combo-1",
            "data": "2026-10-20", "horariosPorPacote": {"brunch-1": "11:00"},
        }
        state.reservation_draft = main._merge_draft(
            state.reservation_draft,
            main._site_time_selection_update(state.reservation_draft, selection),
        )
        self.assertEqual(main._site_booking_ui(state)["step"], "participants")
        self.assertEqual(main._site_booking_ui(state)["draft"]["horariosPorPacote"], {"brunch-1": "11:00"})

        state.reservation_draft["participantesPorTipo"] = {"adulto": 1}
        self.assertEqual(main._site_booking_ui(state)["step"], "availability")
        self.assertEqual(main._site_booking_ui(state)["draft"]["horario"], "11:00")

    def test_site_time_rejects_stale_or_invalid_selection(self):
        draft = {"tipoOferta": "pacote", "ofertaId": "brunch-1", "data": "2026-10-20"}
        selection = {
            "step": "time", "tipoOferta": "pacote", "ofertaId": "brunch-1",
            "data": "2026-10-20", "horariosPorPacote": {"brunch-1": "11:00"},
        }
        self.assertEqual(main._site_time_selection_update(draft, selection)["horario"], "11:00")
        self.assertEqual(main._site_time_selection_update(draft, {**selection, "data": "2026-10-21"}), {})
        self.assertEqual(main._site_time_selection_update(draft, {**selection, "horariosPorPacote": {"trilha-1": "11:00"}}), {})
        self.assertEqual(main._site_time_selection_update(draft, {**selection, "horariosPorPacote": {"brunch-1": "25:00"}}), {})

    def test_site_booking_only_requests_missing_contact_fields(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.current_user_message = "Pode seguir"
        state.reservation_draft = {
            "canalConclusao": "site_chat", "siteBookingStarted": True,
            "tipoOferta": "pacote", "ofertaId": "brunch-1", "data": "2026-10-20",
            "participantesPorTipo": {"adulto": 2}, "nome": "Pessoa Teste",
            "email": "pessoa@example.com", "temPet": False,
        }
        state.availability_fingerprint = main._availability_fingerprint(state.reservation_draft)
        state.availability_result = {"disponivel": True}
        booking_ui = main._site_booking_ui(state)
        self.assertEqual(booking_ui["step"], "contact")
        self.assertEqual(booking_ui["fields"], ["CPF valido"])
        self.assertNotIn("cpf", booking_ui["draft"])

    def test_site_asks_phone_only_after_booking_intent(self):
        state = main.SessionState()
        state.current_user_message = "Qual o valor da trilha?"
        state.reservation_draft = {"canalConclusao": "site_chat"}
        self.assertIsNone(main._site_booking_ui(state))
        state.current_user_message = "Quero reservar"
        state.reservation_draft["siteBookingStarted"] = True
        self.assertEqual(main._site_booking_ui(state)["step"], "phone")

    def test_site_contact_fields_are_one_at_a_time(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.reservation_draft = {
            "canalConclusao": "site_chat", "siteBookingStarted": True,
            "orientacoesReservaAceitas": True,
            "tipoOferta": "pacote", "ofertaId": "brunch-1", "data": "2026-10-20",
            "participantesPorTipo": {"adulto": 2}, "temPet": False,
        }
        state.availability_fingerprint = main._availability_fingerprint(state.reservation_draft)
        state.availability_result = {"disponivel": True}
        self.assertEqual(main._site_booking_ui(state)["fields"], ["nome"])
        state.reservation_draft["nome"] = "Pessoa Teste"
        self.assertEqual(main._site_booking_ui(state)["fields"], ["e-mail"])

    def test_site_requires_guidance_acknowledgment_before_personal_data(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.reservation_draft = {
            "canalConclusao": "site_chat", "siteBookingStarted": True,
            "orientacoesReservaNecessarias": True,
            "tipoOferta": "pacote", "ofertaId": "brunch-1", "data": "2026-10-20",
            "participantesPorTipo": {"adulto": 2}, "temPet": False,
        }
        state.availability_fingerprint = main._availability_fingerprint(state.reservation_draft)
        state.availability_result = {"disponivel": True, "oferta": {"nome": "Brunch Gastronômico"}, "cotacao": [], "valor": 260}
        self.assertEqual(main._site_booking_ui(state)["step"], "guidance")
        self.assertEqual(main._site_booking_ui(state)["reminderOptIn"], False)
        self.assertTrue(main._site_guidance_choice("Concordo", None))
        self.assertFalse(main._site_guidance_choice("Não concordo", None))
        self.assertTrue(main._site_guidance_choice("Li as orientações", {"step": "guidance", "accepted": True}))
        state.reservation_draft["orientacoesReservaAceitas"] = True
        self.assertEqual(main._site_booking_ui(state)["step"], "contact")
        self.assertEqual(main._site_booking_ui(state)["reminderOptIn"], True)

    def test_cpf_must_pass_both_check_digits(self):
        self.assertTrue(main._is_valid_cpf("529.982.247-25"))
        self.assertFalse(main._is_valid_cpf("970.560.661-15"))
        self.assertFalse(main._is_valid_cpf("979.560.661-16"))
        self.assertFalse(main._is_valid_cpf("111.111.111-11"))
        self.assertFalse(main._is_valid_cpf("123"))
        self.assertFalse(main._is_valid_cpf("529982247250"))

    def test_detects_request_for_separate_pix_page(self):
        self.assertTrue(main._message_requests_separate_pix_page("Pode me mandar um link separado?"))
        self.assertTrue(main._message_requests_separate_pix_page("Tem como abrir o PIX no site?"))
        self.assertFalse(main._message_requests_separate_pix_page("Pode gerar o PIX?"))

    def test_payment_choice_and_retry_are_detected_deterministically(self):
        self.assertEqual(main._payment_method_from_message("pode ser PIX"), "PIX")
        self.assertEqual(
            main._payment_method_from_message("Prefiro pagar por PIX. Pode enviar o QR Code e o copia e cola?"),
            "PIX",
        )
        self.assertEqual(main._payment_method_from_message("Pode me enviar o QR Code do PIX?"), "PIX")
        self.assertEqual(main._payment_method_from_message("Pagar por pix"), "PIX")
        self.assertEqual(main._payment_method_from_message("Cartão de crédito!"), "CREDIT_CARD")
        self.assertEqual(main._payment_method_from_message("Aceita PIX?"), "")
        self.assertEqual(main._payment_method_from_message("Qual o valor no PIX?"), "")
        self.assertEqual(main._payment_method_from_message("Como faço para pagar por PIX?"), "")
        self.assertTrue(main._message_requests_payment_retry("Pode tentar novamente"))
        self.assertTrue(main._message_requests_payment_retry("Estou esperando o código PIX"))
        self.assertTrue(main._message_requests_payment_retry("No aguardo"))
        self.assertFalse(main._message_requests_payment_retry("Pode ser PIX"))

    def test_pix_delivery_has_three_separate_parts(self):
        state = main.SessionState()
        prepared = main._prepare_pix_delivery(
            state,
            "00020126330014br.gov.bcb.pix",
            "data:image/png;base64,AA==",
        )
        self.assertTrue(prepared)
        self.assertEqual(state.outbound_media["type"], "pix")
        self.assertEqual(state.outbound_media["pixPayload"], "00020126330014br.gov.bcb.pix")
        self.assertEqual(state.forced_reply, "00020126330014br.gov.bcb.pix")
        self.assertEqual(len(state.followup_messages), 1)
        self.assertIn("confirmação será enviada automaticamente", state.followup_messages[0])

    def test_existing_pix_is_recovered_without_creating_another_charge(self):
        state = main.SessionState()
        state.reservation_draft = {
            "reservaId": "reserva-existente",
            "pagamentoId": "pagamento-existente",
            "pixCopiaCola": "00020126330014br.gov.bcb.pix",
        }
        with patch.object(main, "_vagafogo_request", side_effect=AssertionError("não criar outra cobrança")):
            self.assertTrue(main._restore_existing_pix_delivery(state, "site_teste", "site"))
        self.assertEqual(state.outbound_media["pixPayload"], "00020126330014br.gov.bcb.pix")
        self.assertEqual(state.forced_reply, "00020126330014br.gov.bcb.pix")

    def test_pix_creation_revalidates_after_restart_and_prepares_delivery(self):
        state = main.SessionState(verified_phone="5562999999999")
        state.reservation_draft = {
            "canalConclusao": "whatsapp",
            "tipoOferta": "pacote",
            "ofertaId": "brunch-1",
            "data": "2026-10-11",
            "horario": "09:00",
            "participantesPorTipo": {"adulto": 2},
            "nome": "Jessica Teste",
            "email": "jessica@example.com",
            "cpf": "52998224725",
            "temPet": False,
            "confirmouResumo": True,
            "formaPagamento": "PIX",
        }

        def fake_request(method, path, payload=None):
            if path.endswith("/rascunho-reserva/salvar"):
                return {"encontrado": True}
            if path.endswith("/disponibilidade"):
                return {
                    "disponivel": True,
                    "prontoParaPagamento": True,
                    "requisitosPendentes": [],
                    "oferta": {"nome": "Brunch Gastronômico"},
                    "participantes": 2,
                    "valorTotal": 260,
                }
            if path.endswith("/criar-pix"):
                return {
                    "reservaId": "reserva-1",
                    "pagamentoId": "pay-1",
                    "cobranca": {
                        "id": "pay-1",
                        "pixKey": "00020126330014br.gov.bcb.pix",
                        "qrCodeImage": "data:image/png;base64,AA==",
                    },
                }
            if path.endswith("/lead"):
                return {"registrado": True}
            raise AssertionError(path)

        with patch.object(main, "_vagafogo_request", side_effect=fake_request):
            result = main._execute_agent_tool(
                "criar_pix",
                {},
                state,
                "whatsapp_5562999999999",
                "whatsapp",
            )

        self.assertEqual(result["reservaId"], "reserva-1")
        self.assertEqual(state.reservation_draft["pixCopiaCola"], "00020126330014br.gov.bcb.pix")
        self.assertEqual(state.outbound_media["type"], "pix")
        self.assertEqual(state.forced_reply, "00020126330014br.gov.bcb.pix")

    def test_natural_channel_choice_inside_batched_question(self):
        self.assertEqual(
            main._completion_channel_from_message("Contigo\nAceita cartao?"),
            "whatsapp",
        )

    def test_natural_channel_choice_at_end_of_full_booking_message(self):
        self.assertEqual(
            main._completion_channel_from_message(
                "Quero reservar o brunch amanhã para 2 adultos, pelo WhatsApp."
            ),
            "whatsapp",
        )
        self.assertEqual(
            main._completion_channel_from_message(
                "Quero concluir esta reserva pelo site oficial."
            ),
            "site",
        )

    def test_batched_greeting_with_question_is_not_reduced_to_greeting_only(self):
        self.assertTrue(main._is_pure_greeting("Bom dia"))
        self.assertFalse(main._is_pure_greeting("Bom dia\nVocês estão abertos hoje?"))

    def test_location_questions_always_receive_the_official_maps_link(self):
        self.assertTrue(main._message_requests_location("Qual é o endereço da Fazenda?"))
        self.assertTrue(main._message_requests_location("Como faço para chegar?"))
        self.assertFalse(main._message_requests_location("Qual o valor da trilha?"))
        reply = main._ensure_official_location_link(
            "A Fazenda fica a cerca de 5 km do Centro Histórico.",
            "Onde fica?",
        )
        self.assertIn(main.OFFICIAL_MAPS_URL, reply)
        self.assertEqual(reply.count(main.OFFICIAL_MAPS_URL), 1)
        self.assertEqual(
            main._ensure_official_location_link(reply, "Pode mandar a localização?"),
            reply,
        )

    def test_experience_intro_selects_the_right_gallery(self):
        self.assertEqual(main._experience_intro_category("Queria conhecer o brunch"), "brunch")
        self.assertEqual(main._experience_intro_category("Como funciona a trilha?"), "trilha")
        self.assertEqual(main._experience_intro_category("Quero brunch e trilha"), "combo")
        self.assertEqual(main._experience_intro_category("Qual o endereço?"), "")

    def test_experience_intro_distinguishes_price_and_photo_requests(self):
        self.assertTrue(main._message_explicitly_requests_prices("Quanto custa a trilha?"))
        self.assertFalse(main._message_explicitly_requests_prices("Como funciona a trilha?"))
        self.assertTrue(main._message_explicitly_requests_photos("Quero fotos do brunch"))
        self.assertFalse(main._message_explicitly_requests_photos("Quero conhecer o brunch"))

    def test_booking_intent_skips_generic_experience_presentation(self):
        self.assertTrue(main._message_has_booking_intent(
            "Quero reservar um brunch para amanhã às 09h, para 2 adultos."
        ))
        self.assertTrue(main._message_has_booking_intent(
            "Tem vaga na trilha amanhã para 3 pessoas?"
        ))
        self.assertFalse(main._message_has_booking_intent("Quero conhecer o brunch"))
        self.assertFalse(main._message_has_booking_intent(
            "Sou fornecedor e não quero fazer reserva; só preciso avisar sobre uma entrega."
        ))

    def test_operational_notice_does_not_open_a_commercial_lead(self):
        message = (
            "Sou fornecedor e só preciso avisar que a entrega chegará amanhã. "
            "Não quero fazer reserva nem tirar dúvidas sobre a visita."
        )
        self.assertTrue(main._message_is_noncommercial_operational_contact(message))
        self.assertFalse(main._message_has_commercial_lead_signal(message))
        self.assertFalse(main._message_requires_completion_choice(message, {}))
        self.assertFalse(main._message_is_noncommercial_operational_contact(
            "Quero informações sobre um passeio escolar e Educação Ambiental."
        ))

    def test_experience_intro_copy_does_not_anticipate_prices(self):
        brunch = main._experience_intro_text("brunch")
        trail = main._experience_intro_text("trilha")
        self.assertIn("Brunch Gastronômico", brunch)
        self.assertIn("Trilha Vagafogo", trail)
        self.assertNotIn("R$", brunch + trail)

    def test_card_checkout_reply_preserves_the_official_prefilled_link(self):
        url = "https://vagafogo.com.br/reservar?agent_checkout=abc123&data=2026-10-11"
        answer = main._card_checkout_reply(url)
        self.assertIn(url, answer)
        self.assertNotIn("asaas", answer.lower())
        self.assertEqual(main._card_checkout_reply("https://example.com/pay"), "")

    def test_private_card_checkout_is_explicitly_simulated(self):
        answer = main._card_checkout_reply("https://vagafogo.com.br/reservar", simulated=True)
        self.assertIn("SIMULAÇÃO PRIVADA", answer)
        self.assertIn("Nenhuma reserva", answer)

    def test_combo_gallery_uses_one_brunch_and_one_trail_photo(self):
        calls = []

        def fake_request(method, path, payload=None):
            calls.append((method, path))
            category = "brunch" if "categoria=brunch" in path else "trilha"
            return {
                "fotos": [{
                    "id": category,
                    "titulo": category.title(),
                    "dataUrl": "data:image/jpeg;base64,AA==",
                }]
            }

        state = main.SessionState()
        with patch.object(main, "_vagafogo_request", side_effect=fake_request):
            result = main._execute_agent_tool(
                "enviar_fotos_galeria",
                {"categoria": "combo", "quantidade": 3},
                state,
                "test-gallery",
                "test",
            )

        self.assertEqual(result["enviadas"], 2)
        self.assertEqual([item["id"] for item in state.outbound_media["items"]], ["brunch", "trilha"])
        self.assertEqual(len(calls), 2)

    def test_natural_group_answer_declines_table_merge(self):
        self.assertTrue(main._message_declines_table_merge("A princípio seremos só nós três"))
        self.assertTrue(main._message_declines_table_merge("Somente nosso grupo"))
        self.assertTrue(main._message_declines_table_merge("Não queremos juntar mesa"))
        self.assertFalse(main._message_declines_table_merge("Seremos três adultos"))

    def test_table_merge_decline_is_persisted_with_catalog_question_id(self):
        state = main.SessionState()
        state.reservation_draft = {
            "tipoOferta": "combo",
            "ofertaId": "combo-1",
            "perguntasPersonalizadas": [],
        }

        def fake_request(method, path, payload=None):
            if path.endswith("/pacotes"):
                return {
                    "combos": [{"id": "combo-1", "pacoteIds": ["brunch-1"]}],
                    "pacotes": [{
                        "id": "brunch-1",
                        "perguntas": [{
                            "pacoteId": "brunch-1",
                            "id": "juntar-mesa",
                            "pergunta": "Deseja juntar mesa com outra reserva?",
                        }],
                    }],
                }
            if path.endswith("/salvar"):
                return {"encontrado": True}
            raise AssertionError(path)

        with patch.object(main, "_vagafogo_request", side_effect=fake_request):
            applied = main._apply_table_merge_decline(state, "test-table", "test")

        self.assertTrue(applied)
        self.assertEqual(state.reservation_draft["perguntasPersonalizadas"], [{
            "pacoteId": "brunch-1",
            "perguntaId": "juntar-mesa",
            "resposta": "nao",
        }])

    def test_internal_flow_language_is_blocked_from_customer_reply(self):
        self.assertTrue(main._reply_exposes_internal_workflow(
            "Consultar disponibilidade e cotacao no sistema antes de informar vaga ou total."
        ))
        self.assertTrue(main._reply_exposes_internal_workflow("Limite de chamadas de ferramentas excedido"))
        self.assertTrue(main._reply_exposes_internal_workflow("Total retornado pelo sistema: R$ 320"))
        self.assertFalse(main._reply_exposes_internal_workflow("Vou consultar a disponibilidade para você."))

    def test_tool_loop_fallback_answers_credit_card_without_internal_terms(self):
        state = main.SessionState(current_user_message="Posso pagar com cartão de crédito?")
        answer = main._tool_loop_fallback_reply({}, state)
        self.assertIn("cartão de crédito", answer)
        self.assertNotIn("fluxo", answer.lower())
        self.assertNotIn("ferramenta", answer.lower())

    def test_customer_defers_decision_without_scheduling_another_follow_up(self):
        self.assertTrue(
            main._is_customer_deferring_decision(
                "Vou decidir e se for eu compro o ingresso ai"
            )
        )
        self.assertTrue(main._is_customer_deferring_decision("Depois eu volto e falo com voces"))
        self.assertFalse(main._is_customer_deferring_decision("Vou decidir agora pelo WhatsApp"))
        self.assertFalse(main._is_customer_deferring_decision("Se eu for hoje, ainda tem vaga?"))

    def test_customer_says_the_visit_already_happened(self):
        self.assertTrue(main._is_customer_referring_to_completed_visit("07/09 fiz sim. Mas ja fui"))
        self.assertTrue(main._is_customer_referring_to_completed_visit("Essa reserva ja passou"))
        self.assertFalse(main._is_customer_referring_to_completed_visit("Ja fui ao site e quero reservar para amanha"))

    def test_existing_reservation_date_change_uses_approval_and_cancellation_stays_human(self):
        self.assertIsNone(
            main._detect_human_support_reason("Fiz uma reserva para 10/10, mas preciso mudar para o dia 11/10"),
        )
        self.assertEqual(
            main._detect_human_support_reason("Quero cancelar minha reserva e pedir reembolso"),
            "cancelamento_reserva",
        )
        self.assertIsNone(main._detect_human_support_reason("Qual o horario do brunch?"))

    def test_handoff_claim_in_reply_is_detected_as_safety_net(self):
        self.assertTrue(main._reply_claims_human_handoff("Encaminhei seu atendimento para nossa equipe."))
        self.assertFalse(main._reply_claims_human_handoff("Nossa equipe funciona todos os dias."))

    def test_policy_questions_do_not_request_operational_handoff(self):
        for question in (
            "Qual o prazo de cancelamento da reserva?",
            "Como funciona o reembolso de uma reserva?",
            "Se eu cancelar minha reserva, até quando recebo o reembolso?",
            "Quero saber o prazo para cancelar minha reserva",
            "Posso cancelar minha reserva?",
            "Pode cancelar a reserva até quantos dias antes?",
            "Gostaria de saber se pode cancelar a reserva",
            "O aniversariante tem desconto??",
            "Não quero cancelar minha reserva, só saber a multa",
            "Não cancele minha reserva; qual é o prazo?",
        ):
            with self.subTest(question=question):
                self.assertTrue(main._is_informational_support_question(question))
                self.assertIsNone(main._detect_human_support_reason(question))
        for question in ("Quero cancelar minha reserva", "Pode cancelar minha reserva?",
                         "Quero cancelar minha reserva; qual o prazo do estorno?",
                         "Quero falar com um atendente sobre o prazo de cancelamento"):
            with self.subTest(question=question):
                self.assertFalse(main._is_informational_support_question(question))
                self.assertIsNotNone(main._detect_human_support_reason(question))
        mixed_reschedule = "Preciso alterar a data da minha reserva. Qual o prazo?"
        self.assertTrue(main._message_requests_reschedule(mixed_reschedule))
        self.assertIsNone(main._detect_human_support_reason(mixed_reschedule))

    def test_conditional_handoff_offer_does_not_claim_delivery(self):
        for answer in (
            "Posso encaminhar seu atendimento para nossa equipe. Quer que eu faça isso?",
            "Se quiser, posso transferir para um atendente.",
            "Não vou encaminhar para nossa equipe sem você pedir.",
            "A equipe pode verificar. Quer que eu encaminhe?",
            "Posso pedir que a equipe continue seu atendimento. Quer que eu faça isso?",
        ):
            with self.subTest(answer=answer):
                self.assertFalse(main._reply_claims_human_handoff(answer))
        self.assertTrue(main._reply_claims_human_handoff("Vou encaminhar seu pedido para a equipe."))

    def test_negated_operation_is_not_a_handoff_request(self):
        for question in ("Não quero cancelar minha reserva", "Não cancele minha reserva",
                         "Não quero falar com um atendente"):
            self.assertIsNone(main._detect_human_support_reason(question))
            state = main.SessionState(current_user_message=question, current_mode="site")
            result = main._execute_agent_tool(
                "encaminhar_atendimento_humano", {"motivo": "cancelamento_reserva"},
                state, "site_negated_operation_test_123", "site",
            )
            self.assertFalse(result["encaminhado"])
            self.assertIsNone(state.handoff_request)

    def test_handoff_tool_rejects_a_policy_question(self):
        for question in ("Qual o prazo de cancelamento da reserva?", "O aniversariante tem desconto??"):
            state = main.SessionState(current_user_message=question, current_mode="site")
            result = main._execute_agent_tool(
                "encaminhar_atendimento_humano", {"motivo": "excecao_operacional", "resumo": question},
                state, "site_policy_tool_test_123", "site",
            )
            self.assertFalse(result["encaminhado"])
            self.assertEqual(result["motivo"], "duvida_informativa")
            self.assertIsNone(state.handoff_request)
        state.current_user_message = "Quero cancelar minha reserva"
        result = main._execute_agent_tool(
            "encaminhar_atendimento_humano", {"motivo": "cancelamento_reserva", "resumo": state.current_user_message},
            state, "site_policy_tool_test_123", "site",
        )
        self.assertTrue(result["encaminhado"])
        self.assertEqual(state.handoff_request["motivo"], "cancelamento_reserva")

    def test_cancellation_policy_then_birthday_question_keep_site_bot_active(self):
        session_id = "site_policy_then_birthday_test_123"
        offer = (
            "Sobre prazos de cancelamento, não consigo confirmar por aqui — cada situação é avaliada "
            "pela nossa equipe. Se você já tem uma reserva e precisa tratar cancelamento ou prazo, "
            "posso pedir que a equipe continue seu atendimento. Quer que eu faça isso?"
        )
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", side_effect=[offer, "Não tenho uma regra oficial de desconto para aniversariante disponível para confirmar esse benefício."]) as ai:
            first = main.ask(main.AskRequest(
                pergunta="Qual o prazo de cancelamento da reserva?", mode="site", session_id=session_id,
            ))
            second = main.ask(main.AskRequest(
                pergunta="O aniversariante tem desconto??", mode="site", session_id=session_id,
            ))
        self.assertIsNone(first.handoff)
        self.assertIsNone(second.handoff)
        self.assertIn("aniversariante", second.resposta)
        self.assertEqual(ai.call_count, 2)
        self.assertIn("desconto de aniversariante", ai.call_args.kwargs["system_prompt"])
        main.sessions.pop(session_id, None)

    def test_acceptance_of_previous_offer_authorizes_handoff(self):
        session_id = "site_policy_offer_acceptance_test_123"
        offer = "Posso pedir que a equipe continue seu atendimento. Quer que eu faça isso?"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", side_effect=[offer, "Combinado, nossa equipe poderá ajudar."]):
            first = main.ask(main.AskRequest(
                pergunta="Qual o prazo de cancelamento da reserva?", mode="site", session_id=session_id,
            ))
            accepted = main.ask(main.AskRequest(pergunta="Sim, por favor", mode="site", session_id=session_id))
        self.assertIsNone(first.handoff)
        self.assertEqual(accepted.handoff["motivo"], "solicitacao_cliente")
        main.sessions.pop(session_id, None)
        for answer in ("Sim, pode encaminhar", "Sim, por favor, pode pedir", "Pode sim encaminhar"):
            state = main.SessionState(current_user_message=answer)
            state.messages = [{"role": "assistant", "content": offer}]
            self.assertTrue(main._customer_accepts_human_handoff(state), answer)
        state.current_user_message = "Não, obrigada"
        self.assertFalse(main._customer_accepts_human_handoff(state))

    def test_informational_answer_cannot_force_handoff_by_claiming_it(self):
        session_id = "site_policy_false_handoff_claim_test_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_save_lead_snapshot"), \
                patch.object(main, "deepseek_chat", return_value="Encaminhei seu atendimento para nossa equipe."):
            response = main.ask(main.AskRequest(
                pergunta="Qual o prazo de cancelamento da reserva?", mode="site", session_id=session_id,
            ))
        self.assertIsNone(response.handoff)
        main.sessions.pop(session_id, None)

    def test_opening_prompt_introduces_jatoba_and_consolidates_the_batch(self):
        prompt = main.build_system_prompt("Prompt base", is_opening_turn=True)
        self.assertIn("primeira resposta visivel desta conversa: sim", prompt)
        self.assertIn("Jatoba, atendente da Fazenda Vagafogo", prompt)
        self.assertIn("varias mensagens consecutivas", prompt)
        self.assertIn("responda cada pergunta distinta uma unica vez", prompt)

    def test_site_prompt_uses_interactive_card_without_hiding_essential_details(self):
        site_prompt = main.build_system_prompt("Prompt base", mode="site")
        whatsapp_prompt = main.build_system_prompt("Prompt base", mode="whatsapp")
        self.assertIn("cartao interativo logo abaixo", site_prompt)
        self.assertIn("Cotacao e resumo antes do pagamento sao excecoes", site_prompt)
        self.assertNotIn("cartao interativo logo abaixo", whatsapp_prompt)

    def test_channel_choice_survives_a_follow_up_question_in_same_batch(self):
        self.assertEqual(
            main._completion_channel_from_message(
                "Pode ser contigo\nMas queria saber\n11h seria o brunch ou a trilha?"
            ),
            "whatsapp",
        )

    def test_existing_reservation_question_does_not_restart_booking(self):
        self.assertFalse(
            main._message_requires_completion_choice(
                "Estamos com reserva hoje. Podemos chegar mais cedo?",
                {},
            )
        )

    def test_summary_confirmation_must_be_explicit_and_current(self):
        self.assertTrue(main._message_confirms_reservation_summary("Sim, está certo. Pode gerar o PIX."))
        self.assertFalse(main._message_confirms_reservation_summary("E agora, como faz para fechar?"))
        self.assertFalse(main._message_confirms_reservation_summary("Não, preciso trocar o horário."))

    def test_direct_question_is_not_replaced_by_channel_prompt(self):
        self.assertFalse(
            main._message_requires_completion_choice(
                "11h seria o brunch ou a trilha?",
                {"tipoOferta": "combo", "ofertaId": "combo-1"},
            )
        )

    def test_flow_advances_in_server_owned_order(self):
        state = main.SessionState()
        state.current_user_message = "Quero fazer uma reserva"
        draft = {}
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "escolher_canal")

        draft.update({"canalConclusao": "whatsapp"})
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "escolher_experiencia")

        draft.update({"tipoOferta": "pacote", "ofertaId": "trilha"})
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "coletar_data")

        draft.update({"data": "2026-10-05"})
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "coletar_participantes")

        draft.update({"participantesPorTipo": {"adulto": 2}})
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "validar_disponibilidade")

        state.availability_fingerprint = main._availability_fingerprint(draft)
        state.availability_result = {
            "disponivel": True,
            "prontoParaPagamento": True,
            "requisitosPendentes": [],
        }
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "coletar_dados_cliente")

        draft.update({
            "nome": "Cliente Teste",
            "email": "cliente@example.com",
            "cpf": "52998224725",
            "temPet": False,
        })
        state.availability_fingerprint = main._availability_fingerprint(draft)
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "confirmar_resumo")

        draft["confirmouResumo"] = True
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "escolher_pagamento")

        draft["formaPagamento"] = "PIX"
        self.assertEqual(main._reservation_flow_snapshot(draft, state)["etapa"], "gerar_pagamento")

        draft["reservaId"] = "reserva-1"
        draft["pagamentoId"] = "pay-1"
        pending_flow = main._reservation_flow_snapshot(draft, state)
        self.assertEqual(pending_flow["etapa"], "pagamento_pix_pendente")
        self.assertIn("obter_link_pix", pending_flow["ferramentasPermitidas"])
        self.assertNotIn("criar_pix", pending_flow["ferramentasPermitidas"])

    def test_post_booking_preferences_never_reopen_payment(self):
        state = main.SessionState(current_user_message="Não, somos só nós dois")
        draft = {"reservaConfirmada": True, "reservaId": "reserva-1"}
        table_flow = main._reservation_flow_snapshot(draft, state)
        self.assertEqual(table_flow["etapa"], "preferencia_mesa_pos_reserva")
        self.assertEqual(table_flow["ferramentasPermitidas"], ["atualizar_preferencias_pos_reserva"])

        draft["juntarMesa"] = False
        marketing_flow = main._reservation_flow_snapshot(draft, state)
        self.assertEqual(marketing_flow["etapa"], "marketing_pos_reserva")

        draft["whatsappMarketingOptIn"] = False
        completed_flow = main._reservation_flow_snapshot(draft, state)
        self.assertEqual(completed_flow["etapa"], "pos_reserva_concluido")

    def test_invalid_cpf_blocks_summary_and_payment(self):
        state = main.SessionState()
        state.current_user_message = "97056066115"
        draft = {
            "canalConclusao": "whatsapp",
            "tipoOferta": "pacote",
            "ofertaId": "brunch",
            "data": "2026-10-05",
            "horario": "13:00",
            "participantesPorTipo": {"adulto": 3, "crianca": 1},
            "idadesPorTipo": {"crianca": [7]},
            "nome": "Graziela Rodrigues",
            "email": "graziela@example.com",
            "cpf": "97056066115",
            "temPet": False,
            "whatsappMarketingOptIn": False,
            "confirmouResumo": True,
            "formaPagamento": "PIX",
        }
        state.availability_fingerprint = main._availability_fingerprint(draft)
        state.availability_result = {
            "disponivel": True,
            "prontoParaPagamento": True,
            "requisitosPendentes": [],
        }

        flow = main._reservation_flow_snapshot(draft, state)
        self.assertEqual(flow["etapa"], "corrigir_dados_cliente")
        self.assertEqual(flow["camposInvalidos"], ["CPF"])
        self.assertNotIn("criar_pix", flow["ferramentasPermitidas"])

    def test_booking_change_invalidates_availability_identity(self):
        base = {
            "tipoOferta": "pacote",
            "ofertaId": "trilha",
            "data": "2026-10-05",
            "participantesPorTipo": {"adulto": 2},
        }
        changed = {**base, "data": "2026-10-06"}
        self.assertNotEqual(
            main._availability_fingerprint(base),
            main._availability_fingerprint(changed),
        )

    def test_whatsapp_formatting_groups_sections_and_call_to_action(self):
        raw = (
            "**Brunch**\n"
            "\\- Adulto: R$ 130\n"
            "\\- Crianca: R$ 55\n"
            "**Trilha**\n"
            "- Adulto: R$ 40\n"
            "- Crianca: R$ 20\n"
            "Qual opcao voce prefere?"
        )
        self.assertEqual(
            main._normalize_customer_reply_format(raw),
            "*Brunch*\n• Adulto: R$ 130\n• Crianca: R$ 55\n\n"
            "*Trilha*\n• Adulto: R$ 40\n• Crianca: R$ 20\n\n"
            "Qual opcao voce prefere?",
        )

    def test_customer_reply_restores_common_accents_without_changing_links_or_payment_codes(self):
        pix = "000201" + "VOCE" * 12
        raw = (
            "Bom dia! Voce ja pode escolher a opcao de cartao ou PIX. "
            "Nao se preocupe: as informacoes estao disponiveis.\n"
            "https://exemplo.com/voce-nao\n"
            "voce.nao@example.com\n"
            f"{pix}"
        )
        self.assertEqual(
            main._polish_customer_portuguese(raw),
            "Bom dia! Você já pode escolher a opção de cartão ou PIX. "
            "Não se preocupe: as informações estão disponíveis.\n"
            "https://exemplo.com/voce-nao\n"
            "voce.nao@example.com\n"
            f"{pix}",
        )

    def test_customer_reply_keeps_accents_and_proper_names(self):
        self.assertEqual(
            main._polish_customer_portuguese("Olá, Joao! A Trilha Ecológica está disponível amanhã."),
            "Olá, Joao! A Trilha Ecológica está disponível amanhã.",
        )

    def test_tool_signature_is_stable_for_argument_order(self):
        self.assertEqual(
            main._tool_call_signature("consultar", {"data": "2026-10-05", "pessoas": 2}),
            main._tool_call_signature("consultar", {"pessoas": 2, "data": "2026-10-05"}),
        )


if __name__ == "__main__":
    unittest.main()
