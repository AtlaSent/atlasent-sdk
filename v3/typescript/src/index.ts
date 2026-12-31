import { randomUUID } from "node:crypto";
import type { components, paths } from "./api.js";
import { directFetch } from "./direct.js";
import { canonicalJson, PayloadError } from "./payload.js";

type Schemas = components["schemas"];

export type Outcome = Schemas["Outcome"];

type WithoutEnvironment<T> = T extends unknown ? Omit<T, "environment_id"> : never;
export type Decision = WithoutEnvironment<Schemas["Decision"]>;

type EvaluateSchema = Schemas["EvaluateRequest"];
export interface EvaluateInput extends EvaluateSchema {}

/** A request for approval, as whoever asked sees it. `permit` is there only once it's approved. */
export type Approval = Pick<Schemas["ApprovalRequest"], "request_id" | "decision_id" | "action" | "fingerprint" | "state" | "next_step" | "detail" | "reject_reason" | "permit" | "permit_refused" | "permit_unavailable">;

/**
 * The action wasn't authorized. The protected function did not run.
 * `approval` is there when `protect` waited for approval: how the request stood when the wait ended, without its permit.
 */
export class NotAuthorisedError extends Error {
  override name = "NotAuthorisedError";
  constructor(readonly decision: Decision, readonly approval?: Omit<Approval, "permit">, note?: string) {
    const [why, detail] = approval
      ? [WAIT_ENDED[approval.state] ?? "its approval request ended", approval.reject_reason ?? approval.detail]
      : [decision.outcome, decision.reasons[0]?.detail];
    super([`The action wasn't authorized: ${why}.`, detail, note].filter(Boolean).join(" "));
  }
}

/** How a wait for approval ended without a permit, in words. */
const WAIT_ENDED: Record<string, string> = {
  open: "nobody approved it in time",
  partially_approved: "not everyone approved it in time",
  approved: "it was approved, but its permit can't be collected",
  rejected: "it was rejected",
  expired: "its approval request expired",
  withdrawn: "its approval request was withdrawn",
  no_approver: "nobody can approve it",
};

/**
 * AtlaSent refused or couldn't answer, so nothing is authorized. `status` is undefined if it couldn't be reached.
 * Retries have already happened by the time this is thrown. `nextStep` says what to do, when AtlaSent gave one.
 */
export class AtlaSentError extends Error {
  override name = "AtlaSentError";
  constructor(message: string, readonly status: number | undefined, readonly code: string, readonly nextStep?: string) {
    super(message);
  }
}

/** Said by every refusal of a named run. A restarted job sees only this attempt, never whether an earlier one acted. */
const MAY_HAVE_RUN = "If this idempotency key was used before, an earlier attempt may have run the action. Check the other system before asking with a new key.";
const USED = "That doesn't show whether the action ran. Check the other system before asking again.";

/**
 * The same refusal, saying what it can't rule out. `protect` never ran the function in this attempt, but under a key the
 * caller chose an earlier attempt may have, so "evaluate again" isn't passed on as the next step.
 */
function notProofItDidntRun(error: unknown, named: boolean): unknown {
  if (error instanceof NotAuthorisedError) {
    const note = named ? MAY_HAVE_RUN : error.approval?.permit_refused === "permit_already_used" ? USED : undefined;
    return note ? new NotAuthorisedError(error.decision, error.approval, note) : error;
  }
  // Nothing under this key can have been sent if the request itself can't be.
  if (!(error instanceof AtlaSentError) || (error.status === undefined && error.code === "invalid_request")) return error;
  const note = named ? MAY_HAVE_RUN : error.code === "permit_already_used" ? USED : undefined;
  return note ? new AtlaSentError(`${error.message} ${note}`, error.status, error.code, error.nextStep === "re_evaluate" ? undefined : error.nextStep) : error;
}

const NEEDS_NEWER = "This version of the SDK can't run this action. The function wasn't called.";

