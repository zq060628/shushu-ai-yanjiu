"""Bounded schema feedback and narrow syntax recovery; no scientific value rewriting."""

import json


def object_boundary_candidates(value, field, *, remove=False):
    """Propose one brace edit before a known sibling field, never alter data.

    Only malformed JSON is eligible. A caller must validate the ENTIRE strict
    schema and accept exactly one candidate. Strings are parsed, never regex-
    matched, so field-like text within a scientific quote cannot become a key.
    """
    try:
        json.loads(value)
        return []
    except json.JSONDecodeError:
        pass
    decoder = json.JSONDecoder()
    positions, cursor = [], 0
    while cursor < len(value):
        if value[cursor] != '"':
            cursor += 1
            continue
        try:
            token, end = decoder.raw_decode(value, cursor)
        except ValueError:
            return []
        if token == field and value[end:].lstrip().startswith(":"):
            before = cursor - 1
            while before >= 0 and value[before].isspace():
                before -= 1
            if before >= 0 and value[before] == ",":
                if remove:
                    before -= 1
                    while before >= 0 and value[before].isspace():
                        before -= 1
                    if before < 0 or value[before] != "}":
                        cursor = end
                        continue
                positions.append(before)
                if len(positions) > 3:
                    return []
        cursor = end

    def unique_keys(pairs):
        result = {}
        for key, item in pairs:
            if key in result:
                raise ValueError("duplicate_json_key")
            result[key] = item
        return result

    candidates = []
    for position in positions:
        repaired = value[:position] + (value[position + 1:] if remove else "}" + value[position:])
        try:
            json.loads(repaired, object_pairs_hook=unique_keys)
        except (ValueError, RecursionError):
            continue
        candidates.append((repaired, position))
    return candidates


def schema_error_feedback(error, schema, *, response_text=None):
    """Explain failed fields using the trusted schema, without echoing invalid inputs.

    Pydantic locations alone omit the allowed array sizes and string lengths.
    Resolve local definitions/unions so a nested repair sees those requirements.
    Do not copy arbitrary validator messages, input values or exception context.
    """
    root = schema.model_json_schema()
    syntax = None
    if isinstance(response_text, str):
        try:
            json.loads(response_text)
        except json.JSONDecodeError as invalid:
            syntax = {
                "line": invalid.lineno,
                "column": invalid.colno,
                "character": invalid.pos,
                "message": invalid.msg,
            }
        except (ValueError, RecursionError):
            pass
    constraint_keys = (
        "type",
        "minLength",
        "maxLength",
        "minItems",
        "maxItems",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "required",
        "enum",
        "const",
    )

    def expand(node, depth=0):
        if not isinstance(node, dict) or depth > 12:
            return []
        ref = node.get("$ref", "")
        if ref.startswith("#/$defs/"):
            target = root.get("$defs", {}).get(ref.removeprefix("#/$defs/"))
            return expand(target, depth + 1)
        branches = node.get("anyOf", node.get("oneOf"))
        if branches:
            return [part for branch in branches for part in expand(branch, depth + 1)]
        return [] if node.get("type") == "null" else [node]

    feedback = []
    for failure in error.errors(include_input=False, include_context=False, include_url=False):
        nodes = [root]
        for part in failure["loc"]:
            nodes = [
                child
                for parent in nodes
                for resolved in expand(parent)
                if (
                    child := resolved.get("items")
                    if isinstance(part, int)
                    else resolved.get("properties", {}).get(part)
                )
                is not None
            ]
        resolved = [value for node in nodes for value in expand(node)]
        expected = {key: resolved[0][key] for key in constraint_keys if resolved and key in resolved[0]}
        feedback.append(
            {
                "location": list(failure["loc"]),
                "type": failure["type"],
                **({"expected": expected} if expected else {}),
                **({"syntax": syntax} if syntax and failure["type"] == "json_invalid" else {}),
            }
        )
    return feedback


def lift_comparison_rationale(value):
    """Move a misplaced known field without changing any scientific value."""
    obj = json.loads(value)
    if (
        not isinstance(obj, dict)
        or "rationale" in obj
        or not isinstance(obj.get("facets"), dict)
        or not isinstance(obj["facets"].get("rationale"), str)
    ):
        raise ValueError("not_unambiguous_rationale_placement")
    obj["rationale"] = obj["facets"].pop("rationale")
    return json.dumps(obj, ensure_ascii=False)


def remove_extra_closers(value):
    stack, output, removed = [], [], []
    quoted = escaped = False
    for index, char in enumerate(value):
        if quoted:
            output.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
            continue
        if char == '"':
            quoted = True
        elif char in "{[":
            stack.append(char)
        elif char in "}]":
            expected = "{" if char == "}" else "["
            if not stack or stack[-1] != expected:
                removed.append(index)
                if len(removed) > 3:
                    raise ValueError("excess_closer_limit")
                continue
            stack.pop()
        output.append(char)
    if not removed or stack or quoted:
        raise ValueError("no_unambiguous_closer_repair")
    repaired = "".join(output)
    json.loads(repaired)  # Anything else wrong with JSON remains a hard failure.
    return repaired, removed
