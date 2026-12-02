r"""Generate the hash-locked requirement files of the runtime packs: runtime/locks/<kind>.txt.

    python tools/runtime/make_locks.py [--wheels DIR] [--report FILE]
    python tools/runtime/make_locks.py --check-pins            # no wheels needed (CI)

Where the versions come from
    api/constraints.txt        the exact versions of the dev venv (torch==2.14.1+cu130 and the rest)
    runtime/engine-pins.txt    the engine packages the dev venv does not have: torch==X+cpu and
                               onnxruntime-directml==Y
    api/requirements.txt       the roots of the base pack (minus torch)

The closure of every pack is computed from the Requires-Dist lines in the METADATA of the pinned
wheels (nothing is installed or executed), with the markers evaluated for ONE fixed environment
(CPython from runtime/python.json, win32, AMD64, os_name nt, platform_system Windows) and with extras:

    base        closure(requirements.txt without torch)
    torch-cuda  closure(torch==X+cu130) minus the base members
    torch-cpu   closure(torch==X+cpu)   minus the base members
    ort-dml     closure(onnxruntime-directml==Y) minus the base members

One documented exclusion: the edge chromadb -> onnxruntime is not followed. VBLIS always passes its
own embeddings to chromadb, and the ort-dml pack's onnxruntime-directml provides the module "onnxruntime"
(the base pack must not carry the CPU onnxruntime next to it). "pip check" reports exactly this edge.

Checks (any failure writes nothing and exits with 1):
  - every package that is reachable has a pin, and a wheel is found for it;
  - every edge that applies is satisfied by the pinned version of its target;
  - base + torch-cuda + the dependencies of onnxruntime-directml + onnxruntime itself (pinned in
    constraints.txt, standing in for onnxruntime-directml) equal the constraints pins exactly;
  - the non-torch members of torch-cpu equal those of torch-cuda.

Wheels: --wheels DIR is a folder of wheels (offline; picked by exact version, torch by its local version).
Without it, "pip download --no-deps --only-binary=:all: --platform win_amd64 --python-version 3.11
--implementation cp --abi cp311" fetches the exact pins into .cache/runtime-build/wheel-cache (torch from
the PyTorch indexes). That path needs the network.

--check-pins is the cheap check for CI: every version in a lock equals its pin, and every pin of
constraints.txt is in some lock except onnxruntime (the exclusion above).
"""
import argparse
import email.parser
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
from common import ToolError, say

try:
    from packaging.requirements import InvalidRequirement, Requirement
    from packaging.utils import canonicalize_name
    from packaging.version import Version
except ImportError:  # the build Python has pip but not packaging
    from pip._vendor.packaging.requirements import InvalidRequirement, Requirement
    from pip._vendor.packaging.utils import canonicalize_name
    from pip._vendor.packaging.version import Version

CONSTRAINTS = common.REPO / "api" / "constraints.txt"
REQUIREMENTS = common.REPO / "api" / "requirements.txt"
WHEEL_CACHE = common.BUILD_DIR / "wheel-cache"
TORCH_INDEX_BASE = "https://download.pytorch.org/whl/"

# (package, dependency) edges that are not followed; see the module docstring
EXCLUDED_EDGES = frozenset({("chromadb", "onnxruntime")})
# constraints.txt pins that no pack contains: onnxruntime-directml takes its place
EXCLUDED_PINS = frozenset({"onnxruntime"})
ENGINE_ROOTS = {"torch-cuda": "torch", "torch-cpu": "torch", "ort-dml": "onnxruntime-directml"}

_PIN = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+)$")
_LOCK_LINE = re.compile(r"^([a-z0-9][a-z0-9._-]*)==(\S+) --hash=sha256:([0-9a-f]{64})$")


class LockError(ToolError):
    pass


