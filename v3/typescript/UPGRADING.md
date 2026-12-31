# Upgrading from version 2 to version 3

Version 3 is for AtlaSent's new platform. It's a new, much smaller SDK, not a drop-in replacement: it can't call the earlier platform, and version 2 can't call the new one.

**Version 3 isn't published yet.** This guide is a draft. **Stay on version 2 until your organization has moved.** Nothing in version 2 changes or stops working because version 3 exists.

## If you aren't moving yet

Check your version range. `^2.22.0` stays on version 2. A range with no upper limit, such as `>=2.0`, or `npm install @atlasent/sdk` with no version, takes version 3 once it's published, and your imports then fail. Pin it:

```sh
npm install @atlasent/sdk@2
```

## What changes

| Version 2 | Version 3 |
|---|---|
| `ATLASENT_API_KEY` is read for you | Pass `apiKey` yourself, from wherever you keep it |
| `ATLASENT_BASE_URL`, or AtlaSent's own address by default | `ATLASENT_URL` or `baseUrl`. There's no default |
| `new AtlaSentClient()`, `configure()`, and functions such as `protect()` on the module | `new AtlaSent()`, and methods on it |
| `agent` | `actor` |
| `context` | `payload`: the exact facts of the action, checked against that action's own fields |
| `context.environment` | The key's own environment |
| `executionPayloadHash` | Not needed. The payload itself is bound |
| `protect(request)` returns a permit, and you run the action | `protect(request, action)` runs the action, and returns what it returns. Closest to version 2's `withPermit` |
| `allow` | `proceed` |
| `deny` | `stop` |
| `hold`, `escalate` | `wait`, with `wait_route` saying `approval` or `escalation` |
| `AtlaSentDeniedError` | `NotAuthorisedError` |
| `AtlaSentError` for everything else | `AtlaSentError` before your function runs, and `ExecutionUnconfirmedError` after |
| `retryPolicy` | `retries` |
| An error your function throws comes out as it is | It comes out as `ExecutionUnconfirmedError`, with yours as its `cause` |
| Node.js 18, ES modules and CommonJS | Node.js 22.12, ES module. `require` still works there |

```js
// Version 2
const permit = await atlasent.protect({ agent: "billing-worker", action: "refund.issue", context: { order, amount, currency, environment: "production" } });
await issueRefund(order, amount, currency);

// Version 3
await atlasent.protect(
  { action: "refund.issue", actor: "billing-worker", payload: { order, amount, currency } },
  (approved) => issueRefund(approved.order, approved.amount, approved.currency),
);
```

## What version 3 doesn't have

Version 2 has hundreds of exports. Version 3 has one class. These have no equivalent in it:

- the Express and Hono middleware, `requirePermit`, and the `behavior`, `state` and `protection-catalog` entry points;
- streaming decisions, batches, replay, shadow mode and permit revocation;
- the clients for approvals, policies, single sign-on, SCIM, audit export, billing and governance. People do that work in the console;
- webhook signature checks;
- checking an evidence file offline. That's a separate command-line tool on the new platform.

The add-on packages made for version 2, such as `@atlasent/langchain`, need version 2. If you depend on any of these, stay on version 2 and tell us which.

## How to move

1. In the new console, create a Sandbox key and set `ATLASENT_URL`.
2. Install version 3 on a branch, and change one action, using the table above.
3. Run it for a proceed, a wait and a stop. Check that your function doesn't run on the last two.
4. Decide how long each action may wait for people, and set `waitForApprovalMs`. In version 2, a hold always threw.
5. Handle `ExecutionUnconfirmedError` by checking the other system, not by running the action again.
6. Move the rest, then create production keys. If you retry a job, give it an `idempotencyKey`. If the retry is refused, check the other system before using a new one.
