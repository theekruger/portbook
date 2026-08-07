// Guard + verify tests. The four-condition check is a SAFETY contract, not a feature — every one of
// these asserts something that, if it broke, would let the guard touch a process it must never touch.
// classify() is pure, so the conditions are tested against synthetic process records rather than by
// spawning system processes: exhaustive, deterministic, and identical on every OS.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const pexec = promisify(execFile);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(root, "bin", "portbook.js");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "portbook-guard-"));
const env = { ...process.env, PORTBOOK_DIR: DIR, PORTBOOK_NO_WSL: "1" };
for (const k of ["PORTBOOK_SERVER", "PORTBOOK_TOKEN", "PORTBOOK_MACHINE", "PORTBOOK_GUARD_MODE"]) delete env[k];
process.env.PORTBOOK_DIR = DIR; // for the in-process imports below

const { classify, guardScan, guardOnce, terminate, readGuardConfig, DEFAULT_GUARD, DENY_NAMES, readGuardLog } =
  await import("../src/guard.js");
const { readDeclaration, scanPackageScripts, verify } = await import("../src/verify.js");

const cli = (...args) => pexec(process.execPath, [BIN, ...args], { env, timeout: 60000 })
  .then((r) => ({ code: 0, ...r }))
  .catch((e) => ({ code: e.code ?? 1, stdout: e.stdout || "", stderr: e.stderr || "" }));

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log("  PASS " + n)) : (fail++, console.log("  FAIL " + n)); };

// A process record that satisfies ALL FOUR conditions — the baseline every negative case mutates.
const CFG = { ...DEFAULT_GUARD, devRoots: ["C:\\dev", "/home/me/dev"], graceSec: 10 };
const DEV = {
  pid: 4242, name: "node.exe", exe: "C:\\dev\\github\\myapp\\node.exe",
  cmd: "node C:\\dev\\github\\myapp\\server.js", cwd: null, user: "HOST\\me", isMe: true, service: false,
};

console.log("\n── the four-condition check ──");
{
  const c = classify(DEV, CFG);
  ok("all four conditions met → devWorkload", c.devWorkload === true);
  ok("each condition reported individually", Object.values(c.conditions).every((v) => v === true));
}

// EACH condition failing ALONE must be enough to make the process untouchable.
{
  const cases = [
    ["condition 1 (ownedByUser) fails alone", { ...DEV, isMe: false, user: "NT AUTHORITY\\SYSTEM" }, "ownedByUser"],
    ["condition 1 unknown owner fails alone", { ...DEV, isMe: null, user: null }, "ownedByUser"],
    ["condition 2 (underDevRoot) fails alone", { ...DEV, exe: "C:\\Users\\me\\other\\node.exe", cmd: "node server.js" }, "underDevRoot"],
    ["condition 3 (notService) fails alone", { ...DEV, service: true }, "notService"],
    ["condition 3 UNKNOWN service state fails alone", { ...DEV, service: null }, "notService"],
    ["condition 4 (notDenylisted) fails alone", { ...DEV, name: "svchost.exe" }, "notDenylisted"],
    ["condition 4 unknown process name fails alone", { ...DEV, name: null }, "notDenylisted"],
  ];
  for (const [label, proc, expected] of cases) {
    const c = classify(proc, CFG);
    ok(label, c.devWorkload === false && c.conditions[expected] === false);
    ok(`  …and only that condition is false (${expected})`,
      Object.entries(c.conditions).filter(([, v]) => !v).map(([k]) => k).join() === expected);
  }
}

console.log("\n── the denylist wins over everything ──");
{
  // A denylisted process that otherwise looks like a perfect dev workload — same user, inside the dev
  // root, not a service. This is the case that would be catastrophic to get wrong.
  const disguised = { ...DEV, name: "lsass.exe", exe: "C:\\dev\\github\\myapp\\lsass.exe" };
  ok("denylisted name beats user+devroot+not-service", classify(disguised, CFG).devWorkload === false);
  ok("system directory beats everything", classify({ ...DEV, name: "totally-normal", exe: "C:\\Windows\\System32\\x.exe" },
    { ...CFG, devRoots: ["C:\\Windows"] }).devWorkload === false);
  // Config can only ADD to the denylist, never remove from it: a config that names a system process
  // as "exempt" must not make it actionable (it's already denied), and must deny anything it names.
  const withExempt = { ...CFG, exemptProcesses: ["node"] };
  ok("config exemptProcesses ADDS to the denylist", classify({ ...DEV, name: "node.exe" }, withExempt).devWorkload === false);
  const tryDisable = readGuardConfig({ devRoots: ["C:\\dev"] });
  ok("DENY_NAMES is code, not config — no config key can empty it", DENY_NAMES.has("lsass") && DENY_NAMES.has("svchost") && DENY_NAMES.has("tailscaled"));
  ok("databases are denylisted (never auto-kill a live datastore)", ["postgres", "mysqld", "mongod", "redis-server", "sqlservr"].every((n) => DENY_NAMES.has(n)));
  ok("readGuardConfig always returns a usable devRoots array", Array.isArray(tryDisable.devRoots));
}

