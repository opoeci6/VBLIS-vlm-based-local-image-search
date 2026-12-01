r"""Validate the packs of one variant the way the app uses them, with the STAGED Python (stage_app.py).

    python tools/runtime/validate_pack.py --manifest FILE --variant cuda|cpu|dml
        [--parts-dir DIR] [--stage DIR] [--work DIR] [--no-smoke] [--smoke] [--keep-work]

Run it with the build Python (it needs pip for "pip check"). For the packs the manifest lists for the
variant (base first, like the app):
  1. extract: <stage>/python/python.exe -I -B <stage>/api/runtime_extract.py extract ... into
     <work>/runtime/<kind>-<id>, with the manifest's id, kind, byte and file counts and part hashes
     (exit code 0 required), then "verify --dir" in full mode (ok required)
  2. import self-test with the staged Python (-I -B, base then engine pack on sys.path): numpy, PIL,
     pillow_heif, av, cv2, chromadb, transformers (+ AutoProcessor), fastapi, uvicorn, sentencepiece,
     tokenizers, safetensors; cuda: torch with torch.version.cuda == "13.0"; cpu: torch without CUDA;
     dml: onnxruntime with DmlExecutionProvider, and "import torch" must fail. Then every loaded
     vcruntime140*/msvcp140* DLL (exact names, not delvewheel copies such as msvcp140-<hash>.dll) must
     come from the staged python folder, not from System32.
  3. pip check (the build Python's pip with the packs added by site.addsitedir, in a -I process); the only
     allowed output is "chromadb <version> requires onnxruntime, which is not installed."
  4. the backend smoke test (.github/scripts/smoke-test-backend.ps1) with CUDA_VISIBLE_DEVICES=-1, for
     cuda and cpu. dml: skipped, the ONNX engine (D-b) is not built yet; --smoke forces it.
The work folder (default .cache/runtime-validate, short on purpose: MAX_PATH) is deleted at the end
unless --keep-work. Exit code 1 when any step fails.
"""
import argparse
import json
import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the tools import each other, also under python -I
import common
import make_manifest
from common import ToolError, say

SMOKE_SCRIPT = common.REPO / ".github" / "scripts" / "smoke-test-backend.ps1"
WORK_MARKER = ".vblis-validate"
ALLOWED_PIP_CHECK = re.compile(r"chromadb \S+ requires onnxruntime, which is not installed\.\Z")
VC_DLL_NAME = re.compile(r"(vcruntime140|msvcp140)(_[a-z0-9_]+)?\.dll\Z", re.IGNORECASE)

SELFTEST_CODE = r'''
import ctypes, json, site, sys
from ctypes import wintypes
args = json.loads(sys.argv[1])
for folder in args["packs"]:
    site.addsitedir(folder)
result = {"info": {}, "errors": {}}

def attempt(name, function):
    try:
        result["info"][name] = function()
    except BaseException as e:
        result["errors"][name] = type(e).__name__ + ": " + str(e)[:300]

def importer(module):
    def run():
        imported = __import__(module)
        return str(getattr(imported, "__version__", ""))
    return run

for module in ("numpy", "PIL", "pillow_heif", "av", "cv2", "chromadb", "transformers", "fastapi", "uvicorn",
               "sentencepiece", "tokenizers", "safetensors"):
    attempt(module, importer(module))

def auto_processor():
    from transformers import AutoProcessor
    return AutoProcessor.__name__

attempt("transformers.AutoProcessor", auto_processor)
variant = args["variant"]
if variant in ("cuda", "cpu"):
    def torch_check():
        import torch
        cuda = torch.version.cuda
        if variant == "cuda" and cuda != "13.0":
            raise RuntimeError("torch.version.cuda is %r, expected '13.0'" % (cuda,))
        if variant == "cpu" and cuda is not None:
            raise RuntimeError("torch.version.cuda is %r, expected None" % (cuda,))
        return "%s cuda=%s" % (torch.__version__, cuda)
    attempt("torch", torch_check)
else:
    def onnx_check():
        import onnxruntime
        providers = onnxruntime.get_available_providers()
        if "DmlExecutionProvider" not in providers:
            raise RuntimeError("DmlExecutionProvider is not in %r" % (providers,))
        return "%s %s" % (onnxruntime.__version__, providers)
    attempt("onnxruntime", onnx_check)

    def no_torch():
        try:
            import torch
        except ModuleNotFoundError as e:
            if e.name == "torch":
                return "torch is not importable, as intended"
            raise
        raise RuntimeError("import torch worked in the dml variant")
    attempt("no torch", no_torch)

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)
kernel32.GetCurrentProcess.restype = wintypes.HANDLE
psapi.EnumProcessModules.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.HMODULE), wintypes.DWORD,
                                     ctypes.POINTER(wintypes.DWORD)]
psapi.GetModuleFileNameExW.argtypes = [wintypes.HANDLE, wintypes.HMODULE, wintypes.LPWSTR, wintypes.DWORD]
process = kernel32.GetCurrentProcess()
handles = (wintypes.HMODULE * 4096)()
needed = wintypes.DWORD()
psapi.EnumProcessModules(process, handles, ctypes.sizeof(handles), ctypes.byref(needed))
modules = []
for index in range(needed.value // ctypes.sizeof(wintypes.HMODULE)):
    buffer = ctypes.create_unicode_buffer(1024)
    psapi.GetModuleFileNameExW(process, handles[index], buffer, 1024)
    modules.append(buffer.value)
result["modules"] = modules
result["executable"] = sys.executable
print("SELFTEST " + json.dumps(result))
'''

