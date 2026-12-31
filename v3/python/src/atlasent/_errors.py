from typing import Literal, Mapping

from ._types import ApprovalRequest, Decision

# How a wait for approval ended without a permit, in words.
_WAIT_ENDED = {
    "open": "nobody approved it in time",
    "partially_approved": "not everyone approved it in time",
    "approved": "it was approved, but its permit can't be collected",
    "rejected": "it was rejected",
    "expired": "its approval request expired",
    "withdrawn": "its approval request was withdrawn",
    "no_approver": "nobody can approve it",
}


class NotAuthorisedError(Exception):
    """The action wasn't authorized. The protected function did not run.

    ``approval`` is there when ``protect`` waited for approval: how the request stood when the wait ended, without its
    permit.
    """

    def __init__(self, decision: Decision, approval: Mapping[str, object] | None = None, note: str = "") -> None:
        self.decision = decision
        self.approval = approval
        if approval is not None:
            why = _WAIT_ENDED.get(str(approval.get("state")), "its approval request ended")
            detail = approval.get("reject_reason") or approval.get("detail") or ""
        else:
            why = str(decision["outcome"])
            detail = next((reason.get("detail", "") for reason in decision["reasons"]), "")
        super().__init__(f"The action wasn't authorized: {why}. {detail}".strip() + (f" {note}" if note else ""))


class AtlaSentError(Exception):
    """AtlaSent refused or couldn't answer, so nothing is authorized.

    ``status`` is None if it couldn't be reached. Retries have already happened by the time this is raised.
    ``next_step`` says what to do, when AtlaSent gave one.
    """

    def __init__(self, message: str, status: int | None, code: str, next_step: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.next_step = next_step


# Said by every refusal of a named run. A restarted job sees only this attempt, never whether an earlier one acted.
_MAY_HAVE_RUN = "If this idempotency key was used before, an earlier attempt may have run the action. Check the other system before asking with a new key."
_USED = "That doesn't show whether the action ran. Check the other system before asking again."


def not_proof_it_didnt_run(error: Exception, named: bool) -> Exception:
    """The same refusal, saying what it can't rule out.

    ``protect`` never ran the function in this attempt, but under a key the caller chose an earlier attempt may have, so
    "evaluate again" isn't passed on as the next step.
    """
    if isinstance(error, NotAuthorisedError):
        used = error.approval is not None and error.approval.get("permit_refused") == "permit_already_used"
        return NotAuthorisedError(error.decision, error.approval, _MAY_HAVE_RUN if named else _USED) if named or used else error
    # Nothing under this key can have been sent if the request itself can't be.
    if not isinstance(error, AtlaSentError) or (error.status is None and error.code == "invalid_request"):
        return error
    if not named and error.code != "permit_already_used":
        return error
    return AtlaSentError(f"{error} {_MAY_HAVE_RUN if named else _USED}", error.status, error.code, None if error.next_step == "re_evaluate" else error.next_step)


class ExecutionUnconfirmedError(Exception):
    """Your function was called, and how it ended isn't known to AtlaSent. This doesn't authorise running it again.

    ``stage`` is "callback" when your function raised (its exception is ``__cause__``), or "report" when it returned but
    the report wasn't recorded. Check the target before you do anything else.
    """

    code = "execution_unconfirmed"

    def __init__(self, permit_id: str, decision_id: str, stage: Literal["callback", "report"]) -> None:
        self.permit_id = permit_id
        self.decision_id = decision_id
        self.stage = stage
        super().__init__(
            "The authorized callback was invoked but its outcome is unknown. Reconcile the target before retrying."
            if stage == "callback"
            else "The callback returned but its execution report is unconfirmed. Reconcile before retrying."
        )


# Only these are kept. The answer also holds the payload and people's names, and an error is what gets logged.
APPROVAL_KEPT = ("request_id", "decision_id", "action", "fingerprint", "state", "next_step", "detail", "reject_reason", "permit_refused", "permit_unavailable")


def wait_ended(decision: Decision, approval: ApprovalRequest) -> NotAuthorisedError:
    return NotAuthorisedError(decision, {field: approval.get(field) for field in APPROVAL_KEPT if field in approval})
