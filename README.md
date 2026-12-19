# FTL Nav Console

[简体中文](README.zh-CN.md)

FTL Nav Console v0.1.0-alpha.2 is an optional local operator console for explicitly registered FTL Nav Hub and Outpost instances. The Linux x86_64 archive contains a single Rust/Axum binary with embedded React/TypeScript static assets built on the public MIT `@dashboard-collections/framework`. Installed operation needs no Node.js, Docker, external database, or external identity provider.

Console speaks Local Admin API v2 over each registered instance's owner-only `0600` `admin.sock` inside its `0700` state directory, with automatic read-only fallback for legacy Local Admin v1 instances. It supports Hub-only, Outpost-only, combined Hub + Outpost, and multi-instance local deployments across seven capability-gated views (Overview, Federation, Devices & Subscriptions, Routing, Nodes & Endpoints, Operations, Settings) and three declarative structural skins (`Classic`, `Command Deck`, `Minimal`) with independent theme packs, light/dark/OLED/system modes, density, reduced motion, and bilingual `zh-CN` / `en` UI.

All management writes use two-phase `plan` -> `commit` with authoritative revision/digest checks, explicit operator confirmation, durable idempotency, and sanitized audit logging. Console never opens product databases, never forwards arbitrary shell commands, and never alters federation trust boundaries. High-risk host operations (`init`, private key or DNS secret import, destructive restore, unmanaged upgrades) remain native CLI/TUI workflows.

The server binds `127.0.0.1:38080` by default and prints a short-lived one-time login code in the starting terminal. Sessions use `HttpOnly; SameSite=Strict` cookies plus per-session CSRF tokens and strict loopback `Host`/`Origin`/CSP checks. Use a trusted SSH local port forward for remote operator access; Console is not a public management endpoint.

See [installation and operation](docs/install.md), [design](docs/design.md), [Local Admin v2](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v2.md), and [Local Admin v1](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v1.md). Public release remains disabled pending a separate release decision.

## Build from source

The supported build host is Linux x86_64 with Rust 1.100.1, Python 3, Git, and standard build tools. `packaging/build-web.sh` downloads pinned Node.js v24.13.0 (verifying its SHA-256), installs pinned `pnpm@11.25.0`, reproducibly builds `@dashboard-collections/framework@0.3.0-rc.2` from the pinned public commit, installs locked frontend dependencies from `web/pnpm-lock.yaml`, and builds fingerprinted static assets into `web/dist/`. Then run `cargo fmt --all -- --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`, and `bash packaging/package.sh /absolute/output`.

The proposed public installer URL has not been enabled. `packaging/install.py` accepts a local archive and expected digest for offline installation or an explicit trusted feed for release engineering.

## License

[Apache-2.0](LICENSE). Third-party source and license information is in [THIRD-PARTY.md](THIRD-PARTY.md) and the generated archive notices.
