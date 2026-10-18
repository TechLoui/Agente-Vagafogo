import unittest
from unittest.mock import Mock, patch

import main


class ReservationFlowTests(unittest.TestCase):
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

    def test_site_reservation_lookup_asks_only_cpf_then_summarizes_in_chat(self):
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
        self.assertIn("CPF do titular", first.resposta)
        self.assertNotIn("código", first.resposta.lower())
        self.assertIn("20/10/2026", second.resposta)
        self.assertIn("confirmada", second.resposta)
        self.assertNotIn("529", second.resposta)
        self.assertNotIn("Código", second.resposta)
        lookup.assert_called_once()
        self.assertEqual(lookup.call_args.args[1], {"cpf": "52998224725"})
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

    def test_site_lookup_works_with_cpf_as_first_message(self):
        session_id = "site_consulta_direta_teste_123"
        with patch.object(main, "_hydrate_reservation_draft"), \
                patch.object(main, "_execute_agent_tool", return_value={"encontrada": False}) as lookup, \
                patch.object(main, "deepseek_chat") as ai:
            response = main.ask(main.AskRequest(
                pergunta="52998224725", mode="site", session_id=session_id,
            ))
        self.assertIn("Não encontrei", response.resposta)
        lookup.assert_called_once()
        ai.assert_not_called()
        main.sessions.pop(session_id, None)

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

    def test_existing_reservation_change_requires_human_support(self):
        self.assertEqual(
            main._detect_human_support_reason("Fiz uma reserva para 10/10, mas preciso mudar para o dia 11/10"),
            "alteracao_reserva",
        )
        self.assertEqual(
            main._detect_human_support_reason("Quero cancelar minha reserva e pedir reembolso"),
            "cancelamento_reserva",
        )
        self.assertIsNone(main._detect_human_support_reason("Qual o horario do brunch?"))

    def test_handoff_claim_in_reply_is_detected_as_safety_net(self):
        self.assertTrue(main._reply_claims_human_handoff("Encaminhei seu atendimento para nossa equipe."))
        self.assertFalse(main._reply_claims_human_handoff("Nossa equipe funciona todos os dias."))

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