console.log("\n── dev-root matching ──");
{
  ok("exe under the dev root matches", classify({ ...DEV, cmd: null, exe: "C:\\dev\\x\\node.exe" }, CFG).conditions.underDevRoot);
  ok("command line under the dev root matches (Windows has no cross-process cwd)",
    classify({ ...DEV, exe: "C:\\Program Files\\nodejs\\node.exe" }, CFG).conditions.underDevRoot);
  ok("cwd under the dev root matches", classify({ ...DEV, exe: null, cmd: null, cwd: "/home/me/dev/app" }, CFG).conditions.underDevRoot);
  ok("forward/back slash and case are normalized", classify({ ...DEV, exe: "c:/DEV/github/app/node.exe", cmd: null }, CFG).conditions.underDevRoot);
  ok("a prefix collision does NOT match (C:\\development is not C:\\dev)",
    classify({ ...DEV, exe: "C:\\development\\x\\node.exe", cmd: null }, CFG).conditions.underDevRoot === false);
  ok("no dev roots configured → nothing is dev workload", classify(DEV, { ...CFG, devRoots: [] }).devWorkload === false);
}

console.log("\n── alert-only is the default; enforce is opt-in ──");
{
  // A synthetic scan: one unmanaged dev listener + one unmanaged system listener.
  const fakeScan = {
    machine: "testhost", listeners: [{ port: 5173 }, { port: 135 }, { port: 4100 }], managed: [{ port: 4100 }],
    unmanaged: [{ port: 5173, pid: 4242, proc: "node.exe" }, { port: 135, pid: 1032, proc: "svchost.exe" }], ghosts: [],
  };
  const procs = new Map([
    [4242, DEV],
    [1032, { pid: 1032, name: "svchost.exe", exe: "C:\\Windows\\System32\\svchost.exe", cmd: null, user: "NT AUTHORITY\\SYSTEM", isMe: false, service: true }],
  ]);
  const startTimes = new Map([[4242, Date.now() - 3600e3], [1032, Date.now() - 86400e3]]);
  const shared = { scan: fakeScan, procs, startTimes, noLog: true };

  const alertCfg = readGuardConfig({ devRoots: ["C:\\dev"] });
  ok("default mode is alert", DEFAULT_GUARD.mode === "alert" && alertCfg.mode === "alert");
  const r = await guardScan({ ...shared, config: alertCfg });
  ok("the dev listener is alerted", r.alerts.length === 1 && r.alerts[0].port === 5173 && r.alerts[0].action === "alert");
  ok("the system listener is observed, never actioned", r.observed.length === 1 && r.observed[0].port === 135);
  ok("observed carries the reason it's untouchable", r.observed[0].reasons.length > 0);
  ok("NOTHING is marked terminate in alert mode", r.findings.every((f) => f.action !== "terminate"));

  // Even asked directly, terminate() refuses while the mode isn't enforce — the mode check is inside
  // the action, not only at the call site, so no future caller can route around it.
  const t = await terminate(r.alerts[0], { config: alertCfg, procs, startTimes });
  ok("terminate() refuses outright in alert mode", t.op === "terminate-skipped" && /not enforce/.test(t.reason));

  // Enforce must be reached through config — never through a flag, never by default.
  const enforceCfg = readGuardConfig({ mode: "enforce", devRoots: ["C:\\dev"] });
  const r2 = await guardScan({ ...shared, config: enforceCfg });
  ok("enforce mode marks the dev listener for termination", r2.alerts[0].action === "terminate");
  ok("enforce mode STILL never actions the system listener", r2.observed[0].port === 135 && r2.findings.find((f) => f.port === 135).action === "observe");
  const t2 = await terminate(r2.alerts[0], { config: enforceCfg, procs, startTimes, dryRun: true });
  ok("enforce + all four conditions → would terminate (dry run)", t2.op === "terminate-dry-run");
  // PID reuse: same pid, different start time between scan and kill → abort.
  const t3 = await terminate({ ...r2.alerts[0], startedAt: Date.now() - 999999 },
    { config: enforceCfg, procs, startTimes: new Map([[4242, Date.now()]]), dryRun: true });
  ok("a recycled PID aborts the termination", t3.op === "terminate-skipped" && /recycled/.test(t3.reason));
  // Re-check at kill time: if the process no longer passes, don't kill it.
  const t4 = await terminate(r2.alerts[0], { config: enforceCfg, dryRun: true, startTimes,
    procs: new Map([[4242, { ...DEV, service: true }]]) });
  ok("a failed re-check at kill time aborts the termination", t4.op === "terminate-skipped" && /re-check failed/.test(t4.reason));

  // An unknown-mode config must fall back to alert, never to enforce.
  ok("an unknown mode falls back to alert", readGuardConfig({ mode: "nuke" }).mode === "alert");
}

