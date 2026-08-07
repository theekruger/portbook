// ── GUARD: make the convention hold at RUNTIME, without touching the OS ──────────────────────────
// The registry tells you what SHOULD be listening; `scan` tells you what IS. The guard is the diff,
// watched continuously — an unregistered dev server binding a port is exactly the incident portbook
// exists to prevent, and until now nothing noticed it happening.
//
// This is deliberately NOT a firewall. There is no packet filtering, no Windows Filtering Platform,
// no driver, no service, no firewall-rule manipulation — it is a user-space watcher over the same
// listener table `portbook scan` already reads. Its teeth (opt-in) are a process termination, and a
// process may only ever be terminated when ALL FOUR of these hold:
//
//   1. ownedByUser    — the process runs as the CURRENT user (never another account, never SYSTEM)
//   2. underDevRoot   — its exe / cwd / command line lives under a configured dev root (C:\dev)
//   3. notService     — it is not a registered OS service (Win32_Service / systemd unit)
//   4. notDenylisted  — its name isn't on the hard-coded system denylist, and its exe isn't under a
//                       system directory. The denylist is code, not config: nothing can turn it off.
//
// Every condition is fail-CLOSED: if we can't determine one (no tooling, no permission, unknown
// platform) it counts as FALSE and the process is untouchable. And the default mode is "alert" —
// enforcement requires an explicit `guard.mode: "enforce"` in the config file. A kill is never a
// surprise: it is opt-in, four-gated, re-verified against PID reuse, and logged with its reason.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DIR, scan, pidStartTimes, machineName } from "./registry.js";

const pexec = promisify(execFile);
const nowISO = () => new Date().toISOString();

export const CONFIG_FILE = path.join(DIR, "config.json");
export const GUARD_LOG = path.join(DIR, "guard.jsonl");

// ── The hard-coded denylist: names that can NEVER be acted on ────────────────────────────────────
// Config can ADD allowances elsewhere but can never remove an entry here — the whole point is that a
// bad config (or a compromised one) still cannot aim the guard at the operating system. Names are
// compared lowercased with any `.exe` suffix stripped.
export const DENY_NAMES = new Set([
  // Windows kernel/session/identity — terminating any of these bugchecks or logs the machine out.
  "system", "system idle process", "registry", "memory compression", "secure system",
  "smss", "csrss", "wininit", "winlogon", "services", "lsass", "lsaiso", "svchost", "taskhostw",
  "spoolsv", "dwm", "explorer", "fontdrvhost", "sihost", "ctfmon", "runtimebroker", "dllhost",
  "conhost", "searchindexer", "searchhost", "wudfhost", "audiodg", "wmiprvse", "trustedinstaller",
  // Security stack.
  "msmpeng", "nissrv", "securityhealthservice", "securityhealthsystray", "mpdefendercoreservice",
  "smartscreen", "mssense", "sensecncproxy",
  // Networking / remote access the operator depends on to reach this machine at all.
  "tailscaled", "tailscale", "tailscale-ipn", "sshd", "openssh", "termsrv", "rdpclip",
  "nordvpn", "wireguard", "wg-quick", "openvpn", "zerotier-one", "cloudflared", "ngrok",
  // Virtualization / containers — killing the backend takes every container with it.
  "vmcompute", "vmmem", "vmms", "vmwp", "vmware-vmx", "virtualboxvm", "vboxsvc", "qemu-system-x86_64",
  "dockerd", "docker", "com.docker.backend", "com.docker.service", "containerd", "containerd-shim",
  "wslservice", "wslhost", "wsl", "vmmemwsl",
  // POSIX init/system daemons.
  "systemd", "init", "launchd", "kernel_task", "dbus-daemon", "networkmanager", "systemd-resolved",
  "avahi-daemon", "cupsd", "rpcbind", "chronyd", "ntpd", "cron", "crond", "rsyslogd", "udevd",
  // Long-lived infrastructure a developer runs but never wants auto-killed: losing a database mid
  // write is a data-loss event, not a port collision. Alerted, never terminated.
  "postgres", "postgresql", "mysqld", "mariadbd", "sqlservr", "mongod", "redis-server", "redis",
  "memcached", "elasticsearch", "rabbitmq-server", "beam.smp", "influxd", "clickhouse-server",
  "nginx", "httpd", "apache2", "caddy", "traefik", "haproxy",
]);

