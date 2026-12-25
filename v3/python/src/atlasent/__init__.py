"""Asks AtlaSent whether an action should run, and runs it only if the answer is proceed and its permit verifies."""

from ._client import AgentExecutionContext, AgentExecutionReceipt, AtlaSent, Failed, Succeeded, TrackedExecution
from ._errors import AtlaSentError, ExecutionUnconfirmedError, NotAuthorisedError
from ._http import Response, Transport
from ._types import ApprovalRequest, Decision, EvaluateRequest, ExecutionResultResponse, NamedThing, Outcome, Permit, Reason, VerifyPermitResponse
from ._version import __version__

__all__ = [
    "AgentExecutionContext",
    "AgentExecutionReceipt",
    "ApprovalRequest",
    "AtlaSent",
    "AtlaSentError",
    "Decision",
    "EvaluateRequest",
    "ExecutionResultResponse",
    "ExecutionUnconfirmedError",
    "Failed",
    "NamedThing",
    "NotAuthorisedError",
    "Outcome",
    "Permit",
    "Reason",
    "Response",
    "Succeeded",
    "TrackedExecution",
    "Transport",
    "VerifyPermitResponse",
    "__version__",
]
