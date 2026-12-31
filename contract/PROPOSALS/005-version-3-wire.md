# 005: The calls version 3 of the SDKs makes

**Status:** DRAFT
**Affects:** new, separate SDK major version in [`v3/`](../../v3/README.md). Nothing in `contract/schemas/`, `contract/openapi.yaml` or version 2 changes.

## Summary

Version 3 makes four calls. They're a separate contract, not a change to the version 2 one, and the two can't be mixed.

| Call | What it does |
|---|---|
| `POST /v1/evaluate` | Asks about one exact action. Answers `proceed`, `wait` or `stop` |
| `GET /v1/approval-requests/{id}` | Reads a waiting request. Once it's approved, the key that asked collects its permit here |
| `POST /v1/verify-permit` | Checks a permit against the exact action, and uses it once |
| `POST /v1/execution-results` | Records what the caller says happened |

The shapes are in [`v3/typescript/src/api.ts`](../../v3/typescript/src/api.ts), and the exact bytes sent are in [`v3/vectors.json`](../../v3/vectors.json).

## Rules a client keeps

- It runs the action only after `verified: true`, with the permit, decision, action and fingerprint all matching. Anything else, including no answer, doesn't run it.
- It sends the payload as RFC 8785 canonical JSON, and refuses a payload that can't be sent exactly.
- It retries only network failures and 429, 502, 503 and 504, with the same bytes and the same idempotency key. It never retries `verify-permit`.
- It refuses an answer that ties the action to something it doesn't know, instead of ignoring it.

## Open questions

1. **Does version 3 keep the package names?** The draft does, as a new major version. Owner: release owner.
2. **Which JSON Schemas are published, and where?** `contract/schemas/` describes version 2 only. Owner: API owner.
3. **How long is version 2 supported once version 3 is out?** Owner: release owner.

As with every proposal here, `v3/` shouldn't merge while this is a DRAFT.