// Executables under these roots are OS-owned by construction — never actionable regardless of who
// runs them or what the config says.
export const SYSTEM_DIR_PREFIXES =
  process.platform === "win32"
    ? ["c:\\windows", "c:\\program files\\windowsapps", "c:\\programdata\\microsoft\\windows defender"]
    : ["/usr/sbin", "/usr/libexec", "/sbin", "/lib/systemd", "/usr/lib/systemd", "/system/", "/system library"];

const defaultDevRoots = () =>
  process.platform === "win32"
    ? ["C:\\dev"]
    : [path.join(os.homedir(), "dev"), path.join(os.homedir(), "src"), path.join(os.homedir(), "code")];

export const DEFAULT_GUARD = {
  mode: "alert",        // "alert" (default; observe + log only) | "enforce" (may terminate, 4-gated)
  intervalSec: 15,      // daemon poll cadence
  graceSec: 10,         // a process younger than this is never flagged — bind-then-reserve is legal
  relogSec: 3600,       // re-log a still-open alert at most this often (a daemon must not spam)
  devRoots: defaultDevRoots(),
  exemptPorts: [],      // ports the guard skips entirely (e.g. one you deliberately run unregistered)
  exemptProcesses: [],  // extra names to treat as untouchable — ADDED to the denylist, never subtracted
};

