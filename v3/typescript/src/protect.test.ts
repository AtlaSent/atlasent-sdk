import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { AtlaSent, AtlaSentError, NotAuthorisedError, type ProtectOptions } from "./index";

// Waiting for approval, the payload the function is given, and what never leaks. The rest of protect is in index.test.ts.
const input = { action: "refund.issue", actor: "a", payload: { order: "1", amount: 640, currency: "USD" } };
const PERMIT = { token: "tok_secret", permit_id: "pmt_1", expires_at: "2030-01-01" };
const WAIT = { decision_id: "dec_1", outcome: "wait", wait_route: "approval", reasons: [{ code: "x", detail: "Over $500." }], deny_codes: [], next_step: "obtain_approval", fixes: [], approvers: ["Support lead"], approval_request_id: "apr_1", fingerprint: "fp_1", permit: null };
const EXACT = { verified: true, permit_id: "pmt_1", decision_id: "dec_1", action: input.action, fingerprint: "fp_1" };
const approval = (state: string, extra: object = {}) => ({ request_id: "apr_1", decision_id: "dec_1", action: input.action, fingerprint: "fp_1", state, reject_reason: null, permit: null, payload: input.payload, ...extra });
const RECORDED = { recorded: true, permit_id: "pmt_1" };
const FAST: ProtectOptions = { waitForApprovalMs: 5000, pollEveryMs: 1 };

type Answer = object | number | Error;
function client(answers: Answer[]) {
  const calls: { path: string; key: string | null; body: string | null }[] = [];
  const fake = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ path: new URL(String(url)).pathname, key: new Headers(init?.headers).get("idempotency-key"), body: init?.body as string ?? null });
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next instanceof Error) throw next;
    return typeof next === "number" ? new Response(JSON.stringify({ error: { code: `c${next}`, message: "No." } }), { status: next }) : new Response(JSON.stringify(next));
  };
  return { sdk: new AtlaSent({ apiKey: "atl_key_secret", baseUrl: "https://atlasent.test", fetch: fake as typeof fetch }), calls };
}

