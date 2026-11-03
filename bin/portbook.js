#!/usr/bin/env node
import { reserve, release, renew, list, check, gc, scan, annotate, machineName, FILE, reserveBlock, releaseBlock, listBlocks, blockAt, requestPort, inbox, outbox, resolveRequest, addOrigin, listOrigins, originsFor, readEvents } from "../src/registry.js";
import { ecosystem } from "../src/environments.js";
import { wslListenerPorts } from "../src/wsl.js";
import * as tailscale from "../src/tailscale.js";
import { guardOnce, guardDaemon, readGuardConfig, CONFIG_FILE, GUARD_LOG } from "../src/guard.js";
import { verify as verifyRepo, DECL_FILE } from "../src/verify.js";
import { machineOverview, wslDistros, startWsl, stopWsl, buildkitStatus, startBuildkit, listImages, k8sStatus, planRollout, applyRollout } from "../src/machine.js";
import { acquireBuildLock, releaseBuildLock, buildLockState } from "../src/buildlock.js";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}
const num = (v) => (v == null || v === true ? undefined : Number(v)); // lenient — positionals only
// Strict numeric flags: garbage like `--ttl 30s` must fail loudly (exit 1), never silently become
// NaN — which downstream reads as "no ttl/pid", turning a crash-reclaimable hold into a permanent one.
function requireInt(name, v) {
  if (v === undefined) return undefined; // flag not given
  const n = v === true ? NaN : Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid ${name}: ${v === true ? "missing value" : `"${v}"`} — must be a positive integer`);
  return n;
}

const HELP = `portbook — machine-wide port registry (so agents & servers stop colliding)

Usage:
  portbook run --project <name> [--port <p>] [--range <a-b>] [--env PORT] [--ttl <s>] -- <cmd> [args...]
                                                            # reserve → run cmd with $PORT set → release on exit
                                                            # (alias: portbook exec)
  portbook reserve --project <name> [--port <p> | --count <n>] [--range <a-b>]
                   [--purpose "..."] [--owner <agent>] [--pid <pid>] [--ttl <seconds>] [--adopt] [--json]
  portbook release (--project <name> | --port <p> | --id <id>)
  portbook release (--block <id> | --project <name> --blocks)  # release reserved port block(s)
  portbook renew (--project <name> | --port <p> | --id <id>) --ttl <seconds>  # extend a TTL hold in place
  portbook adopt <port> [--project <p>] [--owner <o>] [--purpose "..."]  # claim a running OS/external port
  portbook expose --project <p> --port <local> [--https <tsPort>] [--owner <o>] [--purpose "..."] [--json]
                                                            # reserve <local> + tailscale-serve it as a tailnet HTTPS origin
  portbook origins [--project <p>] [--json]                # recorded tailnet staging origins (project · local · URL · bound?)
  portbook block --project <name> --range <a-b> [--owner <o>] [--purpose "..."]  # claim a port territory
  portbook block --project <name> | portbook blocks [--json]   # list reserved port blocks
  portbook request --port <p> --from <project> [--owner <o>] [--reason "..."] [--json]
                   [--wait [--timeout <sec>]]               # a port you need is HELD — ask, don't clobber
                                                            # --wait blocks for the verdict and claims a grant
  portbook inbox [--project <p>] [--json]                   # pending requests against YOUR holds
  portbook requests --from <project> [--json]               # requests you filed, with verdicts (outbox)
  portbook grant <id> [--note "..."] [--json]               # hand the port over / exempt through your block
  portbook deny <id> [--note "..."] [--json]                # refuse it (your note lands in their outbox)
  portbook list [--project <name>] [--json] [--no-probe]    # reserved ports + live OS state
  portbook scan [--range <a-b>] [--json]                    # what's ACTUALLY listening (host + inside WSL)
  portbook log [--project <p>] [--port <p>] [--op <op>] [--limit <n>] [--json]
                                                            # the audit trail: who reserved/released/reclaimed what, when
  portbook doctor [--json]                                  # health report: stale holds, block intrusions,
                                                            # WSL overlaps, fleet reachability, tailscale origins
  portbook guard [--once] [--interval <s>] [--json]         # watch for UNREGISTERED dev listeners.
                                                            # ALERT-ONLY by default — enforcement is opt-in
                                                            # (guard.mode:"enforce" in ~/.portbook/config.json)
                                                            # and can only ever act on a process that is
                                                            # yours + under a dev root + not a service +
                                                            # not denylisted. Never touches the OS/firewall.
  portbook verify [--project <p>] [--file <f>] [--strict] [--json]
                                                            # repo gate (pre-commit/CI): every port this
                                                            # project declares in .portbook.json must be
                                                            # reserved to it. Exits 1 when it isn't.
  portbook env [--json]                                     # full ecosystem: host + containers + WSL
  portbook machine [--distro <name>] [--json]                # the machine/VM/WSL picture: distros + readiness,
                                                            # the LIVE containerd socket, buildkitd, k8s context
  portbook wsl list [--json]                                # installed distros + whether each is RESPONSIVE
  portbook wsl start <distro> | portbook wsl stop <distro>   # distro lifecycle
  portbook buildkit status [--json] [--distro <name>]        # is buildkitd healthy, and on which socket?
  portbook buildkit start [--distro <name>] [--timeout <s>]   # start it (openrc → systemd → bare, in that order)
  portbook images [--namespace <ns>] [--json]                # images in a containerd namespace (k8s.io by default)
  portbook build --project <name> [--owner <o>] [--wait <s>] -- <cmd> [args...]
                                                            # run an image build SERIALIZED against other projects
  portbook rollout --namespace <ns> --deployment <dep> --image <ref> [--container <c>] [--apply]
                                                            # plan (default) or apply an image → k3s rollout
  portbook serve [--port 7800] [--bind 127.0.0.1] [--open]  # live web dashboard (zero-dependency)
  portbook mcp                                              # MCP stdio server (JSON-RPC) for AI agent harnesses
  portbook check <port>                                     # is a port reserved and/or OS-free? (JSON)
  portbook gc                                               # reclaim dead-PID / expired reservations
  portbook fleet                                            # all machines' reservations (needs PORTBOOK_SERVER)
  portbook report                                           # push this machine's ecosystem to the fleet server
  portbook import [--json]                                  # migrate this machine's LOCAL reservations into the fleet server
  portbook init [--write] [--file AGENTS.md]                # print (or append to a file) the agent port convention
  portbook completion (bash|zsh|pwsh)                       # emit a tab-completion script for your shell
  portbook where                                            # print the registry file path (or server URL in fleet mode)

Fleet mode: set PORTBOOK_SERVER=http://<host>:7800 and every ledger command (reserve, release, list,
check, gc, block/blocks, request/inbox/requests/grant/deny) coordinates against that shared server;
PORTBOOK_MACHINE overrides this machine's name. See docs/FLEET.md.

Examples:
  portbook run --project webapp -- npm run dev              # the whole lifecycle in one command
  portbook reserve --project webapp --port 4100 --purpose "api origin" --owner claude
  PORT=$(portbook reserve --project api --count 1 --range 4200-4299)
  portbook block --project api --range 4200-4299            # claim a range; api's auto-picks land here
  portbook adopt 5432 --project postgres                    # register a service already on this port
  portbook expose --project jobgetter --port 5180           # reserve 5180 + serve it at https://<host>:<auto>
  portbook origins                                          # every tracked tailnet staging origin
  portbook request --port 5173 --from webapp --reason "vite default"   # negotiate for a held port
  portbook env                                              # containers labeled by name/image
  portbook machine                                          # distros + the LIVE containerd socket + buildkitd
  portbook buildkit start                                   # buildkitd wasn't running — start it here
  portbook build --project alkahest -- nerdctl build -t app:latest .
  portbook serve --open                                     # open the dashboard in your browser
  portbook scan --range 4000-9000`;

// The canonical drop-in convention block for a project's AGENTS.md / CLAUDE.md — what `portbook init`
// prints. Self-contained on purpose: a new repo (or machine) gets the whole rule without hunting for
// this repo's AGENTS.md.
const CONVENTION = `## Ports — coordinate through \`portbook\`

