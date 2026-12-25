"""The API's shapes: what each call sends and gets back."""

from typing import Any, Literal, NotRequired, TypedDict

Outcome = Literal["proceed", "wait", "stop"]


class NamedThingObject(TypedDict):
    id: str


NamedThing = str | NamedThingObject


class EvaluateRequest(TypedDict):
    action: str
    actor: NamedThing
    target: NotRequired[NamedThing]
    payload: dict[str, Any]
    intent: NotRequired[str]
    audience: NotRequired[str]


class Reason(TypedDict):
    code: str
    detail: str


class Permit(TypedDict):
    token: str
    permit_id: str
    expires_at: str


class DecisionFix(TypedDict):
    code: str
    field: NotRequired[str]
    description: str


class Decision(TypedDict):
    decision_id: str
    outcome: Outcome
    reasons: list[Reason]
    deny_codes: list[str]
    next_step: str | None
    fixes: list[DecisionFix]
    approvers: list[str]
    approver_counts: NotRequired[dict[str, int]]
    in_order: NotRequired[bool]
    approval_request_id: str | None
    fingerprint: str | None
    environment_id: NotRequired[str]
    permit: Permit | None
    wait_route: Literal["approval", "escalation"] | None


class ApprovalRequest(TypedDict):
    request_id: str
    decision_id: str
    action: str
    fingerprint: str
    state: str
    next_step: NotRequired[str]
    detail: NotRequired[str]
    reject_reason: str | None
    permit: Permit | None
    permit_refused: NotRequired[str]
    permit_unavailable: NotRequired[bool]


class VerifyPermitRequest(TypedDict):
    permit: str
    action: str
    payload: dict[str, Any]
    audience: NotRequired[str]


class VerifyPermitResponse(TypedDict):
    verified: Literal[True]
    permit_id: str
    decision_id: str
    action: str
    fingerprint: str


class ExecutionResultRequest(TypedDict):
    permit_id: str
    status: Literal["succeeded", "failed"]
    external_ref: NotRequired[str]


class ExecutionResultResponse(TypedDict):
    recorded: Literal[True]
    permit_id: str
