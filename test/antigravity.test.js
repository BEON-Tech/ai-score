import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  classifierInput,
  collectFrom,
  parseSession,
  promptText,
  stepOutcome,
} from "../dist/adapters/antigravity.js";
import { databaseSync, emptyReport, hash16 } from "../dist/util.js";

// Real conversations recorded with agy 1.6.4, the desktop app 2.43 and the IDE
// 2.10 against a throwaway repo, with paths and ids replaced.
const FIXTURES = fileURLToPath(new URL("./fixtures/antigravity", import.meta.url));
const CLI = "aaaaaaaa-0000-4000-8000-000000000001";
const SUBAGENT = "aaaaaaaa-0000-4000-8000-000000000002";
const APP = "aaaaaaaa-0000-4000-8000-000000000003";
const IDE = "aaaaaaaa-0000-4000-8000-000000000004";

const ctx = { since: new Date(0), now: new Date(), verbose: () => {} };
const logs = (app, id, name = "transcript_full.jsonl") =>
  join(FIXTURES, app, "brain", id, ".system_generated", "logs", name);

const at = (i) => new Date(1700000000000 + i * 1000).toISOString();
const user = (i, text) => ({
  step_index: i,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: at(i),
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});
const plan = (i, tool_calls, extra = {}) => ({
  step_index: i,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at: at(i),
  model: "gemini-test",
  input_tokens: 100,
  cache_read_tokens: 50,
  output_tokens: 10,
  tool_calls,
  ...extra,
});
const result = (i, extra = {}) => ({
  step_index: i,
  source: "MODEL",
  type: "GENERIC",
  status: "DONE",
  created_at: at(i),
  content: "ok",
  ...extra,
});
const system = (i, content) => ({
  step_index: i,
  source: "SYSTEM",
  type: "SYSTEM_MESSAGE",
  status: "DONE",
  created_at: at(i),
  content,
});
const edit = { name: "edit_file", args: { Path: "/repo/a.js", Target: "a", Replacement: "b" } };
const run = (CommandLine) => ({ name: "run_command", args: { CommandLine } });

