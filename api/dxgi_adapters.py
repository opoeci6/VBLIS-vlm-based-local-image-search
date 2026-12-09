"""The graphics adapters of this PC (DXGI, through ctypes: no dependency), and which one DirectML should use.

DirectML's `device_id` is the position of the adapter in IDXGIFactory1::EnumAdapters1 order (on a laptop with an
Intel Iris Xe and an RTX 3060: 0 = Iris Xe, 1 = RTX 3060). The default choice is the first hardware adapter in
IDXGIFactory6::EnumAdapterByGpuPreference(HIGH_PERFORMANCE) order (the discrete GPU on a laptop), mapped back to
the EnumAdapters1 position by its LUID. The environment variable DML_ADAPTER overrides it: an index, or a part of
the adapter's name (case-insensitive), or a card id ("pci:<vendor>:<device>:<n>", what the Settings screen
saves: it stays the same from one start to the next).

Everything here answers "no adapters" off Windows or when DXGI fails; nothing raises.
"""
import ctypes
import os
import re
import sys
import uuid
from ctypes import POINTER, Structure, byref, c_int32, c_long, c_size_t, c_uint, c_ulong, c_void_p, c_wchar
from typing import List, NamedTuple, Optional, Sequence, Tuple

ENV_VAR = "DML_ADAPTER"

FLAG_REMOTE = 1    # DXGI_ADAPTER_FLAG_REMOTE
FLAG_SOFTWARE = 2  # DXGI_ADAPTER_FLAG_SOFTWARE (the Microsoft Basic Render Driver and WARP)
VENDOR_MICROSOFT = 0x1414
_FAMILIES = {0x10DE: "nvidia", 0x1002: "amd", 0x1022: "amd", 0x8086: "intel"}

_GPU_PREFERENCE_HIGH_PERFORMANCE = 2


class Adapter(NamedTuple):
    index: int                # position in EnumAdapters1 order: DirectML's device_id
    name: str
    vendor_id: int
    device_id: int
    luid: Tuple[int, int]     # (HighPart, LowPart)
    dedicated_memory: int     # bytes
    flags: int

    @property
    def is_hardware(self) -> bool:
        """A real GPU: not the software renderer, not a remote-desktop display."""
        return not (self.flags & (FLAG_SOFTWARE | FLAG_REMOTE)) and self.vendor_id != VENDOR_MICROSOFT

    @property
    def family(self) -> str:
        return family_for_vendor(self.vendor_id)


def family_for_vendor(vendor_id: Optional[int]) -> str:
    """"nvidia", "amd", "intel" or "other" from a PCI vendor id."""
    return _FAMILIES.get(vendor_id, "other")


# ---------------------------------------------------------------- choosing (pure)

_CARD_ID = re.compile(r"pci:[0-9a-f]{4}:[0-9a-f]{4}:[0-9]+")


def hardware_adapters(adapters: Sequence[Adapter]) -> List[Adapter]:
    """The real GPUs among the adapters, in the order given (EnumAdapters1 order)."""
    return [adapter for adapter in adapters if adapter.is_hardware]


def card_id(adapter: Adapter, adapters: Sequence[Adapter]) -> Optional[str]:
    """The id of a graphics card that stays the same from one start to the next: "pci:<vendor>:<device>:<n>"
    (hex, 4 digits each; n counts the hardware adapters of the same vendor and device that come before it, so
    two identical cards get :0 and :1). The DXGI index and the LUID can change after a driver update or a
    reboot; the PCI ids do not. None for a software or remote adapter: those are never offered."""
    if not adapter.is_hardware:
        return None
    twins_before = sum(1 for other in hardware_adapters(adapters)
                       if other.vendor_id == adapter.vendor_id and other.device_id == adapter.device_id
                       and other.index < adapter.index)
    return f"pci:{adapter.vendor_id:04x}:{adapter.device_id:04x}:{twins_before}"


def parse_requested(value: Optional[str]):
    """DML_ADAPTER: ("id", lowercase card id), ("index", int), ("name", lowercase text) or None when it is empty."""
    text = (value or "").strip()
    if not text:
        return None
    if _CARD_ID.fullmatch(text.lower()):
        return ("id", text.lower())
    if text.isdigit():
        return ("index", int(text))
    return ("name", text.lower())