def marker_environment(python_version):
    """The fixed environment the markers are evaluated for (nothing is read from this machine)."""
    parts = python_version.split(".")
    return {
        "python_version": ".".join(parts[:2]), "python_full_version": python_version,
        "implementation_name": "cpython", "implementation_version": python_version,
        "os_name": "nt", "sys_platform": "win32", "platform_machine": "AMD64",
        "platform_python_implementation": "CPython", "platform_release": "10",
        "platform_system": "Windows", "platform_version": "10.0.19044",
    }


# ---------------------------------------------------------------- inputs

def read_pins(path):
    """{canonical name: version string} from a file of "name==version" lines (# comments allowed)."""
    pins = {}
    for number, line in enumerate(common.read_text_lf(path).split("\n"), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = _PIN.match(line)
        if not match:
            raise LockError(f"{path} line {number}: expected name==version, got {line!r}")
        name = canonicalize_name(match.group(1))
        if name in pins:
            raise LockError(f"{path} line {number}: {name} is pinned twice")
        pins[name] = match.group(2)
    return pins


def read_requirements(path):
    """The Requirement objects of a requirements.txt (option lines and comments are skipped)."""
    roots = []
    for number, line in enumerate(common.read_text_lf(path).split("\n"), 1):
        line = line.split(" #", 1)[0].strip()
        if not line or line.startswith(("#", "-")):
            continue
        try:
            roots.append(Requirement(line))
        except InvalidRequirement as e:
            raise LockError(f"{path} line {number}: {e}") from None
    return roots


# ---------------------------------------------------------------- wheels

class WheelInfo:
    def __init__(self, name, version, path, requires):
        self.name, self.version, self.path, self.requires = name, version, Path(path), requires

    @property
    def size(self):
        return self.path.stat().st_size


def read_wheel(path):
    with zipfile.ZipFile(path) as z:
        metadata = [n for n in z.namelist() if n.count("/") == 1 and n.endswith(".dist-info/METADATA")]
        if len(metadata) != 1:
            raise LockError(f"{path}: expected one .dist-info/METADATA, found {len(metadata)}")
        text = z.read(metadata[0]).decode("utf-8")
    headers = email.parser.Parser().parsestr(text, headersonly=True)
    name, version = headers.get("Name"), headers.get("Version")
    if not name or not version:
        raise LockError(f"{path}: METADATA has no Name or Version")
    requires = []
    for line in headers.get_all("Requires-Dist") or []:
        try:
            requires.append(Requirement(" ".join(line.split())))
        except InvalidRequirement as e:
            raise LockError(f"{path}: bad Requires-Dist {line!r}: {e}") from None
    return WheelInfo(canonicalize_name(name), version, path, requires)


class WheelIndex:
    """The wheels of a folder, found by canonical name and exact version."""

    def __init__(self, folder):
        self.folder = Path(folder)
        self._by_name = {}
        if not self.folder.is_dir():
            raise LockError(f"the wheels folder {self.folder} does not exist")
        for path in sorted(self.folder.glob("*.whl")):
            wheel = read_wheel(path)
            self._by_name.setdefault(wheel.name, []).append(wheel)

    def get(self, name, version):
        found = [w for w in self._by_name.get(name, []) if Version(w.version) == Version(version)]
        if not found:
            raise LockError(f"no wheel for {name}=={version} in {self.folder}")
        if len(found) > 1:
            raise LockError(f"{len(found)} wheels for {name}=={version} in {self.folder}: "
                            f"{', '.join(w.path.name for w in found)}")
        return found[0]


def _pip_download(python, requirements, cache, extra_index=None):
    lines = [f"{name}=={version}" for name, version in sorted(requirements.items())]
    list_file = Path(cache) / f"download-{len(lines)}-{common.sha256_bytes(chr(10).join(lines).encode())[:8]}.txt"
    common.write_text_lf(list_file, "\n".join(lines) + "\n")
    command = [python, "-I", "-m", "pip", "download", "--disable-pip-version-check", "--no-deps",
               "--only-binary=:all:", "--platform", "win_amd64", "--python-version", "3.11",
               "--implementation", "cp", "--abi", "cp311", "-d", str(cache), "-r", str(list_file)]
    if extra_index:
        command += ["--extra-index-url", extra_index]
    say(f"pip download: {len(lines)} wheel(s)" + (f" (extra index {extra_index})" if extra_index else ""))
    if subprocess.run(command, cwd=str(cache)).returncode != 0:
        raise LockError("pip download failed")


def download_wheels(cache, pins, engine_pins, python=None):
    """Fetches every wheel the locks can need into `cache`. Needs the network."""
    python = python or sys.executable
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    plain = {n: v for n, v in pins.items() if n not in EXCLUDED_PINS and n != "torch"}
    for name, version in engine_pins.items():
        if name != "torch":
            plain[name] = version
    _pip_download(python, plain, cache)
    for torch_version in (pins["torch"], engine_pins["torch"]):
        _pip_download(python, {"torch": torch_version}, cache, TORCH_INDEX_BASE + torch_index_name(torch_version))


def torch_index_name(torch_version):
    if "+" not in torch_version:
        raise LockError(f"torch=={torch_version} has no local version (+cu130 / +cpu), so its index is unknown")
    return torch_version.split("+", 1)[1]


# ---------------------------------------------------------------- closure

def _check_edge(requirement, pins, owner):
    """The pinned version of the target satisfies the requirement."""
    target = canonicalize_name(requirement.name)
    if target not in pins:
        raise LockError(f"{owner} needs {requirement}, but {target} has no pin")
    if requirement.specifier and not requirement.specifier.contains(Version(pins[target]), prereleases=True):
        raise LockError(f"{owner} needs {requirement}, but the pin is {target}=={pins[target]}")
    return target


def closure(roots, pins, index, env, excluded_edges=EXCLUDED_EDGES):
    """{name: WheelInfo} of everything the root requirements reach (the roots included)."""
    chosen = {}
    seen = set()
    stack = []
    for root in roots:
        target = _check_edge(root, pins, "the requirements")
        stack.append((target, frozenset(canonicalize_name(e) for e in root.extras)))
    while stack:
        name, extras = stack.pop()
        if (name, extras) in seen:
            continue
        seen.add((name, extras))
        wheel = chosen.get(name) or index.get(name, pins[name])
        chosen[name] = wheel
        for requirement in wheel.requires:
            target = canonicalize_name(requirement.name)
            if (name, target) in excluded_edges:
                continue
            if requirement.marker is not None and not any(
                    requirement.marker.evaluate(dict(env, extra=extra)) for extra in (sorted(extras) or [""])):
                continue
            _check_edge(requirement, pins, f"{name}=={wheel.version}")
            stack.append((target, frozenset(canonicalize_name(e) for e in requirement.extras)))
    return chosen


# ---------------------------------------------------------------- the locks

def _engine_root(name, version):
    return Requirement(f"{name}=={version}")


def compute(constraints, requirements, engine_pins, index, env):
    """Returns {"packs": {kind: {name: WheelInfo}}, "checks": {...}}; raises LockError."""
    base_roots = [r for r in requirements if canonicalize_name(r.name) != "torch"]
    torch_roots = [r for r in requirements if canonicalize_name(r.name) == "torch"]
    for root in torch_roots:  # requirements.txt may state a minimum for torch: both builds must meet it
        _check_edge(root, constraints, "api/requirements.txt")
        _check_edge(root, dict(constraints, torch=engine_pins["torch"]), "api/requirements.txt (torch-cpu)")

    cpu_pins = dict(constraints, torch=engine_pins["torch"])
    dml_pins = dict(constraints, **{"onnxruntime-directml": engine_pins["onnxruntime-directml"]})
    base = closure(base_roots, constraints, index, env)
    cuda_full = closure([_engine_root("torch", constraints["torch"])], constraints, index, env)
    cpu_full = closure([_engine_root("torch", engine_pins["torch"])], cpu_pins, index, env)
    dml_full = closure([_engine_root("onnxruntime-directml", engine_pins["onnxruntime-directml"])],
                       dml_pins, index, env)
    packs = {
        "base": base,
        "torch-cuda": {n: w for n, w in cuda_full.items() if n not in base},
        "torch-cpu": {n: w for n, w in cpu_full.items() if n not in base},
        "ort-dml": {n: w for n, w in dml_full.items() if n not in base},
    }

    # base + torch-cuda + dml's dependencies + onnxruntime (stand-in) == the constraints pins
    got = {n: w.version for n, w in base.items()}
    got.update({n: w.version for n, w in packs["torch-cuda"].items()})
    got.update({n: w.version for n, w in packs["ort-dml"].items() if n != "onnxruntime-directml"})
    for name in EXCLUDED_PINS:
        got[name] = constraints[name]
    differences = {}
    for name in sorted(set(constraints) | set(got)):
        if name not in got or name not in constraints or Version(got[name]) != Version(constraints[name]):
            differences[name] = {"constraints": constraints.get(name), "packs": got.get(name)}
    if differences:
        raise LockError("the packs do not match api/constraints.txt exactly: " + json.dumps(differences))

    cuda_rest = {n: w.version for n, w in packs["torch-cuda"].items() if n != "torch"}
    cpu_rest = {n: w.version for n, w in packs["torch-cpu"].items() if n != "torch"}
    if cuda_rest != cpu_rest:
        raise LockError("torch-cpu and torch-cuda do not have the same packages besides torch: "
                        f"{sorted(set(cuda_rest.items()) ^ set(cpu_rest.items()))}")
    return packs


def lock_text(kind, members, python_version, torch_version):
    """The text of runtime/locks/<kind>.txt (LF)."""
    lines = [
        "# Generated by tools/runtime/make_locks.py from api/constraints.txt, api/requirements.txt and "
        "runtime/engine-pins.txt. Do not edit.",
        f"# Runtime pack {kind} for CPython {python_version}, win_amd64: {len(members)} wheel(s) with their "
        "SHA-256, for pip install --require-hashes --no-deps.",
    ]
    if kind in ("torch-cuda", "torch-cpu"):
        lines.append("--extra-index-url " + TORCH_INDEX_BASE + torch_index_name(torch_version))
    for name in sorted(members):
        wheel = members[name]
        lines.append(f"{name}=={wheel.version} --hash=sha256:{common.sha256_file(wheel.path)}")
    return "\n".join(lines) + "\n"


def make_locks(constraints_path, requirements_path, runtime_dir, wheels, out_dir):
    runtime_dir = Path(runtime_dir)
    python_info = common.load_python_json(runtime_dir)
    constraints = read_pins(constraints_path)
    engine_pins = read_pins(runtime_dir / "engine-pins.txt")
    for name in ("torch", "onnxruntime-directml"):
        if name not in engine_pins:
            raise LockError(f"{runtime_dir / 'engine-pins.txt'} must pin {name}")
    if "torch" not in constraints:
        raise LockError(f"{constraints_path} must pin torch")
    index = WheelIndex(wheels)
    packs = compute(constraints, read_requirements(requirements_path), engine_pins, index,
                    marker_environment(python_info["version"]))
    torch_versions = {"torch-cuda": constraints["torch"], "torch-cpu": engine_pins["torch"]}
    texts = {kind: lock_text(kind, members, python_info["version"], torch_versions.get(kind))
             for kind, members in packs.items()}
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for kind, text in texts.items():
        common.write_text_lf(out_dir / f"{kind}.txt", text)
    return {
        "python": python_info["id"],
        "wheels": str(index.folder),
        "packs": {kind: {"members": [f"{n}=={packs[kind][n].version}" for n in sorted(packs[kind])],
                         "wheel_bytes": sum(w.size for w in packs[kind].values())} for kind in packs},
    }


# ---------------------------------------------------------------- --check-pins

def parse_lock(path):
    """({name: version}, [option lines]) of a lock file."""
    members, options = {}, []
    for number, line in enumerate(common.read_text_lf(path).split("\n"), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("--"):
            options.append(line)
            continue
        match = _LOCK_LINE.match(line)
        if not match:
            raise LockError(f"{path} line {number}: expected 'name==version --hash=sha256:<hex>'")
        if match.group(1) in members:
            raise LockError(f"{path} line {number}: {match.group(1)} appears twice")
        members[match.group(1)] = match.group(2)
    return members, options


def check_pins(constraints_path, runtime_dir, locks_dir):
    """Problems (a list of strings) between the locks and the pins; needs no wheels."""
    constraints = read_pins(constraints_path)
    engine_pins = read_pins(Path(runtime_dir) / "engine-pins.txt")
    problems = []
    seen = set()
    for kind in common.KINDS:
        path = Path(locks_dir) / f"{kind}.txt"
        if not path.is_file():
            problems.append(f"{path} is missing")
            continue
        members, options = parse_lock(path)
        pins = dict(constraints)
        if kind == "torch-cpu":
            pins["torch"] = engine_pins["torch"]
        if kind == "ort-dml":
            pins["onnxruntime-directml"] = engine_pins["onnxruntime-directml"]
        for name, version in sorted(members.items()):
            seen.add(name)
            if name not in pins:
                problems.append(f"{kind}: {name} has no pin")
            elif version != pins[name]:
                problems.append(f"{kind}: {name}=={version}, the pin is {pins[name]}")
        if kind in ("torch-cuda", "torch-cpu"):
            want = ["--extra-index-url " + TORCH_INDEX_BASE + torch_index_name(pins["torch"])]
            if options != want:
                problems.append(f"{kind}: expected the option line {want[0]!r}, found {options}")
        elif options:
            problems.append(f"{kind}: unexpected option lines {options}")
    for name in sorted(constraints):
        if name not in seen and name not in EXCLUDED_PINS:
            problems.append(f"{name}=={constraints[name]} is pinned in constraints.txt but is in no lock")
    return problems


# ---------------------------------------------------------------- command line

def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--wheels", help="a folder of wheels to read (offline); default: download the pins")
    parser.add_argument("--cache", default=str(WHEEL_CACHE), help="where pip download puts the wheels")
    parser.add_argument("--runtime-dir", default=str(common.RUNTIME_DIR))
    parser.add_argument("--out-dir", help="where the locks are written (default RUNTIME_DIR/locks)")
    parser.add_argument("--constraints", default=str(CONSTRAINTS))
    parser.add_argument("--requirements", default=str(REQUIREMENTS))
    parser.add_argument("--report", help="write the JSON report here instead of printing it")
    parser.add_argument("--check-pins", action="store_true", help="only compare the locks with the pins")
    args = parser.parse_args(argv)
    out_dir = Path(args.out_dir) if args.out_dir else Path(args.runtime_dir) / "locks"

    if args.check_pins:
        problems = check_pins(args.constraints, args.runtime_dir, out_dir)
        for problem in problems:
            print(f"problem: {problem}", file=sys.stderr)
        if problems:
            return 1
        say("the locks match the pins")
        return 0

    wheels = args.wheels
    if not wheels:
        info = common.load_python_json(args.runtime_dir)
        pins = read_pins(args.constraints)
        engine_pins = read_pins(Path(args.runtime_dir) / "engine-pins.txt")
        say(f"no --wheels: downloading the pinned wheels for Python {info['version']} into {args.cache}")
        download_wheels(args.cache, pins, engine_pins)
        wheels = args.cache
    report = make_locks(args.constraints, args.requirements, args.runtime_dir, wheels, out_dir)
    text = json.dumps(report, indent=2) + "\n"
    if args.report:
        common.write_text_lf(args.report, text)
        say(f"wrote {args.report}")
    else:
        print(text, end="")
    for kind, info in report["packs"].items():
        say(f"{kind}: {len(info['members'])} wheel(s), {info['wheel_bytes']:,} bytes -> {out_dir / (kind + '.txt')}")
    return 0


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
