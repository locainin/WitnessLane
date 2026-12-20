"""Check that the captured program made a source-mapped C/Rust call."""

import hashlib
import json
from pathlib import Path


def crosses_boundary(source: Path, recording: Path) -> bool:
    try:
        timeline = json.loads(recording.read_bytes())["timeline"]
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        if not any(
            item["id"] == "original" and item["sha256"] == digest for item in timeline["sources"]
        ):
            return False

        # Attribute only authored function entries, excluding runtime and wrapper sites
        sites = {
            site["id"]: site["language"]
            for site in timeline["siteMap"]
            if (site.get("original") or {}).get("sourceId") == "original"
        }
        entries = {
            event["callId"]: sites[event["siteId"]]
            for event in timeline["events"]
            if event["kind"] == "scopeenter" and event["siteId"] in sites
        }
        # A parent and child on the same thread establish a call across the ABI
        calls = {call["id"]: call for call in timeline["calls"]}
        for child in calls.values():
            parent = calls.get(child["parentId"])
            if not parent or parent["threadId"] != child["threadId"]:
                continue
            if {entries.get(parent["id"]), entries.get(child["id"])} == {"c", "rust"}:
                return True
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False
    return False
