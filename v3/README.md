# Version 3 of the SDKs (draft)

> **Not published, and not ready to use.** This is a draft of the next major version, for review. Nothing here is on npm or PyPI, and the service it calls isn't open to customers yet. Use version 2: [TypeScript](../typescript/README.md), [Python](../python/README.md).

| Folder | What it is |
|---|---|
| [`typescript/`](typescript/README.md) | `@atlasent/sdk` 3.0.0 for Node.js 22.12 or later, with no dependencies |
| [`python/`](python/README.md) | `atlasent` 3.0.0 for Python 3.11 or later, using only the standard library |
| [`vectors.json`](vectors.json) | The exact bytes both SDKs send. Both are tested against it |

Version 2 isn't changed by anything here. Its folders, its releases and its support stay as they are.

## How publishing stays off

- `typescript/package.json` says `"private": true`, so npm refuses to publish it.
- `python/pyproject.toml` says `Private :: Do Not Upload`, so PyPI refuses it.
- No publishing workflow in this repository reads this folder.

## Before it can be published

1. The [proposal](../contract/PROPOSALS/005-version-3-wire.md) for the calls it makes is accepted.
2. The service is open to customers.
3. The version 2 packages that ask for `atlasent` with no upper limit get one (`<3`), so nobody is moved to version 3 by surprise.
4. A listed publisher approves the release.

## Check it yourself

```sh
cd v3/typescript && npm ci && npm run typecheck && npm test && npm run build
cd v3/python && PYTHONPATH=src python3 -m unittest discover -s tests
```