describe("waiting for approval", () => {
  it("asks, waits, uses the permit once, runs the function and reports", async () => {
    const { sdk, calls } = client([WAIT, 404, approval("open"), 503, new Error("down"), approval("partially_approved"), approval("approved", { permit_unavailable: true }), approval("approved", { permit: PERMIT }), EXACT, RECORDED]);
    const onWaiting = vi.fn();
    const run = vi.fn(async (refund: typeof input.payload) => refund.amount);
    await expect(sdk.protect(input, run, { ...FAST, onWaiting })).resolves.toBe(640);
    expect(run).toHaveBeenCalledOnce();
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(onWaiting.mock.calls[0]![0]).toMatchObject({ approvers: ["Support lead"] });
    expect(calls.map((c) => c.path)).toEqual(["/v1/evaluate", ...Array(7).fill("/v1/approval-requests/apr_1"), "/v1/verify-permit", "/v1/execution-results"]);
  });

  it("without a time to wait, throws straight away", async () => {
    for (const options of [undefined, {}, { waitForApprovalMs: 0 }, { waitForApprovalMs: -1 }, { waitForApprovalMs: Number.NaN }]) {
      const { sdk, calls } = client([WAIT]);
      const run = vi.fn();
      await expect(sdk.protect(input, run, options)).rejects.toMatchObject({ name: "NotAuthorisedError", decision: { outcome: "wait" }, approval: undefined });
      expect(run).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
    }
  });

  const other = { ...PERMIT, permit_id: "pmt_2" };
  it.each<[string, Answer[], object]>([
    ["is rejected", [WAIT, approval("rejected", { reject_reason: "Duplicate." })], { name: "NotAuthorisedError", message: "The action wasn't authorized: it was rejected. Duplicate.", approval: { state: "rejected" } }],
    ["expires", [WAIT, approval("expired")], { name: "NotAuthorisedError" }],
    ["is withdrawn", [WAIT, approval("withdrawn")], { name: "NotAuthorisedError" }],
    ["has no approver", [WAIT, approval("no_approver")], { name: "NotAuthorisedError" }],
    ["is in a state this doesn't know", [WAIT, approval("granted", { permit: PERMIT })], { name: "NotAuthorisedError" }],
    ["is open but shows a permit", [WAIT, approval("open", { permit: PERMIT })], { name: "NotAuthorisedError" }],
    ["is approved but its permit is refused", [WAIT, approval("approved", { permit_refused: "separation_of_duties", detail: "Ask again." })], { name: "NotAuthorisedError", approval: { permit_refused: "separation_of_duties" } }],
    ["is approved with no permit", [WAIT, approval("approved")], { name: "NotAuthorisedError" }],
    ["is another request", [WAIT, approval("approved", { request_id: "apr_2", permit: PERMIT })], { code: "invalid_decision" }],
    ["is for another action", [WAIT, approval("approved", { fingerprint: "fp_2", permit: PERMIT })], { code: "invalid_decision" }],
    ["can't be read with this key", [WAIT, 403], { name: "AtlaSentError", status: 403 }],
    ["has gone", [WAIT, approval("open"), 404], { name: "AtlaSentError", status: 404 }],
    ["gets a permit that doesn't verify", [WAIT, approval("approved", { permit: PERMIT }), 422], { name: "AtlaSentError", status: 422 }],
    ["gets a permit other than the one verified", [WAIT, approval("approved", { permit: other }), EXACT], { name: "NotAuthorisedError" }],
    ["gets an empty permit", [WAIT, approval("approved", { permit: {} })], { code: "invalid_decision" }],
    ["never has an approver, because it isn't a request", [{ ...WAIT, approval_request_id: null }], { name: "NotAuthorisedError" }],
  ])("never runs the function when the request %s", async (_name, answers, error) => {
    const { sdk } = client(answers);
    const run = vi.fn();
    await expect(sdk.protect(input, run, { waitForApprovalMs: 60, pollEveryMs: 1 })).rejects.toMatchObject(error);
    expect(run).not.toHaveBeenCalled();
  });

  it("never runs the function when nobody approves in time, or when onWaiting throws", async () => {
    const run = vi.fn();
    await expect(client([WAIT, approval("open")]).sdk.protect(input, run, { waitForApprovalMs: 20, pollEveryMs: 1 })).rejects.toMatchObject({ approval: { state: "open" }, message: "The action wasn't authorized: nobody approved it in time." });
    await expect(client([WAIT, new Error("down")]).sdk.protect(input, run, { waitForApprovalMs: 20, pollEveryMs: 1 })).rejects.toMatchObject({ name: "NotAuthorisedError" });
    await expect(client([WAIT]).sdk.protect(input, run, { ...FAST, onWaiting: () => { throw new Error("stop here"); } })).rejects.toThrow("stop here");
    expect(run).not.toHaveBeenCalled();
  });

  it("waits in protectTracked too, and says so in the receipt", async () => {
    const { sdk } = client([WAIT, approval("approved", { permit: PERMIT }), EXACT, RECORDED]);
    expect(await sdk.protectTracked(input, (_context, refund) => refund.order, FAST)).toMatchObject({ ok: true, value: "1", receipt: { outcome: "wait", approvalRequestId: "apr_1", permitId: "pmt_1", phase: "executor_report_recorded" } });
  });
});