Multiple projects and AI agents run servers on this machine. Never hardcode a port — reserve one
first, against the shared machine-wide registry (\`portbook\` is on PATH).

- **Preferred: run through the wrapper** — reserve + inject + release in one step:
  \`portbook run --project <name> -- npm run dev\` (the port arrives as \`$PORT\`; \`{port}\` in the
  command substitutes too).
- Or reserve explicitly and bind exactly what it prints:
  \`PORT=$(portbook reserve --project <name> --count 1 --owner <agent> --purpose "<what>")\`.
  Claim a specific port with \`--port <p>\` (fails loudly if taken).
- **Make agent-spawned holds ephemeral**: add \`--pid <serverPid>\` or \`--ttl <seconds>\` so a crash
  can't leak the port; \`portbook renew --ttl <s>\` extends a TTL hold that's still needed.
- **Release on stop**: \`portbook release --project <name>\` (or \`--port <p>\`).
- **Before touching a port you didn't reserve**: \`portbook check <port>\`, \`portbook list\`,
  \`portbook scan\`. **Never kill a process to free its port** — ask through the ledger instead:
  \`portbook request --port <p> --from <name> --reason "<why>" --wait\` blocks until the holder
  grants (you get the port) or denies.
- Answer asks against your own holds: \`portbook inbox\`, then \`portbook grant <id>\` or
  \`portbook deny <id> --note "<why>"\`.
- **Declare this project's ports** in \`.portbook.json\` and gate on them, so a server that ignores
  the convention fails before it's ever pushed:
  \`{"project":"<name>","ports":[{"port":4000,"name":"api"}]}\` + \`portbook verify --strict\` in
  pre-commit/CI (exits 1 unless every declared port is reserved to this project).
- \`portbook log\` is the audit trail (who reserved/released/reclaimed what, when);
  \`portbook doctor\` is the health check; \`portbook guard --once\` lists dev servers listening
  without a reservation (alert-only). Add \`--json\` to any read for scripting.
`;

// Verb + flag vocab for `portbook completion` — keep in sync with HELP above.
const VERBS = "run exec reserve release renew adopt expose origins block blocks request inbox requests grant deny list scan log doctor guard verify env machine wsl buildkit images build rollout serve mcp check gc fleet report import init completion where help";
const FLAGS = "--project --port --count --range --purpose --owner --pid --ttl --adopt --json --from --reason --wait --timeout --note --id --block --blocks --https --env --op --limit --file --write --bind --open --no-probe --once --interval --strict --distro --namespace --deployment --image --container --apply --help";
const COMPLETIONS = {
  bash: `# portbook bash completion — eval "$(portbook completion bash)" or drop in /etc/bash_completion.d/
_portbook() {
  local cur=\${COMP_WORDS[COMP_CWORD]}
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${VERBS}" -- "$cur") )
  else
    COMPREPLY=( $(compgen -W "${FLAGS}" -- "$cur") )
  fi
}
complete -F _portbook portbook`,
  zsh: `# portbook zsh completion — eval "$(portbook completion zsh)" or add to a compinit'd fpath file
_portbook() {
  if (( CURRENT == 2 )); then
    compadd ${VERBS}
  else
    compadd -- ${FLAGS}
  fi
}
compdef _portbook portbook`,
  pwsh: `# portbook PowerShell completion — portbook completion pwsh | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName portbook -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $verbs = "${VERBS}" -split " "
  $flags = "${FLAGS}" -split " "
  $set = if ($commandAst.CommandElements.Count -le 2 -and -not $wordToComplete.StartsWith("-")) { $verbs } else { $flags }
  $set | Where-Object { $_ -like "$wordToComplete*" } |
    ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, "ParameterValue", $_) }
}`,
};

function fmt(rows) {
  if (!rows.length) return "(no reservations)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const liveOf = (r) => (r.bound == null ? "?" : r.stale ? "stale" : r.bound ? "yes" : "no");
  // Show a MACHINE column only in genuine fleet mode: 2+ distinct *named* machines. Old reservations
  // without a `machine` field (undefined) don't count, so single-machine output stays unchanged.
  const multi = new Set(rows.map((r) => r.machine).filter(Boolean)).size > 1;
  const mcol = multi ? `${pad("MACHINE", 16)} ` : "";
  const mval = (r) => (multi ? `${pad((r.machine || "-").slice(0, 16), 16)} ` : "");
  const head = `${pad("PORT", 6)} ${mcol}${pad("PROJECT", 16)} ${pad("BOUND", 6)} ${pad("PID", 8)} ${pad("PURPOSE", 24)} OWNER`;
  const lines = rows.map(
    (r) => `${pad(r.port, 6)} ${mval(r)}${pad(r.project, 16)} ${pad(liveOf(r), 6)} ${pad(r.pid ?? "-", 8)} ${pad((r.purpose || "").slice(0, 24), 24)} ${r.owner || "-"}`
  );
  const stale = rows.filter((r) => r.stale).length;
  const ghosts = rows.filter((r) => r.bound === false && !r.stale).length;
  const notes = [];
  if (stale) notes.push(`${stale} stale (dead PID / expired) — run \`portbook gc\``);
  if (ghosts) notes.push(`${ghosts} reserved but nothing is listening — check \`portbook scan\``);
  return [head, ...lines, ...(notes.length ? ["", ...notes.map((n) => "• " + n)] : [])].join("\n");
}

// Render a block table (PROJECT, RANGE 'a–b', OWNER, PURPOSE) — MACHINE column only across machines.
function fmtBlocks(rows) {
  if (!rows.length) return "(no port blocks)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const multi = new Set(rows.map((b) => b.machine).filter(Boolean)).size > 1;
  const mcol = multi ? `${pad("MACHINE", 16)} ` : "";
  const mval = (b) => (multi ? `${pad((b.machine || "-").slice(0, 16), 16)} ` : "");
  const head = `${pad("PROJECT", 16)} ${mcol}${pad("RANGE", 13)} ${pad("OWNER", 12)} PURPOSE`;
  const lines = rows.map(
    (b) => `${pad(b.project, 16)} ${mval(b)}${pad(`${b.rangeStart}–${b.rangeEnd}`, 13)} ${pad((b.owner || "-").slice(0, 12), 12)} ${b.purpose || ""}`
  );
  return [head, ...lines].join("\n");
}

// Humanize how long ago an ISO timestamp was — the request tables show AGE, not raw dates.
function age(iso) {
  const s = Math.floor((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return "?";
  const v = Math.max(0, s);
  return v < 60 ? `${v}s` : v < 3600 ? `${Math.floor(v / 60)}m` : v < 86400 ? `${Math.floor(v / 3600)}h` : `${Math.floor(v / 86400)}d`;
}

// Render the holder's inbox: pending asks against your reservations/blocks. A TO column appears only
// when the asks target more than one project (same trick as fmt's MACHINE column).
function fmtInbox(rows) {
  if (!rows.length) return "(no pending requests)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const multi = new Set(rows.map((q) => q.targetProject)).size > 1;
  const tcol = multi ? `${pad("TO", 16)} ` : "";
  const tval = (q) => (multi ? `${pad(q.targetProject, 16)} ` : "");
  const head = `${pad("ID", 16)} ${pad("PORT", 6)} ${pad("FROM", 16)} ${tcol}${pad("REASON", 28)} AGE`;
  const lines = rows.map(
    (q) => `${pad(q.id, 16)} ${pad(q.port, 6)} ${pad(q.fromProject, 16)} ${tval(q)}${pad((q.reason || "-").slice(0, 28), 28)} ${age(q.createdAt)}`
  );
  return [head, ...lines, "", "• answer with `portbook grant <id>` or `portbook deny <id> [--note \"...\"]`"].join("\n");
}

// The requester's view: everything you filed, newest first, with the holder's verdict + note.
function fmtOutbox(rows) {
  if (!rows.length) return "(no requests filed)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const status = (q) => (q.status === "granted" && q.consumed ? "granted (claimed)" : q.status);
  const head = `${pad("ID", 16)} ${pad("PORT", 6)} ${pad("TO", 16)} ${pad("STATUS", 17)} ${pad("NOTE", 24)} AGE`;
  const lines = rows.map(
    (q) => `${pad(q.id, 16)} ${pad(q.port, 6)} ${pad(q.targetProject, 16)} ${pad(status(q), 17)} ${pad((q.note || "-").slice(0, 24), 24)} ${age(q.createdAt)}`
  );
  const ready = rows.filter((q) => q.status === "granted" && !q.consumed);
  const notes = ready.map((q) => `• port ${q.port} is granted and held for you — claim it: \`portbook reserve --project ${q.fromProject} --port ${q.port}\``);
  return [head, ...lines, ...(notes.length ? ["", ...notes] : [])].join("\n");
}

// Render the audit trail, oldest → newest (so the terminal ends at "what just happened"). DETAIL
// folds in whichever event fields exist — owner, gc reason, grant/deny target + note, ttl, origin url.
function fmtLog(rows) {
  if (!rows.length) return "(no events yet — the trail starts with the next reserve/release/gc)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const detail = (e) => [
    e.owner && `by ${e.owner}`,
    e.reason && (e.op === "gc" ? `(${e.reason})` : `reason: ${e.reason}`),
    e.pid && e.op === "gc" && `pid ${e.pid}`,
    // request/grant/deny events key PROJECT to the requester; target is the holder being asked.
    e.target && `${e.op === "request" ? "asked of" : "answered by"} "${e.target}"`,
    e.note && `note: ${e.note}`,
    e.ttlSec && `ttl ${e.ttlSec}s`, e.range && e.range, e.url && e.url,
  ].filter(Boolean).join(" ");
  const head = `${pad("WHEN", 8)} ${pad("OP", 15)} ${pad("PORT", 6)} ${pad("PROJECT", 16)} DETAIL`;
  const lines = rows.map((e) => `${pad(age(e.at) + " ago", 8)} ${pad(e.op, 15)} ${pad(e.port ?? "-", 6)} ${pad(e.project ?? "-", 16)} ${detail(e)}`);
  return [head, ...lines].join("\n");
}

// Render `portbook fleet` — reservations grouped by machine + what each machine last reported.
function fmtFleet(f) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const byMachine = new Map();
  for (const r of f.reservations) { if (!byMachine.has(r.machine)) byMachine.set(r.machine, []); byMachine.get(r.machine).push(r); }
  const blocksByMachine = new Map();
  for (const b of (f.blocks || [])) { if (!blocksByMachine.has(b.machine)) blocksByMachine.set(b.machine, []); blocksByMachine.get(b.machine).push(b); }
  const reports = f.reports || {};
  const machines = [...new Set([...byMachine.keys(), ...blocksByMachine.keys(), ...Object.keys(reports)])].sort();
  const L = [`fleet server: ${f.server}    ${machines.length} machine(s)`, ""];
  if (!machines.length) return L.concat("(no machines yet — run `portbook report` / reserve from a client)").join("\n");
  for (const m of machines) {
    const rs = (byMachine.get(m) || []).sort((a, b) => a.port - b.port);
    const bs = (blocksByMachine.get(m) || []).sort((a, b) => a.rangeStart - b.rangeStart);
    const rep = reports[m];
    const repNote = rep ? ` — reported ${rep.ecosystem?.summary?.containers ?? 0} container(s) @ ${new Date(rep.at).toLocaleTimeString()}` : "";
    L.push(`${m}  (${rs.length} reservation(s), ${bs.length} block(s))${repNote}`);
    for (const b of bs) L.push(`  block ${pad(`${b.rangeStart}–${b.rangeEnd}`, 13)} ${b.project}${b.purpose ? ` — ${b.purpose}` : ""}`);
    for (const r of rs) L.push(`  ${pad(r.port, 6)} ${pad(r.project, 16)} ${r.purpose || ""}`);
  }
  return L.join("\n");
}

function fmtScan(res, inRange, blocks = []) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const byPort = (a, b) => a.port - b.port;
  // Tag a port with the block (on this machine) whose range owns it, if any.
  const blk = (port) => { const b = blockAt(blocks, port, res.machine); return b ? ` [block: ${b.project} ${b.rangeStart}–${b.rangeEnd}]` : ""; };
  const row = (port, pid, proc, tag) => `${pad(port, 6)} ${pad(pid ?? "-", 8)} ${pad((proc || "-").slice(0, 20), 20)} ${tag}${blk(port)}`;
  const managed = res.managed.filter((l) => inRange(l.port)).sort(byPort);
  const unmanaged = res.unmanaged.filter((l) => inRange(l.port)).sort(byPort);
  const ghosts = res.ghosts.filter((r) => inRange(r.port)).sort(byPort);
  const lines = [`machine: ${res.machine}`, ""];
  if (!res.listeners.length) {
    lines.push("(could not enumerate live listeners on this OS — showing registry only)", "");
  }
  lines.push(`LISTENING (${managed.length + unmanaged.length}) — ${managed.length} managed, ${unmanaged.length} unmanaged`);
  lines.push(`${pad("PORT", 6)} ${pad("PID", 8)} ${pad("PROCESS", 20)} STATUS`);
  for (const l of managed) lines.push(row(l.port, l.pid, l.proc, `managed → ${l.reservation.project}`));
  for (const l of unmanaged) lines.push(row(l.port, l.pid, l.proc, "UNMANAGED — not in portbook"));
  if (ghosts.length) {
    lines.push("", `GHOSTS (${ghosts.length}) — reserved but nothing is listening:`);
    for (const r of ghosts) lines.push(`${pad(r.port, 6)} ${pad(r.pid ?? "-", 8)} ${pad("-", 20)} reserved by ${r.project}${blk(r.port)}`);
  }
  return lines.join("\n");
}