def _match_requested(adapters: Sequence[Adapter], parsed) -> Optional[Adapter]:
    """The adapter a parsed DML_ADAPTER value names, or None. An id names hardware adapters only; an index or a
    part of a name may also name a software one (the hand-written forms, used in tests)."""
    kind, value = parsed
    if kind == "id":
        for adapter in adapters:
            if card_id(adapter, adapters) == value:
                return adapter
        return None
    if kind == "index":
        for adapter in adapters:
            if adapter.index == value:
                return adapter
        # a number that is no index may be part of a name ("3060")
        value = str(value)
    for adapter in adapters:
        if value in adapter.name.lower():
            return adapter
    return None


def find_adapter(adapters: Sequence[Adapter], value: Optional[str]) -> Optional[Adapter]:
    """The adapter a card id (or the older forms: an index, a part of the name) names, or None when it names
    nothing. Unlike choose_adapter this never falls back to a default: the Settings screen must be told."""
    parsed = parse_requested(value)
    return None if parsed is None else _match_requested(adapters, parsed)


def choose_adapter(adapters: Sequence[Adapter], preference_luids: Sequence[Tuple[int, int]] = (),
                   requested: Optional[str] = None) -> Optional[Adapter]:
    """The adapter DirectML should use, or None when there is no usable one.

    requested (DML_ADAPTER) picks by card id, by EnumAdapters1 index or by part of the name (the last two may
    name any adapter including a software one, for tests). A value that matches nothing is ignored. Otherwise: the
    first hardware adapter in preference_luids order (high performance first), else the first hardware adapter in
    EnumAdapters1 order."""
    parsed = parse_requested(requested)
    if parsed is not None:
        adapter = _match_requested(adapters, parsed)
        if adapter is not None:
            return adapter
        print(f"[DirectML] {ENV_VAR}={requested!r} matches no adapter; using the default one.")
    by_luid = {adapter.luid: adapter for adapter in adapters}
    for luid in preference_luids:
        adapter = by_luid.get(tuple(luid))
        if adapter is not None and adapter.is_hardware:
            return adapter
    for adapter in adapters:
        if adapter.is_hardware:
            return adapter
    return None


# ---------------------------------------------------------------- DXGI through ctypes

class _GUID(Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16), ("Data3", ctypes.c_uint16),
                ("Data4", ctypes.c_ubyte * 8)]

    def __init__(self, text):
        super().__init__()
        parsed = uuid.UUID(text)
        self.Data1, self.Data2, self.Data3 = parsed.time_low, parsed.time_mid, parsed.time_hi_version
        for i, b in enumerate(parsed.bytes[8:]):
            self.Data4[i] = b


class _LUID(Structure):
    _fields_ = [("LowPart", ctypes.c_uint32), ("HighPart", c_int32)]


class _DXGI_ADAPTER_DESC1(Structure):
    _fields_ = [("Description", c_wchar * 128), ("VendorId", c_uint), ("DeviceId", c_uint), ("SubSysId", c_uint),
                ("Revision", c_uint), ("DedicatedVideoMemory", c_size_t), ("DedicatedSystemMemory", c_size_t),
                ("SharedSystemMemory", c_size_t), ("AdapterLuid", _LUID), ("Flags", c_uint)]


_IID_FACTORY1 = "770aae78-f26f-4dba-a829-253c83d1b387"
_IID_FACTORY6 = "c1b6694f-ff09-44a9-b03c-77900a0a1d17"
_IID_ADAPTER1 = "29038f61-3839-4626-91fd-086879011a05"

# COM vtable slots: IUnknown::Release = 2, IDXGIFactory1::EnumAdapters1 = 12, IDXGIAdapter1::GetDesc1 = 10,
# IDXGIFactory6::EnumAdapterByGpuPreference = 29
_RELEASE, _ENUM_ADAPTERS1, _GET_DESC1, _ENUM_BY_PREFERENCE = 2, 12, 10, 29


def _vtbl_call(obj, index, restype, argtypes, *args):
    vtbl = ctypes.cast(ctypes.cast(obj, POINTER(c_void_p))[0], POINTER(c_void_p))
    function = ctypes.WINFUNCTYPE(restype, c_void_p, *argtypes)(vtbl[index])
    return function(obj, *args)


