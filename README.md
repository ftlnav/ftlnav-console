# FTL Nav Console

[简体中文](README.zh-CN.md)

FTL Nav Console v0.1.0-alpha.1 shows read-only status from locally installed FTL Nav Hub and Outpost instances. The Linux x86_64 archive contains a Rust adapter and compiled React/TypeScript frontend. Installed operation needs no Node.js, Docker, database or external identity provider.

Five views show the local inventory, Hub users and subscriptions, Outpost endpoints and certificates, federation pairings and grants, and health diagnostics. Data comes from each product's versioned local Unix-socket API. Console does not open product databases or receive proxy credentials, subscription URLs or private keys. An instance without an admin socket is shown as Local API unavailable because Console cannot infer its service or version. An explicit not_supported response is shown as version unsupported. A peer such as rc.5 can close the first request without a reply. Console reports that v1 may be unsupported or the connection interrupted. It does not infer the installed version.

The server binds `127.0.0.1:38080` by default and creates one short-lived login code in the starting terminal. The browser receives an HTTP-only, same-site session cookie. Use a trusted SSH tunnel for remote access to the loopback listener. The Console HTTP listener is not a public management endpoint.

See [installation and operation](docs/install.md) and the [public interface](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v1.md). Console is a read-only alpha candidate. The full writing panel and public release are separate future decisions.

## Build from source

The supported build host is Linux x86_64 with Rust 1.100.1, Python 3 and standard build tools. `packaging/build-web.sh` downloads pinned Node.js v24.13.0, verifies its fixed SHA-256, uses `npm ci` with `web/package-lock.json`, and builds static assets. Then run `cargo fmt --all -- --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`, and `bash packaging/package.sh /absolute/output`. The package script requires a clean reviewed Git checkout and records its exact source commit, lockfile hashes, toolchains, binary version and third-party notices.

The proposed public installer URL has not been enabled. Qualified candidates remain private pending the separate release gate. `packaging/install.py` accepts a local archive and expected digest for offline installation or an explicit trusted feed for release engineering.

## License

[Apache-2.0](LICENSE). Third-party source and license information is in [THIRD-PARTY.md](THIRD-PARTY.md) and the generated archive notices.
