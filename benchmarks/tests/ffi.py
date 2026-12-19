# Verify a recorded call into the peer language in the exact program under comparison
# Merely executing unrelated C and Rust functions cannot satisfy this check

import hashlib
import json
from pathlib import Path


def test_crossing(tmp_path: Path) -> None:
    from runner.ffi import crosses_boundary

    source = tmp_path / "program.c"
    source.write_text("fixture")
    recording = tmp_path / "trace.json"
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    sites = [
        {"id": lang, "language": lang, "original": {"sourceId": "original"}} for lang in ("c", "rust")
    ]
    events = [{"callId": lang, "kind": "scopeenter", "siteId": lang} for lang in ("c", "rust")]
    calls: list[dict[str, str | None]] = [
        {"id": "c", "threadId": "1", "parentId": None},
        {"id": "rust", "threadId": "1", "parentId": "c"},
    ]
    timeline = {
        "sources": [{"id": "original", "sha256": digest}],
        "siteMap": sites,
        "events": events,
        "calls": calls,
    }

    def check() -> bool:
        recording.write_text(json.dumps({"timeline": timeline}))
        return crosses_boundary(source, recording)

    assert check()
    calls[1]["parentId"] = None
    assert not check()
    calls[1].update(parentId="c", threadId="2")
    assert not check()
    calls[1]["threadId"] = "1"
    source.write_text("different program")
    assert not check()
    assert not crosses_boundary(source, tmp_path / "missing")
    recording.write_text("{")
    assert not crosses_boundary(source, recording)
