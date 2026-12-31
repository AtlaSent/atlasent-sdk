"""The exact bytes a decision is about.

Every request body is written in one form, RFC 8785 canonical JSON, by this package and by the TypeScript one, and both
are tested against the same vectors. So the payload that's decided, the payload that's verified and the payload your
function receives are the same, in either language.

A value JSON can't carry exactly is refused here, before anything is sent. ``json.dumps`` would write NaN, which isn't
JSON, and a whole number that every other reader rounds. AtlaSent would then approve something other than what you meant
to run.
"""

import json
import math
from typing import Any

_MAX_DEPTH = 64
_MAX_SAFE_INTEGER = 2**53 - 1


class PayloadError(ValueError):
    """Names the field, never its value: a payload's values don't belong in an error message or a log."""


def _text(value: str, at: str) -> str:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise PayloadError(f"{at} holds text that isn't valid Unicode.") from None
    return json.dumps(str.__str__(value), ensure_ascii=False)


def _number(value: float) -> str:
    """JavaScript's way of writing a number, which RFC 8785 uses. Both languages pick the same shortest digits."""
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    mantissa, _, exponent = repr(abs(float(value))).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = whole + fraction
    point = len(whole) + int(exponent or 0)
    leading = len(digits) - len(digits.lstrip("0"))
    digits, point = digits[leading:].rstrip("0"), point - leading
    count = len(digits)
    if count <= point <= 21:
        return sign + digits + "0" * (point - count)
    if 0 < point <= 21:
        return f"{sign}{digits[:point]}.{digits[point:]}"
    if -6 < point <= 0:
        return f"{sign}0.{'0' * -point}{digits}"
    power = point - 1
    return f"{sign}{digits[0]}{'.' + digits[1:] if count > 1 else ''}e{'+' if power > 0 else '-'}{abs(power)}"


def canonical_json(value: object, at: str = "payload", depth: int = 0) -> str:
    if depth > _MAX_DEPTH:
        raise PayloadError(f"{at} is nested too deeply, or contains itself.")
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _text(value, at)
    if isinstance(value, float) and not math.isfinite(value):
        raise PayloadError(f"{at} must be a finite number.")
    if isinstance(value, (int, float)):
        if value == int(value):
            if abs(value) > _MAX_SAFE_INTEGER:
                raise PayloadError(f"{at} is a whole number too large for JSON to carry exactly. Send it as text.")
            return str(int(value))
        return _number(float(value))
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(item, f"{at}[{index}]", depth + 1) for index, item in enumerate(value)) + "]"
    if isinstance(value, dict):
        for key in value:
            if not isinstance(key, str):
                raise PayloadError(f"{at} has a field name that isn't text.")
        names = {key: _text(key, f"a field name in {at}") for key in value}
        # RFC 8785 sorts by UTF-16 code units, which isn't Python's order for text outside the basic plane.
        ordered = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return "{" + ",".join(f"{names[key]}:{canonical_json(value[key], f'{at}.{key}', depth + 1)}" for key in ordered) + "}"
    hint = " Turn it into text or a number first." if type(value).__name__ in {"Decimal", "datetime", "date", "UUID"} else ""
    raise PayloadError(f"{at} can't be sent as JSON: it's a {type(value).__name__}.{hint}")


def snapshot(value: Any) -> Any:
    """A copy nobody else holds, equal to what ``canonical_json`` sends."""
    if isinstance(value, dict):
        return {str.__str__(key): snapshot(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [snapshot(item) for item in value]
    if isinstance(value, str):
        return str.__str__(value)
    return value
