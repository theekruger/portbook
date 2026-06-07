#!/usr/bin/env node
import { reserve, release, list, check, gc, FILE } from "../src/registry.js";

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
                   [--purpose "..."] [--owner <agent>] [--pid <pid>] [--ttl <seconds>] [--adopt]
  portbook release (--project <name> | --port <p> | --id <id>)
  portbook list [--project <name>]
  portbook check <port>
  portbook gc          # reclaim dead-PID / expired reservations
  portbook where       # print the registry file path

Examples:
  portbook reserve --project jobgetter --port 4100 --purpose "seeker origin" --owner claude
  portbook reserve --project hermes --count 1 --range 4200-4299
  portbook check 4100
  portbook list`;

function fmt(rows) {
  if (!rows.length) return "(no reservations)";
  const pad = (s, n) => String(s ?? "").padEnd(n);
  const head = `${pad("PORT", 6)} ${pad("PROJECT", 18)} ${pad("STATUS", 9)} ${pad("PID", 8)} ${pad("PURPOSE", 26)} OWNER`;
  const lines = rows.map(
    (r) => `${pad(r.port, 6)} ${pad(r.project, 18)} ${pad(r.status, 9)} ${pad(r.pid ?? "-", 8)} ${pad((r.purpose || "").slice(0, 26), 26)} ${r.owner || "-"}`
  );
  return [head, ...lines].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  try {
    if (!cmd || cmd === "help" || a.help) { console.log(HELP); return; }
    if (cmd === "where") { console.log(FILE); return; }
    if (cmd === "reserve") {
      let rangeStart, rangeEnd;
      if (typeof a.range === "string" && a.range.includes("-")) { const [s, e] = a.range.split("-"); rangeStart = num(s); rangeEnd = num(e); }
      const made = await reserve({
        project: a.project, port: num(a.port), count: num(a.count) || 1,
        purpose: typeof a.purpose === "string" ? a.purpose : null,
        owner: typeof a.owner === "string" ? a.owner : null,
        pid: num(a.pid), ttlSec: num(a.ttl), rangeStart, rangeEnd, adopt: !!a.adopt,
      });
      console.log(made.map((m) => m.port).join("\n"));
      return;
    }
    if (cmd === "release") { const n = await release({ project: a.project, port: num(a.port), id: a.id }); console.log(`released ${n} reservation(s)`); return; }
    if (cmd === "list") { console.log(fmt(list({ project: a.project }))); return; }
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
