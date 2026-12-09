# Verifies every file listed in the observer asset manifest matches its source on disk.
# Checks: transitive includes, cache-key coverage, worker asset list, and snapshot expansion.
# Why: ensures build.rs and worker staging embed the exact audited observer runtime sources.

import json
import posixpath
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from tools.worker.common import ASSETS

OBSERVER = "tools/capture/llvm-observer"
INCLUDE = re.compile(r'^[ \t]*#[ \t]*include[ \t]*(?:"([^"\n]+)"|<([^>\n]+)>)', re.MULTILINE)
SOURCE_PART = re.compile(
    r'R"(?P<delimiter>[^\s()\\]{0,16})\(.*?\)(?P=delimiter)"|'
    r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|//[^\n]*|/\*.*?\*/', re.DOTALL,
)


def includes(text):
    text = re.sub(r"\\\r?\n", "", text)
    return INCLUDE.findall(SOURCE_PART.sub(lambda m: re.sub(r"[^\n]", " ", m.group()) if m.group().startswith(("//", "/*", 'R"')) else m.group(), text))


def local_includes(source_root):
    root = Path(source_root).resolve()
    pending, sources, edges = [root / OBSERVER / "pass.cpp"], set(), []
    while pending:
        path = pending.pop()
        rel = path.relative_to(root).as_posix()
        if rel in sources:
            continue
        sources.add(rel)
        for quoted, angled in includes(path.read_text()):
            name = quoted or angled
            target = (path.parent / name).resolve()
            if not target.is_relative_to(root):
                raise ValueError(f"include leaves source root: {rel}: {name}")
            if not target.is_file():
                if angled or name.startswith("llvm/"):
                    continue
                raise ValueError(f"missing local include: {rel}: {name}")
            child = target.relative_to(root).as_posix()
            edges.append((rel, name, child))
            pending.append(target)
    return sources, edges


def cache_assets(code, assets_code):
    key = re.search(r"let\s+mut\s+plugin_inputs\s*:[^=;]+=\s*vec!\[(.*?)\];", code, re.DOTALL)
    key_call = key and re.search(r"let\s+plugin_key\s*=\s*cache_key\(\s*&plugin_inputs\s*\)", code[key.end():])
    if not key or not key_call:
        raise ValueError("observer cache key is unavailable")
    key_source = code[:key.end() + key_call.start()]
    inputs = set(re.findall(r"&([A-Za-z_][A-Za-z_0-9]*)", key.group(1)))
    reads = re.findall(r'let\s+([A-Za-z_][A-Za-z_0-9]*)\s*=\s*crate::private::read_bounded_regular\s*\(\s*&self\.directory\.join\(\s*"([^"\n]+)"\s*\)', key_source)
    names = {name for var, name in reads if var in inputs}
    if re.search(r"plugin_inputs\.extend\(component_headers\.iter\(\)\.map\(Vec::as_slice\)\)", key_source):
        table = re.search(r"const\s+OBSERVER_HEADERS\s*:[^=]+=\s*&\[(.*?)\];", assets_code, re.DOTALL)
        if table:
            names.update(re.findall(r'\(\s*"([^"\n]+)"\s*,', table.group(1)))
    return names


def audit_assets(sources, edges, staging, cache, worker):
    required = sources | {f"{OBSERVER}/native-bridge.c"}
    for label, missing in (("staging", required - staging.keys()), ("worker", required - worker)):
        if missing:
            raise ValueError(f"missing {label} assets: {', '.join(sorted(missing))}")
    missing_cache = {staging[s] for s in sources} - cache
    if missing_cache:
        raise ValueError(f"missing cache assets: {', '.join(sorted(missing_cache))}")
    for parent, include, child in edges:
        if posixpath.normpath(posixpath.join(posixpath.dirname(staging[parent]), include)) != staging[child]:
            raise ValueError(f"staged include path differs: {parent}: {include}")


class ObserverAssetAuditTests(unittest.TestCase):
    def test_current_inventories_and_snapshot(self):
        script = '''import { compilerHeaders, readCompilerPassSource } from "./tools/capture/llvm-observer/source";
import { observerHeaders } from "./src/server/worker/generation/store";
console.log(JSON.stringify({ compilerHeaders, observerHeaders, snapshot: await readCompilerPassSource("tools/capture/llvm-observer/pass.cpp") }));'''
        runtime = json.loads(subprocess.run(["bun", "-e", script], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
        sources, edges = local_includes(ROOT)
        inventory = dict(line.split("\t")[::-1] for line in (ROOT / "src/compile/assets.tsv").read_text().splitlines())
        cache = cache_assets((ROOT / "src/compile/plugin.rs").read_text(), (ROOT / "src/compile/assets.rs").read_text())
        audit_assets(sources, edges, inventory, cache, set(ASSETS))

        header_names = {inventory[s] for s in sources if not s.endswith("/pass.cpp")}
        self.assertTrue(header_names <= set(runtime["compilerHeaders"]), header_names - set(runtime["compilerHeaders"]))
        worker_headers = set(runtime["observerHeaders"]) | {"tools/capture/llvm-observer/threads/rust-mutex.h"}
        self.assertTrue((sources - {"tools/capture/llvm-observer/pass.cpp"}) <= worker_headers)
        local_names = {name for _, name, _ in edges}
        unexpanded = [q or a for q, a in includes(runtime["snapshot"]) if (q and (not q.startswith("llvm/") or q in local_names)) or (a and a in local_names)]
        self.assertEqual(unexpanded, [])


if __name__ == "__main__":
    unittest.main()
