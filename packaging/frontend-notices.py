#!/usr/bin/env python3
"""Collect installed pnpm frontend dependency license texts into the release bundle."""
import json
from pathlib import Path
import shutil
import sys

root = Path(__file__).resolve().parent.parent / "web"
stage = Path(sys.argv[1])
license_dir = stage / "third-party-licenses"
license_dir.mkdir(mode=0o755, exist_ok=True)

pnpm_store = root / "node_modules" / ".pnpm"
if not pnpm_store.is_dir():
    raise ValueError("missing pnpm virtual store at web/node_modules/.pnpm")

RUNTIME_DEPS = {
    "@dashboard-collections/framework",
    "react",
    "react-dom",
    "scheduler",
    "lucide-react",
    "qrcode",
    "echarts",
    "zrender",
    "tslib",
    "react-grid-layout",
    "clsx",
    "fast-equals",
}

def find_license_files(pkg_dir: Path) -> list[Path]:
    return [
        p
        for p in sorted(pkg_dir.iterdir())
        if p.is_file()
        and p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE"))
    ]

seen: dict[tuple[str, str], dict] = {}

for entry in sorted(pnpm_store.iterdir()):
    nm = entry / "node_modules"
    if not nm.is_dir():
        continue
    candidates: list[Path] = []
    for child in sorted(nm.iterdir()):
        if child.is_symlink():
            continue
        if child.name.startswith("@") and child.is_dir():
            for scoped in sorted(child.iterdir()):
                if not scoped.is_symlink() and scoped.is_dir():
                    candidates.append(scoped)
        elif child.is_dir():
            candidates.append(child)

    for pkg_dir in candidates:
        pkg_json = pkg_dir / "package.json"
        if not pkg_json.is_file():
            continue
        meta = json.loads(pkg_json.read_text(encoding="utf-8"))
        name = meta.get("name")
        version = meta.get("version")
        if not isinstance(name, str) or not isinstance(version, str):
            continue
        key = (name, version)
        if key in seen:
            continue
        declared_license = meta.get("license")
        if isinstance(declared_license, dict):
            declared_license = declared_license.get("type")
        if not isinstance(declared_license, str) or not declared_license.strip():
            raise ValueError(f"missing frontend license declaration: {name} {version}")
        texts = find_license_files(pkg_dir)
        # Allow platform binary packages to inherit verified parent package license text.
        if not texts and name.startswith(("@esbuild/", "@rolldown/", "@oxc-")):
            parent_name = name.split("/")[0].lstrip("@")
            for p_entry in sorted(pnpm_store.iterdir()):
                parent_dir = p_entry / "node_modules" / parent_name
                if parent_dir.is_dir() and not parent_dir.is_symlink():
                    texts = find_license_files(parent_dir)
                    if texts:
                        break
        if not texts:
            # Some tiny transitive build-only helper packages declare SPDX license in package.json only.
            if name in RUNTIME_DEPS:
                raise ValueError(f"missing runtime frontend license text: {name} {version}")
            continue
        files = []
        for source in texts:
            if source.stat().st_size > 1024 * 1024:
                raise ValueError(f"oversize frontend license text: {name} {version}")
            safe_name = name.replace("/", "_")
            filename = f"pnpm-{safe_name}-{version}-{source.name}"
            target = license_dir / filename
            shutil.copyfile(source, target)
            target.chmod(0o644)
            files.append(f"third-party-licenses/{filename}")
        seen[key] = {
            "name": name,
            "version": version,
            "license": declared_license,
            "runtime_dependency": name in RUNTIME_DEPS,
            "license_files": files,
        }

packages = [seen[k] for k in sorted(seen.keys())]
if not any(p["name"] == "@dashboard-collections/framework" for p in packages):
    raise ValueError("expected @dashboard-collections/framework in installed frontend dependencies")
print(json.dumps({"source": "pnpm pnpm-lock.yaml", "packages": packages}, sort_keys=True, indent=2))