describe("one run, one name", () => {
  it("sends the caller's idempotency key", async () => {
    const { sdk, calls } = client([WAIT]);
    await expect(sdk.protect(input, () => 1, { idempotencyKey: "refund-7781" })).rejects.toThrow();
    expect(calls[0]!.key).toBe("refund-7781");
  });

  it.each(["", "two words", "line\nbreak", "x".repeat(201)])("refuses a key a header can't hold: %j", async (idempotencyKey) => {
    const { sdk, calls } = client([WAIT]);
    await expect(sdk.protect(input, () => 1, { idempotencyKey })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });
});

describe("the payload", () => {
  it("that runs is the one that was authorized, whatever the caller changes meanwhile", async () => {
    const PROCEED = { ...WAIT, outcome: "proceed", wait_route: null, permit: PERMIT };
    const { sdk, calls } = client([PROCEED, EXACT, RECORDED]);
    const mine = { ...input.payload };
    const running = sdk.protect({ ...input, payload: mine }, (refund) => refund);
    mine.amount = 1_000_000;
    await expect(running).resolves.toEqual(input.payload);
    const bodies = calls.slice(0, 2).map((c) => JSON.stringify((JSON.parse(c.body!) as { payload: unknown }).payload));
    expect(bodies).toEqual(Array(2).fill('{"amount":640,"currency":"USD","order":"1"}'));
  });
});

describe("what's never shown", () => {
  it("the key, in the client or in a refusal to use it", () => {
    const { sdk } = client([WAIT]);
    expect(inspect(sdk, { depth: 9, showHidden: true }) + JSON.stringify(sdk)).not.toContain("atl_key_secret");
    expect(() => new AtlaSent({ apiKey: "atl_key_secret\n", baseUrl: "https://atlasent.test" })).toThrow(/^(?!.*atl_key_secret).*isn't a valid key/);
  });

  it("the payload or the permit, in the error a failed wait throws, or anything on the console", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const { sdk } = client([WAIT, approval("approved", { permit: PERMIT }), 422]);
    const refused = await sdk.protect(input, () => 1, FAST).catch((e: unknown) => e);
    const rejected = await client([WAIT, approval("rejected")]).sdk.protect(input, () => 1, FAST).catch((e: unknown) => e);
    for (const error of [refused, rejected]) expect(inspect(error, { depth: 9 })).not.toMatch(/tok_secret|atl_key_secret|640/);
    for (const log of logs) { expect(log).not.toHaveBeenCalled(); log.mockRestore(); }
  });
});

const PROCEED = { ...WAIT, outcome: "proceed", wait_route: null, approval_request_id: null, permit: PERMIT };
const refusal = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: "No.", next_step: code === "permit_already_used" ? "read_back" : "re_evaluate" } }), { status });
const raw = (...answers: (() => Response)[]) => {
  let calls = 0;
  const fake = async () => answers[Math.min(calls++, answers.length - 1)]!();
  return { sdk: new AtlaSent({ apiKey: "k", baseUrl: "https://atlasent.test", fetch: fake as typeof fetch }), calls: () => calls };
};
const ok = (body: object) => () => new Response(JSON.stringify(body));

describe("a refusal never says an earlier attempt didn't run", () => {
  const named = { idempotencyKey: "refund-7781" };
  it.each(["permit_already_used", "permit_expired", "permit_revoked"])("when a restarted run gets %s", async (code) => {
    const { sdk } = raw(ok(PROCEED), () => refusal(422, code));
    const error = await sdk.protect(input, () => 1, named).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AtlaSentError);
    expect(error).toMatchObject({ code, status: 422, nextStep: code === "permit_already_used" ? "read_back" : undefined, message: expect.stringContaining("an earlier attempt may have run the action. Check the other system before asking with a new key.") });
  });

  it("when a restarted run's approval has no permit left, or AtlaSent can't be reached", async () => {
    const lapsed = await client([WAIT, approval("approved")]).sdk.protect(input, () => 1, { ...FAST, ...named }).catch((e: unknown) => e);
    expect(lapsed).toBeInstanceOf(NotAuthorisedError);
    const down = await client([new Error("down")]).sdk.protect(input, () => 1, named).catch((e: unknown) => e);
    const tracked = await client([{ ...PROCEED, outcome: "stop", permit: null }]).sdk.protectTracked(input, () => 1, named);
    for (const error of [lapsed, down, !tracked.ok && tracked.error]) expect(String(error)).toContain("an earlier attempt may have run the action");
  });

  it("and says a used permit isn't proof either way, even without a name", async () => {
    const used = await raw(ok(PROCEED), () => refusal(409, "permit_already_used")).sdk.protect(input, () => 1).catch((e: unknown) => e);
    const collected = await client([WAIT, approval("approved", { permit_refused: "permit_already_used" })]).sdk.protect(input, () => 1, FAST).catch((e: unknown) => e);
    for (const error of [used, collected]) expect(String(error)).toContain("doesn't show whether the action ran");
    expect(used).toMatchObject({ nextStep: "read_back" });
  });

  it("but leaves every other refusal of a new run as it was", async () => {
    await expect(raw(ok(PROCEED), () => refusal(422, "permit_expired")).sdk.protect(input, () => 1)).rejects.toMatchObject({ message: "No.", nextStep: "re_evaluate" });
  });
});