console.log("\n── grace period ──");
{
  const fakeScan = {
    machine: "testhost", listeners: [{ port: 5173 }], managed: [],
    unmanaged: [{ port: 5173, pid: 4242, proc: "node.exe" }], ghosts: [],
  };
  const procs = new Map([[4242, DEV]]);
  const cfg = readGuardConfig({ devRoots: ["C:\\dev"], graceSec: 10 });
  const now = Date.now();
  const young = await guardScan({ scan: fakeScan, procs, startTimes: new Map([[4242, now - 3000]]), config: cfg, now });
  ok("a process younger than graceSec is NOT alerted", young.alerts.length === 0 && young.grace.length === 1);
  ok("the grace finding is still reported (visibility, not silence)", young.grace[0].port === 5173 && young.grace[0].ageSec === 3);
  const old = await guardScan({ scan: fakeScan, procs, startTimes: new Map([[4242, now - 30000]]), config: cfg, now });
  ok("past the grace window it IS alerted", old.alerts.length === 1 && old.alerts[0].ageSec === 30);
  // This is what makes bind-then-reserve legal: `portbook run` reserves first, but a server that
  // registers a beat after binding must never be punished for the race.
  const enforceYoung = await guardScan({ scan: fakeScan, procs, startTimes: new Map([[4242, now - 1000]]), config: readGuardConfig({ mode: "enforce", devRoots: ["C:\\dev"], graceSec: 10 }), now });
  ok("grace outranks enforce (a fresh process is never terminated)", enforceYoung.findings[0].action === "grace");
}

console.log("\n── exempt ports, and the log ──");
{
  const fakeScan = { machine: "t", listeners: [{ port: 5173 }], managed: [], unmanaged: [{ port: 5173, pid: 4242, proc: "node.exe" }], ghosts: [] };
  const r = await guardScan({ scan: fakeScan, procs: new Map([[4242, DEV]]), startTimes: new Map([[4242, Date.now() - 99999]]),
    config: readGuardConfig({ devRoots: ["C:\\dev"], exemptPorts: [5173] }) });
  ok("an exempt port is skipped entirely", r.findings.length === 0);

  const logged = await guardOnce({
    scan: { machine: "t", listeners: [{ port: 5173 }], managed: [], unmanaged: [{ port: 5173, pid: 4242, proc: "node.exe" }], ghosts: [] },
    procs: new Map([[4242, DEV]]), startTimes: new Map([[4242, Date.now() - 99999]]),
    config: readGuardConfig({ devRoots: ["C:\\dev"] }),
  });
  ok("an alert is written to the guard log", logged.logged.some((e) => e.op === "alert" && e.port === 5173));
  ok("the guard log is readable back", readGuardLog({ port: 5173 }).some((e) => e.op === "alert"));
  ok("no action is recorded in alert mode", logged.actions.length === 0);
  // Dedupe: a daemon must not write the same standing alert every interval.
  const seen = new Map(), args = {
    scan: { machine: "t", listeners: [{ port: 5173 }], managed: [], unmanaged: [{ port: 5173, pid: 4242, proc: "node.exe" }], ghosts: [] },
    procs: new Map([[4242, DEV]]), startTimes: new Map([[4242, Date.now() - 99999]]),
    config: readGuardConfig({ devRoots: ["C:\\dev"] }), seen, noLog: true,
  };
  const first = await guardOnce(args), second = await guardOnce(args);
  ok("a standing alert is logged once, not every interval", first.logged.length === 1 && second.logged.length === 0);
}

