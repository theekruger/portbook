// portbook machine coordinator — the layer UNDER the port registry.
//
// The registry answers "is this port free?". This module answers the questions that decide
// whether a port can exist at all on a dev box that runs containers and VMs:
//
//   • Which WSL distro is up, and is it actually READY? (booted ≠ responsive)
//   • Where is the LIVE containerd socket? The path MOVES — Docker-managed vs k3s-managed vs
//     Rancher-managed — and a tool's DEFAULT socket is often wrong. On this machine `nerdctl`
//     defaults to /run/k3s/containerd/containerd.sock, which does not exist, while the live socket
//     is /var/run/docker/containerd/containerd.sock. Every agent rediscovers this the hard way,
//     usually by reading a confusing `cannot access socket` error.
//   • Is buildkitd healthy, and how do I start it HERE (the init system differs per distro)?
//   • What images exist in which containerd namespace, and how do I roll one into k3s?
//
// Everything runs INSIDE a WSL distro via `wsl.exe -d <name> -e sh -c` — that is where the unix
// sockets live. Everything is best-effort and never throws: a missing runtime yields an empty or
// false result, exactly like environments.js.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getWsl, runningDistros } from "./wsl.js";

const pexec = promisify(execFile);

const onWindows = () => process.platform === "win32";

// $PORTBOOK_NO_WSL=1 is the repo-wide escape hatch (see wsl.js): it skips every WSL PROBE. It does
// NOT disable WSL ACTIONS — `portbook wsl start/stop` still work, because those are exactly what
// you reach for when the probes are too slow. Probes only.
const probing = () => !(process.env.PORTBOOK_NO_WSL && process.platform === "win32");

// ── pure parsers (unit-testable on any OS) ─────────────────────────────────────────────────────────

// Parse `nerdctl version` / `containerd --version` output into {tool: {version, revision}}.
//
// The output is a two-level structure whose level names vary by tool and version:
//   Client:
//    Version:	v2.2.2            ← no tool header, so it belongs to the SECTION
//    buildctl:
//     Version:	v0.28.1          ← a tool header, so it belongs to the TOOL
//   Server:
//    containerd:
//     Version:	v2.3.2
// A header line is a bare `word:`; the indentation tells section (column 0) from tool (indented).
// Fields are `Version:` / `Git commit:` / `GitCommit:`. We keep the LAST value seen per key, so the
// Server's containerd wins over the Client's — which is the one an operator actually wants.
export function parseVersionBlocks(text) {
  const out = {};
  let section = null, tool = null;
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const line = raw.trim();
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0 && line.endsWith(":")) { section = line.slice(0, -1); tool = null; continue; }
    const head = line.match(/^([A-Za-z0-9_.-]+):$/);
    if (head) { tool = head[1]; continue; }
    const v = line.match(/^Version:\s*(\S+)$/);
    const g = line.match(/^Git\s*[Cc]ommit:\s*(\S+)$/);
    if (!v && !g) continue;
    const key = tool || section || "unknown";
    const bucket = (out[key] ||= { version: null, revision: null });
    if (v) bucket.version = v[1];
    if (g) bucket.revision = g[1];
  }
  return out;
}

// Parse `nerdctl images --format json` — JSONL, ONE OBJECT PER LINE (not a JSON array). A torn
// final line (a build racing the read) is skipped, never fatal.
export function parseNerdctlImages(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(t); } catch { continue; }
    out.push({
      repository: o.Repository || "",
      tag: o.Tag || "",
      name: o.Name || "",
      id: o.ID || "",
      digest: o.Digest || "",
      size: o.Size || "",
      platform: o.Platform || "",
    });
  }
  return out;
}

// Parse `kubectl config get-contexts` — a header row then one row per context. The CURRENT column
// holds `*` for the active context; NAMESPACE is often empty, so columns are read positionally
// from a whitespace split and the trailing empty is harmless.
export function parseKubectlContexts(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const rows = [];
  for (const line of lines.slice(1)) {
    const t = line.trim();
    const current = t.startsWith("*");
    const parts = t.replace(/^\*\s*/, "").split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    rows.push({ name: parts[0], cluster: parts[1] || "", authInfo: parts[2] || "", namespace: parts[3] || "", current });
  }
  return rows;
}

