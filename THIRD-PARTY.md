# Third-party sources

The Console backend uses Rust crates recorded by exact version and checksum in `Cargo.lock`. The archive contains a machine-readable `THIRD-PARTY-NOTICES.json` generated from the locked target dependency tree. The frontend uses React, React DOM and their transitive runtime dependency Scheduler under the MIT license. The frontend build uses Vite, TypeScript, esbuild and supporting packages only while building. Their exact versions, npm integrity values and declared license identifiers are recorded in `web/package-lock.json` and the archive's `FRONTEND-NOTICES.json`. The archive includes each installed Rust and npm dependency's license text in `third-party-licenses/`; packaging fails when a declaration or text is missing.

No private Dashboard source, hosted font, image asset, CDN script, tracking code, proxy core or rule dataset is bundled into Console. The visual design and CSS are original to this repository. See `LICENSE` for Console's Apache-2.0 license.
