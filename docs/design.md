# Console alpha.2 design

The browser and Rust/Axum BFF share a single loopback origin (default `127.0.0.1:38080`, or trusted local SSH port forwarding). Vite compiles fingerprinted static assets that `build.rs` embeds directly into the single Rust executable as a closed static whitelist; runtime requires no Node.js process, Docker daemon, external database, or external identity provider.

Operators declare each managed local instance explicitly with `--instance alias,hub|outpost,UUID[,absolute state directory]`. Console never scans the host, never reads product SQLite databases or credential files, and never forwards arbitrary shell commands.

## Local Admin v2 and v1 compatibility

Console speaks Local Admin API v2 over each registered instance's owner-only `0600` `admin.sock` inside its `0700` state directory, verifying directory/socket ownership, rejecting symlinks and traversal, and checking kernel peer credentials (`SO_PEERCRED`). Every write action uses two-phase `operations.plan` -> `operations.commit` with authoritative `if_revision` / `if_digest` optimistic concurrency, explicit confirmation, durable idempotency, and sanitized audit logging. Sensitive outputs (newly created or rotated subscription URLs, holder-verified static YAML snapshots, one-time federation invitations) travel exclusively over the short-lived in-memory `operations.delivery` channel with `Cache-Control: no-store` and are never persisted to snapshots, journals, or logs.

Legacy v1-only instances fall back explicitly to read-only Local Admin v1 (`local_snapshot`, bounded 100-row pagination, 2 MiB / 10 s cap) with all write actions disabled. Stopped instances with an owned user-level systemd unit support strictly bounded `status`/`start`/`stop`/`restart` actions without `sudo` or arbitrary unit names. High-risk operations (`init`, private key / DNS secret import, destructive restore, unmanaged upgrades) remain native CLI/TUI workflows.

## Frontend architecture and declarative skins

The frontend consumes the public MIT `@dashboard-collections/framework` (`0.3.0-rc.2`) for semantic `--dc-*` theme tokens, `DashboardSurface`, `ThemeStudio`, `useResolvedTheme`, and bilingual `zh-CN` / `en` message bundles. Structural layout is driven by schema-validated declarative manifests (`ftlnav.console.skin.v1`) across three built-in skins (`Classic`, `Command Deck`, `Minimal`), independently combinable with the six starter theme packs, `light`/`dark`/`oled`/`system` modes, density, reduced motion, and overview widget layout. Arbitrary CSS/HTML/JS/URL injection is rejected and falls back safely to `Classic`.

## Security boundaries

A one-time 10-minute login code (rate-limited after repeated failures) establishes a 30-minute in-memory session stored in an `HttpOnly; SameSite=Strict` cookie paired with a per-session `X-FTLNav-CSRF` header required on all mutations and secret deliveries. Exact loopback `Host` and `Origin` checks reject DNS rebinding and forwarded headers. Strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`), `no-store`, `nosniff`, `no-referrer`, and `X-Frame-Options: DENY` protect every response.
