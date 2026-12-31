import inspect
import json
import math
import os
import random
import re
import time
import uuid
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Generic, Literal, Mapping, NamedTuple, NoReturn, TypeVar, cast
from urllib.parse import quote, urlsplit

from . import _http
from ._errors import AtlaSentError, ExecutionUnconfirmedError, NotAuthorisedError, not_proof_it_didnt_run, wait_ended
from ._payload import PayloadError, canonical_json, snapshot
from ._types import ApprovalRequest, Decision, EvaluateRequest, ExecutionResultResponse, Outcome, Permit, VerifyPermitResponse
from ._version import __version__

T = TypeVar("T")

# Only answers that may change by themselves. A 4xx refusal such as a 409 or a 422 won't, so it's never retried.
_RETRY_STATUSES = frozenset({429, 502, 503, 504})
# However long a server asks for. A caller is usually holding something open while this waits.
_MAX_RETRY_AFTER_SECONDS = 10.0
# A request is written just after its decision, so a 404 this soon only means it isn't there yet.
_APPEARS_WITHIN_SECONDS = 120.0
# What a header may hold. A key with a line break in it would otherwise be quoted in the runtime's own error.
_HEADER_TEXT = re.compile(r"[\x21-\x7e]+")
_NEEDS_NEWER = "This version of the SDK can't run this action. The function wasn't called."
_ADDRESS = "base_url must be an http or https address, such as https://atlasent.example.com."


def retry_wait_seconds(attempt: int, retry_after: str | None) -> float:
    """What Retry-After asks for, up to the cap, or a growing wait with some jitter."""
    if retry_after:
        try:
            asked = float(retry_after)
        except ValueError:
            try:
                when = parsedate_to_datetime(retry_after)
                asked = ((when if when.tzinfo else when.replace(tzinfo=timezone.utc)) - datetime.now(timezone.utc)).total_seconds()
            except ValueError:
                asked = -1.0
        if math.isfinite(asked) and asked >= 0:
            return min(asked, _MAX_RETRY_AFTER_SECONDS)
    return 0.1 * 2.0**attempt + random.random() * 0.1


def resolve_base_url(base_url: str | None) -> str:
    """The API's address: ``base_url`` if given, or else ATLASENT_URL.

    There's deliberately no default, because the only one possible is a developer's own machine, and a deployment that
    forgot to set it would send its key and actions there.
    """
    value = (base_url if base_url is not None else os.environ.get("ATLASENT_URL", "")).strip()
    if not value:
        raise ValueError("base_url is required. Pass your AtlaSent API's address, or set ATLASENT_URL.")
    try:
        url = urlsplit(value)
        host, _port = url.hostname, url.port
    except ValueError:
        raise ValueError(_ADDRESS) from None
    if url.scheme not in {"http", "https"} or not host or re.search(r"[\s\\\x00-\x1f\x7f]", value):
        raise ValueError(_ADDRESS)
    # The key is sent with every request, so plain http is only for this machine, where it never crosses a network.
    if url.scheme == "http" and not (host in {"localhost", "::1"} or re.fullmatch(r"127\.\d{1,3}\.\d{1,3}\.\d{1,3}", host)):
        raise ValueError("base_url must use https, unless it's this machine (localhost, 127.0.0.0/8 or ::1), so the API key is never sent unencrypted.")
    # The key goes in a header, never the address, and a query or fragment would end up in the middle of every path.
    if "@" in url.netloc or "?" in value or "#" in value:
        raise ValueError("base_url must not hold credentials, a query or a fragment.")
    return value.removesuffix("/")


Phase = Literal["evaluating", "not_authorised", "verification_unconfirmed", "execution_unconfirmed", "executor_report_recorded"]


@dataclass(frozen=True)
class AgentExecutionReceipt:
    """Local correlation metadata, not independent evidence or a new authority grant.

    No key, permit token, payload, prompt, return value or exception text is kept here.
    """

    correlation_id: str
    action: str
    phase: Phase
    decision_id: str | None = None
    permit_id: str | None = None
    fingerprint: str | None = None
    approval_request_id: str | None = None
    outcome: Outcome | None = None
    evidence_status: Literal["not_observed"] = "not_observed"


