import { afterEach, describe, expect, it, vi } from "vitest";
import { AtlaSent, AtlaSentError, ExecutionUnconfirmedError, NotAuthorisedError, resolveBaseUrl, retryWaitMs } from "./index";

const input = { action: "refund.issue", actor: "a", payload: { order: "1", amount: 5, currency: "USD" } };
const decision = (outcome: string, permit: object | null = null) => ({ decision_id: "dec_1", outcome, reasons: [{ code: "x", detail: "Because." }], deny_codes: [], next_step: null, fixes: [], approvers: [], approval_request_id: null, fingerprint: "fp_1", permit });
const PERMIT = { token: "t", permit_id: "pmt_1", expires_at: "2030-01-01" };
const EXACT = { verified: true, permit_id: PERMIT.permit_id, decision_id: "dec_1", action: input.action, fingerprint: "fp_1" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const BASE = "https://atlasent.test";

function client(responses: (Response | Error)[]) {
  const calls: { url: string; body: unknown; key: string | null }[] = [];
  const fake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("idempotency-key") });
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  return { sdk: new AtlaSent({ apiKey: "k", baseUrl: BASE, fetch: fake as typeof fetch, retries: 2 }), calls };
}

describe("protect", () => {
  it("runs the action once it's verified, then reports it", async () => {
    const { sdk, calls } = client([json(decision("proceed", PERMIT)), json(EXACT), json({ recorded: true, permit_id: PERMIT.permit_id })]);
    const run = vi.fn(async () => "done");
    await expect(sdk.protect(input, run)).resolves.toBe("done");
    expect(run).toHaveBeenCalledOnce();
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/evaluate", "/v1/verify-permit", "/v1/execution-results"]);
  });

  it.each(["wait", "stop"])("never runs the action on %s", async (outcome) => {
    const { sdk } = client([json(decision(outcome))]);
    const run = vi.fn();
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(NotAuthorisedError);
    expect(run).not.toHaveBeenCalled();
  });

  it("never runs the action on a proceed with no permit", async () => {
    const { sdk } = client([json(decision("proceed", null))]);
    const run = vi.fn();
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(NotAuthorisedError);
    expect(run).not.toHaveBeenCalled();
  });

  it("never runs the action if the permit doesn't verify", async () => {
    const { sdk } = client([json(decision("proceed", PERMIT)), json({ error: { code: "permit_fingerprint_mismatch", message: "No." } }, 422)]);
    const run = vi.fn();
    await expect(sdk.protect(input, run)).rejects.toMatchObject({ code: "permit_fingerprint_mismatch" });
    expect(run).not.toHaveBeenCalled();
  });

  it("never runs the action if AtlaSent can't be reached", async () => {
    const { sdk } = client([new Error("down"), new Error("down"), new Error("down")]);
    const run = vi.fn();
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(AtlaSentError);
    expect(run).not.toHaveBeenCalled();
  });

  it("never runs the action on an unexpected answer", async () => {
    const { sdk } = client([json(decision("allow", PERMIT))]);
    const run = vi.fn();
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(NotAuthorisedError);
    expect(run).not.toHaveBeenCalled();
  });

  it("preserves uncertain external effect and the original callback error without falsely reporting failure", async () => {
    const { sdk, calls } = client([json(decision("proceed", PERMIT)), json(EXACT)]);
    const cause = new Error("provider timeout after dispatch");
    const run = vi.fn(async () => { throw cause; });
    await expect(sdk.protect(input, run)).rejects.toMatchObject({ name: "ExecutionUnconfirmedError", stage: "callback", permitId: PERMIT.permit_id, decisionId: "dec_1", cause });
    expect(run).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(2);
  });

  it.each([json({ error: { code: "bad" } }, 400), json({ recorded: true, permit_id: "other" }), json({ recorded: false, permit_id: PERMIT.permit_id })])("surfaces an unconfirmed execution report without calling the callback again", async response => {
    const { sdk, calls } = client([json(decision("proceed", PERMIT)), json(EXACT), response]);
    const run = vi.fn(async () => 7);
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(ExecutionUnconfirmedError);
    expect(run).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(3);
  });
});

