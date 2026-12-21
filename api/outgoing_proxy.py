"""Which proxy a request from this backend to the internet uses (model downloads, the update check).

The Windows app lets the user choose in Settings: follow Windows ("system"), no proxy ("none") or one proxy
address ("custom", http://host:port). It writes the choice to a small JSON file, {"mode": ..., "address": ...},
and gives the backend only the file's path in VBLIS_PROXY_FILE. The file is read again for every request, so a
change applies to the next download without a restart.

Without VBLIS_PROXY_FILE (servers, Docker, development without the app) nothing changes here: requests and
urllib follow HTTPS_PROXY, HTTP_PROXY and NO_PROXY as they always did. A missing, unreadable or damaged file,
an unknown mode, or a custom address that is not http://host:port means "system".

proxies_for(url) answers with None ("leave it to the library's own lookup") or a dict for requests and
urllib: {} is a direct connection, {"http": address, "https": address} is that proxy.

  none    always direct, even when HTTPS_PROXY is set on the PC.
  custom  direct for a target on this computer or the home network (is_local_target), else the proxy. The
          proxy itself may be on this computer or the LAN: the rule is about the target.
  system  a proxy environment variable wins, as it does for every Python program (None). Otherwise, on Windows,
          a proxy script (PAC) that Windows is set to use is asked for this very address, because a script
          may send huggingface.co and its download hosts to different proxies. Without a script Python's own
          lookup already reads the Windows proxy from the registry for every request (None), except for a
          SOCKS proxy there: requests can't speak it here and would fail, so that case goes direct.

The PAC script is read through WinHTTP (ctypes), from the address that Windows' Internet options hold. Only a
script address is followed: "Automatically detect settings" alone (WPAD) is not. The environment variables are
the user's own, so they stay in front of all of it, and a script that can't be fetched costs its two seconds
once a minute (script_proxy remembers the failure), then the request falls back to Python's own lookup.

Everything Windows-specific is loaded only when it is needed, so the module works on Linux and macOS too.
requests is imported only when ProxySession is first used, so the update check does not pay for it."""
import ipaddress
import json
import os
import re
import sys
import threading
import time
import urllib.request
from urllib.parse import urlsplit

ENV_FILE = "VBLIS_PROXY_FILE"
MAX_FILE_BYTES = 64 * 1024        # the file is a few dozen bytes; anything bigger is not ours
PAC_RETRY_SECONDS = 60            # a script that failed is not asked again for this long
_MODES = ("system", "none", "custom")

_HOST_NAME = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$")
_PAC_ENTRY = re.compile(r"^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?):([0-9]{1,5})$")