// Parse OpenRC `rc-service <svc> status` output: " * status: started" / "status: stopped".
// The service name and the wording are locale-dependent, so we look for the status word only.
export function parseRcStatus(text) {
  const t = String(text);
  const m = t.match(/status:\s*(\S+)/i);
  const state = m ? m[1].toLowerCase() : null;
  return { state, running: state === "started", raw: t.trim() };
}

// Split an image reference into repository + tag (or digest). A colon in the REGISTRY PORT is not
// a tag separator — only a colon AFTER the last slash is.
export function parseImageRef(ref) {
  const s = String(ref || "").trim();
  if (!s) return null;
  if (s.includes("@")) {
    const [repository, digest] = s.split("@");
    return { repository, tag: null, digest };
  }
  const slash = s.lastIndexOf("/");
  const colon = s.lastIndexOf(":");
  if (colon > slash) return { repository: s.slice(0, colon), tag: s.slice(colon + 1), digest: null };
  return { repository: s, tag: null, digest: null };
}

// Quote a POSIX path/arg for `sh -c`. Everything interpolated into a shell string goes through this.
const shellQuote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";

// ── shell-out wrappers (Windows only; every failure is a value, never a throw) ─────────────────────

// Run a command and capture it WITHOUT throwing. execFile rejects on a nonzero exit, a timeout
// (which kills the child), or a spawn error — we fold all three into one shape.
async function run(file, args, { timeout = 10000, cwd } = {}) {
  try {
    const { stdout, stderr } = await pexec(file, args, { timeout, cwd, maxBuffer: 1 << 24 });
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false };
  } catch (e) {
    return {
      ok: false,
      code: typeof e?.code === "number" ? e.code : 1,
      stdout: String(e?.stdout || ""),
      stderr: String(e?.stderr || e?.message || ""),
      timedOut: !!e?.killed || e?.signal === "SIGTERM",
    };
  }
}

// Run a POSIX shell command INSIDE a WSL distro — the only way to reach the unix sockets the
// container runtimes live behind. `distro` may be null to use the default distro.
export async function wslExec(distro, shell, opts = {}) {
  if (!onWindows() || !probing()) return { ok: false, code: 1, stdout: "", stderr: "wsl probing disabled", timedOut: false };
  const args = distro ? ["-d", distro, "-e", "sh", "-c", shell] : ["-e", "sh", "-c", shell];
  return run("wsl.exe", args, { timeout: opts.timeout ?? 15000 });
}

// ── WSL distro lifecycle ───────────────────────────────────────────────────────────────────────────

// The distros that are up RIGHT NOW. `wsl -l --running -q` prints names only, which is
// locale-independent — the STATE column of `wsl -l -v` is localized ("Wird ausgeführt") and
// cannot be matched reliably.
async function upDistros() {
  const names = await runningDistros();
  return new Set(names);
}

// Is this distro actually RESPONSIBLE? `wsl -l -v` says "Running" the moment the VM starts —
// before the distro's init, mounts, or PATH are usable. A readiness probe asks the distro to
// answer and times out: a distro that can't answer in time is not ready, and saying "Running"
// when it is not is exactly the lie this module exists to stop telling.
export async function wslReady(distro, opts = {}) {
  const r = await wslExec(distro, "printf ready", { timeout: opts.timeoutMs ?? 6000 });
  return { distro, ready: r.ok && r.stdout.trim() === "ready", timedOut: !!r.timedOut };
}

