import contextlib
import copy
import functools
import io
import json
import logging
import os
import pickle
import threading
import traceback
import unittest
import unittest.mock
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, AsyncIterator, Iterator, cast

from atlasent import AtlaSent, AtlaSentError, EvaluateRequest, ExecutionUnconfirmedError, NotAuthorisedError, Response, Transport
from atlasent._client import resolve_base_url, retry_wait_seconds

PAYLOAD = {"order": "1", "amount": 640, "currency": "USD"}
REQUEST: EvaluateRequest = {"action": "refund.issue", "actor": "a", "payload": PAYLOAD}
PERMIT = {"token": "tok_secret", "permit_id": "pmt_1", "expires_at": "2030-01-01"}
WAIT: dict[str, Any] = {"decision_id": "dec_1", "outcome": "wait", "wait_route": "approval", "reasons": [{"code": "x", "detail": "Over $500."}], "deny_codes": [], "next_step": "obtain_approval", "fixes": [], "approvers": ["Support lead"], "approval_request_id": "apr_1", "fingerprint": "fp_1", "permit": None}
STOP = {**WAIT, "outcome": "stop", "wait_route": None, "approval_request_id": None}
PROCEED = {**STOP, "outcome": "proceed", "permit": PERMIT}
EXACT = {"verified": True, "permit_id": "pmt_1", "decision_id": "dec_1", "action": "refund.issue", "fingerprint": "fp_1"}
RECORDED = {"recorded": True, "permit_id": "pmt_1"}


def approval(state: str, **extra: Any) -> dict[str, Any]:
    return {"request_id": "apr_1", "decision_id": "dec_1", "action": "refund.issue", "fingerprint": "fp_1", "state": state, "reject_reason": None, "permit": None, "payload": PAYLOAD, **extra}


