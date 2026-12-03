"""Pending PIX edits use the original reservation/payment, with no real APIs."""

import unittest
from copy import deepcopy
from unittest.mock import patch

import main
from test_child_ages import CATALOG
from test_context_dialogues import Dialogue, booking


ORIGINAL_AGES = [6, 7, 8, 9, 10, 11, 12]


def pending_pix(**changes):
    return booking(
        participantesPorTipo={"adult": 12, "child": 7},
        idadesPorTipo={"child": list(ORIGINAL_AGES)},
        confirmouResumo=True,
        formaPagamento="PIX",
        reservaId="original-reservation",
        pagamentoId="original-payment",
        pixCopiaCola="old-pix-payload",
        **changes,
    )


def ready_quote(value=2480):
    return {"disponivel": True, "prontoParaPagamento": True, "requisitosPendentes": [],
            "oferta": {"nome": "Brunch + Trilha"}, "valor": value, "participantes": 20}


def corrected_result(**changes):
    return {"reservaId": "original-reservation", "pagamentoId": "original-payment", "valor": 2480,
            "cobranca": {"id": "original-payment", "pixKey": "corrected-pix-payload",
                         "qrCodeImage": "data:image/png;base64,AA=="}, **changes}


class PixCorrectionDialogue(Dialogue):
    def available(self):
        return ready_quote()

    def backend(self, method, path, payload=None):
        if path.endswith("/corrigir-pix"):
            self.calls.append((method, path, deepcopy(payload)))
            self.payments.append((path, deepcopy(payload)))
            return corrected_result()
        return super().backend(method, path, payload)


