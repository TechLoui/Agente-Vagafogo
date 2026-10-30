import unittest
from unittest.mock import patch

import main


class RescheduleStatusTests(unittest.TestCase):
    def test_mara_progress_complaint_without_local_context_looks_up_durable_request(self):
        messages = [
            "Não consigo visualizar o andamento da remarcação",
            "Qual o status da remarcação?",
            "A troca da data foi aprovada?",
        ]
        for index, (mode, information_only) in enumerate([("site", False), ("whatsapp", False), ("whatsapp", True)]):
            for message_index, message in enumerate(messages):
                phone = str(5562999999700 + index * 10 + message_index)
                sid = f"site_mara_reschedule_{index}_{message_index}"
                actual_sid = f"whatsapp_{phone}" if mode == "whatsapp" else sid
                main.sessions.pop(actual_sid, None)
                result = {"status": "aguardando_autorizacao", "resposta": "Seu pedido está aguardando autorização do Uirá.", "solicitacaoId": "request-persisted"}
                with self.subTest(mode=mode, info=information_only, message=message), \
                        patch.object(main, "_load_operator_context", return_value={}), \
                        patch.object(main, "_hydrate_reservation_draft") as hydrate, \
                        patch.object(main, "_save_lead_snapshot") as lead, \
                        patch.object(main, "deepseek_chat") as ai, \
                        patch.object(main, "_vagafogo_request", return_value=result) as request:
                    response = main.ask(main.AskRequest(pergunta=message, session_id=sid, telefone=phone, mode=mode, information_only=information_only))
                self.assertEqual(response.resposta, result["resposta"])
                self.assertIsNone(response.handoff)
                self.assertIsNone(response.booking_ui)
                self.assertEqual(response.remarcacao["status"], "aguardando_autorizacao")
                self.assertEqual(request.call_args.args[:2], ("POST", "/internal/agente/ferramentas/remarcacao"))
                payload = request.call_args.args[2]
                self.assertTrue(payload["consultarPendente"])
                for field in ("cpf", "codigo", "dataAtual", "novaData", "novoHorario", "horariosPorPacote", "reservaId"):
                    self.assertNotIn(field, payload)
                hydrate.assert_not_called()
                lead.assert_not_called()
                ai.assert_not_called()
                main.sessions.pop(actual_sid, None)

    def test_dates_in_status_questions_never_replace_the_requested_schedule(self):
        question = "Qual o andamento da remarcação para 01/11/2026 às 11h?"
        for mode in ("site", "whatsapp"):
            for status in (None, "dados_pendentes", "aguardando_autorizacao", "aprovada", "negada"):
                context = {"status": status, "proximoCampo": "novaData"} if status else {}
                state = main.SessionState(current_mode=mode, current_user_message=question, verified_phone="5562999999740", reschedule_context=context)
                result = {"status": "aguardando_autorizacao", "resposta": "Ainda aguardando autorização."}
                with self.subTest(mode=mode, status=status), patch.object(main, "_vagafogo_request", return_value=result) as request:
                    self.assertTrue(main._reschedule_turn_requested(question, state))
                    self.assertEqual(main._reschedule_arguments(question, context, mode), {"consultarPendente": True})
                    main._execute_agent_tool("solicitar_remarcacao_reserva", {
                        "novaData": "2030-01-01", "novoHorario": "13:00", "cpf": "52998224725", "codigo": "ABC12345",
                        "horariosPorPacote": {"brunch": "13:00"},
                    }, state, "status_not_a_new_target", mode)
                payload = request.call_args.args[2]
                self.assertTrue(payload["consultarPendente"])
                for field in ("cpf", "codigo", "novaData", "novoHorario", "horariosPorPacote"):
                    self.assertNotIn(field, payload)
                self.assertIsNone(state.handoff_request)

    def test_pending_status_keeps_policy_financial_and_unrelated_questions_on_their_routes(self):
        messages = [
            "Como funciona a remarcação?",
            "Qual o prazo para remarcar minha reserva?",
            "Quero saber as regras da remarcação",
            "Qual o status do meu pagamento?",
            "O Pix já foi confirmado?",
            "Como está o clima amanhã?",
            "Pode verificar os preços do brunch?",
            "O aniversariante tem desconto?",
            "Quero falar com um atendente sobre a remarcação",
            "Quero cancelar minha reserva",
            "Estou tentando ligar mas não atende",
            "Não quero remarcar minha reserva",
            "Obrigado",
            "...",
        ]
        state = main.SessionState(current_mode="site", reschedule_context={"status": "aguardando_autorizacao"})
        for message in messages:
            with self.subTest(message=message):
                self.assertFalse(main._message_requests_reschedule_status(message, state.reschedule_context))
                self.assertFalse(main._reschedule_turn_requested(message, state))
        self.assertTrue(main._reschedule_turn_requested("Alguma novidade da autorização?", state))
        self.assertTrue(main._reschedule_turn_requested("Como está o andamento?", state))
        self.assertFalse(main._reschedule_turn_requested("Alguma novidade?", main.SessionState()))

    def test_explicit_change_and_collection_still_send_only_the_new_fields(self):
        state = main.SessionState(current_mode="site", reschedule_context={"status": "aguardando_autorizacao"})
        message = "Quero mudar minha reserva para 02/11/2026 às 13h"
        self.assertTrue(main._reschedule_turn_requested(message, state))
        self.assertFalse(main._message_requests_reschedule_status(message, state.reschedule_context))
        self.assertEqual(main._reschedule_arguments(message, state.reschedule_context, "site"), {"novaData": "2026-11-02", "novoHorario": "13:00"})
        state.reschedule_context = {"status": "dados_pendentes", "proximoCampo": "novaData"}
        self.assertTrue(main._reschedule_turn_requested("Pode ser 02/11/2026?", state))
        self.assertEqual(main._reschedule_arguments("Pode ser 02/11/2026?", state.reschedule_context, "site"), {"novaData": "2026-11-02"})
        for message in ["Queria alterar a data da minha reserva para 02/11/2026", "Podem remarcar minha reserva para 02/11/2026?", "Poderiam alterar o horário da reserva para 11h?", "Queríamos remarcar nossa reserva para amanhã"]:
            with self.subTest(action=message):
                self.assertTrue(main._message_requests_reschedule(message))
                self.assertTrue(main._reschedule_turn_requested(message, state))
        for message in ["Queria saber se posso remarcar minha reserva", "Não queria alterar a data da reserva", "Se eu queria alterar a data, como funcionaria?", "Podem remarcar a reserva até quantos dias antes?", "Poderiam alterar o horário segundo qual regra?"]:
            with self.subTest(policy=message):
                self.assertFalse(main._message_requests_reschedule(message))

    def test_inexistent_or_terminal_result_remains_authoritative_without_handoff(self):
        for status in ("aprovada", "negada", "exige_atendimento"):
            state = main.SessionState(current_mode="site", current_user_message="Não consigo visualizar o andamento da remarcação")
            result = {"status": status, "resposta": f"Resposta confirmada do backend: {status}."}
            with self.subTest(status=status), patch.object(main, "_vagafogo_request", return_value=result) as request:
                main._execute_agent_tool("encaminhar_atendimento_humano", {"motivo": "alteracao_reserva"}, state, "status_site_legacy", "site")
                response = main._reschedule_response(state, "status_site_legacy")
            self.assertEqual(response.resposta, result["resposta"])
            self.assertEqual(response.remarcacao["status"], status)
            self.assertIsNone(response.handoff)
            self.assertTrue(request.call_args.args[2]["consultarPendente"])
            request.assert_called_once()

    def test_missing_legacy_request_starts_verified_collection_once_without_inventing_a_target(self):
        for mode, field in [("site", "cpf"), ("whatsapp", "codigo")]:
            state = main.SessionState(current_mode=mode, verified_phone="5562999999741",
                                      current_user_message="Já pedi remarcação para 01/11/2026 às 11h, não consigo visualizar o andamento")
            missing = {"status": "inexistente", "resposta": "Não há pedido neste atendimento."}
            collecting = {"status": "dados_pendentes", "proximoCampo": field, "resposta": f"Informe somente {field} para localizar a reserva."}
            with self.subTest(mode=mode), patch.object(main, "_vagafogo_request", side_effect=[missing, collecting]) as request:
                result = main._execute_agent_tool("solicitar_remarcacao_reserva", {}, state, "legacy_status_site", mode)
            self.assertEqual(result, collecting)
            self.assertEqual(state.reschedule_context["proximoCampo"], field)
            self.assertIsNone(state.handoff_request)
            self.assertEqual(request.call_count, 2)
            self.assertTrue(request.call_args_list[0].args[2]["consultarPendente"])
            self.assertNotIn("consultarPendente", request.call_args_list[1].args[2])
            for call in request.call_args_list:
                for changed_field in ("novaData", "novoHorario", "horariosPorPacote", "cpf", "codigo", "reservaId"):
                    self.assertNotIn(changed_field, call.args[2])
        state = main.SessionState(current_user_message="Qual andamento da remarcação?")
        with patch.object(main, "_vagafogo_request", return_value=missing) as request:
            result = main._execute_agent_tool("solicitar_remarcacao_reserva", {}, state, "legacy_lookup_only_once", "site")
        self.assertEqual(result, missing)
        self.assertEqual(request.call_count, 2, "não repete indefinidamente se coleta também devolver inexistente")
