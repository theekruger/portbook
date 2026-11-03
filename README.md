# portbook

[![CI](https://github.com/theekruger/portbook/actions/workflows/test.yml/badge.svg)](https://github.com/theekruger/portbook/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)

A tiny, **machine-wide port reservation registry** so multiple dev servers — and multiple AI coding agents working in parallel — stop colliding on the same ports.

> Built after an agent shuffled ports and silently killed another project's running servers. portbook is the shared source of truth that prevents that.

## Why
When several projects and several agents run servers on one machine, they grab ports ad-hoc and clobber each other. portbook makes every project/agent **reserve a port before binding** and **release it on exit**, against one shared registry. It also reconciles against the real OS state, so it reflects reality — not just bookkeeping.

## Install
```bash
npm install -g portbook        # zero dependencies; Node >= 18
```
Or from source:
```bash
git clone https://github.com/theekruger/portbook && cd portbook
npm link        # same thing, your checkout on PATH
```

## Use
```bash
portbook run --project webapp -- npm run dev # ONE command: reserve → $PORT → run → release on exit
portbook reserve --project webapp --port 4100 --purpose "api origin" --owner claude
portbook reserve --project api --count 1 --range 4200-4299   # auto-pick a free one
portbook block --project api --range 4200-4299               # claim a range as your territory
portbook adopt 5432 --project db --purpose "postgres"        # register a port you already run on
portbook check 4100
portbook list                                # reserved ports + live BOUND state (yes/no/stale)
portbook scan --range 4000-9000              # what's ACTUALLY listening; flags unmanaged ports
portbook log                                 # audit trail: who reserved/released/reclaimed what, when
portbook doctor                              # health report — nonzero exit on problems (CI-friendly)
portbook env                                 # full ecosystem: host ports + containers + WSL
portbook serve --open                        # live web dashboard at http://localhost:7800
portbook renew --project api --ttl 3600      # extend a TTL hold in place
portbook release --project api
portbook gc                                  # reclaim dead-PID / expired / PID-reused holds
portbook where                               # registry file path
```
`reserve` prints the granted port(s) to stdout, so scripts can capture them:
```bash
PORT=$(portbook reserve --project foo --count 1)
```
Add `--json` to `reserve` and `list` for machine-readable output (`check` is always JSON), so agents
and scripts can introspect without scraping columns:
```bash
portbook list --json | jq '.[] | select(.bound==false)'   # reserved but not actually running
```

`list` reflects reality, not just bookkeeping: **BOUND** reads the OS's own listener table, so a
service bound only to a specific interface (e.g. a Tailscale IP) still shows `yes`. `scan` goes
further and shows *everything* listening on the machine — including ports **not** in portbook — so
you can see your whole port picture at a glance and spot collisions before they happen.

> **Reservations are permanent by default.** A plain `reserve` lives until you `release` it — it is
> *never* auto-reclaimed. What makes a hold *ephemeral* (auto-freed by `gc` / the next `reserve`) is
> attaching a lifetime: `--pid <serverPid>` frees it when that process dies, and `--ttl <seconds>`
> frees it when the clock runs out (`portbook renew --ttl <s>` extends a TTL hold that's still
> needed, in place — no release/re-reserve race). A reservation with **neither** a PID nor a TTL is
> permanent — use that for a project's long-lived origins, and a PID/TTL for throwaway or
> agent-spawned servers so a crash can't leak the port. PID holds record the process's *start time*
> too, so a recycled PID number can't quietly impersonate a dead server (`gc` unmasks it).

### One command: `portbook run`
The reserve → bind → release discipline only works if everyone follows every step — so `run` collapses
the whole lifecycle into one step that can't be half-followed:

```bash
portbook run --project webapp -- npm run dev        # picks a free port, runs with PORT=<it>
portbook run --project api --port 4100 -- ./serve --port {port}   # {port} substitutes in argv too
```

It reserves a port (auto-picked, or `--port`/`--range` yours), exports it as `$PORT` (rename with
`--env`, plus `PORTBOOK_PORT`/`PORTBOOK_PROJECT` always), runs your command with stdio passed
through, and **releases the hold when the command exits** — Ctrl-C, crash, or clean exit. The hold
carries the wrapper's own PID, so even a hard-killed wrapper can't leak the port past the next
`gc`/`reserve`. Exit code passes through, so scripts and CI wrap cleanly.

## Port territory (blocks)
Reserving one port at a time works, but for a project with several long-lived services it's cleaner
to claim a whole **range as territory** up front, then let portbook hand out ports inside it:

```bash
portbook block --project api --range 4200-4299    # claim 4200–4299 for "api"
portbook reserve --project api --count 1          # auto-picks INSIDE 4200–4299 (its own block)
portbook reserve --project web --count 1          # some OTHER project auto-picks AROUND that block
```

A block does two things, both per-project and **per machine**:

- **It's fenced off from everyone else.** Trying to grab a specific port inside another project's
  block fails loudly: `portbook reserve --project web --port 4250` → rejected because `4250` is inside
  `"api"`'s reserved block. Claiming a range that **overlaps** another project's block — or that would
  swallow another project's existing single-port reservation — is rejected the same way.
- **It steers your own auto-picks home.** When a project owns a block, its own `reserve --count N`
  (with no explicit `--range`) draws ports **from within that block** instead of the default
  `4000–4999`. Any *other* project's auto-pick skips over your block entirely. So two projects with
  adjacent blocks never drift into each other's range.

Blocks are **persistent** — they have no PID or TTL, so `gc` and reconciliation never reclaim them;
release one explicitly with `portbook release --project api --blocks` (or `--block <id>`). List them
with `portbook blocks` (add `--json` for scripts; `portbook block --project api` for one project's) —
`portbook list --json` stays a plain array of reservations, so claiming territory never changes the
shape your scripts parse. Your own project's block
never blocks *you* — overlapping or reserving inside your own territory is always fine; that's the
whole point of claiming it.

### Negotiation (requests)
When a port you want is already **held** — reserved by another project, or inside its block — don't
kill the process or steal the claim: **ask through the ledger**.

```bash
portbook request --port 5173 --from webapp --reason "vite default"   # file the ask
portbook inbox --project api                 # the HOLDER: pending asks against your ports
portbook grant <id> --note "all yours"       # …or: portbook deny <id> --note "still using it"
portbook requests --from webapp              # the REQUESTER: poll your filings for the verdict
portbook request --port 5173 --from webapp --wait --timeout 300      # …or don't poll: BLOCK for the
                                             # verdict; a grant is claimed automatically and the port
                                             # printed (exit 1 on deny/timeout, with the holder's note)
```

A **grant** releases the holder's reservation in the same locked write and holds the port for the
requester until they `reserve` it; if the port was only block-territory, the grant is a one-shot
exemption through that block instead (the territory survives). A **deny** leaves the verdict + note
in the requester's outbox. Resolved requests age out after ~a day, unanswered ones after ~a week.
So a pending ask can't rot unseen, `portbook list` nags the holder — a `• N pending port request(s)`
line under the table — right where they already look.
The same verbs exist as MCP tools and HTTP routes ([docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)) —
and they're the conflict-resolution half of the **cubicle pattern** for running many agents on one
machine: **[docs/CUBICLES.md](docs/CUBICLES.md)**.

### Adopting an existing port
Sometimes a port is already in use by something portbook didn't reserve — a database, a system
daemon, a server you started by hand. Two commands handle that:

- **`portbook scan`** is how you *find* them: it lists every listener on the machine and tags each one
  `managed` (in portbook) or **UNMANAGED** (listening but unreserved) so you can triage what's running
  outside the registry.
- **`portbook adopt <port> --project <name> [--purpose "..."]`** is how you *claim* one: it registers
  a port you're **already** running on, skipping the normal "is this port free?" check (a plain
  `reserve --port` on an occupied port fails on purpose). The hold is recorded as `active` and, like
  any reservation, is permanent until you `release` it. (`portbook reserve --port <p> --adopt` is the
  same operation spelled as a flag.)

### Audit trail (`portbook log`)
portbook was born from "an agent silently killed another project's servers" — and the registry's
current-state snapshot can't answer *who freed this port and when*. The audit trail can: every
mutation (reserve, release, renew, gc **with the reason** — TTL expired, dead PID, PID reused —
block claims, request/grant/deny, expose) is appended to `~/.portbook/events.jsonl` in the same
locked write that performs it.

```bash
portbook log                          # the trail, oldest → newest
portbook log --port 5173              # everything that ever touched one port
portbook log --project api --op gc    # filters AND; --limit caps; --json for scripts
```

Logging is strictly best-effort (an events hiccup never fails the operation it describes) and the
file rotates at ~1 MiB with one kept generation, so it can't grow unbounded.

### Health check (`portbook doctor`)
One command, one exit code to gate CI or a shell prompt on:

```bash
portbook doctor          # exit 0 = healthy; exit 1 = problems (listed loudly)
```

**Problems** (nonzero exit): an unreserved process listening inside another project's block
territory; an unreachable fleet server; tailscale-origin collisions/drift (dual-claimed HTTPS ports,
serve targets that moved, origins fronting ports the project doesn't hold) and untracked serve
mappings. **Notes** (informational): stale holds `gc` will reclaim, ghosts (reserved, nothing
listening), and ports listening inside WSL that overlap reservations.

### Enforcement (`portbook verify` + `portbook guard`)
A convention only works if breaking it is *harder* than following it. Two commands close that gap
from both ends — one at commit time in the app's repo, one at runtime on the machine.

**`portbook verify` — the repo-side gate.** A project declares the ports it binds in `.portbook.json`:

```json
{ "project": "myapp", "ports": [{ "port": 4000, "name": "api" }, { "port": 4001, "name": "web" }] }
```

```bash
portbook verify --strict     # exit 0 = every declared port is reserved to this project; exit 1 = not
```

It fails when a declared port isn't reserved, when it's held by *another* project (and tells you to
`request` it rather than take it), and — under `--strict` — when a `package.json` script hardcodes a
port nobody declared. Every failure prints the exact command that fixes it. Wire it into
`.git/hooks/pre-commit` or CI and an app that ignores the convention can't be pushed.

**`portbook guard` — the runtime watcher.** Diffs live listeners against reservations and reports
every unregistered one, with the reason it is or isn't actionable:

```bash
portbook guard --once        # one sweep; exit 1 if anything is flagged (cron/CI friendly)
portbook guard               # watch on an interval
```

**Alert-only by default — it reports and logs (`~/.portbook/guard.jsonl`) and touches nothing.**
Termination is opt-in (`{"guard":{"mode":"enforce"}}` in `~/.portbook/config.json`), and even armed it
may only ever act on a process satisfying **all four** conditions: runs as **you**, lives **under a
configured dev root** (default `C:\dev`), is **not an OS service**, and is **not on the hard-coded
denylist** (kernel/session/identity processes, the security stack, VPN and remote-access daemons,
container/VM backends, init systems, and live datastores like postgres/mysql/mongo/redis — that list
is *code, not config*, and config can only add to it). Every condition is fail-closed: undeterminable
means untouchable. A grace period spares just-started processes (bind-then-reserve is a legal race),
and the check is re-run with a process-start-time comparison immediately before any signal so a
recycled PID is never hit. Anything that fails a condition is still listed, under `OBSERVED`, with
the reason — that list is most of the value even if you never arm enforcement.

> **This is not a firewall.** No packet filtering, no Windows Filtering Platform, no firewall rules,
> no driver, no service install. It's a user-space process reading the same listener table
> `portbook scan` reads. It can't block traffic and isn't a control for untrusted input — its entire
> scope is your own dev workloads on your own machine.

### Tailnet staging origins (`portbook expose`)
Serving an app to your tailnet with `tailscale serve` has the same collision problem ports do — one
MagicDNS host, many apps, and service workers/PWAs are origin-scoped — so portbook manages those
origins like ports:

```bash
portbook expose --project webapp --port 5180   # reserve :5180 + serve it → prints https://<host>:8443
portbook origins                               # every tracked origin, checked against live serve state
portbook release --project webapp              # tears the serve mapping down with the reservation
```

`expose` reserves the local port, picks (or takes via `--https`) a dedicated tailscale HTTPS port,
runs `tailscale serve`, and records the public origin — idempotent, so re-running keeps the same
URL. `doctor` reconciles the records against live serve state.

### Ecosystem view & dashboard
`portbook env` widens the lens to your whole machine: host listeners **plus** the containers running
under Docker / Rancher / nerdctl — each host port labeled with the container that owns it (e.g.
`6379 → alkahest-redis`) — plus detected WSL distros. `portbook serve` puts the same picture in a
**zero-dependency live web dashboard** (Node's built-in `http` + one static HTML page — no framework,
no build step). It's also the server the [fleet design](docs/FLEET.md) builds on: bind it to a
Tailscale IP (`--bind`) and the very same process becomes the shared registry for every machine.

> Sub-environments come in two kinds. **Containers** are discoverable from the host (we read each
> one's published port map). **VMs / other machines / inside-WSL** are not — the model for those is a
> tiny portbook reporter running *inside* each, reporting up to `portbook serve`. See
> [docs/FLEET.md](docs/FLEET.md).

### The machine coordinator

`portbook env` shows what is *running*. `portbook machine` shows what the **runtime underneath it**
is actually doing — and answers the questions that block work on a container/VM dev box:

```console
$ portbook machine
machine: win32    target distro: rancher-desktop

WSL DISTROS:
  Ubuntu                   ready                      v2  (default)
  rancher-desktop          ready                      v2

CONTAINERD:
  /var/run/docker/containerd/containerd.sock       LIVE   server v2.3.2 · client v2.2.2
  use it:  nerdctl --address /var/run/docker/containerd/containerd.sock <cmd>

BUILDKIT:
  container e4f16accc3a7                           LIVE   namespace moby  (no host socket)

KUBERNETES:
  context default · 8 namespace(s): buildx, cert-manager, default, foodie, ...
```

- **The live containerd socket.** The path *moves* (Docker-managed vs k3s-managed vs plain), and a
  tool's default socket is frequently wrong — `nerdctl` on this box points at
  `/run/k3s/containerd/containerd.sock`, which doesn't exist, while the live one is
  `/var/run/docker/containerd/containerd.sock`. The coordinator probes the candidates and keeps the
  first that **answers**, then hands you the exact `--address` to use.
- **Readiness, not just "Running".** A WSL distro can be running and still not answer. The `ready`
  column is a measurement.
- **buildkitd in two shapes** — a standalone daemon with a host socket, or a container-managed
  builder with **no host socket at all**. `portbook buildkit start` will never start a second
  daemon on a path a live one owns (that shadows the first one's listener and breaks it).
- **`portbook build`** serializes image builds across projects, so contention stops looking like
  random failures.
- **`portbook rollout`** plans an image → k3s rollout (dry run by default; `--apply` to change the
  cluster).

Full guide: **[docs/MACHINE.md](docs/MACHINE.md)**.

## How it works
- **Storage:** one JSON at `~/.portbook/registry.json` (override with `PORTBOOK_DIR`). Each entry records who/why/PID/TTL plus the `machine` (hostname) that holds it; every mutation is also appended to `events.jsonl` (the audit trail).
- **Concurrency-safe:** an atomic `mkdir` lock serializes reserve/release across processes. The holder stamps the lock with an owner token and heartbeats it while it works, so releases only ever remove the holder's own lock — and a crashed holder's lock (no heartbeat for >15s) is taken over atomically by exactly one waiter. Writes are atomic (temp + rename).
- **OS-reconciled:** `reserve` verifies a port is genuinely free at the OS level before granting — including ports listening **inside running WSL distros** (WSL2 shares the host's effective localhost namespace, and the host's own bind test can succeed on a port a distro is serving, silently shadowing it; skip the probe with `PORTBOOK_NO_WSL=1`). `list`/`scan` read the live listener table to show what's truly bound (`scan` folds in-WSL listeners in, labeled `wsl:<distro>`); `gc` (and every `reserve`) reclaims reservations whose PID is dead, whose TTL expired — or whose PID number was recycled by an unrelated process (holds record the PID's *start time*, so a reused number can't impersonate a dead server). `list`/`scan` never mutate — only `reserve`/`release`/`renew`/`gc` do.

## For AI agents
See **[AGENTS.md](./AGENTS.md)** — the one rule that makes this work: *never hardcode a port; reserve first, release on stop* (or just `portbook run` and get all of it in one command). `portbook init` prints the drop-in convention block for a project's `CLAUDE.md` / `AGENTS.md` (`--write` appends it for you). For Claude Code, the [PreToolUse hook](integrations/claude-code/) turns the convention into actual **enforcement** — commands that would kill or bind another project's reserved port are denied with the correct next step in the reason.
Running a whole fleet of agents in parallel on one machine (worktrees / containers / VMs)? The
cubicle pattern — isolation walls plus a shared port ledger — is in **[docs/CUBICLES.md](docs/CUBICLES.md)**.

## Integrations
Drive portbook from the tools you already use — all thin clients over the same zero-dependency core.
Full guide: **[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)**.

- **AI agent harnesses** (Claude Code, Codex, Cursor, Windsurf, Hermes) — the **MCP server**: `portbook mcp`
  speaks JSON-RPC over stdio and exposes `reserve`/`release`/`renew`/`list`/`check`/`scan`/`ecosystem`/`gc`/`log` —
  plus the block-territory tools `reserve_block`/`list_blocks`/`release_block` and the negotiation
  tools `request_port`/`inbox`/`my_requests`/`grant_request`/`deny_request` — as tools, and the
  **read-only machine-coordinator** tools `machine`/`wsl_list`/`buildkit_status`/`images`/`build_lock`.
  Config + per-client setup in [integrations/mcp/](integrations/mcp/) (e.g. `claude mcp add portbook -- portbook mcp`).
- **Claude Code enforcement** — a zero-dependency **PreToolUse hook** that denies Bash commands which
  would kill or bind a port another project reserved (and, in strict mode, any unreserved bind):
  [integrations/claude-code/](integrations/claude-code/).
- **VS Code / Cursor / Windsurf / VSCodium** — a thin, buildless extension (status bar + live Ports
  view), published as `portbook.portbook` on both the
  [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=portbook.portbook) and
  [Open VSX](https://open-vsx.org/extension/portbook/portbook): [integrations/vscode/](integrations/vscode/).
- **Zed** — task recipes that call the CLI: [integrations/zed/](integrations/zed/).
- **JetBrains** (IntelliJ/PyCharm/WebStorm/…) — External Tools entries: [integrations/jetbrains/](integrations/jetbrains/).
- **Anything else** — the HTTP API (`portbook serve`) + the `--json` CLI.

## Programmatic use
```js
import { reserve, release, check, list, annotate, scan } from "portbook";
import { ecosystem } from "portbook/environments";
const [{ port }] = await reserve({ project: "myapp", count: 1, owner: "agent", pid: process.pid });
const live = await annotate(list());      // reserved ports + { bound, stale } from live OS state
const { unmanaged, ghosts } = await scan(); // listening-but-unreserved / reserved-but-not-listening
const eco = await ecosystem();              // host + containers + WSL, all cross-referenced
```

## Fleet mode (multiple machines)
Set `PORTBOOK_SERVER=http://<host>:7800` and every ledger command — `reserve`/`release`/`list`/`check`/`gc`,
`block`/`blocks`, and the `request`/`inbox`/`requests`/`grant`/`deny` flow — coordinates against
that shared `portbook serve` authority instead of the local file — so every machine
shares one registry. Conflicts are **per-machine** (two machines can both use `5000`). `portbook report`
pushes a machine's ecosystem up; `portbook fleet` shows who's on what, everywhere; `portbook import`
migrates a machine's existing local reservations into the shared server (skipping any already present),
so you can adopt fleet mode without re-reserving by hand. Unset the env var and it's fully local again.
Run the server bound to a Tailscale IP and only your tailnet can reach it.
Details + the "reporter inside a VM" model: **[docs/FLEET.md](docs/FLEET.md)**.

## Limitations
Worth knowing before you lean on it:

- **It's a cooperative convention, not OS enforcement.** portbook coordinates well-behaved servers and
  agents; it does **not** stop a process from binding a free port it never reserved — the OS still
  hands any port to anyone who asks. The value comes entirely from *everyone* on a machine actually
  reserving first. Four things narrow the gap: `portbook run` makes compliance a single command, the
  [Claude Code hook](integrations/claude-code/) blocks non-compliant commands *inside that harness*,
  `portbook verify` fails a repo's own pre-commit/CI when it binds ports it never declared, and
  `portbook guard` reports (or, opt-in, terminates) unregistered dev listeners at runtime. None of
  that is OS-level: a tool that hardcodes `3000` outside every harness can still bind it, and the
  guard deliberately cannot touch anything that isn't a provable dev workload of yours. Treat
  `list`/`scan` as the shared map, not a lock.
- **WSL2 shares the host's localhost — handled, with edges.** A server inside a WSL2 distro is
  reachable (and collidable) on the Windows host's `127.0.0.1`, so `reserve` treats ports listening
  inside **running** distros as taken and `scan`/`doctor` surface them (`wsl:<distro>`). Edges: a
  **stopped** distro is never probed (probing would boot it), in-distro listeners bound only to the
  distro's own loopback are counted as taken even though some WSL configs don't forward them
  (portbook errs toward safety), and the probe adds a moment to `reserve` on Windows — set
  `PORTBOOK_NO_WSL=1` to skip it entirely.
- **OS & container detection is best-effort.** Liveness and ecosystem views shell out to the tools you
  already have (`ss`/`lsof`/PowerShell/`netstat` for listeners; `docker`/`nerdctl`/`podman` and `wsl`
  for sub-environments). Output formats vary by version and platform, and a tool that's absent, slow,
  or behind a permission prompt simply reports nothing — these enumerations are guarded so they never
  throw, but that means they can also under-report. The **registry** is always authoritative; the live
  BOUND/scan columns are a best-effort overlay on top of it.
- **Fleet mode is cooperative-trust.** The shared server believes the `machine` name and OS-free check
  each client sends — it cannot verify another machine's identity or actually see inside its OS. So run
  `portbook serve` on a **private** network only (e.g. a Tailscale IP via `--bind`), set
  `PORTBOOK_TOKEN` for defense in depth, and never expose it to the public internet. It's the trust
  model of any internal dev service, not an authenticated multi-tenant API.
- **It's a young project.** The core is exercised by a test suite in CI across Linux, macOS, and
  Windows, but it hasn't been battle-tested across a wide range of real-world setups yet. Edge cases in
  shell output, container runtimes, and odd network stacks are exactly where bugs will hide — if you
  hit one, please [open an issue](https://github.com/theekruger/portbook/issues).

## Roadmap
- **OSS core (this) — free, forever:** the CLI + library + dashboard + MCP/editor integrations + the
  self-hostable fleet shared-registry core. Complete, not crippleware.
- **Optional managed hosting (later):** for people who'd rather not self-host the fleet server —
  zero-setup sync, encrypted backups, and an end-to-end-encrypted tier. Open-core done honestly: any
  paid layer is for *operations*, never features; self-hosting stays free and complete.

## Support
If portbook saves you from a port collision or two, you can support its development:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-%E2%9D%A4-db61a2?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/theekruger)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-%E2%98%95-ffdd00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/theekruger)

It stays **zero-dependency, cross-platform, and free** either way — sponsorships just help keep it
maintained. Thank you! ☕