def _release(obj):
    if obj:
        _vtbl_call(obj, _RELEASE, c_ulong, [])


def _describe(adapter, index) -> Optional[Adapter]:
    desc = _DXGI_ADAPTER_DESC1()
    hr = _vtbl_call(adapter, _GET_DESC1, c_long, [POINTER(_DXGI_ADAPTER_DESC1)], byref(desc))
    if hr != 0:
        return None
    return Adapter(index=index, name=desc.Description, vendor_id=int(desc.VendorId), device_id=int(desc.DeviceId),
                   luid=(int(desc.AdapterLuid.HighPart), int(desc.AdapterLuid.LowPart)),
                   dedicated_memory=int(desc.DedicatedVideoMemory), flags=int(desc.Flags))


def _enumerate(call):
    """Adapter() for call(i, out_pointer) = 0, 1, 2 ... until DXGI_ERROR_NOT_FOUND."""
    found, index = [], 0
    while True:
        pointer = c_void_p()
        hr = call(index, pointer)
        if (hr & 0xFFFFFFFF) != 0:
            break  # DXGI_ERROR_NOT_FOUND is the normal end; anything else stops the walk too
        try:
            adapter = _describe(pointer, index)
        finally:
            _release(pointer)
        if adapter is not None:
            found.append(adapter)
        index += 1
    return found


def _create_factory(dxgi, iid):
    factory = c_void_p()
    if dxgi.CreateDXGIFactory1(byref(_GUID(iid)), byref(factory)) != 0 or not factory:
        return None
    return factory


def _load_dxgi():
    dxgi = ctypes.WinDLL("dxgi.dll")
    dxgi.CreateDXGIFactory1.argtypes = [POINTER(_GUID), POINTER(c_void_p)]
    dxgi.CreateDXGIFactory1.restype = c_long
    return dxgi


def list_adapters() -> List[Adapter]:
    """Every adapter in EnumAdapters1 order (software ones included); [] off Windows or when DXGI fails."""
    if sys.platform != "win32":
        return []
    try:
        dxgi = _load_dxgi()
        factory = _create_factory(dxgi, _IID_FACTORY1)
        if factory is None:
            return []
        try:
            return _enumerate(lambda i, out: _vtbl_call(factory, _ENUM_ADAPTERS1, c_long, [c_uint, POINTER(c_void_p)],
                                                        i, byref(out)))
        finally:
            _release(factory)
    except Exception as e:  # noqa: BLE001 (a broken DXGI means no DirectML, never a crash)
        print(f"[DirectML] Could not list the graphics adapters: {e}")
        return []


def high_performance_luids() -> List[Tuple[int, int]]:
    """LUIDs in IDXGIFactory6::EnumAdapterByGpuPreference(HIGH_PERFORMANCE) order; [] when that is unavailable
    (Windows before 10 version 1803) or off Windows."""
    if sys.platform != "win32":
        return []
    try:
        dxgi = _load_dxgi()
        factory = _create_factory(dxgi, _IID_FACTORY6)
        if factory is None:
            return []
        adapter_iid = _GUID(_IID_ADAPTER1)
        try:
            ordered = _enumerate(lambda i, out: _vtbl_call(
                factory, _ENUM_BY_PREFERENCE, c_long, [c_uint, c_int32, POINTER(_GUID), POINTER(c_void_p)],
                i, _GPU_PREFERENCE_HIGH_PERFORMANCE, byref(adapter_iid), byref(out)))
        finally:
            _release(factory)
        return [adapter.luid for adapter in ordered]
    except Exception as e:  # noqa: BLE001
        print(f"[DirectML] Could not order the graphics adapters by performance: {e}")
        return []


def select_adapter(requested: Optional[str] = None) -> Optional[Adapter]:
    """The adapter DirectML should use (requested, else the DML_ADAPTER variable, else the default), or None."""
    if requested is None:
        requested = os.environ.get(ENV_VAR)
    adapters = list_adapters()
    if not adapters:
        return None
    return choose_adapter(adapters, high_performance_luids(), requested)
