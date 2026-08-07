// ── VERIFY: the repo-side gate ───────────────────────────────────────────────────────────────────
// The guard catches an unregistered server at RUNTIME, on this machine, after it's already bound.
// `verify` catches the same mistake earlier and cheaper — at commit/CI time, in the app's own repo,
// before the port ever gets bound anywhere. A project declares the ports it binds in `.portbook.json`
// and `portbook verify` exits nonzero unless every one of them is actually reserved to that project.
//
// This is the half of enforcement that scales: it needs no daemon, no privileges, and no ability to
// touch a process — a repo that doesn't obey the convention simply fails its own pre-commit hook.
import fs from "node:fs";
import path from "node:path";
import { list as localList, listBlocks as localListBlocks, machineName } from "./registry.js";

export const DECL_FILE = ".portbook.json";

// The declaration. Ports accept three shapes so adopting this is a 30-second edit:
//   "ports": [5880, 5881]
//   "ports": [{ "port": 5880, "name": "backend api" }]
//   "ports": { "api": 5880, "ui": 5881 }
// `block` (e.g. "4000-4099") declares owned territory; `optional: true` on a port means "reserved
// only while running" — checked for OWNERSHIP if held, never required to exist.
export function readDeclaration(dir = process.cwd(), file) {
  const target = file ? path.resolve(dir, file) : path.join(dir, DECL_FILE);
  let raw;
  try { raw = fs.readFileSync(target, "utf8"); } catch { return { file: target, exists: false, ports: [] }; }
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`${target} is not valid JSON: ${e.message}`); }
  const ports = [];
  const push = (port, name, optional) => {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${target}: invalid port ${JSON.stringify(port)}`);
    ports.push({ port: n, name: name || null, optional: !!optional });
  };
  const p = j.ports;
  if (Array.isArray(p)) for (const e of p) (e && typeof e === "object") ? push(e.port, e.name, e.optional) : push(e);
  else if (p && typeof p === "object") for (const [name, v] of Object.entries(p)) push(v, name);
  return {
    file: target, exists: true, project: typeof j.project === "string" ? j.project : null,
    block: typeof j.block === "string" ? j.block : null, ports,
  };
}

// Best-effort: ports hardcoded in package.json scripts. A repo that declares 5880 but whose `dev`
// script says `--port 3000` is exactly the "developed incorrectly, doesn't obey portbook" case the
// declaration alone can't see. Warnings by default (regexes over shell strings are heuristics);
// `--strict` promotes them to failures for CI.
export function scanPackageScripts(dir = process.cwd()) {
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { return []; }
  const out = [];
  for (const [script, body] of Object.entries(pkg.scripts || {})) {
    if (typeof body !== "string") continue;
    for (const m of body.matchAll(/(?:--port[= ]|-p[= ]|\bPORT=|localhost:|127\.0\.0\.1:)(\d{2,5})\b/g)) {
      const port = Number(m[1]);
      // $PORT / {port} indirection IS the convention — only literals are suspicious. 1-65535 only.
      if (port >= 1 && port <= 65535) out.push({ port, script, raw: body.trim().slice(0, 80) });
    }
  }
  return out;
}

// Cross-reference declaration → registry. `list`/`listBlocks` are injectable so the CLI can pass the
// fleet client when $PORTBOOK_SERVER is set (a shared ledger must be verified against, not bypassed).
export async function verify(opts = {}) {
  const dir = opts.dir || process.cwd();
  const decl = opts.declaration || readDeclaration(dir, opts.file);
  const project = opts.project || decl.project;
  const list = opts.list || (async () => localList({}));
  const listBlocks = opts.listBlocks || (async () => localListBlocks({}));
  const problems = [], warnings = [], checks = [];

  if (!decl.exists) {
    problems.push(`no ${DECL_FILE} in ${dir} — declare the ports this project binds so they can be verified` +
      `\n    e.g. {"project":"${project || "myapp"}","ports":[{"port":4100,"name":"api"}]}`);
    return { ok: false, project, file: decl.file, declared: [], checks, problems, warnings, strict: !!opts.strict };
  }
  if (!project) problems.push(`${decl.file} has no "project" — add one (or pass --project <name>)`);
  if (opts.project && decl.project && opts.project !== decl.project) {
    problems.push(`--project ${opts.project} does not match "project": "${decl.project}" in ${decl.file}`);
  }

  const me = machineName();
  const rows = (await list()).filter((r) => !r.machine || r.machine === me);
  const byPort = new Map(rows.map((r) => [r.port, r]));

  for (const d of decl.ports) {
    const r = byPort.get(d.port);
    const label = d.name ? `${d.port} (${d.name})` : String(d.port);
    if (!r) {
      if (d.optional) { checks.push({ ...d, status: "unreserved-optional" }); continue; }
      checks.push({ ...d, status: "unreserved" });
      problems.push(`port ${label} is declared but NOT reserved — run:\n    portbook reserve --project ${project || "<name>"} --port ${d.port}${d.name ? ` --purpose "${d.name}"` : ""}`);
    } else if (project && r.project !== project) {
      checks.push({ ...d, status: "wrong-project", heldBy: r.project });
      problems.push(`port ${label} is reserved by "${r.project}", not "${project}" — don't bind it; ask instead:\n    portbook request --port ${d.port} --from ${project} --reason "<why>" --wait`);
    } else {
      checks.push({ ...d, status: "ok", id: r.id });
    }
  }

  if (decl.block) {
    const m = String(decl.block).match(/^(\d+)\s*-\s*(\d+)$/);
    if (!m) problems.push(`${decl.file}: "block" must look like "4000-4099", got ${JSON.stringify(decl.block)}`);
    else {
      const [lo, hi] = [Number(m[1]), Number(m[2])];
      const blocks = (await listBlocks()).filter((b) => !b.machine || b.machine === me);
      const held = blocks.find((b) => b.project === project && b.rangeStart === lo && b.rangeEnd === hi);
      if (!held) problems.push(`block ${lo}-${hi} is declared but not claimed — run:\n    portbook block --project ${project || "<name>"} --range ${lo}-${hi}`);
      // Declared ports outside your own declared territory are a drift smell, not a failure.
      for (const d of decl.ports) if (d.port < lo || d.port > hi) warnings.push(`port ${d.port} is outside this project's declared block ${lo}-${hi}`);
    }
  }

  const declaredPorts = new Set(decl.ports.map((d) => d.port));
  for (const hit of opts.skipScripts ? [] : scanPackageScripts(dir)) {
    if (declaredPorts.has(hit.port)) continue;
    const msg = `package.json script "${hit.script}" hardcodes port ${hit.port}, which is not declared in ${DECL_FILE}` +
      `\n    either declare+reserve it, or bind $PORT via: portbook run --project ${project || "<name>"} -- npm run ${hit.script}`;
    (opts.strict ? problems : warnings).push(msg);
  }

  return { ok: problems.length === 0, project, file: decl.file, declared: decl.ports, checks, problems, warnings, strict: !!opts.strict };
}
