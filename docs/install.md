# Install and run Console

Console is currently a private engineering candidate. The public install endpoint and download feed are not active.

## Offline installation

Use the reviewed Linux x86_64 archive and its full SHA-256 and byte count from the same candidate manifest. As an unprivileged user, run `python3 install.py --archive /absolute/path/ftlnav-console-linux-x86_64-SHA.tar.gz --sha256 FULL_SHA256 --bytes ARCHIVE_BYTES --version 0.1.0-alpha.1`. Run `python3 install.py --help` for destination and feed options. The installer verifies checksum, archive size, structure, version, platform and permissions before replacing the user binary. It does not initialize or modify Hub/Outpost state.

## Start

Find each product's instance UUID with its authorized local CLI `status --json`. Check the state path with the product's `instances --json`. The default named state path is `$XDG_STATE_HOME/ftlnav-hub/<instance>` or `$XDG_STATE_HOME/ftlnav-outpost/<instance>`, normally under `~/.local/state/`. Existing instances can still use a legacy location. The three-field form alias,product,UUID looks up the named XDG and legacy locations and rejects ambiguity. Use the four-field form with the exact existing absolute path when the alias differs from the instance name or a directory is ambiguous. No identity is migrated.

```sh
ftlnav-console --instance 'home,hub,00000000-0000-0000-0000-000000000001,/home/operator/.local/state/ftlnav-hub/home' \
  --instance 'edge,outpost,00000000-0000-0000-0000-000000000002,/home/operator/.local/state/ftlnav-outpost/edge'
```

The UUIDs above are synthetic examples. Replace them with actual local values, then read the one-time code in the starting terminal and sign in at `http://127.0.0.1:38080`. The code is never placed in a URL. Leave `--listen` on loopback. A trusted SSH tunnel can forward this loopback address for remote administration. Do not use the HTTP listener as a public management service.

Refresh and language selection are in the panel. One service going offline does not stop the other. An older product without an admin socket appears as Local API unavailable; Console cannot infer its service or version. An explicit not_supported response appears as version unsupported. It does not fall back to reading SQLite or CLI text.

## Operation

Stop Console with Ctrl+C. Login sessions disappear on restart. Restart to obtain a new one-time code. The browser has no write control over Hub or Outpost. Run their CLI from the same authorized operating-system account when changes are needed. For diagnostics, verify the declared instance UUID and state directory, service ownership and `admin.sock` availability. Keep a browser tunnel local to the intended user. No Node.js, Docker or external database is needed after installation.
