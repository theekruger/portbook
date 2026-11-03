// Machine-coordinator test — the pure parsers behind `portbook machine`: version blocks,
// nerdctl's JSONL image list, kubectl contexts, OpenRC status, and image refs.
//
// Hermetic: no wsl.exe, no containerd, no kubectl and no network are needed on any OS. The
// live shell-outs are exercised implicitly by `portbook machine` on a Windows dev box; here they
// run with $PORTBOOK_NO_WSL=1 so the "missing runtime yields empty results, never throws"
// contract is what we actually assert.
import {
  parseVersionBlocks,
  parseNerdctlImages,
  parseKubectlContexts,
  parseRcStatus,
  parseImageRef,
  parseBuildkitContainers,
  wslDistros,
  machineOverview,
  CONTAINERD_SOCKET_CANDIDATES,
  BUILDKIT_SOCKET_CANDIDATES,
} from "../src/machine.js";

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log("  PASS " + n)) : (fail++, console.log("  FAIL " + n)); };

// ── version blocks ────────────────────────────────────────────────────────────────────────────────
// Real `nerdctl version` output: a Client section whose Version belongs to the SECTION, and a
// Server section whose containerd/runc Versions belong to nested TOOL headers.
{
  const sample = [
    "Client:",
    " Version:\tv2.2.2",
    " OS/Arch:\tlinux/amd64",
    " Git commit:\t20bbfaa940ddc532b8587ac6aeef88e76c8abf77",
    " buildctl:",
    "  Version:\tv0.28.1",
    "  GitCommit:\t45b038cd0b2ec2d34013ce0f085522276f7ee0d8",
    "",
    "Server:",
    " containerd:",
    "  Version:\tv2.3.2",
    "  GitCommit:\tfff62f14765df376e5fc36f5a8f8e795b5670f61",
    " runc:",
    "  Version:\t1.4.3",
  ].join("\n");
  const b = parseVersionBlocks(sample);
  ok("a section-level Version is keyed by the section", b.Client?.version === "v2.2.2");
  ok("a tool-level Version is keyed by the tool", b.containerd?.version === "v2.3.2");
  ok("the server's containerd wins over the client's", b.containerd?.version === "v2.3.2");
  ok("GitCommit is captured as the revision", b.containerd?.revision === "fff62f14765df376e5fc36f5a8f8e795b5670f61");
  ok("nested tools are parsed too", b.runc?.version === "1.4.3" && b.buildctl?.version === "v0.28.1");
  ok("the client's 'Git commit' spelling is captured", b.Client?.revision === "20bbfaa940ddc532b8587ac6aeef88e76c8abf77");
  ok("garbage → empty object (no throw)", Object.keys(parseVersionBlocks("nope\n")).length === 0);
  ok("empty input → empty object", Object.keys(parseVersionBlocks("")).length === 0);
}

// ── nerdctl images (JSONL, one object per line) ──────────────────────────────────────────────────
{
  const sample = [
    '{"CreatedAt":"2026-07-28 22:33:56 -0700 PDT","Digest":"sha256:fe8eaa5b119dfcd35f7338261867dc03eb087cd562275e00a077d8451f78c828","ID":"fe8eaa5b119d","Repository":"alkahest-frontend","Tag":"cycle30-v2","Name":"docker.io/library/alkahest-frontend:cycle30-v2","Size":"75.57MB","BlobSize":"72.29MB","Platform":"linux/amd64"}',
    '{"ID":"c6a40ad18ec3","Repository":"alkahest-backend","Tag":"latest","Size":"1.636GB","Platform":"linux/amd64"}',
  ].join("\n");
  const imgs = parseNerdctlImages(sample);
  ok("both JSONL rows are parsed", imgs.length === 2);
  ok("repository/tag/size are mapped", imgs[0].repository === "alkahest-frontend" && imgs[0].tag === "cycle30-v2" && imgs[0].size === "75.57MB");
  ok("missing fields become empty strings, not undefined", imgs[1].digest === "" && imgs[1].platform === "linux/amd64");
  ok("a torn line is skipped, not fatal", parseNerdctlImages('{"Repository":"a","Tag":"b"}\n{"broken"\n').length === 1);
  ok("non-JSON noise is skipped", parseNerdctlImages("warning: something\n\n").length === 0);
  ok("empty input → empty list", parseNerdctlImages("").length === 0);
}

// ── kubectl contexts ────────────────────────────────────────────────────────────────────────────
{
  const sample = [
    "CURRENT   NAME      CLUSTER   AUTHINFO   NAMESPACE",
    "*         default   default   default    ",
    "          other     other     other      dev",
  ].join("\n");
  const ctx = parseKubectlContexts(sample);
  ok("both contexts are parsed", ctx.length === 2);
  ok("the '*' marks the current context", ctx[0].current === true && ctx[0].name === "default");
  ok("a non-current context is flagged false", ctx[1].current === false);
  ok("an empty trailing NAMESPACE does not shift columns", ctx[0].authInfo === "default" && ctx[0].namespace === "");
  ok("a namespace is captured when present", ctx[1].namespace === "dev");
  ok("a header-only table → no rows", parseKubectlContexts("CURRENT NAME").length === 0);
  ok("empty input → no rows", parseKubectlContexts("").length === 0);
}

