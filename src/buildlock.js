// portbook build lock — serialize container image builds across projects.
//
// WHY THIS EXISTS: image builds are expensive and they contend for the SAME buildkitd daemon and
// the SAME containerd snapshotter. When two projects build at once on one dev box, buildkit
// thrashes, the shared content store slows to a crawl, and the failure looks random ("build
// killed", "no space left on device", "context deadline exceeded") instead of like contention.
// Serializing builds turns a mysterious flake into a short, honest wait.
//
// The lock is a file under the portbook dir carrying WHO holds it and until when. Two rules make
// it safe:
//
//   1. A lock whose owner process is DEAD, or whose TTL expired, is STALE and may be taken over.
//      Otherwise a crashed build would block every project on the machine forever.
//   2. The TTL is a DEAD-HOLDER detector, not a maximum build duration: the holder heartbeats the
//      lock while it works, so a 40-minute build keeps its lock and a 40-minute CRASH still
//      loses it.
//
// The lock is per-MACHINE and lives in the local portbook dir — two machines on a fleet each
// serialize their own builds, because the contention is for a local daemon.
import fs from "node:fs";
import path from "node:path";
import { DIR, pidAlive, machineName } from "./registry.js";

export const BUILD_LOCK_FILE = path.join(DIR, "build.lock");

const DEFAULT_TTL_SEC = 1800; // 30 min without a heartbeat → considered a dead holder
const DEFAULT_WAIT_SEC = 120;  // how long a caller waits for a busy lock before giving up

const now = () => Date.now();
const uid = () => now().toString(36) + Math.random().toString(36).slice(2, 8);

function ensureDir() { fs.mkdirSync(DIR, { recursive: true }); }

// Read the lock file. A torn or unparseable file is treated as ABSENT — a half-written lock is
// not a lock, and letting it block builds forever would be worse than ignoring it.
export function readBuildLock() {
  try {
    const raw = fs.readFileSync(BUILD_LOCK_FILE, "utf8");
    const lock = JSON.parse(raw);
    if (!lock || typeof lock !== "object" || !lock.project) return null;
    return lock;
  } catch { return null; }
}

// Is a held lock still binding? A lock is stale when its TTL has passed OR its owner process is
// gone. Both are checked — the TTL catches a lock left by a process on another machine/boot, and
// the PID check catches a lock left by a crash on this one.
export function lockIsStale(lock, at = now()) {
  if (!lock) return true;
  if (lock.expiresAt && Date.parse(lock.expiresAt) < at) return true;
  if (lock.pid && !pidAlive(lock.pid)) return true;
  return false;
}

// The lock's state, with WHY it is (or isn't) binding.
export function buildLockState() {
  const lock = readBuildLock();
  if (!lock) return { held: false, lock: null, stale: false, reason: "free" };
  const stale = lockIsStale(lock);
  return {
    held: !stale,
    stale,
    lock,
    reason: stale
      ? (lock.pid && !pidAlive(lock.pid) ? `holder pid ${lock.pid} is gone` : "ttl expired")
      : `held by ${lock.project}${lock.owner ? ` (${lock.owner})` : ""}`,
  };
}

// Take the build lock.
//
//   waitSec — how long to wait for a busy lock (0 = fail immediately).
//   ttlSec  — how long the lock survives WITHOUT a heartbeat.
//   force   — take it even if the holder looks alive.
//
// Returns {ok, lock} or {ok:false, error, holder} — never throws.
export async function acquireBuildLock(opts = {}) {
  const { project, owner = null } = opts;
  if (!project) throw new Error("acquireBuildLock requires a project");
  const ttlSec = opts.ttlSec ?? DEFAULT_TTL_SEC;
  const waitSec = opts.waitSec ?? DEFAULT_WAIT_SEC;
  const deadline = now() + waitSec * 1000;

  for (;;) {
    ensureDir();
    const payload = {
      project,
      owner,
      pid: opts.pid ?? process.pid,
      acquiredAt: new Date(now()).toISOString(),
      expiresAt: new Date(now() + ttlSec * 1000).toISOString(),
      token: uid(),
      machine: machineName(),
    };
    // `wx` = create-if-not-exists, exclusive. This is the atomic step: exactly one caller can
    // win the create, so two projects racing for the lock cannot both believe they hold it.
    try {
      const fd = fs.openSync(BUILD_LOCK_FILE, "wx");
      try { fs.writeSync(fd, JSON.stringify(payload, null, 2)); } finally { fs.closeSync(fd); }
      return { ok: true, lock: payload };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
    }

    // Someone holds it. Stale → take it over; live → wait (or fail).
    const held = readBuildLock();
    if (!held || lockIsStale(held)) {
      try { fs.unlinkSync(BUILD_LOCK_FILE); } catch { /* someone else got there first */ }
      continue; // retry the create
    }
    if (opts.force) {
      try { fs.unlinkSync(BUILD_LOCK_FILE); } catch { /* raced */ }
      continue;
    }
    if (now() >= deadline) {
      return { ok: false, error: `build lock is held by "${held.project}"${held.owner ? ` (${held.owner})` : ""}`, holder: held };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// Extend the lock's TTL. Called on a heartbeat while a build runs, so the TTL stays a DEAD-HOLDER
// detector rather than a build-duration cap.
export function heartbeatBuildLock(token) {
  const lock = readBuildLock();
  if (!lock || (token && lock.token !== token)) return false;
  lock.expiresAt = new Date(now() + DEFAULT_TTL_SEC * 1000).toISOString();
  try { fs.writeFileSync(BUILD_LOCK_FILE, JSON.stringify(lock, null, 2)); return true; } catch { return false; }
}

// Release the lock. Only the holder may release it — a mismatched token or project is refused,
// so a late finisher can't free a lock that has already been handed to someone else.
export function releaseBuildLock(opts = {}) {
  const lock = readBuildLock();
  if (!lock) return { ok: false, released: false, error: "no build lock is held" };
  if (opts.token && lock.token !== opts.token) return { ok: false, released: false, error: "build lock is held by another session" };
  if (opts.project && lock.project !== opts.project) return { ok: false, released: false, error: `build lock is held by "${lock.project}"` };
  try { fs.unlinkSync(BUILD_LOCK_FILE); return { ok: true, released: true }; }
  catch (e) { return { ok: false, released: false, error: e?.message || String(e) }; }
}

// Run `fn` while holding the build lock, heartbeating so long builds keep it, and releasing it
// whatever happens. The release runs in a `finally` — a failed build must not leave the machine's
// builds blocked.
export async function withBuildLock(opts, fn) {
  const got = await acquireBuildLock(opts);
  if (!got.ok) return { ok: false, error: got.error, holder: got.holder };
  const beat = setInterval(() => heartbeatBuildLock(got.lock.token), 30000);
  beat.unref?.();
  try {
    const value = await fn(got.lock);
    return { ok: true, lock: got.lock, value };
  } finally {
    clearInterval(beat);
    releaseBuildLock({ token: got.lock.token });
  }
}
