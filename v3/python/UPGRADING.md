# Upgrading from version 2 to version 3

Version 3 is for AtlaSent's new platform. It's a new, much smaller SDK, not a drop-in replacement: it can't call the earlier platform, and version 2 can't call the new one.

**Version 3 isn't published yet.** This guide is a draft. **Stay on version 2 until your organization has moved.** Nothing in version 2 changes or stops working because version 3 exists.

## If you aren't moving yet

Check your version range. A requirement with no upper limit, such as `atlasent` or `atlasent>=2.15.0`, takes version 3 once it's published, and your imports then fail. That includes add-ons made for version 2, such as `atlasent-langchain`, which ask for `atlasent` with no upper limit. Pin it:

```sh
pip install "atlasent>=2,<3"
```

## What changes

| Version 2 | Version 3 |
|---|---|
| `ATLASENT_API_KEY` is read for you | Pass the key yourself, from wherever you keep it |
| `ATLASENT_BASE_URL`, or AtlaSent's own address by default | `ATLASENT_URL` or `base_url`. There's no default |
| `AtlaSentClient()`, `configure()`, and functions such as `protect()` on the module | `AtlaSent()`, and methods on it |
| `agent` | `actor` |
| `context` | `payload`: the exact facts of the action, checked against that action's own fields |
| `context["environment"]` | The key's own environment |
| `protect(agent=..., action=..., context=...)` returns a permit, and you run the action | `protect(request, run)` runs the action, and returns what it returns. Closest to version 2's `with_permit` |
| `gate()` and `authorize()` | Gone, as version 2 said they would be. Use `protect` |
| `allow` | `proceed` |
| `deny` | `stop` |
| `hold`, `escalate` | `wait`, with `wait_route` saying `approval` or `escalation` |
| `AtlaSentDenied`, `AtlaSentDeniedError` | `NotAuthorisedError` |
| `AtlaSentError` for everything else | `AtlaSentError` before your function runs, and `ExecutionUnconfirmedError` after |
| Pydantic models | Dictionaries, with their types |
| `httpx` and `pydantic` are installed too | No dependencies |
| Python 3.10 | Python 3.11 |

```python
# Version 2
permit = atlasent.protect(agent="billing-worker", action="refund.issue", context={"order": order, "amount": amount, "currency": currency, "environment": "production"})
issue_refund(order, amount, currency)

# Version 3
atlasent.protect(
    {"action": "refund.issue", "actor": "billing-worker", "payload": {"order": order, "amount": amount, "currency": currency}},
    lambda approved: issue_refund(approved["order"], approved["amount"], approved["currency"]),
)
```

## What version 3 doesn't have

Version 2 has hundreds of exports. Version 3 has one class. These have no equivalent in it:

- `AsyncAtlaSentClient`. Use `asyncio.to_thread`, as the [README](README.md#from-asyncio) shows;
- the guard decorators and `require_permit`;
- streaming decisions, batches, replay and permit revocation;
- the clients for approvals, policies, single sign-on, SCIM, audit export, billing and governance. People do that work in the console;
- webhook signature checks;
- `atlasent-verify-bundle` and the `verify` extra. Checking an evidence file offline is a separate command-line tool on the new platform.

If you depend on any of these, stay on version 2 and tell us which.

## How to move

1. In the new console, create a Sandbox key and set `ATLASENT_URL`.
2. Install version 3 on a branch, and change one action, using the table above.
3. Run it for a proceed, a wait and a stop. Check that your function doesn't run on the last two.
4. Decide how long each action may wait for people, and set `wait_for_approval_seconds`. In version 2, a hold always raised.
5. Handle `ExecutionUnconfirmedError` by checking the other system, not by running the action again.
6. Move the rest, then create production keys. If you retry a job, give it an `idempotency_key`. If the retry is refused, check the other system before using a new one.
