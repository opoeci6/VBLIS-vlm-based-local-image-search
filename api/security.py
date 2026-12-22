"""Local API hardening: shared-secret token auth, Host/CORS restrictions, upload cap, log redaction.

The Electron app starts the backend with VBLIS_API_TOKEN set and sends it on every request, so
other web pages and local processes can't use the API. See docs/refactor-plan.md (phase B2)."""
import hmac
import logging
import os
import re
import secrets

from starlette.datastructures import Headers, MutableHeaders, QueryParams
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse

from auth_context import LOCAL_OWNER, SCOPE_KEY

API_TOKEN_ENV = "VBLIS_API_TOKEN"
API_TOKEN_HEADER = "X-VBLIS-Token"
# <img src> can't send headers, so GET /image alone also accepts ?token=
QUERY_TOKEN_PATHS = frozenset({"/image"})
# The same for the small picture of one face, and nothing else under /people
QUERY_TOKEN_PATTERN = re.compile(r"/people/faces/[0-9a-f]{24}/crop")
ALLOWED_HOSTS = ["127.0.0.1", "localhost"]
# What a browser, the desktop window's included, may keep of an API answer that sets no rule of its own: a picture or
# a video for a while; nothing else is stored, as it can hold names and paths that must go when they are deleted or
# the permission is taken back. network_gate and TokenAuthMiddleware both use this.
MEDIA_PATHS = frozenset({"/image", "/media/original"})
NO_STORE = "no-store"
MEDIA_CACHE = "private, max-age=600"


def cache_control(path: str) -> str:
    """The Cache-Control of an answer of the route at `path`."""
    return MEDIA_CACHE if path in MEDIA_PATHS else NO_STORE


def _with_header(send, name: str, value: str):
    """`send`, adding a header to the answer unless it already has one of that name."""
    async def wrapped(message):
        if message["type"] == "http.response.start":
            headers = MutableHeaders(scope=message)
            if name not in headers:
                headers.append(name, value)
        await send(message)

    return wrapped
# app://vblis is the packaged renderer (app/electron/main.js); any localhost port is the Vite dev
# server. The token is required either way.
CORS_ORIGIN_REGEX = r"^(app://vblis|http://(localhost|127\.0\.0\.1)(:\d+)?)$"
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
# Multipart framing added on top of the file itself
UPLOAD_OVERHEAD_BYTES = 1024 * 1024
UPLOAD_PATH = "/search/image"

_UNAUTHORIZED = {"detail": "Missing or invalid API token"}
_TOKEN_QUERY_RE = re.compile(r"([?&]token=)[^&\s\"]*")
# Once the network listener runs, the access log also stops showing which files were asked for
_PATH_QUERY_RE = re.compile(r"([?&](?:token|path|folder_path)=)[^&\s\"]*")
_redact_paths = False
# The query of a People route can hold a name (suggest) or a path (in-photo): none of it is ever logged
_PEOPLE_QUERY_RE = re.compile(r"^((?:/api)?/people/[^?]*)\?.*", re.DOTALL)


def redact_paths_in_access_log(enabled: bool = True) -> None:
    global _redact_paths
    _redact_paths = enabled


def resolve_api_token(environ=os.environ) -> str:
    """The token from VBLIS_API_TOKEN, or a random one when it isn't set. There is no open mode."""
    token = (environ.get(API_TOKEN_ENV) or "").strip()
    if token:
        return token
    print(
        f"[Security] {API_TOKEN_ENV} is not set; using a random token, so only a client given "
        f"that token can call the API. Set {API_TOKEN_ENV} to call the API yourself."
    )
    return secrets.token_hex(32)


def is_within(path: str, roots) -> bool:
    """True when path is one of roots or lies below one. Purely lexical (abspath + normcase), so
    '..' is resolved and 'C:\\Photos2' is not inside 'C:\\Photos'. Symlinks/junctions are
    deliberately not resolved: creating one needs local write access, which already implies file access."""
    if not path or "\0" in path:
        return False
    try:
        key = os.path.normcase(os.path.abspath(path))
        for root in roots:
            if not root:
                continue
            root_key = os.path.normcase(os.path.abspath(root))
            if key == root_key or key.startswith(root_key.rstrip(os.sep) + os.sep):
                return True
    except (ValueError, OSError):
        return False
    return False