describe("a function that wouldn't run", () => {
  const wrong: [string, unknown][] = [["nothing", undefined], ["a promise already started", Promise.resolve(1)], ["a generator", function* () { yield 1; }], ["an async generator", async function* () { yield 1; }]];
  it.each(wrong)("is refused before anything is asked: %s", async (_name, action) => {
    const { sdk, calls } = client([PROCEED, EXACT, RECORDED]);
    await expect(sdk.protect(input, action as () => unknown)).rejects.toThrow(TypeError);
    await expect(sdk.protectTracked(input, action as () => unknown)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("isn't reported as run when it only gives back a generator", async () => {
    const { sdk, calls } = client([PROCEED, EXACT, RECORDED]);
    await expect(sdk.protect(input, () => (function* () { yield 1; })())).rejects.toMatchObject({ name: "ExecutionUnconfirmedError", stage: "callback" });
    expect(calls.map((c) => c.path)).toEqual(["/v1/evaluate", "/v1/verify-permit"]);
  });
});

it("awaits onWaiting, and doesn't run the function if it fails", async () => {
  const seen: string[] = [];
  const told = client([WAIT, approval("approved", { permit: PERMIT }), EXACT, RECORDED]);
  await told.sdk.protect(input, () => seen.push("ran"), { ...FAST, onWaiting: async () => { await new Promise((r) => setTimeout(r, 10)); seen.push("told", String(told.calls.length)); } });
  expect(seen).toEqual(["told", "1", "ran"]);
  const { sdk, calls } = client([WAIT, approval("approved", { permit: PERMIT }), EXACT, RECORDED]);
  await expect(sdk.protect(input, () => seen.push("ran"), { ...FAST, onWaiting: async () => { throw new Error("chat is down"); } })).rejects.toThrow("chat is down");
  expect(calls).toHaveLength(1);
});

describe("an answer cut off part way", () => {
  const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"outcome":')); c.error(new Error("reset")); } }));
  it("is asked for again, like no answer", async () => {
    const { sdk, calls } = raw(cut, ok(PROCEED));
    await expect(sdk.evaluate(input)).resolves.toMatchObject({ outcome: "proceed" });
    expect(calls()).toBe(2);
    await expect(raw(cut).sdk.evaluate(input)).rejects.toMatchObject({ code: "network_error", status: undefined });
  });
  it("is never asked for again when it's a permit's check, and a whole answer that isn't JSON isn't either", async () => {
    const { sdk, calls } = raw(cut, ok(EXACT));
    await expect(sdk.verifyPermit("t", "a", {})).rejects.toMatchObject({ code: "network_error" });
    expect(calls()).toBe(1);
    const html = raw(() => new Response("<html>"));
    await expect(html.sdk.evaluate(input)).rejects.toMatchObject({ code: "unknown_error", status: 200 });
    expect(html.calls()).toBe(1);
  });
});

it("refuses numbers of retries and times that can't be meant", () => {
  const make = (options: object) => () => new AtlaSent({ apiKey: "k", baseUrl: "https://atlasent.test", ...options });
  for (const retries of [-1, 1.5, Number.NaN, Infinity, "2"]) expect(make({ retries })).toThrow("retries must be");
  for (const timeoutMs of [0, -1, Number.NaN, Infinity]) expect(make({ timeoutMs })).toThrow("timeoutMs must be");
  expect(make({ retries: 0, timeoutMs: 1 })).not.toThrow();
});

describe("plain http to this machine", () => {
  const listen = async (server: Server) => { await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); return `127.0.0.1:${(server.address() as AddressInfo).port}`; };
  // In a process of its own, because Node reads these settings as it starts.
  it("never goes through a proxy, however Node is told to use one", async () => {
    const atProxy: string[] = [], atApi: (string | undefined)[] = [];
    const proxy = createServer((request, response) => { atProxy.push(String(request.headers.authorization)); response.end("{}"); });
    proxy.on("connect", (request, socket) => { atProxy.push(String(request.url)); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
    const api = createServer((request, response) => { atApi.push(request.headers.authorization); request.resume(); response.end(JSON.stringify({ outcome: "stop" })); });
    const [proxyAt, apiAt] = [await listen(proxy), await listen(api)];
    const run = (code: string) => new Promise<string>((done) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { PATH: process.env.PATH, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://${proxyAt}`, http_proxy: `http://${proxyAt}` } });
      let out = "";
      child.stdout.on("data", (d) => { out += d; }); child.stderr.resume();
      child.on("close", () => done(out));
    });
    try {
      // What the SDK must not do, so this test can't pass because the setting stopped working.
      await run(`await fetch("http://${apiAt}/", { headers: { authorization: "Bearer plain" }, signal: AbortSignal.timeout(3000) }).catch(() => {});`);
      expect(atProxy).not.toHaveLength(0);
      const before = atProxy.length;
      atApi.length = 0;
      for (const scheme of ["http", "HTTP"]) {
        const out = await run(`import { directFetch } from ${JSON.stringify(new URL("./direct.ts", import.meta.url).href)};
          const r = await directFetch("${scheme}://${apiAt}/", { method: "POST", body: "{}", headers: { authorization: "Bearer k" }, signal: AbortSignal.timeout(3000) }); console.log(await r.text());`);
        expect(out.trim()).toBe('{"outcome":"stop"}');
      }
      expect(atProxy).toHaveLength(before);
      expect(atApi).toEqual(["Bearer k", "Bearer k"]);
    } finally { proxy.close(); api.close(); }
  });

  it("goes that way only when a proxy is set, and gives the same answers", async () => {
    let status = 200;
    const api = createServer((request, response) => { request.resume(); if (status === 0) { response.writeHead(200, { "content-length": "99" }); response.write("{"); response.destroy(); } else { response.writeHead(status, { location: "/elsewhere" }); response.end(JSON.stringify({ outcome: "stop" })); } });
    const baseUrl = `http://${await listen(api)}`;
    const global = vi.spyOn(globalThis, "fetch");
    try {
      vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:1");
      const sdk = new AtlaSent({ apiKey: "k", baseUrl, retries: 0 });
      await expect(sdk.evaluate(input)).resolves.toMatchObject({ outcome: "stop" });
      status = 307;
      await expect(sdk.evaluate(input)).rejects.toMatchObject({ status: 307 });
      status = 0;
      await expect(sdk.evaluate(input)).rejects.toMatchObject({ code: "network_error" });
      expect(global).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
      for (const name of ["HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"]) vi.stubEnv(name, "");
      status = 200;
      await new AtlaSent({ apiKey: "k", baseUrl }).evaluate(input);
      expect(global).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); global.mockRestore(); api.close(); }
  });
});
