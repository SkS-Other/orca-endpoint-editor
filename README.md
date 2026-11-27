# Server Endpoints

[Русская версия](README.ru.md)

Editing the address and port of saved Orca remote environments from a panel in the right sidebar
(globe icon → «Адреса серверов»), with presets and a reachability check.

![The Server Endpoints panel](docs/panel.png)

## What it does

- An environment picker at the top (when two environments share a name, the entry adds the address);
  below — Host/Port, a `ws://`/`wss://` switch and `Применить`. An unsaved draft is marked `изменено`
  and survives «Обновить»/«Проверить порты»; «Применить» is active only when there is something to
  apply.
- An environment with several endpoints is one picker entry: the panel edits its preferred endpoint
  (`preferredEndpointId`), so duplicate entries do not appear.
- **The scheme is part of the address, not of the environment.** `wss://` is only appropriate where
  TLS really runs on that port: a public domain on 443 — yes, a ZeroTier/LAN address on 40455 — no.
  A preset stores the scheme together with host/port, so switching from a domain to the overlay does
  not drag in someone else's `wss://`. Old presets without a scheme get one on load: 443/8443 → `wss`,
  private and overlay addresses → `ws`, everything else → `wss`.
- **Presets** — named host/port pairs (with the scheme) per environment. The `+` next to the name
  field remembers the current draft; the check button on a preset applies it. The current preset is
  marked with a green dot and has no check button. The pencil renames a preset in place, the trash
  deletes it. Presets are sorted by name and live in the plugin storage (`storage:own`), not in the
  Orca config; presets of environments that no longer exist are cleaned out when the list is
  refreshed.
- **Проверить порты** — TCP check of all addresses (current and preset ones) in parallel:
  green `отвечает`, red `не отвечает`.
- **Проверить подключение** — a two-stage check of the address from the fields (a draft can be
  checked before it is applied): a WebSocket handshake, and for an already saved address also a real
  Orca connection.
- Endpoints managed by Orca (SSH tunnel, `127.0.0.1`) are marked `managed by Orca` and locked for
  editing.
- The interface follows Orca's UI language: English by default, Russian when the app runs in
  Russian. Static manifest labels (plugin name, description, panel title) are English.

## How it works

A `trusted-worker` plugin runs as a normal Node.js process with the user's permissions, so the
worker reads and writes Orca's environments file directly. No helper terminal, no `python3`, no
shell quoting.

- The file is `<ORCA_USER_DATA_PATH>/orca-environments.json` — the profile Orca itself runs in.
  When the variable is absent, the worker falls back to the platform default
  (`~/Library/Application Support/orca` on macOS, `%APPDATA%\orca` on Windows, `$XDG_CONFIG_HOME/orca`
  or `~/.config/orca` on Linux).
- Before every write the file is copied to `orca-environments.json.bak.<stamp>` next to it; the last
  10 backups are kept. Only the endpoint string is changed: tokens, device keys and every other field
  stay as they were.
- Orca watches the file, so a change applies without a restart.
- Reads and writes retry up to three times: Orca may be rewriting the file at the same moment, and a
  reader can catch a half-written JSON.
- The port check is a plain TCP connect with a 2 s timeout. The handshake check opens a real socket
  (`node:net`, or `node:tls` for `wss`) and sends a WebSocket upgrade request. The Orca half runs
  `orca repo list --environment <name> --json` — the only check that proves the runtime accepted this
  environment's token, and it only works after «Применить».

Limitations:

- Only the environments file of the local Orca profile is edited. Paired servers and WSL keep their
  own profiles; switch to the profile you want to edit.
- Level 3 needs the `orca` CLI reachable from the worker (`ORCA_CLI_COMMAND`, `PATH`, or the macOS
  app bundle).
- The reachability check is a TCP connect, not an Orca handshake: `reachable` means "the port
  answers", not "the runtime authorizes this token".
- A concurrent write by Orca itself can still win the race; the backups are there for that case.

## How to check that the connection will work

Three levels, from the weak one to the real one:

1. **The port answers** («Проверить порты», TCP connect with a 2 s timeout). Cheap and covers all
   addresses at once, but it only proves that someone is listening on the port.
2. **The WebSocket answers** («Проверить подключение» on the draft). Sends a real upgrade request
   and waits for `101 Switching Protocols`. This filters out "the port is open, but it is not Orca".
3. **Orca connected** («Проверить подключение» on a saved address). Additionally runs
   `orca repo list --environment <имя> --json`. A `remote_runtime_unavailable` response means Orca
   did not connect over that address.

A `101` from the handshake does not mean "Orca authorizes this token" — only level 3 checks that.
And level 3 is only possible after «Применить»: Orca connects over the saved address, not over what
is typed in the fields.

## Worker requests

- `endpoints.list` — all environments and their endpoints (host, port, dependency).
- `endpoints.set` — writes `<схема>://host:port` into the file, backs it up, then probes the port.
- `endpoints.probe` — TCP connect over a list of addresses (up to 64), the answer in input order.
- `endpoints.test` — WebSocket handshake to the address, then (if the address is already saved)
  `orca repo list --environment <имя> --json`.

## Development

There is no build: Orca loads `worker/main.mjs` as it is and transpiles `src/*.ts(x)` itself. There
are no dependencies and no `package.json`.

```sh
orca plugin validate .        # манифест и типы запросов
orca plugin dev load .        # approval: storage:own
orca plugin test .            # 29 тестов: панель (17) + worker (12)
orca plugin check .           # 4 сценария: empty, unreachable, presets, managed (src/panel.check.ts)
npx tsc -p .                  # типы панели; worker — .mjs, его проверяют тесты
orca plugin dev request . endpoints.list --data '{}' --json
orca plugin dev request . endpoints.probe --data '{"targets":[{"host":"127.0.0.1","port":5433}]}' --json
orca plugin shot local.endpoint-editor --panel endpoints --out /tmp/panel.png --json
orca plugin dev unload .
```

The worker is `.mjs` rather than `.ts` because Orca's generated typings do not include Node's, and
this project intentionally has no `package.json` or `@types/node`; the official `hello-worker-panel`
example does the same.

What the tests cover: saving a preset and switching with one click, renaming in place and cancelling,
deleting a preset, keeping the draft on Refresh, locking a managed endpoint, showing the cause of a
list error; in the worker — listing rows sorted by name, a missing file with its path, writing the
requested scheme while keeping tokens, invalid host and port leaving the file untouched, an endpoint
that disappeared, keeping 10 backups, probing live and dead ports in order, a real WebSocket
handshake, a plain HTTP answer, and the `orca` CLI verdict.

The project rules are in [AGENTS.md](AGENTS.md).

## Pitfalls we have already stepped on

- **A hardcoded macOS path.** The first version edited
  `~/Library/Application Support/orca/orca-environments.json` through a terminal and `python3`,
  because the plugin API was assumed to have no file access. It does, via Node. Now the path comes
  from `ORCA_USER_DATA_PATH`, and the plugin works on macOS, Linux and Windows.
- **A half-written config.** Orca and the plugin write the same file. Reads retry before failing, and
  every write is preceded by a timestamped backup.
- **A merged JSON.** The write is a full re-serialization of the parsed store, so unknown fields must
  be preserved. They are: the object is mutated and written back, not rebuilt.