class Fake:
    """Gives each answer in turn, then the last one again. A number is a refusal with that status."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers)
        self.calls: list[dict[str, Any]] = []
        transport: Transport = self.send
        self.client = AtlaSent("atl_key_secret", "https://atlasent.test", transport=transport)

    def send(self, method: str, url: str, headers: Any, body: bytes | None, timeout: float) -> Response:
        self.calls.append({"method": method, "path": url.removeprefix("https://atlasent.test"), "key": headers.get("Idempotency-Key"), "body": json.loads(body) if body else None, "timeout": timeout})
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            return Response(answer, {}, json.dumps({"error": {"code": f"c{answer}", "message": "No.", "next_step": "re_evaluate"}}).encode())
        return Response(200, {}, answer if isinstance(answer, bytes) else json.dumps(answer).encode())

    @property
    def paths(self) -> list[str]:
        return [call["path"] for call in self.calls]


class Quick(unittest.TestCase):
    """No test waits out a retry."""

    def setUp(self) -> None:
        patch = unittest.mock.patch("atlasent._client.retry_wait_seconds", return_value=0.0)
        patch.start()
        self.addCleanup(patch.stop)
        self.ran: list[Any] = []

    def run_it(self, payload: dict[str, Any]) -> str:
        self.ran.append(payload)
        return "done"


class Protect(Quick):
    def test_runs_the_function_once_its_verified_then_reports_it(self) -> None:
        fake = Fake(PROCEED, EXACT, RECORDED)
        self.assertEqual(fake.client.protect(REQUEST, self.run_it), "done")
        self.assertEqual(self.ran, [PAYLOAD])
        self.assertEqual(fake.paths, ["/v1/evaluate", "/v1/verify-permit", "/v1/execution-results"])
        self.assertEqual(fake.calls[1]["body"], {"permit": "tok_secret", "action": "refund.issue", "payload": PAYLOAD})
        self.assertEqual(fake.calls[2]["body"], {"permit_id": "pmt_1", "status": "succeeded"})

    def test_never_runs_the_function_on_anything_else(self) -> None:
        cases: dict[str, list[Any]] = {
            "wait": [WAIT],
            "stop": [STOP],
            "stop with a permit": [{**STOP, "permit": PERMIT}],
            "wait with a permit": [{**WAIT, "permit": PERMIT}],
            "an unknown outcome": [{**PROCEED, "outcome": "allow"}],
            "no outcome": [{key: value for key, value in PROCEED.items() if key != "outcome"}],
            "proceed with no permit": [{**PROCEED, "permit": None}],
            "an incomplete permit": [{**PROCEED, "permit": {"token": "t"}}],
            "a permit that isn't one": [{**PROCEED, "permit": "tok"}],
            "no decision ID": [{**PROCEED, "decision_id": None}, {**EXACT, "decision_id": None}],
            "no fingerprint": [{**PROCEED, "fingerprint": None}, {**EXACT, "fingerprint": None}],
            "an empty answer": [{}],
            "reasons that aren't": [{**PROCEED, "reasons": ["x"]}],
            "a list": [b"[]"],
            "unreadable": [b"not json"],
            "unreachable": [OSError("down")],
            "a timeout": [TimeoutError()],
            "refused": [403],
            "unavailable": [503],
            "the permit is refused": [PROCEED, 422],
            "verify times out": [PROCEED, TimeoutError()],
            "verify is unavailable": [PROCEED, 503],
            "verify is unreadable": [PROCEED, b""],
            "verify says no": [PROCEED, {**EXACT, "verified": False}],
            "verify says something like yes": [PROCEED, {**EXACT, "verified": "true"}],
            "verify is empty": [PROCEED, {}],
            "verify is offline": [PROCEED, {**EXACT, "offline": True}],
            "another permit": [PROCEED, {**EXACT, "permit_id": "pmt_2"}],
            "another decision": [PROCEED, {**EXACT, "decision_id": "dec_2"}],
            "another action": [PROCEED, {**EXACT, "action": "refund.void"}],
            "another fingerprint": [PROCEED, {**EXACT, "fingerprint": "fp_2"}],
        }
        for name, answers in cases.items():
            with self.subTest(name):
                fake = Fake(*answers)
                with self.assertRaises((NotAuthorisedError, AtlaSentError)):
                    fake.client.protect(REQUEST, self.run_it)
                self.assertEqual(self.ran, [])
                self.assertLessEqual(fake.paths.count("/v1/verify-permit"), 1)

    def test_a_function_that_raises_is_an_unknown_outcome_never_a_reported_one(self) -> None:
        fake = Fake(PROCEED, EXACT)
        cause = RuntimeError("provider timeout after dispatch")

        def fails(_payload: dict[str, Any]) -> None:
            raise cause

        with self.assertRaises(ExecutionUnconfirmedError) as raised:
            fake.client.protect(REQUEST, fails)
        self.assertEqual((raised.exception.stage, raised.exception.permit_id, raised.exception.decision_id), ("callback", "pmt_1", "dec_1"))
        self.assertIs(raised.exception.__cause__, cause)
        self.assertEqual(len(fake.calls), 2)

    def test_a_report_that_isnt_recorded_is_said_and_the_function_isnt_called_again(self) -> None:
        for answer in [400, {"recorded": True, "permit_id": "other"}, {"recorded": False, "permit_id": "pmt_1"}, OSError()]:
            self.ran.clear()
            with self.subTest(str(answer)), self.assertRaises(ExecutionUnconfirmedError) as raised:
                Fake(PROCEED, EXACT, answer).client.protect(REQUEST, self.run_it)
            self.assertEqual((raised.exception.stage, len(self.ran)), ("report", 1))

    def test_refuses_a_function_nothing_would_await(self) -> None:
        async def later(_payload: dict[str, Any]) -> None:
            self.ran.append("ran")

        fake = Fake(PROCEED, EXACT, RECORDED)
        with self.assertRaisesRegex(TypeError, "asyncio.to_thread"):
            fake.client.protect(REQUEST, later)  # type: ignore[unused-coroutine]
        self.assertEqual(fake.calls, [])
        with self.assertRaises(ExecutionUnconfirmedError):
            fake.client.protect(REQUEST, lambda payload: later(payload))  # type: ignore[unused-coroutine]
        self.assertEqual((self.ran, len(fake.calls)), ([], 2))

    def test_what_runs_is_what_was_authorised_whatever_the_caller_changes_meanwhile(self) -> None:
        mine = dict(PAYLOAD)
        fake = Fake(PROCEED, EXACT, RECORDED)
        answer = fake.send

        def changes(*args: Any) -> Response:
            mine["amount"] = 1_000_000
            return answer(*args)

        client = AtlaSent("k", "https://atlasent.test", transport=changes)
        client.protect({**REQUEST, "payload": mine}, self.run_it)
        self.assertEqual(self.ran, [PAYLOAD])
        self.assertEqual([call["body"]["payload"] for call in fake.calls[:2]], [PAYLOAD, PAYLOAD])


class Waiting(Quick):
    def test_asks_waits_uses_the_permit_once_runs_and_reports(self) -> None:
        fake = Fake(WAIT, 404, approval("open"), 503, OSError("down"), approval("partially_approved"), approval("approved", permit_unavailable=True), approval("approved", permit=PERMIT), EXACT, RECORDED)
        told: list[Any] = []
        self.assertEqual(fake.client.protect(REQUEST, self.run_it, wait_for_approval_seconds=5, on_waiting=told.append, poll_every_seconds=0), "done")
        self.assertEqual([decision["approvers"] for decision in told], [["Support lead"]])
        self.assertEqual(fake.paths, ["/v1/evaluate", *["/v1/approval-requests/apr_1"] * 7, "/v1/verify-permit", "/v1/execution-results"])
        self.assertEqual(len(self.ran), 1)

    def test_without_a_time_to_wait_raises_straight_away(self) -> None:
        for seconds in [0, -1, float("nan")]:
            fake = Fake(WAIT)
            with self.assertRaises(NotAuthorisedError) as raised:
                fake.client.protect(REQUEST, self.run_it, wait_for_approval_seconds=seconds)
            self.assertIsNone(raised.exception.approval)
            self.assertEqual((raised.exception.decision["outcome"], len(fake.calls), self.ran), ("wait", 1, []))

    def test_never_runs_when_the_request_doesnt_end_in_a_verified_permit(self) -> None:
        cases: dict[str, tuple[list[Any], type[Exception], str]] = {
            "rejected": ([approval("rejected", reject_reason="Duplicate.")], NotAuthorisedError, "it was rejected. Duplicate."),
            "expired": ([approval("expired")], NotAuthorisedError, "expired"),
            "withdrawn": ([approval("withdrawn")], NotAuthorisedError, "withdrawn"),
            "no approver": ([approval("no_approver")], NotAuthorisedError, "nobody can approve"),
            "unknown state": ([approval("granted", permit=PERMIT)], NotAuthorisedError, "ended"),
            "open with a permit": ([approval("open", permit=PERMIT)], NotAuthorisedError, "in time"),
            "permit refused": ([approval("approved", permit_refused="separation_of_duties", detail="Ask again.")], NotAuthorisedError, "Ask again."),
            "no permit": ([approval("approved")], NotAuthorisedError, "can't be collected"),
            "never answered": ([OSError()], NotAuthorisedError, "wait"),
            "another request": ([approval("approved", request_id="apr_2", permit=PERMIT)], AtlaSentError, "different"),
            "another fingerprint": ([approval("approved", fingerprint="fp_2", permit=PERMIT)], AtlaSentError, "different"),
            "forbidden": ([403], AtlaSentError, "No."),
            "gone": ([approval("open"), 404], AtlaSentError, "No."),
            "not verified": ([approval("approved", permit=PERMIT), 422], AtlaSentError, "No."),
            "empty permit": ([approval("approved", permit={})], AtlaSentError, "incomplete"),
        }
        for name, (answers, error, message) in cases.items():
            with self.subTest(name), self.assertRaisesRegex(error, message):
                Fake(WAIT, *answers).client.protect(REQUEST, self.run_it, wait_for_approval_seconds=0.03, poll_every_seconds=0.001)
            self.assertEqual(self.ran, [])


class Tracked(Quick):
    def test_returns_a_metadata_only_receipt(self) -> None:
        fake = Fake(PROCEED, EXACT, RECORDED)
        result = fake.client.protect_tracked(REQUEST, lambda context, payload: (context.permit_id, payload["amount"]))
        assert result.ok
        self.assertEqual(result.value, ("pmt_1", 640))
        self.assertEqual((result.receipt.phase, result.receipt.evidence_status), ("executor_report_recorded", "not_observed"))
        self.assertEqual(fake.calls[0]["key"], result.receipt.correlation_id)
        self.assertEqual(fake.calls[2]["body"]["external_ref"], result.receipt.correlation_id)
        self.assertNotRegex(repr(result.receipt), "tok_secret|USD|640")

    def test_a_refusal_is_returned_not_raised(self) -> None:
        cases: list[tuple[list[Any], str]] = [([WAIT], "not_authorised"), ([PROCEED, 503], "verification_unconfirmed"), ([PROCEED, EXACT, 400], "execution_unconfirmed"), ([OSError()], "evaluating")]
        for answers, phase in cases:
            result = Fake(*answers).client.protect_tracked(REQUEST, lambda _context, _payload: None)
            self.assertEqual((result.ok, result.receipt.phase), (False, phase))

    def test_an_answer_this_version_doesnt_know_is_refused(self) -> None:
        extra = {"operation": {"id": "x"}}
        for answers in [({**PROCEED, **extra},), (PROCEED, {**EXACT, **extra})]:
            fake = Fake(*answers)
            result = fake.client.protect_tracked(REQUEST, lambda _context, payload: self.run_it(payload))
            self.assertFalse(result.ok)
            self.assertEqual(getattr(getattr(result, "error"), "code"), "unsupported_action")
            self.assertEqual((self.ran, len(fake.calls)), ([], len(answers)))


class Refusals(Quick):
    """What a restarted job is told. It sees only its own attempt."""

    def refused(self, *answers: Any, **options: Any) -> Exception:
        with self.assertRaises((AtlaSentError, NotAuthorisedError)) as raised:
            Fake(*answers).client.protect(REQUEST, self.run_it, **options)
        self.assertEqual(self.ran, [])
        return raised.exception

    def test_a_named_runs_refusal_says_an_earlier_attempt_may_have_run(self) -> None:
        waits = {"wait_for_approval_seconds": 5, "poll_every_seconds": 0}
        for answers in ([PROCEED, 409], [PROCEED, 422], [WAIT, approval("approved")], [OSError()], [STOP]):
            error = self.refused(*answers, idempotency_key="refund-7781", **waits)
            self.assertIn("an earlier attempt may have run the action. Check the other system before asking with a new key.", str(error))
            self.assertIsNone(getattr(error, "next_step", None))
        result = Fake(PROCEED, 422).client.protect_tracked(REQUEST, lambda _c, _p: None, idempotency_key="one")
        assert result.ok is False
        self.assertIn("an earlier attempt may have run", str(result.error))

    def test_a_used_permit_is_never_proof_and_other_refusals_of_a_new_run_are_as_they_were(self) -> None:
        def used(*_args: object) -> Response:
            return next(answers)

        answers = iter([Response(200, {}, json.dumps(PROCEED).encode()), Response(409, {}, b'{"error":{"code":"permit_already_used","message":"Used.","next_step":"read_back"}}')])
        with self.assertRaisesRegex(AtlaSentError, "Used. That doesn't show whether the action ran") as raised:
            AtlaSent("k", "https://atlasent.test", transport=used).protect(REQUEST, self.run_it)
        self.assertEqual(raised.exception.next_step, "read_back")
        collected = self.refused(WAIT, approval("approved", permit_refused="permit_already_used"), wait_for_approval_seconds=5, poll_every_seconds=0)
        self.assertIn("doesn't show whether the action ran", str(collected))
        plain = cast(AtlaSentError, self.refused(PROCEED, 422))
        self.assertEqual((str(plain), plain.next_step), ("No.", "re_evaluate"))


class WontRun(Quick):
    """Functions that only make something for later."""

    def test_are_refused_before_anything_is_asked(self) -> None:
        async def later(_value: Any) -> None:
            pass

        def steps(_value: Any) -> Iterator[int]:
            yield 1

        async def both(_value: Any) -> AsyncIterator[int]:
            yield 1

        class Later:
            async def __call__(self, _value: Any) -> None:
                pass

        for wrong in (later, steps, both, functools.partial(steps), Later(), None):
            fake = Fake(PROCEED, EXACT, RECORDED)
            with self.assertRaisesRegex(TypeError, "run must be"):
                fake.client.protect(REQUEST, cast(Any, wrong))
            with self.assertRaisesRegex(TypeError, "run must be"):
                fake.client.protect_tracked(REQUEST, cast(Any, wrong))
            if wrong is not None:
                with self.assertRaisesRegex(TypeError, "on_waiting must be"):
                    fake.client.protect(REQUEST, self.run_it, on_waiting=wrong)
            self.assertEqual(fake.calls, [])

    def test_arent_reported_as_run_when_only_handed_back(self) -> None:
        async def later() -> None:
            pass

        async def both() -> AsyncIterator[int]:
            yield 1

        for made in (lambda: later(), lambda: (n for n in [1]), lambda: both()):
            fake = Fake(PROCEED, EXACT, RECORDED)
            with self.assertRaises(ExecutionUnconfirmedError) as raised:
                fake.client.protect(REQUEST, lambda _payload: made())
            self.assertIsInstance(raised.exception.__cause__, TypeError)
            self.assertEqual(fake.paths, ["/v1/evaluate", "/v1/verify-permit"])
        fake = Fake(WAIT, approval("approved", permit=PERMIT))
        with self.assertRaisesRegex(TypeError, "on_waiting gave back"):
            fake.client.protect(REQUEST, self.run_it, on_waiting=lambda _decision: later(), wait_for_approval_seconds=5)
        self.assertEqual((fake.paths, self.ran), (["/v1/evaluate"], []))


class Locals(Quick):
    def test_the_key_isnt_in_any_variable_of_a_frame_an_error_passed_through(self) -> None:
        def shown(error: BaseException) -> str:
            # Only the SDK's own frames: this test's hold the fakes.
            whole = traceback.TracebackException.from_exception(error, capture_locals=True)
            kept, link = "", whole
            while link is not None:
                kept += "".join(str(frame.locals) for frame in link.stack if "/atlasent/" in frame.filename)
                link = cast(Any, link.__cause__ or link.__context__)
            return kept

        def protect(*answers: Any, **options: Any) -> None:
            Fake(*answers).client.protect(REQUEST, self.run_it, **options)

        attempts: list[Any] = [
            lambda: protect(OSError("down")),
            lambda: protect(RuntimeError("a broken transport")),
            lambda: protect(403),
            lambda: protect(PROCEED, 409),
            lambda: protect(STOP, idempotency_key="two words"),
            lambda: Fake(PROCEED).client.evaluate(cast(Any, {"action": object()})),
            lambda: AtlaSent("atl_key_secret", "http://127.0.0.1:1", retries=0).evaluate(REQUEST),
            lambda: AtlaSent("atl_key_secret\n", "https://atlasent.test"),
            lambda: AtlaSent("atl_key_secret", "not an address"),
            lambda: AtlaSent("atl_key_secret", "https://atlasent.test", retries=-1),
        ]
        for attempt in attempts:
            # Not assertRaises, which clears the frames this is about.
            try:
                attempt()
            except Exception as raised:
                text = shown(raised)
            else:
                text = ""
            self.assertTrue(text)
            self.assertNotIn("atl_key_secret", text)


class Retries(Quick):
    def test_refuses_numbers_that_cant_be_meant(self) -> None:
        for bad in [-1, 1.5, True, None, "2"]:
            with self.assertRaisesRegex(ValueError, "retries"):
                AtlaSent("k", "https://atlasent.test", retries=cast(Any, bad))
        for late in [0, -1, float("nan"), float("inf"), "5"]:
            with self.assertRaisesRegex(ValueError, "timeout_seconds"):
                AtlaSent("k", "https://atlasent.test", timeout_seconds=cast(Any, late))

    def test_a_retry_reuses_its_key_and_its_body(self) -> None:
        fake = Fake(503, OSError("down"), STOP)
        fake.client.evaluate(REQUEST)
        self.assertEqual(len(fake.calls), 3)
        self.assertEqual(len({call["key"] for call in fake.calls}), 1)
        self.assertEqual([call["body"] for call in fake.calls], [fake.calls[0]["body"]] * 3)

    def test_a_refusal_isnt_retried_and_says_what_to_do(self) -> None:
        for status in [302, 400, 401, 403, 409, 422, 500]:
            fake = Fake(status)
            with self.assertRaises(AtlaSentError) as raised:
                fake.client.evaluate(REQUEST)
            self.assertEqual((raised.exception.status, raised.exception.code, raised.exception.next_step, len(fake.calls)), (status, f"c{status}", "re_evaluate", 1))

    def test_verify_is_never_retried_and_a_report_is(self) -> None:
        fake = Fake(503)
        with self.assertRaises(AtlaSentError):
            fake.client.verify_permit("t", "a", {})
        self.assertEqual(len(fake.calls), 1)
        fake = Fake(503, RECORDED)
        fake.client.report_execution("pmt_1", "succeeded")
        self.assertEqual(len(fake.calls), 2)

    def test_the_callers_idempotency_key_is_sent_and_a_bad_one_refused(self) -> None:
        fake = Fake(STOP)
        with self.assertRaises(NotAuthorisedError):
            fake.client.protect(REQUEST, self.run_it, idempotency_key="refund-7781")
        self.assertEqual(fake.calls[0]["key"], "refund-7781")
        for bad in ["", "two words", "line\nbreak", "x" * 201]:
            with self.assertRaisesRegex(AtlaSentError, "idempotency key"):
                fake.client.protect(REQUEST, self.run_it, idempotency_key=bad)
        self.assertEqual(len(fake.calls), 1)


class RetryWait(unittest.TestCase):
    def test_honours_retry_after_up_to_a_cap(self) -> None:
        self.assertEqual(retry_wait_seconds(1, "2"), 2)
        self.assertEqual(retry_wait_seconds(1, "3600"), 10)
        self.assertEqual(retry_wait_seconds(1, "Fri, 01 Jan 2100 00:00:00 GMT"), 10)
        for ignored in [None, "", "soon", "-5", "inf", "nan", "Thu, 01 Jan 1970 00:00:00 GMT"]:
            self.assertTrue(0.2 <= retry_wait_seconds(1, ignored) <= 0.3, ignored)


class Settings(unittest.TestCase):
    def test_the_address(self) -> None:
        for good in ["https://atlasent.example.com", "https://example.com/atlasent/", "http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]:
            self.assertEqual(resolve_base_url(good), good.removesuffix("/"))
        for bad in ["", "atlasent.example.com", "ftp://x", "http://atlasent.example.com", "http://127.0.0.1.example.com", "http://localhost.example.com", "https://u:p@x.example", "https://x.example?a", "https://x.example/#a", "https://", "https://x.example:port", "https://x.example/\nHost: y", "http://localhost\\@evil.example", "http://127.0.0.1:80@evil.example"]:
            with self.subTest(bad), self.assertRaises(ValueError):
                resolve_base_url(bad)
        with unittest.mock.patch.dict(os.environ, {"ATLASENT_URL": "https://env.example"}):
            self.assertEqual(resolve_base_url(None), "https://env.example")
        with unittest.mock.patch.dict(os.environ, clear=True), self.assertRaisesRegex(ValueError, "base_url is required"):
            AtlaSent("k")

    def test_the_key_is_needed_and_never_shown(self) -> None:
        with self.assertRaisesRegex(ValueError, "required"):
            AtlaSent("", "https://x.example")
        with self.assertRaises(ValueError) as raised:
            AtlaSent("atl_key_secret\n", "https://x.example")
        client = Fake(STOP).client
        self.assertNotIn("atl_key_secret", f"{raised.exception} {client} {client!r}")
        for take in (pickle.dumps, copy.deepcopy):
            with self.assertRaisesRegex(TypeError, "holds a key"):
                take(client)

    def test_nothing_is_logged_or_printed(self) -> None:
        out = io.StringIO()
        root = logging.getLogger()
        handler = logging.StreamHandler(out)
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        self.addCleanup(root.setLevel, logging.WARNING)
        self.addCleanup(root.removeHandler, handler)
        runs: list[list[Any]] = [[PROCEED, EXACT, RECORDED], [WAIT, approval("rejected")], [PROCEED, 422]]
        errors: list[Exception] = []
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            for answers in runs:
                try:
                    Fake(*answers).client.protect(REQUEST, lambda _payload: None, wait_for_approval_seconds=1, poll_every_seconds=0)
                except Exception as error:
                    errors.append(error)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(len(errors), 2)
        for raised in errors:
            self.assertNotRegex(f"{raised!r} {raised} {vars(raised)}", "tok_secret|atl_key_secret|640")


class OverHttp(unittest.TestCase):
    """The real transport, against a real server on this machine."""

    @contextlib.contextmanager
    def serving(self, status: int, headers: dict[str, str], body: bytes) -> Iterator[tuple[str, list[tuple[str, dict[str, str], bytes]]]]:
        seen: list[tuple[str, dict[str, str], bytes]] = []

        class Handler(BaseHTTPRequestHandler):
            def answer(self) -> None:
                seen.append((f"{self.command} {self.path}", {k.lower(): v for k, v in self.headers.items()}, self.rfile.read(int(self.headers.get("content-length", 0)))))
                self.send_response(status)
                for name, value in {"Content-Length": str(len(body)), **headers}.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = answer

            def log_message(self, *_args: object) -> None:
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen
        finally:
            server.shutdown()
            thread.join()
            server.server_close()

    def test_sends_only_what_it_says_and_never_through_a_proxy_on_this_machine(self) -> None:
        with self.serving(200, {}, json.dumps(STOP).encode()) as (address, seen), unittest.mock.patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1"}):
            os.environ.pop("no_proxy", None)
            os.environ.pop("NO_PROXY", None)
            self.assertEqual(AtlaSent("k", address, retries=0).evaluate(REQUEST, "one")["outcome"], "stop")
            self.assertEqual(AtlaSent("k", address.replace("http:", "HTTP:"), retries=0).evaluate(REQUEST, "two")["outcome"], "stop")
        route, headers, body = seen[0]
        self.assertEqual((route, headers["authorization"], headers["idempotency-key"], headers["content-type"]), ("POST /v1/evaluate", "Bearer k", "one", "application/json"))
        self.assertEqual(json.loads(body), REQUEST)
        self.assertEqual(set(headers) - {"host", "connection", "content-length", "accept-encoding"}, {"authorization", "idempotency-key", "content-type", "accept", "user-agent"})

    def test_a_redirect_is_refused_not_followed(self) -> None:
        with self.serving(200, {}, json.dumps(PROCEED).encode()) as (other, reached):
            for status in [301, 302, 303, 307, 308]:
                with self.serving(status, {"Location": f"{other}/v1/evaluate"}, b"") as (address, _seen), self.assertRaises(AtlaSentError) as raised:
                    AtlaSent("k", address, retries=0).evaluate(REQUEST)
                self.assertEqual(raised.exception.status, status)
            self.assertEqual(reached, [])

    def test_an_answer_cut_short_or_nothing_listening_authorises_nothing(self) -> None:
        with self.serving(200, {"Content-Length": "9999"}, b'{"outcome":') as (address, _seen), self.assertRaises(AtlaSentError) as raised:
            AtlaSent("k", address, retries=0, timeout_seconds=2).evaluate(REQUEST)
        self.assertEqual((raised.exception.code, raised.exception.status), ("network_error", None))
        with self.assertRaises(AtlaSentError) as raised:
            AtlaSent("k", address, retries=0).evaluate(REQUEST)
        self.assertEqual((raised.exception.code, raised.exception.status), ("network_error", None))
        self.assertNotIn("Bearer", str(raised.exception.__context__))


if __name__ == "__main__":
    unittest.main()