// Every installed distro with its state, version, and readiness.
//
// READINESS IS ONLY PROBED FOR ALREADY-RUNNING DISTROS. `wsl -d <stopped>` BOOTS the distro — a
// slow, surprising side effect an innocent `portbook machine` must never trigger.
export async function wslDistros(opts = {}) {
  if (!onWindows()) return [];
  const up = await upDistros();
  const rows = await getWsl();
  const out = [];
  for (const d of rows) {
    const running = up.has(d.name);
    let ready = false, probeMs = null;
    if (running) {
      const t0 = Date.now();
      const r = await wslExec(d.name, "printf ready", { timeout: opts.timeoutMs ?? 6000 });
      probeMs = Date.now() - t0;
      ready = r.ok && r.stdout.trim() === "ready";
    }
    out.push({ name: d.name, state: d.state, version: d.version, default: d.default, running, ready, probeMs });
  }
  return out;
}

// Boot a distro. `wsl -d <name> -e true` starts it and returns; the distro stays up afterwards.
export async function startWsl(distro) {
  if (!onWindows()) return { ok: false, distro, error: "wsl is Windows-only" };
  const r = await run("wsl.exe", ["-d", distro, "-e", "true"], { timeout: 60000 });
  return { ok: r.ok, distro, error: r.ok ? null : (r.stderr.trim() || `exit ${r.code}`) };
}

// Shut a distro down. `--terminate` stops ONE distro (freeing its memory) and leaves the others
// running; `--shutdown` would stop the whole WSL VM — too broad for a per-distro verb.
export async function stopWsl(distro) {
  if (!onWindows()) return { ok: false, distro, error: "wsl is Windows-only" };
  const r = await run("wsl.exe", ["--terminate", distro], { timeout: 30000 });
  return { ok: r.ok, distro, error: r.ok ? null : (r.stderr.trim() || `exit ${r.code}`) };
}

// ── containerd socket discovery ───────────────────────────────────────────────────────────────────

// The containerd socket path is NOT stable — it depends on who started containerd:
//   /var/run/docker/containerd/  — Docker-managed (and Rancher Desktop's Docker compatibility)
//   /run/k3s/containerd/         — k3s-managed
//   /run/containerd/             — plain containerd
//   /run/kubelet/containerd/     — some kubelet distributions
// We probe them in that order and keep the FIRST ONE THAT ANSWERS. Existence alone is not proof:
// a stale socket file survives a crashed daemon, and a client talking to it fails confusingly.
export const CONTAINERD_SOCKET_CANDIDATES = [
  "/var/run/docker/containerd/containerd.sock",
  "/run/k3s/containerd/containerd.sock",
  "/run/containerd/containerd.sock",
  "/run/kubelet/containerd/containerd.sock",
  "/run/user/1000/containerd/containerd.sock",
];

// buildkitd's own socket. A standalone buildkitd defaults to /run/buildkit/buildkitd.sock; the
// containerd-worker buildkitd in Rancher Desktop uses the same path.
export const BUILDKIT_SOCKET_CANDIDATES = [
  "/run/buildkit/buildkitd.sock",
  "/run/k3s/containerd/buildkitd.sock",
  "/var/run/buildkit/buildkitd.sock",
];

// Probe ONE candidate containerd socket: does the socket FILE exist, and does containerd ANSWER
// on it? Both signals are needed and neither alone is sufficient.
export async function probeContainerd(distro, socket) {
  const present = await wslExec(distro, `test -S ${shellQuote(socket)} && echo yes || echo no`, { timeout: 5000 });
  const isPresent = present.ok && present.stdout.trim() === "yes";
  if (!isPresent) return { socket, present: false, alive: false, version: null };
  const v = await wslExec(distro, `nerdctl --address ${shellQuote(socket)} version`, { timeout: 12000 });
  const blocks = parseVersionBlocks(v.stdout);
  const version = blocks.containerd?.version || null;
  return {
    socket,
    present: true,
    alive: v.ok && !!(version || blocks.Client?.version),
    version,
    client: blocks.Client?.version || null,
    buildctl: blocks.buildctl?.version || null,
  };
}

