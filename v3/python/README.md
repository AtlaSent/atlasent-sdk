# AtlaSent SDK for Python

Asks AtlaSent whether an action should run, and runs it only if the answer is proceed and its permit verifies.

> **Not published, and not ready to use.** This is a draft of the next major version, for review. Nothing here is on npm or PyPI, and the service it calls isn't open to customers yet. Use version 2.

Coming from version 2? Read [UPGRADING.md](UPGRADING.md).

Once it's published:

```sh
pip install "atlasent>=3,<4"
```

It needs Python 3.11 or later. It uses only the standard library, and its types are checked with `mypy --strict`.

## Protect an action

Create a key in the console, under **API keys**, and put it in `ATLASENT_KEY`. Put your AtlaSent API's address in `ATLASENT_URL`. Save this as `refund.py`, and run `python3 refund.py`:

```python
import os

from atlasent import AtlaSent, NotAuthorisedError

# The address comes from ATLASENT_URL.
atlasent = AtlaSent(os.environ["ATLASENT_KEY"])


# Stands in for your own code.
def issue_refund(refund):
    print(f"Refunded {refund['amount']} {refund['currency']} on order {refund['order']}.")


try:
    atlasent.protect(
        {"action": "refund.issue", "actor": "billing-worker", "payload": {"order": "7781", "amount": 40, "currency": "USD"}},
        issue_refund,
        wait_for_approval_seconds=30 * 60,
        on_waiting=lambda decision: print(f"Waiting for: {', '.join(decision['approvers'])}."),
    )
except NotAuthorisedError as error:
    print(error)
```

`protect` does five things, in order: asks for a decision, waits for approval if you let it, uses the permit once, runs your function, and reports that it ran. If anything goes wrong before your function runs, it raises and your function is never called.

## What it promises

- **Your function runs only after a proceed, or an approval, and a permit AtlaSent has just verified.** The permit, decision, action and fingerprint must all match. A wait, a stop, a timeout, an error, a redirect or an answer it can't read never runs it.
- **What was approved is what you're given.** The payload is copied and written in one exact form when you call. Your function receives that copy. Act on it, not on your own variables. AtlaSent can't see what your function does with it.
- **A payload that can't be sent exactly is refused**, before anything is sent: `nan`, a `Decimal`, a `datetime` or another class, a whole number beyond 9,007,199,254,740,991, a field name that isn't text, or text that isn't valid Unicode. Send it as text instead.
- **It writes no logs and sends no telemetry.** It calls only the address you give it, and names itself and its version in `User-Agent`. An error it makes names a field, never its value. An error your own function raises is kept as the `__cause__`.

## Waiting for approval

| Option | What it does |
|---|---|
| `wait_for_approval_seconds` | How long to wait when the decision is wait. Left out, a wait raises `NotAuthorisedError` straight away |
| `on_waiting(decision)` | Called once if the wait starts. `decision["approvers"]` says who it's waiting for |
| `idempotency_key` | Your own name for this one run, such as a job's ID. The same key with the same request, within 24 hours, continues it: a job that restarts keeps its approval request, and can't run the action twice |
| `poll_every_seconds` | How often to look. Five seconds unless you say otherwise |

**After a restart, no error shows whether an earlier attempt ran the action.** Your function won't run twice under one key, but a refusal can come either way. `permit_already_used` can mean it ran, or that the answer to an earlier check was lost and nothing ran. A permit that lapsed can't say either. So before you use a new key, check the other system. The error's message says this too, and its `next_step` never says to evaluate again there. For `permit_already_used` it's `read_back`: check the other system first.

## Errors

| Error | What it means | Did your function run in this attempt? |
|---|---|---|
| `NotAuthorisedError` | A wait or a stop, in `decision`. After waiting, `approval` says how the request ended | No. After a restart, an earlier attempt may have |
| `AtlaSentError` | AtlaSent refused, or couldn't be reached. It has `status`, `code` and `next_step` | No. After a restart, or with `permit_already_used`, an earlier attempt may have |
| `ExecutionUnconfirmedError` | Your function was called, and either raised (`stage` is `callback`) or its report wasn't recorded (`stage` is `report`). It has `permit_id` and `decision_id` | Perhaps. Check the other system before anything else. Never just run it again |

## From asyncio

The client waits on the network, so run it in a thread. There's no separate async client.

```python
await asyncio.to_thread(atlasent.protect, request, issue_refund)
```

Your function and `on_waiting` must be ordinary ones. An `async def` or a generator is refused before anything is sent, because its body would never run.

## Retries

- A network failure, or a 429, 502, 503 or 504, is retried twice. An answer cut off part way counts as a network failure. Set `retries` to change that. `Retry-After` is honoured, up to 10 seconds.
- A retry sends the same bytes with the same idempotency key, so it can't make a second decision.
- `verify_permit` is never retried, because a lost answer may mean the permit is already used. Nor is any other refusal.

## The address and the key

`base_url` is your AtlaSent API's address. Without it, `ATLASENT_URL` is read. There's no default: a deployment that forgot the setting should fail, not send its key somewhere else.

It must be `https`, except on this machine: plain `http` works only for `localhost`, `127.0.0.0/8` and `::1`. It can't hold credentials, a query or a fragment. A path is kept. Over `https`, your proxy settings (`HTTPS_PROXY`) apply.

`timeout_seconds` bounds each wait on the network, five seconds unless you say otherwise. A client is one key, may be shared between threads, and can't be pickled.

## Doing the steps yourself

`evaluate`, `get_approval_request`, `verify_permit` and `report_execution` are the same steps one at a time. `evaluate` treats a wait and a stop as normal answers. If you use them, you're the one who must not act without a verified permit.

- **When another system runs the action**, name it as the request's `audience`. Only a key made in the console to **Run actions** as that name can then use the permit, with the same `audience` in `verify_permit`.
- **`protect_tracked`** takes the same steps and options, and returns a result instead of raising: `ok`, `value` or `error`, and a `receipt` of IDs with no key, payload or return value. Your function is given a context, then the payload. The receipt is your own record, not independent evidence.

## License

Apache-2.0. See [LICENSE](LICENSE).