class PendingPixCorrectionTests(unittest.TestCase):
    def state_for_correction(self):
        draft = main._merge_draft(pending_pix(), {
            "participantesPorTipo": {"child": 8},
            "idadesPorTipo": {"child": [*ORIGINAL_AGES, 10]},
        })
        state = main.SessionState(reservation_draft=draft, reservation_catalog=deepcopy(CATALOG),
                                  verified_phone="5562999999960")
        state.availability_result = ready_quote()
        state.availability_fingerprint = main._availability_fingerprint(draft)
        return state

    def confirm(self, state):
        summary = main._fresh_card_summary_reply(state)
        state.messages.append({"role": "assistant", "content": summary})
        state.current_user_message = "Sim, confirmo."
        self.assertTrue(main._summary_confirmation_is_current(state))
        main._confirm_current_summary(state)

    def test_checklist_keeps_original_ids_and_requires_new_child_age_and_summary(self):
        state = main.SessionState(reservation_draft=pending_pix(), reservation_catalog=deepcopy(CATALOG),
                                  current_user_message="Acrescente mais uma criança de 10 anos.")
        with patch.object(main, "_persist_reservation_draft", return_value={"encontrado": True}):
            result = main._execute_agent_tool("atualizar_checklist_reserva", {
                "participantesPorTipo": {"child": 8}, "confirmouResumo": True,
                "reservaId": "spoof-reservation", "pagamentoId": "spoof-payment",
                "pixCorrecaoPendente": False,
            }, state, "pending", "whatsapp")
        self.assertEqual(state.reservation_draft["reservaId"], "original-reservation")
        self.assertEqual(state.reservation_draft["pagamentoId"], "original-payment")
        self.assertTrue(state.reservation_draft["pixCorrecaoPendente"])
        self.assertFalse(state.reservation_draft["confirmouResumo"])
        self.assertEqual(result["fluxo"]["etapa"], "coletar_idades")
        self.assertEqual(result["fluxo"]["idadesPendentes"][0]["indice"], 7)
        self.assertEqual(state.reservation_draft["idadesPorTipo"]["child"], ORIGINAL_AGES)

    def test_missing_reconfirmation_or_model_confirmation_never_changes_payment(self):
        state = self.state_for_correction()
        with patch.object(main, "_persist_reservation_draft"), patch.object(main, "_vagafogo_request") as request:
            result = main._execute_agent_tool("criar_pix", {"confirmouResumo": True}, state, "pending", "whatsapp")
        self.assertEqual(result["motivo"], "resumo_ainda_nao_confirmado")
        request.assert_not_called()

    def test_confirmed_correction_uses_same_charge_and_verified_identity(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), patch.object(main, "_save_payment_lead"), \
                patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), corrected_result()]) as request:
            result = main._execute_agent_tool("criar_pix", {
                "telefone": "5562111111111", "sessionId": "spoof", "reservaId": "spoof", "pagamentoId": "spoof",
            }, state, "safe-session", "whatsapp")
        self.assertEqual(result["valor"], 2480)
        self.assertEqual(request.call_count, 2)
        method, path, payload = request.call_args.args
        self.assertEqual((method, path), ("POST", "/internal/agente/ferramentas/corrigir-pix"))
        self.assertEqual(payload["reservaId"], "original-reservation")
        self.assertEqual(payload["pagamentoId"], "original-payment")
        self.assertEqual(payload["telefone"], state.verified_phone)
        self.assertEqual(payload["sessionId"], "safe-session")
        self.assertTrue(payload["confirmouResumo"])
        self.assertEqual(payload["participantesPorTipo"], {"adult": 12, "child": 8})
        self.assertEqual(payload["idadesPorTipo"]["child"][-1], 10)
        self.assertEqual(state.forced_reply, "corrected-pix-payload")
        self.assertFalse(state.reservation_draft["pixCorrecaoPendente"])
        self.assertIsNone(state.handoff_request)

    def test_correction_does_not_reuse_old_qr_or_link_even_after_reload(self):
        state = self.state_for_correction()
        state = main.SessionState(reservation_draft=deepcopy(state.reservation_draft), reservation_catalog=CATALOG)
        with patch.object(main, "_vagafogo_request") as request:
            self.assertFalse(main._restore_existing_pix_delivery(state, "pending", "whatsapp"))
            result = main._execute_agent_tool("obter_link_pix", {}, state, "pending", "whatsapp")
        request.assert_not_called()
        self.assertEqual(result["motivo"], "correcao_pix_pendente")
        self.assertIsNone(state.outbound_media)
        self.assertEqual(main._reservation_flow_snapshot(state.reservation_draft, state)["etapa"], "validar_disponibilidade")

    def test_unchanged_pix_is_replayed_without_new_provider_write(self):
        state = main.SessionState(reservation_draft=pending_pix())
        with patch.object(main, "_vagafogo_request") as request:
            result = main._execute_agent_tool("criar_pix", {}, state, "pending", "whatsapp")
        request.assert_not_called()
        self.assertTrue(result["reutilizado"])
        self.assertEqual(state.forced_reply, "old-pix-payload")

    def test_paid_and_refund_requests_still_require_human_support(self):
        state = self.state_for_correction()
        state.reservation_draft["reservaConfirmada"] = True
        with patch.object(main, "_vagafogo_request") as request:
            result = main._execute_agent_tool("criar_pix", {}, state, "pending", "whatsapp")
        request.assert_not_called()
        self.assertEqual(result["motivo"], "reserva_ja_confirmada")
        for message in ("Quero estorno da minha reserva", "Quero falar com um atendente", "Já paguei o PIX e quero corrigir a reserva"):
            state = self.state_for_correction()
            state.current_user_message = message
            self.assertFalse(main._unpaid_pix_edit_requested(message, state))
            main._execute_agent_tool("encaminhar_atendimento_humano", {"motivo": "problema_pagamento"}, state, "pending", "whatsapp")
            self.assertIsNotNone(state.handoff_request)

    def test_mere_unpaid_edit_never_pauses_for_human_support(self):
        state = main.SessionState(reservation_draft=pending_pix(), current_user_message="Preciso alterar os participantes da reserva: mais uma criança de 10 anos.")
        self.assertTrue(main._editing_unpaid_reservation(state.current_user_message, state))
        self.assertFalse(main._reschedule_turn_requested("Quero mudar a data da minha reserva", state))
        for reason in ("alteracao_reserva", "problema_pagamento", "excecao_operacional"):
            result = main._execute_agent_tool("encaminhar_atendimento_humano", {"motivo": reason}, state, "pending", "whatsapp")
            self.assertFalse(result["encaminhado"])
            self.assertIsNone(state.handoff_request)
        self.assertTrue(main._editing_unpaid_reservation(
            "Já reservei pelo PIX, mas ainda não paguei. Preciso acrescentar uma criança de 10 anos.", state,
        ))
        self.assertFalse(main._pix_nonparticipant_change_requested("Preciso corrigir os participantes do brunch: mais uma criança de 10 anos."))

    def test_revalidated_price_change_requires_another_summary_confirmation(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_vagafogo_request", return_value=ready_quote(2500)) as request:
            result = main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
        request.assert_called_once()
        self.assertEqual(result["motivo"], "valor_corrigido_alterado")
        self.assertFalse(state.reservation_draft["confirmouResumo"])
        self.assertEqual(result["fluxo"]["etapa"], "confirmar_resumo")

    def test_network_failure_preserves_pending_correction_and_original_identity(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), RuntimeError("offline")]):
            with self.assertRaisesRegex(RuntimeError, "offline"):
                main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
        self.assertTrue(state.reservation_draft["pixCorrecaoPendente"])
        self.assertEqual(state.reservation_draft["reservaId"], "original-reservation")
        self.assertEqual(state.reservation_draft["pagamentoId"], "original-payment")
        self.assertIsNone(state.handoff_request)
        self.assertIsNone(state.outbound_media)

    def test_provider_cannot_replace_original_identity_in_correction_response(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), corrected_result(reservaId="different")]):
            with self.assertRaisesRegex(RuntimeError, "IDENTITY_MISMATCH"):
                main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
        self.assertEqual(state.reservation_draft["reservaId"], "original-reservation")
        self.assertIsNone(state.outbound_media)

    def test_reconciliation_keeps_original_ids_and_withholds_both_pix_payloads(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), {
                    "status": "reconciling", "reservaId": "original-reservation", "operationId": "operation-test",
                }]):
            result = main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
        self.assertTrue(result["processando"])
        self.assertTrue(state.reservation_draft["pixCorrecaoPendente"])
        self.assertEqual(state.reservation_draft["pagamentoId"], "original-payment")
        self.assertIn("conferida", state.forced_reply)
        self.assertNotIn("old-pix-payload", state.forced_reply)
        self.assertIsNone(state.outbound_media)
        self.assertIsNone(state.handoff_request)

    def test_server_detected_paid_pix_routes_to_team_without_another_charge(self):
        state = self.state_for_correction()
        self.confirm(state)
        with patch.object(main, "_persist_reservation_draft"), \
                patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), RuntimeError("AGENT_PIX_ALREADY_PAID")]) as request:
            result = main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
        self.assertEqual(request.call_count, 2)
        self.assertEqual(result["motivo"], "reserva_ja_paga")
        self.assertTrue(state.reservation_draft["reservaConfirmada"])
        self.assertEqual(state.handoff_request["motivo"], "alteracao_reserva")
        self.assertIn("não fiz uma nova cobrança nem um estorno", state.forced_reply)
        self.assertIsNone(state.outbound_media)

    def test_payment_completed_during_correction_never_sends_a_new_qr(self):
        for status in ("PAID", "RECEIVED", "CONFIRMED"):
            state = self.state_for_correction()
            self.confirm(state)
            result = corrected_result(cobranca={"id": "original-payment", "status": status, "pixKey": "paid-do-not-send"})
            with self.subTest(status=status), patch.object(main, "_persist_reservation_draft"), \
                    patch.object(main, "_vagafogo_request", side_effect=[ready_quote(), result]):
                response = main._execute_agent_tool("corrigir_reserva_pix", {}, state, "pending", "whatsapp")
            self.assertTrue(response["pagamentoConfirmado"])
            self.assertNotIn("paid-do-not-send", state.forced_reply)
            self.assertIn("não é necessário", state.forced_reply.lower())
            self.assertIsNone(state.outbound_media)
            self.assertIsNone(state.handoff_request)

    def test_pending_pix_is_restored_after_restart_without_losing_correction_context(self):
        with PixCorrectionDialogue(self, pending_pix()) as chat:
            main.sessions.pop(chat.session_id)
            response = chat.turn("Quero alterar os participantes da minha reserva: 12 adultos e 8 crianças, a nova criança tem 10 anos.", [
                ("atualizar_checklist_reserva", {"participantesPorTipo": {"child": 8}, "idadesPorTipo": {"child": [*ORIGINAL_AGES, 10]}}),
                ("consultar_disponibilidade", {}),
            ], answer="Confira o resumo corrigido.")
            self.assertIsNone(response.remarcacao)
            self.assertIsNone(response.handoff)
            self.assertEqual(chat.state.reservation_draft["participantesPorTipo"], {"adult": 12, "child": 8})
            self.assertEqual(chat.state.reservation_draft["reservaId"], "original-reservation")
            self.assertTrue(chat.state.reservation_draft["pixCorrecaoPendente"])
            self.assertFalse(any(path.endswith("/remarcacao") for _, path, _ in chat.calls))
            self.assertEqual(chat.payments, [])

    def test_other_pending_pix_changes_are_preserved_for_team_review(self):
        for update in ({"data": "2026-12-20"}, {"horariosPorPacote": {"brunch": "13:00"}},
                       {"nome": "Outra pessoa"}, {"formaPagamento": "CREDIT_CARD"}, {"ofertaId": "other"}):
            for tool in ("atualizar_checklist_reserva", "consultar_disponibilidade", "criar_pix"):
                state = main.SessionState(reservation_draft=pending_pix())
                original = deepcopy(state.reservation_draft)
                with self.subTest(update=update, tool=tool), patch.object(main, "_vagafogo_request") as request:
                    result = main._execute_agent_tool(tool, update, state, "pending", "whatsapp")
                request.assert_not_called()
                self.assertEqual(result["motivo"], "alteracao_pix_exige_equipe")
                self.assertEqual(state.reservation_draft, original)
        with PixCorrectionDialogue(self, pending_pix()) as chat:
            response = chat.turn("Quero mudar a data da minha reserva para 20/12/2026.", answer="A equipe pode avaliar essa alteração.")
            self.assertEqual(response.handoff["motivo"], "alteracao_reserva")
            self.assertIsNone(response.remarcacao)
            self.assertEqual(chat.state.reservation_draft["data"], "2026-12-19")
        with patch.object(main, "_vagafogo_request") as request:
            state = main.SessionState(reservation_draft=pending_pix())
            response = main._execute_agent_tool("gerar_link_cartao", {}, state, "pending", "whatsapp")
        request.assert_not_called()
        self.assertEqual(response["motivo"], "pix_pendente_ja_existente")

    def test_real_ask_updates_twenty_people_then_reconfirms_and_replays_same_pix(self):
        with PixCorrectionDialogue(self, pending_pix()) as chat:
            response = chat.turn("Acrescente mais uma criança de 10 anos. Serão 12 adultos e 8 crianças.", [
                ("atualizar_checklist_reserva", {"participantesPorTipo": {"child": 8}, "idadesPorTipo": {"child": [*ORIGINAL_AGES, 10]}}),
                ("consultar_disponibilidade", {}),
            ], answer="Confira o resumo corrigido.")
            self.assertIn("2.480,00", response.resposta)
            self.assertIn("Criança: 8", response.resposta)
            self.assertIsNone(response.handoff)
            self.assertEqual(chat.payments, [])
            response = chat.turn("Sim, pode gerar o PIX.", answer=None)
            self.assertEqual(response.resposta, "corrected-pix-payload")
            self.assertIsNone(response.handoff)
            self.assertEqual(len(chat.payments), 1)
            self.assertTrue(chat.payments[0][0].endswith("/corrigir-pix"))
            response = chat.turn("Pode enviar o PIX novamente?", answer=None)
            self.assertEqual(response.resposta, "corrected-pix-payload")
            self.assertEqual(len(chat.payments), 1)


if __name__ == "__main__":
    unittest.main()
