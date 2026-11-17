"""Exercise the real /ask flow while only its remote APIs are scripted."""

import json
import unittest
from contextlib import ExitStack
from copy import deepcopy
from unittest.mock import Mock, patch

import main
from reservation_ages import age_requirements, collect_age_reply
from test_child_ages import CATALOG


def booking(**changes):
    return {
        "canalConclusao": "whatsapp",
        "tipoOferta": "combo",
        "ofertaId": "combo",
        "data": "2026-12-19",
        "horariosPorPacote": {"brunch": "10:00", "trilha": "11:00"},
        "participantesPorTipo": {"adult": 2, "child": 1, "free": 1},
        "idadesPorTipo": {"child": [7], "free": [0]},
        "nome": "Cliente Teste",
        "email": "cliente@example.com",
        "cpf": "52998224725",
        "temPet": False,
        **changes,
    }


class Dialogue:
    def __init__(self, test, draft=None, ready=True, mode="whatsapp"):
        self.test = test
        self.phone = "5562999999978"
        self.mode = mode
        self.session_id = "whatsapp_" + self.phone if mode == "whatsapp" else "site_context_test"
        self.draft = deepcopy(draft or {})
        self.responses = []
        self.calls = []
        self.payments = []
        self.stack = ExitStack()
        main.sessions[self.session_id] = main.SessionState(
            verified_phone=self.phone,
            reservation_draft=deepcopy(self.draft),
            reservation_catalog=deepcopy(CATALOG),
        )
        if ready:
            self.state.availability_fingerprint = main._availability_fingerprint(self.draft)
            self.state.availability_result = self.available()

    @property
    def state(self):
        return main.sessions[self.session_id]

    @staticmethod
    def available():
        return {"disponivel": True, "prontoParaPagamento": True, "requisitosPendentes": [],
                "oferta": {"nome": "Brunch + Trilha"}, "valor": 300, "participantes": 4}

    def backend(self, method, path, payload=None):
        self.calls.append((method, path, deepcopy(payload)))
        if path.endswith("/rascunho-reserva/obter"):
            return {"encontrado": bool(self.draft), "dados": deepcopy(self.draft)}
        if path.endswith("/rascunho-reserva/salvar"):
            self.draft = deepcopy(payload)
            return {"encontrado": True}
        if path.endswith("/rascunho-reserva/excluir"):
            self.draft = {}
            return {"excluido": True}
        if path.endswith("/pacotes"):
            return deepcopy(CATALOG)
        if path.endswith("/disponibilidade"):
            return self.available()
        if path.endswith("/criar-pix"):
            self.payments.append((path, deepcopy(payload)))
            return {"reservaId": "CONTEXT123", "pagamentoId": "mock-pix", "cobranca": {
                "pixKey": "00020126330014br.gov.bcb.pix", "qrCodeImage": "data:image/png;base64,AA==",
            }}
        if path.endswith("/link-cartao"):
            self.payments.append((path, deepcopy(payload)))
            return {"url": "https://vagafogo.com.br/reservar?agent_checkout=context-token"}
        if path.endswith("/preferencias-pos-reserva"):
            return {"atualizado": True}
        raise AssertionError(path)

    def model(self, *_args, **_kwargs):
        self.test.assertTrue(self.responses, "Unexpected model request")
        response = Mock(status_code=200)
        response.json.return_value = self.responses.pop(0)
        return response

    def __enter__(self):
        for target, changes in [
            (main, {"DEEPSEEK_API_KEY": "mock-key"}),
        ]:
            self.stack.enter_context(patch.multiple(target, **changes))
        self.stack.enter_context(patch.object(main, "_load_operator_context", return_value={}))
        self.stack.enter_context(patch.object(main, "_save_lead_snapshot", return_value={"registrado": True}))
        self.stack.enter_context(patch.object(main, "_save_payment_lead"))
        self.stack.enter_context(patch.object(main, "_vagafogo_request", side_effect=self.backend))
        self.stack.enter_context(patch.object(main.requests, "post", side_effect=self.model))
        return self

    def __exit__(self, *exception):
        self.stack.__exit__(*exception)
        main.sessions.pop(self.session_id, None)

    def turn(self, message, tools=(), answer="Continuamos com sua reserva."):
        for index, (name, arguments) in enumerate(tools):
            self.responses.append({"choices": [{"message": {"tool_calls": [{
                "id": str(index), "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)},
            }]}}]})
        if tools or answer is not None:
            self.responses.append({"choices": [{"message": {"content": answer}}]})
        response = main.ask(main.AskRequest(
            pergunta=message, telefone=self.phone, session_id=self.session_id,
            mode=self.mode, information_only=False,
        ))
        self.test.assertEqual(self.responses, [], "A scripted model response was not used")
        return response


