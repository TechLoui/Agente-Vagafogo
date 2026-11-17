"""Child age collection from catalog rules and explicit customer replies."""

import re
import unicodedata


def _normal(value):
    return re.sub(r"[^a-z0-9]+", " ", "".join(
        char for char in unicodedata.normalize("NFD", str(value or "").lower())
        if unicodedata.category(char) != "Mn"
    )).strip()


def _integer(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if 0 <= value <= 120 else None
    if isinstance(value, str) and re.fullmatch(r"\d{1,3}", value.strip()):
        parsed = int(value)
        return parsed if parsed <= 120 else None
    return None


def _rules(category):
    identity = _normal(str(category.get("nome") or "") + " " + str(category.get("id") or ""))
    if re.search(r"\b(?:nao ?pagantes?|isent[oa]s?|bebes?)\b", identity):
        default = (0, 4)
    elif re.search(r"\b(?:criancas?|children|child|infantil|infantis)\b", identity):
        default = (5, 12)
    elif category.get("perguntarIdade") is True:
        default = (0, 120)
    else:
        return None
    minimum = _integer(category.get("idadeMinima"))
    maximum = _integer(category.get("idadeMaxima"))
    return minimum if minimum is not None else default[0], maximum if maximum is not None else default[1]


def age_requirements(draft, catalog):
    types = catalog.get("tiposClientes") if isinstance(catalog, dict) else []
    types = types if isinstance(types, list) else []
    counts = draft.get("participantesPorTipo") or {}
    ages = draft.get("idadesPorTipo") or {}
    if not isinstance(counts, dict):
        return []
    ages = ages if isinstance(ages, dict) else {}
    result = []
    for key, count in counts.items():
        if isinstance(count, bool) or not isinstance(count, int) or count <= 0:
            continue
        category = next((item for item in types if isinstance(item, dict) and (
            item.get("id") == key or _normal(item.get("nome")) == _normal(key)
        )), {"id": key, "nome": key})
        rules = _rules(category)
        if rules is None:
            continue
        minimum, maximum = rules
        values = ages.get(key, [])
        values = values if isinstance(values, list) else []
        for index in range(count):
            value = _integer(values[index]) if index < len(values) else None
            if value is None or not minimum <= value <= maximum:
                result.append({
                    "tipoId": key, "nome": category.get("nome") or key, "indice": index,
                    "quantidade": count, "min": minimum, "max": maximum,
                })
    return result


def age_question(requirement):
    return (
        f"Qual é a idade de {requirement['nome']} {requirement['indice'] + 1}? "
        f"Essa categoria é de {requirement['min']} a {requirement['max']} anos. 🌿"
    )


def collect_age_reply(message, draft, catalog):
    pending = age_requirements(draft, catalog)
    if not pending:
        return {}
    if re.search(r"\d[.,]\d|(?<!\d)[+-]\s*\d", message):
        return {}
    normalized = _normal(message)
    # Bare age replies and explicit "N anos" are accepted. Dates, prices,
    # participant counts and telephone/CPF digits must never become ages.
    bare = not re.search(r"[/,:.]", message) and re.fullmatch(
        r"\d{1,3}(?: anos?)?(?: (?:e )?\d{1,3}(?: anos?)?)*", normalized,
    )
    if bare:
        values = [int(value) for value in re.findall(r"\d{1,3}", normalized)]
    else:
        values = [int(value) for value in re.findall(r"\b(\d{1,3}) anos?\b", normalized)]
    if not values:
        return {}
    target = pending[0]
    same_category = [item for item in pending if item["tipoId"] == target["tipoId"]]
    # Do not guess the category if a single reply mixes more than its count.
    if len(values) > len(same_category):
        return {}
    old_map = draft.get("idadesPorTipo") or {}
    old_values = old_map.get(target["tipoId"], [])
    updated = list(old_values) if isinstance(old_values, list) else []
    for item, value in zip(same_category, values):
        while len(updated) <= item["indice"]:
            updated.append(None)
        updated[item["indice"]] = value
    return {"idadesPorTipo": {target["tipoId"]: updated}}