PIP_CHECK_CODE = r'''
import json, site, sys
for folder in json.loads(sys.argv[1]):
    site.addsitedir(folder)
from pip._internal.cli.main import main
sys.exit(main(["check", "--disable-pip-version-check"]))
'''


class Report:
    def __init__(self):
        self.steps = []

    def record(self, name, ok, detail, seconds):
        self.steps.append((name, ok, detail, seconds))
        say(f"{'ok  ' if ok else 'FAIL'} {name}: {detail} ({seconds:.0f} s)")

    @property
    def ok(self):
        return all(ok for _name, ok, _detail, _seconds in self.steps)


def clean_env(work):
    """A small environment: nothing of the user's PATH (so a stray VC++ DLL on it cannot be picked up),
    and no user profile folders."""
    root = os.environ.get("SystemRoot", r"C:\Windows")
    home = Path(work) / "home"
    for sub in ("home", "tmp", "data"):
        (Path(work) / sub).mkdir(exist_ok=True)
    env = {
        "SystemRoot": root, "windir": root, "ComSpec": os.path.join(root, "System32", "cmd.exe"),
        "PATH": os.pathsep.join([os.path.join(root, "System32"), root]),
        "PATHEXT": ".COM;.EXE;.BAT;.CMD",
        "TEMP": str(Path(work) / "tmp"), "TMP": str(Path(work) / "tmp"),
        "USERPROFILE": str(home), "HOME": str(home), "LOCALAPPDATA": str(home), "APPDATA": str(home),
        "HF_HUB_OFFLINE": "1", "CUDA_VISIBLE_DEVICES": "-1", "VBLIS_DATA_DIR": str(Path(work) / "data"),
    }
    for name in ("NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"):
        if name in os.environ:
            env[name] = os.environ[name]
    return env


def variant_packs(manifest, variant):
    """[(key, pack)] of a variant, base first."""
    if variant not in manifest["variants"]:
        raise ToolError(f"the manifest has no variant {variant!r} (it has {', '.join(manifest['variants'])})")
    return [(key, manifest["packs"][key]) for key in manifest["variants"][variant]["packs"]]


def find_parts(parts_dir, key, pack):
    paths = []
    for part in pack["parts"]:
        for candidate in (Path(parts_dir) / key / part["name"], Path(parts_dir) / part["name"]):
            if candidate.is_file():
                paths.append(candidate)
                break
        else:
            raise ToolError(f"part {part['name']} of {key} not found under {parts_dir}")
    return paths


