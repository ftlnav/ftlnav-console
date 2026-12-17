#!/usr/bin/env python3
"""Copy installed frontend dependency license texts into the release bundle."""
import json
from pathlib import Path
import shutil
import sys

root = Path(__file__).resolve().parent.parent / "web"
stage = Path(sys.argv[1])
license_dir = stage / "third-party-licenses"
license_dir.mkdir(mode=0o755, exist_ok=True)
lock = json.loads((root / "package-lock.json").read_text(encoding="utf-8"))
result = []
for path, info in lock["packages"].items():
    if not path.startswith("node_modules/"):
        continue
    package_dir = root / path
    package_json = package_dir / "package.json"
    if not package_json.exists():
        continue
    installed = json.loads(package_json.read_text(encoding="utf-8"))
    name = installed.get("name", path.removeprefix("node_modules/"))
    version = info["version"]
    declared_license = installed.get("license")
    if not isinstance(declared_license, str) or not declared_license.strip():
        raise ValueError(f"missing frontend license declaration: {name} {version}")
    texts = [p for p in sorted(package_dir.iterdir()) if p.is_file() and p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE"))]
    if not texts and name == "@esbuild/linux-x64":
        parent = root / "node_modules/esbuild"
        parent_json = json.loads((parent / "package.json").read_text(encoding="utf-8"))
        if parent_json.get("version") != version or parent_json.get("license") != declared_license:
            raise ValueError("esbuild platform binary license mismatch")
        texts = [parent / "LICENSE.md"]
    if not texts:
        raise ValueError(f"missing frontend license text: {name} {version}")
    files = []
    for source in texts:
        if source.stat().st_size > 1024 * 1024:
            raise ValueError(f"oversize frontend license text: {name} {version}")
        filename = f"npm-{name.replace('/', '_')}-{version}-{source.name}"
        target = license_dir / filename
        shutil.copyfile(source, target)
        target.chmod(0o644)
        files.append(f"third-party-licenses/{filename}")
    result.append({"name": name, "version": version, "license": declared_license,
                   "resolved": info.get("resolved"), "integrity": info.get("integrity"),
                   "runtime_dependency": path in ("node_modules/react", "node_modules/react-dom", "node_modules/scheduler"),
                   "license_files": files})
print(json.dumps({"source": "npm package-lock.json", "packages": result}, sort_keys=True, indent=2))
