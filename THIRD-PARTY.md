# Third-party sources

The Console backend uses Rust crates recorded by exact version and checksum in `Cargo.lock`. The archive contains a machine-readable `THIRD-PARTY-NOTICES.json` generated from the locked target dependency tree.

The Console frontend is built with `pnpm` (`web/pnpm-lock.yaml`), React, React DOM, Vite, TypeScript, and the public MIT-licensed `@dashboard-collections/framework` (`0.3.0-rc.2`, built reproducibly from `https://github.com/JerrySkywalker/dashboard-collections.git` commit `3a81996acb240772b775528179a31cd6ccbfe30c`), together with its transitive runtime packages (`lucide-react`, `echarts`, `react-grid-layout`, `qrcode`). Their exact versions and declared licenses are recorded in `web/pnpm-lock.yaml` and the archive's `FRONTEND-NOTICES.json`, and all license texts are copied into `third-party-licenses/`.

No private Dashboard source, hosted font, external CDN script, tracking code, proxy core, or rule dataset is bundled into Console. See `LICENSE` for Console's Apache-2.0 license.
