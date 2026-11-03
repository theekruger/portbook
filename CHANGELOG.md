# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.0] - 2026-11-03

**The machine coordinator** — portbook grows a layer *underneath* the port registry: the
machine/VM/WSL runtime that decides whether a port can exist at all. Still **zero runtime
dependencies** (Node built-ins only, ESM, Node >= 18).

> Note: this release was written against a live Rancher Desktop + k3s box, and the first
> implementation of `buildkit start` **broke the machine's buildkitd** by starting a second daemon
> on a socket a live one already owned. The rules below are the ones that failure taught.

### Added
- **`portbook machine`** (`src/machine.js`) — the whole machine picture in one command: WSL distros
  and whether each actually **responds** (a measured readiness verdict, not Windows' "Running"),
  the **live containerd socket** with the exact `nerdctl --address` to use, buildkitd's health and
  owner, and the Kubernetes context. `--json`, `--distro <name>`.
- **Containerd socket discovery / canonicalization.** The socket path *moves* between Docker-managed
  (`/var/run/docker/containerd/containerd.sock`), k3s-managed (`/run/k3s/containerd/containerd.sock`)
  and plain containerd, and a tool's default is often the wrong one. The coordinator probes the
  candidates and keeps the first that **answers** — existence alone is not proof, since a stale
  socket file outlives a crashed daemon.
- **`portbook wsl list|start|stop`** — distro lifecycle, with a readiness probe that never boots a
  stopped distro as a side effect. `stop` uses `--terminate`, freeing one distro without tearing
  down the whole VM.
- **`portbook buildkit status|start`** — buildkitd's health in the two shapes it actually comes in:
  a **standalone daemon** with a host socket, and a **container-managed** builder (Rancher
  Desktop's, or a k3s `k3s-builder` DaemonSet) with **no host socket at all**. `status` reports
  which one is live and who owns it.
- **`portbook build --project <p> -- <cmd>`** — cross-project **image-build serialization**
  (`src/buildlock.js`). Two projects building at once contend for the same buildkitd and content
  store, and the resulting failures look random rather than like contention. The lock records who
  holds it and until when; it is released even when the build fails; a crashed holder's lock is
  reclaimed automatically, so it can never wedge the machine.
- **`portbook images [--namespace <ns>]`** — images in a containerd namespace (the `k8s.io`
  namespace is where a cluster keeps its images).
- **`portbook rollout --namespace <ns> --deployment <dep> --image <ref> [--apply]`** — plan (dry
  run by default) or apply an image → k3s rollout. The write is an explicit, separate step.
- **MCP tools** — `machine`, `wsl_list`, `buildkit_status`, `images`, `build_lock`. Deliberately
  **read-only**: starting or stopping a daemon is a mutating act and belongs in the CLI.
- **`docs/MACHINE.md`** — the coordinator's guide.

### The one-socket-one-owner rule
- **A socket has exactly one owner.** Starting a second `buildkitd` on a path a live daemon binds
  **shadows** the first daemon's listener: the first keeps running against an orphaned inode, the
  second may crash-loop, and the socket ends up answering nobody. `portbook buildkit start` now
  reports an already-running buildkitd and **touches nothing**, and refuses to start a rival when
  a buildkitd process is running but nothing answers for it.
- **Readiness decides success, never the exit code.** `rc-service buildkitd start` returns 0 even
  when the daemon then fails to come up. The coordinator polls until the socket answers.
- **Never hardcode a containerd path in a service.** A service pointing at a containerd socket from
  a previous layout starts a daemon that dies on a respawn loop — and, because it also wants the
  buildkit socket, it can shadow the real owner. The coordinator compares the service's configured
  address against the discovered one and reports the mismatch instead of starting it.
- **"No socket" is not "no buildkitd".** A container-managed builder has no host socket at all;
  reporting the absence as "buildkitd is down" was wrong, and is now `mode: "container"`.

### Fixed
- **Windows listener enumeration no longer loses real listeners.** `Get-NetTCPConnection -State
  Listen` (and `netstat`'s `LISTENING` scan) **miss** the sockets that WSL2's localhost relay
  creates — the NetTCPIP provider reports those with a **blank** State, so the State filter drops
  them, even though binding those ports fails with `EADDRINUSE`. On this machine that hid the
  `wslrelay`/`host-switch` listeners (e.g. `53200`), so `scan`/`list`/`doctor`/`guard` under-reported
  what was actually bound. The enumeration now asks for every *listener-shaped* connection (foreign
  endpoint = unspecified address, port 0 — the same locale-proof tell `parseNetstat` uses) and
  confirms the blank-State ones with a **real bind probe**. This is strictly additive: it can only
  add ports that provably fail to bind, so it can never report a phantom or block a free port.
  Two previously-failing `test/smoke.js` assertions now pass (they were failing on `v0.7.0` too).

## [0.7.0] - 2026-08-07

**Enforcement** — the convention now holds from both ends: a repo-side gate that fails before a port
is ever bound, and a runtime watcher that sees unregistered dev servers on this machine. Still
**zero runtime dependencies** (Node built-ins only, ESM, Node >= 18).

> Note: 0.6.0 (`run` wrapper, WSL2-aware reserve, audit trail, PID identity, `renew`, `doctor`,
> negotiation `--wait`, Claude Code enforcement) shipped without a changelog entry; see its commit.

### Added
- **`portbook verify`** (`src/verify.js`) — the repo-side gate, for pre-commit hooks and CI. A project
  declares the ports it binds in **`.portbook.json`** (`{"project":"myapp","ports":[{"port":4000,
  "name":"api"}]}`; plain-array `[4000,4001]` and named-map `{"api":4000}` shorthands both parse, plus
  an optional `"block":"4000-4099"`), and `verify` exits **1** when a declared port isn't reserved, is
  reserved to a *different* project, or when the declared block isn't claimed. `--strict` also fails on
  ports hardcoded in `package.json` scripts that nobody declared (a warning by default). Every failure
  prints the exact remediation command — including `portbook request` rather than "take it" for a port
  another project holds. `--json` for scripting; honours fleet mode.
- **`portbook guard`** (`src/guard.js`) — the runtime watcher: diffs live listeners against
  reservations on an interval (`--interval`), or one sweep with `--once` (exit 1 when anything is
  flagged, for cron/CI). Findings are logged to `~/.portbook/guard.jsonl` (rotated, readable back via
  `readGuardLog`), and a standing alert re-logs at most hourly so a daemon can't spam. Config lives at
  `~/.portbook/config.json` under a `guard` key (`mode`, `intervalSec`, `graceSec`, `devRoots`,
  `exemptPorts`, `exemptProcesses`).
- **`portbook exec`** — an alias of `portbook run`, because both are what people reach for. Same
  reserve → inject `$PORT` → run → release lifecycle; no second implementation.

### Safety model (guard)
- **Alert-only by default.** The guard reports and logs; it touches nothing unless
  `{"guard":{"mode":"enforce"}}` is set in the config file. An unrecognized mode falls back to `alert`.
- **The four-condition rule.** Even armed, a process may be terminated only when **all four** hold:
  it runs as the **current user**, its exe/cwd/command line is **under a configured dev root**
  (default `C:\dev`), it is **not an OS service** (Win32_Service / systemd `system.slice`), and it is
  **not denylisted**. Each condition is **fail-closed** — undeterminable counts as false.
- **The denylist is code, not config** (`DENY_NAMES`): kernel/session/identity processes, the security
  stack, VPN + remote-access daemons, container/VM backends, init systems, and live datastores
  (postgres, mysql, mongo, redis, …), plus anything whose exe sits under a system directory.
  `exemptProcesses` only ever *adds* to it — nothing can subtract.
- **Grace period** (`graceSec`, default 10s) so bind-then-reserve is never punished, and the full check
  is **re-run with a process-start-time comparison immediately before any signal**, so a PID recycled
  between scan and action is never hit.
- **Not a firewall.** No packet filtering, no Windows Filtering Platform, no firewall rules, no driver,
  no service installation — a user-space process reading the same listener table `portbook scan` reads.
  Everything that fails a condition is still *reported* (under `OBSERVED`, with the reason); visibility
  is never what gets traded away.

### Tests
- `test/guard.js` (73 assertions): each of the four conditions failing **alone** blocks action; the
  denylist beating a perfect-looking dev process; config being unable to disarm the denylist;
  dev-root prefix collisions (`C:\development` ≠ `C:\dev`); alert-only default with `terminate()`
  refusing at the action itself, not just the call site; PID-recycle and re-check aborts; grace
  outranking enforce; alert dedupe; the `exec`/`run` alias; and `verify`'s exit codes end to end.

## [0.5.0] - 2026-06-11

Port **negotiation** — when a port you want is held, you ask through the ledger instead of
clobbering — plus a core-wide hardening pass closing all **31 confirmed findings** from a full
adversarial review. Still **zero runtime dependencies** (Node built-ins only, ESM, Node >= 18).

### Added
- **Port requests** (`requestPort`/`inbox`/`outbox`/`resolveRequest` in `src/registry.js`; a new
  `requests[]` array in the registry) — the negotiation layer between agents: ask the holder of a
  port instead of killing its process. CLI: `portbook request --port <p> --from <project>
  [--owner <o>] [--reason "..."]` files the ask, `portbook inbox [--project <p>]` shows the asks
  awaiting *your* answer, `portbook requests --from <project>` is the requester's outbox (verdicts +
  notes), and `portbook grant <id>` / `portbook deny <id>` (each takes `--note "..."`) answer one. A **grant on a
  reservation** releases the holder's claim in the same locked write and leaves the port **promised**
  to the requester — auto-picks skip it and even the ex-holder is refused — until their `reserve`
  consumes the grant; a **grant on a block** leaves the territory intact and issues a one-shot,
  port-specific exemption through that block. Requests are conversation, not state: resolved rows
  age out after ~24 h, unanswered ones after ~7 d, at most 32 pending per requester, and re-filing
  an identical pending ask is idempotent.
- **Negotiation on every surface**: HTTP (`GET /api/requests` with `?project=`/`?from=`/`?machine=`,
  `POST /api/requests`, `POST /api/requests/resolve`), five MCP tools (`request_port`, `inbox`,
  `my_requests`, `grant_request`, `deny_request`), and the fleet client — requests are
  machine-scoped like everything else, so a cubicle/fleet client negotiates over the shared ledger.
- **docs/CUBICLES.md** — the cubicle pattern: running many agents on one machine behind worktree /
  container / VM walls, with the host port space those walls *concentrate* coordinated through one
  shared `portbook serve`, territory blocks per agent, and request/grant instead of process-killing.

### Hardened
All 31 confirmed findings from the adversarial review of the core, across five fronts:
- **Lock integrity** — stale-lock takeover is atomic (tombstone-rename; exactly one breaker wins),
  release is owner-token-checked (a holder can never remove someone else's lock), and holders
  heartbeat during slow work so a live-but-slow holder is never judged stale and stolen from.
- **Ledger durability** — a corrupt registry is **quarantined** (`registry.json.corrupt-<ts>`) and
  the operation aborts loudly instead of silently wiping everyone's reservations; only ENOENT reads
  as a fresh registry; writes fsync before the atomic rename.
- **Machine-scoped truth** — `scan`/`check`/`ecosystem` cross-reference only the local machine's
  rows (a remote fleet hold can't masquerade as a local listener or a releasable ghost); legacy
  machine-less rows collide correctly; `release`/`releaseBlock` selectors AND together instead of
  widening; block claims are race-idempotent.
- **Server security** — CSRF/origin gate on POSTs (cross-origin browser writes are 403),
  constant-time token comparison, a bounded + TTL'd fleet-reports map, and oversized request bodies
  settle with `413` instead of hanging the handler.
- **CLI & parsers** — strict `--ttl`/`--pid`/`--port`/`--count`/`--range` validation (garbage exits 1
  instead of silently becoming a permanent hold), locale-tolerant `netstat`/`lsof`/WSL parsing,
  OS-excluded/privileged ports distinguished from in-use, and fleet multi-port reserve rolls back
  partial commits on failure.

[0.5.0]: https://github.com/theekruger/portbook/releases/tag/v0.5.0

## [0.4.0] - 2026-06-08

Port **territory** — projects can now claim a whole range, not just one port at a time — plus
sharper ergonomics for ports that already exist outside the registry. Still **zero runtime
dependencies** (Node built-ins only, ESM, Node >= 18).

### Added
- **Port-territory blocks** (`reserveBlock`/`releaseBlock`/`listBlocks` in `src/registry.js`) — a
  project claims a contiguous range it owns: `portbook block --project <p> --range <a-b>`. Reserving a
  specific port inside *another* project's block is rejected, and a block that overlaps another
  project's block (or would swallow its existing single-port reservation) is rejected too. Conflicts
  are **per machine**, mirroring reservations. Blocks are **persistent** — they carry no PID or TTL, so
  `gc`/reconciliation never reclaim them; `portbook release --project <p> --blocks` (or `--block <id>`)
  removes one. Surfaced in the fleet server (`GET`/`POST /api/blocks`, `POST /api/blocks/release`) and
  in `GET /api/fleet`.
- **Block-aware auto-pick** — `reserve --count N` (with no explicit `--range`) now draws ports from
  *within* the requesting project's own block(s), and every *other* project's auto-pick is steered
  around them, so adjacent projects stop drifting into each other's range.
- **`adopt` for external ports** — register a port you're **already** running on (a DB, a hand-started
  server) without the usual OS-free check: `portbook adopt <port> --project <name>` (also spelled
  `portbook reserve --port <p> --adopt`). The hold is recorded as `active`. Pairs with `portbook scan`,
  which tags every listener `managed` or **UNMANAGED** so you can find what to adopt.

### Documentation
- **Clarified that reservations are permanent by default** — a plain `reserve` lives until you
  `release` it and is never auto-reclaimed; `--pid` and `--ttl` are what make a hold *ephemeral*
  (auto-freed on process death / expiry). Documented across the README, `AGENTS.md`, and `docs/FLEET.md`
  alongside the new territory model.

[0.4.0]: https://github.com/theekruger/portbook/releases/tag/v0.4.0

## [0.3.0] - 2026-06-08

The first public release. portbook grew from a single-machine reservation file into a full
ecosystem view, editor/agent integrations, and cooperative multi-machine coordination — all with
**zero runtime dependencies** (Node built-ins only, ESM, Node >= 18).

### Added
- **OS-reconciled registry core** (`src/registry.js`) — a lock-guarded JSON registry at
  `~/.portbook/registry.json` (override with `PORTBOOK_DIR`). An atomic `mkdir` lock serializes
  reserve/release/gc across processes; writes are atomic (temp + rename); stale locks self-reclaim.
  `reserve` verifies a port is genuinely free at the OS level before granting; `gc` (and every
  `reserve`) reclaims holds whose PID is dead or whose TTL has expired. Each entry records
  who/why/PID/TTL plus the owning `machine`.
- **Ecosystem view** (`src/environments.js`) — `portbook env` cross-references host listeners with the
  containers running under Docker / Rancher / nerdctl / Podman (each host port labeled with the
  container that owns it) and detects WSL distros. Best-effort and guarded — a missing runtime just
  yields an empty list.
- **Zero-dependency web dashboard** (`src/server.js` + `public/index.html`) — `portbook serve` puts the
  live picture in the browser using Node's built-in `http` and one self-contained vanilla-JS page (no
  framework, no build step, no external assets).
- **MCP server** (`src/mcp.js`) — `portbook mcp` speaks JSON-RPC over stdio and exposes
  `reserve`/`release`/`list`/`check`/`scan`/`ecosystem`/`gc` as tools for AI agent harnesses.
- **Editor & harness integrations** — MCP config for Claude Code / Codex / Cursor / Windsurf / Hermes,
  a buildless VS Code extension (status bar + live Ports view), Zed task recipes, and JetBrains
  External Tools entries (see `integrations/`).
- **Fleet mode** (`src/client.js`) — set `PORTBOOK_SERVER=http://<host>:7800` and a machine's
  `reserve`/`release`/`list`/`check`/`gc` coordinate against a shared `portbook serve` authority
  instead of its local file. Conflicts are **per-machine** (two machines can both use `5000`).
  `portbook report` pushes a machine's ecosystem up; `portbook fleet` shows who's on what, everywhere.
  Unset the env var and it's fully local again. `PORTBOOK_MACHINE` overrides the reported machine name.
- **Optional token auth** — set `PORTBOOK_TOKEN` when running `portbook serve` and the data API
  (`/api/*`) is gated behind `Authorization: Bearer <token>` (401 without it). Clients send it
  automatically from their environment; the browser dashboard prompts for it once.
- **CLI** (`bin/portbook.js`) — `reserve`/`release`/`list`/`scan`/`env`/`serve`/`mcp`/`check`/`gc`/
  `fleet`/`report`/`import`/`where`, with `--json` on the read commands for scripting. `import` migrates
  a machine's local reservations into the fleet server (skipping any already present).

[0.3.0]: https://github.com/theekruger/portbook/releases/tag/v0.3.0