def last_json_line(text):
    for line in reversed(text.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def run_extractor(stage, arguments, env, work):
    command = [str(stage / "python" / "python.exe"), "-I", "-B", str(stage / "api" / "runtime_extract.py")] + arguments
    result = subprocess.run(command, capture_output=True, text=True, env=env, cwd=str(work), check=False)
    return result.returncode, last_json_line(result.stdout), result.stdout, result.stderr


def extract_and_verify(stage, manifest, variant, parts_dir, work, env):
    """Returns (list of (key, folder), problem or None, detail)."""
    runtime = Path(work) / "runtime"
    runtime.mkdir(exist_ok=True)
    folders = []
    total_files = total_bytes = 0
    for key, pack in variant_packs(manifest, variant):
        dest = runtime / key
        parts = find_parts(parts_dir, key, pack)
        arguments = ["extract", "--dest", str(dest), "--expect-id", pack["id"], "--expect-kind", pack["kind"],
                     "--expect-bytes", str(pack["unpacked_bytes"]), "--expect-files", str(pack["files"])]
        for part in pack["parts"]:
            arguments += ["--part-sha256", part["sha256"]]
        arguments += [str(p) for p in parts]
        code, last, _out, err = run_extractor(stage, arguments, env, work)
        if code != 0 or not last or last.get("phase") != "done":
            return folders, f"extract {key} exited with {code}: {last} {err.strip()[:300]}", None
        if (last["files"], last["bytes"]) != (pack["files"], pack["unpacked_bytes"]):
            return folders, f"extract {key} reported {last}, the manifest says {pack['files']} files", None
        folders.append((key, dest))
        total_files += last["files"]
        total_bytes += last["bytes"]
        code, last, _out, err = run_extractor(
            stage, ["verify", "--dir", str(dest), "--expect-id", pack["id"], "--expect-kind", pack["kind"]], env, work)
        if code != 0 or not last or last.get("ok") is not True:
            return folders, f"verify {key} exited with {code}: {last} {err.strip()[:300]}", None
    return folders, None, f"{total_files} files, {total_bytes:,} bytes in {len(folders)} packs"


def check_loaded_dlls(modules, python_folder):
    """Problems: a loaded vcruntime140*/msvcp140* DLL that is not the one in the staged python folder."""
    expected = os.path.normcase(os.path.abspath(python_folder))
    found, problems = [], []
    for module in modules:
        if VC_DLL_NAME.match(os.path.basename(module)):
            found.append(module)
            if os.path.normcase(os.path.dirname(os.path.abspath(module))) != expected:
                problems.append(f"{module} was loaded from outside {python_folder}")
    return found, problems


def self_test(stage, folders, variant, env, work):
    python = stage / "python" / "python.exe"
    payload = json.dumps({"packs": [str(f) for _k, f in folders], "variant": variant})
    result = subprocess.run([str(python), "-I", "-B", "-c", SELFTEST_CODE, payload], capture_output=True,
                            text=True, env=env, cwd=str(work), check=False)
    lines = [l for l in result.stdout.splitlines() if l.startswith("SELFTEST ")]
    if result.returncode != 0 or not lines:
        return f"the self-test process exited with {result.returncode}: {result.stderr.strip()[-400:]}", None
    data = json.loads(lines[-1][len("SELFTEST "):])
    if data["errors"]:
        return "; ".join(f"{name}: {error}" for name, error in data["errors"].items()), None
    found, problems = check_loaded_dlls(data["modules"], python.parent)
    if problems:
        return "; ".join(problems), None
    if not found:
        return "no vcruntime140/msvcp140 DLL was loaded; the check proves nothing", None
    names = sorted({os.path.basename(m).lower() for m in found})
    return None, f"{len(data['info'])} imports ok; loaded from the staged python folder: {', '.join(names)}"


def pip_check(folders, env, work):
    payload = json.dumps([str(f) for _k, f in folders])
    result = subprocess.run([sys.executable, "-I", "-c", PIP_CHECK_CODE, payload], capture_output=True,
                            text=True, env=env, cwd=str(work), check=False)
    lines = [l.strip() for l in (result.stdout + "\n" + result.stderr).splitlines() if l.strip()]
    lines = [l for l in lines if l != "No broken requirements found."]
    unexpected = [l for l in lines if not ALLOWED_PIP_CHECK.match(l)]
    if unexpected:
        return "pip check says: " + " | ".join(unexpected[:6]), None
    return None, ("pip check: only the known chromadb -> onnxruntime edge" if lines else "pip check: nothing to report")


def port_8000_in_use():
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex(("127.0.0.1", 8000)) == 0


def smoke_test(stage, folders, variant, work, env):
    if port_8000_in_use():
        return "port 8000 is in use; close VBLIS or the dev backend first", None
    engine = common.VARIANTS[variant][0]
    packs = ";".join(key for key, _f in folders)
    powershell = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    command = [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(SMOKE_SCRIPT),
               "-Python", str(stage / "python" / "python.exe"), "-Script", str(stage / "api" / "runtime_boot.py"),
               "-RuntimeDir", str(Path(work) / "runtime"), "-Packs", packs, "-Variant", variant, "-Engine", engine]
    env = dict(env)
    env["PATH"] = os.pathsep.join([env["PATH"], os.path.join(env["SystemRoot"], "System32", "WindowsPowerShell", "v1.0")])
    env["TEMP"] = env["TMP"] = str(Path(work) / "tmp")
    result = subprocess.run(command, capture_output=True, text=True, env=env, cwd=str(work), check=False)
    output = (result.stdout + result.stderr).strip()
    if result.returncode != 0:
        return f"smoke test exited with {result.returncode}:\n{output[-3000:]}", None
    wanted = ("GET /models with", "GET /models without", "No file under", "Backend smoke test passed")
    lines = [l.strip() for l in output.splitlines() if l.startswith(wanted)]
    return None, " / ".join(lines) or "passed"


def validate(manifest_path, variant, parts_dir, stage, work, smoke, keep_work=False):
    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    make_manifest.validate_manifest(manifest)
    stage = Path(os.path.abspath(stage))
    if not (stage / "python" / "python.exe").is_file() or not (stage / "api" / "runtime_extract.py").is_file():
        raise ToolError(f"{stage} is not a staged app folder: run stage_app.py first")
    report = Report()
    work = common.fresh_dir(os.path.abspath(work), WORK_MARKER)
    env = clean_env(work)
    say(f"variant {variant}: " + ", ".join(key for key, _p in variant_packs(manifest, variant)))
    try:
        started = time.monotonic()
        folders, problem, detail = extract_and_verify(stage, manifest, variant, parts_dir, work, env)
        report.record("extract + verify", problem is None, problem or detail, time.monotonic() - started)
        if problem:
            return report
        started = time.monotonic()
        problem, detail = self_test(stage, folders, variant, env, work)
        report.record("imports + VC++ DLLs", problem is None, problem or detail, time.monotonic() - started)
        if problem:
            return report
        started = time.monotonic()
        problem, detail = pip_check(folders, env, work)
        report.record("pip check", problem is None, problem or detail, time.monotonic() - started)
        if problem:
            return report
        if smoke is None:
            smoke = variant != "dml"
        if not smoke:
            say("smoke test skipped: the ONNX engine (D-b) is not built yet" if variant == "dml"
                else "smoke test skipped (--no-smoke)")
        else:
            started = time.monotonic()
            problem, detail = smoke_test(stage, folders, variant, work, env)
            report.record("smoke test", problem is None, problem or detail, time.monotonic() - started)
        return report
    finally:
        if keep_work:
            say(f"work folder kept: {work}")
        else:
            common.rmtree(work)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--variant", required=True, choices=sorted(common.VARIANTS))
    parser.add_argument("--parts-dir", default=str(common.PACKS_DIR))
    parser.add_argument("--stage", default=str(common.STAGE_DIR))
    parser.add_argument("--work", default=str(common.VALIDATE_DIR))
    smoke = parser.add_mutually_exclusive_group()
    smoke.add_argument("--no-smoke", dest="smoke", action="store_const", const=False, default=None)
    smoke.add_argument("--smoke", dest="smoke", action="store_const", const=True, help="run the smoke test also for dml")
    parser.add_argument("--keep-work", action="store_true")
    args = parser.parse_args(argv)
    report = validate(args.manifest, args.variant, args.parts_dir, args.stage, args.work, args.smoke, args.keep_work)
    say("")
    say(f"summary for {args.variant}: " + ("ALL OK" if report.ok else "FAILED"))
    for name, ok, _detail, seconds in report.steps:
        say(f"  {'ok  ' if ok else 'FAIL'} {name} ({seconds:.0f} s)")
    return 0 if report.ok else 1


if __name__ == "__main__":
    sys.exit(common.run_tool(main))