// Find the LIVE containerd socket. This is the canonicalization step: it turns
// `nerdctl: cannot access socket "/run/k3s/containerd/containerd.sock"` into the exact
// `--address` argument that works.
export async function discoverContainerd(opts = {}) {
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { distro: null, socket: null, candidates: [], reason: "no WSL distro available" };
  const candidates = opts.candidates || CONTAINERD_SOCKET_CANDIDATES;
  const probes = [];
  for (const socket of candidates) {
    const p = await probeContainerd(distro, socket);
    probes.push(p);
    if (p.alive) {
      return { distro, socket, version: p.version, client: p.client, buildctl: p.buildctl, candidates: probes };
    }
  }
  return { distro, socket: null, candidates: probes, reason: "no containerd socket answered" };
}

// Pick the distro to run machine commands in: the first RUNNING distro with a live containerd;
// otherwise the first running distro; otherwise null.
export async function pickDistro(opts = {}) {
  if (opts.distro) return opts.distro;
  if (!onWindows() || !probing()) return null;
  const up = await runningDistros();
  if (!up.length) return null;
  for (const name of up) {
    for (const socket of CONTAINERD_SOCKET_CANDIDATES) {
      const exists = await wslExec(name, `test -S ${shellQuote(socket)} && echo yes || echo no`, { timeout: 4000 });
      if (!exists.ok || exists.stdout.trim() !== "yes") continue;
      const v = await wslExec(name, `nerdctl --address ${shellQuote(socket)} version`, { timeout: 8000 });
      if (v.ok && v.stdout.includes("containerd")) return name;
    }
  }
  return up[0];
}

// ── buildkitd ─────────────────────────────────────────────────────────────────────────────────────

// Buildkitd on a machine comes in TWO shapes, and confusing them is the source of most
// "buildkit is broken" reports:
//
//   • a STANDALONE daemon with a unix socket on the host (`/run/buildkit/buildkitd.sock`).
//     `nerdctl build` and `buildctl` talk to it through that socket.
//   • a CONTAINER-MANAGED daemon — Rancher Desktop's builder, or a k3s `k3s-builder` DaemonSet —
//     which exposes NO host socket at all and is reached over the network.
//
// So "is buildkitd up?" has to ask about BOTH. A machine whose only buildkitd is the container
// one has a perfectly healthy builder and no socket — and reporting "no socket" for it is wrong.
export async function buildkitStatus(opts = {}) {
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { distro: null, socket: null, socketAlive: false, alive: false, mode: null, workers: 0, containers: [], candidates: [] };

  // 1. the standalone daemon, through its socket. Two independent signals: the socket FILE exists,
  //    and buildctl can talk to it (`buildctl --addr ... debug workers` answers only when the
  //    daemon is up). The second matters — buildkitd leaves its socket behind when it dies.
  const candidates = opts.candidates || BUILDKIT_SOCKET_CANDIDATES;
  const probes = [];
  let socket = null, socketAlive = false, workers = 0;
  for (const c of candidates) {
    const exists = await wslExec(distro, `test -S ${shellQuote(c)} && echo yes || echo no`, { timeout: 5000 });
    const present = exists.ok && exists.stdout.trim() === "yes";
    let alive = false, w = 0, error = null;
    if (present) {
      const r = await wslExec(distro, `buildctl --addr ${shellQuote("unix://" + c)} debug workers`, { timeout: 12000 });
      if (r.ok) {
        alive = true;
        w = (r.stdout.match(/id:\s*\S+/g) || []).length;
      } else {
        error = (r.stderr || r.stdout).trim().split(/\r?\n/)[0] || "buildctl could not reach buildkitd";
      }
    }
    probes.push({ socket: c, present, alive, workers: w, error });
    if (alive) { socket = c; socketAlive = true; workers = w; break; }
  }

  // 2. the container-managed builder — no host socket involved.
  const cdi = await discoverContainerd({ distro });
  const containers = await findBuildkitContainers(distro, cdi.socket);
  const running = containers.filter((c) => c.running);

  const alive = socketAlive || running.length > 0;
  return {
    distro,
    socket,
    socketAlive,
    workers,
    alive,
    mode: socketAlive ? "socket" : running.length ? "container" : null,
    owner: running[0] || null,
    containers,
    candidates: probes,
  };
}

