// portbook MCP server — exposes the registry + ecosystem as Model Context Protocol tools so MCP
// harnesses (Claude Code, Codex, Cursor, Windsurf, Hermes) can drive portbook directly.
//
// Transport: JSON-RPC 2.0 over newline-delimited stdio (one JSON object per line, in and out). This
// is the simplest MCP transport and needs no framing headers. NOTHING but JSON-RPC may touch the
// output stream — diagnostics go to process.stderr — or the harness's parser will choke.
//
// Zero dependencies: just the registry/environment functions and node streams.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { reserve, release, renew, list, check, gc, scan, annotate, reserveBlock, releaseBlock, listBlocks, requestPort, inbox, outbox, resolveRequest, readEvents } from "./registry.js";
import { ecosystem } from "./environments.js";
import { machineOverview, wslDistros, buildkitStatus, listImages } from "./machine.js";
import { buildLockState } from "./buildlock.js";

// serverInfo reports the REAL package version, read once at load — a hardcoded literal here sat at
// 0.2.0 across two releases and pointed anyone debugging tool behavior at the wrong changelog.
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// Protocol revisions this server implements. initialize echoes the client's requested revision only
// when it's one of these — echoing an arbitrary string would claim mandatory behaviors we may not
// have — otherwise it answers PROTOCOL_VERSION and lets the client decide (per the MCP spec).
const SUPPORTED_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const PROTOCOL_VERSION = "2024-11-05"; // default when the client's revision is unknown or absent