@dataclass(frozen=True)
class AgentExecutionContext:
    correlation_id: str
    decision_id: str
    permit_id: str
    fingerprint: str


class Succeeded(NamedTuple, Generic[T]):
    value: T
    receipt: AgentExecutionReceipt
    ok: Literal[True] = True


class Failed(NamedTuple):
    error: Exception
    receipt: AgentExecutionReceipt
    ok: Literal[False] = False


TrackedExecution = Succeeded[T] | Failed


def _canonical(value: object, name: str) -> str:
    try:
        return canonical_json(value, name)
    except PayloadError as error:
        raise AtlaSentError(str(error), None, "invalid_request") from None


def _said(value: object) -> bool:
    return isinstance(value, str) and value.strip() != ""


class AtlaSent:
    """Asks AtlaSent whether an action should run, and runs it only if the answer is proceed and its permit verifies.

    One client is one key. It holds no connection and may be shared between threads.
    """

    def __init__(self, api_key: str, base_url: str | None = None, *, retries: int = 2, timeout_seconds: float = 5.0, transport: _http.Transport = _http.send) -> None:
        """``base_url`` is your AtlaSent API's address. Without it, ATLASENT_URL is read. There's no default.

        ``retries`` is how many times to retry after a network failure, or a 429, 502, 503 or 504. Each retry reuses its
        idempotency key. ``timeout_seconds`` bounds each wait on the network.
        """
        problem = "api_key is required" if not api_key else None if isinstance(api_key, str) and _HEADER_TEXT.fullmatch(api_key) else "api_key isn't a valid key: check it for spaces or line breaks."
        self.__api_key = api_key
        # Gone before anything can raise, because some error reporters record every local variable.
        del api_key
        self._base_url = ""
        if problem is not None:
            raise ValueError(problem)
        if type(retries) is not int or retries < 0:
            raise ValueError("retries must be a whole number, 0 or more.")
        if type(timeout_seconds) not in (int, float) or not 0 < timeout_seconds < float("inf"):
            raise ValueError("timeout_seconds must be a number above 0.")
        self._base_url = resolve_base_url(base_url)
        self._retries = retries
        self._timeout_seconds = timeout_seconds
        self._transport = transport

    def __repr__(self) -> str:
        return f"AtlaSent(base_url={self._base_url!r})"

    def __getstate__(self) -> NoReturn:
        raise TypeError("An AtlaSent client holds a key, so it can't be pickled. Make one in each process.")

    def _request(self, method: Literal["GET", "POST"], path: str, body: object = None, idempotency_key: str | None = None, retries: int | None = None) -> Any:
        """Every call goes through here, so any failure is an AtlaSentError with its code and next step."""
        # Written once, so a retry with the same idempotency key can't carry a different body.
        data = _canonical(body, "request").encode() if method == "POST" else None
        if idempotency_key is not None:
            if not isinstance(idempotency_key, str) or not _HEADER_TEXT.fullmatch(idempotency_key) or len(idempotency_key) > 200:
                raise AtlaSentError("An idempotency key must be 1 to 200 letters, digits or plain punctuation, with no spaces.", None, "invalid_request")
        last = AtlaSentError("AtlaSent couldn't be reached.", None, "network_error")
        retry_after: str | None = None
        for attempt in range((self._retries if retries is None else retries) + 1):
            if attempt > 0:
                time.sleep(retry_wait_seconds(attempt, retry_after))
            retry_after = None
            response = self._send(method, path, data, idempotency_key)
            if response is None:
                last = AtlaSentError("AtlaSent couldn't be reached.", None, "network_error")
                continue
            try:
                parsed = json.loads(response.body)
            except (ValueError, RecursionError):
                parsed = None
            if 200 <= response.status < 300 and isinstance(parsed, dict):
                return parsed
            error = parsed.get("error") if isinstance(parsed, dict) else None
            error = error if isinstance(error, dict) else {}
            failure = AtlaSentError(str(error.get("message") or "AtlaSent returned an error."), response.status, str(error.get("code") or "unknown_error"), error.get("next_step"))
            if response.status not in _RETRY_STATUSES:
                raise failure
            retry_after = response.headers.get("retry-after")
            last = failure
        raise last

    def _send(self, method: str, path: str, data: bytes | None, idempotency_key: str | None) -> _http.Response | None:
        """One call, or None if there was no answer. The only place that holds the key in a variable, and it raises
        nothing of its own, so an error reporter that records local variables never records the key."""
        # The name says which package is calling, so a firewall doesn't take it for a script. Nothing else is added.
        headers = {"Authorization": f"Bearer {self.__api_key}", "Accept": "application/json", "User-Agent": f"atlasent-python/{__version__}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        try:
            return self._transport(method, self._base_url + path, headers, data, self._timeout_seconds)
        except OSError:
            return None
        finally:
            # They hold the key. An unexpected error keeps this frame, and an error reporter may record what's in it.
            del headers

    def evaluate(self, request: EvaluateRequest, idempotency_key: str | None = None) -> Decision:
        """Asks whether this exact action should run. A wait or a stop is a normal answer, not an error."""
        return cast(Decision, self._request("POST", "/v1/evaluate", request, str(uuid.uuid4()) if idempotency_key is None else idempotency_key))

    def get_approval_request(self, request_id: str) -> ApprovalRequest:
        """Reads a waiting request. Once it's approved, the key that asked gets its permit here."""
        return self._approval(request_id, None)

    def _approval(self, request_id: str, retries: int | None) -> ApprovalRequest:
        return cast(ApprovalRequest, self._request("GET", f"/v1/approval-requests/{quote(request_id, safe='')}", retries=retries))

    def verify_permit(self, permit: str, action: str, payload: Mapping[str, Any], audience: str | None = None) -> VerifyPermitResponse:
        """Checks a permit against the exact action, and uses it up. Run the action only if this succeeds.

        It's never retried: a lost response may mean the permit is already used, so a retry would fail. After any error,
        don't run the action. ``permit_already_used`` doesn't show whether the action ran: check the other system before
        you evaluate again.
        """
        body = {"permit": permit, "action": action, "payload": payload, **({"audience": audience} if audience else {})}
        return cast(VerifyPermitResponse, self._request("POST", "/v1/verify-permit", body, str(uuid.uuid4()), retries=0))

    def report_execution(self, permit_id: str, status: Literal["succeeded", "failed"], external_ref: str | None = None) -> ExecutionResultResponse:
        """Says how the action ended. Sending the same report again is safe."""
        body = {"permit_id": permit_id, "status": status, **({"external_ref": external_ref} if external_ref else {})}
        return cast(ExecutionResultResponse, self._request("POST", "/v1/execution-results", body, str(uuid.uuid4())))

    def protect(
        self,
        request: EvaluateRequest,
        run: Callable[[dict[str, Any]], T],
        *,
        wait_for_approval_seconds: float = 0,
        on_waiting: Callable[[Decision], object] | None = None,
        idempotency_key: str | None = None,
        poll_every_seconds: float = 5.0,
    ) -> T:
        """Runs ``run`` only if AtlaSent says proceed and the permit verifies, and returns what it returns.

        Anything else, including AtlaSent being unreachable, raises and ``run`` is never called. Once it's called, an
        exception from it or a report that isn't recorded raises ExecutionUnconfirmedError: check the target, don't rerun.

        ``run`` is given the payload that was authorized. Act on that, not on your own variables, and what runs is
        exactly what was approved.

        ``wait_for_approval_seconds`` is how long to wait for people to approve when the decision is wait. At 0, a wait
        raises NotAuthorisedError straight away. ``on_waiting`` is called once if the wait starts, so you can say who
        it's waiting for.

        ``idempotency_key`` is your own name for this one run, such as a job's ID. Asking again with the same key and the
        same request within 24 hours continues it, so a job that restarts keeps its approval request and can't run the
        action twice. No refusal after a restart shows whether an earlier attempt ran it: check the other system before
        using a new key. Left out, every call is a new request.
        """
        _ordinary(run)
        outcome = self._run_protected(request, lambda _context, payload: run(payload), False, wait_for_approval_seconds, on_waiting, idempotency_key, poll_every_seconds)
        if outcome.ok is False:
            raise outcome.error
        return outcome.value

    def protect_tracked(
        self,
        request: EvaluateRequest,
        run: Callable[[AgentExecutionContext, dict[str, Any]], T],
        *,
        wait_for_approval_seconds: float = 0,
        on_waiting: Callable[[Decision], object] | None = None,
        idempotency_key: str | None = None,
        poll_every_seconds: float = 5.0,
    ) -> TrackedExecution[T]:
        """The same path as ``protect``, returning a result with a receipt instead of raising.

        ``run`` is given the execution's context, then the payload that was authorized, and is called at most once.
        ``ok`` being False isn't permission to try again. The receipt is local metadata, never independent evidence.
        """
        return self._run_protected(request, run, True, wait_for_approval_seconds, on_waiting, idempotency_key, poll_every_seconds)

    def _approved_permit(self, decision: Decision, wait_seconds: float, on_waiting: Callable[[Decision], object] | None, poll_seconds: float) -> Permit:
        """Follows a waiting decision to its permit. A moment's trouble reaching AtlaSent doesn't end the wait, but a
        refusal, a request that ended, or the time running out does, and always by raising."""
        request_id = cast(str, decision["approval_request_id"])
        started = time.monotonic()
        last: ApprovalRequest | None = None
        if on_waiting is not None:
            _refuse_unrun(on_waiting(decision), "on_waiting")
        while True:
            left = started + wait_seconds - time.monotonic()
            if left <= 0:
                raise NotAuthorisedError(decision) if last is None else wait_ended(decision, last)
            time.sleep(min(max(poll_seconds, 0), left))
            try:
                approval = self._approval(request_id, 0)
            except AtlaSentError as error:
                early = error.status == 404 and last is None and time.monotonic() - started < _APPEARS_WITHIN_SECONDS
                if error.status is None or error.status == 200 or error.status in _RETRY_STATUSES or early:
                    continue
                raise
            if (approval.get("request_id"), approval.get("decision_id"), approval.get("fingerprint")) != (request_id, decision["decision_id"], decision["fingerprint"]):
                raise AtlaSentError("AtlaSent returned a different approval request.", None, "invalid_decision")
            last = approval
            state = approval.get("state")
            if state in {"open", "partially_approved"}:
                continue
            if state != "approved":
                raise wait_ended(decision, approval)
            permit = approval.get("permit")
            if permit is not None:
                return permit
            # Signing can be unavailable for a moment. Anything else means the permit will never come.
            if approval.get("permit_unavailable") is not True:
                raise wait_ended(decision, approval)

    def _run_protected(
        self,
        request: EvaluateRequest,
        run: Callable[[AgentExecutionContext, dict[str, Any]], T],
        tracked: bool,
        wait_seconds: float,
        on_waiting: Callable[[Decision], object] | None,
        idempotency_key: str | None,
        poll_seconds: float,
    ) -> TrackedExecution[T]:
        _ordinary(run)
        if on_waiting is not None:
            _ordinary(on_waiting, "on_waiting")
        result = self._attempt(request, run, tracked, wait_seconds, on_waiting, idempotency_key, poll_seconds)
        if result.ok is False:
            return result._replace(error=not_proof_it_didnt_run(result.error, idempotency_key is not None))
        return result

    def _attempt(
        self,
        request: EvaluateRequest,
        run: Callable[[AgentExecutionContext, dict[str, Any]], T],
        tracked: bool,
        wait_seconds: float,
        on_waiting: Callable[[Decision], object] | None,
        idempotency_key: str | None,
        poll_seconds: float,
    ) -> TrackedExecution[T]:
        correlation_id = str(uuid.uuid4())
        receipt = AgentExecutionReceipt(correlation_id, str(request.get("action", "")), "evaluating")
        try:
            # Copied once, so changing the original while this waits can't change what's verified or run.
            _canonical(request, "request")
            request = cast(EvaluateRequest, snapshot(request))
            _canonical(request, "request")
            decision = self.evaluate(request, correlation_id if idempotency_key is None else idempotency_key)
        except Exception as error:
            return Failed(error, receipt)
        # A successful status only says JSON arrived, not that it's a decision.
        receipt = replace(receipt, phase="not_authorised")
        if not isinstance(decision.get("reasons"), list) or not all(isinstance(reason, dict) for reason in decision["reasons"]):
            return Failed(AtlaSentError("AtlaSent returned an invalid decision.", None, "invalid_decision"), receipt)
        outcome = decision.get("outcome")
        receipt = replace(
            receipt,
            decision_id=decision["decision_id"] if _said(decision.get("decision_id")) else None,
            fingerprint=decision["fingerprint"] if _said(decision.get("fingerprint")) else None,
            approval_request_id=decision["approval_request_id"] if _said(decision.get("approval_request_id")) else None,
            outcome=outcome if outcome in ("proceed", "wait", "stop") else None,
        )
        offered = decision.get("permit")
        bound = receipt.decision_id is not None and receipt.fingerprint is not None
        try:
            if outcome == "wait" and not offered and wait_seconds > 0 and bound and receipt.approval_request_id is not None:
                permit = self._approved_permit(decision, wait_seconds, on_waiting, poll_seconds)
            elif outcome == "proceed" and offered:
                permit = offered
            else:
                decision.setdefault("outcome", cast(Any, "no decision"))
                raise NotAuthorisedError(decision)
            if not bound or not isinstance(permit, dict) or not _said(permit.get("permit_id")) or not _said(permit.get("token")):
                raise AtlaSentError("AtlaSent returned an incomplete permit binding.", None, "invalid_decision")
        except Exception as error:
            return Failed(error, receipt)
        permit_id, decision_id, fingerprint = permit["permit_id"], cast(str, receipt.decision_id), cast(str, receipt.fingerprint)
        receipt = replace(receipt, phase="verification_unconfirmed", permit_id=permit_id)
        try:
            # An answer that ties the action to something this version doesn't know is refused, never ignored.
            if "operation" in decision:
                raise AtlaSentError(_NEEDS_NEWER, None, "unsupported_action")
            verified = self.verify_permit(permit["token"], request["action"], request["payload"], request.get("audience"))
            if (
                verified.get("verified") is not True
                or (verified.get("permit_id"), verified.get("decision_id"), verified.get("action"), verified.get("fingerprint")) != (permit_id, decision_id, request["action"], fingerprint)
                or cast(Any, verified).get("offline") is True
            ):
                raise NotAuthorisedError(decision)
            if "operation" in verified:
                raise AtlaSentError(_NEEDS_NEWER, None, "unsupported_action")
        except Exception as error:
            return Failed(error, receipt)
        context = AgentExecutionContext(correlation_id, decision_id, permit_id, fingerprint)
        receipt = replace(receipt, phase="execution_unconfirmed")
        try:
            value = run(context, snapshot(request["payload"]))
            _refuse_unrun(value, "run")
        except Exception as error:
            unknown = ExecutionUnconfirmedError(permit_id, decision_id, "callback")
            unknown.__cause__ = error
            return Failed(unknown, receipt)
        try:
            report = self.report_execution(permit_id, "succeeded", correlation_id if tracked else None)
            if report.get("recorded") is not True or report.get("permit_id") != permit_id:
                raise AtlaSentError("The execution report did not match the permit.", None, "invalid_report")
        except Exception as error:
            unrecorded = ExecutionUnconfirmedError(permit_id, decision_id, "report")
            unrecorded.__cause__ = error
            return Failed(unrecorded, receipt)
        return Succeeded(value, replace(receipt, phase="executor_report_recorded"))


def _ordinary(function: Callable[..., object], name: str = "run") -> None:
    """Calling any of these only makes something for later, so its body wouldn't run and nothing would say so."""
    later = (inspect.iscoroutinefunction, inspect.isgeneratorfunction, inspect.isasyncgenfunction)
    if not callable(function) or any(test(form) for test in later for form in (function, getattr(function, "__call__", None))):
        raise TypeError(f"{name} must be an ordinary function: not async, and not a generator. From asyncio, call this with asyncio.to_thread.")


def _refuse_unrun(value: object, name: str) -> None:
    """A function can still give back something nobody will run. It mustn't be reported as if it had."""
    if inspect.isawaitable(value) or inspect.isgenerator(value) or inspect.isasyncgen(value):
        if inspect.iscoroutine(value) or inspect.isgenerator(value):
            value.close()
        raise TypeError(f"{name} gave back something to await or step through, which this client doesn't do.")