describe("retries", () => {
  it("reuses the idempotency key, so a retry can't make a second decision", async () => {
    const { sdk, calls } = client([json({ error: { code: "service_unavailable" } }, 503), new Error("down"), json(decision("stop"))]);
    await sdk.evaluate(input);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.key)).size).toBe(1);
  });

  it("doesn't retry a refusal", async () => {
    const { sdk, calls } = client([json({ error: { code: "forbidden", message: "No." } }, 403)]);
    await expect(sdk.evaluate(input)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(calls).toHaveLength(1);
  });

  it("gives up with an error after its retries", async () => {
    const { sdk, calls } = client([new Error("a"), new Error("b"), new Error("c")]);
    await expect(sdk.evaluate(input)).rejects.toMatchObject({ code: "network_error" });
    expect(calls).toHaveLength(3);
  });

  it("treats a success with no readable body as a failure", async () => {
    const { sdk } = client([new Response("not json", { status: 200 }), new Response("not json", { status: 200 })]);
    await expect(sdk.evaluate(input)).rejects.toBeInstanceOf(AtlaSentError);
  });

  it("needs a key", () => expect(() => new AtlaSent({ apiKey: "" })).toThrow(/apiKey/));

  for (const [name, answer] of [["says no", { verified: false }], ["is empty", {}], ["names another permit", { verified: true, permit_id: "pmt_other" }]] as const) {
    it(`doesn't run the action when verify ${name}`, async () => {
      const { sdk } = client([json(decision("proceed", PERMIT)), json(answer)]);
      let ran = false;
      await expect(sdk.protect({ action: "a", actor: "b", payload: {} }, async () => { ran = true; })).rejects.toThrow();
      expect(ran).toBe(false);
    });
  }

  it("doesn't retry verify, because the permit may already be used", async () => {
    const { sdk, calls } = client([json(decision("proceed", PERMIT)), json({ error: { code: "service_unavailable" } }, 503), json(EXACT)]);
    let ran = false;
    await expect(sdk.protect({ action: "a", actor: "b", payload: {} }, async () => { ran = true; })).rejects.toThrow();
    expect(ran).toBe(false);
    expect(calls.length).toBe(2);
  });
});

describe("getApprovalRequest", () => {
  const reading = (responses: (Response | Error)[]) => {
    const calls: RequestInit[] = [];
    const fake = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init!);
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    return { sdk: new AtlaSent({ apiKey: "k", baseUrl: BASE, fetch: fake as typeof fetch, retries: 1 }), calls };
  };

  it("keeps the code and next step of a refusal", async () => {
    const { sdk, calls } = reading([json({ error: { code: "not_found", message: "Not found.", next_step: "re_evaluate" } }, 404)]);
    const failure = await sdk.getApprovalRequest("apr_1").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AtlaSentError);
    expect(failure).toMatchObject({ status: 404, code: "not_found", nextStep: "re_evaluate" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.body).toBeUndefined();
  });

  it("gives an AtlaSentError when AtlaSent can't be reached, not a raw network error", async () => {
    const { sdk } = reading([new Error("down"), new Error("down")]);
    await expect(sdk.getApprovalRequest("apr_1")).rejects.toMatchObject({ name: "AtlaSentError", code: "network_error" });
  });
});

