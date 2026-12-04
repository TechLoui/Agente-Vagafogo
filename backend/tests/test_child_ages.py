import json
import unittest
from copy import deepcopy
from unittest.mock import Mock, patch

import main
from reservation_ages import age_requirements, collect_age_reply


CATALOG = {
    "tiposClientes": [
        {"id": "adult", "nome": "Adulto"},
        {"id": "child", "nome": "Criança", "perguntarIdade": False, "idadeMinima": 6, "idadeMaxima": 12},
        {"id": "free", "nome": "Não pagante", "idadeMinima": "0", "idadeMaxima": "3"},
    ],
    "pacotes": [{"id": "brunch", "nome": "Brunch"}, {"id": "trilha", "nome": "Trilha"}],
    "combos": [{"id": "combo", "nome": "Brunch + Trilha", "pacoteIds": ["brunch", "trilha"]}],
}
COUNTS = {"adult": 2, "child": 2, "free": 1}
TIMES = {"brunch": "10:00", "trilha": "11:00"}
AGES = {"child": [6, 12], "free": [0]}


class ChildAgeTests(unittest.TestCase):
    def test_blank_decimal_bool_and_out_of_range_never_complete_age_stage(self):
        for value in (None, "", " ", 5, 13, 6.5, True, {}, [], "7.0", "7e0", float("nan"), float("inf")):
            draft = {"participantesPorTipo": {"child": 1}, "idadesPorTipo": {"child": [value]}}
            with self.subTest(value=value):
                self.assertEqual(age_requirements(draft, CATALOG)[0]["indice"], 0)
        self.assertEqual(age_requirements({"participantesPorTipo": COUNTS, "idadesPorTipo": AGES}, CATALOG), [])

    def test_uses_configured_bounds_and_one_age_per_person(self):
        draft = {"participantesPorTipo": COUNTS, "idadesPorTipo": {"child": [6]}}
        pending = age_requirements(draft, CATALOG)
        self.assertEqual([(item["tipoId"], item["indice"], item["min"], item["max"]) for item in pending],
                         [("child", 1, 6, 12), ("free", 0, 0, 3)])
        self.assertEqual(collect_age_reply("12 anos", draft, CATALOG), {"idadesPorTipo": {"child": [6, 12]}})
        self.assertEqual(collect_age_reply("21/11/2026", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("2 adultos e 1 criança", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("52998224725", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("12/11", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("-1 ano", draft, CATALOG), {})

    def test_count_corrections_discard_removed_ages_without_losing_other_categories_or_times(self):
        original = {"participantesPorTipo": COUNTS, "idadesPorTipo": AGES, "horariosPorPacote": TIMES}
        changed = main._merge_draft(original, {"participantesPorTipo": {"child": 1}})
        self.assertEqual(changed["idadesPorTipo"], {"child": [6], "free": [0]})
        self.assertEqual(changed["participantesPorTipo"], {"adult": 2, "child": 1, "free": 1})
        self.assertEqual(changed["horariosPorPacote"], TIMES)
        grown = main._merge_draft(changed, {"participantesPorTipo": {"child": 2}})
        self.assertEqual(age_requirements(grown, CATALOG)[0]["indice"], 1)
        self.assertEqual(original["idadesPorTipo"], AGES)

    def test_both_payment_tools_are_blocked_even_if_cached_availability_claims_ready(self):
        for method, tool in (("PIX", "criar_pix"), ("CREDIT_CARD", "gerar_link_cartao")):
            state = main.SessionState(verified_phone="5562999999999", reservation_catalog=CATALOG)
            state.reservation_draft = {
                "canalConclusao": "whatsapp", "tipoOferta": "combo", "ofertaId": "combo",
                "data": "2026-11-21", "horariosPorPacote": TIMES, "participantesPorTipo": COUNTS,
                "nome": "Cliente Teste", "email": "cliente@example.com", "cpf": "52998224725",
                "temPet": False, "confirmouResumo": True, "formaPagamento": method,
            }
            state.availability_fingerprint = main._availability_fingerprint(state.reservation_draft)
            state.availability_result = {"disponivel": True, "prontoParaPagamento": True, "requisitosPendentes": []}
            with (
                self.subTest(method=method),
                patch.object(main, "_persist_reservation_draft"),
                patch.object(main, "_vagafogo_request") as request,
            ):
                result = main._execute_agent_tool(tool, {}, state, "whatsapp_5562999999999", "whatsapp")
            self.assertEqual(result["fluxo"]["etapa"], "coletar_idades")
            request.assert_not_called()

    def test_full_whatsapp_dialogue_collects_each_age_then_pix_or_card_and_confirmation(self):
        for method, phone in (("PIX", "5562999999981"), ("CREDIT_CARD", "5562999999982")):
            session_id = "whatsapp_" + phone
            main.sessions.pop(session_id, None)
            writes = []
            llm_replies = []
            tool_id = 0

            def tool(name, arguments):
                nonlocal tool_id
                tool_id += 1
                return {"choices": [{"message": {"content": "", "tool_calls": [{
                    "id": str(tool_id), "type": "function",
                    "function": {"name": name, "arguments": json.dumps(arguments)},
                }]}}]}

            def text(answer):
                return {"choices": [{"message": {"content": answer}}]}

            def model(*_args, **_kwargs):
                response = Mock()
                response.status_code = 200
                self.assertTrue(llm_replies, "Unexpected extra model call")
                response.json.return_value = llm_replies.pop(0)
                response.raise_for_status.return_value = None
                return response

            def backend(_method, path, payload=None):
                if path.endswith("/pacotes"):
                    return deepcopy(CATALOG)
                if path.endswith("/rascunho-reserva/salvar"):
                    return {"encontrado": True}
                if path.endswith("/disponibilidade"):
                    self.assertEqual(payload["idadesPorTipo"], AGES)
                    self.assertEqual(payload["participantesPorTipo"], COUNTS)
                    self.assertEqual(payload["horariosPorPacote"], TIMES)
                    return {"disponivel": True, "prontoParaPagamento": True, "requisitosPendentes": [],
                            "valor": 350, "participantes": 5, "oferta": {"nome": "Brunch + Trilha"}}
                if path.endswith("/criar-pix"):
                    writes.append((path, deepcopy(payload)))
                    return {"reservaId": "RESERVA123", "pagamentoId": "pix-mock", "cobranca": {
                        "pixKey": "00020126330014br.gov.bcb.pix", "qrCodeImage": "data:image/png;base64,AA==",
                    }}
                if path.endswith("/link-cartao"):
                    writes.append((path, deepcopy(payload)))
                    return {"url": "https://vagafogo.com.br/reservar?agent_checkout=mock-card-token"}
                if path.endswith("/preferencias-pos-reserva"):
                    return {"atualizado": True}
                if path.endswith("/consultar-reserva"):
                    self.assertEqual(payload["codigo"], "RESERVA123")
                    self.assertEqual(payload["telefone"], phone)
                    return {"encontrada": True, "codigo": "RESERVA123", "situacao": "confirmada"}
                raise AssertionError(path)

            def turn(message, replies=()):
                llm_replies.extend(replies)
                result = main.ask(main.AskRequest(
                    pergunta=message, telefone=phone, mode="whatsapp", information_only=False,
                ))
                self.assertEqual(llm_replies, [])
                return result

            try:
                with (
                    self.subTest(method=method),
                    patch.object(main, "DEEPSEEK_API_KEY", "mock-key"),
                    patch.object(main, "_load_operator_context", return_value={}),
                    patch.object(main, "_hydrate_reservation_draft"),
                    patch.object(main, "_save_lead_snapshot", return_value={"registrado": True}),
                    patch.object(main, "_save_payment_lead"),
                    patch.object(main, "_vagafogo_request", side_effect=backend),
                    patch.object(main.requests, "post", side_effect=model),
                ):
                    self.assertIn("Jatobá", turn("Olá").resposta)
                    self.assertIn("WhatsApp", turn("Quero fazer uma reserva").resposta)
                    turn("Por aqui", [tool("listar_experiencias", {}), text("Qual experiência e data vocês preferem?")])
                    response = turn("O combo dia 21/11, brunch às 10h e trilha às 11h. Dois adultos, duas crianças e um não pagante.", [
                        tool("atualizar_checklist_reserva", {
                            "tipoOferta": "combo", "ofertaId": "combo", "data": "2026-11-21",
                            "horariosPorPacote": TIMES, "participantesPorTipo": COUNTS,
                        }), text("Vou continuar sua reserva."),
                    ])
                    self.assertIn("Criança 1", response.resposta)
                    self.assertIn("6 a 12 anos", response.resposta)
                    self.assertIn("Criança 1", turn("5 anos").resposta)
                    self.assertIn("Criança 1", turn("6,5").resposta)
                    self.assertEqual(writes, [])
                    self.assertIn("Criança 2", turn("6").resposta)
                    self.assertIn("Não pagante 1", turn("12 anos").resposta)
                    self.assertIn("0 a 3 anos", turn("4 anos").resposta)
                    turn("0", [tool("consultar_disponibilidade", {}), text("Qual é seu nome, e-mail e CPF? Vocês levam pet?")])
                    turn("Cliente Teste, cliente@example.com, CPF 52998224725. Sem pet.", [
                        tool("atualizar_checklist_reserva", {"nome": "Cliente Teste", "email": "cliente@example.com",
                            "cpf": "52998224725", "temPet": False}),
                        tool("consultar_disponibilidade", {}),
                        text("Resumo: combo em 21/11, brunch 10h e trilha 11h, 5 pessoas, idades 6, 12 e 0. Confirma?"),
                    ])
                    turn("Confirmo, está tudo certo", [
                        tool("atualizar_checklist_reserva", {"confirmouResumo": True}), text("Prefere Pix ou cartão?"),
                    ])
                    response = turn("Pix" if method == "PIX" else "Cartão")
                    self.assertEqual(len(writes), 1)
                    self.assertEqual(writes[0][1]["idadesPorTipo"], AGES)
                    self.assertEqual(writes[0][1]["participantesPorTipo"], COUNTS)
                    self.assertEqual(writes[0][1]["horariosPorPacote"], TIMES)
                    if method == "PIX":
                        self.assertEqual(response.media["type"], "pix")
                        self.assertEqual(response.resposta, "00020126330014br.gov.bcb.pix")
                        self.assertNotIn("asaas", response.resposta.lower())
                    else:
                        self.assertIn("agent_checkout=mock-card-token", response.resposta)
                    state = main.sessions[session_id]
                    state.messages.append({"role": "assistant", "content": "Pagamento confirmado!\nCódigo: RESERVA123"})
                    if method == "PIX":
                        response = turn("Não, só nossa reserva", [
                            tool("atualizar_preferencias_pos_reserva", {"juntarMesa": False}), text("Você aceita receber novidades?"),
                        ])
                        self.assertTrue(state.reservation_draft["reservaConfirmada"])
                    else:
                        # The card handoff returns no reservation ID to this IA
                        # session. A public receipt must not supply ownership.
                        response = turn("Não, só nossa reserva")
                        self.assertTrue(state.awaiting_confirmed_reservation_identity)
                        self.assertIn("CPF", response.resposta)
                        self.assertNotIn("RESERVA123", response.resposta)
                    self.assertEqual(len(writes), 1)
                    self.assertNotRegex(response.resposta.lower(), r"\bidades?\b")
            finally:
                main.sessions.pop(session_id, None)


if __name__ == "__main__":
    unittest.main()
