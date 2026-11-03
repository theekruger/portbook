# The machine coordinator

`portbook` started as a **port** registry. This document covers the layer underneath it: the
**machine / VM / WSL** runtime that decides whether a port can exist at all.

Everything here is read-mostly, best-effort, dependency-free, and **Windows-first** (WSL is the
boundary). On a non-Windows host every probe returns empty and nothing throws.

---

## Why this exists

On a dev box that runs containers and VMs, the questions that block work are rarely "is port 4100
free?" — they are:

- **Which WSL distro is actually usable?** `wsl -l -v` says "Running" the moment the VM starts,
  long before the distro's init, mounts, or PATH are ready. A distro that says "Running" and then
  times out is a different problem from one that says "Stopped", and the two need opposite
  responses.
- **Where is the live containerd socket?** The path **moves**. Docker-managed containerd lives at
  `/var/run/docker/containerd/containerd.sock`; k3s-managed at `/run/k3s/containerd/containerd.sock`;
  plain containerd at `/run/containerd/containerd.sock`. A tool's *default* socket is frequently
  wrong, and the failure is a confusing `cannot access socket` error:

  ```
  $ nerdctl ps
  level=fatal msg="cannot access containerd socket \"/run/k3s/containerd/containerd.sock\"
  (hint: try running with `--address /var/run/docker/containerd/containerd.sock` ...)"
  ```

  Every agent rediscovers this. `portbook machine` just tells you the answer.
- **Is buildkitd healthy — and which buildkitd?** There are two shapes, and confusing them is the
  source of most "buildkit is broken" reports (see below).
- **Who is building right now?** Two projects building at once contend for the same buildkitd and
  the same content store, and the resulting failures look random rather than like contention.

---

## `portbook machine` — the whole picture

```console
$ portbook machine
machine: win32    target distro: rancher-desktop

WSL DISTROS:
  Ubuntu                   ready                      v2  (default)
  rancher-desktop-data     stopped                    v2
  rancher-desktop          ready                      v2

CONTAINERD:
  /var/run/docker/containerd/containerd.sock       LIVE   server v2.3.2 · client v2.2.2
  use it:  nerdctl --address /var/run/docker/containerd/containerd.sock <cmd>

BUILDKIT:
  container e4f16accc3a7                           LIVE   namespace moby  (no host socket)

KUBERNETES:
  context default · 8 namespace(s): buildx, cert-manager, default, foodie, ...
```

`--json` for scripting. `--distro <name>` to target a specific distro.

**The `READY` column is a measurement, not a claim.** A distro is probed only if it is *already
running* — probing a stopped distro would boot it, a slow side effect an innocent `portbook
machine` must never trigger.

**The `CONTAINERD` block is the canonicalization step.** It probes each candidate socket and keeps
the first one that **answers**, not merely the first that exists: a stale socket file outlives a
crashed daemon, and a client talking to it fails in a confusing way.

---

## WSL distro lifecycle

```bash
portbook wsl list                    # the distro table + readiness verdict
portbook wsl start rancher-desktop   # boot one distro
portbook wsl stop  rancher-desktop   # --terminate ONE distro (the others stay up)
```

`stop` uses `wsl --terminate <distro>`, which frees that distro's memory without tearing down the
whole WSL VM.

---

## buildkitd — two shapes, one question

This is the distinction that trips people up, so the coordinator reports both:

| Shape | What it is | How you reach it | `mode` |
|---|---|---|---|
| **Standalone daemon** | `buildkitd` running directly on the host | a unix socket, e.g. `/run/buildkit/buildkitd.sock` | `socket` |
| **Container-managed** | Rancher Desktop's builder, or a k3s `k3s-builder` DaemonSet | the container's network — **no host socket at all** | `container` |

```console
$ portbook buildkit status
distro: rancher-desktop
buildkitd: LIVE as container e4f16accc3a7 in namespace moby  (no host socket)
  /run/buildkit/buildkitd.sock                     -
  /run/k3s/containerd/buildkitd.sock               -
  /var/run/buildkit/buildkitd.sock                 -
  container e4f16accc3a7                           running  (namespace moby)
  container fbdcb84c7bbb                           stopped  (namespace moby)
```

### The one-socket-one-owner rule

**A socket has exactly one owner.** Starting a second `buildkitd` on a path a live daemon already
binds **shadows** the first daemon's listener: the first keeps running against an orphaned inode,
the second may crash-loop, and the socket ends up answering nobody.

`portbook buildkit start` therefore decides in this order:

1. **buildkitd already answers** (through a socket *or* as a container) → nothing to do. It reports
   `already-running-socket` / `already-running-container` and touches nothing.
2. **a buildkitd process is running but nothing answers for it** → a **conflict**. It reports the
   pids and **refuses to start a second daemon**. The fix is to repair the owner, not to add a rival.
