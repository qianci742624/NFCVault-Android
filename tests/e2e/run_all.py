#!/usr/bin/env python3
"""Run all in-repo Playwright E2E regression suites from the repository root."""
from pathlib import Path
import subprocess
import sys

SUITES = [
    "audit352.py",
    "write_check.py",
    "check360.py",
    "check360_form.py",
    "review361.py",
    "review361b.py",
    "review361c.py",
    "review362.py",
    "review363.py",
    "review364.py",
    "review366.py",
    "review367.py",
    "verify_361_r3.py",
]

def main() -> int:
    e2e_dir = Path(__file__).resolve().parent
    repo_root = e2e_dir.parent.parent
    failed = []
    for name in SUITES:
        print(f"=== {name} ===", flush=True)
        res = subprocess.run([sys.executable, str(e2e_dir / name)], cwd=repo_root)
        if res.returncode != 0:
            failed.append(name)
    if failed:
        print(f"\nFAILED suites: {', '.join(failed)}", file=sys.stderr)
        return 1
    print(f"\nALL {len(SUITES)}/{len(SUITES)} E2E suites passed.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