async function parse(steps, { name = "transcript_full.jsonl", workspace = "/repo" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "agy-"));
  try {
    const file = join(dir, name);
    await writeFile(
      file,
      steps.map((s) => (typeof s === "string" ? s : JSON.stringify(s))).join("\n"),
    );
    const report = emptyReport("antigravity", null);
    const session = await parseSession({ id: "c1", file }, [], workspace, report, ctx);
    return { session, report };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A `~/.gemini` holding the fixtures, for the tests that add to it. */
async function withHome(fn) {
  const root = await mkdtemp(join(tmpdir(), "gemini-"));
  try {
    await cp(FIXTURES, root, { recursive: true });
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const byId = (report, id) => report.sessions.find((s) => s.id === hash16(id));

describe("antigravity / recorded conversations", () => {
  it("reads the CLI, the desktop app and the IDE as one harness", async () => {
    const report = await collectFrom(FIXTURES, ctx);
    assert.equal(report.detected, true);
    assert.equal(report.parseErrors, 0);
    // Four transcripts, one of them a subagent folded into its parent.
    assert.equal(report.sessionsScanned, 3);
    assert.deepEqual(
      report.sessions.map((s) => s.id).sort(),
      [CLI, APP, IDE].map((id) => hash16(id)).sort(),
    );
    assert.ok(report.sessions.every((s) => !s.isSubagent));
  });

  it("merges a subagent's edits, checks and tokens, but not its prompt", async () => {
    const report = await collectFrom(FIXTURES, ctx);
    const s = byId(report, CLI);
    assert.equal(s.counts.userPrompts, 4);
    assert.equal(s.agentic.turns, 4);
    assert.equal(s.flags.subagentRuns, 1);
    // 2 edits of the subagent's plus the parent's own.
    assert.equal(s.tools["edit_file"], 3);
    assert.equal(s.outcome.filesChanged, 4);
    assert.equal(s.workflow.finalVerification, "passed");
    assert.equal(s.workflow.delivery, "observed");
    assert.deepEqual(s.workflow.verificationKinds, ["test"]);
    assert.equal(s.outcome.editDays[0], "2026-12-28");
  });

  it("counts MCP calls, denials and failures from the recorded steps", async () => {
    const s = byId(await collectFrom(FIXTURES, ctx), CLI);
    assert.equal(s.tools["mcp"], 1);
    assert.equal(s.flags.mcpCalls, 1);
    assert.equal(s.counts.toolDenials, 1);
    // The first test run, and git refused twice by the sandbox.
    assert.equal(s.counts.toolErrors, 3);
    assert.equal(s.counts.interruptions, 0);
  });

  it("reads a denial and a cancelled command made in the desktop app", async () => {
    const s = byId(await collectFrom(FIXTURES, ctx), APP);
    assert.equal(s.counts.userPrompts, 4);
    assert.equal(s.counts.toolDenials, 1);
    assert.equal(s.counts.interruptions, 1);
    // The denied write changed nothing.
    assert.equal(s.outcome.filesChanged, 1);
    assert.deepEqual(s.workflow.verificationKinds, ["test"]);
  });

  it("gives the same session from the truncated transcript", async () => {
    const parseFile = (name) =>
      parseSession(
        { id: CLI, file: logs("antigravity-cli", CLI, name) },
        [],
        "/repo",
        emptyReport("antigravity", null),
        ctx,
      );
    assert.deepEqual(await parseFile("transcript.jsonl"), await parseFile("transcript_full.jsonl"));
  });

  it("puts no prompt, path, command or output in the session", async () => {
    const report = await collectFrom(FIXTURES, ctx);
    const wire = JSON.stringify(report.sessions);
    for (const text of [
      "/repo",
      "math.js",
      "npm test",
      "curl",
      "neg",
      "T-1",
      "fxecho",
      "lookup_ticket",
      "/Users",
    ]) {
      assert.ok(!wire.includes(text), `leaked ${text}`);
    }
  });
});

describe("antigravity / collectFrom", () => {
  it("is not detected without a brain folder", async () => {
    const report = await collectFrom(join(tmpdir(), "no-such-gemini"), ctx);
    assert.equal(report.detected, false);
    assert.equal(report.sessions.length, 0);
  });

  it("takes the workspace from the summaries database", async (t) => {
    const DatabaseSync = await databaseSync();
    if (!DatabaseSync) return t.skip("node:sqlite unavailable");
    await withHome(async (root) => {
      const db = new DatabaseSync(join(root, "antigravity", "conversation_summaries.db"));
      db.exec(
        "CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text NOT NULL)",
      );
      const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)");
      insert.run(IDE, '["file:///my%20repo"]');
      insert.run(APP, "");
      db.close();
      const dirs = new Map();
      const report = await collectFrom(root, {
        ...ctx,
        recordProjectDir: (id, dir) => dirs.set(id, dir),
      });
      assert.equal(byId(report, IDE).projectId, hash16("/my repo"));
      assert.equal(dirs.get(hash16(IDE)), "/my repo");
      // No project: unknown to the server, but the edit still names a repo.
      assert.equal(byId(report, APP).projectId, "unknown");
      assert.equal(dirs.get(hash16(APP)), "/repo/src");
    });
  });

  it("falls back to the CLI's prompt history for the workspace", async () => {
    await withHome(async (root) => {
      await writeFile(
        join(root, "antigravity-cli", "history.jsonl"),
        [
          { display: "/model", workspace: "/elsewhere" },
          { display: "hi", workspace: "/repo", conversationId: CLI },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
      );
      assert.equal(byId(await collectFrom(root, ctx), CLI).projectId, hash16("/repo"));
    });
  });

  it("counts a conversation present in two app folders once, newest copy first", async () => {
    await withHome(async (root) => {
      const copy = join(root, "antigravity-backup", "brain", IDE, ".system_generated", "logs");
      await mkdir(copy, { recursive: true });
      const file = join(copy, "transcript_full.jsonl");
      await writeFile(file, JSON.stringify(user(0, "only this")) + "\n");
      await utimes(file, new Date(0), new Date(1000));
      const report = await collectFrom(root, ctx);
      assert.equal(report.sessionsScanned, 3);
      assert.equal(byId(report, IDE).counts.toolCalls, 4);
    });
  });

  it("marks a subagent whose parent is gone, instead of counting it as a session", async () => {
    await withHome(async (root) => {
      await rm(join(root, "antigravity-cli", "brain", CLI), { recursive: true });
      const s = byId(await collectFrom(root, ctx), SUBAGENT);
      assert.equal(s.isSubagent, true);
      assert.equal(s.counts.userPrompts, 0);
    });
  });
});

describe("antigravity / background commands", () => {
  const finished = (code) =>
    `<SYSTEM_MESSAGE>\n[Message] sender=c1/task-4 content=Task id "c1/task-4" finished with result:\n` +
    `Duration: 20s\nCommand exited with code ${code}.\n\nCommand output:\nCommand exited with code 7.\n</SYSTEM_MESSAGE>`;
  const steps = (code) => [
    user(0, "fix and test"),
    plan(1, [edit]),
    result(2),
    plan(3, [run("pnpm test")]),
    result(4, { status: "RUNNING", content: "background task with task id: c1/task-4\nTask" }),
    plan(5, undefined, { content: "waiting" }),
    ...(code === null ? [] : [system(6, finished(code))]),
  ];

  it("settles on the exit code in the completion message", async () => {
    assert.equal((await parse(steps(0))).session.workflow.finalVerification, "passed");
    const failed = (await parse(steps(1))).session;
    assert.equal(failed.workflow.finalVerification, "failed");
    assert.equal(failed.counts.toolErrors, 1);
  });

  it("stays unknown when the command never reported back", async () => {
    const { session } = await parse(steps(null));
    assert.equal(session.workflow.finalVerification, "unknown");
    assert.equal(session.counts.toolErrors, 0);
  });
});

describe("antigravity / parseSession", () => {
  it("pairs parallel calls with their results in order", async () => {
    const { session } = await parse([
      user(0, "go"),
      plan(1, [edit, run("pnpm test")]),
      result(2),
      result(3, { exit_code: 1 }),
    ]);
    assert.equal(session.outcome.filesChanged, 1);
    assert.equal(session.workflow.finalVerification, "failed");
  });

  it("does not hand a result to a call from an earlier request", async () => {
    const { session } = await parse([
      user(0, "go"),
      plan(1, [edit]),
      // The edit's result is missing.
      plan(2, [run("pnpm test")]),
      result(3, { exit_code: 0 }),
    ]);
    assert.equal(session.outcome.filesChanged, null);
    assert.equal(session.workflow.codeChange, "unknown");
  });

  it("counts one interruption for a turn whose parallel steps were all cancelled", async () => {
    const { session } = await parse([
      user(0, "go"),
      plan(1, [run("sleep 5"), run("sleep 6")]),
      result(2, { status: "CANCELED" }),
      result(3, { status: "CANCELED" }),
      user(4, "again"),
      plan(5, [run("sleep 5")]),
      result(6, { status: "CANCELED" }),
    ]);
    assert.equal(session.counts.interruptions, 2);
    assert.equal(session.counts.toolErrors, 0);
  });

  it("reads the retired file tools", async () => {
    const { session } = await parse([
      user(0, "go"),
      plan(1, [
        { name: "write_to_file", args: { TargetFile: "/repo/a.js", CodeContent: "1\n2" } },
        {
          name: "multi_replace_file_content",
          args: {
            TargetFile: "/repo/b.js",
            ReplacementChunks: [{ TargetContent: "x", ReplacementContent: "y\nz" }],
          },
        },
      ]),
      result(2),
      result(3),
    ]);
    assert.equal(session.outcome.filesChanged, 2);
    assert.equal(session.outcome.additions, 4);
    assert.equal(session.outcome.deletions, 1);
  });

  it("drops an argument the truncated transcript cut short", async () => {
    const call = {
      name: "write_file",
      args: { Path: '"/repo/a.js"', Content: '"line 1\\nline 2 …' },
    };
    const { session } = await parse([user(0, "go"), plan(1, [call]), result(2)], {
      name: "transcript.jsonl",
    });
    assert.equal(session.outcome.filesChanged, 1);
    assert.equal(session.outcome.additions, null);
  });

  it("sums tokens per model and reports the largest context", async () => {
    const { session } = await parse([
      user(0, "go"),
      plan(1, undefined, { content: "hi" }),
      plan(2, undefined, { content: "there", input_tokens: 500 }),
    ]);
    assert.deepEqual(session.models["gemini-test"], {
      input: 600,
      output: 20,
      cacheRead: 100,
      cacheWrite: 0,
      reasoning: 0,
    });
    assert.equal(session.flags.peakContextTokens, 550);
  });

  it("omits the peak when an older transcript has no token counts", async () => {
    const { session } = await parse([
      user(0, "go"),
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: at(1),
        content: "x",
      },
    ]);
    assert.ok(!("peakContextTokens" in session.flags));
    assert.deepEqual(session.models, {});
  });

  it("counts an unreadable line and stops trusting the order", async () => {
    const { session, report } = await parse([user(0, "go"), "{oops", plan(1, undefined)]);
    assert.equal(report.parseErrors, 1);
    assert.equal(session.workflow.sequenceKnown, false);
  });
});

describe("antigravity / helpers", () => {
  it("keeps only the typed request as prompt text", () => {
    assert.equal(
      promptText(
        "<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe time is now\n</ADDITIONAL_METADATA>",
      ),
      "fix it",
    );
    assert.equal(promptText("plain\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>"), "plain");
    assert.equal(promptText(undefined), "");
  });

  it("reads outcomes from status, exit code and the shell's preamble", () => {
    const shell = (step) => stepOutcome(step, "run_command");
    assert.equal(shell({ status: "DONE" }), "success");
    assert.equal(shell({ status: "DONE", exit_code: 2 }), "failure");
    assert.equal(
      shell({ status: "DONE", content: "Command exited with code 1.\n\nCommand output:\n" }),
      "failure",
    );
    // Printed by the command, not reported by the tool.
    assert.equal(
      shell({ status: "DONE", content: "Command output:\nCommand exited with code 1." }),
      "success",
    );
    assert.equal(shell({ status: "ERROR", error: "target not found" }), "failure");
    assert.equal(
      shell({ status: "ERROR", error: "permission check failed for command" }),
      "not-run",
    );
    assert.equal(shell({ status: "CANCELED" }), "not-run");
    assert.equal(shell({ status: "RUNNING" }), "unknown");
  });

  it("does not take a saved command log for a failed read", async () => {
    const { session } = await parse([
      user(0, "why did it fail"),
      plan(1, [{ name: "read_file", args: { Path: "/repo/out.log" } }]),
      result(2, {
        content: "Showing lines 1-9 of 9\nCommand exited with code 1.\n\nCommand output:\n",
      }),
    ]);
    assert.equal(session.counts.toolErrors, 0);
  });

  it("maps arguments without inventing missing ones", () => {
    assert.deepEqual(classifierInput({ CommandLine: "ls", WaitMsBeforeAsync: 5 }), {
      command: "ls",
    });
    assert.deepEqual(classifierInput(null), {});
  });
});