# Networks that count as "this computer or the home network" next to loopback and link-local addresses
_PRIVATE_NETWORKS = tuple(ipaddress.ip_network(n) for n in
                          ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"))


# ---------------------------------------------------------------- the choice

def valid_address(value):
    """'http://host:port' (the text normalised) or None. Only http, a host name or IP address, and a port;
    no user name, path, query or fragment."""
    if not isinstance(value, str) or value != value.strip() or not value.lower().startswith("http://"):
        return None
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if not host or port is None or not 1 <= port <= 65535 or "@" in parts.netloc:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment or "?" in value or "#" in value:
        return None
    if not _HOST_NAME.match(host):
        try:
            ipaddress.ip_address(host)   # a bracketed IPv6 address
        except ValueError:
            return None
    return "http://" + parts.netloc


def _read_choice():
    """(mode, address) from the file named in VBLIS_PROXY_FILE, or None when that variable is not set."""
    path = os.environ.get(ENV_FILE)
    if not path:
        return None
    try:
        with open(path, "rb") as f:
            raw = f.read(MAX_FILE_BYTES + 1)
        if len(raw) > MAX_FILE_BYTES:
            return "system", None
        data = json.loads(raw.decode("utf-8-sig"))
    except (OSError, ValueError, RecursionError):   # missing, unreadable, damaged (UnicodeDecodeError too)
        return "system", None
    if not isinstance(data, dict):
        return "system", None
    mode = data.get("mode")
    if mode == "none":
        return "none", None
    if mode == "custom":
        address = valid_address(data.get("address"))
        return ("custom", address) if address else ("system", None)
    return "system", None


def is_local_target(url):
    """True when the request goes to this computer or the home network, which no proxy is asked for: a host
    name without a dot, localhost, *.local, or an IP address that is loopback, private (10/8, 172.16/12,
    192.168/16, fc00::/7) or link-local (169.254/16, fe80::/10). The Electron side applies the same rule."""
    try:
        host = urlsplit(url).hostname
    except ValueError:
        return False
    if not host:
        return True
    host = host.lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host or host == "localhost" or host.endswith(".local")
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback or ip.is_link_local or any(ip in net for net in _PRIVATE_NETWORKS)


def _via(address):
    return {"http": address, "https": address}


def proxies_for(url):
    """None (the library's own lookup decides), {} (direct) or {"http": address, "https": address}."""
    choice = _read_choice()
    if choice is None:
        return None
    mode, address = choice
    if mode == "none":
        return {}
    if mode == "custom":
        return {} if is_local_target(url) else _via(address)
    return _system_proxies(url)


def _system_proxies(url):
    env = urllib.request.getproxies_environment()
    if env.get("http") or env.get("https") or env.get("all"):
        return None
    if sys.platform != "win32":
        return None
    script = _script_address()
    if script:
        if is_local_target(url):
            return {}
        found = script_proxy(url, script)
        if found is None:
            return None
        return _via("http://" + found) if found else {}
    # No script: Python reads the Windows proxy from the registry, which is fine unless it is SOCKS
    registry = getattr(urllib.request, "getproxies_registry", None)
    if registry is not None:
        scheme = urlsplit(url).scheme
        if str(registry().get(scheme, "")).lower().startswith("socks"):
            return {}
    return None


# ---------------------------------------------------------------- proxy script (PAC) through WinHTTP

_pac_lock = threading.Lock()      # guards _pac_failed
_pac_failed = {}                  # script address -> time of its last failure
_clock = time.monotonic           # tests replace it

_winhttp_lock = threading.Lock()
_winhttp_api = None               # the loaded WinHTTP, or False when this is not Windows or it did not load


def _winhttp():
    """WinHTTP's functions and structures, loaded on first use, with one session handle for the whole
    process (WinHTTP keeps the downloaded script per session or process, so one handle fetches it once).
    None when this is not Windows. The handle is never closed: it lives as long as the process."""
    global _winhttp_api
    with _winhttp_lock:
        if _winhttp_api is None:
            _winhttp_api = _load_winhttp() if sys.platform == "win32" else False
        return _winhttp_api or None


def _load_winhttp():
    import ctypes
    from ctypes import wintypes
    from types import SimpleNamespace

    class IEConfig(ctypes.Structure):   # WINHTTP_CURRENT_USER_IE_PROXY_CONFIG
        _fields_ = [("fAutoDetect", wintypes.BOOL), ("lpszAutoConfigUrl", ctypes.c_void_p),
                    ("lpszProxy", ctypes.c_void_p), ("lpszProxyBypass", ctypes.c_void_p)]

    class AutoOptions(ctypes.Structure):   # WINHTTP_AUTOPROXY_OPTIONS
        _fields_ = [("dwFlags", wintypes.DWORD), ("dwAutoDetectFlags", wintypes.DWORD),
                    ("lpszAutoConfigUrl", wintypes.LPCWSTR), ("lpvReserved", ctypes.c_void_p),
                    ("dwReserved", wintypes.DWORD), ("fAutoLogonIfChallenged", wintypes.BOOL)]

    class ProxyInfo(ctypes.Structure):   # WINHTTP_PROXY_INFO
        _fields_ = [("dwAccessType", wintypes.DWORD), ("lpszProxy", ctypes.c_void_p),
                    ("lpszProxyBypass", ctypes.c_void_p)]

    try:
        dll = ctypes.WinDLL("winhttp", use_last_error=True)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        dll.WinHttpOpen.restype = ctypes.c_void_p
        dll.WinHttpOpen.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                    wintypes.DWORD]
        dll.WinHttpGetProxyForUrl.restype = wintypes.BOOL
        dll.WinHttpGetProxyForUrl.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(AutoOptions),
                                              ctypes.POINTER(ProxyInfo)]
        dll.WinHttpGetIEProxyConfigForCurrentUser.restype = wintypes.BOOL
        dll.WinHttpGetIEProxyConfigForCurrentUser.argtypes = [ctypes.POINTER(IEConfig)]
        kernel.GlobalFree.restype = ctypes.c_void_p     # a handle-sized value, not a 32-bit int
        kernel.GlobalFree.argtypes = [ctypes.c_void_p]
        session = dll.WinHttpOpen("VBLIS", 1, None, None, 0)   # 1: WinHTTP's own proxy is "none"
    except (OSError, AttributeError):
        return False
    if not session:
        return False

    def free(*pointers):
        for pointer in pointers:
            if pointer:
                kernel.GlobalFree(pointer)

    return SimpleNamespace(ctypes=ctypes, dll=dll, session=session, free=free, IEConfig=IEConfig,
                           AutoOptions=AutoOptions, ProxyInfo=ProxyInfo)


def _script_address():
    """The address of the proxy script in Windows' Internet options, or None (no script, not Windows, any
    failure). Only the script address counts, not "Automatically detect settings" alone."""
    api = _winhttp()
    if api is None:
        return None
    try:
        config = api.IEConfig()
        if not api.dll.WinHttpGetIEProxyConfigForCurrentUser(api.ctypes.byref(config)):
            return None
        try:
            return api.ctypes.wstring_at(config.lpszAutoConfigUrl) if config.lpszAutoConfigUrl else None
        finally:
            api.free(config.lpszAutoConfigUrl, config.lpszProxy, config.lpszProxyBypass)
    except Exception:   # never let a lookup problem break a download
        return None