// Start buildkitd — but NEVER at the cost of breaking a buildkitd that already owns the socket.
//
// THE RULE THIS EXISTS TO ENFORCE: a socket has ONE owner. Starting a second buildkitd on a path
// a live daemon already binds SHADOWS the first daemon's listener — the first keeps running with
// an orphaned inode, the second may crash-loop, and the socket ends up answering nobody. That is
// not a hypothetical: it is exactly what happened on this machine when the openrc service and
// Rancher Desktop's buildkitd container both wanted /run/buildkit/buildkitd.sock.
//
// So the order of decisions is:
//
//   1. buildkitd already ANSWERS → nothing to do. Report it; touch nothing.
//   2. a buildkitd is RUNNING but NOT answering → a CONFLICT. Report the pids/containers and
//      REFUSE to start a second daemon. Fixing that means repairing the owner, not adding a
//      rival.
//   3. nothing running → start it, using the DISCOVERED containerd socket (never a hardcoded
//      path — a stale path is the classic reason a buildkitd starts and immediately dies).
//
// Readiness decides success, never the exit code: OpenRC returns 0 even when the daemon then
// fails to come up.
export async function startBuildkit(opts = {}) {
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { ok: false, distro: null, strategy: null, error: "no WSL distro available" };

  // 1. already healthy — through a socket OR as a container? Then there is nothing to start.
  const before = await buildkitStatus({ distro });
  if (before.alive) {
    return {
      ok: true,
      distro,
      strategy: before.mode === "socket" ? "already-running-socket" : "already-running-container",
      supervised: true,
      socket: before.socket,
      owner: before.owner,
      tried: [],
      unchanged: true,
    };
  }

  const cdi = await discoverContainerd({ distro });
  const containerdSock = cdi.socket;

  // 2. a buildkitd PROCESS is running but neither a socket nor a container answers. That is a
  //    conflict: a second daemon on the same path would SHADOW the first one's listener and break
  //    the very thing we are trying to repair. Report it; do not add a rival.
  const procs = await findBuildkitProcesses(distro);
  if (procs.length) {
    return {
      ok: false,
      distro,
      strategy: null,
      supervised: false,
      error: "a buildkitd process is running but no socket or container answers for it — refusing to start a second one",
      processes: procs,
      hint: "the running daemon owns a socket path this module does not know about — inspect it before starting anything else",
    };
  }

  // 3. nothing running → start it, against the DISCOVERED containerd socket.
  const socket = before.candidates?.find((c) => c.present)?.socket || BUILDKIT_SOCKET_CANDIDATES[0];
  const worker = containerdSock
    ? `--containerd-worker=true --containerd-worker-addr=${containerdSock} --containerd-worker-gc --oci-worker=false`
    : "--containerd-worker=false --oci-worker=false";

  const strategies = [];
  // A buildkitd CONTAINER that exists but is stopped is the cheapest correct owner to bring back.
  const stopped = before.containers.find((c) => !c.running);
  if (stopped && containerdSock) {
    strategies.push({
      name: "container",
      supervised: true,
      cmd: `nerdctl --address ${shellQuote(containerdSock)} -n ${shellQuote(stopped.namespace)} start ${shellQuote(stopped.id)}`,
    });
  }
  // The init service is only safe to use when it is CONFIGURED for the containerd that is actually
  // live here. A service pointing at a containerd path from an older layout starts a daemon that
  // dies on a respawn loop — and shadows any other buildkitd that owns the socket.
  const configured = await openrcContainerdAddr(distro);
  const configuredMatches = !!configured && !!containerdSock && configured === containerdSock;
  if (configuredMatches) {
    strategies.push({ name: "openrc", supervised: true, cmd: "RC_SVCNAME=buildkitd /sbin/rc-service buildkitd start" });
  }
  strategies.push({
    name: "native",
    supervised: false,
    cmd: `nohup /usr/local/bin/buildkitd --addr=unix://${socket} ${worker} >/var/log/portbook-buildkitd.log 2>&1 &`,
  });

  const tried = [];
  for (const s of strategies) {
    const r = await wslExec(distro, s.cmd, { timeout: 60000 });
    tried.push({ strategy: s.name, exitCode: r.code, stderr: r.stderr.trim().split(/\r?\n/)[0] || null });
    const st = await waitForBuildkit(distro, opts.timeoutMs ?? 20000);
    if (st.alive) {
      return {
        ok: true, distro, strategy: s.name, supervised: s.supervised, socket: st.socket, tried,
        configuredContainerd: configured || null, liveContainerd: containerdSock,
      };
    }
  }
  return {
    ok: false, distro, strategy: null, supervised: false,
    error: "buildkitd did not come up",
    tried,
    configuredContainerd: configured || null,
    liveContainerd: containerdSock,
    hint: configured && containerdSock && configured !== containerdSock
      ? `the buildkitd service is configured for ${configured}, but the live containerd is ${containerdSock}`
      : undefined,
  };
}

