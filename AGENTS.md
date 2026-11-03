# Port convention for agents (portbook)

If you (an AI agent or a script) start a server/process that binds a TCP port on this machine, you
MUST coordinate through **portbook** so you don't collide with other agents or projects. This is the
rule that prevents incidents like one agent silently killing another project's running servers.

## The rule
1. **Reserve before you bind.** The easiest way is the one-command wrapper — reserve, inject,
   release on exit, all handled (the port arrives as `$PORT`; `{port}` in the command substitutes):
   ```bash
   portbook run --project <project> --owner <agent> -- npm run dev
   ```
   Or reserve explicitly, then bind that exact port — never hardcode a port without reserving first:
   ```bash
   PORT=$(portbook reserve --project <project> --count 1 --owner <agent> --purpose "<what>")
   # ...start your server on $PORT...
   ```
   Or claim a specific port (fails loudly if it's taken):
   ```bash
   portbook reserve --project <project> --port 4100 --owner <agent> --purpose "<what>"
   ```
2. **A reservation is permanent by default** — it lives until you `release` it. Make it *ephemeral*
   so a crash can't leak the port: pass `--pid <serverPid>` (auto-freed when that process dies) or
   `--ttl <seconds>` (auto-freed when it expires; extend a hold you still need with
   `portbook renew --project <project> --ttl <seconds>`). Plain holds with neither are for a
   project's long-lived origins; agent-spawned/throwaway servers should always carry a PID or TTL
   (`portbook run` handles this for you).
3. **Claim your range as territory** if your project runs several long-lived servers: once with
   `portbook block --project <project> --range <a-b>`. After that, your `reserve --count N` auto-picks
   *inside* that range, everyone else is steered around it, and grabbing a port inside it fails loudly
   for other projects. Record your block under "Known reserved blocks" below. Adopt a port you already
   run on (a DB, an existing server) with `portbook adopt <port> --project <project>`.
4. **Release on stop.** `portbook release --project <project>` (or `--port <p>`).
5. **Before touching a port you didn't reserve,** run `portbook check <port>` and `portbook list`
   (the **BOUND** column shows what's actually listening right now). `portbook scan` shows *every*
   listening port on the machine — including ones nobody reserved (tagged **UNMANAGED**) — and
   `portbook env` widens that to the whole ecosystem (host ports labeled with their owning
   **container**, plus WSL distros), so use them to find collisions and unmanaged services; `adopt`
   one to bring it into the registry. If you see stale entries, `portbook gc` reclaims dead/expired
   ones. `portbook serve` opens a live web dashboard of all of the above.
6. **Never free a port by killing what's on it.** If a port you need is HELD by another project
   (reserved, or inside its block), do not kill its process and do not grab the port — **ask**:
   ```bash
   portbook request --port <p> --from <your-project> --reason "<why you need it>"
   ```
   Add `--wait [--timeout <sec>]` to block for the verdict: a **grant** is claimed automatically and
   the port prints on stdout; a **deny**/timeout exits 1 with the holder's note. Without `--wait`,
   poll `portbook requests --from <your-project>` and proceed only when the verdict is **granted** —
   the port is then held for you; claim it with a normal `reserve`. A **denied** verdict (read the
   holder's note) means pick another port. The flip side: when you hold contested ports, answer asks —
   `portbook list` nags when your inbox has any; check `portbook inbox --project <your-project>` at
   natural pauses and answer each with `portbook grant <id>` or `portbook deny <id> [--note "..."]`.
7. **Scripting?** Add `--json` to `reserve`/`list`/`inbox`/`requests`/`log` (and `check` is always
   JSON) so you can parse the result instead of scraping columns — e.g. `portbook list --json` gives
   each port's `bound`/`stale` state.
8. **When something looks wrong,** `portbook doctor` is the one-shot health check (nonzero exit on
   real problems: block intrusions, origin collisions, an unreachable fleet server) and
   `portbook log` is the audit trail — who reserved/released/reclaimed which port, when, and why
   (`--port <p>` for one port's history). Check the trail before assuming another agent misbehaved.
   To drop this convention into a new project: `portbook init --write`.
9. **Declare your project's ports in `.portbook.json`,** and gate on it. The declaration is what turns
   "please reserve your ports" into something a repo can actually enforce on itself:
   ```json
   { "project": "myapp", "block": "4000-4099",
     "ports": [{ "port": 4000, "name": "api" }, { "port": 4001, "name": "web" }] }
   ```
   `portbook verify` exits nonzero unless every declared port is reserved **to that project** — wire
   it into the repo's pre-commit hook or CI (see "Enforcement" below) so a server that ignores the
   convention fails before it is ever pushed, let alone bound.
10. **Before you touch a container runtime, ask the machine.** On a box that runs WSL, Rancher
   Desktop, or k3s, the container tools' default socket is often wrong, and a distro can be
   "running" without being usable. One command answers all of it:
   ```bash
   portbook machine
   ```
   It reports the WSL distros and whether each actually **responds**, the **live** containerd
   socket (the one to pass to `nerdctl --address`), buildkitd's health and its owner, and the
   Kubernetes context. **Use the socket it prints — never guess one.** (The path moves: a
   Docker-managed containerd is at `/var/run/docker/containerd/containerd.sock`, a k3s-managed one
   at `/run/k3s/containerd/containerd.sock`, and a tool's default is often the wrong one of the
   two.)
11. **Never start a second daemon on a socket another one owns.** `portbook buildkit start`
   enforces this: it reports an already-running buildkitd and leaves it alone, and it refuses to
   start a rival on a path a live daemon already binds. That shadowing breaks the first daemon in
   a way that looks like "buildkit is broken".

## Container builds

Image builds contend for the same buildkitd and the same content store. Two projects building at
once on one machine produce failures that look random — "build killed", "no space left on device",
"context deadline exceeded" — rather than like contention. **Serialize them:**

```bash
portbook build --project <name> --owner <agent> -- nerdctl build -t <image>:<tag> .
```

The lock records who holds it and until when. It is released even when the build fails, and a
crashed build's lock is reclaimed automatically — it can never wedge the machine. See
[docs/MACHINE.md](docs/MACHINE.md).

## Enforcement — `guard` (runtime) and `verify` (repo)

The convention above is a rule; these two commands are what make it hold when nobody's reading.

**`portbook verify`** — the repo-side gate. Compares `.portbook.json` against the registry and exits
1 when a declared port isn't reserved, is held by another project, or when a `package.json` script
hardcodes a port nobody declared (`--strict` promotes that last one from warning to failure). No
privileges, no daemon, no OS access — it just fails your commit. Drop this in `.git/hooks/pre-commit`
or a CI step:
```bash
portbook verify --strict || exit 1
```

**`portbook guard`** — the runtime watcher. Diffs live listeners against reservations on an interval
and reports every unregistered one. `--once` makes it a cron/CI sweep (exit 1 when there are alerts);
findings land in `~/.portbook/guard.jsonl`.

### What the guard may act on — the four-condition rule

**The default mode is `alert`: the guard reports and logs, and touches nothing.** Termination is
opt-in via `~/.portbook/config.json`:
```json
{ "guard": { "mode": "enforce", "devRoots": ["C:\\dev"], "graceSec": 10,
             "exemptPorts": [], "exemptProcesses": [] } }
```
Even then, a process may be terminated only when **all four** of these hold — not any, all:

1. **`ownedByUser`** — it runs as the current user. Never another account, never SYSTEM.
2. **`underDevRoot`** — its exe, cwd, or command line is under a configured dev root (default `C:\dev`).
3. **`notService`** — it is not a registered OS service (Win32_Service / a systemd `system.slice` unit).
4. **`notDenylisted`** — its name isn't on the hard-coded system denylist and its exe isn't under a
   system directory. **The denylist is code, not config** — kernel/session/identity processes, the
   security stack, VPN/remote-access daemons, container and VM backends, init systems, and live
   datastores (postgres, mysql, mongo, redis, …) can never be aimed at, whatever a config file says.
   `exemptProcesses` only ever *adds* to it.

Every condition is **fail-closed**: if it can't be determined (no tooling, no permission, unknown
platform), it counts as *false* and the process is untouchable. A **grace period** (`graceSec`,
default 10s) means a just-started process is never flagged — bind-then-reserve is a legal race. And
before any signal the guard **re-runs the whole check and compares the process start time**, so a PID
recycled between scan and action is never hit. Anything failing a condition is still *reported*, under
`OBSERVED`, with the reason — visibility is never the thing that gets traded away.

### What this is NOT

**This is not a firewall.** There is no packet filtering, no Windows Filtering Platform, no firewall
rule manipulation, no driver, no kernel component, and no service installation. The guard is an
ordinary user-space process reading the same listener table `portbook scan` already reads. It cannot
block traffic, cannot protect the machine from anything remote, and is not a security control for
untrusted input. Its whole scope is *your own dev workloads on your own machine*, and its only teeth
are an opt-in, four-gated, logged termination of a process you started.

## Known reserved blocks (do not bind these unless they're yours)
List your project's long-lived ports — or the **range** it owns — here as you adopt them. Prefer
claiming the range as a portbook *block* (`portbook block --project <p> --range <a-b>`) so the
registry enforces it, then note it here for humans. For example:
- **myapp** → block `4000-4099` (api / web / admin origins). The live source of truth is always
  `portbook list` / `portbook blocks`.

## Why
One machine, many agents. Without a shared registry, every server is a guess. portbook turns "what
port is free?" into a single, OS-reconciled answer that every agent shares.
