#!/usr/bin/env node
import { reserve, release, list, check, gc, scan, annotate, FILE } from "../src/registry.js";
import { ecosystem } from "../src/environments.js";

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
const num = (v) => (v == null || v === true ? undefined : Number(v));

const HELP = `portbook — machine-wide port registry (so agents & servers stop colliding)

Usage:
  portbook reserve --project <name> [--port <p> | --count <n>] [--range <a-b>]
                   [--purpose "..."] [--owner <agent>] [--pid <pid>] [--ttl <seconds>] [--adopt] [--json]
  portbook release (--project <name> | --port <p> | --id <id>)
  portbook list [--project <name>] [--json] [--no-probe]    # reserved ports + live OS state
  portbook scan [--range <a-b>] [--json]                    # what's ACTUALLY listening on this machine
  portbook env [--json]                                     # full ecosystem: host + containers + WSL
  portbook serve [--port 7800] [--bind 127.0.0.1] [--open]  # live web dashboard (zero-dependency)
  portbook mcp                                              # MCP stdio server (JSON-RPC) for AI agent harnesses
  portbook check <port>                                     # is a port reserved and/or OS-free? (JSON)
  portbook gc                                               # reclaim dead-PID / expired reservations
  portbook where                                            # print the registry file path

Examples:
  portbook reserve --project jobgetter --port 4100 --purpose "seeker origin" --owner claude
  PORT=$(portbook reserve --project hermes --count 1 --range 4200-4299)
  portbook env                                              # containers labeled by name/image
  portbook serve --open                                     # open the dashboard in your browser
  portbook scan --range 4000-9000`;

function fmt(rows) {
  if (!rows.length) return "(no reservations)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const liveOf = (r) => (r.bound == null ? "?" : r.stale ? "stale" : r.bound ? "yes" : "no");
  const head = `${pad("PORT", 6)} ${pad("PROJECT", 16)} ${pad("BOUND", 6)} ${pad("PID", 8)} ${pad("PURPOSE", 24)} OWNER`;
  const lines = rows.map(
    (r) => `${pad(r.port, 6)} ${pad(r.project, 16)} ${pad(liveOf(r), 6)} ${pad(r.pid ?? "-", 8)} ${pad((r.purpose || "").slice(0, 24), 24)} ${r.owner || "-"}`
  );
  const stale = rows.filter((r) => r.stale).length;
  const ghosts = rows.filter((r) => r.bound === false && !r.stale).length;
  const notes = [];
  if (stale) notes.push(`${stale} stale (dead PID / expired) — run \`portbook gc\``);
  if (ghosts) notes.push(`${ghosts} reserved but nothing is listening — check \`portbook scan\``);
  return [head, ...lines, ...(notes.length ? ["", ...notes.map((n) => "• " + n)] : [])].join("\n");
}

function fmtScan(res, inRange) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const byPort = (a, b) => a.port - b.port;
  const row = (port, pid, proc, tag) => `${pad(port, 6)} ${pad(pid ?? "-", 8)} ${pad((proc || "-").slice(0, 20), 20)} ${tag}`;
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
    for (const r of ghosts) lines.push(`${pad(r.port, 6)} ${pad(r.pid ?? "-", 8)} ${pad("-", 20)} reserved by ${r.project}`);
  }
  return lines.join("\n");
}

function parseRange(v) {
  if (typeof v === "string" && v.includes("-")) { const [s, e] = v.split("-"); return [num(s), num(e)]; }
  return [undefined, undefined];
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

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  try {
    if (!cmd || cmd === "help" || a.help) { console.log(HELP); return; }
    if (cmd === "where") { console.log(FILE); return; }
    if (cmd === "reserve") {
      const [rangeStart, rangeEnd] = parseRange(a.range);
      const made = await reserve({
        project: a.project, port: num(a.port), count: num(a.count) || 1,
        purpose: typeof a.purpose === "string" ? a.purpose : null,
        owner: typeof a.owner === "string" ? a.owner : null,
        pid: num(a.pid), ttlSec: num(a.ttl), rangeStart, rangeEnd, adopt: !!a.adopt,
      });
      console.log(a.json ? JSON.stringify(made, null, 2) : made.map((m) => m.port).join("\n"));
      return;
    }
    if (cmd === "release") { const n = await release({ project: a.project, port: num(a.port), id: a.id }); console.log(`released ${n} reservation(s)`); return; }
    if (cmd === "list") {
      const rows = list({ project: a.project });
      const annotated = a["no-probe"] ? rows.map((r) => ({ ...r, bound: null, stale: null })) : await annotate(rows);
      console.log(a.json ? JSON.stringify(annotated, null, 2) : fmt(annotated));
      return;
    }
    if (cmd === "scan") {
      const [lo, hi] = parseRange(a.range);
      const res = await scan();
      if (a.json) { console.log(JSON.stringify(res, null, 2)); return; }
      console.log(fmtScan(res, (p) => lo == null || (p >= lo && p <= hi)));
      return;
    }
    if (cmd === "env" || cmd === "ecosystem") {
      const e = await ecosystem();
      console.log(a.json ? JSON.stringify(e, null, 2) : fmtEnv(e));
      return;
    }
    if (cmd === "serve") {
      const port = num(a.port) || 7800;
      const bind = typeof a.bind === "string" ? a.bind : "127.0.0.1";
      const { serve } = await import("../src/server.js");
      await serve({ port, bind });
      const shown = bind === "0.0.0.0" ? "localhost" : bind;
      console.log(`portbook dashboard → http://${shown}:${port}   (Ctrl-C to stop)`);
      if (a.open) openBrowser(`http://${shown}:${port}`);
      return; // the http server keeps the process alive
    }
    if (cmd === "mcp") {
      const { runMcpServer } = await import("../src/mcp.js");
      await runMcpServer(); // speaks JSON-RPC over stdio; keeps the process alive until stdin ends
      return;
    }
    if (cmd === "check") {
      const port = num(argv[1]) ?? num(a.port);
      if (!port) throw new Error("check requires a port, e.g. `portbook check 4100`");
      console.log(JSON.stringify(await check(port), null, 2));
      return;
    }
    if (cmd === "gc") { const removed = await gc(); console.log(`reclaimed ${removed.length} stale reservation(s)`); return; }
    console.error(`unknown command: ${cmd}\n`);
    console.log(HELP);
    process.exitCode = 1;
  } catch (e) {
    console.error("portbook: " + (e?.message || e));
    process.exitCode = 1;
  }
}
main();