// The buildkitd processes running inside a distro, read straight from /proc (pgrep is not
// guaranteed to exist). This is the check that stops a second daemon from shadowing the first.
//
// The probe's OWN shell mentions "buildkitd" in its command line, so the match is deliberately
// narrow: the command must look like a buildkitd INVOCATION (a path ending in buildkitd, then
// arguments), not merely a string that contains the word.
export async function findBuildkitProcesses(distro) {
  const script = "for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case \"$c\" in */buildkitd\\ *|*/buildkitd) echo \"$p $c\";; esac; done";
  const r = await wslExec(distro, script, { timeout: 15000 });
  if (!r.ok) return [];
  const out = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const t = line.trim();
    const m = t.match(/^\/proc\/(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2].trim();
    // The first token must BE the buildkitd binary — "sh -c ... buildkitd ..." is not a daemon.
    const first = cmd.split(/\s+/)[0] || "";
    if (!/\/buildkitd$/.test(first)) continue;
    out.push({ pid: Number(m[1]), cmd });
  }
  return out;
}

// Parse `nerdctl ps -a` output into container rows, keeping only the ones that look like a
// buildkitd. The default table format pads columns with spaces and leaves the IMAGE/NAMES columns
// empty for some runtimes, so the row is matched by its ID and the "Up" marker rather than by
// fixed column offsets.
export function parseBuildkitContainers(text, namespace) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("CONTAINER ID")) continue;
    if (!/buildkit/i.test(t)) continue;
    out.push({ id: t.split(/\s+/)[0], namespace, running: /\bUp\b/.test(t), line: t });
  }
  return out;
}

// Buildkitd CONTAINERS, across every containerd namespace. On a Rancher Desktop machine buildkitd
// usually runs as a CONTAINER, not a native daemon — and that container is the socket's owner.
export async function findBuildkitContainers(distro, socket) {
  if (!socket) return [];
  const nsRes = await wslExec(distro, `nerdctl --address ${shellQuote(socket)} namespace list -q`, { timeout: 10000 });
  const namespaces = nsRes.ok ? nsRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : ["moby"];
  const out = [];
  for (const ns of namespaces) {
    const r = await wslExec(distro, `nerdctl --address ${shellQuote(socket)} -n ${shellQuote(ns)} ps -a 2>/dev/null`, { timeout: 20000 });
    if (!r.ok) continue;
    out.push(...parseBuildkitContainers(r.stdout, ns));
  }
  return out;
}