// Render the staging-origins table: LOCAL port · tailscale port · public URL · whether tailscale is
// actually serving it (correlated with live `tailscale serve status`). `serving` is null when we
// couldn't reach tailscale (shows "?") so the registry view still prints.
function fmtOrigins(rows) {
  if (!rows.length) return "(no staging origins — `portbook expose --project <p> --port <local>` to add one)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const liveOf = (o) => (o.serving == null ? "?" : o.serving ? "yes" : "no");
  const head = `${pad("PROJECT", 16)} ${pad("LOCAL", 6)} ${pad("TS", 6)} ${pad("BOUND", 6)} URL`;
  const lines = rows.map((o) => `${pad(o.project, 16)} ${pad(o.localPort, 6)} ${pad(o.tsPort, 6)} ${pad(liveOf(o), 6)} ${o.url}`);
  const drifted = rows.filter((o) => o.serving === false).length;
  const notes = drifted ? ["", `• ${drifted} origin(s) recorded but NOT live in tailscale serve — re-run \`portbook expose\` or \`portbook release\``] : [];
  return [head, ...lines, ...notes].join("\n");
}

// Render `portbook doctor`: the whole-registry health report. PROBLEMS are actionable failures
// (block intrusions, origin collisions, unreachable fleet server) and drive the nonzero exit;
// NOTES are self-healing or ambiguous states (stale holds, ghosts, WSL overlaps) worth a look.
function fmtDoctor(d) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const L = [`machine: ${d.machine}`];
  if (d.fleet) L.push(`fleet: ${d.fleet.server} — ${d.fleet.reachable ? "reachable" : "UNREACHABLE"}`);
  L.push(`registry: ${d.reservations} reservation(s) · ${d.stale.length} stale · ${d.ghosts} ghost(s) · ${d.wsl.length} port(s) inside WSL`);
  L.push(d.tailscale
    ? `tailscale: ${d.serving.length} serve mapping(s), ${d.origins.length} tracked origin(s)`
    : `tailscale: unavailable${d.origins.length ? ` — ${d.origins.length} tracked origin(s) NOT verified` : ""}`);
  L.push("");
  if (!d.unmanaged.length && !d.problems.length && !d.notes.length) {
    L.push("OK — no problems found.");
    return L.join("\n");
  }
  if (d.unmanaged.length) {
    L.push(`UNMANAGED ORIGINS (${d.unmanaged.length}) — tailscale is serving these, but portbook isn't tracking them:`);
    for (const m of d.unmanaged) L.push(`  ${pad(m.url, 44)} → http://127.0.0.1:${m.localPort ?? "?"}   (adopt: \`portbook expose --project <p> --port ${m.localPort ?? "<local>"} --https ${m.tsPort}\`)`);
    L.push("");
  }
  if (d.problems.length) {
    L.push(`PROBLEMS (${d.problems.length}):`);
    for (const p of d.problems) L.push(`  ! ${p}`);
    L.push("");
  }
  if (d.notes.length) {
    L.push(`NOTES (${d.notes.length}):`);
    for (const n of d.notes) L.push(`  • ${n}`);
  }
  return L.join("\n").replace(/\n+$/, "");
}

// Strict `--range a-b`: both bounds must be positive integers (e.g. 4200-4299) — anything else exits 1.
// The guard report. Two sections on purpose, and the SECOND one is the point: ALERTS is what the
// guard considers yours to fix, OBSERVED is everything else listening that portbook doesn't know
// about — with the reason it's untouchable spelled out, so "why didn't it flag X" is never a mystery.
function fmtGuard(r) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const age = (s) => (s == null ? "-" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
  const armed = r.mode === "enforce";
  const lines = [
    `machine: ${r.machine} · mode: ${r.mode.toUpperCase()}${armed ? " (termination ARMED — four-gated)" : " (alert-only — nothing will be terminated)"}`,
    `dev roots: ${r.devRoots.join(", ") || "(none configured — nothing can qualify as dev-workload)"}`,
    `listening: ${r.listening} · managed by portbook: ${r.managed}`,
    "",
  ];
  lines.push(`ALERTS (${r.alerts.length}) — unregistered listeners that ARE dev workload${armed ? " · will be terminated" : ""}`);
  if (!r.alerts.length) lines.push("  (none — every dev-workload listener on this machine is reserved)");
  else {
    lines.push(`${pad("PORT", 6)} ${pad("PID", 8)} ${pad("PROCESS", 18)} ${pad("AGE", 6)} WHAT`);
    for (const f of r.alerts) lines.push(`${pad(f.port, 6)} ${pad(f.pid ?? "-", 8)} ${pad((f.proc || "-").slice(0, 18), 18)} ${pad(age(f.ageSec), 6)} ${(f.exe || f.cmd || "-").slice(0, 70)}`);
    lines.push("", "  → reserve it: portbook adopt <port> --project <name>   (or restart it under `portbook run`)");
  }
  if (r.grace.length) lines.push("", `GRACE (${r.grace.length}) — dev workload, but younger than the grace window (bind-then-reserve is legal)`,
    ...r.grace.map((f) => `  ${pad(f.port, 6)} ${pad(f.proc || "-", 18)} ${age(f.ageSec)} old`));
  lines.push("", `OBSERVED (${r.observed.length}) — unregistered, NOT provably dev workload · the guard will never touch these`);
  if (!r.observed.length) lines.push("  (none)");
  else {
    lines.push(`${pad("PORT", 6)} ${pad("PID", 8)} ${pad("PROCESS", 18)} WHY IT'S UNTOUCHABLE`);
    for (const f of r.observed) lines.push(`${pad(f.port, 6)} ${pad(f.pid ?? "-", 8)} ${pad((f.proc || "-").slice(0, 18), 18)} ${f.reasons.join("; ")}`);
  }
  return lines.join("\n");
}
// One line per logged event, for the daemon's live output (the same rows land in guard.jsonl).
const fmtGuardEvent = (e) =>
  `${new Date().toISOString().slice(11, 19)} ${e.op.toUpperCase()} port ${e.port} pid ${e.pid ?? "-"} ${e.proc || "?"}` +
  `${e.exe ? ` (${e.exe})` : ""}${e.reason ? ` — ${e.reason}` : ""}`;

// verify's output is remediation-first: every failure prints the exact command that fixes it, because
// this runs in someone else's repo, in a pre-commit hook, where nobody wants to go read our docs.
function fmtVerify(r) {
  const lines = [`${r.file}${r.project ? ` · project "${r.project}"` : ""}`];
  if (r.declared.length) {
    const mark = { ok: "ok", unreserved: "MISSING", "wrong-project": "CONFLICT", "unreserved-optional": "optional, not held" };
    lines.push(...r.checks.map((c) => `  ${String(c.port).padEnd(6)} ${(c.name || "").padEnd(16)} ${mark[c.status] || c.status}${c.heldBy ? ` → held by "${c.heldBy}"` : ""}`));
  }
  for (const w of r.warnings) lines.push("", `WARN: ${w}`);
  for (const p of r.problems) lines.push("", `FAIL: ${p}`);
  lines.push("", r.ok
    ? `verify OK — ${r.declared.length} declared port(s) reserved to this project${r.warnings.length ? ` (${r.warnings.length} warning(s))` : ""}`
    : `verify FAILED — ${r.problems.length} problem(s)${r.strict ? " (--strict: warnings count as problems)" : ""}`);
  return lines.join("\n");
}

