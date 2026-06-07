// portbook core — a lock-guarded, machine-wide port reservation registry.
//
// Storage: a single JSON file under ~/.portbook (override with $PORTBOOK_DIR), guarded by an atomic
// mkdir lock so concurrent agents/processes can't corrupt it. Writes are atomic (temp + rename).
// Every reservation records who owns the port, why, and (optionally) the owning PID + a TTL, so
// dead or stale holds are auto-reclaimed. `reserve` also reconciles against the real OS state, so the
// registry reflects reality — not just bookkeeping.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";

export const DIR = process.env.PORTBOOK_DIR || path.join(os.homedir(), ".portbook");
export const FILE = path.join(DIR, "registry.json");
const LOCK = path.join(DIR, "registry.lock");
const LOCK_STALE_MS = 15000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowISO = () => new Date().toISOString();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function ensureDir() { fs.mkdirSync(DIR, { recursive: true }); }

async function acquireLock(timeoutMs = 5000) {
  ensureDir();
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(LOCK); return; } // mkdir is atomic: fails if another holder exists
    catch {
      try {
        const st = fs.statSync(LOCK);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { try { fs.rmdirSync(LOCK); } catch { /* race */ } continue; }
      } catch { /* lock vanished — retry */ }
      if (Date.now() - start > timeoutMs) throw new Error("registry is locked by another process (retry, or run `portbook gc`)");
      await sleep(40);
    }
  }
}
function releaseLock() { try { fs.rmdirSync(LOCK); } catch { /* already gone */ } }
export async function withLock(fn) { await acquireLock(); try { return await fn(); } finally { releaseLock(); } }

export function readRegistry() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (!Array.isArray(j.reservations)) j.reservations = [];
    return j;
  } catch { return { version: 1, reservations: [] }; }
}
export function writeRegistry(reg) {
  ensureDir();
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, FILE); // atomic replace
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Resolves true if `port` can be bound right now (OS-level free). Checks the given host, else all
// interfaces (strictest — flags anything bound anywhere).
export function isPortFree(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    try { host ? srv.listen(port, host) : srv.listen(port); } catch { resolve(false); }
  });
}

// Drop reservations that are expired or whose owning PID is gone. Returns the removed entries.
export function reconcile(reg) {
  const t = Date.now();
  const kept = [], removed = [];
  for (const r of reg.reservations) {
    const expired = r.expiresAt && Date.parse(r.expiresAt) < t;
    const dead = r.pid && !pidAlive(r.pid);
    (expired || dead ? removed : kept).push(r);
  }
  reg.reservations = kept;
  return removed;
}

export async function reserve(opts = {}) {
  const { project, port, count = 1, purpose = null, owner = null, host = null, pid = null, ttlSec = null } = opts;
  const rangeStart = opts.rangeStart || 4000;
  const rangeEnd = opts.rangeEnd || 4999;
  if (!project) throw new Error("reserve requires a --project");
  return withLock(async () => {
    const reg = readRegistry();
    reconcile(reg);
    const taken = new Map(reg.reservations.map((r) => [r.port, r]));
    const chosen = [];
    if (port != null) {
      if (taken.has(port)) throw new Error(`port ${port} is already reserved by "${taken.get(port).project}"`);
      // `adopt` registers a port you ALREADY run on (skips the free check). Otherwise it must be free.
      if (!opts.adopt && !(await isPortFree(port, host))) {
        throw new Error(`port ${port} is in use at the OS level. Use --adopt if this is your own running service.`);
      }
      chosen.push(port);
    } else {
      for (let p = rangeStart; p <= rangeEnd && chosen.length < count; p++) {
        if (!taken.has(p) && (await isPortFree(p, host))) chosen.push(p);
      }
      if (chosen.length < count) throw new Error(`could not find ${count} free port(s) in ${rangeStart}-${rangeEnd}`);
    }
    const expiresAt = ttlSec ? new Date(Date.now() + ttlSec * 1000).toISOString() : null;
    const made = chosen.map((p) => ({
      id: uid(), port: p, project, purpose, owner, pid, host: host || "*",
      status: opts.adopt ? "active" : "reserved", reservedAt: nowISO(), expiresAt,
    }));
    reg.reservations.push(...made);
    writeRegistry(reg);
    return made;
  });
}

export async function release(opts = {}) {
  const { project, port, id } = opts;
  if (port == null && !project && !id) throw new Error("release requires --port, --project, or --id");
  return withLock(async () => {
    const reg = readRegistry();
    const before = reg.reservations.length;
    reg.reservations = reg.reservations.filter(
      (r) => !((id && r.id === id) || (port != null && r.port === port) || (project && r.project === project))
    );
    writeRegistry(reg);
    return before - reg.reservations.length;
  });
}

export async function gc() {
  return withLock(async () => {
    const reg = readRegistry();
    const removed = reconcile(reg);
    writeRegistry(reg);
    return removed;
  });
}

export function list(opts = {}) {
  const reg = readRegistry();
  let rows = reg.reservations.slice().sort((a, b) => a.port - b.port);
  if (opts.project) rows = rows.filter((r) => r.project === opts.project);
  return rows;
}

export async function check(port, host) {
  const reg = readRegistry();
  const reservation = reg.reservations.find((r) => r.port === port) || null;
  const osFree = await isPortFree(port, host);
  return { port, reservation, osFree };
}
