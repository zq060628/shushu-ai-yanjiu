"""Asta Theorizer local record operations (Apache-2.0, allenai/asta-theorizer at 8c86cc00).

Extracted from theorizer/Pipeline.py, theorizer/Symbolic.py and src/Struct.py.
Only keep the in-memory path. No file cache, process globals or LLM transport.
See RESEARCH_PLANNING_LICENSES.txt.
"""

from dataclasses import dataclass, field


def collect_proposed_slots(variable_discovery):
    if (isinstance(variable_discovery, dict)) and ("results" in variable_discovery):
        collected = {}
        for result in variable_discovery.get("results") or []:
            proposed = result.get("proposed")
            if (isinstance(proposed, dict)):
                slots = proposed.get("proposed_slots")
                if (isinstance(slots, list)) and (len(slots) > 0):
                    collected[str(result.get("paper_id"))] = slots
        return collected

    if (isinstance(variable_discovery, dict)):
        return variable_discovery

    if (isinstance(variable_discovery, list)):
        return {"proposals": variable_discovery}

    return {}


def extend_schema_with_suggestions(extraction_schema:list, suggestions:list, max_suggestions:int=3):
    if (max_suggestions is not None) and (max_suggestions > 0):
        suggestions = (suggestions or [])[:max_suggestions]

    extended = []
    for slot in (extraction_schema or []):
        extended.append(dict(slot))

    existing_names = set()
    for slot in extended:
        existing_names.add(str(slot.get("name")))

    for suggestion in (suggestions or []):
        if (not isinstance(suggestion, dict)):
            continue
        for slot in (suggestion.get("suggested_slots_and_extraction_instructions") or []):
            name = slot.get("slot_name")
            description = slot.get("slot_description_and_extraction_instructions")
            if (name is None) or (description is None):
                continue
            if (str(name) in existing_names):
                continue

            extended.append({"name": str(name), "type": "str", "description": str(description)})
            existing_names.add(str(name))

    return extended


@dataclass
class ExtractionQueryResult:
    paper_id: str
    extracted_data: list
    id: str = ""

    def set_id(self, id:str):
        self.id = id
        base_uuid = str(self.id).replace("extraction-result-", "e")
        for idx in range(len(self.extracted_data)):
            data_uuid = base_uuid + "." + str(idx)
            if (isinstance(self.extracted_data[idx], dict)):
                self.extracted_data[idx]['uuid'] = data_uuid


@dataclass
class TheoryStore:
    extraction_results: dict = field(default_factory=dict)

    def get_extraction_result(self, id:str):
        if (id not in self.extraction_results):
            return None
        return self.extraction_results[id]


def flatten_records(extraction_result: dict):
    store = extraction_result["theory_store"]
    records = []
    for result in extraction_result.get("results") or []:
        stored = store.get_extraction_result(id=result["extraction_result_id"])
        records.extend(stored.extracted_data)
    return records


def _supporting_evidence_ids(theory:dict, theory_store) -> list:
    index = {}
    for result_id, result in (getattr(theory_store, "extraction_results", None) or {}).items():
        data = getattr(result, "extracted_data", None)
        if (data is None) and isinstance(result, dict):
            data = result.get("extracted_data")
        for datum in (data or []):
            if isinstance(datum, dict) and datum.get("uuid"):
                index[datum["uuid"]] = result_id

    ids, seen = [], set()

    def walk(node):
        if isinstance(node, dict):
            for uuid in (node.get("uuids") or []):
                result_id = index.get(uuid)
                if (result_id is not None) and (result_id not in seen):
                    seen.add(result_id)
                    ids.append(result_id)
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(theory)
    return ids


def coerce_value(value, variable:dict):
    if (value is None):
        return None, "missing"

    declared_type = str(variable.get("type", "")).strip().lower()

    if (isinstance(value, str)) and (len(value.strip()) == 0):
        return None, "missing"

    if (declared_type in ("int", "integer")):
        if (isinstance(value, bool)):
            return None, "bool in an int column"
        try:
            return int(str(value).strip()), None
        except (TypeError, ValueError):
            return None, "not an int: " + str(value)[:40]

    if (declared_type in ("float", "number", "numeric")):
        if (isinstance(value, bool)):
            return None, "bool in a float column"
        try:
            return float(str(value).strip()), None
        except (TypeError, ValueError):
            return None, "not a number: " + str(value)[:40]

    if (declared_type in ("bool", "boolean")):
        if (isinstance(value, bool)):
            return value, None
        text = str(value).strip().lower()
        if (text == "true"):
            return True, None
        if (text == "false"):
            return False, None
        return None, "not a bool: " + str(value)[:40]

    if (declared_type in ("categorical", "category", "str", "string")):
        allowed = variable.get("categorical_values")
        if (not allowed):
            return str(value).strip(), None

        text = str(value).strip()
        for candidate in allowed:
            if (text == str(candidate)):
                return str(candidate), None
        for candidate in allowed:
            if (text.lower() == str(candidate).strip().lower()):
                return str(candidate), None

        return None, "outside the declared vocabulary: " + str(value)[:40]

    return value, None