// --- tool definitions ----------------------------------------------------------------------------
// Each tool maps 1:1 onto a registry/environment call. `inputSchema` is a JSON Schema object so the
// harness can validate/auto-complete arguments. `run(args)` returns the raw value to serialize.
const port = { type: "integer", minimum: 1, maximum: 65535 };
const TOOLS = [
  {
    name: "reserve",
    description: "Reserve a port (or a free one from a range) for a project, recording who owns it and why. Use --adopt for a service you already run on.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project the reservation belongs to (required)." },
        port: { ...port, description: "Specific port to reserve; omit to auto-pick a free one from the range." },
        count: { type: "integer", minimum: 1, description: "How many ports to reserve when auto-picking (default 1)." },
        purpose: { type: "string", description: "Human note: what this port is for." },
        owner: { type: "string", description: "Who/what holds it (e.g. an agent name)." },
        pid: { type: "integer", description: "Owning process id — lets gc reclaim the hold when the process dies." },
        ttlSec: { type: "integer", description: "Seconds until the reservation auto-expires." },
        rangeStart: { type: "integer", description: "Low end of the auto-pick range (default 4000)." },
        rangeEnd: { type: "integer", description: "High end of the auto-pick range (default 4999)." },
        adopt: { type: "boolean", description: "Register a port you're ALREADY listening on (skips the OS-free check)." },
      },
      required: ["project"],
    },
    run: (a) => reserve(a),
  },
  {
    name: "release",
    description: "Release reservation(s) by project, port, or id. At least one selector is required.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Release every reservation for this project." },
        port: { ...port, description: "Release the reservation on this port." },
        id: { type: "string", description: "Release the single reservation with this id." },
      },
    },
    run: (a) => release(a),
  },
  {
    name: "list",
    description: "List reservations (optionally for one project), annotated with live OS truth: whether each port is actually bound and whether the hold is stale.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: "Only list reservations for this project." } },
    },
    run: (a) => annotate(list(a)),
  },
  {
    name: "check",
    description: "Check a single port: its reservation (if any) and whether the OS reports it free right now.",
    inputSchema: {
      type: "object",
      properties: { port: { ...port, description: "Port to check (required)." } },
      required: ["port"],
    },
    run: (a) => check(a.port),
  },
  {
    name: "scan",
    description: "Cross-reference what's actually listening on this machine against the registry: managed, unmanaged, and ghost (reserved-but-not-listening) ports.",
    inputSchema: { type: "object", properties: {} },
    run: () => scan(),
  },
  {
    name: "ecosystem",
    description: "The full picture for this machine: host listeners labeled by process/container/reservation, containers (published + internal ports), WSL distros, and ghost reservations.",
    inputSchema: { type: "object", properties: {} },
    run: () => ecosystem(),
  },
  {
    name: "gc",
    description: "Reclaim stale reservations (dead owning PID or expired TTL — including a PID that was reused by an unrelated process). Returns the removed entries.",
    inputSchema: { type: "object", properties: {} },
    run: () => gc(),
  },
  {
    name: "renew",
    description: "Extend a TTL reservation's lifetime in place (no release+re-reserve race). Only holds that already carry a TTL are touched. Returns the renewed rows.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Renew every TTL hold for this project." },
        port: { ...port, description: "Renew the TTL hold on this port." },
        id: { type: "string", description: "Renew the single hold with this id." },
        ttlSec: { type: "integer", minimum: 1, description: "New lifetime in seconds, from now (required)." },
      },
      required: ["ttlSec"],
    },
    run: (a) => renew(a),
  },
  {
    name: "log",
    description: "The audit trail: who reserved/released/reclaimed which port, when, and why (reserve, release, gc with reason, block, request/grant/deny, expose). Use it to investigate a port that changed hands unexpectedly.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Only events for this project." },
        port: { ...port, description: "Only events touching this port." },
        op: { type: "string", description: "Only this operation (reserve, release, gc, renew, block, request, grant, deny, expose...)." },
        limit: { type: "integer", minimum: 1, description: "Max events to return, newest kept (default 200)." },
      },
    },
    run: (a) => readEvents(a),
  },
  // Port TERRITORY (AGENTS.md rule 3): blocks mirror reserveBlock/releaseBlock/listBlocks 1:1, same
  // as the CLI's `portbook block`/`blocks` and the HTTP /api/blocks endpoints.
  {
    name: "reserve_block",
    description: "Claim a contiguous port range as a project's territory: its auto-picks land inside it and other projects are rejected there. Blocks are persistent (never gc'd) until released.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project that owns the block (required)." },
        rangeStart: { ...port, description: "First port of the range (required)." },
        rangeEnd: { ...port, description: "Last port of the range, inclusive (required)." },
        owner: { type: "string", description: "Who/what claimed it (e.g. an agent name)." },
        purpose: { type: "string", description: "Human note: what this range is for." },
      },
      required: ["project", "rangeStart", "rangeEnd"],
    },
    run: (a) => reserveBlock(a),
  },
  {
    name: "list_blocks",
    description: "List reserved port blocks (project territory), optionally for one project.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: "Only list blocks for this project." } },
    },
    run: (a) => listBlocks(a),
  },
  {
    name: "release_block",
    description: "Release reserved port block(s) by id or project. At least one selector is required; supplied selectors must all match. Returns the number released.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Release the single block with this id." },
        project: { type: "string", description: "Release every block owned by this project." },
      },
    },
    run: (a) => releaseBlock(a),
  },
  // Port REQUESTS (negotiation): mirrors requestPort/inbox/outbox/resolveRequest 1:1, same as the
  // CLI's `portbook request/inbox/requests/grant/deny`. The flow that stops agents clobbering each
  // other: ask through the ledger → the holder answers → a grant hands the port over (or opens a
  // one-shot exemption through the holder's block) that the requester's `reserve` then consumes.
  {
    name: "request_port",
    description: "A port you need is held by ANOTHER project — ask for it instead of killing their server or stealing the port. Files a request the holder sees in their inbox and answers with grant_request/deny_request; once granted, the port is held for you to `reserve`. Idempotent: re-filing the same pending ask returns the existing request.",
    inputSchema: {
      type: "object",
      properties: {
        port: { ...port, description: "The held port you want (required)." },
        fromProject: { type: "string", description: "Your project — who is asking (required)." },
        fromOwner: { type: "string", description: "Who files it (e.g. an agent name)." },
        reason: { type: "string", description: "Why you need this port — shown in the holder's inbox." },
      },
      required: ["port", "fromProject"],
    },
    run: (a) => requestPort(a),
  },
  {
    name: "inbox",
    description: "Pending requests from other projects for ports YOU hold (reservations or blocks). Check it before assuming a port dispute — someone may be asking politely; answer each with grant_request or deny_request.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: "Only requests targeting this project's holds." } },
    },
    run: (a) => inbox(a),
  },
  {
    name: "my_requests",
    description: "Your outbox: every request your project has filed, all statuses, newest first. Poll it after request_port — a granted, unconsumed row means the port is being held for you: claim it with `reserve`.",
    inputSchema: {
      type: "object",
      properties: { fromProject: { type: "string", description: "Your project — whose filings to show (required)." } },
      required: ["fromProject"],
    },
    run: (a) => outbox(a),
  },
  {
    name: "grant_request",
    description: "Approve a pending request (an id from inbox): releases your reservation on that port — or issues a one-shot exemption through your block — and holds the port for the requester until they reserve it. Use when you can move, or no longer need the port.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The request id, from inbox (required)." },
        note: { type: "string", description: "Verdict note shown in the requester's outbox." },
      },
      required: ["id"],
    },
    run: (a) => resolveRequest({ ...a, action: "grant" }),
  },
  {
    name: "deny_request",
    description: "Refuse a pending request (an id from inbox): you keep the port; the requester reads the verdict and your note in their outbox. Use when the port must stay yours — add a note suggesting an alternative.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The request id, from inbox (required)." },
        note: { type: "string", description: "Verdict note shown in the requester's outbox." },
      },
      required: ["id"],
    },
    run: (a) => resolveRequest({ ...a, action: "deny" }),
  },
  // ── the machine/VM/WSL coordinator ───────────────────────────────────────────────────────────
  // READ-ONLY on purpose. These tools REPORT the state of the machine below the port registry —
  // which WSL distros are responsive, where the LIVE containerd socket is, whether buildkitd is
  // healthy, what the build lock is doing. Starting or stopping a daemon is a mutating act an
  // agent should take through the CLI, where the confirmation rules live.
  {
    name: "machine",
    description: "The machine/VM/WSL picture: WSL distros and whether each is actually RESPONSIVE (not merely 'running'), the LIVE containerd socket path (the one to pass to nerdctl --address), buildkitd's health, and the kubernetes context. Use this before any container or build command — it answers 'where do the sockets actually live on THIS machine'.",
    inputSchema: {
      type: "object",
      properties: { distro: { type: "string", description: "Target a specific WSL distro instead of auto-detecting one." } },
    },
    run: (a) => machineOverview({ distro: a.distro }),
  },
  {
    name: "wsl_list",
    description: "Every installed WSL distro with its state and a READINESS verdict. 'running' is what Windows reports; 'ready' is whether the distro actually answers a command — a distro can be running and still not be usable.",
    inputSchema: { type: "object", properties: {} },
    run: () => wslDistros(),
  },
  {
    name: "buildkit_status",
    description: "Is buildkitd healthy on this machine, and on which socket? Reports the socket path and worker count, plus every candidate socket that was checked. Returns alive:false when buildkitd is stopped or its socket is stale.",
    inputSchema: {
      type: "object",
      properties: { distro: { type: "string", description: "Target a specific WSL distro." } },
    },
    run: (a) => buildkitStatus({ distro: a.distro }),
  },
  {
    name: "images",
    description: "Images in a containerd namespace. The k8s.io namespace holds the images a cluster pulls; use it to confirm an image tag exists BEFORE rolling it out.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "containerd namespace (default k8s.io)." },
        distro: { type: "string", description: "Target a specific WSL distro." },
      },
    },
    run: (a) => listImages({ namespace: a.namespace, distro: a.distro }),
  },
  {
    name: "build_lock",
    description: "Who holds the cross-project image-build lock on this machine, and why. Builds contend for the same buildkitd and content store, so they are serialized; check this when a build is unexpectedly blocked.",
    inputSchema: { type: "object", properties: {} },
    run: () => buildLockState(),
  },
];
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// Keep ONLY the arguments a tool's schema declares. The registry accepts more fields than the tools
// advertise (probe/machine/host), and the MCP surface must not let a client smuggle those through —
// probe:false skips the OS-free check, machine forges attribution, host triggers a DNS lookup.
function declaredArgs(args, schema) {
  const out = {};
  for (const k of Object.keys(schema?.properties || {})) if (args?.[k] !== undefined) out[k] = args[k];
  return out;
}