function parseRange(v) {
  if (v === undefined) return [undefined, undefined];
  const m = typeof v === "string" ? v.match(/^(\d+)-(\d+)$/) : null;
  if (!m) throw new Error(`invalid --range: ${v === true ? "missing value" : `"${v}"`} — must be <start>-<end>, e.g. 4200-4299`);
  return [requireInt("--range start", m[1]), requireInt("--range end", m[2])];
}

// ── machine/VM/WSL coordinator renderers ───────────────────────────────────────────────────────────

// Render `portbook machine` — the whole machine picture in one screen: which distros are up and
// RESPONSIVE, which containerd socket actually answers, buildkitd's health, and the k8s context.
function fmtMachine(m) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const L = [`machine: ${m.platform}    target distro: ${m.distro || "(none found)"}`, ""];

  L.push("WSL DISTROS:");
  if (!m.distros.length) L.push("  (none installed — or this is not Windows)");
  for (const d of m.distros) {
    // "running" is what `wsl -l -v` claims; "ready" is what we measured. A distro that is running
    // but not answering is the case worth surfacing, so the two are separate columns.
    const state = !d.running ? "stopped" : d.ready ? "ready" : "running, NOT responding";
    L.push(`  ${pad(d.name, 24)} ${pad(state, 26)} v${d.version}${d.default ? "  (default)" : ""}`);
  }

  L.push("", "CONTAINERD:");
  const c = m.containerd || {};
  if (c.socket) {
    L.push(`  ${pad(c.socket, 48)} LIVE   server ${c.version || "?"} · client ${c.client || "?"}`);
    L.push(`  use it:  nerdctl --address ${c.socket} <cmd>`);
  } else {
    L.push(`  (no live socket — ${c.reason || "no candidate answered"})`);
  }
  for (const p of c.candidates || []) {
    if (p.alive) continue;
    L.push(`  ${pad(p.socket, 48)} ${p.present ? "stale (socket file, no daemon)" : "-"}`);
  }

  L.push("", "BUILDKIT:");
  const b = m.buildkit || {};
  if (b.mode === "socket") {
    L.push(`  ${pad(b.socket, 48)} LIVE   ${b.workers} worker(s)  (standalone daemon)`);
  } else if (b.mode === "container") {
    L.push(`  ${pad("container " + b.owner.id, 48)} LIVE   namespace ${b.owner.namespace}  (no host socket)`);
  } else {
    L.push(`  ${pad(b.socket || "(no socket)", 48)} ${b.socketAlive ? "answering" : "not running"}`);
    L.push(`  start it:  portbook buildkit start${m.distro ? ` --distro ${m.distro}` : ""}`);
  }

  L.push("", "KUBERNETES:");
  const k = m.k8s || {};
  if (k.reachable) {
    L.push(`  context ${k.current || "(none)"} · ${k.namespaces.length} namespace(s): ${k.namespaces.join(", ")}`);
  } else {
    L.push(`  (unreachable — ${k.reason || "kubectl failed"})`);
  }
  return L.join("\n");
}

// Render `portbook wsl list` — the distro table with the readiness verdict.
function fmtWsl(rows) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  if (!rows.length) return "(no WSL distros found — or this is not Windows)";
  const head = `${pad("DISTRO", 24)} ${pad("STATE", 12)} ${pad("READY", 8)} ${pad("VERSION", 9)} DEFAULT`;
  const lines = rows.map((d) => {
    const ready = d.running ? (d.ready ? "yes" : "NO") : "-";
    return `${pad(d.name, 24)} ${pad(d.running ? "running" : "stopped", 12)} ${pad(ready, 8)} ${pad("v" + d.version, 9)} ${d.default ? "yes" : ""}`;
  });
  return [head, ...lines].join("\n");
}

// Render `portbook buildkit status` — buildkitd comes in two shapes (a standalone daemon with a
// host socket, or a container-managed builder with none), so both are reported.
function fmtBuildkit(b) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const L = [`distro: ${b.distro || "(none found)"}`];
  if (b.mode === "socket") {
    L.push(`buildkitd: LIVE via socket ${b.socket}  (${b.workers} worker(s))`);
  } else if (b.mode === "container") {
    L.push(`buildkitd: LIVE as container ${b.owner.id} in namespace ${b.owner.namespace}  (no host socket)`);
  } else {
    L.push("buildkitd: not running");
    L.push(`start it:  portbook buildkit start${b.distro ? ` --distro ${b.distro}` : ""}`);
  }
  for (const p of b.candidates || []) {
    L.push(`  ${pad(p.socket, 48)} ${p.alive ? "LIVE" : p.present ? "stale" : "-"}`);
  }
  for (const c of b.containers || []) {
    L.push(`  ${pad("container " + c.id, 48)} ${c.running ? "running" : "stopped"}  (namespace ${c.namespace})`);
  }
  return L.join("\n");
}

// Render `portbook images` — the containerd namespace's image table.
function fmtImages(r) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  if (!r.images.length) return `namespace ${r.namespace}: (no images)${r.error ? " — " + r.error : ""}`;
  const head = `${pad("REPOSITORY", 28)} ${pad("TAG", 20)} ${pad("ID", 14)} ${pad("SIZE", 10)} PLATFORM`;
  const lines = r.images.map((i) => `${pad(i.repository, 28)} ${pad(i.tag || "<none>", 20)} ${pad(i.id, 14)} ${pad(i.size, 10)} ${i.platform}`);
  return [`namespace: ${r.namespace}${r.socket ? `   (${r.socket})` : ""}`, "", head, ...lines].join("\n");
}

// Render `portbook rollout` — the plan. The commands are shown, not run, unless --apply was given.
function fmtRollout(p) {
  const L = [
    `namespace:  ${p.namespace}`,
    `deployment: ${p.deployment}`,
    `container:  ${p.container}`,
    `current:    ${p.currentImage}`,
    `new:        ${p.newImage}`,
  ];
  if (!p.changed) L.push("", "no change — the deployment already runs that image");
  else L.push("", "would run:", ...p.commands.map((c) => "  " + c));
  return L.join("\n");
}

function fmtEnv(e) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const rt = Object.keys(e.runtimes).filter((k) => e.runtimes[k]).join(", ") || "none detected";
  const s = e.summary;
  const L = [
    `machine: ${e.machine}    runtimes: ${rt}`,
    `${s.listening} listening — ${s.managed} managed, ${s.container} container, ${s.unmanaged} unmanaged · ${s.containers} container(s) · ${s.ghosts} ghost(s)`,
    "",
    `${pad("PORT", 6)} ${pad("WHAT", 30)} ${pad("RESERVATION", 16)} KIND`,
  ];
  for (const p of e.ports) {
    const what = p.container ? `${p.container.name} (${p.container.image})` : (p.proc || "-");
    L.push(`${pad(p.port, 6)} ${pad(what.slice(0, 30), 30)} ${pad(p.reservation ? p.reservation.project : "-", 16)} ${p.kind}`);
  }
  if (e.containers.length) {
    L.push("", "CONTAINERS:");
    for (const c of e.containers) {
      const maps = c.ports.map((p) => `${p.hostPort}->${p.containerPort}/${p.proto}`).join(", ") || "(no published ports)";
      const int = c.internalPorts.map((p) => `${p.containerPort}/${p.proto}`).join(", ");
      L.push(`  ${pad(c.name, 24)} ${pad(c.image, 22)} ${maps}${int ? `  [internal: ${int}]` : ""}`);
    }
  }
  if (e.wsl.length) {
    L.push("", "WSL DISTROS (ports inside need a reporter — fleet mode):");
    for (const d of e.wsl) L.push(`  ${pad(d.name, 24)} ${d.state} (WSL ${d.version})${d.default ? " *" : ""}`);
  }
  if (e.ghosts.length) {
    L.push("", "GHOSTS (reserved, not listening):");
    for (const g of e.ghosts) L.push(`  ${pad(g.port, 6)} ${g.project}${g.purpose ? ` — ${g.purpose}` : ""}`);
  }
  return L.join("\n");
}

function openBrowser(url) {
  const spec = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  import("node:child_process").then(({ spawn }) => { try { spawn(spec[0], spec[1], { detached: true, stdio: "ignore" }).unref(); } catch { /* best-effort */ } });
}

