"""Fails when a pinned Python package has a known vulnerability.

Checks every `name==version` line of a requirements file (by default the release job's
signing requirements) against the OSV database (https://osv.dev), which includes the
PyPA advisory database that pip-audit uses. Standard library only, so the check itself
adds nothing to the supply chain it audits.

    python3 tools/audit_python_requirements.py [requirements.txt ...]
"""

import json
import re
import sys
import urllib.request

OSV_BATCH = "https://api.osv.dev/v1/querybatch"
PIN = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)")


def pins(path: str) -> list[tuple[str, str]]:
    with open(path, encoding="utf-8") as f:
        return [(m[1], m[2]) for line in f if (m := PIN.match(line))]


def main(paths: list[str]) -> int:
    packages = sorted({p for path in paths for p in pins(path)})
    if not packages:
        print("No pinned packages found.", file=sys.stderr)
        return 1
    query = {"queries": [{"package": {"name": n, "ecosystem": "PyPI"}, "version": v} for n, v in packages]}
    req = urllib.request.Request(
        OSV_BATCH, data=json.dumps(query).encode(), headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=30) as res:  # noqa: S310 - fixed https URL
        results = json.load(res)["results"]
    found = 0
    for (name, version), result in zip(packages, results, strict=True):
        ids = [v["id"] for v in result.get("vulns", [])]
        print(f"{name}=={version}: {', '.join(ids) if ids else 'no known vulnerabilities'}")
        found += len(ids)
    if found:
        print(f"::error::{found} known vulnerabilities in pinned Python packages. See https://osv.dev/")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or ["tools/requirements-release.txt"]))