console.log("\n── guard CLI (alert-only on the real machine) ──");
{
  const r = await cli("guard", "--once", "--json");
  const j = JSON.parse(r.stdout);
  ok("guard --once returns a report for this machine", typeof j.machine === "string" && Array.isArray(j.findings));
  ok("guard --once runs in alert mode by default", j.mode === "alert");
  ok("guard --once never terminates anything", j.findings.every((f) => f.action !== "terminate"));
  ok("guard --once exits 1 only when there are alerts", (j.alerts.length > 0) === (r.code === 1));
  const human = await cli("guard", "--once");
  ok("human output names the mode and both sections", /alert-only/.test(human.stdout) && /ALERTS \(/.test(human.stdout) && /OBSERVED \(/.test(human.stdout));
}

console.log("\n── exec is an alias of run (one wrapper, two names) ──");
{
  const r = await cli("exec", "--project", "aliased", "--range", "46400-46410", "--",
    process.execPath, "-p", "'PORT='+process.env.PORT+' PROJ='+process.env.PORTBOOK_PROJECT");
  ok("exec reserves, injects $PORT, and runs the child", /PORT=46400 PROJ=aliased/.test(r.stdout));
  ok("exec releases the hold on exit", !JSON.parse((await cli("list", "--json")).stdout).some((x) => x.project === "aliased"));
  ok("exec names itself in its own errors", /exec requires a command after/.test((await cli("exec", "--project", "x")).stderr));
  ok("run still works unchanged", /PORT=46400/.test((await cli("run", "--project", "aliased", "--range", "46400-46410", "--",
    process.execPath, "-p", "'PORT='+process.env.PORT")).stdout));
}

console.log("\n── verify: the repo-side gate ──");
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "portbook-repo-"));
  fs.writeFileSync(path.join(repo, ".portbook.json"), JSON.stringify({ project: "demoapp", ports: [{ port: 46500, name: "api" }, { port: 46501, name: "ui" }] }));

  const decl = readDeclaration(repo);
  ok("the declaration parses", decl.exists && decl.project === "demoapp" && decl.ports.length === 2);
  ok("shorthand port arrays parse", (() => {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "pb-"));
    fs.writeFileSync(path.join(d2, ".portbook.json"), JSON.stringify({ project: "p", ports: [1234, 1235] }));
    return readDeclaration(d2).ports.every((p) => Number.isInteger(p.port));
  })());
  ok("named-object port maps parse", (() => {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), "pb-"));
    fs.writeFileSync(path.join(d3, ".portbook.json"), JSON.stringify({ project: "p", ports: { api: 1234 } }));
    const d = readDeclaration(d3);
    return d.ports[0].port === 1234 && d.ports[0].name === "api";
  })());

  // THE headline assertion: a declared-but-unreserved port fails.
  let r = await verify({ dir: repo, skipScripts: true });
  ok("an unreserved declared port FAILS verify", r.ok === false && r.problems.length === 2);
  ok("the failure prints the exact fix", /portbook reserve --project demoapp --port 46500/.test(r.problems[0]));

  await cli("reserve", "--project", "demoapp", "--port", "46500");
  await cli("reserve", "--project", "demoapp", "--port", "46501");
  r = await verify({ dir: repo, skipScripts: true });
  ok("verify PASSES once every declared port is reserved", r.ok === true && r.checks.every((c) => c.status === "ok"));

  // Someone else's hold on a port you declared is a conflict, not a free port.
  await cli("release", "--port", "46501");
  await cli("reserve", "--project", "someoneelse", "--port", "46501");
  r = await verify({ dir: repo, skipScripts: true });
  ok("a port held by ANOTHER project fails as a conflict", r.ok === false && r.checks.some((c) => c.status === "wrong-project" && c.heldBy === "someoneelse"));
  ok("the conflict tells you to ask, not to take", /portbook request --port 46501/.test(r.problems.join("\n")));

  // A missing declaration is itself the failure — that's what makes this a gate.
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "portbook-bare-"));
  ok("a repo with no .portbook.json fails verify", (await verify({ dir: bare })).ok === false);

  // Hardcoded ports in package.json scripts: warning by default, failure under --strict.
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { dev: "vite --port 3000", start: "node s.js" } }));
  ok("package.json literals are found", scanPackageScripts(repo).some((h) => h.port === 3000));
  await cli("release", "--port", "46501"); await cli("reserve", "--project", "demoapp", "--port", "46501");
  r = await verify({ dir: repo });
  ok("an undeclared hardcoded port is a WARNING by default", r.ok === true && r.warnings.some((w) => /3000/.test(w)));
  r = await verify({ dir: repo, strict: true });
  ok("--strict promotes it to a failure", r.ok === false && r.problems.some((p) => /3000/.test(p)));

  // And through the CLI, with the exit code a pre-commit hook actually gates on.
  const cliRun = await pexec(process.execPath, [BIN, "verify"], { env, cwd: repo, timeout: 30000 }).then(() => 0).catch((e) => e.code);
  ok("CLI verify exits 0 when the repo obeys", cliRun === 0);
  const cliStrict = await pexec(process.execPath, [BIN, "verify", "--strict"], { env, cwd: repo, timeout: 30000 }).then(() => 0).catch((e) => e.code);
  ok("CLI verify --strict exits 1 on a hardcoded port", cliStrict === 1);
  const cliBare = await pexec(process.execPath, [BIN, "verify"], { env, cwd: bare, timeout: 30000 }).then(() => 0).catch((e) => e.code);
  ok("CLI verify exits 1 in an undeclared repo", cliBare === 1);
}

console.log(`\nguard: ${pass} passed, ${fail} failed`);
try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
if (fail) process.exit(1);