// ── OpenRC status ────────────────────────────────────────────────────────────────────────────────
{
  ok("'started' reads as running", parseRcStatus(" * status: started").running === true);
  ok("'stopped' reads as not running", parseRcStatus(" * status: stopped").running === false);
  ok("the state word is captured", parseRcStatus(" * status: crashed").state === "crashed");
  ok("unparseable output is neither running nor crashing", parseRcStatus("???").running === false && parseRcStatus("???").state === null);
}

// ── image refs ───────────────────────────────────────────────────────────────────────────────────
{
  ok("repo:tag splits", parseImageRef("alkahest-frontend:cycle30-v2").tag === "cycle30-v2");
  ok("the repository keeps its registry prefix", parseImageRef("docker.io/library/alpine:3.19").repository === "docker.io/library/alpine");
  ok("a registry PORT is not a tag separator", parseImageRef("localhost:5000/app").tag === null && parseImageRef("localhost:5000/app").repository === "localhost:5000/app");
  ok("a registry port AND a tag split correctly", parseImageRef("localhost:5000/app:v2").tag === "v2" && parseImageRef("localhost:5000/app:v2").repository === "localhost:5000/app");
  ok("a digest ref is a digest, not a tag", parseImageRef("app@sha256:abc").digest === "sha256:abc" && parseImageRef("app@sha256:abc").tag === null);
  ok("a bare name has no tag", parseImageRef("alpine").tag === null && parseImageRef("alpine").repository === "alpine");
  ok("empty input → null", parseImageRef("") === null && parseImageRef("   ") === null);
}

// ── buildkit containers ───────────────────────────────────────────────────────────────────────────
// `nerdctl ps -a` leaves IMAGE and NAMES empty for some runtimes, so the row is matched by its ID
// and the "Up" marker rather than by fixed column offsets.
{
  const sample = [
    "CONTAINER ID    IMAGE    COMMAND    CREATED    STATUS    PORTS    NAMES",
    "e4f16accc3a7                 \"/usr/bin/buildkitd-…\"    57 seconds ago    Up",
    "fbdcb84c7bbb                 \"/usr/bin/buildkitd-…\"    2 months ago      Created",
    "0d031d129558                 \"/coredns -conf /etc…\"    35 minutes ago    Up",
  ].join("\n");
  const rows = parseBuildkitContainers(sample, "moby");
  ok("only buildkitd rows are kept", rows.length === 2);
  ok("the id is taken from the first column", rows[0].id === "e4f16accc3a7");
  ok("'Up' means running", rows[0].running === true);
  ok("'Created' means not running", rows[1].running === false && rows[1].id === "fbdcb84c7bbb");
  ok("the namespace is carried through", rows[0].namespace === "moby");
  ok("a non-buildkit row is ignored", !rows.some((r) => r.id === "0d031d129558"));
  ok("an empty table → no rows", parseBuildkitContainers("", "moby").length === 0);
}

// ── socket candidate tables ──────────────────────────────────────────────────────────────────────
{
  ok("the docker-managed containerd socket is a candidate", CONTAINERD_SOCKET_CANDIDATES.includes("/var/run/docker/containerd/containerd.sock"));
  ok("the k3s-managed containerd socket is a candidate", CONTAINERD_SOCKET_CANDIDATES.includes("/run/k3s/containerd/containerd.sock"));
  ok("buildkitd's socket is a candidate", BUILDKIT_SOCKET_CANDIDATES.includes("/run/buildkit/buildkitd.sock"));
}

// ── the live layer degrades, it never throws ─────────────────────────────────────────────────────
{
  process.env.PORTBOOK_NO_WSL = "1";
  const rows = await wslDistros();
  ok("with WSL probing off, the distro list is empty (not an error)", Array.isArray(rows) && rows.length === 0);

  const m = await machineOverview();
  ok("machineOverview never throws when nothing is available", !!m && typeof m === "object");
  ok("the overview always has its four sections", !!(m.distros && m.containerd && m.buildkit && m.k8s));
  ok("a missing runtime reports a REASON, not a crash", typeof m.containerd.reason === "string" && m.containerd.socket === null);
  ok("a missing runtime leaves buildkitd not-alive, not undefined", m.buildkit.alive === false);
  ok("buildkitd reports its MODE, not just a boolean", m.buildkit.mode === null);
  ok("buildkitd lists the containers it found", Array.isArray(m.buildkit.containers));
  delete process.env.PORTBOOK_NO_WSL;
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
