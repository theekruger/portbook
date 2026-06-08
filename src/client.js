// portbook fleet client — when $PORTBOOK_SERVER is set, the CLI/library talk to a shared `portbook
// serve` authority (one node on your Tailscale mesh) instead of the local file, so many machines
// coordinate against ONE registry. See docs/FLEET.md.
//
// The division of labor that makes this correct: the SERVER owns the ledger (and the machine-scoped
// conflict check); the CLIENT owns OS truth — only this machine can tell whether one of its own ports
// is free or its PID alive. So reserve/check/gc do their OS work here and commit to the server; the
// server never probes a port it can't see. Zero dependencies — Node's global fetch.
import { isPortFree, pidAlive, machineName } from "./registry.js";
import { ecosystem } from "./environments.js";

const base = () => {
  const s = (process.env.PORTBOOK_SERVER || "").replace(/\/+$/, "");
  if (!s) throw new Error("PORTBOOK_SERVER is not set");
  return s;
};

async function api(path, init) {
  let res;
  try { res = await fetch(base() + path, init); }
  catch (e) { throw new Error(`cannot reach portbook server at ${base()} (${e?.message || e})`); }
  const text = await res.text();
  let body; try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text }; }
  if (!res.ok) throw new Error(body?.error || `portbook server returned ${res.status}`);
  return body;
}
const get = (path) => api(path, {});
const post = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });

// Reserve against the shared registry. We resolve candidate ports HERE (OS-free check on this machine),
// then commit each to the server with probe:false so it trusts our local check and only enforces the
// machine-scoped ledger conflict.
export async function reserve(opts = {}) {
  const machine = machineName();
  if (!opts.project) throw new Error("reserve requires a --project");
  const host = opts.host || null;
  const adopt = !!opts.adopt;
  const port = opts.port != null ? Number(opts.port) : null;
  const count = opts.count || 1;
  const rangeStart = opts.rangeStart || 4000;
  const rangeEnd = opts.rangeEnd || 4999;

  const taken = new Set((await get("/api/list?raw=1")).filter((r) => r.machine === machine).map((r) => r.port));
  const chosen = [];
  if (port != null) {
    if (taken.has(port)) throw new Error(`port ${port} is already reserved on ${machine}`);
    if (!adopt && !(await isPortFree(port, host))) throw new Error(`port ${port} is in use on ${machine} at the OS level. Use --adopt if it's your own service.`);
    chosen.push(port);
  } else {
    for (let p = rangeStart; p <= rangeEnd && chosen.length < count; p++) {
      if (!taken.has(p) && (await isPortFree(p, host))) chosen.push(p);
    }
    if (chosen.length < count) throw new Error(`could not find ${count} free port(s) in ${rangeStart}-${rangeEnd} on ${machine}`);
  }
  const made = [];
  for (const p of chosen) {
    const r = await post("/api/reserve", {
      project: opts.project, port: p, machine, probe: false, adopt,
      purpose: opts.purpose ?? null, owner: opts.owner ?? null, pid: opts.pid ?? null, ttlSec: opts.ttlSec ?? null, host,
    });
    made.push(...(Array.isArray(r) ? r : [r]));
  }
  return made;
}

// Release scoped to THIS machine (the server scopes port/project matches by the machine we pass; `id`
// is global). Returns the count released.
export async function release(opts = {}) {
  const body = (await post("/api/release", { ...opts, machine: machineName() }));
  return body.released ?? 0;
}

// Raw reservations from the shared registry (all machines). bin/the caller annotates locally so live
// `bound` reflects THIS machine's OS.
export async function list(opts = {}) {
  return get("/api/list?raw=1" + (opts.project ? `&project=${encodeURIComponent(opts.project)}` : ""));
}

// Check a port from THIS machine's point of view: its reservation in the shared registry (on this
// machine) and whether this machine's OS reports it free.
export async function check(port, host) {
  const machine = machineName();
  const reservation = (await get("/api/list?raw=1")).find((r) => r.port === port && r.machine === machine) || null;
  return { port, reservation, osFree: await isPortFree(port, host) };
}

// Reclaim THIS machine's stale holds (dead PID / expired TTL) from the shared registry — only we can
// judge our own PIDs, so the server can't do this for us.
export async function gc() {
  const machine = machineName();
  const t = Date.now();
  const removed = [];
  for (const r of (await get("/api/list?raw=1")).filter((r) => r.machine === machine)) {
    const expired = r.expiresAt && Date.parse(r.expiresAt) < t;
    const dead = r.pid && !pidAlive(r.pid);
    if (expired || dead) { await post("/api/release", { id: r.id }); removed.push(r); }
  }
  return removed;
}

// Push this machine's full ecosystem (host ports + containers + WSL) to the server so the fleet view /
// dashboard can show every machine — including what's inside it, which the server can't see itself.
export async function report() {
  const eco = await ecosystem();
  await post("/api/report", { machine: machineName(), ecosystem: eco });
  return eco;
}

// The whole fleet: every machine's reservations plus the latest ecosystem each machine reported.
export async function fleet() {
  return get("/api/fleet");
}
