#!/usr/bin/env python3
"""Reconstruct the original deployable static webroot from the organized source."""
from pathlib import Path
import argparse
import hashlib
import json
from shutil import copyfile

ROOT = Path(__file__).resolve().parent
MANIFEST = json.loads((ROOT / "deployment/SOURCE_MANIFEST.json").read_text(encoding="utf-8"))
p = argparse.ArgumentParser(description=__doc__)
p.add_argument("--allow-modified", action="store_true",
               help="Build edited source without requiring original SHA-256 hashes.")
p.add_argument("--verify-only", action="store_true",
               help="Check organized source and existing dist against the published snapshot.")
args = p.parse_args()
def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
for rel, item in MANIFEST["files"].items():
    source = ROOT / rel
    target = ROOT / item["target"]
    expected = item["sha256"]
    if not args.allow_modified and sha(source) != expected:
        raise SystemExit(f"Source changed: {rel} (use --allow-modified to build your edits)")
    if not args.verify_only:
        target.parent.mkdir(parents=True, exist_ok=True)
        copyfile(source, target)
    if sha(source) != sha(target):
        raise SystemExit(f"Verification failed: {target}")
    if not args.allow_modified and sha(target) != expected:
        raise SystemExit(f"Published hash mismatch: {target}")
    print(f"OK {rel} -> {item['target']}")
print("Verified static webroot: dist/")