3. **nothing is running** → start it, in this order:
   - a **stopped buildkitd container** (cheapest correct owner to bring back),
   - the **init service** (`rc-service`/`systemctl`) — but only when it is *configured for the
     containerd that is actually live here*,
   - a **native** `buildkitd` launched against the **discovered** containerd socket, reported as
     **not supervised** (it dies with the WSL session).

Two rules that came out of the hard way:

- **Readiness decides success, never the exit code.** `rc-service buildkitd start` returns 0 even
  when the daemon then fails to come up. The coordinator polls the socket until it answers.
- **Never hardcode a containerd path in a service.** A service pointing at a containerd socket from
  a previous layout starts a daemon that dies on a respawn loop — and, because it also wants the
  buildkit socket, it can shadow the real owner. The coordinator compares the service's configured
  address against the discovered one and reports the mismatch instead of starting it.

---

## Images

```bash
portbook images                       # the k8s.io namespace (where a cluster keeps its images)
portbook images --namespace moby
```

`nerdctl images --format json` emits **JSONL** (one object per line), not a JSON array; the parser
handles that and skips a torn line rather than failing.

```console
$ portbook images
namespace: k8s.io   (/var/run/docker/containerd/containerd.sock)

REPOSITORY                   TAG                  ID             SIZE       PLATFORM
alkahest-frontend            cycle30-v2           fe8eaa5b119d   75.57MB    linux/amd64
alkahest-backend             latest               738064bcb14d   1.636GB    linux/amd64
```

---

## Build serialization (`portbook build`)

Image builds contend for the same buildkitd and the same content store. Two projects building at
once on one box produces failures that look random ("build killed", "no space left on device",
"context deadline exceeded") rather than like contention. `portbook build` serializes them:

```bash
portbook build --project alkahest --owner claude -- nerdctl build -t alkahest-backend:latest .
```

The lock is a file under the portbook dir carrying **who** holds it and **until when**. Two rules
keep it from wedging the machine:

- A lock whose owner process is **dead**, or whose TTL expired, is **stale** and may be taken over.
  A crashed build must not block every project forever.
- The TTL is a **dead-holder detector**, not a build-duration cap: the holder heartbeats the lock
  while it works, so a 40-minute build keeps its lock and a 40-minute *crash* still loses it.

Only the holder may release it — a mismatched token or project is refused, so a late finisher
can't free a lock that has already been handed to someone else. The lock is released in a
`finally`: a failed build must not leave the machine's builds blocked.

---

## Rollouts (`portbook rollout`)

Roll an image into a k3s Deployment. **Dry run by default** — a rollout rewrites a live
Deployment's image, so the write is an explicit, separate step:

```bash
portbook rollout --namespace alkahest --deployment backend --image alkahest-backend:v2
# → prints the plan and the exact commands; changes nothing

portbook rollout --namespace alkahest --deployment backend --image alkahest-backend:v2 --apply
# → kubectl set image + kubectl rollout status
```

With multiple containers, `--container <name>` picks one; otherwise the first is used. The plan
reports `changed: false` when the Deployment already runs that image.

---

## MCP

The coordinator is exposed to agents as **read-only** MCP tools (`portbook mcp`):

| Tool | What it reports |
|---|---|
| `machine` | the whole picture: distros + readiness, the live containerd socket, buildkitd, the k8s context |
| `wsl_list` | every distro with a readiness verdict |
| `buildkit_status` | buildkitd's health, its mode, and its owner |
| `images` | images in a containerd namespace |
| `build_lock` | who holds the build lock, and why |

They are read-only on purpose: **starting or stopping a daemon is a mutating act**, and belongs in
the CLI where the confirmation rules live.

---

## Escape hatches

- `$PORTBOOK_NO_WSL=1` skips every WSL **probe**. It does **not** disable WSL **actions** —
  `portbook wsl start/stop` still work, because those are what you reach for when the probes are
  too slow.
- `$PORTBOOK_DIR` relocates the registry, the audit trail, and the build lock (tests use this).
- `$PORTBOOK_SERVER` puts the ledger in fleet mode; the coordinator stays local, because it
  describes *this* machine.

---

## What this is NOT

- **Not a supervisor.** It does not keep buildkitd alive, restart a crashed containerd, or
  reconcile the cluster. It reports and, when asked, performs one deliberate action.
- **Not a container runtime.** It does not build, pull, or run images. `portbook build` *runs your
  command* while holding a lock; it does not know what a build is.
- **Not a firewall or a sandbox.** It reads the same process and socket tables `portbook scan`
  already reads.
- **Not cross-machine.** The build lock is per-machine, because the contention is for a local
  daemon. Two machines on a fleet each serialize their own builds.