describe("Retry-After", () => {
  it("is honoured as seconds or a date, up to a cap", () => {
    expect(retryWaitMs(1, "2")).toBe(2000);
    expect(retryWaitMs(1, "0")).toBe(0);
    expect(retryWaitMs(1, "3600")).toBe(10_000);
    expect(retryWaitMs(1, new Date(5000).toUTCString(), 2000)).toBe(3000);
  });

  it("falls back to the growing wait if it's missing or nonsense", () => {
    for (const value of [null, "soon", "-5"]) {
      const wait = retryWaitMs(1, value);
      expect(wait).toBeGreaterThanOrEqual(200);
      expect(wait).toBeLessThan(300);
    }
  });

  it("is what a retry really waits for", async () => {
    const { sdk, calls } = client([new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": "0" } }), json(decision("stop"))]);
    await sdk.evaluate(input);
    expect(calls).toHaveLength(2);
  });

  it.each([409, 422])("a %i is still never retried", async (status) => {
    const { sdk, calls } = client([json({ error: { code: "permit_revoked", message: "No." } }, status)]);
    await expect(sdk.evaluate(input)).rejects.toMatchObject({ status });
    expect(calls).toHaveLength(1);
  });
});

describe("exact SDK boundary", () => {
  it.each([{ decision_id: "other" }, { action: "data.export.bulk" }, { fingerprint: "other" }, { offline: true }])("does not invoke callback on %j", async (over) => {
    const { sdk } = client([json(decision("proceed", PERMIT)), json({ ...EXACT, ...over })]);
    const run = vi.fn(async () => "unexpected");
    await expect(sdk.protect(input, run)).rejects.toBeInstanceOf(NotAuthorisedError);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the API's address", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("has no default, so a deployment that forgets it fails before anything is sent", () => {
    vi.stubEnv("ATLASENT_URL", "");
    const fake = vi.fn();
    expect(() => new AtlaSent({ apiKey: "k", fetch: fake as typeof fetch })).toThrow("baseUrl is required");
    expect(fake).not.toHaveBeenCalled();
    expect(() => resolveBaseUrl(undefined, {})).toThrow("baseUrl is required");
    expect(() => resolveBaseUrl(undefined, undefined)).toThrow("baseUrl is required");
  });

  it("reads ATLASENT_URL when no baseUrl is given", async () => {
    vi.stubEnv("ATLASENT_URL", "https://from-env.test/");
    const calls: string[] = [];
    const fake = async (url: string | URL | Request) => {
      calls.push(String(url));
      return json(decision("stop"));
    };
    await new AtlaSent({ apiKey: "k", fetch: fake as typeof fetch }).evaluate(input);
    expect(calls).toEqual(["https://from-env.test/v1/evaluate"]);
  });

  it("prefers baseUrl to ATLASENT_URL, and keeps a path prefix", () => {
    expect(resolveBaseUrl("https://given.test/atlasent/", { ATLASENT_URL: "https://from-env.test" })).toBe("https://given.test/atlasent");
  });

  it("doesn't fall back to ATLASENT_URL for an empty baseUrl", () => expect(() => resolveBaseUrl("", { ATLASENT_URL: "https://from-env.test" })).toThrow("baseUrl is required"));

  it.each(["127.0.0.1:8080", "atlasent.test", "ftp://atlasent.test", "https://user:pass@atlasent.test", "https://atlasent.test?x=1", "https://atlasent.test#x", "https://atlasent.test?", "https://atlasent.test/#"])("refuses %s", (value) => {
    expect(() => resolveBaseUrl(value, {})).toThrow(/baseUrl must/);
  });

  it.each(["http://localhost:3000", "http://LOCALHOST", "http://127.0.0.1:8080", "http://127.9.8.7", "http://[::1]:3000", "https://atlasent.test"])("accepts %s, which keeps the key off the network unencrypted", (value) => {
    expect(resolveBaseUrl(value, {})).toBe(value.replace(/\/$/, ""));
  });

  it.each(["http://atlasent.test", "http://10.0.0.5:3000", "http://0.0.0.0", "http://128.0.0.1", "http://[::2]", "http://localhost.atlasent.test", "http://127.0.0.1.atlasent.test"])("refuses plain http to %s, which would send the key unencrypted", (value) => {
    expect(() => resolveBaseUrl(value, {})).toThrow("baseUrl must use https");
    expect(() => resolveBaseUrl(undefined, { ATLASENT_URL: value })).toThrow("baseUrl must use https");
  });
});

describe("one agent integration with correlated receipts", () => {
  it("returns a metadata-only receipt and sends the same correlation reference without another authority API", async () => {
    const {sdk,calls}=client([json(decision("proceed",PERMIT)),json(EXACT),json({recorded:true,permit_id:PERMIT.permit_id})]);
    const run=vi.fn(async (context: {correlationId:string})=>context.correlationId);
    const result=await sdk.protectTracked(input,run);
    expect(result.ok).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(result.receipt).toMatchObject({phase:"executor_report_recorded",decisionId:"dec_1",permitId:"pmt_1",fingerprint:"fp_1",evidenceStatus:"not_observed"});
    expect(calls[0]!.key).toBe(result.receipt.correlationId);
    expect(calls[2]!.body).toMatchObject({external_ref:result.receipt.correlationId,permit_id:PERMIT.permit_id,status:"succeeded"});
    expect(Object.keys(result.receipt).sort()).toEqual(["action","correlationId","decisionId","evidenceStatus","fingerprint","outcome","permitId","phase"].sort());
    expect(JSON.stringify(result.receipt)).not.toContain("USD");
    expect(Object.isFrozen(run.mock.calls[0]![0])).toBe(true);
  });
  it("retains refusal and uncertainty separately and never repeats an invoked callback", async()=>{
    const refused=client([json({...decision("wait"),approval_request_id:"apr_1"})]);
    const run=vi.fn(async()=>7);
    const wait=await refused.sdk.protectTracked(input,run);
    expect(wait).toMatchObject({ok:false,receipt:{phase:"not_authorised",outcome:"wait",approvalRequestId:"apr_1",evidenceStatus:"not_observed"}});
    expect(run).not.toHaveBeenCalled();
    const uncertain=client([json(decision("proceed",PERMIT)),json(EXACT),json({recorded:false,permit_id:PERMIT.permit_id})]);
    const report=await uncertain.sdk.protectTracked(input,run);
    expect(report).toMatchObject({ok:false,receipt:{phase:"execution_unconfirmed",permitId:PERMIT.permit_id,evidenceStatus:"not_observed"},error:{stage:"report"}});
    expect(run).toHaveBeenCalledOnce();
  });
  it("refuses an answer that ties the action to something this version doesn't know, and never calls the function", async () => {
    const before = client([json({ ...decision("proceed", PERMIT), operation: { id: "x" } })]);
    const after = client([json(decision("proceed", PERMIT)), json({ ...EXACT, operation: { id: "x" } })]);
    for (const [{ sdk, calls }, made] of [[before, 1], [after, 2]] as const) {
      const run = vi.fn(async () => 7);
      expect(await sdk.protectTracked(input, run)).toMatchObject({ ok: false, error: { code: "unsupported_action" } });
      expect(run).not.toHaveBeenCalled();
      expect(calls).toHaveLength(made);
    }
  });
  it("does not substitute mutated payload data between evaluation and verification", async()=>{
    const changing={...input,payload:{...input.payload}};
    const calls:unknown[]=[];
    const responses=[json(decision("proceed",PERMIT)),json(EXACT),json({recorded:true,permit_id:PERMIT.permit_id})];
    const sdk=new AtlaSent({apiKey:"k",baseUrl:BASE,retries:0,fetch:(async(_url:unknown,init?:RequestInit)=>{
      calls.push(JSON.parse(String(init?.body)));
      changing.payload.amount=999;
      return responses.shift()!;
    }) as typeof fetch});
    expect((await sdk.protectTracked(changing,async()=>7)).ok).toBe(true);
    expect(calls[0]).toMatchObject({payload:{amount:5}});
    expect(calls[1]).toMatchObject({payload:{amount:5}});
  });
  it("refuses malformed successful HTTP responses without losing the correlation receipt or invoking the callback", async () => {
    const malformed = [
      {},
      { ...decision("stop"), reasons: undefined },
      decision("proceed", { token: PERMIT.token }),
      decision("proceed", { ...PERMIT, permit_id: "" }),
      decision("proceed", { ...PERMIT, permit_id: 123 }),
      decision("proceed", { ...PERMIT, token: "" }),
      { ...decision("proceed", PERMIT), decision_id: 123 },
      { ...decision("proceed", PERMIT), fingerprint: " " },
    ];
    for (const d of malformed) {
      const { sdk, calls } = client([json(d), json({ ...EXACT, permit_id: undefined }), json({ recorded: true })]);
      const run = vi.fn(async () => 7);
      const result = await sdk.protectTracked(input, run);
      expect(result).toMatchObject({ ok: false, receipt: { phase: "not_authorised", evidenceStatus: "not_observed" }, error: { code: "invalid_decision" } });
      expect(run).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
    }
  });

  it("preserves legacy refusal on an incomplete permit binding", async () => {
    const { sdk, calls } = client([json(decision("proceed", { token: PERMIT.token })), json({ ...EXACT, permit_id: undefined }), json({ recorded: true })]);
    const run = vi.fn(async () => 7);
    await expect(sdk.protect(input, run)).rejects.toMatchObject({ code: "invalid_decision" });
    expect(run).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe("credential and exact request snapshots", () => {
  it("uses one credential and unchanged POST body for a retry despite caller mutations", async () => {
    const changing = { ...input, payload: { ...input.payload } };
    const sent: { auth: string | null; body: string; key: string | null }[] = [];
    const options = { apiKey: "original", baseUrl: BASE, retries: 1, fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({ auth: headers.get("authorization"), body: String(init?.body), key: headers.get("idempotency-key") });
      if (sent.length === 1) {
        changing.payload.amount = 999;
        options.apiKey = "replacement";
        return new Response("{}", { status: 503, headers: { "retry-after": "0" } });
      }
      return json(decision("stop"));
    }) as typeof fetch };
    const sdk = new AtlaSent(options);
    await expect(sdk.evaluate(changing)).resolves.toMatchObject({ outcome: "stop" });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.auth).toBe("Bearer original");
    expect(sent[1]).toEqual(sent[0]);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ payload: { amount: 5 } });
  });

  it("keeps the SDK credential stable across evaluate, verify and callback report", async () => {
    const auth: (string | null)[] = [];
    const responses = [json(decision("proceed", PERMIT)), json(EXACT), json({ recorded: true, permit_id: PERMIT.permit_id })];
    const options = { apiKey: "original", baseUrl: BASE, retries: 0, fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      auth.push(new Headers(init?.headers).get("authorization"));
      options.apiKey = "replacement";
      return responses.shift()!;
    }) as typeof fetch };
    const sdk = new AtlaSent(options);
    const run = vi.fn(async () => { options.apiKey = "callback"; return 7; });
    expect(await sdk.protectTracked(input, run)).toMatchObject({ ok: true, value: 7, receipt: { evidenceStatus: "not_observed" } });
    expect(run).toHaveBeenCalledOnce();
    expect(auth).toEqual(["Bearer original", "Bearer original", "Bearer original"]);
  });

  it("refuses an unserializable request without network calls or retries", async () => {
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const { sdk, calls } = client([]);
    await expect(sdk.evaluate({ action: input.action, actor: input.actor, payload })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });
});