/** A generator function gives back its steps without taking any, so its action would be reported as run when it wasn't. */
const isGenerator = (value: unknown) => /^\[object (?:Async)?Generator(?:Function)?\]$/.test(Object.prototype.toString.call(value));
function requireFunction(action: unknown) {
  if (typeof action !== "function") throw new TypeError("The action must be a function. Nothing was asked and nothing ran.");
  if (isGenerator(action)) throw new TypeError("The action must be an ordinary or async function, not a generator, which wouldn't run. Nothing was asked.");
}

/** A callback was invoked. Neither this error nor a lost report authorizes repeating the external action. */
export class ExecutionUnconfirmedError extends Error {
  override name = "ExecutionUnconfirmedError";
  readonly code = "execution_unconfirmed";
  constructor(readonly permitId: string, readonly decisionId: string, readonly stage: "callback" | "report", cause?: unknown) {
    super(stage === "callback" ? "The authorized callback was invoked but its outcome is unknown. Reconcile the target before retrying." : "The callback returned but its execution report is unconfirmed. Reconcile before retrying.", { cause });
  }
}

export interface AtlaSentOptions {
  apiKey: string;
  /** Your AtlaSent API's address, such as https://atlasent.example.com. Without it, ATLASENT_URL is read. There's no default. */
  baseUrl?: string;
  /** How many times to retry after a network failure, or a 429, 502, 503 or 504. Each retry reuses its idempotency key. */
  retries?: number;
  /** How long each call may take. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface ProtectOptions {
  /**
   * How long to wait for people to approve, when the decision is wait. Left out, or 0, a wait throws NotAuthorisedError
   * straight away. Your function never runs on a wait: it runs if the request is approved in this time, and its permit verifies.
   */
  waitForApprovalMs?: number;
  /** Called once if the wait starts, and awaited, so you can say who it's waiting for. If it fails, your function doesn't run. */
  onWaiting?: (decision: Decision) => void | Promise<void>;
  /**
   * Your own name for this one run, such as a job's ID: 1 to 200 letters, digits or plain punctuation. Asking again with
   * the same key and the same request within 24 hours continues it, so a job that restarts keeps its approval request
   * and can't run the action twice. No refusal after a restart shows whether an earlier attempt ran it: check the
   * other system before using a new key. Left out, every call is a new request.
   */
  idempotencyKey?: string;
  /** How often to look while waiting. Five seconds unless you say otherwise. */
  pollEveryMs?: number;
}

/** A request is written just after its decision, so a 404 this soon only means it isn't there yet. */
const APPEARS_WITHIN_MS = 120_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** What a header may hold. A key with a line break in it would otherwise be quoted in the runtime's own error. */
const HEADER_TEXT = /^[\x21-\x7e]+$/;

/** Only answers that may change by themselves. A 4xx refusal such as a 409 or a 422 won't, so it's never retried. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
/** However long a server asks for. A caller is usually holding something open while this waits. */
const MAX_RETRY_AFTER_MS = 10_000;

/** How long to wait before a retry: what Retry-After asks for, up to the cap, or a growing wait with some jitter. */
export function retryWaitMs(attempt: number, retryAfter: string | null | undefined, now = Date.now()): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const asked = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(asked) && asked >= 0) return Math.min(asked, MAX_RETRY_AFTER_MS);
  }
  return 100 * 2 ** attempt + Math.random() * 100;
}

/**
 * The API's address: `baseUrl` if given, or else ATLASENT_URL. There's deliberately no default, because the only one
 * possible is a developer's own machine, and a deployment that forgot to set it would send its key and actions there.
 */
