r"""The prune rules (runtime/prune.txt): parse, serialise for the pack id, apply to a tree.

One rule per line, "#" starts a comment line, blank lines are ignored:

    <id> | <scope: packs|python> | <mode: path|dirname|ext|glob|nocompile> | <pattern> | <except-under path or -> | <reason>

scope   packs: applied to every runtime pack (paths are relative to the pack root);
        python: applied to the bundled Python (paths relative to its root folder, where python.exe is).
mode    path      the exact relative posix path (a file, or a folder with everything in it);
        dirname   any folder with this name, anywhere;
        ext       any file whose name ends with the pattern (a suffix such as ".lib");
        glob      fnmatch (case-sensitive; "*" also matches "/") on the relative posix path of a file or folder;
        nocompile not a pruning rule: the pattern is the exact relative path of a .py file that is allowed
                  not to compile (the build fails on any other file that does not compile).
except-under  a relative path; no rule of that line removes the folder itself or anything below it.
              "-" for none.
reason  free text (may contain "|"); kept for people, it does not change the pack id.
"""
import fnmatch
import os
from collections import namedtuple
from pathlib import Path

from common import ToolError, rmtree, sha256_bytes, canonical_json

Rule = namedtuple("Rule", "id scope mode pattern except_under reason")

SCOPES = ("packs", "python")
MODES = ("path", "dirname", "ext", "glob", "nocompile")


def parse_rules(text, source="prune.txt"):
    rules = []
    seen = set()
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        fields = [field.strip() for field in line.split("|", 5)]
        where = f"{source} line {number}"
        if len(fields) != 6:
            raise ToolError(f"{where}: expected 6 fields separated by '|', got {len(fields)}")
        rule_id, scope, mode, pattern, except_under, reason = fields
        if not rule_id or rule_id in seen:
            raise ToolError(f"{where}: rule id {rule_id!r} is empty or repeated")
        if scope not in SCOPES:
            raise ToolError(f"{where}: scope must be one of {', '.join(SCOPES)}")
        if mode not in MODES:
            raise ToolError(f"{where}: mode must be one of {', '.join(MODES)}")
        if not pattern or pattern.startswith("/") or "\\" in pattern:
            raise ToolError(f"{where}: pattern must be a relative posix path or name")
        if mode == "dirname" and "/" in pattern:
            raise ToolError(f"{where}: a dirname pattern is one folder name")
        if mode == "nocompile" and not pattern.endswith(".py"):
            raise ToolError(f"{where}: a nocompile pattern is the path of a .py file")
        if not reason:
            raise ToolError(f"{where}: every rule needs a reason")
        if except_under == "-":
            except_under = None
        elif not except_under or except_under.startswith("/") or except_under.endswith("/"):
            raise ToolError(f"{where}: the except-under path must be relative, without a trailing '/'")
        seen.add(rule_id)
        rules.append(Rule(rule_id, scope, mode, pattern, except_under, reason))
    return rules


def load_rules(path):
    path = Path(path)
    try:
        text = path.read_bytes().decode("utf-8")
    except (OSError, UnicodeError) as e:
        raise ToolError(f"cannot read {path}: {e}") from None
    return parse_rules(text, str(path))


def scope_rules(rules, scope):
    return [rule for rule in rules if rule.scope == scope]


def nocompile_paths(rules, scope):
    return sorted(rule.pattern for rule in rules if rule.scope == scope and rule.mode == "nocompile")


def canonical_scope(rules, scope):
    """What decides the output of a build: the mode, pattern and except-under of every rule of the
    scope, sorted. The id, the reason, comments and whitespace do not change the files, so they are
    not part of it."""
    return sorted([rule.mode, rule.pattern, rule.except_under] for rule in rules if rule.scope == scope)


def scope_hash(rules, scope):
    return sha256_bytes(canonical_json(canonical_scope(rules, scope)).encode("utf-8"))


# ---------------------------------------------------------------- applying

def _under(rel, folder):
    return rel == folder or rel.startswith(folder + "/")


def match_rule(rules, rel, name, is_dir):
    """The first pruning rule that removes this entry, or None. `rules` are already of one scope."""
    for rule in rules:
        if rule.mode == "nocompile":
            continue
        if rule.except_under and _under(rel, rule.except_under):
            continue
        if rule.mode == "path":
            hit = rel == rule.pattern
        elif rule.mode == "dirname":
            hit = is_dir and name == rule.pattern
        elif rule.mode == "ext":
            hit = not is_dir and name.endswith(rule.pattern)
        else:  # glob
            hit = fnmatch.fnmatchcase(rel, rule.pattern)
        if hit:
            return rule
    return None


def _measure(path):
    if os.path.isfile(path):
        return os.path.getsize(path), 1
    total = count = 0
    for directory, _dirs, names in os.walk(path):
        for name in names:
            total += os.path.getsize(os.path.join(directory, name))
            count += 1
    return total, count


def apply_rules(root, rules, scope):
    """Deletes what the rules of `scope` match below root. Returns {rule id: {"files", "bytes",
    "entries"}} for the rules that matched something (entries: the removed relative paths)."""
    active = scope_rules(rules, scope)
    removed = {}

    def visit(directory, prefix):
        with os.scandir(directory) as it:
            entries = sorted(it, key=lambda e: e.name)
        for entry in entries:
            rel = prefix + entry.name
            is_dir = entry.is_dir(follow_symlinks=False)
            rule = match_rule(active, rel, entry.name, is_dir)
            if rule is None:
                if is_dir:
                    visit(entry.path, rel + "/")
                continue
            size, count = _measure(entry.path)
            if is_dir:
                rmtree(entry.path)
            else:
                os.remove(entry.path)
            info = removed.setdefault(rule.id, {"files": 0, "bytes": 0, "entries": []})
            info["files"] += count
            info["bytes"] += size
            info["entries"].append(rel)

    visit(str(root), "")
    return removed