// --- JSON-RPC handling ----------------------------------------------------------------------------
// Dispatch one parsed request. Returns the response object to send, or null for notifications (any
// message without an id, e.g. "notifications/initialized") which MUST get no reply.
async function handle(msg) {
  const isNotification = msg == null || msg.id === undefined || msg.id === null;
  const { id, method, params } = msg || {};

  // Notifications never get a response — including unknown "notifications/*".
  if (isNotification) return null;

  try {
    if (method === "initialize") {
      return ok(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "portbook", version: VERSION },
      });
    }
    if (method === "ping") return ok(id, {});
    if (method === "tools/list") {
      return ok(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    }
    if (method === "tools/call") {
      const tool = TOOL_BY_NAME.get(params?.name);
      if (!tool) return ok(id, { content: [{ type: "text", text: `unknown tool: ${params?.name}` }], isError: true });
      try {
        const value = await tool.run(declaredArgs(params.arguments, tool.inputSchema));
        return ok(id, { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
      } catch (e) {
        // Tool-level failures are reported as a successful result with isError — not a JSON-RPC error.
        return ok(id, { content: [{ type: "text", text: e?.message || String(e) }], isError: true });
      }
    }
    // A request (has an id) for a method we don't implement.
    return err(id, -32601, "method not found");
  } catch (e) {
    return err(id, -32603, e?.message || String(e)); // internal error — should be rare
  }
}

// A parsed line is either one message or a JSON-RPC batch (Array). Batches ARE supported (mandatory
// in MCP 2025-03-26, plain JSON-RPC 2.0 otherwise): elements are handled in order and the non-null
// replies go out as ONE array; a batch of only notifications gets no reply; an empty batch is
// invalid per spec. Silently dropping an array would strand every request in it that carries an id.
async function dispatch(msg) {
  if (!Array.isArray(msg)) return handle(msg);
  if (!msg.length) return err(null, -32600, "empty batch");
  const replies = [];
  for (const m of msg) { const r = await handle(m); if (r) replies.push(r); }
  return replies.length ? replies : null;
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const err = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

// Run the server over the given streams (defaults to real stdio; injectable for tests). Resolves when
// the input stream ends. Reads newline-delimited JSON, buffering partial lines across chunks; writes
// each response as one line of JSON. Malformed lines are skipped (logged to stderr), never crash.
export function runMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    let buf = "";
    let chain = Promise.resolve(); // serializes handlers so responses are emitted in request order
    // An abruptly killed harness surfaces as a stream 'error' (EPIPE when a reply hits the severed
    // pipe, read errors on stdin) — with no listener that's an unhandled 'error' event, i.e. a crash.
    // Treat either side dying as end-of-session; the write guard covers streams that throw instead.
    input.on("error", () => resolve());
    output.on("error", () => resolve());
    const write = (obj) => { if (!obj) return; try { output.write(JSON.stringify(obj) + "\n"); } catch { /* peer gone */ } };

    input.setEncoding?.("utf8");
    input.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); }
        catch { process.stderr.write("portbook mcp: skipping malformed line\n"); continue; }
        chain = chain.then(() => dispatch(req)).then(write).catch((e) => process.stderr.write(`portbook mcp: ${e?.message || e}\n`));
      }
    });
    input.on("end", resolve);
    input.on("close", resolve);
  });
}

// Allow `node src/mcp.js` to start the server directly (in addition to being driven by the CLI's
// `portbook mcp` command). Guarded so a plain `import` of this module never auto-runs — only direct
// execution, where argv[1] is this file, does. Errors go to stderr to keep stdout pure JSON-RPC.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMcpServer().catch((e) => { process.stderr.write(`portbook mcp: ${e?.message || e}\n`); process.exit(1); });
}