export function resolveBaseUrl(baseUrl: string | undefined, env: Record<string, string | undefined> | undefined = globalThis.process?.env): string {
  const value = (baseUrl ?? env?.ATLASENT_URL)?.trim();
  if (!value) throw new Error("baseUrl is required. Pass your AtlaSent API's address, or set ATLASENT_URL.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("baseUrl must be an http or https address, such as https://atlasent.example.com.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("baseUrl must be an http or https address, such as https://atlasent.example.com.");
  // The key is sent with every request, so plain http is only for this machine, where it never crosses a network.
  if (url.protocol === "http:" && !(url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))) throw new Error("baseUrl must use https, unless it's this machine (localhost, 127.0.0.0/8 or ::1), so the API key is never sent unencrypted.");
  // The key goes in a header, never the address, and a query or fragment would end up in the middle of every path.
  if (url.username || url.password || /[?#]/.test(value)) throw new Error("baseUrl must not hold credentials, a query or a fragment.");
  return value.replace(/\/$/, "");
}

/** Local correlation metadata, not independent evidence or a new authority grant.
 * No bearer token, raw payload, prompt, callback output or exception text is retained here. */
export interface AgentExecutionReceipt {
  readonly correlationId: string;
  readonly action: string;
  readonly phase: "evaluating" | "not_authorised" | "verification_unconfirmed" | "callback_invoked" | "execution_unconfirmed" | "executor_report_recorded";
  readonly decisionId?: string;
  readonly permitId?: string;
  readonly fingerprint?: string;
  readonly approvalRequestId?: string;
  readonly outcome?: Outcome;
  readonly evidenceStatus: "not_observed";
}
export interface AgentExecutionContext {
  readonly correlationId: string;
  readonly decisionId: string;
  readonly permitId: string;
  readonly fingerprint: string;
}
export type TrackedExecution<T> =
  | { ok: true; value: T; receipt: AgentExecutionReceipt }
  | { ok: false; error: unknown; receipt: AgentExecutionReceipt };

function canonical(value: unknown, name: string): string {
  try { return canonicalJson(value, name); }
  catch (error) { throw new AtlaSentError(error instanceof PayloadError ? error.message : "The request can't be read.", undefined, "invalid_request"); }
}

/** Whether Node's own fetch could be sending http through a proxy (NODE_USE_ENV_PROXY or --use-env-proxy). */
function mayUseProxy(env: Record<string, string | undefined> = globalThis.process?.env ?? {}) {
  return ["NODE_USE_ENV_PROXY", "http_proxy", "HTTP_PROXY"].some((name) => env[name]);
}

export class AtlaSent {
  /** Private at run time too, so printing or serialising the client never shows the key. */
  readonly #apiKey: string;
  private readonly baseUrl: string;
  private readonly retries: number;
  private readonly timeoutMs: number;
  private readonly send: typeof fetch;

  constructor(options: AtlaSentOptions) {
    if (!options.apiKey) throw new Error("apiKey is required");
    if (typeof options.apiKey !== "string" || !HEADER_TEXT.test(options.apiKey)) throw new Error("apiKey isn't a valid key: check it for spaces or line breaks.");
    // One SDK instance represents one credential across evaluation, verification,
    // reports and retries, regardless of later caller option-object mutation.
    this.#apiKey = options.apiKey;
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.retries = options.retries ?? 2;
    if (!Number.isSafeInteger(this.retries) || this.retries < 0) throw new Error("retries must be a whole number, 0 or more.");
    this.timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new Error("timeoutMs must be a whole number, 1 or more.");
    // Plain http is only ever this machine, so where Node could be using a proxy, the call goes around it.
    this.send = options.fetch ?? (new URL(this.baseUrl).protocol === "http:" && mayUseProxy() ? directFetch : fetch);
  }

  /** Every call goes through here, so any failure is an AtlaSentError with its code and next step. */
  private async request<T>(path: string, init: { method: "GET" | "POST"; body?: unknown; idempotencyKey?: string }, retries = this.retries): Promise<T> {
    // Serialize the submitted body exactly once. A retry using the same
    // idempotency key must not carry a different body after a caller mutation.
    let body: string | undefined;
    if (init.method === "POST") {
      body = canonical(init.body, "request");
    }
    if (init.idempotencyKey !== undefined && (!HEADER_TEXT.test(init.idempotencyKey) || init.idempotencyKey.length > 200)) throw new AtlaSentError("An idempotency key must be 1 to 200 letters, digits or plain punctuation, with no spaces.", undefined, "invalid_request");
    let last: unknown;
    let retryAfter: string | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await pause(retryWaitMs(attempt, retryAfter));
      retryAfter = null;
      let response: Response;
      let text: string;
      try {
        response = await this.send(`${this.baseUrl}${path}`, {
          method: init.method,
          redirect: "error",
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            ...(init.method === "POST" ? { "content-type": "application/json" } : {}),
            ...(init.idempotencyKey !== undefined ? { "idempotency-key": init.idempotencyKey } : {}),
          },
          ...(init.method === "POST" ? { body } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        // An answer cut off part way is no answer, unlike a whole one that isn't JSON.
        text = await response.text();
      } catch {
        last = new AtlaSentError("AtlaSent couldn't be reached.", undefined, "network_error");
        continue;
      }
      let parsed: { error?: { code?: string; message?: string; next_step?: string } } | null = null;
      try { parsed = JSON.parse(text); } catch { /* Said below: it isn't an answer this can read. */ }
      if (response.ok && parsed) return parsed as T;
      const failure = new AtlaSentError(parsed?.error?.message ?? "AtlaSent returned an error.", response.status, parsed?.error?.code ?? "unknown_error", parsed?.error?.next_step);
      if (!RETRY_STATUSES.has(response.status)) throw failure;
      retryAfter = response.headers.get("retry-after");
      last = failure;
    }
    throw last;
  }

  private post<T>(path: keyof paths, body: unknown, idempotencyKey: string, retries = this.retries): Promise<T> {
    return this.request<T>(path, { method: "POST", body, idempotencyKey }, retries);
  }

  /** Reads a waiting request. Once it's approved, the key that asked gets its permit here. */
  getApprovalRequest(id: string): Promise<Approval> {
    return this.request(`/v1/approval-requests/${encodeURIComponent(id)}`, { method: "GET" });
  }

  /** Asks whether this exact action should run. A wait or a stop is a normal answer, not an error. */
  evaluate(input: EvaluateInput, idempotencyKey: string = randomUUID()): Promise<Decision> {
    return this.post<Decision>("/v1/evaluate", input, idempotencyKey);
  }

  /**
   * Checks a permit against the exact action, and uses it up. Run the action only if this succeeds.
   * It's never retried: a lost response may mean the permit is already used, so a retry would fail.
   * After any error, don't run the action. A `permit_already_used` doesn't show whether the action ran: check the
   * other system before you evaluate again.
   */
  verifyPermit(permit: string, action: string, payload: Record<string, unknown>, audience?: string) {
    return this.post<Schemas["VerifyPermitResponse"]>("/v1/verify-permit", { permit, action, payload, ...(audience ? { audience } : {}) } satisfies Schemas["VerifyPermitRequest"], randomUUID(), 0);
  }

  /** Says how the run went. It's kept as your report, never as something AtlaSent saw. */
  reportExecution(permitId: string, status: "succeeded" | "failed", externalRef?: string) {
    return this.post<Schemas["ExecutionResultResponse"]>("/v1/execution-results", { permit_id: permitId, status, ...(externalRef ? { external_ref: externalRef } : {}) } satisfies Schemas["ExecutionResultRequest"], randomUUID());
  }

  /**
   * Runs `action` only if AtlaSent says proceed and the permit verifies. Any other result,
   * before verification, including AtlaSent being unreachable, throws and the function never runs.
   * Once invoked, a thrown callback or unconfirmed report requires reconciliation, not a new execution.
   *
   * `action` is given the payload that was authorized. Act on that, not on your own variables, and what runs is
   * exactly what was approved. With `waitForApprovalMs`, a wait is followed until it's approved or the time is up.
   */
  async protect<T, P extends Record<string, unknown> = Record<string, unknown>>(input: EvaluateInput & { payload: P }, action: (payload: P) => T | Promise<T>, options: ProtectOptions = {}): Promise<T> {
    requireFunction(action);
    const tracked = await this.runProtected(input, (_context, payload) => action(payload as P), false, options);
    if (!tracked.ok) throw tracked.error;
    return tracked.value;
  }

  /**
   * Agent-oriented entry point to the same evaluate/verify/report path.
   * The receipt is local correlation metadata, never independent evidence.
   * The callback may be invoked at most once; ok:false is not permission to retry.
   * It's given the context, then the payload that was authorized.
   */
  async protectTracked<T, P extends Record<string, unknown> = Record<string, unknown>>(input: EvaluateInput & { payload: P }, action: (context: AgentExecutionContext, payload: P) => T | Promise<T>, options: ProtectOptions = {}): Promise<TrackedExecution<T>> {
    requireFunction(action);
    return this.runProtected(input, (context, payload) => action(context, payload as P), true, options);
  }

  /**
   * Follows a waiting decision to its permit. A moment's trouble reaching AtlaSent doesn't end the wait, but a refusal,
   * a request that ended, or the time running out does, and always by throwing.
   */
  private async approvedPermit(decision: Decision, options: ProtectOptions): Promise<Schemas["Permit"]> {
    const id = decision.approval_request_id!;
    const started = Date.now();
    const until = started + options.waitForApprovalMs!;
    const every = options.pollEveryMs ?? 5000;
    let last: Approval | undefined;
    const ended = (approval: Approval) => {
      // Only these. The answer also holds the payload and people's names, and an error is what gets logged.
      const { request_id, decision_id, action, fingerprint, state, next_step, detail, reject_reason, permit_refused, permit_unavailable } = approval;
      return new NotAuthorisedError(decision, { request_id, decision_id, action, fingerprint, state, next_step, detail, reject_reason, permit_refused, permit_unavailable });
    };
    await options.onWaiting?.(decision);
    for (;;) {
      const left = until - Date.now();
      if (left <= 0) throw last ? ended(last) : new NotAuthorisedError(decision);
      await pause(Math.min(every, left));
      let approval: Approval;
      try {
        approval = await this.request<Approval>(`/v1/approval-requests/${encodeURIComponent(id)}`, { method: "GET" }, 0);
      } catch (error) {
        const status = error instanceof AtlaSentError ? error.status : undefined;
        if (status === undefined || status === 200 || RETRY_STATUSES.has(status) || (status === 404 && !last && Date.now() - started < APPEARS_WITHIN_MS)) continue;
        throw error;
      }
      if (approval.request_id !== id || approval.decision_id !== decision.decision_id || approval.fingerprint !== decision.fingerprint) throw new AtlaSentError("AtlaSent returned a different approval request.", undefined, "invalid_decision");
      last = approval;
      if (approval.state === "open" || approval.state === "partially_approved") continue;
      if (approval.state !== "approved") throw ended(approval);
      if (approval.permit) return approval.permit;
      // Signing can be unavailable for a moment. Anything else means the permit will never come.
      if (approval.permit_unavailable !== true) throw ended(approval);
    }
  }

  private async runProtected<T>(input: EvaluateInput, action: (context: AgentExecutionContext, payload: Record<string, unknown>) => T | Promise<T>, tracked: boolean, options: ProtectOptions): Promise<TrackedExecution<T>> {
    const result = await this.attempt(input, action, tracked, options);
    return result.ok ? result : { ...result, error: notProofItDidntRun(result.error, options.idempotencyKey !== undefined) };
  }

  private async attempt<T>(input: EvaluateInput, action: (context: AgentExecutionContext, payload: Record<string, unknown>) => T | Promise<T>, tracked: boolean, options: ProtectOptions): Promise<TrackedExecution<T>> {
    const correlationId = randomUUID();
    let receipt: AgentExecutionReceipt = { correlationId, action: input.action, phase: "evaluating", evidenceStatus: "not_observed" };
    const update = (patch: Partial<AgentExecutionReceipt>) => { receipt = { ...receipt, ...patch }; };
    const failure = (error: unknown): TrackedExecution<T> => ({ ok: false, error, receipt });
    let decision: Decision;
    try {
      // Capture the exact submitted JSON once so a caller changing the original
      // payload during an await cannot substitute the verification request.
      input = JSON.parse(canonical(input, "request")) as EvaluateInput;
      decision = await this.evaluate(input, options.idempotencyKey ?? correlationId);
    } catch (error) { return failure(error); }
    // A successful HTTP status only says JSON arrived, not that it satisfies the
    // decision contract. Refuse malformed answers before accessing reasons or
    // comparing absent identifiers; undefined === undefined is not a binding.
    if (!decision || typeof decision !== "object" || !Array.isArray(decision.reasons)) {
      update({ phase: "not_authorised" });
      return failure(new AtlaSentError("AtlaSent returned an invalid decision.", undefined, "invalid_decision"));
    }
    const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
    update({
      ...(typeof decision.decision_id === "string" ? { decisionId: decision.decision_id } : {}),
      ...(typeof decision.fingerprint === "string" ? { fingerprint: decision.fingerprint } : {}),
      ...(typeof decision.approval_request_id === "string" ? { approvalRequestId: decision.approval_request_id } : {}),
      ...(["proceed", "wait", "stop"].includes(decision.outcome) ? { outcome: decision.outcome } : {}),
    });
    let permit: Schemas["Permit"];
    if (decision.outcome === "wait" && !decision.permit && options.waitForApprovalMs !== undefined && options.waitForApprovalMs > 0 &&
        nonempty(decision.approval_request_id) && nonempty(decision.decision_id) && nonempty(decision.fingerprint)) {
      try { permit = await this.approvedPermit(decision, options); }
      catch (error) { update({ phase: "not_authorised" }); return failure(error); }
    } else if (decision.outcome === "proceed" && decision.permit) {
      permit = decision.permit;
    } else {
      update({ phase: "not_authorised" });
      return failure(new NotAuthorisedError(decision));
    }
    if (!nonempty(decision.decision_id) || !nonempty(decision.fingerprint) ||
        !nonempty(permit.permit_id) || !nonempty(permit.token)) {
      update({ phase: "not_authorised" });
      return failure(new AtlaSentError("AtlaSent returned an incomplete permit binding.", undefined, "invalid_decision"));
    }
    update({ phase: "verification_unconfirmed", permitId: permit.permit_id });
    let verified: Schemas["VerifyPermitResponse"];
    try {
      // An answer that ties the action to something this version doesn't know is refused, never ignored.
      if ("operation" in decision) throw new AtlaSentError(NEEDS_NEWER, undefined, "unsupported_action");
      verified = await this.verifyPermit(permit.token, input.action, input.payload, input.audience);
      if (verified?.verified !== true || !decision.decision_id || !decision.fingerprint || verified.permit_id !== permit.permit_id || verified.decision_id !== decision.decision_id || verified.action !== input.action || verified.fingerprint !== decision.fingerprint || (verified as { offline?: unknown }).offline === true) throw new NotAuthorisedError(decision);
      if ("operation" in verified) throw new AtlaSentError(NEEDS_NEWER, undefined, "unsupported_action");
    } catch (error) { return failure(error); }
    const context: AgentExecutionContext = Object.freeze({
      correlationId, decisionId: decision.decision_id, permitId: permit.permit_id,
      fingerprint: decision.fingerprint!,
    });
    update({ phase: "callback_invoked" });
    let value: T;
    try {
      value = await action(context, JSON.parse(canonical(input.payload, "payload")) as Record<string, unknown>);
      if (isGenerator(value)) throw new TypeError("The action gave back a generator, whose steps nothing takes.");
    } catch (error) {
      update({ phase: "execution_unconfirmed" });
      return failure(new ExecutionUnconfirmedError(permit.permit_id, decision.decision_id, "callback", error));
    }
    try {
      const report = await this.reportExecution(permit.permit_id, "succeeded", tracked ? correlationId : undefined);
      if (report?.recorded !== true || report.permit_id !== permit.permit_id) throw new Error("The execution report did not match the permit.");
    } catch (error) {
      update({ phase: "execution_unconfirmed" });
      return failure(new ExecutionUnconfirmedError(permit.permit_id, decision.decision_id, "report", error));
    }
    update({ phase: "executor_report_recorded" });
    return { ok: true, value, receipt };
  }
}
