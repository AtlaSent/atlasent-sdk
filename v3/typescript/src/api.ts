/** The API's shapes: what each call sends and gets back. */
export interface paths {
  "/v1/evaluate": unknown;
  "/v1/verify-permit": unknown;
  "/v1/execution-results": unknown;
  "/v1/approval-requests/{id}": unknown;
}

export interface components {
  schemas: {
    Outcome: "proceed" | "wait" | "stop";
    /** An ID on its own, or an object holding it. */
    NamedThing: string | { id: string };
    EvaluateRequest: {
      /** The action's name, such as refund.issue. */
      action: string;
      /** Who or what will do it, by the name you use. */
      actor: components["schemas"]["NamedThing"];
      /** What it's done to, when that isn't in the payload. */
      target?: components["schemas"]["NamedThing"];
      /** The exact action: the fields it takes. A decision, an approval and a permit are all for exactly this. */
      payload: { [key: string]: unknown };
      /** Why, in your own words, for the person who decides. */
      intent?: string;
      /** The system that will run the action. Only that system's keys can use the permit. */
      audience?: string;
    };
    Reason: {
      /** What decided it. The same for every caller, so act on this. */
      code: string;
      /** Why, in words. */
      detail: string;
    };
    Permit: {
      /** What to send to verify-permit. Keep it secret, and don't log it. */
      token: string;
      /** The permit's ID, which is safe to log. */
      permit_id: string;
      expires_at: string;
    };
    Decision: {
      decision_id: string;
      /** Only proceed lets the action run, once its permit is checked. */
      outcome: components["schemas"]["Outcome"];
      reasons: components["schemas"]["Reason"][];
      deny_codes: string[];
      /** What to do next, or null if there's nothing to do. */
      next_step: string | null;
      fixes: { code: string; field?: string; description: string }[];
      approvers: string[];
      /** For a wait: titles that need more than one different person, and how many. */
      approver_counts?: { [key: string]: number };
      /** For a wait: the approvers approve one after another, in the order listed. */
      in_order?: boolean;
      /** For a wait: the request to follow until a person decides. */
      approval_request_id: string | null;
      /** A digest of the exact action. Any change to it gives another. */
      fingerprint: string | null;
      environment_id?: string;
      permit: components["schemas"]["Permit"] | null;
    } & ({ outcome: "wait"; wait_route: "approval" | "escalation" } | { outcome: "proceed" | "stop"; wait_route: null });
    ApprovalRequest: {
      request_id: string;
      decision_id: string;
      action: string;
      fingerprint: string;
      /** One of open, partially_approved, approved, rejected, expired, withdrawn or no_approver. */
      state: string;
      next_step?: string;
      detail?: string;
      reject_reason: string | null;
      /** Only for the credential that asked, once the request is approved. Otherwise null. */
      permit: components["schemas"]["Permit"] | null;
      /** Why it's approved with no permit. Trying again won't help. */
      permit_refused?: string;
      /** A permit couldn't be issued just now. Try again. */
      permit_unavailable?: boolean;
    };
    VerifyPermitRequest: { permit: string; action: string; payload: { [key: string]: unknown }; audience?: string };
    VerifyPermitResponse: { verified: true; permit_id: string; decision_id: string; action: string; fingerprint: string };
    ExecutionResultRequest: {
      permit_id: string;
      status: "succeeded" | "failed";
      /** Your own reference for the run. Never a card number. */
      external_ref?: string;
    };
    ExecutionResultResponse: { recorded: true; permit_id: string };
  };
}
