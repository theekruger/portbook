# portbook

A tiny, **machine-wide port reservation registry** so multiple dev servers — and multiple AI coding agents working in parallel — stop colliding on the same ports.

> Built after one agent ("Hermes") shuffled ports and silently killed another project's running servers. portbook is the shared source of truth that prevents that.

## Why
When several projects and several agents run servers on one machine, they grab ports ad-hoc and clobber each other. portbook makes every project/agent **reserve a port before binding** and **release it on exit**, against one shared registry. It also reconciles against the real OS state, so it reflects reality — not just bookkeeping.

## Install
```bash
git clone <repo> portbook && cd portbook
npm link        # puts `portbook` on your PATH (no dependencies; Node >= 18)
```

## Use
```bash
portbook reserve --project jobgetter --port 4100 --purpose "seeker origin" --owner claude
portbook reserve --project hermes --count 1 --range 4200-4299   # auto-pick a free one
portbook check 4100
portbook list
portbook release --project hermes
portbook gc                                  # reclaim dead-PID / expired holds
portbook where                               # registry file path
```
`reserve` prints the granted port(s) to stdout, so scripts can capture them:
```bash
PORT=$(portbook reserve --project foo --count 1)
```

## How it works
- **Storage:** one JSON at `~/.portbook/registry.json` (override with `PORTBOOK_DIR`).
- **Concurrency-safe:** an atomic `mkdir` lock serializes reserve/release across processes; writes are atomic (temp + rename); a stale lock (>15s) is reclaimed automatically.
- **OS-reconciled:** `reserve` verifies a port is genuinely free at the OS level before granting; `gc` (and every `reserve`) reclaims reservations whose PID is dead or whose TTL expired.

## For AI agents
See **[AGENTS.md](./AGENTS.md)** — the one rule that makes this work: *never hardcode a port; reserve first, release on stop.* Drop that section into your project's `CLAUDE.md` / `AGENTS.md`.

## Programmatic use
```js
import { reserve, release, check } from "portbook";
const [{ port }] = await reserve({ project: "myapp", count: 1, owner: "agent", pid: process.pid });
```

## Roadmap
- **OSS core (this):** the local CLI + library — free.
- **Fleet tier:** a shared registry across multiple machines + a live dashboard ("who's on what, everywhere"), team reservations, and conflict alerts — the paid layer, and a natural module of a broader agent control plane (MyCnC).
