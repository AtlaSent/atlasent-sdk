import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AtlaSent } from "./index";
import { canonicalJson, PayloadError } from "./payload";

interface Vectors { payloads: { name: string; json: string; canonical: string; sha256: string }[]; refused: { name: string; json: string }[]; requests: { name: string; route: string; body: string }[] }
const vectors = JSON.parse(readFileSync(new URL("../../vectors.json", import.meta.url), "utf8")) as Vectors;

describe("the shared vectors, which the Python SDK is tested against too", () => {
  it.each(vectors.payloads)("$name", ({ json, canonical, sha256 }) => {
    const value: unknown = JSON.parse(json);
    expect(canonicalJson(value)).toBe(canonical);
    expect(createHash("sha256").update(canonicalJson(value)).digest("hex")).toBe(sha256);
  });

  it.each(vectors.refused)("refuses $name", ({ json }) => {
    expect(() => canonicalJson(JSON.parse(json))).toThrow(PayloadError);
  });

  it("sends each request exactly as Python does", async () => {
    const sent: { route: string; body: string }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ route: `${init!.method} ${new URL(String(url)).pathname}`, body: String(init!.body) });
      return new Response("{}");
    }) as typeof fetch;
    const sdk = new AtlaSent({ apiKey: "k", baseUrl: "https://atlasent.test", fetch: fake });
    const payload = { order: "7781", amount: 40, currency: "USD" };
    await sdk.evaluate({ payload, actor: "billing-worker", action: "refund.issue" });
    await sdk.verifyPermit("permit-token", "refund.issue", payload);
    await sdk.reportExecution("pmt_1", "succeeded");
    expect(sent).toEqual(vectors.requests.map(({ route, body }) => ({ route, body })));
  });
});

describe("a payload JSON can't carry", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  it.each<[string, unknown]>([
    ["NaN", { amount: Number.NaN }], ["infinity", { amount: Infinity }], ["a date", { at: new Date(0) }], ["a map", { m: new Map() }],
    ["a class", { c: new (class Refund { amount = 1; })() }], ["a function", { f: () => 1 }], ["a bigint", { n: 1n }], ["undefined in a list", { l: [undefined] }], ["a hole in a list", { l: new Array(1) }], ["itself", loop],
  ])("is refused before anything is sent: %s", async (_name, payload) => {
    let calls = 0;
    const sdk = new AtlaSent({ apiKey: "k", baseUrl: "https://atlasent.test", fetch: (async () => { calls++; return new Response("{}"); }) as unknown as typeof fetch });
    let ran = false;
    await expect(sdk.protect({ action: "a", actor: "b", payload: payload as Record<string, unknown> }, async () => { ran = true; })).rejects.toMatchObject({ name: "AtlaSentError", code: "invalid_request" });
    expect([calls, ran]).toEqual([0, false]);
  });

  it("names the field, never its value", () => {
    expect(() => canonicalJson({ refund: [{ card: "4111\ud800" }] })).toThrow(/^payload\.refund\[0\]\.card holds text that isn't valid Unicode\.$/);
  });

  it("leaves out an optional field that's undefined, as JSON does", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});
