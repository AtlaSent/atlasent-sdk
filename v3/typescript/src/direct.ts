import { Agent, request } from "node:http";

/**
 * fetch, for plain http to this machine only, and never through a proxy: Node's own fetch can be told by the environment
 * to use one (NODE_USE_ENV_PROXY with HTTP_PROXY), which would send the key across a network unencrypted.
 * A redirect is an answer like any other, and never followed. Internal: what the SDK sends, and nothing more.
 */
export const directFetch: typeof fetch = (url, init) =>
  new Promise((resolve, reject) => {
    // An agent of its own. The global one is what the environment can point at a proxy.
    const call = request(String(url), { method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers)), agent: new Agent(), ...(init?.signal ? { signal: init.signal } : {}) }, (answer) => {
      const parts: Buffer[] = [];
      answer.on("data", (part: Buffer) => parts.push(part));
      answer.on("error", reject);
      answer.on("end", () => {
        const body = Buffer.concat(parts);
        const retryAfter = answer.headers["retry-after"];
        try { resolve(new Response(body.length > 0 ? body : null, { status: answer.statusCode ?? 0, headers: retryAfter ? { "retry-after": retryAfter } : {} })); }
        catch (error) { reject(error); }
      });
    });
    call.on("error", reject);
    call.end(init?.body as string | undefined);
  });
