import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { parseSession } from "../dist/adapters/codex.js";
import { emptyReport, hash16 } from "../dist/util.js";
import { changedFilesOf } from "../dist/workflow.js";

const record = (type, payload) => ({ type, payload });
const event = (type, fields) => record("event_msg", { type, ...fields });
const item = (type, id, fields) => event("item_completed", { item: { type, id, ...fields } });
const call = (id, name, input) =>
  record("response_item", { type: "custom_tool_call", name, call_id: id, input });
async function parse(t, records) {
  const dir = await mkdtemp(join(tmpdir(), "codex-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "log.jsonl");
  await writeFile(
    file,
    records
      .map((r, i) =>
        JSON.stringify({
          timestamp: new Date(Date.UTC(2026, 10, 20, 0, 0, i)).toISOString(),
          ...r,
        }),
      )
      .join("\n"),
  );
  return parseSession(file, emptyReport("codex", null), {
    since: new Date(0),
    now: new Date(),
    verbose() {},
  });
}

it("uses desktop items once and keeps prompt, cwd, code and output local", async (t) => {
  const edit = item("FileChange", "edit", {
    status: "completed",
    changes: {
      "/private/project/secret.ts": {
        type: "update",
        unified_diff: "@@ -1 +1,2 @@\n-old\n+secret\n+next",
      },
      "/private/project/second.ts": { type: "add", content: "secret\n" },
      "/private/project/third.ts": { type: "delete", content: "secret\n" },
    },
  });
  const s = await parse(t, [
    record("session_meta", { id: "session", cwd: "/private/project" }),
    item("UserMessage", "human", { content: [{ type: "text", text: "fix this secret bug" }] }),
    event("user_message", { message: "fix this secret bug" }),
    call("cell", "exec", "await tools.apply_patch(secret)"),
    call("edit", "apply_patch", "*** Update File: secret.ts\n+secret"),
    edit,
    edit,
    item("CommandExecution", "check", {
      status: "completed",
      exit_code: 0,
      command: ["/bin/zsh", "-lc", "pnpm test"],
      aggregated_output: "secret",
    }),
    item("AgentMessage", "answer", {}),
    record("response_item", { type: "message", role: "assistant" }),
  ]);
  assert.equal(s.counts.userPrompts, 1);
  assert.equal(s.counts.promptWords, 4);
  assert.equal(s.counts.assistantMessages, 1);
  assert.equal(s.counts.toolCalls, 2);
  assert.equal(s.agentic.maxToolCallsPerTurn, 2);
  assert.equal(s.workflow.codeChange, "success");
  assert.equal(s.workflow.finalVerification, "passed");
  assert.equal(s.outcome.additions, 3);
  assert.equal(s.outcome.deletions, 2);
  assert.deepEqual(s.outcome.editDays, ["2026-11-20"]);
  assert.equal(changedFilesOf(s).paths.length, 3);
  assert.doesNotMatch(JSON.stringify(s), /secret|private|pnpm/);
});

it("does not replace the child identity or count failed patches and commands as wins", async (t) => {
  const s = await parse(t, [
    record("session_meta", { id: "child", cwd: "/project", parent_thread_id: "parent" }),
    record("session_meta", { id: "parent", cwd: "/wrong" }),
    item("FileChange", "f", {
      status: "failed",
      changes: { "/project/f.ts": { type: "add", content: "lost" } },
    }),
    item("CommandExecution", "c", { command: ["git", "commit"], status: "failed", exit_code: 1 }),
  ]);
  assert.equal(s.id, hash16("child"));
  assert.equal(s.projectId, hash16("/project"));
  assert.equal(s.isSubagent, true);
  assert.equal(s.workflow.codeChange, "failure");
  assert.equal(s.outcome.additions, null);
  assert.notEqual(s.workflow.delivery, "observed");
});

it("preserves legacy prompts and raw patch diffs", async (t) => {
  const s = await parse(t, [
    event("user_message", { message: "patch it" }),
    call(
      "x",
      "apply_patch",
      "*** Begin Patch\n*** Update File: src/foo.ts\n-old\n+new\n*** End Patch",
    ),
    record("response_item", {
      type: "custom_tool_call_output",
      call_id: "x",
      output: "Script completed",
    }),
  ]);
  assert.equal(s.counts.userPrompts, 1);
  assert.equal(s.workflow.codeChange, "success");
  assert.equal(s.outcome.additions, 1);
  assert.equal(s.outcome.deletions, 1);
});

it("counts a desktop patch once across different IDs and retains earlier raw-only turns", async (t) => {
  const raw = (id) => [
    call(id, "apply_patch", "*** Begin Patch\n*** Update File: file.ts\n-old\n+new\n*** End Patch"),
    record("response_item", {
      type: "custom_tool_call_output",
      call_id: id,
      output: "Script completed",
    }),
  ];
  const s = await parse(t, [
    record("turn_context", {}),
    ...raw("legacy"),
    record("turn_context", {}),
    ...raw("copy"),
    item("FileChange", "native", {
      status: "completed",
      changes: { "file.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+new" } },
    }),
  ]);
  assert.equal(s.counts.toolCalls, 2);
  assert.equal(s.outcome.additions, 2);
  assert.equal(s.outcome.deletions, 2);
});