class TokenAuthMiddleware:
    """Pure ASGI middleware (not BaseHTTPMiddleware) so streamed FileResponses and the many
    thumbnail requests aren't slowed down."""

    def __init__(self, app, token: str):
        self.app = app
        self._token = token.encode("utf-8")

    def _is_valid(self, candidate) -> bool:
        if not candidate:
            return False
        return hmac.compare_digest(candidate.encode("utf-8"), self._token)

    async def __call__(self, scope, receive, send):
        scope_type = scope["type"]
        if scope_type == "lifespan":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        candidate = headers.get(API_TOKEN_HEADER)
        if (candidate is None and scope_type == "http" and scope["method"] == "GET"
                and (scope["path"] in QUERY_TOKEN_PATHS or QUERY_TOKEN_PATTERN.fullmatch(scope["path"]))):
            candidate = QueryParams(scope["query_string"]).get("token")

        if scope_type == "websocket":
            if not self._is_valid(candidate):
                await send({"type": "websocket.close", "code": 1008})
                return
            scope[SCOPE_KEY] = LOCAL_OWNER
            await self.app(scope, receive, send)
            return

        if scope_type != "http":
            await self.app(scope, receive, send)
            return

        # The desktop window has a browser cache too. Pictures and videos keep the headers their routes give them
        if scope["path"] not in MEDIA_PATHS:
            send = _with_header(send, "cache-control", cache_control(scope["path"]))

        if not self._is_valid(candidate):
            await JSONResponse(_UNAUTHORIZED, status_code=401)(scope, receive, send)
            return

        if scope["method"] == "POST" and scope["path"] == UPLOAD_PATH:
            length = headers.get("content-length")
            if length is not None and length.isdigit() and int(length) > MAX_UPLOAD_BYTES + UPLOAD_OVERHEAD_BYTES:
                await JSONResponse({"detail": "Upload too large (max 50 MB)"}, status_code=413)(scope, receive, send)
                return

        # The desktop app holds the token, so it acts as the owner on this machine
        scope[SCOPE_KEY] = LOCAL_OWNER
        await self.app(scope, receive, send)


def install(app, token: str) -> None:
    """Order, outermost to innermost: TrustedHost -> CORS -> TokenAuth -> app. add_middleware makes
    the last one added the outermost, so 401s still carry CORS headers the renderer can read."""
    app.add_middleware(TokenAuthMiddleware, token=token)
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=CORS_ORIGIN_REGEX,
        allow_methods=["GET", "POST", "PATCH", "DELETE"],
        allow_headers=["Content-Type", API_TOKEN_HEADER],
        allow_credentials=False,
    )
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=ALLOWED_HOSTS)


async def _validation_error(_request, exc):
    # FastAPI's own answer repeats each wrong value, and for a missing field the whole request body;
    # say which field and why, never what was sent
    errors = [{"type": e.get("type"), "loc": list(e.get("loc", ())), "msg": e.get("msg")} for e in exc.errors()]
    return JSONResponse({"detail": errors}, status_code=422)


def install_validation_errors(app) -> None:
    """Answer a request that doesn't fit its model with 422 and the fields at fault, without their values."""
    from fastapi.exceptions import RequestValidationError

    app.add_exception_handler(RequestValidationError, _validation_error)


class RedactTokenFilter(logging.Filter):
    """uvicorn's access log prints the request path with its query string; hide ?token= in it."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            pattern = _PATH_QUERY_RE if _redact_paths else _TOKEN_QUERY_RE
            record.args = tuple(
                pattern.sub(r"\1***", _PEOPLE_QUERY_RE.sub(r"\1", a)) if isinstance(a, str) else a
                for a in record.args
            )
        return True


def install_access_log_redaction() -> None:
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, RedactTokenFilter) for f in access_logger.filters):
        access_logger.addFilter(RedactTokenFilter())