// The containerd address an init service is CONFIGURED to use. A stale value here is the classic
// cause of a buildkitd that starts and immediately dies: the service points at a containerd socket
// path from a previous layout that no longer exists.
export async function openrcContainerdAddr(distro) {
  const r = await wslExec(distro, "grep -hE 'containerd-worker-addr=' /etc/conf.d/buildkitd /etc/init.d/buildkitd 2>/dev/null | head -1", { timeout: 8000 });
  if (!r.ok) return null;
  const m = r.stdout.match(/containerd-worker-addr=([^\s"']+)/);
  return m ? m[1] : null;
}

// How long has the distro been up? A WSL distro's /run is a tmpfs, so a fresh boot has almost
// nothing in it and every runtime socket is missing until the init sequence brings them up.
// Reporting "no containerd socket" during that window is true and useless: the machine is
// BOOTING, not misconfigured, and the two call for opposite responses.
export async function distroUptimeSec(distro) {
  const r = await wslExec(distro, "cut -d' ' -f1 /proc/uptime 2>/dev/null", { timeout: 5000 });
  if (!r.ok) return null;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) ? Math.floor(n) : null;
}

// Poll until buildkitd answers, or the deadline passes. Returns the same shape as buildkitStatus.
export async function waitForBuildkit(distro, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  do {
    last = await buildkitStatus({ distro });
    if (last.alive) return last;
    await new Promise((r) => setTimeout(r, 1000));
  } while (Date.now() < deadline);
  return last;
}

// ── images & kubernetes ───────────────────────────────────────────────────────────────────────────

// Images in a containerd namespace (`k8s.io` is where a k3s cluster keeps its images).
export async function listImages(opts = {}) {
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { distro: null, namespace: opts.namespace || "k8s.io", images: [], error: "no WSL distro available" };
  const ns = opts.namespace || "k8s.io";
  const addr = opts.socket || (await discoverContainerd({ distro })).socket;
  if (!addr) return { distro, namespace: ns, images: [], error: "no live containerd socket" };
  const r = await wslExec(distro, `nerdctl --address ${shellQuote(addr)} -n ${shellQuote(ns)} images --format json`, { timeout: 20000 });
  if (!r.ok) return { distro, namespace: ns, images: [], error: (r.stderr || r.stdout).trim().split(/\r?\n/)[0] || "nerdctl images failed" };
  return { distro, namespace: ns, socket: addr, images: parseNerdctlImages(r.stdout) };
}

// The kubernetes context this machine talks to, and whether it answers.
export async function k8sStatus(opts = {}) {
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { distro: null, reachable: false, contexts: [], namespaces: [], reason: "no WSL distro available" };
  const ctx = await wslExec(distro, "kubectl config current-context", { timeout: 10000 });
  const contexts = await wslExec(distro, "kubectl config get-contexts", { timeout: 10000 });
  const ns = await wslExec(distro, "kubectl get ns -o name", { timeout: 15000 });
  const current = ctx.ok ? ctx.stdout.trim() : "";
  const namespaces = ns.ok
    ? ns.stdout.split(/\r?\n/).map((s) => s.trim().replace(/^namespace\//, "")).filter(Boolean)
    : [];
  return {
    distro,
    reachable: ns.ok,
    current: current || null,
    contexts: parseKubectlContexts(contexts.stdout),
    namespaces,
    reason: ns.ok ? null : (ns.stderr || ns.stdout).trim().split(/\r?\n/)[0] || "kubectl get ns failed",
  };
}

// ── rollout (image → k3s) ─────────────────────────────────────────────────────────────────────────

// Plan an image rollout for a Deployment. DRY BY DEFAULT: the caller must pass `apply: true` to
// mutate the cluster. A rollout rewrites a live Deployment's image — a production-shaped side
// effect — so plan/apply splits it into a reviewable step and an explicit one.
export async function planRollout(opts = {}) {
  const { namespace, deployment, image } = opts;
  if (!namespace) throw new Error("rollout requires --namespace");
  if (!deployment) throw new Error("rollout requires --deployment");
  if (!image) throw new Error("rollout requires --image");
  const distro = opts.distro || (await pickDistro(opts));
  if (!distro) return { ok: false, error: "no WSL distro available" };
  const ns = shellQuote(namespace), dep = shellQuote(deployment);
  const cur = await wslExec(
    distro,
    `kubectl -n ${ns} get deployment ${dep} -o jsonpath='{range .spec.template.spec.containers[*]}{.name}={.image}{"\\n"}{end}'`,
    { timeout: 20000 }
  );
  if (!cur.ok) {
    return { ok: false, error: (cur.stderr || cur.stdout).trim().split(/\r?\n/)[0] || "deployment not found", namespace, deployment };
  }
  const containers = cur.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf("=");
    return { name: i < 0 ? l : l.slice(0, i), image: i < 0 ? "" : l.slice(i + 1) };
  });
  if (!containers.length) return { ok: false, error: "deployment has no containers", namespace, deployment };
  const wanted = opts.container ? containers.find((c) => c.name === opts.container) : containers[0];
  if (!wanted) return { ok: false, error: `no container named "${opts.container}" in ${namespace}/${deployment}`, namespace, deployment };
  const newImage = image;
  const changed = wanted.image !== newImage;
  return {
    ok: true,
    namespace,
    deployment,
    container: wanted.name,
    currentImage: wanted.image,
    newImage,
    changed,
    commands: [
      `kubectl -n ${namespace} set image deployment/${deployment} ${wanted.name}=${newImage}`,
      `kubectl -n ${namespace} rollout status deployment/${deployment}`,
    ],
  };
}

// Apply a rollout plan produced by planRollout. Mutates the cluster — the caller decides.
export async function applyRollout(plan, opts = {}) {
  if (!plan?.ok) return { ok: false, error: plan?.error || "no plan to apply" };
  const distro = opts.distro || plan.distro || (await pickDistro(opts));
  if (!distro) return { ok: false, error: "no WSL distro available" };
  const ns = shellQuote(plan.namespace), dep = shellQuote(plan.deployment);
  const set = await wslExec(distro, `kubectl -n ${ns} set image deployment/${dep} ${shellQuote(plan.container)}=${shellQuote(plan.newImage)}`, { timeout: 30000 });
  if (!set.ok) return { ok: false, error: (set.stderr || set.stdout).trim().split(/\r?\n/)[0] || "set image failed" };
  const status = await wslExec(distro, `kubectl -n ${ns} rollout status deployment/${dep} --timeout=${opts.timeoutSec ?? 120}s`, { timeout: (opts.timeoutSec ?? 120) * 1000 + 10000 });
  return {
    ok: status.ok,
    error: status.ok ? null : (status.stderr || status.stdout).trim().split(/\r?\n/)[0] || "rollout did not complete",
    output: status.stdout.trim(),
  };
}

// ── the umbrella ──────────────────────────────────────────────────────────────────────────────────

// The whole machine picture in one pass: distros and their readiness, the live containerd
// socket, buildkitd's health, and the kubernetes context. Every section is independently
// best-effort — one missing runtime never hides the others.
export async function machineOverview(opts = {}) {
  const distros = await wslDistros(opts);
  const distro = opts.distro || (await pickDistro(opts));
  const uptimeSec = distro ? await distroUptimeSec(distro) : null;
  // A distro that came up seconds ago has not finished its init sequence: /run is empty, no
  // runtime socket exists yet, and "no containerd socket answered" is the wrong conclusion. Say
  // BOOTING instead — the machine is not misconfigured, it is still starting.
  const booting = uptimeSec != null && uptimeSec < 120;
  const containerd = await discoverContainerd({ ...opts, distro });
  const buildkit = await buildkitStatus({ ...opts, distro });
  const k8s = await k8sStatus({ ...opts, distro });
  if (booting) {
    for (const s of [containerd, buildkit, k8s]) if (s && !s.socket && !s.alive) s.booting = true;
  }
  return {
    at: new Date().toISOString(),
    platform: process.platform,
    distro,
    uptimeSec,
    booting,
    distros,
    containerd,
    buildkit,
    k8s,
  };
}
