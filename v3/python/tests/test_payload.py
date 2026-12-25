import enum
import hashlib
import json
import math
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

from atlasent import AtlaSent, AtlaSentError, Response
from atlasent._payload import PayloadError, canonical_json, snapshot

# The TypeScript SDK and the services' own canonical form are tested against the same file.
VECTORS = json.loads((Path(__file__).parents[2] / "vectors.json").read_text("utf-8"))


class Vectors(unittest.TestCase):
    def test_every_payload_is_written_as_typescript_writes_it(self) -> None:
        self.assertGreater(len(VECTORS["payloads"]), 10)
        for vector in VECTORS["payloads"]:
            with self.subTest(vector["name"]):
                value = json.loads(vector["json"])
                written = canonical_json(value)
                self.assertEqual(written, vector["canonical"])
                self.assertEqual(hashlib.sha256(written.encode()).hexdigest(), vector["sha256"])
                self.assertEqual(canonical_json(snapshot(value)), written)

    def test_what_cannot_be_sent_exactly_is_refused(self) -> None:
        self.assertGreater(len(VECTORS["refused"]), 3)
        for vector in VECTORS["refused"]:
            with self.subTest(vector["name"]), self.assertRaises(PayloadError):
                canonical_json(json.loads(vector["json"]))

    def test_each_request_is_sent_exactly_as_typescript_sends_it(self) -> None:
        sent: list[dict[str, Any]] = []

        def transport(method: str, url: str, _headers: Any, body: bytes | None, _timeout: float) -> Response:
            sent.append({"route": f"{method} {url.removeprefix('https://atlasent.test')}", "body": (body or b"").decode()})
            return Response(200, {}, b"{}")

        client = AtlaSent("k", "https://atlasent.test", transport=transport)
        payload = {"order": "7781", "amount": 40, "currency": "USD"}
        client.evaluate({"payload": payload, "actor": "billing-worker", "action": "refund.issue"})
        client.verify_permit("permit-token", "refund.issue", payload)
        client.report_execution("pmt_1", "succeeded")
        self.assertEqual(sent, [{"route": r["route"], "body": r["body"]} for r in VECTORS["requests"]])


class Python(unittest.TestCase):
    def test_numbers_are_written_as_javascript_writes_them(self) -> None:
        for value, written in [(40.0, "40"), (-0.0, "0"), (True, "true"), (1e-6, "0.000001"), (1.23e-7, "1.23e-7"), (0.1 + 0.2, "0.30000000000000004"), (123456789.125, "123456789.125"), (5e-324, "5e-324"), (2**53 - 1, "9007199254740991")]:
            self.assertEqual(canonical_json(value), written)

    def test_what_json_cannot_carry_is_refused_before_anything_is_sent(self) -> None:
        loop: dict[str, Any] = {}
        loop["self"] = loop
        calls: list[str] = []

        def transport(_method: str, url: str, _headers: Any, _body: bytes | None, _timeout: float) -> Response:
            calls.append(url)
            return Response(200, {}, b"{}")

        client = AtlaSent("k", "https://atlasent.test", transport=transport)
        for bad in [math.nan, math.inf, 10**400, Decimal("1.10"), date(2026, 1, 1), {1: "a"}, {"a", "b"}, b"bytes", object(), loop]:
            with self.subTest(type(bad).__name__), self.assertRaises(AtlaSentError) as raised:
                client.protect({"action": "a", "actor": "b", "payload": {"x": bad}}, self.fail)
            self.assertEqual((raised.exception.code, raised.exception.status), ("invalid_request", None))
        self.assertEqual(calls, [])

    def test_a_refusal_names_the_field_and_never_its_value(self) -> None:
        with self.assertRaisesRegex(PayloadError, r"^payload\.refund\[0\]\.card holds text that isn't valid Unicode\.$"):
            canonical_json({"refund": [{"card": "4111\ud800"}]})
        with self.assertRaises(PayloadError) as raised:
            canonical_json({"amount": Decimal("4111.11")})
        self.assertNotIn("4111", str(raised.exception))

    def test_a_snapshot_shares_nothing_and_an_enum_is_sent_as_its_text(self) -> None:
        class Currency(str, enum.Enum):
            USD = "usd-value"

        mine: dict[str, Any] = {"lines": ({"sku": "A"},), "currency": Currency.USD}
        copy = snapshot(mine)
        mine["lines"][0]["sku"] = "B"
        self.assertEqual(copy, {"lines": [{"sku": "A"}], "currency": "usd-value"})
        self.assertIs(type(copy["currency"]), str)
        self.assertEqual(canonical_json({"c": Currency.USD}), '{"c":"usd-value"}')


if __name__ == "__main__":
    unittest.main()