class ContextDialogueTests(unittest.TestCase):
    def test_category_label_can_answer_later_category_before_first_child(self):
        draft = booking(idadesPorTipo={})
        with Dialogue(self, draft) as chat:
            response = chat.turn("O não pagante tem 2 anos.")
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], {"free": [2]})
            self.assertIn("Criança 1", response.resposta)
            self.assertEqual(chat.payments, [])

    def test_mixed_labeled_ages_are_not_assigned_to_adults_or_wrong_children(self):
        draft = booking(participantesPorTipo={"adult": 2, "child": 2, "free": 1}, idadesPorTipo={})
        text = "Os adultos têm 37 e 40 anos, as crianças têm 7 e 10 anos e o bebê tem 2 anos."
        self.assertEqual(collect_age_reply(text, draft, CATALOG),
                         {"idadesPorTipo": {"child": [7, 10], "free": [2]}})
        with Dialogue(self, draft) as chat:
            chat.turn(text, [("consultar_disponibilidade", {})])
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], {"child": [7, 10], "free": [2]})
            self.assertEqual(chat.state.reservation_draft["participantesPorTipo"], draft["participantesPorTipo"])
            self.assertEqual(chat.state.reservation_draft["horariosPorPacote"], draft["horariosPorPacote"])

    def test_mid_flow_question_does_not_invent_age_or_replace_the_answer(self):
        draft = booking(idadesPorTipo={})
        with Dialogue(self, draft) as chat:
            response = chat.turn("Uma criança de 7 anos pode levar pet?", answer="Pets não entram na Trilha.")
            self.assertEqual(response.resposta, "Pets não entram na Trilha.")
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], {})
            self.assertEqual(chat.payments, [])
        self.assertEqual(collect_age_reply("Por exemplo, uma criança de 8 anos", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("Uma criança de 8 anos paga", draft, CATALOG), {})
        self.assertEqual(collect_age_reply("Tem 7 anos ou 8 anos de limite?", draft, CATALOG), {})

    def test_ages_plus_personal_data_in_same_message_keep_every_field(self):
        draft = booking(idadesPorTipo={}, nome="", email="", cpf="")
        with Dialogue(self, draft) as chat:
            chat.turn("A criança tem 7 anos, o bebê tem 0 anos. Sou Joana, joana@example.com, CPF 52998224725.", [
                ("atualizar_checklist_reserva", {"nome": "Joana", "email": "joana@example.com", "cpf": "52998224725"}),
                ("consultar_disponibilidade", {}),
            ])
            current = chat.state.reservation_draft
            self.assertEqual(current["idadesPorTipo"], {"child": [7], "free": [0]})
            self.assertEqual(current["nome"], "Joana")
            self.assertEqual(current["email"], "joana@example.com")

    def test_all_data_in_one_turn_still_requires_a_later_explicit_summary_confirmation(self):
        draft = {"canalConclusao": "whatsapp"}
        complete = booking(confirmouResumo=True, formaPagamento="PIX")
        with Dialogue(self, draft, ready=False) as chat:
            chat.turn("Quero o combo em 19/12, brunch 10h e trilha 11h. Dois adultos, criança de 7 e bebê de 0 anos. "
                      "Meu nome é Cliente Teste, CPF 52998224725, cliente@example.com, sem pet. Quero Pix.", [
                ("listar_experiencias", {}),
                ("atualizar_checklist_reserva", complete),
                ("consultar_disponibilidade", {}),
            ], answer="Confira o resumo. Está tudo certo?")
            self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
            self.assertEqual(chat.payments, [])
            result = chat.turn("Confirmo o resumo", answer=None)
            self.assertTrue(chat.state.reservation_draft["confirmouResumo"])
            self.assertEqual(result.media["type"], "pix")
            self.assertEqual(len(chat.payments), 1)

    def test_declined_summary_and_early_pix_mention_cannot_create_a_charge(self):
        with Dialogue(self, booking(confirmouResumo=True)) as chat:
            chat.turn("Não, o resumo ainda está errado. Quero mudar o dia antes de gerar o Pix.", [
                ("atualizar_checklist_reserva", {"data": "2026-12-20"}),
                ("consultar_disponibilidade", {}),
            ], answer="Atualizei para 20/12. Confirma esse novo resumo?")
            self.assertEqual(chat.payments, [])
            self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
            self.assertEqual(chat.state.reservation_draft["data"], "2026-12-20")

    def test_offer_count_and_date_changes_invalidate_cached_quote_and_confirmation(self):
        changes = [
            {"ofertaId": "brunch", "tipoOferta": "pacote"},
            {"data": "2026-12-20"},
            {"participantesPorTipo": {"child": 2}},
        ]
        for change in changes:
            with self.subTest(change=change), Dialogue(self, booking(confirmouResumo=True, formaPagamento="CREDIT_CARD")) as chat:
                chat.turn("Preciso corrigir os dados antes de pagar", [("atualizar_checklist_reserva", change)])
                self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
                self.assertEqual(chat.state.availability_result, {})
                with patch.object(main, "_persist_reservation_draft"):
                    result = main._execute_agent_tool("gerar_link_cartao", {}, chat.state, chat.session_id, "whatsapp")
                self.assertIsNone(result["url"])
                self.assertEqual(chat.payments, [])

    def test_newborn_is_stored_as_zero_after_explicit_customer_data(self):
        draft = booking(participantesPorTipo={"adult": 1, "free": 1}, idadesPorTipo={})
        with Dialogue(self, draft) as chat:
            chat.turn("É recém-nascido, tem dois meses", [
                ("atualizar_checklist_reserva", {"idadesPorTipo": {"free": [0]}}),
                ("consultar_disponibilidade", {}),
            ])
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], {"free": [0]})
            self.assertEqual(age_requirements(chat.state.reservation_draft, CATALOG), [])
            self.assertEqual(collect_age_reply("2 meses", draft, CATALOG), {})

    def test_channel_switch_to_site_preserves_draft_and_blocks_bot_payment(self):
        with Dialogue(self, booking(idadesPorTipo={})) as chat:
            response = chat.turn("Prefiro concluir pelo site", answer="Você pode continuar em https://vagafogo.com.br/reservar")
            self.assertIn("https://vagafogo.com.br/reservar", response.resposta)
            self.assertEqual(chat.state.reservation_draft["canalConclusao"], "site")
            self.assertEqual(chat.state.reservation_draft["participantesPorTipo"], booking()["participantesPorTipo"])
            result = main._execute_agent_tool("criar_pix", {}, chat.state, chat.session_id, "whatsapp")
            self.assertFalse(result["criado"])
            self.assertEqual(chat.payments, [])

    def test_restored_confirmed_summary_with_missing_ages_returns_to_age_collection(self):
        draft = booking(confirmouResumo=True, formaPagamento="PIX", idadesPorTipo={})
        with Dialogue(self, draft, ready=False) as chat:
            response = chat.turn("Pix", answer=None)
            self.assertIn("Criança 1", response.resposta)
            self.assertEqual(chat.payments, [])
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], {})

    def test_pix_retry_resends_the_same_code_without_second_payment_or_age_collection(self):
        with Dialogue(self, booking(confirmouResumo=True)) as chat:
            first = chat.turn("Pix", answer=None)
            again = chat.turn("Pode reenviar o Pix? Estou aguardando", answer=None)
            self.assertEqual(len(chat.payments), 1)
            self.assertEqual(first.resposta, again.resposta)
            self.assertEqual(again.media["type"], "pix")
            self.assertEqual(chat.state.reservation_draft["idadesPorTipo"], booking()["idadesPorTipo"])

    def test_pix_retry_then_card_preserves_booking_and_does_not_create_another_pix(self):
        with Dialogue(self, booking(confirmouResumo=True)) as chat:
            chat.turn("Pix", answer=None)
            chat.turn("Reenvia o Pix de novo", answer=None)
            response = chat.turn("Agora prefiro pagar no cartão", answer=None)
            self.assertIn("Confirma esse resumo", response.resposta)
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("agent_checkout=context-token", response.resposta)
            self.assertEqual([path.rsplit("/", 1)[-1] for path, _payload in chat.payments], ["criar-pix", "link-cartao"])
            self.assertEqual(chat.payments[1][1]["idadesPorTipo"], booking()["idadesPorTipo"])
            self.assertEqual(chat.payments[1][1]["horariosPorPacote"], booking()["horariosPorPacote"])
            self.assertEqual(chat.payments[1][1]["reservaId"], "CONTEXT123")

    def test_explicit_paid_reservation_change_keeps_the_authoritative_reschedule_route(self):
        state = main.SessionState(reservation_draft=booking())
        self.assertFalse(main._reschedule_turn_requested("Quero mudar o dia antes do pagamento", state))
        self.assertTrue(main._reschedule_turn_requested("Tenho outra reserva paga e quero mudar o dia", state))
        state.reservation_draft["reservaId"] = "PAID12345"
        self.assertTrue(main._reschedule_turn_requested("Quero mudar o dia da minha reserva", state))

    def test_customer_cannot_confirm_declined_or_changed_summary_through_a_model_flag(self):
        for message in ("Não confirmo o resumo", "Não está correto, preciso corrigir meu nome antes de pagar"):
            with self.subTest(message=message), Dialogue(self, booking(confirmouResumo=True)) as chat:
                chat.turn(message, [("atualizar_checklist_reserva", {"confirmouResumo": True})])
                self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
                self.assertEqual(chat.payments, [])

    def test_card_checkout_on_site_uses_assisted_data_and_requires_the_new_summary(self):
        draft = booking(nome="", email="", cpf="")
        with Dialogue(self, draft) as chat:
            response = chat.turn(
                "Sou Cliente Teste Fluxo, e-mail teste.fluxo@example.com e CPF 529.982.247-25. "
                "Não levaremos pet. Quero pagar no cartão e concluir pelo site.",
                [
                    ("atualizar_checklist_reserva", {
                        "nome": "Cliente Teste Fluxo", "email": "teste.fluxo@example.com",
                        "cpf": "52998224725", "temPet": False, "canalConclusao": "site",
                    }),
                ],
                answer="Confira o resumo da sua reserva antes de abrir o cartão. Está tudo certo?",
            )
            self.assertEqual(chat.state.reservation_draft["canalConclusao"], "whatsapp")
            self.assertEqual(chat.state.reservation_draft["formaPagamento"], "CREDIT_CARD")
            self.assertEqual(chat.payments, [])
            self.assertNotIn("https://", response.resposta)
            response = chat.turn("Confirmo o resumo, pode abrir o cartão", answer=None)
            self.assertIn("agent_checkout=context-token", response.resposta)
            self.assertEqual(chat.payments[0][1]["idadesPorTipo"], draft["idadesPorTipo"])
            self.assertEqual(chat.payments[0][1]["nome"], "Cliente Teste Fluxo")

    def test_card_link_request_can_recover_an_assisted_draft_previously_switched_to_site(self):
        draft = booking(canalConclusao="site", confirmouResumo=True)
        with Dialogue(self, draft) as chat:
            response = chat.turn("Quero o link de cartão com os dados que já informei", answer=None)
            self.assertIn("Confirma esse resumo", response.resposta)
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("agent_checkout=context-token", response.resposta)
            self.assertEqual(chat.state.reservation_draft["canalConclusao"], "whatsapp")
            self.assertEqual(len(chat.payments), 1)

    def test_explicit_self_service_form_choice_still_wins_over_a_card_mention(self):
        with Dialogue(self, booking()) as chat:
            chat.turn(
                "Prefiro preencher o formulário por conta própria e pagar no cartão",
                answer="Você pode preencher em https://vagafogo.com.br/reservar",
            )
            self.assertEqual(chat.state.reservation_draft["canalConclusao"], "site")
            self.assertEqual(chat.payments, [])

    def test_private_card_handoff_stays_simulated_and_never_requests_a_real_token(self):
        with Dialogue(self, booking(confirmouResumo=True), mode="test") as chat:
            response = chat.turn("Quero pagar no cartão e concluir pelo site", answer=None)
            self.assertIn("Confirma esse resumo", response.resposta)
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("SIMULAÇÃO", response.resposta)
            self.assertEqual(chat.payments, [])
            self.assertEqual(chat.state.reservation_draft["formaPagamento"], "CREDIT_CARD")

    def test_simple_confirmation_finishes_preselected_card_without_any_model_tool_call(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
            chat.turn("Quero conferir o resumo", answer="Confira o resumo. Está tudo certo?")
            response = chat.turn("Sim, confirmo o resumo", answer=None)
            self.assertIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertNotIn("https://", response.resposta)
            self.assertEqual(chat.payments, [])

    def test_restored_card_without_quote_cache_shows_fresh_summary_once_then_finishes(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), ready=False, mode="test") as chat:
            response = chat.turn("Sim, confirmo o resumo. Quero pagar no cartão e concluir pelo site.", answer=None)
            self.assertIn("Total: R$ 300,00", response.resposta)
            self.assertIn("Confirma esse resumo", response.resposta)
            self.assertNotIn("https://", response.resposta)
            self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertEqual(chat.payments, [])

    def test_card_price_change_requires_a_fresh_confirmation_before_token(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
            chat.turn("Quero conferir o resumo", answer="Confira o resumo. Está tudo certo?")
            chat.available = lambda: {**Dialogue.available(), "valor": 350}
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("Total: R$ 350,00", response.resposta)
            self.assertNotIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
            response = chat.turn("Sim, confirmo esse novo resumo", answer=None)
            self.assertIn("SIMULAÇÃO PRIVADA", response.resposta)

    def test_model_cannot_claim_prefilled_card_checkout_before_confirmation(self):
        answers = [
            "Aqui está o link seguro com os dados já preenchidos: https://vagafogo.com.br/reservar",
            "Aqui está o link seguro: https://vagafogo.com.br/reservar?agent_checkout=invented-token",
        ]
        for answer in answers:
            with self.subTest(answer=answer), Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
                response = chat.turn("Preciso conferir o resumo antes de confirmar", answer=answer)
                self.assertNotIn("https://", response.resposta)
                self.assertIn("Confirma esse resumo", response.resposta)
                self.assertEqual(chat.payments, [])

    def test_model_generic_card_claim_after_confirmation_is_replaced_by_actual_tool_url(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD", confirmouResumo=True)) as chat:
            response = chat.turn(
                "Pode mostrar meu link",
                answer="Aqui está o link seguro: https://vagafogo.com.br/reservar",
            )
            self.assertNotIn("https://", response.resposta)
            self.assertIn("Confirma esse resumo", response.resposta)
            self.assertEqual(chat.payments, [])
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("agent_checkout=context-token", response.resposta)
            self.assertEqual(len(chat.payments), 1)

    def test_model_generic_card_claim_with_missing_contact_asks_the_real_missing_fields(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD", nome="", email="", cpf="")) as chat:
            response = chat.turn("Quero o link de cartão", answer="Aqui está o link seguro: https://vagafogo.com.br/reservar")
            self.assertNotIn("https://", response.resposta)
            self.assertIn("nome", response.resposta)
            self.assertIn("CPF", response.resposta)
            self.assertEqual(chat.payments, [])

    def test_simple_yes_after_an_unrelated_answer_requires_a_current_summary(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
            chat.turn("Quero conferir o resumo", answer="Confira o resumo. Está tudo certo?")
            chat.turn("Qual é o horário de funcionamento?", answer="A recepção funciona das 08h às 17h.")
            response = chat.turn("Sim", answer=None)
            self.assertNotIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertIn("Confirma esse resumo", response.resposta)
            response = chat.turn("Sim, confirmo", answer=None)
            self.assertIn("SIMULAÇÃO PRIVADA", response.resposta)

    def test_card_url_requires_an_official_checkout_token(self):
        for url in (
            "https://vagafogo.com.br/reservar",
            "https://vagafogo.com.br/reservar?data=2026-12-19",
            "https://vagafogo.com.br/reservar?agent_checkout=",
            "https://vagafogo.com.br.evil.invalid/reservar?agent_checkout=forged",
            "https://vagafogo.com.br/reservar?agent_checkout=one&agent_checkout=two",
        ):
            with self.subTest(url=url):
                self.assertEqual(main._card_checkout_reply(url), "")

    def test_revalidated_summary_uses_quote_labels_when_catalog_is_missing(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), ready=False, mode="test") as chat:
            chat.state.reservation_catalog = {}
            chat.available = lambda: {
                **Dialogue.available(),
                "cotacao": [{"tipoId": "adult", "nome": "Adulto"}, {"tipoId": "child", "nome": "Criança"},
                            {"tipoId": "free", "nome": "Não pagante"}],
            }
            response = chat.turn("Sim, confirmo e quero cartão", answer=None)
            self.assertIn("Criança: 1", response.resposta)
            self.assertIn("19/12/2026", response.resposta)
            self.assertNotIn("child:", response.resposta)

    def test_restored_card_draft_with_missing_cpf_requests_cpf_instead_of_checkout(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD", cpf=""), ready=False, mode="test") as chat:
            response = chat.turn("Quero pagar no cartão", answer=None)
            self.assertIn("CPF", response.resposta)
            self.assertNotIn("https://", response.resposta)
            self.assertNotIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertEqual(chat.payments, [])

    def test_restricted_or_corrected_confirmation_never_uses_previous_payment_approval(self):
        messages = (
            "Sim, mas para duas crianças",
            "Sim, só queria amanhã",
            "Pode gerar mas ainda falta o CPF",
            "Sim, mas para duas crianças, no cartão",
        )
        for previously_confirmed in (False, True):
            for message in messages:
                with self.subTest(previously_confirmed=previously_confirmed, message=message):
                    self.assertFalse(main._message_confirms_reservation_summary(message))
                    with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
                        chat.turn("Quero conferir o resumo", answer="Confira o resumo. Está tudo certo?")
                        chat.draft["confirmouResumo"] = previously_confirmed
                        chat.state.reservation_draft["confirmouResumo"] = previously_confirmed
                        chat.turn(message, answer="Vamos corrigir os dados antes do pagamento.")
                        self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
                        self.assertEqual(chat.payments, [])

    def test_restored_model_loop_cannot_replace_a_missing_summary_confirmation(self):
        draft = booking(formaPagamento="CREDIT_CARD", confirmouResumo=True)
        with Dialogue(self, draft, ready=False) as chat:
            response = chat.turn("Pode abrir meu checkout", [
                ("consultar_disponibilidade", {}),
                ("gerar_link_cartao", {}),
            ], answer="Aqui está o link seguro: https://vagafogo.com.br/reservar")
            self.assertNotIn("https://", response.resposta)
            self.assertIn("Confirma esse resumo", response.resposta)
            self.assertFalse(chat.state.reservation_draft["confirmouResumo"])
            self.assertEqual(chat.payments, [])

    def test_explicit_switch_from_unissued_card_to_pix_uses_pix(self):
        with Dialogue(self, booking(formaPagamento="CREDIT_CARD"), mode="test") as chat:
            chat.turn("Quero conferir o resumo", answer="Confira o resumo. Está tudo certo?")
            chat.state.reservation_draft["confirmouResumo"] = True
            chat.draft["confirmouResumo"] = True
            response = chat.turn("Prefiro Pix", answer=None)
            self.assertEqual(chat.state.reservation_draft["formaPagamento"], "PIX")
            self.assertIn("SIMULAÇÃO PRIVADA", response.resposta)
            self.assertIn("PIX", response.resposta)
            self.assertEqual(chat.payments, [])


if __name__ == "__main__":
    unittest.main()
