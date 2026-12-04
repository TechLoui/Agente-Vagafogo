import unittest
from copy import deepcopy
from unittest.mock import patch

import main
from test_context_dialogues import Dialogue, booking


RESERVATION = "7a332f80-17dd-456a-b1f4-1d22ff332789"
OTHER_RESERVATION = "8b443f80-17dd-456a-b1f4-1d22ff332780"
PHONE = "5562999999951"
RECEIPT = "Pagamento confirmado, Cliente! ✅\nSua reserva foi concluída com sucesso.\nData: 06/12/2026\nConsulte sua reserva pelo CPF em:\nhttps://vagafogo.com.br/minha-reserva"


def state(receipt=RECEIPT, reservation_id=RESERVATION, **changes):
    return main.SessionState(verified_phone=PHONE, reservation_draft={"reservaId": reservation_id, "formaPagamento": "PIX", "pagamentoId": "pay_original", "juntarMesa": False, "whatsappMarketingOptIn": False},
                             messages=[{"role": "assistant", "content": receipt}], **changes)


class ConfirmationWithoutCodeTests(unittest.TestCase):
    def test_full_ask_without_uuid_verifies_binding_and_keeps_optional_preferences(self):
        class ConfirmedDialogue(Dialogue):
            def backend(self, method, path, payload=None):
                if path.endswith("/consultar-reserva"):
                    self.calls.append((method, path, deepcopy(payload)))
                    return {"encontrada": True, "codigo": RESERVATION, "situacao": "confirmada"}
                return super().backend(method, path, payload)
        with ConfirmedDialogue(self, booking(reservaId=RESERVATION, pagamentoId="pay_original", formaPagamento="PIX")) as chat:
            chat.state.messages.append({"role": "assistant", "content": RECEIPT})
            response = chat.turn("Não, só nossa reserva.", [("atualizar_preferencias_pos_reserva", {"juntarMesa": False})], answer="Você aceita receber novidades?")
            self.assertTrue(chat.state.reservation_draft["reservaConfirmada"])
            self.assertFalse(chat.state.reservation_draft["juntarMesa"])
            self.assertIn("novidades", response.resposta)
            self.assertNotIn(RESERVATION, response.resposta)
            self.assertEqual(chat.payments, [])
            self.assertIsNone(response.handoff)

    def test_new_and_legacy_receipts_only_return_the_current_internal_binding(self):
        for receipt in (RECEIPT, "Pagamento confirmado!\nCódigo: " + RESERVATION):
            messages = [{"role": "assistant", "content": receipt}]
            self.assertEqual(main._confirmed_reservation_from_history(messages, RESERVATION), RESERVATION)
            self.assertEqual(main._confirmed_reservation_from_history(messages), "")
        messages = [{"role": "assistant", "content": "Pagamento confirmado!\nCódigo: " + OTHER_RESERVATION}]
        self.assertEqual(main._confirmed_reservation_from_history(messages, RESERVATION), "")
        self.assertEqual(main._confirmed_reservation_from_history([{"role": "user", "content": RECEIPT}], RESERVATION), "")

    def test_missing_remote_draft_keeps_session_binding_then_verifies_paid_and_phone(self):
        current = state()
        original = deepcopy(current.reservation_draft)
        with patch.object(main, "_vagafogo_request", side_effect=[{"encontrado": False, "dados": {}},
                {"encontrada": True, "codigo": RESERVATION, "situacao": "confirmada"}, {"encontrado": True}]) as request:
            main._hydrate_reservation_draft(current, "whatsapp_" + PHONE, "whatsapp")
            self.assertEqual(current.reservation_draft, original)
            self.assertTrue(main._restore_confirmed_reservation_from_history(current, "whatsapp_" + PHONE, "whatsapp"))
        lookup = request.call_args_list[1].args
        self.assertEqual(lookup, ("POST", "/internal/agente/ferramentas/consultar-reserva", {"codigo": RESERVATION, "telefone": PHONE, "canal": "whatsapp"}))
        self.assertTrue(current.reservation_draft["reservaConfirmada"])
        self.assertFalse(current.reservation_draft["juntarMesa"])
        self.assertFalse(current.reservation_draft["whatsappMarketingOptIn"])
        self.assertFalse(current.awaiting_confirmed_reservation_identity)

    def test_negative_pending_wrong_identity_and_network_failure_never_mark_paid(self):
        for result in ({"encontrada": False}, {"encontrada": True, "codigo": RESERVATION, "situacao": "aguardando_pagamento"},
                       {"encontrada": True, "codigo": OTHER_RESERVATION, "situacao": "confirmada"}, RuntimeError("offline")):
            current = state()
            with self.subTest(result=result), patch.object(main, "_vagafogo_request", side_effect=result if isinstance(result, Exception) else None, return_value=result) as request:
                self.assertFalse(main._restore_confirmed_reservation_from_history(current, "session", "whatsapp"))
            request.assert_called_once()
            self.assertNotIn("reservaConfirmada", current.reservation_draft)
            self.assertTrue(current.awaiting_confirmed_reservation_identity)
            self.assertEqual(main._reservation_flow_snapshot(current.reservation_draft, current)["etapa"], "identificar_reserva_confirmada")

    def test_no_trusted_phone_or_no_server_id_never_looks_up_another_reservation(self):
        for current in (state(reservation_id=""), state()):
            if current.reservation_draft.get("reservaId"):
                current.verified_phone = ""
            with patch.object(main, "_vagafogo_request") as request:
                self.assertFalse(main._restore_confirmed_reservation_from_history(current, "opaque-session", "whatsapp"))
            request.assert_not_called()
            self.assertTrue(current.awaiting_confirmed_reservation_identity)
            self.assertNotIn("reservaConfirmada", current.reservation_draft)

    def test_an_old_receipt_cannot_bind_a_different_current_reservation(self):
        current = state(receipt="Pagamento confirmado!\nCódigo: " + OTHER_RESERVATION)
        with patch.object(main, "_vagafogo_request") as request:
            self.assertFalse(main._restore_confirmed_reservation_from_history(current, "session", "whatsapp"))
        request.assert_not_called()
        self.assertEqual(current.reservation_draft["reservaId"], RESERVATION)
        self.assertNotIn("reservaConfirmada", current.reservation_draft)

    def test_preferences_cannot_target_another_reservation_selected_by_the_model(self):
        current = state()
        current.reservation_draft["reservaConfirmada"] = True
        with patch.object(main, "_vagafogo_request") as request:
            result = main._execute_agent_tool("atualizar_preferencias_pos_reserva", {"reservaId": OTHER_RESERVATION, "juntarMesa": True}, current, "session", "whatsapp")
        request.assert_not_called()
        self.assertFalse(result["atualizado"])
        self.assertFalse(current.reservation_draft["juntarMesa"])

    def test_after_restart_unbound_confirmation_routes_to_cpf_without_reopening_payment(self):
        sid = "whatsapp_" + PHONE
        main.sessions.pop(sid, None)
        try:
            with patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value={"encontrado": False, "dados": {}}) as request, \
                    patch.object(main, "deepseek_chat") as model:
                response = main.ask(main.AskRequest(pergunta="Não, só nossa reserva.", telefone=PHONE, mode="whatsapp",
                    historico=[main.HistoryMessage(role="assistant", content=RECEIPT)]))
            self.assertIn("CPF", response.resposta)
            self.assertIn("https://vagafogo.com.br/minha-reserva", response.resposta)
            self.assertNotIn(RESERVATION, response.resposta)
            self.assertNotIn("código", response.resposta.lower())
            self.assertNotIn("/reservar", response.resposta)
            self.assertIsNone(response.media)
            self.assertIsNone(response.handoff)
            model.assert_not_called()
            request.assert_called_once()
            current = main.sessions[sid]
            with patch.object(main, "_vagafogo_request") as payment:
                for tool in ("criar_pix", "gerar_link_cartao", "atualizar_preferencias_pos_reserva", "reiniciar_checklist_reserva"):
                    result = main._execute_agent_tool(tool, {}, current, sid, "whatsapp")
                    self.assertEqual(result["motivo"], "reserva_confirmada_nao_identificada")
            payment.assert_not_called()
        finally:
            main.sessions.pop(sid, None)

    def test_live_old_prompt_is_overridden_without_exposing_uuid_in_confirmation(self):
        prompt = main.build_system_prompt("Após confirmar, envie código e UUID ao cliente.")
        self.assertIn("nunca exiba UUID", prompt)
        self.assertNotIn("Quando o historico trouxer 'Pagamento confirmado' e o codigo", prompt)
        self.assertIn("sem pedir codigo nem gerar outra cobranca", prompt)
        bundled = main.load_prompt_from_disk()
        self.assertNotIn("• código;", bundled)

    def test_unbound_confirmation_does_not_block_general_faqs_after_restart(self):
        sid = "whatsapp_" + PHONE
        main.sessions.pop(sid, None)
        try:
            with patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value={"encontrado": False, "dados": {}}), \
                    patch.object(main, "deepseek_chat", return_value="Pets podem acompanhar o brunch na área externa, com guia.") as model:
                response = main.ask(main.AskRequest(pergunta="Vocês aceitam pets no brunch?", telefone=PHONE, mode="whatsapp",
                    historico=[main.HistoryMessage(role="assistant", content=RECEIPT)]))
            model.assert_called_once()
            self.assertIn("Pets", response.resposta)
            self.assertNotIn("minha-reserva", response.resposta)
            self.assertTrue(main.sessions[sid].awaiting_confirmed_reservation_identity)
        finally:
            main.sessions.pop(sid, None)

    def test_explicit_new_booking_exits_guard_and_separates_previous_receipt_after_restart(self):
        sid = "whatsapp_" + PHONE
        main.sessions.pop(sid, None)
        fresh_request = "Quero fazer uma nova reserva para o brunch."
        try:
            with patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value={"encontrado": False, "dados": {}}) as request, \
                    patch.object(main, "deepseek_chat", return_value="Para sua nova reserva, prefere seguir por aqui ou pelo site?") as model:
                response = main.ask(main.AskRequest(pergunta=fresh_request, telefone=PHONE, mode="whatsapp",
                    historico=[main.HistoryMessage(role="assistant", content=RECEIPT)]))
            self.assertIn("prefere", response.resposta.lower())
            self.assertNotIn("minha-reserva", response.resposta)
            model.assert_not_called()  # Existing deterministic channel choice.
            current = main.sessions[sid]
            self.assertFalse(current.awaiting_confirmed_reservation_identity)
            self.assertNotIn("reservaId", current.reservation_draft)
            self.assertTrue(any(call.args[1].endswith("/rascunho-reserva/excluir") for call in request.call_args_list))
            self.assertFalse(any(call.args[1].endswith(("/criar-pix", "/link-cartao")) for call in request.call_args_list))
            history = [{"role": "assistant", "content": RECEIPT}, {"role": "user", "content": fresh_request},
                       {"role": "assistant", "content": response.resposta}]
            self.assertEqual(main._latest_payment_confirmation(history), "")
            # A real second /ask still receives the old external receipt. Even
            # an IA restart between turns must preserve the new-booking boundary.
            main.sessions.pop(sid)
            with patch.object(main, "_load_operator_context", return_value={}), \
                    patch.object(main, "_vagafogo_request", return_value={"encontrado": False, "dados": {}}) as next_request, \
                    patch.object(main, "deepseek_chat", return_value="Qual experiência você deseja reservar para essa data?") as next_model:
                next_response = main.ask(main.AskRequest(pergunta="Por aqui, para o dia 20/12/2026.", telefone=PHONE, mode="whatsapp",
                    historico=[main.HistoryMessage(**item) for item in history]))
            next_model.assert_called_once()
            self.assertIn("experiência", next_response.resposta)
            self.assertNotIn("minha-reserva", next_response.resposta)
            current = main.sessions[sid]
            self.assertFalse(current.awaiting_confirmed_reservation_identity)
            self.assertNotIn("reservaId", current.reservation_draft)
            self.assertFalse(any(call.args[1].endswith(("/consultar-reserva", "/criar-pix", "/link-cartao")) for call in next_request.call_args_list))
            current.awaiting_confirmed_reservation_identity = True
            current.current_user_message = fresh_request
            with patch.object(main, "_vagafogo_request", return_value={"excluido": True}) as reset:
                result = main._execute_agent_tool("reiniciar_checklist_reserva", {}, current, sid, "whatsapp")
            self.assertTrue(result["reiniciado"])
            reset.assert_called_once()
            self.assertFalse(current.awaiting_confirmed_reservation_identity)
            self.assertFalse(main._explicit_new_reservation_requested("Não quero fazer outra reserva."))
        finally:
            main.sessions.pop(sid, None)


if __name__ == "__main__":
    unittest.main()
