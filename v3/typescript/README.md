# AtlaSent SDK for TypeScript and JavaScript

Asks AtlaSent whether an action should run, and runs it only if the answer is proceed and its permit verifies.

> **Not published, and not ready to use.** This is a draft of the next major version, for review. Nothing here is on npm or PyPI, and the service it calls isn't open to customers yet. Use version 2.

Coming from version 2? Read [UPGRADING.md](UPGRADING.md).

Once it's published:

```sh
npm install @atlasent/sdk@3
```

It needs Node.js 22.12 or later. It's an ES module, and `require` loads it too. It has no dependencies.

## Protect an action

Create a key in the console, under **API keys**, and put it in `ATLASENT_KEY`. Put your AtlaSent API's address in `ATLASENT_URL`. Save this as `refund.mjs`, and run `node refund.mjs`:

```js
import { AtlaSent, NotAuthorisedError } from "@atlasent/sdk";

// The address comes from ATLASENT_URL.
const atlasent = new AtlaSent({ apiKey: process.env.ATLASENT_KEY ?? "" });

// Stands in for your own code.
async function issueRefund(refund) {
  console.log(`Refunded ${refund.amount} ${refund.currency} on order ${refund.order}.`);
}

try {
  await atlasent.protect(
    { action: "refund.issue", actor: "billing-worker", payload: { order: "7781", amount: 40, currency: "USD" } },
    (approved) => issueRefund(approved),
    { waitForApprovalMs: 30 * 60_000, onWaiting: (decision) => console.log(`Waiting for: ${decision.approvers.join(", ")}.`) },
  );
} catch (error) {
  if (!(error instanceof NotAuthorisedError)) throw error;
  console.log(error.message);
}
```

`protect` does five things, in order: asks for a decision, waits for approval if you let it, uses the permit once, runs your function, and reports that it ran. If anything goes wrong before your function runs, it throws and your function is never called.

## What it promises

- **Your function runs only after a proceed, or an approval, and a permit AtlaSent has just verified.** The permit, decision, action and fingerprint must all match. A wait, a stop, a timeout, an error, a redirect or an answer it can't read never runs it.
- **What was approved is what you're given.** The payload is copied and written in one exact form when you call. Your function receives that copy. Act on it, not on your own variables. AtlaSent can't see what your function does with it.
- **A payload that can't be sent exactly is refused**, before anything is sent: `NaN`, a `Date` or another class, a whole number beyond 9,007,199,254,740,991, or text that isn't valid Unicode. Send it as text instead.
- **It writes no logs and sends no telemetry.** It calls only the address you give it. An error it makes names a field, never its value. An error your own function throws is kept as the `cause`.

## Waiting for approval

| Option | What it does |
|---|---|
| `waitForApprovalMs` | How long to wait when the decision is wait. Left out, a wait throws `NotAuthorisedError` straight away |
| `onWaiting(decision)` | Called once if the wait starts, and awaited. `decision.approvers` says who it's waiting for |
| `idempotencyKey` | Your own name for this one run, such as a job's ID. The same key with the same request, within 24 hours, continues it: a job that restarts keeps its approval request, and can't run the action twice |
| `pollEveryMs` | How often to look. Five seconds unless you say otherwise |

**After a restart, no error shows whether an earlier attempt ran the action.** Your function won't run twice under one key, but a refusal can come either way. `permit_already_used` can mean it ran, or that the answer to an earlier check was lost and nothing ran. A permit that lapsed can't say either. So before you use a new key, check the other system. The error's message says this too, and its `nextStep` never says to evaluate again there. For `permit_already_used` it's `read_back`: check the other system first.

## Errors

| Error | What it means | Did your function run in this attempt? |
|---|---|---|
| `NotAuthorisedError` | A wait or a stop, in `decision`. After waiting, `approval` says how the request ended | No. After a restart, an earlier attempt may have |
| `AtlaSentError` | AtlaSent refused, or couldn't be reached. It has `status`, `code` and `nextStep` | No. After a restart, or with `permit_already_used`, an earlier attempt may have |
| `ExecutionUnconfirmedError` | Your function was called, and either threw (`stage` is `callback`) or its report wasn't recorded (`stage` is `report`). It has `permitId` and `decisionId` | Perhaps. Check the other system before anything else. Never just run it again |

## Retries

- A network failure, or a 429, 502, 503 or 504, is retried twice. An answer cut off part way counts as a network failure. Set `retries` to change that. `Retry-After` is honoured, up to 10 seconds.
- A retry sends the same bytes with the same idempotency key, so it can't make a second decision.
- `verifyPermit` is never retried, because a lost answer may mean the permit is already used. Nor is any other refusal.

## The address and the key

`baseUrl` is your AtlaSent API's address. Without it, `ATLASENT_URL` is read. There's no default: a deployment that forgot the setting should fail, not send its key somewhere else.

It must be `https`, except on this machine: plain `http` works only for `localhost`, `127.0.0.0/8` and `::1`. It can't hold credentials, a query or a fragment. A path is kept. Plain `http` never goes through a proxy, even where Node.js is told to use one.

`timeoutMs` bounds each call, five seconds unless you say otherwise.

## Doing the steps yourself

`evaluate`, `getApprovalRequest`, `verifyPermit` and `reportExecution` are the same steps one at a time. `evaluate` treats a wait and a stop as normal answers. If you use them, you're the one who must not act without a verified permit.

### When another system runs the action

A permit works once, and only for whoever it names. With no `audience`, that's the key that asked, or another credential of the same person, agent or service. To have a separate system run it, name that system when you ask:

```ts
// The agent's side: ask, naming the system that runs it.
const agent = new AtlaSent({ apiKey: process.env.AGENT_KEY! });
const decision = await agent.evaluate({ action: "finance.wire.transfer", actor: "ap-agent", payload, audience: "bank-gateway" });

// The bank's side, with its own key that runs actions as bank-gateway.
const bank = new AtlaSent({ apiKey: process.env.BANK_KEY! });
if (decision.outcome === "proceed" && decision.permit) await bank.verifyPermit(decision.permit.token, "finance.wire.transfer", payload, "bank-gateway");
```

Make the system's key in the console under **API keys**, choose **Run actions**, and give the system's name. Only its keys can then use the permit, never the key that asked. A name nobody made a key for is refused with `executor_unknown`, before any permit exists. Anyone else is refused with `permit_wrong_executor`, which uses nothing up. A name stays with whoever made its first key: someone else gets `executor_taken`. Where one service really does both, choose **Ask for and run its own actions**.

### A receipt

`protectTracked` takes the same steps and options, and returns a result instead of throwing. Your function is given a context, then the payload.

```ts
const result = await atlasent.protectTracked(
  { action: "refund.issue", actor: "billing-worker", payload: { order: "7781", amount: 40, currency: "USD" } },
  (context, refund) => issueRefund(refund),
);
console.log(result.receipt); // IDs and the phase it reached. No key, payload or return value.
if (!result.ok) console.log(result.error); // Not permission to try again.
```

The receipt is your own record, not independent evidence. `executor_report_recorded` means your report was accepted, not that anyone else saw the effect, so `evidenceStatus` is always `not_observed`.

## License

Apache-2.0. See [LICENSE](LICENSE).