def _ask_winhttp(url, script_url):
    """WinHTTP's answer for this url from that script: the proxy list as text ('' when the script says
    direct), or None when it failed (script unreachable or broken, not Windows)."""
    api = _winhttp()
    if api is None:
        return None
    try:
        options = api.AutoOptions(2, 0, script_url, None, 0, False)   # 2: WINHTTP_AUTOPROXY_CONFIG_URL
        info = api.ProxyInfo()
        if not api.dll.WinHttpGetProxyForUrl(api.session, url, api.ctypes.byref(options), api.ctypes.byref(info)):
            return None
        try:
            return api.ctypes.wstring_at(info.lpszProxy) if info.lpszProxy else ""
        finally:
            api.free(info.lpszProxy, info.lpszProxyBypass)
    except Exception:   # e.g. an address with a NUL in it
        return None


def _first_usable(text):
    """'host:port' of the first entry of a WinHTTP proxy list ('a:1;b:2', 'a:1 b:2', 'http=a:1;https=b:2')
    that an HTTP proxy can be, else ''. SOCKS entries are skipped: requests can't use them here."""
    skip_next = False
    for entry in re.split(r"[;\s]+", text.strip()):
        if skip_next:   # the address after a PAC-style "SOCKS5 host:port"
            skip_next = False
            continue
        if entry.lower() in ("socks", "socks4", "socks5"):
            skip_next = True
            continue
        if "=" in entry:
            key, _, entry = entry.partition("=")
            if key.lower() not in ("http", "https"):
                continue
        if "://" in entry:
            scheme, _, entry = entry.partition("://")
            if scheme.lower() not in ("http", "https"):
                continue
        match = _PAC_ENTRY.match(entry.rstrip("/"))
        if match and 1 <= int(match.group(2)) <= 65535:
            return entry.rstrip("/")
    return ""


def script_proxy(url, script_url):
    """What the proxy script at script_url says for url: 'host:port', '' (direct) or None (the lookup failed).
    A failed script is not asked again for PAC_RETRY_SECONDS, so a dead script costs one wait a minute."""
    with _pac_lock:
        failed_at = _pac_failed.get(script_url)
        if failed_at is not None and _clock() - failed_at < PAC_RETRY_SECONDS:
            return None
    answer = _ask_winhttp(url, script_url)
    with _pac_lock:
        if answer is None:
            _pac_failed[script_url] = _clock()
            return None
        _pac_failed.pop(script_url, None)
    return _first_usable(answer)


# ---------------------------------------------------------------- the library hooks

class _ExplicitProxyHandler(urllib.request.ProxyHandler):
    """urllib's ProxyHandler also consults NO_PROXY and the Windows bypass list for a proxy it was given; a
    proxy chosen in Settings must not be skipped for such a reason, as it is not by requests."""

    def proxy_open(self, req, proxy, type):
        scheme, _, hostport = proxy.partition("://")
        req.set_proxy(hostport, scheme)
        return None


def open_url(request, timeout, context):
    """urllib.request.urlopen with the proxy of this module. The update check uses it."""
    proxies = proxies_for(request.full_url)
    if proxies is None:
        return urllib.request.urlopen(request, timeout=timeout, context=context)
    opener = urllib.request.build_opener(_ExplicitProxyHandler(proxies), urllib.request.HTTPSHandler(context=context))
    return opener.open(request, timeout=timeout)


_class_lock = threading.Lock()


def _make_session_class():
    import requests
    from requests.sessions import merge_setting

    class ProxySession(requests.Session):
        """A requests session that asks proxies_for for every request and for every redirect target (a
        redirect from huggingface.co to a download host is a different address for a proxy script). Where
        proxies_for says None, requests behaves as it always did."""

        def merge_environment_settings(self, url, proxies, stream, verify, cert):
            chosen = proxies_for(url)
            if chosen is None:
                return super().merge_environment_settings(url, proxies, stream, verify, cert)
            # What the parent does, minus the proxy variables: proxies given to this call or this session win
            if self.trust_env and (verify is True or verify is None):
                verify = os.environ.get("REQUESTS_CA_BUNDLE") or os.environ.get("CURL_CA_BUNDLE") or verify
            return {"proxies": {**chosen, **(merge_setting(proxies, self.proxies) or {})},
                    "stream": merge_setting(stream, self.stream),
                    "verify": merge_setting(verify, self.verify),
                    "cert": merge_setting(cert, self.cert)}

        def rebuild_proxies(self, prepared_request, proxies):
            chosen = proxies_for(prepared_request.url)
            if chosen is None:
                return super().rebuild_proxies(prepared_request, proxies)
            # The parent's clean-up: a Proxy-Authorization header belongs to the proxy it was made for. The
            # address of a chosen proxy has no user name, so no new one is made.
            prepared_request.headers.pop("Proxy-Authorization", None)
            return dict(chosen)

    return ProxySession


def __getattr__(name):
    """ProxySession, made on first use (it is a subclass of requests.Session, which should not be imported
    by whoever only needs proxies_for or open_url)."""
    if name == "ProxySession":
        with _class_lock:   # one class, even when two threads ask at once
            if "ProxySession" not in globals():
                globals()["ProxySession"] = _make_session_class()
        return globals()["ProxySession"]
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
