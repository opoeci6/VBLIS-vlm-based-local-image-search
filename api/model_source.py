"""Where the AI models are downloaded from: Hugging Face, the hf-mirror.com mirror (reachable from China)
or any https server that serves the Hugging Face layout. Setting: MODEL_SOURCE in the environment and .env.
Every download is checked against the SHA-256 pins (model_pins.py), so a mirror can only serve the same
bytes. Standard library only (the DirectML variant has no torch)."""
import os
from urllib.parse import quote, urlsplit

ENV_VAR = "MODEL_SOURCE"
DEFAULT_SOURCE = "huggingface"
PRESETS = {
    "huggingface": "https://huggingface.co",
    "hf-mirror": "https://hf-mirror.com",
}
MAX_URL_LENGTH = 300


def validate(value) -> str:
    """The setting value normalised: a preset name, or a custom https base URL without a trailing slash.
    Raises ValueError (with a message for the user) for anything else."""
    if not isinstance(value, str):
        raise ValueError("The download source must be text.")
    value = value.strip()
    if not value:
        raise ValueError("The download source is empty.")
    if value.lower() in PRESETS:
        return value.lower()
    if len(value) > MAX_URL_LENGTH:
        raise ValueError(f"The download source is longer than {MAX_URL_LENGTH} characters.")
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise ValueError("The download source has spaces or control characters.")
    if "\\" in value:
        raise ValueError("The download source has a backslash.")
    if "?" in value or "#" in value:
        raise ValueError("The download source must not have a query or a fragment.")
    try:
        parts = urlsplit(value)
        host = parts.hostname
        parts.port  # raises ValueError for a port that isn't a number
    except ValueError:
        raise ValueError("The download source is not a valid URL.") from None
    if parts.scheme.lower() != "https":
        raise ValueError("The download source must start with https://")
    if not host:
        raise ValueError("The download source has no host name.")
    if parts.username is not None or parts.password is not None:
        raise ValueError("The download source must not contain a user name or password.")
    return value.rstrip("/")


def parse(value) -> tuple:
    """(source, url, endpoint) of a setting value that validate() accepted: source is "huggingface",
    "hf-mirror" or "custom"; url is the custom URL or None; endpoint is the base URL downloads use."""
    value = validate(value)
    if value in PRESETS:
        return value, None, PRESETS[value]
    return "custom", value, value


def _stored() -> tuple:
    raw = os.environ.get(ENV_VAR, "")
    if not raw.strip():
        return parse(DEFAULT_SOURCE)
    try:
        return parse(raw)
    except ValueError as e:
        print(f"[ModelSource] Ignoring {ENV_VAR}={raw[:80]!r} ({e}) and using Hugging Face.")
        return parse(DEFAULT_SOURCE)


def describe() -> dict:
    """The current setting as the Settings screen shows it."""
    source, url, endpoint = _stored()
    return {"source": source, "url": url, "endpoint": endpoint}


def endpoint() -> str:
    """The base URL model files are downloaded from now (read each time, so a change applies at once)."""
    return _stored()[2]


def file_url(endpoint: str, repo: str, revision: str, path: str) -> str:
    """The URL of one file of a pinned revision, in the Hugging Face layout."""
    return f"{endpoint.rstrip('/')}/{quote(repo, safe='/')}/resolve/{quote(revision, safe='')}/{quote(path, safe='/')}"