// Spawn a child command and wait for it, resolving with its exit code. Windows `.cmd` shims
// (npm, npx, pnpm…) aren't directly spawnable and surface ENOENT — those retry through cmd.exe,
// with each arg quoted so spaces survive the shell's re-join. Same shape as `portbook run`.
async function spawnChild(cmd0, args, opts = {}) {
  const { spawn } = await import("node:child_process");
  const env = opts.env || process.env;
  return new Promise((resolve) => {
    let child;
    const fail = (e) => { console.error("portbook: " + (e?.message || e)); resolve(1); };
    try {
      child = spawn(cmd0, args, { stdio: "inherit", env });
    } catch (e) { return fail(e); }
    child.on("error", (e) => {
      if (process.platform !== "win32" || e?.code !== "ENOENT") return fail(e);
      const q = (s) => (/[\s&|<>^"]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
      child = spawn([cmd0, ...args].map(q).join(" "), { stdio: "inherit", env, shell: true });
      child.on("exit", (code) => resolve(code ?? 0));
      child.on("error", fail);
    });
    child.on("exit", (code) => resolve(code ?? 0));
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { try { child?.kill(sig); } catch { /* gone */ } });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  // Everything after a bare `--` is the CHILD COMMAND for `portbook run` — carve it off before flag
  // parsing so its own flags (e.g. `npm run dev --port 3000`) are never mistaken for ours.
  const sep = argv.indexOf("--");
  const childArgv = sep >= 0 ? argv.slice(sep + 1) : null;
  const a = parseArgs((sep >= 0 ? argv.slice(0, sep) : argv).slice(1));
  // Fleet mode: when $PORTBOOK_SERVER is set, ledger ops (reserve/release/list/check/gc, blocks, and
  // the request flow) go to the shared server; scan/env/serve stay local (they describe THIS machine).
  // See docs/FLEET.md.
  const remote = process.env.PORTBOOK_SERVER ? await import("../src/client.js") : null;
  const reg = remote || { reserve, release, renew, list, check, gc, reserveBlock, releaseBlock, listBlocks, requestPort, inbox, outbox, resolveRequest };
  try {
    if (!cmd || cmd === "help" || a.help) { console.log(HELP); return; }
    if (cmd === "where") { console.log(remote ? process.env.PORTBOOK_SERVER : FILE); return; }
    if (cmd === "reserve") {
      const [rangeStart, rangeEnd] = parseRange(a.range);
      const made = await reg.reserve({
        project: a.project, port: requireInt("--port", a.port), count: requireInt("--count", a.count) || 1,
        purpose: typeof a.purpose === "string" ? a.purpose : null,
        owner: typeof a.owner === "string" ? a.owner : null,
        pid: requireInt("--pid", a.pid), ttlSec: requireInt("--ttl", a.ttl), rangeStart, rangeEnd, adopt: !!a.adopt,
      });
      console.log(a.json ? JSON.stringify(made, null, 2) : made.map((m) => m.port).join("\n"));
      return;
    }
    if (cmd === "run" || cmd === "exec") {
      // `exec` is an alias — one lifecycle wrapper, two names, because both are what people reach for.
      // The whole port lifecycle in ONE command — reserve, inject, record, release — so the right
      // thing is also the lazy thing (each step someone must remember is a step that gets skipped):
      //   portbook run --project webapp -- npm run dev
      // reserves a port, exports it as $PORT (rename via --env; `{port}` in the command substitutes
      // too), runs the command with stdio passed through, and releases the hold when it exits —
      // Ctrl-C included. The hold carries OUR pid (we live exactly as long as the child), so even a
      // hard-killed wrapper can't leak the port past the next gc/reserve.
      if (!a.project || typeof a.project !== "string") throw new Error(`${cmd} requires --project <name>`);
      if (!childArgv || !childArgv.length) throw new Error(`${cmd} requires a command after \`--\`, e.g. \`portbook ${cmd} --project webapp -- npm run dev\``);
      const [rangeStart, rangeEnd] = parseRange(a.range);
      const made = await reg.reserve({
        project: a.project, port: requireInt("--port", a.port), count: 1,
        purpose: (typeof a.purpose === "string" ? a.purpose : null) || `run: ${childArgv.join(" ").slice(0, 60)}`,
        owner: typeof a.owner === "string" ? a.owner : null,
        pid: process.pid, ttlSec: requireInt("--ttl", a.ttl), rangeStart, rangeEnd,
      });
      const { port, id } = made[0];
      const envName = typeof a.env === "string" ? a.env : "PORT";
      const [cmd0, ...args] = childArgv.map((s) => s.replaceAll("{port}", String(port)));
      console.error(`portbook: reserved ${port} for "${a.project}" — ${envName}=${port} ${cmd0}${args.length ? " " + args.join(" ") : ""}`);
      const { spawn } = await import("node:child_process");
      const env = { ...process.env, [envName]: String(port), PORTBOOK_PORT: String(port), PORTBOOK_PROJECT: a.project };
      // Direct spawn first — exact argv, no shell quoting hazards. Windows `.cmd` shims (npm, npx,
      // pnpm…) aren't directly spawnable and surface ENOENT — those retry through cmd.exe, with each
      // arg quoted so spaces survive the shell's re-join.
      let child = spawn(cmd0, args, { stdio: "inherit", env });
      // Ctrl-C reaches the child through the shared terminal too — forwarding covers detached cases;
      // we DON'T exit here, so the normal exit path below still releases the hold.
      for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { try { child.kill(sig); } catch { /* already gone */ } });
      const code = await new Promise((resolve) => {
        const done = (c, sig) => resolve(sig ? 1 : (c ?? 1));
        const fail = (e) => { console.error(`portbook: could not start command: ${e?.message || e}`); resolve(127); };
        child.on("exit", done);
        child.on("error", (e) => {
          if (process.platform !== "win32" || e?.code !== "ENOENT") return fail(e);
          const q = (s) => (/[\s&|<>^"]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
          child = spawn([cmd0, ...args].map(q).join(" "), { stdio: "inherit", env, shell: true });
          child.on("exit", done);
          child.on("error", fail);
        });
      });
      try { await reg.release({ id }); console.error(`portbook: released ${port}`); }
      catch (e) { console.error(`portbook: release failed (${e?.message || e}) — the hold carries pid ${process.pid} and will be reclaimed by gc`); }
      process.exitCode = code;
      return;
    }
    if (cmd === "renew") {
      const renewed = await reg.renew({
        project: a.project, port: requireInt("--port", a.port), id: typeof a.id === "string" ? a.id : undefined,
        ttlSec: requireInt("--ttl", a.ttl),
      });
      if (a.json) { console.log(JSON.stringify(renewed, null, 2)); return; }
      console.log(renewed.length
        ? `renewed ${renewed.length} hold(s) until ${renewed[0].expiresAt}`
        : "renewed 0 holds — renew only extends TTL holds (a permanent reservation needs no renewal); check `portbook list`");
      return;
    }
    if (cmd === "log") {
      // The audit trail — local by design: events record what THIS node's registry (or the fleet
      // server's, when you run `portbook log` on the server host) actually wrote.
      const rows = readEvents({
        project: a.project, port: requireInt("--port", a.port),
        op: typeof a.op === "string" ? a.op : undefined, limit: requireInt("--limit", a.limit) || 200,
      });
      console.log(a.json ? JSON.stringify(rows, null, 2) : fmtLog(rows));
      return;
    }
    if (cmd === "adopt") {
      // Claim a port already taken by an OS/external process. Default project to that process's name
      // (from scan()) and owner to "external" when the caller doesn't override either.
      const port = num(argv[1]) ?? requireInt("--port", a.port);
      if (!port) throw new Error("adopt requires a port, e.g. `portbook adopt 5432 --project postgres`");
      let project = typeof a.project === "string" ? a.project : null;
      if (!project) {
        const res = await scan();
        const hit = res.listeners.find((l) => l.port === port);
        project = (hit && hit.proc) || `port-${port}`;
      }
      const made = await reg.reserve({
        project, port, adopt: true,
        purpose: typeof a.purpose === "string" ? a.purpose : null,
        owner: typeof a.owner === "string" ? a.owner : "external",
        pid: requireInt("--pid", a.pid), ttlSec: requireInt("--ttl", a.ttl),
      });
      console.log(a.json ? JSON.stringify(made, null, 2) : made.map((m) => m.port).join("\n"));
      return;
    }
    if (cmd === "expose") {
      // One dedicated tailscale HTTPS port per app-origin, tracked in portbook. Steps, all idempotent:
      //  1. reserve the LOCAL port for the project (skip if this project already holds it),
      //  2. `tailscale serve --bg --https=<tsPort> http://127.0.0.1:<local>` (auto-pick a free tsPort,
      //     avoiding live serve ports AND portbook-recorded ones, when --https is omitted),
      //  3. record the public origin https://<magicdns-host>:<tsPort> against {project, local} and print it.
      // The reservation routes through fleet mode if active; the serve mapping + origin record are
      // inherently LOCAL to this tailscale node, so they always live in the local registry.
      if (!a.project || typeof a.project !== "string") throw new Error("expose requires --project <name>");
      const local = requireInt("--port", a.port);
      if (!local) throw new Error("expose requires --port <local>, e.g. `portbook expose --project app --port 5180`");
      const owner = typeof a.owner === "string" ? a.owner : null;
      const purpose = typeof a.purpose === "string" ? a.purpose : null;
      // (0) tailscale must be reachable BEFORE we reserve, so a failure leaves no half-done state.
      const host = await tailscale.magicDnsName();
      const serving = await tailscale.servePorts();
      // (1) reserve the local port — unless THIS project already holds it (idempotent re-expose). A
      // check() telling us another project owns it surfaces as a loud reserve() conflict below.
      const existing = (await reg.list({ project: a.project })).find((r) => r.port === local);
      if (!existing) {
        await reg.reserve({ project: a.project, port: local, owner, purpose: purpose || `tailnet origin (:${local})`, adopt: true });
      }
      // (2) pick the tailscale HTTPS port. Precedence:
      //   • explicit --https wins (refused if it's serving for someone ELSE — the dual-claim guard);
      //   • else REUSE the tsPort already recorded for THIS {project, local} so re-expose is truly
      //     idempotent (no fresh port, no orphaned old mapping);
      //   • else auto-pick the lowest free tsPort, avoiding live serve ports AND every tsPort portbook
      //     already records across all projects on this machine.
      const tracked = listOrigins().find((o) => o.project === a.project && o.localPort === local);
      const reservedTs = new Set(listOrigins().map((o) => o.tsPort));
      const askedTs = requireInt("--https", a.https);
      let tsPort, prevTs = null;
      if (askedTs) {
        if (serving.has(askedTs) && !listOrigins().some((o) => o.tsPort === askedTs && o.project === a.project)) {
          // Already serving for someone else (or untracked) — refuse rather than retarget it.
          throw new Error(`tailscale port ${askedTs} is already serving — pick another --https port or run \`portbook doctor\``);
        }
        tsPort = askedTs;
        if (tracked && tracked.tsPort !== askedTs) prevTs = tracked.tsPort; // moving an origin to a new port
      } else if (tracked) {
        tsPort = tracked.tsPort; // idempotent re-expose: keep the same public origin
      } else {
        tsPort = tailscale.pickTsPort(serving, reservedTs);
      }
      // (3) run the serve (idempotent on tailscale's side) and record the origin. If an explicit
      // --https moved the origin off its old port, tear the stale serve mapping down first (no orphan).
      if (prevTs != null) { try { await tailscale.serveOff(prevTs); } catch { /* best-effort */ } }
      await tailscale.serveOn(tsPort, local);
      const url = `https://${host}:${tsPort}`;
      const origin = await addOrigin({ project: a.project, localPort: local, tsPort, url, host, owner, purpose });
      if (a.json) { console.log(JSON.stringify(origin, null, 2)); return; }
      console.log(url);
      return;
    }
    if (cmd === "origins") {
      const rows = listOrigins({ project: a.project });
      // Correlate with live `tailscale serve status` so the BOUND column reflects reality; if tailscale
      // is unavailable, fall back to the registry view (serving:null → "?") rather than failing.
      let live = null;
      try { live = await tailscale.serveStatus(); }
      catch { /* tailscale unavailable — registry-only view */ }
      const serveByPort = live ? new Map(live.map((m) => [m.tsPort, m])) : null;
      const annotated = rows.map((o) => ({
        ...o,
        serving: serveByPort ? (serveByPort.has(o.tsPort) && serveByPort.get(o.tsPort).localPort === o.localPort) : null,
      }));
      console.log(a.json ? JSON.stringify(annotated, null, 2) : fmtOrigins(annotated));
      return;
    }
    if (cmd === "block") {
      if (a.range) {
        const [rangeStart, rangeEnd] = parseRange(a.range);
        const block = await reg.reserveBlock({
          project: a.project, rangeStart, rangeEnd,
          owner: typeof a.owner === "string" ? a.owner : null,
          purpose: typeof a.purpose === "string" ? a.purpose : null,
        });
        console.log(a.json ? JSON.stringify(block, null, 2) : fmtBlocks([block]));
        return;
      }
      const rows = await reg.listBlocks({ project: a.project }); // no --range → list this project's blocks
      console.log(a.json ? JSON.stringify(rows, null, 2) : fmtBlocks(rows));
      return;
    }
    if (cmd === "blocks") {
      const rows = await reg.listBlocks({ project: a.project });
      console.log(a.json ? JSON.stringify(rows, null, 2) : fmtBlocks(rows));
      return;
    }
    if (cmd === "release") {
      if (a.block || a.blocks) {
        const n = await reg.releaseBlock({ id: typeof a.block === "string" ? a.block : undefined, project: a.project });
        console.log(`released ${n} block(s)`);
        return;
      }
      const port = requireInt("--port", a.port);
      // Tear down any tailscale staging origin(s) anchored to what's being released — `tailscale serve
      // --https=<tsPort> off` for each — BEFORE dropping the records, so we never orphan a live serve
      // mapping. Origins are local to this node, so we read them from the LOCAL registry (originsFor)
      // regardless of fleet mode; reg.release() then drops both the reservation and the origin record.
      const doomed = originsFor({ project: a.project, port, id: a.id });
      let tornDown = 0;
      for (const o of doomed) {
        try { await tailscale.serveOff(o.tsPort); tornDown++; }
        catch (e) {
          // tailscale gone/unreachable: don't block the release — warn, drop the record anyway (the
          // record is the orphan risk; a dangling serve mapping is visible in `portbook doctor`).
          console.error(`portbook: warning — could not run \`tailscale serve --https=${o.tsPort} off\` for ${o.url} (${e?.message || e}); dropping the record anyway`);
        }
      }
      const n = await reg.release({ project: a.project, port, id: a.id });
      const originNote = doomed.length ? ` and ${doomed.length} staging origin(s)${tornDown < doomed.length ? ` (${tornDown} torn down in tailscale)` : ""}` : "";
      console.log(`released ${n} reservation(s)${originNote}`);
      return;
    }
    if (cmd === "request") {
      // A port you need is HELD (a reservation, or inside another project's block): ask through the
      // ledger instead of clobbering. --from is REQUIRED — a request needs an identity, or the holder
      // has no idea whose ask they'd be granting.
      const port = requireInt("--port", a.port) ?? num(a._[0]);
      if (!port) throw new Error("request requires --port, e.g. `portbook request --port 5173 --from webapp --reason \"vite default\"`");
      if (typeof a.from !== "string") throw new Error("request requires --from <project> — who is asking? The holder sees this in `portbook inbox`");
      const file = () => reg.requestPort({
        port, fromProject: a.from,
        fromOwner: typeof a.owner === "string" ? a.owner : null,
        reason: typeof a.reason === "string" ? a.reason : null,
      });
      if (!a.wait) {
        const req = await file();
        console.log(a.json ? JSON.stringify(req, null, 2)
          : `request ${req.id} (${req.status}): port ${req.port} asked of "${req.targetProject}" — verdict shows in \`portbook requests --from ${req.fromProject}\``);
        return;
      }
      // --wait resumes an EXISTING ask first: if a prior filing is already granted (holder released —
      // re-filing would throw "nothing holds the port") or still pending, poll THAT; file fresh
      // otherwise. Makes `request --wait` safely re-runnable after an interrupt.
      const prior = (await reg.outbox({ fromProject: a.from }))
        .find((q) => q.port === port && (q.status === "pending" || (q.status === "granted" && !q.consumed)));
      const req = prior || await file();
      // --wait: negotiation an agent can actually block on. Poll the outbox for the verdict; on
      // GRANT, claim the port ourselves (reserve consumes the grant) and print it — retrying while
      // the holder's old server drains off the port — so `--wait` is file-ask-get-port in one call.
      // DENY / timeout exit nonzero with the reason. Progress goes to stderr; stdout stays the port.
      const timeoutMs = (requireInt("--timeout", a.timeout) || 300) * 1000;
      const started = Date.now();
      console.error(`portbook: waiting on "${req.targetProject}" for port ${port} (request ${req.id}, timeout ${timeoutMs / 1000}s)...`);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (;;) {
        const cur = (await reg.outbox({ fromProject: a.from })).find((q) => q.id === req.id);
        if (!cur) throw new Error(`request ${req.id} is gone (aged out?) — re-file it`);
        if (cur.status === "denied") {
          console.error(`portbook: DENIED by "${cur.targetProject}"${cur.note ? ` — "${cur.note}"` : ""}; pick another port`);
          process.exitCode = 1;
          return;
        }
        if (cur.status === "granted") {
          try {
            const made = await reg.reserve({
              project: a.from, port,
              owner: typeof a.owner === "string" ? a.owner : null,
              purpose: typeof a.reason === "string" ? a.reason : null,
            });
            console.log(a.json ? JSON.stringify(made, null, 2) : String(made[0].port));
            return;
          } catch (e) {
            // Granted in the ledger but the holder's server is still draining off the port — keep
            // trying inside the timeout; any other failure surfaces immediately.
            if (!/in use at the OS level|LISTENING inside WSL/.test(e?.message || "")) throw e;
            console.error(`portbook: granted, but ${e.message} — retrying...`);
          }
        }
        if (Date.now() - started > timeoutMs) {
          console.error(`portbook: timed out after ${timeoutMs / 1000}s — the ask is still filed; check \`portbook requests --from ${a.from}\` later`);
          process.exitCode = 1;
          return;
        }
        await sleep(2000);
      }
    }
    if (cmd === "inbox") {
      const rows = await reg.inbox({ project: a.project }); // await: local inbox() is sync, remote is async
      console.log(a.json ? JSON.stringify(rows, null, 2) : fmtInbox(rows));
      return;
    }
    if (cmd === "requests") {
      if (typeof a.from !== "string") throw new Error("requests requires --from <project>, e.g. `portbook requests --from webapp`");
      const rows = await reg.outbox({ fromProject: a.from });
      console.log(a.json ? JSON.stringify(rows, null, 2) : fmtOutbox(rows));
      return;
    }
    if (cmd === "grant" || cmd === "deny") {
      const id = a._[0];
      if (!id) throw new Error(`${cmd} requires a request id, e.g. \`portbook ${cmd} <id>\` — ids are in \`portbook inbox\``);
      const res = await reg.resolveRequest({ id, action: cmd, note: typeof a.note === "string" ? a.note : null });
      if (a.json) { console.log(JSON.stringify(res, null, 2)); return; }
      console.log(cmd === "deny"
        ? `denied request ${res.id} — "${res.fromProject}" stays off port ${res.port}${res.note ? ` (note: ${res.note})` : ""}`
        : `granted request ${res.id}: port ${res.port} → "${res.fromProject}" — ` + (res.releasedReservation
            ? `released "${res.targetProject}"'s reservation; the port is held for them until they reserve it`
            : `issued a one-shot exemption through "${res.targetProject}"'s block (consumed when they reserve ${res.port})`));
      return;
    }
    if (cmd === "list") {
      const rows = await reg.list({ project: a.project }); // await: local list() is sync, remote is async
      const annotated = a["no-probe"] ? rows.map((r) => ({ ...r, bound: null, stale: null })) : await annotate(rows);
      // --json is ALWAYS a bare array of annotated reservation rows — a stable shape for the
      // documented `jq '.[] | …'` pipelines. Blocks have their own surface (`portbook blocks --json`);
      // the human output keeps its BLOCKS section below.
      if (a.json) { console.log(JSON.stringify(annotated, null, 2)); return; }
      const blocks = await reg.listBlocks({ project: a.project });
      const out = [fmt(annotated)];
      if (blocks.length) out.push("", "BLOCKS:", fmtBlocks(blocks));
      // Attention path for negotiation: a pending ask only works if the holder actually SEES it, and
      // `list` is where holders already look — so nag here (human output only; best-effort).
      try {
        const pending = await reg.inbox({ project: a.project });
        if (pending.length) out.push("", `• ${pending.length} pending port request(s) against ${a.project ? `"${a.project}"` : "your holds"} — answer with \`portbook inbox\``);
      } catch { /* inbox unreachable (fleet hiccup) must never break list */ }
      console.log(out.join("\n"));
      return;
    }
    if (cmd === "scan") {
      const [lo, hi] = parseRange(a.range);
      const res = await scan();
      if (a.json) { console.log(JSON.stringify(res, null, 2)); return; }
      const blocks = await reg.listBlocks({}); // annotate each port with its owning block (this machine)
      console.log(fmtScan(res, (p) => lo == null || (p >= lo && p <= hi), blocks));
      return;
    }
    if (cmd === "doctor") {
      // The whole-registry health report, in one pass with one exit code CI/scripts can gate on:
      //   PROBLEMS (exit 1): unmanaged listeners squatting inside a project's block territory; an
      //     unreachable fleet server; and the tailscale-origin collision classes (dual-claimed
      //     tsPorts, drifted serve targets, origins fronting ports the project doesn't hold).
      //   NOTES (informational): stale holds gc will reclaim, ghosts (reserved, nothing listening),
      //     and ports listening inside WSL that overlap reservations (ambiguous — may be the
      //     project's own server running in the distro).
      const me = machineName();
      const origins = listOrigins();
      // Fleet reachability is itself a health check: an unreachable server means every ledger command
      // on this machine is failing — surface that as THE problem and fall back to the local file.
      let reservations, fleetInfo = null;
      try {
        reservations = await annotate(await reg.list({}));
        if (remote) fleetInfo = { server: process.env.PORTBOOK_SERVER, reachable: true };
      } catch (e) {
        fleetInfo = { server: process.env.PORTBOOK_SERVER, reachable: false, error: e?.message || String(e) };
        reservations = await annotate(list({}));
      }
      const mine = reservations.filter((r) => !r.machine || r.machine === me);
      const resByPort = new Map(mine.map((r) => [r.port, r]));
      let serving = null, tailscaleError = null;
      try { serving = await tailscale.serveStatus(); }
      catch (e) { tailscaleError = e?.message || String(e); }
      const report = {
        machine: me, fleet: fleetInfo, reservations: mine.length,
        tailscale: serving != null, tailscaleError, serving: serving || [], origins,
        stale: mine.filter((r) => r.stale), ghosts: 0, wsl: [], blockIntrusions: [],
        unmanaged: [], problems: [], notes: [],
      };
      if (fleetInfo && !fleetInfo.reachable) {
        report.problems.push(`fleet server ${fleetInfo.server} is UNREACHABLE (${fleetInfo.error}) — every ledger command on this machine is failing; start it or unset PORTBOOK_SERVER (checks below ran against the LOCAL registry)`);
      }
      // Stale holds: self-healing (the next gc/reserve reclaims them) — notes, not failures.
      for (const r of report.stale) {
        report.notes.push(`hold on :${r.port} ("${r.project}") is stale — ${r.dead ? `pid ${r.pid} is dead` : "TTL expired"}; \`portbook gc\` reclaims it`);
      }
      // Live OS cross-reference: intrusions into block territory are the collision-in-the-making the
      // whole territory feature exists to prevent — loud. Ghosts are usually just "not started yet".
      const sc = await scan();
      report.ghosts = sc.ghosts.length;
      if (sc.ghosts.length) report.notes.push(`${sc.ghosts.length} reservation(s) with nothing listening (ghosts) — fine if those servers just aren't running; \`portbook scan\` lists them`);
      let blocks = [];
      try { blocks = await reg.listBlocks({}); } catch { blocks = listBlocks({}); }
      for (const l of sc.unmanaged) {
        const b = blockAt(blocks, l.port, me);
        if (!b) continue;
        report.blockIntrusions.push({ port: l.port, pid: l.pid, proc: l.proc, block: { project: b.project, rangeStart: b.rangeStart, rangeEnd: b.rangeEnd } });
        report.problems.push(`:${l.port} (${l.proc || "?"}${l.pid ? `, pid ${l.pid}` : ""}) is LISTENING inside "${b.project}"'s block ${b.rangeStart}-${b.rangeEnd} with NO reservation — reserve/adopt it or stop it before it collides`);
      }
      // WSL overlap: a reserved port also listening inside a distro. If the host side isn't bound,
      // that in-WSL listener may BE the project's server (fine) or a squatter (collision) — a note,
      // because only the owner can tell. scan() already folded WSL listeners into the intrusion check.
      const wslMap = await wslListenerPorts();
      report.wsl = [...wslMap].map(([port, distro]) => ({ port, distro }));
      for (const { port, distro } of report.wsl) {
        const r = resByPort.get(port);
        if (r && r.bound === false) report.notes.push(`:${port} is reserved by "${r.project}" but listening INSIDE WSL distro "${distro}" — if that's not ${r.project}'s own server, it's a cross-boundary collision (WSL2 shares localhost)`);
      }
      if (serving) {
        const trackedByTs = new Map(origins.map((o) => [o.tsPort, o]));
        // (a) serve mappings with no matching tracked origin → UNMANAGED.
        for (const m of serving) if (!trackedByTs.has(m.tsPort)) report.unmanaged.push(m);
        // (b1) tracked origins whose live serve target drifted (or vanished).
        for (const o of origins) {
          const m = serving.find((s) => s.tsPort === o.tsPort);
          if (!m) report.problems.push(`origin ${o.url} (project "${o.project}") is recorded but tailscale is NOT serving tsPort ${o.tsPort} — re-run \`portbook expose\` or \`portbook release\``);
          else if (m.localPort != null && m.localPort !== o.localPort) report.problems.push(`origin ${o.url} should proxy :${o.localPort} (project "${o.project}") but tailscale serves :${m.localPort} — drift; re-run \`portbook expose\``);
        }
      } else if (origins.length) {
        report.notes.push(`tailscale is unavailable (${tailscaleError}) — ${origins.length} tracked origin(s) not verified against live serve state`);
      }
      // (b2) ledger-only collision class (independent of tailscale liveness): a local port fronted by a
      // tracked origin but reserved by a DIFFERENT project, or not reserved at all; and any tsPort that
      // two tracked origins both claim.
      const seenTs = new Map();
      for (const o of origins) {
        const dup = seenTs.get(o.tsPort);
        if (dup && dup.project !== o.project) report.problems.push(`tailscale port ${o.tsPort} is dual-claimed by "${dup.project}" (${dup.url}) and "${o.project}" (${o.url}) — release one`);
        seenTs.set(o.tsPort, o);
        const r = resByPort.get(o.localPort);
        if (!r) report.problems.push(`origin ${o.url} fronts local :${o.localPort} but no portbook reservation holds it — \`portbook reserve --project ${o.project} --port ${o.localPort}\``);
        else if (r.project !== o.project) report.problems.push(`origin ${o.url} (project "${o.project}") fronts local :${o.localPort}, but that port is RESERVED by "${r.project}" — collision`);
      }
      if (report.unmanaged.length || report.problems.length) process.exitCode = 1; // loud: nonzero so CI/scripts catch it — in --json mode too
      console.log(a.json ? JSON.stringify(report, null, 2) : fmtDoctor(report));
      return;
    }
    if (cmd === "guard") {
      // The runtime half of enforcement. `scan` shows you unmanaged listeners when you happen to
      // look; guard is the same diff, watched, classified, and logged — so the collision is found
      // when it happens rather than when it breaks something. Default mode is ALERT: it reports and
      // records, and touches nothing. See src/guard.js for the four-condition rule.
      const cfg = readGuardConfig({
        ...(a.interval !== undefined ? { intervalSec: requireInt("--interval", a.interval) } : {}),
      });
      if (a.once || a.json) {
        const r = await guardOnce({ config: cfg });
        if (a.json) { console.log(JSON.stringify(r, null, 2)); }
        else console.log(fmtGuard(r));
        // Exit 1 when there's something to act on, so `portbook guard --once` works as a CI/cron gate.
        if (r.alerts.length) process.exitCode = 1;
        return;
      }
      console.error(`portbook guard: watching every ${cfg.intervalSec}s — mode=${cfg.mode.toUpperCase()}` +
        `${cfg.mode === "alert" ? " (alert-only: nothing will be terminated)" : " (ENFORCE: four-gated termination is ARMED)"}` +
        `\n  dev roots: ${cfg.devRoots.join(", ") || "(none — nothing can be classified dev-workload)"}` +
        `\n  config: ${CONFIG_FILE}   log: ${GUARD_LOG}\n  Ctrl-C to stop.`);
      const h = guardDaemon({
        config: cfg,
        onReport: (r) => { for (const f of r.logged) console.log(fmtGuardEvent(f)); },
        onError: (e) => console.error(`portbook guard: scan failed (${e?.message || e}) — retrying next interval`),
      });
      for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { h.stop(); console.error("\nportbook guard: stopped"); process.exit(0); });
      await new Promise(() => {}); // run until signalled
    }
    if (cmd === "verify") {
      // The repo-side half: cheap, privilege-free, and it fails BEFORE anything binds. Point a
      // pre-commit hook or CI job at it in each consuming repo.
      const r = await verifyRepo({
        project: typeof a.project === "string" ? a.project : undefined,
        file: typeof a.file === "string" ? a.file : undefined,
        strict: !!a.strict,
        list: async () => reg.list({}), listBlocks: async () => reg.listBlocks({}),
      });
      if (a.json) { console.log(JSON.stringify(r, null, 2)); }
      else console.log(fmtVerify(r));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (cmd === "env" || cmd === "ecosystem") {
      const e = await ecosystem();
      console.log(a.json ? JSON.stringify(e, null, 2) : fmtEnv(e));
      return;
    }
    // ── the machine/VM/WSL coordinator ───────────────────────────────────────────────────────────
    if (cmd === "machine") {
      const m = await machineOverview({ distro: typeof a.distro === "string" ? a.distro : undefined });
      console.log(a.json ? JSON.stringify(m, null, 2) : fmtMachine(m));
      return;
    }
    if (cmd === "wsl") {
      const sub = a._[0] || "list";
      if (sub === "list") {
        const rows = await wslDistros();
        console.log(a.json ? JSON.stringify(rows, null, 2) : fmtWsl(rows));
        return;
      }
      if (sub === "start" || sub === "stop") {
        const name = a._[1];
        if (!name) throw new Error(`wsl ${sub} requires a distro name, e.g. \`portbook wsl ${sub} rancher-desktop\``);
        const r = sub === "start" ? await startWsl(name) : await stopWsl(name);
        console.log(a.json ? JSON.stringify(r, null, 2)
          : (r.ok ? `${name}: ${sub === "start" ? "started" : "stopped"}` : `${name}: ${sub} failed — ${r.error}`));
        if (!r.ok) process.exitCode = 1;
        return;
      }
      throw new Error(`unknown wsl subcommand: ${sub} (list|start|stop)`);
    }
    if (cmd === "buildkit") {
      const sub = a._[0] || "status";
      const distro = typeof a.distro === "string" ? a.distro : undefined;
      if (sub === "status") {
        const b = await buildkitStatus({ distro });
        console.log(a.json ? JSON.stringify(b, null, 2) : fmtBuildkit(b));
        if (!b.alive) process.exitCode = 1; // a dead buildkitd is a real problem, not a note
        return;
      }
      if (sub === "start") {
        const t = requireInt("--timeout", a.timeout);
        const r = await startBuildkit({ distro, timeoutMs: t ? t * 1000 : undefined });
        console.log(a.json ? JSON.stringify(r, null, 2)
          : (r.ok ? `buildkitd started via ${r.strategy} in ${r.distro}${r.supervised ? "" : "  (NOT supervised — it dies with the WSL session)"}`
                  : `buildkitd did not start — ${r.error}`));
        if (!r.ok) process.exitCode = 1;
        return;
      }
      throw new Error(`unknown buildkit subcommand: ${sub} (status|start)`);
    }
    if (cmd === "images") {
      const r = await listImages({
        namespace: typeof a.namespace === "string" ? a.namespace : undefined,
        distro: typeof a.distro === "string" ? a.distro : undefined,
      });
      console.log(a.json ? JSON.stringify(r, null, 2) : fmtImages(r));
      if (r.error) process.exitCode = 1;
      return;
    }
    if (cmd === "build") {
      // Run an image build SERIALIZED against every other project on this machine. Two projects
      // building at once contend for the same buildkitd and the same content store, and the
      // resulting failures look random rather than like contention.
      if (!childArgv || !childArgv.length) throw new Error("build requires a command: `portbook build --project <name> -- <cmd> [args...]`");
      const project = typeof a.project === "string" ? a.project : null;
      if (!project) throw new Error("build requires --project (the build lock is per-project)");
      const got = await acquireBuildLock({
        project,
        owner: typeof a.owner === "string" ? a.owner : null,
        waitSec: requireInt("--wait", a.wait) ?? 120,
      });
      if (!got.ok) { console.error("portbook: " + got.error); process.exitCode = 1; return; }
      const [cmd0, ...args] = childArgv;
      console.error(`portbook: build lock held by "${project}" — running ${cmd0}${args.length ? " " + args.join(" ") : ""}`);
      let code = 0;
      try {
        code = await spawnChild(cmd0, args);
      } finally {
        releaseBuildLock({ token: got.lock.token }); // released even when the build fails
      }
      process.exitCode = code;
      return;
    }
    if (cmd === "rollout") {
      // Plan by default; --apply is the explicit, mutating step. A rollout rewrites a live
      // Deployment's image, so the dry run is the default and the write is opt-in.
      const plan = await planRollout({
        namespace: typeof a.namespace === "string" ? a.namespace : undefined,
        deployment: typeof a.deployment === "string" ? a.deployment : undefined,
        image: typeof a.image === "string" ? a.image : undefined,
        container: typeof a.container === "string" ? a.container : undefined,
        distro: typeof a.distro === "string" ? a.distro : undefined,
      });
      if (!plan.ok) { console.error("portbook: " + plan.error); process.exitCode = 1; return; }
      if (!a.apply) {
        console.log(fmtRollout(plan));
        console.log("\n(dry run — re-run with --apply to change the cluster)");
        return;
      }
      const res = await applyRollout(plan, { distro: typeof a.distro === "string" ? a.distro : undefined });
      console.log(a.json ? JSON.stringify(res, null, 2)
        : (res.ok ? `rollout complete: ${plan.namespace}/${plan.deployment} → ${plan.newImage}` : `rollout failed — ${res.error}`));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (cmd === "serve") {
      const port = requireInt("--port", a.port) || 7800;
      const bind = typeof a.bind === "string" ? a.bind : "127.0.0.1";
      const { serve } = await import("../src/server.js");
      await serve({ port, bind });
      const shown = bind === "0.0.0.0" ? "localhost" : bind;
      console.log(`portbook dashboard → http://${shown}:${port}   (Ctrl-C to stop)${process.env.PORTBOOK_TOKEN ? "   · token auth ON" : ""}`);
      if (a.open) openBrowser(`http://${shown}:${port}`);
      return; // the http server keeps the process alive
    }
    if (cmd === "mcp") {
      const { runMcpServer } = await import("../src/mcp.js");
      await runMcpServer(); // speaks JSON-RPC over stdio; keeps the process alive until stdin ends
      return;
    }
    if (cmd === "check") {
      const port = num(argv[1]) ?? requireInt("--port", a.port);
      if (!port) throw new Error("check requires a port, e.g. `portbook check 4100`");
      console.log(JSON.stringify(await reg.check(port), null, 2));
      return;
    }
    if (cmd === "gc") { const removed = await reg.gc(); console.log(`reclaimed ${removed.length} stale reservation(s)`); return; }
    if (cmd === "report") {
      if (!remote) throw new Error("report needs a fleet server — set PORTBOOK_SERVER=http://<host>:7800");
      const eco = await remote.report();
      console.log(`reported ${machineName()} (${eco.summary.listening} ports, ${eco.summary.containers} containers) to ${process.env.PORTBOOK_SERVER}`);
      return;
    }
    if (cmd === "fleet") {
      if (!remote) throw new Error("fleet needs a fleet server — set PORTBOOK_SERVER=http://<host>:7800");
      const f = await remote.fleet();
      console.log(a.json ? JSON.stringify(f, null, 2) : fmtFleet(f));
      return;
    }
    if (cmd === "import") {
      if (!remote) throw new Error("import needs a fleet server — set PORTBOOK_SERVER=http://<host>:7800");
      // Read THIS machine's local reservations AND territory blocks (list()/listBlocks() always read the
      // local ~/.portbook file — the client is a separate module) and commit each to the shared server
      // verbatim. A per-port "already reserved on <machine>" conflict means it's already there → skip it,
      // don't abort.
      const local = list(); // local registry, regardless of $PORTBOOK_SERVER
      const imported = [], skipped = [];
      for (const r of local) {
        try { imported.push(await remote.importReservation(r)); }
        catch (e) { if (/already reserved on/.test(e?.message || "")) skipped.push(r); else throw e; }
      }
      // Blocks too: the core lets a project overlap its OWN block, so re-importing the same block would
      // duplicate it — dedupe against what the server already holds (same machine + project + range).
      // Key on the BLOCK's own machine (importBlock carries `b.machine || me`), not the current one,
      // so blocks recorded for another machine in a migrated registry stay idempotent across re-runs.
      const localBlocks = listBlocks();
      const onServer = localBlocks.length ? await reg.listBlocks({}) : [];
      const me = machineName();
      const present = (b) => { const bm = b.machine || me; return onServer.some((s) => (s.machine || me) === bm && s.project === b.project && s.rangeStart === b.rangeStart && s.rangeEnd === b.rangeEnd); };
      const blocksImported = [], blocksSkipped = [];
      for (const b of localBlocks) {
        if (present(b)) { blocksSkipped.push(b); continue; }
        try { blocksImported.push(await remote.importBlock(b)); }
        catch (e) { if (/overlaps|contains/.test(e?.message || "")) blocksSkipped.push(b); else throw e; }
      }
      const server = process.env.PORTBOOK_SERVER;
      if (a.json) console.log(JSON.stringify({ server, imported, skipped: skipped.length, blocksImported, blocksSkipped: blocksSkipped.length }, null, 2));
      else console.log(`imported ${imported.length} reservation(s) and ${blocksImported.length} block(s) to ${server} (skipped ${skipped.length} reservation(s), ${blocksSkipped.length} block(s) already present)`);
      return;
    }
    if (cmd === "init") {
      // Adoption in one step: print the drop-in convention block, or append it to the project's
      // agent-instructions file. Idempotent — a file that already talks about portbook is left alone.
      if (!a.write) { console.log(CONVENTION); return; }
      const file = typeof a.file === "string" ? a.file : "AGENTS.md";
      const fs = await import("node:fs");
      let existing = "";
      try { existing = fs.readFileSync(file, "utf8"); } catch { /* new file */ }
      if (/portbook/i.test(existing)) { console.log(`${file} already mentions portbook — nothing appended (edit it directly to refresh)`); return; }
      fs.appendFileSync(file, (existing && !existing.endsWith("\n") ? "\n\n" : existing ? "\n" : "") + CONVENTION);
      console.log(`appended the port convention to ${file}`);
      return;
    }
    if (cmd === "completion") {
      const shell = a._[0];
      const script = COMPLETIONS[shell];
      if (!script) throw new Error(`completion requires a shell: portbook completion (bash|zsh|pwsh)`);
      console.log(script);
      return;
    }
    console.error(`unknown command: ${cmd}\n`);
    console.log(HELP);
    process.exitCode = 1;
  } catch (e) {
    console.error("portbook: " + (e?.message || e));
    process.exitCode = 1;
  }
}
main();
