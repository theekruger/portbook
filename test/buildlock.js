// Build-lock test — cross-project image-build serialization. Hermetic: a throwaway
// $PORTBOOK_DIR, no containers, no network. The point of these checks is that a lock NEVER
// wedges the machine: a crashed holder's lock must be recoverable, and only the holder may
// release it.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

for (const k of ["PORTBOOK_SERVER", "PORTBOOK_TOKEN", "PORTBOOK_MACHINE"]) delete process.env[k];
process.env.PORTBOOK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "portbook-lock-"));
const { acquireBuildLock, releaseBuildLock, buildLockState, readBuildLock, lockIsStale, heartbeatBuildLock, withBuildLock, BUILD_LOCK_FILE } =
  await import("../src/buildlock.js");

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log("  PASS " + n)) : (fail++, console.log("  FAIL " + n)); };

// A PID that is certainly not running, so a lock carrying it must read as stale.
const DEAD_PID = 999999;

// ── the happy path ───────────────────────────────────────────────────────────────────────────────
{
  ok("the lock starts free", buildLockState().held === false);
  const got = await acquireBuildLock({ project: "alkahest", owner: "tester" });
  ok("acquire succeeds on a free lock", got.ok === true && got.lock.project === "alkahest");
  ok("the lock records its holder", got.lock.owner === "tester" && got.lock.pid === process.pid);
  ok("the lock carries a token", typeof got.lock.token === "string" && got.lock.token.length > 0);
  ok("state now reads as held", buildLockState().held === true);
  ok("state names the holder", buildLockState().reason.includes("alkahest"));
}

// ── a second project is refused ───────────────────────────────────────────────────────────────────
{
  const other = await acquireBuildLock({ project: "other-project", waitSec: 0 });
  ok("a second project cannot take a held lock", other.ok === false);
  ok("the refusal names the holder", /alkahest/.test(other.error || ""));
  ok("the refusal hands back the holder", other.holder?.project === "alkahest");
}

// ── only the holder may release ───────────────────────────────────────────────────────────────────
{
  const wrong = releaseBuildLock({ project: "other-project" });
  ok("a different project cannot release the lock", wrong.ok === false);
  const wrongToken = releaseBuildLock({ token: "not-the-token" });
  ok("a wrong token cannot release the lock", wrongToken.ok === false);
  ok("the lock survives both refused releases", buildLockState().held === true);
  const right = releaseBuildLock({ project: "alkahest" });
  ok("the holder CAN release it", right.ok === true && right.released === true);
  ok("the lock is free again", buildLockState().held === false);
}

// ── a crashed holder must not wedge the machine ───────────────────────────────────────────────────
{
  // A lock left behind by a process that no longer exists.
  fs.writeFileSync(BUILD_LOCK_FILE, JSON.stringify({
    project: "ghost", owner: "dead-agent", pid: DEAD_PID,
    acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    token: "ghost-token", machine: "somewhere",
  }));
  ok("a lock whose owner is gone reads as STALE", lockIsStale(readBuildLock()) === true);
  ok("state reports the stale lock as not binding", buildLockState().held === false && buildLockState().stale === true);
  ok("the reason names the dead pid", /pid/.test(buildLockState().reason));
  const took = await acquireBuildLock({ project: "next-project", waitSec: 0 });
  ok("a stale lock is TAKEN OVER, not obeyed", took.ok === true && took.lock.project === "next-project");
  releaseBuildLock({ project: "next-project" });
}

// ── an expired TTL is stale even with a live pid ─────────────────────────────────────────────────
{
  fs.writeFileSync(BUILD_LOCK_FILE, JSON.stringify({
    project: "expired", owner: "someone", pid: process.pid, // alive, but the TTL has passed
    acquiredAt: new Date(Date.now() - 7200_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    token: "old-token", machine: "here",
  }));
  ok("an expired TTL is stale even when the pid is alive", lockIsStale(readBuildLock()) === true);
  const took = await acquireBuildLock({ project: "next-project", waitSec: 0 });
  ok("an expired lock is taken over", took.ok === true);
  releaseBuildLock({ project: "next-project" });
}

// ── a live lock with a live pid and a live TTL is NOT stale ───────────────────────────────────────
{
  fs.writeFileSync(BUILD_LOCK_FILE, JSON.stringify({
    project: "busy", owner: "agent-b", pid: process.pid,
    acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    token: "busy-token", machine: "here",
  }));
  ok("a live holder is NOT stale", lockIsStale(readBuildLock()) === false);
  ok("a live holder blocks another project", (await acquireBuildLock({ project: "c", waitSec: 0 })).ok === false);
  ok("force takes a live lock anyway", (await acquireBuildLock({ project: "c", waitSec: 0, force: true })).ok === true);
  ok("the forced holder now owns it", readBuildLock().project === "c");
}

// ── the heartbeat keeps a long build's lock alive ────────────────────────────────────────────────
{
  const token = readBuildLock().token;
  const before = Date.parse(readBuildLock().expiresAt);
  await new Promise((r) => setTimeout(r, 1100));
  ok("the heartbeat extends the expiry", heartbeatBuildLock(token) === true && Date.parse(readBuildLock().expiresAt) > before);
  ok("a heartbeat with the wrong token is refused", heartbeatBuildLock("nope") === false);
  releaseBuildLock({ project: "c" });
}

// ── withBuildLock releases even when the body throws ────────────────────────────────────────────
{
  let threw = false;
  try {
    await withBuildLock({ project: "failing" }, async () => { throw new Error("build exploded"); });
  } catch { threw = true; }
  ok("the body's error propagates", threw);
  ok("the lock is RELEASED even when the build throws", buildLockState().held === false);
}

// ── withBuildLock serializes two concurrent builds ───────────────────────────────────────────────
{
  const order = [];
  const slow = withBuildLock({ project: "p1", waitSec: 0 }, async () => {
    order.push("p1-start");
    await new Promise((r) => setTimeout(r, 300));
    order.push("p1-end");
  });
  await new Promise((r) => setTimeout(r, 50));
  const second = await acquireBuildLock({ project: "p2", waitSec: 0 });
  ok("a second project is blocked while the first build runs", second.ok === false);
  await slow;
  const after = await acquireBuildLock({ project: "p2", waitSec: 0 });
  ok("the lock is free once the first build finishes", after.ok === true);
  if (after.ok) releaseBuildLock({ project: "p2" });
  ok("the builds ran in order", order.join(",") === "p1-start,p1-end");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