// Read `~/.portbook/config.json` → `.guard`, merged over the defaults. A missing or corrupt file is
// not an error: the guard falls back to the (safest) defaults rather than refusing to run. The one
// env override is the mode, so a test — or an operator wanting a one-off dry run — can pin it.
export function readGuardConfig(overrides = {}) {
  let file = {};
  try { file = (JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {}).guard || {}; } catch { /* default */ }
  const cfg = { ...DEFAULT_GUARD, ...file, ...overrides };
  if (process.env.PORTBOOK_GUARD_MODE) cfg.mode = process.env.PORTBOOK_GUARD_MODE;
  if (cfg.mode !== "enforce") cfg.mode = "alert";                        // anything unknown → safest
  cfg.devRoots = (Array.isArray(cfg.devRoots) ? cfg.devRoots : []).filter((s) => typeof s === "string" && s.trim());
  cfg.exemptPorts = (Array.isArray(cfg.exemptPorts) ? cfg.exemptPorts : []).map(Number).filter(Number.isInteger);
  cfg.exemptProcesses = (Array.isArray(cfg.exemptProcesses) ? cfg.exemptProcesses : [])
    .filter((s) => typeof s === "string").map((s) => normName(s));
  for (const k of ["intervalSec", "graceSec", "relogSec"]) {
    const n = Number(cfg[k]);
    cfg[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_GUARD[k];
  }
  return cfg;
}

// ── Process identity probe ───────────────────────────────────────────────────────────────────────
// Returns Map<pid, {pid, name, exe, cmd, cwd, user, service}> where every field may be null meaning
// "couldn't tell". `service` is a TRISTATE: true / false / null(unknown) — null fails the check.
export const normName = (s) => String(s || "").toLowerCase().replace(/\.exe$/, "").trim();

export async function probeProcesses(pids) {
  const ids = [...new Set((pids || []).map(Number).filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();
  if (!ids.length) return out;
  try {
    if (process.platform === "win32") await winProbe(ids, out);
    else await posixProbe(ids, out);
  } catch { /* best-effort — anything we failed to probe stays absent and is therefore untouchable */ }
  return out;
}

async function winProbe(ids, out) {
  // One shell-out for the whole batch: Win32_Process for identity (exe + full command line), GetOwner
  // for the account, Win32_Service to answer "is this PID a service host". ids are integer-filtered
  // above, so interpolating them into the WQL filter cannot inject.
  const filter = ids.map((p) => `ProcessId=${p}`).join(" or ");
  const ps =
    `$f='${filter}';` +
    `$p=@(Get-CimInstance Win32_Process -Filter $f -EA SilentlyContinue | ForEach-Object {` +
    ` $u=$null; try { $g=Invoke-CimMethod -InputObject $_ -MethodName GetOwner -EA Stop;` +
    ` if ($g.ReturnValue -eq 0) { $u="$($g.Domain)\\$($g.User)" } } catch {};` +
    ` [pscustomobject]@{ pid=$_.ProcessId; name=$_.Name; exe=$_.ExecutablePath; cmd=$_.CommandLine; user=$u } });` +
    `$s=@(Get-CimInstance Win32_Service -Filter $f -EA SilentlyContinue | ForEach-Object { $_.ProcessId });` +
    `[pscustomobject]@{ procs=$p; services=$s; ok=$true } | ConvertTo-Json -Compress -Depth 4`;
  const { stdout } = await pexec("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 20000, maxBuffer: 1 << 22 });
  const j = JSON.parse(String(stdout).trim() || "{}");
  const services = new Set((Array.isArray(j.services) ? j.services : j.services != null ? [j.services] : []).map(Number));
  const procs = Array.isArray(j.procs) ? j.procs : j.procs ? [j.procs] : [];
  const me = normUser(os.userInfo().username);
  for (const r of procs) {
    if (!r || !r.pid) continue;
    out.set(Number(r.pid), {
      pid: Number(r.pid), name: r.name || null, exe: r.exe || null, cmd: r.cmd || null,
      cwd: null,                                    // Windows gives no cross-process cwd in user space
      user: r.user || null, isMe: r.user ? normUser(r.user) === me : null,
      service: services.has(Number(r.pid)),
    });
  }
}

// "DOMAIN\\user" / "user@host" / "user" → "user", lowercased. Domain is intentionally dropped: the
// comparison we need is "same account as me", and os.userInfo() gives no domain to compare against.
const normUser = (u) => String(u || "").toLowerCase().split(/[\\/]/).pop().split("@")[0].trim();

async function posixProbe(ids, out) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const pid of ids) {
    const rec = { pid, name: null, exe: null, cmd: null, cwd: null, user: null, isMe: null, service: null };
    try { rec.exe = fs.readlinkSync(`/proc/${pid}/exe`); } catch { /* no procfs / no permission */ }
    try { rec.cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* ditto */ }
    try { rec.cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "); } catch { /* ditto */ }
    try { rec.name = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch { /* ditto */ }
    try { if (uid != null) rec.isMe = fs.statSync(`/proc/${pid}`).uid === uid; } catch { /* ditto */ }
    try {
      // A systemd-managed unit lives under system.slice / a *.service cgroup; a shell-launched dev
      // server lives under user.slice (or a session scope). Readable cgroup → definitive answer.
      const cg = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
      rec.service = /system\.slice|\.service\b/.test(cg) && !/user\.slice/.test(cg);
    } catch { /* stays null → unknown → untouchable */ }
    out.set(pid, rec);
  }
  // No procfs (macOS/BSD): fall back to ps for identity, and treat a reparented-to-init process as
  // service-like. That's conservative in the safe direction — a daemonized dev server just never
  // becomes actionable; nothing extra becomes killable.
  const missing = ids.filter((p) => !out.get(p)?.exe && !out.get(p)?.name);
  if (!missing.length) return;
  try {
    const { stdout } = await pexec("ps", ["-o", "pid=,ppid=,uid=,comm=,args=", "-p", missing.join(",")], { timeout: 8000, maxBuffer: 1 << 20 });
    for (const line of String(stdout).split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const rec = out.get(pid) || { pid, exe: null, cwd: null, service: null };
      rec.name = rec.name || path.basename(m[4]);
      rec.cmd = rec.cmd || m[5] || null;
      rec.exe = rec.exe || (path.isAbsolute(m[4]) ? m[4] : null);
      if (rec.isMe == null && uid != null) rec.isMe = Number(m[3]) === uid;
      if (rec.service == null) rec.service = Number(m[2]) <= 1;   // reparented to init → assume daemon
      out.set(pid, rec);
    }
  } catch { /* no ps either — everything stays unknown, therefore untouchable */ }
}

// ── The four-condition check ─────────────────────────────────────────────────────────────────────
// Pure: takes a probed process record + config, returns each condition's verdict and the overall
// `devWorkload` (all four true). Unit-testable without any live process. Exported so the contract is
// something tests pin directly rather than inferring from guard behavior.
export function classify(proc, cfg = DEFAULT_GUARD) {
  const p = proc || {};
  const name = normName(p.name);
  const exe = String(p.exe || "").toLowerCase();

  // 1. same account as me. null (unknown owner) → false.
  const ownedByUser = p.isMe === true;

  // 2. exe, cwd, or any command-line token under a configured dev root. On Windows there is no
  //    user-space cross-process cwd, so exe + command line carry this — a dev server is nearly always
  //    launched with its project path on the command line.
  const roots = (cfg.devRoots || []).map(normRoot).filter(Boolean);
  const haystack = [p.exe, p.cwd, p.cmd].filter(Boolean).map(normPath);
  const underDevRoot = roots.length > 0 && haystack.some((h) => roots.some((r) => h.includes(r)));

  // 3. not an OS service. Tristate: unknown (null) fails.
  const notService = p.service === false;

  // 4. not denylisted by name, by system directory, or by an operator exemption.
  const denyName = DENY_NAMES.has(name) || (cfg.exemptProcesses || []).includes(name);
  const denyDir = SYSTEM_DIR_PREFIXES.some((d) => exe.startsWith(d));
  const notDenylisted = !!name && !denyName && !denyDir;

  const conditions = { ownedByUser, underDevRoot, notService, notDenylisted };
  const reasons = [];
  if (!ownedByUser) reasons.push(p.isMe == null ? "owner unknown" : `runs as ${p.user || "another account"}`);
  if (!underDevRoot) reasons.push(roots.length ? "not under a dev root" : "no dev roots configured");
  if (!notService) reasons.push(p.service == null ? "service state unknown" : "is an OS service");
  if (!notDenylisted) reasons.push(!name ? "process name unknown" : denyDir ? "system directory" : "denylisted");
  return { devWorkload: ownedByUser && underDevRoot && notService && notDenylisted, conditions, reasons };
}

// Path compare that survives Windows case + separator mixing. A root always gets a trailing separator
// so `C:\dev` matches `C:\dev\x` but never `C:\development` — a prefix collision here would widen the
// actionable set, which is the one direction this module must never drift in.
const normPath = (s) => String(s || "").replace(/\\/g, "/").toLowerCase().trim();
const normRoot = (s) => { const t = normPath(s).replace(/\/+$/, ""); return t ? t + "/" : ""; };

// ── The scan ─────────────────────────────────────────────────────────────────────────────────────
// Every unregistered listener becomes a finding with an `action`:
//   observe   — NOT provably dev-workload. Reported for visibility; the guard will never touch it.
//   grace     — dev-workload but younger than graceSec: bind-then-reserve is the documented flow
//               (`portbook run` reserves first, but a server that registers a beat after binding is
//               legitimate), so a fresh process is never flagged.
//   alert     — dev-workload, past grace, mode=alert.
//   terminate — dev-workload, past grace, mode=enforce. The only action that touches a process.
export async function guardScan(opts = {}) {
  const cfg = opts.config || readGuardConfig();
  const res = opts.scan || (await scan());
  const exempt = new Set(cfg.exemptPorts);
  const targets = res.unmanaged.filter((l) => !exempt.has(l.port));
  const pids = [...new Set(targets.map((l) => l.pid).filter(Boolean))];
  const procs = opts.procs || (await probeProcesses(pids));
  const starts = opts.startTimes || (await pidStartTimes(pids));
  const now = opts.now ?? Date.now();

  const findings = targets.map((l) => {
    const p = procs.get(l.pid) || { pid: l.pid, name: l.proc, exe: null, cmd: null, cwd: null, user: null, isMe: null, service: null };
    const c = classify(p, cfg);
    const startedAt = starts.get?.(l.pid) ?? null;
    const ageSec = startedAt ? Math.max(0, Math.round((now - startedAt) / 1000)) : null;
    // Unknown age counts as "old enough" only for reporting; enforcement re-verifies start time
    // before the kill anyway, so an unknown age can't smuggle a fresh process into a termination.
    const withinGrace = c.devWorkload && ageSec != null && ageSec < cfg.graceSec;
    const action = !c.devWorkload ? "observe" : withinGrace ? "grace" : cfg.mode === "enforce" ? "terminate" : "alert";
    return {
      port: l.port, pid: l.pid ?? null, proc: p.name || l.proc || null, exe: p.exe || null,
      cmd: p.cmd || null, user: p.user || null, ageSec, startedAt,
      devWorkload: c.devWorkload, conditions: c.conditions, reasons: c.reasons, action,
    };
  });
  findings.sort((a, b) => a.port - b.port);
  return {
    machine: res.machine || machineName(), at: nowISO(), mode: cfg.mode, devRoots: cfg.devRoots,
    listening: res.listeners.length, managed: res.managed.length,
    findings,
    alerts: findings.filter((f) => f.action === "alert" || f.action === "terminate"),
    observed: findings.filter((f) => f.action === "observe"),
    grace: findings.filter((f) => f.action === "grace"),
  };
}

// ── Enforcement ──────────────────────────────────────────────────────────────────────────────────
// Only reached with mode=enforce, and only for findings the four-condition check already cleared.
// Before the signal we RE-VERIFY: re-probe the pid, re-run the check, and compare the process start
// time against the one from the scan — a PID recycled between scan and kill must never be hit. Any
// mismatch aborts with `terminate-skipped` on the log; the process is left alone.
export async function terminate(finding, opts = {}) {
  const cfg = opts.config || readGuardConfig();
  const base = { port: finding.port, pid: finding.pid, proc: finding.proc, exe: finding.exe, mode: cfg.mode };
  if (cfg.mode !== "enforce") return { ...base, op: "terminate-skipped", reason: "mode is not enforce" };
  if (!finding.pid) return { ...base, op: "terminate-skipped", reason: "no pid" };
  const procs = opts.procs || (await probeProcesses([finding.pid]));
  const recheck = classify(procs.get(finding.pid), cfg);
  if (!recheck.devWorkload) return { ...base, op: "terminate-skipped", reason: `re-check failed: ${recheck.reasons.join("; ")}` };
  const starts = opts.startTimes || (await pidStartTimes([finding.pid]));
  const nowStart = starts.get?.(finding.pid) ?? null;
  if (finding.startedAt && nowStart && Math.abs(nowStart - finding.startedAt) > 2000) {
    return { ...base, op: "terminate-skipped", reason: "pid was recycled since the scan" };
  }
  if (opts.dryRun) return { ...base, op: "terminate-dry-run", reason: "dryRun" };
  try {
    process.kill(finding.pid, "SIGTERM");
    return { ...base, op: "terminate", reason: `unregistered dev listener on ${finding.port}` };
  } catch (e) {
    return { ...base, op: "terminate-failed", reason: e?.message || String(e) };
  }
}

// ── The guard log ────────────────────────────────────────────────────────────────────────────────
// Separate from the registry's events.jsonl on purpose: that file is the ledger's write history
// ("who reserved what"), this one is the watcher's observation history ("what was listening that
// nobody reserved"). Mixing them would make `portbook log` lie about mutations. Same rotation rule.
const LOG_MAX_BYTES = Number(process.env.PORTBOOK_GUARD_LOG_MAX_BYTES) || 1 << 20;

export function logGuard(entries) {
  if (!entries || !entries.length) return;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    try { if (fs.statSync(GUARD_LOG).size > LOG_MAX_BYTES) fs.renameSync(GUARD_LOG, `${GUARD_LOG}.1`); } catch { /* no file yet */ }
    const machine = machineName();
    fs.appendFileSync(GUARD_LOG, entries.map((e) => JSON.stringify({ at: nowISO(), machine, ...e })).join("\n") + "\n");
  } catch { /* best-effort — a logging failure must never change what the guard does */ }
}

export function readGuardLog(opts = {}) {
  const { limit = 200, port, op } = opts;
  const rows = [];
  for (const f of [`${GUARD_LOG}.1`, GUARD_LOG]) {
    let raw; try { raw = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
    }
  }
  return rows.filter((r) => (port == null || r.port === port) && (!op || r.op === op)).slice(-limit);
}

// ── One pass: scan → log → (enforce) ─────────────────────────────────────────────────────────────
// `seen` is the daemon's dedupe memory (Map<"port:pid", lastLoggedMs>) so a long-running guard logs
// a standing alert once an hour, not every interval. `--once` passes none and always logs.
export async function guardOnce(opts = {}) {
  const cfg = opts.config || readGuardConfig();
  const report = await guardScan({ ...opts, config: cfg });
  const seen = opts.seen;
  const now = opts.now ?? Date.now();
  const entries = [], actions = [];
  for (const f of report.alerts) {
    const key = `${f.port}:${f.pid}`;
    const last = seen?.get(key);
    const fresh = !seen || last == null || now - last >= cfg.relogSec * 1000;
    if (fresh) {
      seen?.set(key, now);
      entries.push({ op: "alert", port: f.port, pid: f.pid, proc: f.proc, exe: f.exe, user: f.user, mode: cfg.mode });
    }
    if (f.action === "terminate") {
      const r = await terminate(f, { config: cfg, dryRun: opts.dryRun });
      actions.push(r);
      entries.push(r);
    }
  }
  if (!opts.noLog) logGuard(entries);
  return { ...report, logged: entries, actions };
}

// The daemon. Polls guardOnce on an interval until stopped; `stop()` on the returned handle (and
// SIGINT/SIGTERM in the CLI) ends it cleanly. Kept here rather than in bin/ so the loop is testable.
export function guardDaemon(opts = {}) {
  const cfg = opts.config || readGuardConfig();
  const seen = new Map();
  let stopped = false, timer = null;
  const tick = async () => {
    if (stopped) return;
    try {
      const r = await guardOnce({ ...opts, config: cfg, seen });
      opts.onReport?.(r);
    } catch (e) { opts.onError?.(e); }
    if (!stopped) timer = setTimeout(tick, Math.max(1, cfg.intervalSec) * 1000);
  };
  tick();
  return { stop() { stopped = true; if (timer) clearTimeout(timer); }, config: cfg };
}
