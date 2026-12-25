"""One HTTPS call, with the standard library only: no dependencies, no redirects, no telemetry."""

import http.client
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from email.message import Message
from typing import Callable, Mapping, NamedTuple

# Far more than any answer. It bounds what a wrong address can make this read.
_MAX_BYTES = 16 * 1024 * 1024


class Response(NamedTuple):
    status: int
    headers: Mapping[str, str]
    body: bytes


# (method, url, headers, body, timeout_seconds) to a Response. It raises OSError if there's no answer.
Transport = Callable[[str, str, Mapping[str, str], bytes | None, float], Response]


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """A redirect would send the key and the action to another address, so it's an answer like any other: a refusal."""

    def redirect_request(self, *_args: object, **_kwargs: object) -> None:
        return None


def send(method: str, url: str, headers: Mapping[str, str], body: bytes | None, timeout_seconds: float) -> Response:
    # Plain http is only ever this machine (see resolve_base_url), so it never goes out through a proxy.
    proxies = urllib.request.ProxyHandler({} if urlsplit(url).scheme == "http" else None)
    opener = urllib.request.build_opener(proxies, _NoRedirects)
    request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
    try:
        try:
            with opener.open(request, timeout=timeout_seconds) as answer:
                return _whole(answer.status, answer.headers, answer.read(_MAX_BYTES))
        except urllib.error.HTTPError as refusal:
            with refusal:
                return _whole(refusal.code, refusal.headers, refusal.read(_MAX_BYTES))
    except (http.client.HTTPException, UnicodeError) as broken:
        raise OSError(type(broken).__name__) from None


def _whole(status: int, headers: Message, body: bytes) -> Response:
    """An answer cut off part way is no answer, unlike a whole one that isn't JSON. Reading up to a limit doesn't notice."""
    said = headers.get("content-length")
    if said is not None and said.isdigit() and len(body) < min(int(said), _MAX_BYTES):
        raise OSError("the answer was cut off")
    return Response(status, _lower(headers), body)


def _lower(headers: Message) -> dict[str, str]:
    return {name.lower(): value for name, value in headers.items()}
