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


def _explicit_ages(text):
    ages = []
    for match in re.finditer(r"\b\d{1,3}(?:\s*(?:,|e)\s*\d{1,3})*\s+anos?\b", text):
        ages.extend(int(value) for value in re.findall(r"\d{1,3}", match.group()))
    # An unlabelled number may be a count, an index or a second age with
    # different wording. Let the language model interpret that whole reply.
    numbers = re.findall(r"\b\d{1,3}\b", text)
    return ages if len(numbers) == len(ages) else []


def _category_mentions(text, draft, catalog):
    types = catalog.get("tiposClientes", []) if isinstance(catalog, dict) else []
    result = []
    for key in draft.get("participantesPorTipo", {}):
        category = next((item for item in types if isinstance(item, dict) and item.get("id") == key),
                        {"id": key, "nome": key})
        name = _normal(category.get("nome"))
        aliases = {name, name + "s"}
        identity = _normal(str(category.get("nome") or "") + " " + key)
        free_category = re.search(r"\b(?:nao ?pagantes?|isent[oa]s?|bebes?)\b", identity)
        if not free_category and re.search(r"\b(?:criancas?|children|child|infantil|infantis)\b", identity):
            aliases.update(("crianca", "criancas", "infantil", "infantis"))
        if free_category:
            aliases.update(("nao pagante", "nao pagantes", "bebe", "bebes", "isento", "isentos", "isenta", "isentas"))
        pattern = r"\b(?:" + "|".join(re.escape(alias) for alias in sorted(aliases, key=len, reverse=True) if alias) + r")\b"
        result.extend((match.start(), match.end(), key) for match in re.finditer(pattern, text))
    selected = []
    for start, end, key in sorted(result, key=lambda item: (item[0], -item[1])):
        if selected and start < selected[-1][1]:
            if (start, end) == selected[-1][:2] and key != selected[-1][2]:
                return None
            continue
        selected.append((start, end, key))
    return selected


def collect_age_reply(message, draft, catalog):
    pending = age_requirements(draft, catalog)
    if not pending:
        return {}
    if ("?" in message or re.search(
            r"\b(?:se|por exemplo|suponha|hipoteticamente|duvidas?|paga|pagam|pode|podem|precisa|precisam)\b",
            _normal(message),
        )
            or re.search(r"\d[.,]\d|(?<!\d)[+-]\s*\d", message)):
        return {}
    normalized = _normal(re.sub(r",\s+", " e ", message))
    # Bare age replies and explicit "N anos" are accepted. Dates, prices,
    # participant counts and telephone/CPF digits must never become ages.
    bare = not re.search(r"[/,:.]", message) and re.fullmatch(
        r"\d{1,3}(?: anos?)?(?: (?:e )?\d{1,3}(?: anos?)?)*", normalized,
    )
    mentions = _category_mentions(normalized, draft, catalog)
    if mentions is None:
        return {}
    if mentions:
        by_category = {}
        for position, (_start, end, key) in enumerate(mentions):
            next_start = mentions[position + 1][0] if position + 1 < len(mentions) else len(normalized)
            values = _explicit_ages(normalized[end:next_start])
            if values:
                by_category.setdefault(key, []).extend(values)
    elif bare:
        values = [int(value) for value in re.findall(r"\d{1,3}", normalized)]
        by_category = {pending[0]["tipoId"]: values}
    else:
        by_category = {pending[0]["tipoId"]: _explicit_ages(normalized)}
    old_map = draft.get("idadesPorTipo") or {}
    old_map = old_map if isinstance(old_map, dict) else {}
    updates = {}
    for key, values in by_category.items():
        same_category = [item for item in pending if item["tipoId"] == key]
        if not values or len(values) > len(same_category):
            continue
        old_values = old_map.get(key, [])
        updated = list(old_values) if isinstance(old_values, list) else []
        for item, value in zip(same_category, values):
            while len(updated) <= item["indice"]:
                updated.append(None)
            updated[item["indice"]] = value
        updates[key] = updated
    return {"idadesPorTipo": updates} if updates else {}
