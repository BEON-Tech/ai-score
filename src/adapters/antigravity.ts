import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, CollectContext, HarnessReport, SessionRecord } from "../types.js";
import {
  databaseSync,
  displayPath,
  emptyReport,
  hash16,
  home,
  type JsonlLine,
  jsonlRecords,
  mergeByTimestamp,
  newSessionRecord,
  PromptGauge,
  toIso,
  toMs,
  TurnClock,
  usageBucket,
} from "../util.js";
import { changedFilesOf, keepChangedFiles, WorkflowTracker } from "../workflow.js";
import type { ToolOutcome } from "../workflow.js";

/**
 * Google Antigravity runs one agent engine behind three products — the CLI
 * (`agy`), the desktop app and the IDE — and all of them write a conversation
 * to `~/.gemini/<app dir>/brain/<conversation id>/.system_generated/logs/`:
 *
 * - `transcript_full.jsonl` — every step with native JSON tool arguments.
 * - `transcript.jsonl` — the same steps with long text cut and every argument
 *   JSON-encoded a second time. Only read when the full file is missing.
 *
 * The app dir is `antigravity-cli` for the CLI and `antigravity` for both the
 * desktop app and the IDE (which kept its own `antigravity-ide` before 2.x), so
 * the folder does not say which product a session came from and they report as
 * one harness.
 *
 * One line is one step: `{step_index, source, type, status, created_at, …}`.
 * A `PLANNER_RESPONSE` is one model request, with its token counts and the
 * tools it called; the steps that follow are those calls' results, in call
 * order and without a call id. A command that outlives its wait is recorded as
 * `RUNNING` and never updated: its exit code arrives later, in a
 * `SYSTEM_MESSAGE` naming the task.
 */

/** Steps written by the model's turn that are not the result of a tool call. */
const NON_TOOL_STEPS = new Set([
  "CHECKPOINT",
  "CONVERSATION_HISTORY",
  "EPHEMERAL_MESSAGE",
  "ERROR_MESSAGE",
  "KNOWLEDGE_ARTIFACTS",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
]);

const STOPPED = new Set(["CANCELED", "HALTED", "INTERRUPTED"]);

/**
 * Antigravity's tool names, current and retired, as the names the workflow
 * classifier knows. A tool missing here keeps its own name, which the
 * classifier treats as able to change anything.
 */
const CLASSIFIER_NAMES: Record<string, string> = {
  view_file: "read_file",
  view_file_outline: "read_file",
  view_code_item: "read_file",
  view_content_chunk: "read_file",
  write_to_file: "write_file",
  replace_file_content: "edit_file",
  multi_replace_file_content: "edit_file",
  sed_file: "edit_file",
  list_directory: "list_dir",
  search_directory: "grep",
  codebase_search: "grep",
  find_file: "glob",
  find_by_name: "glob",
  search_web: "web_search",
  read_url_content: "webfetch",
  // The subagent's own transcript is merged into the session, so the spawn
  // itself changes nothing.
  invoke_subagent: "agent",
  start_subagent: "agent",
  manage_subagents: "agent",
  send_message: "sendmessage",
  // Polls, stops or feeds a background command; the command is its own call.
  manage_task: "taskoutput",
  command_status: "taskoutput",
  send_command_input: "write_stdin",
  schedule: "taskcreate",
  update_steps: "todowrite",
  task_boundary: "todowrite",
  ask_question: "question",
  ask_permission: "question",
  notify_user: "question",
};

const SUBAGENT_TOOLS = new Set(["invoke_subagent", "start_subagent"]);

/**
 * A `transcript.jsonl` argument, back to its value. One cut short no longer
 * parses and is dropped: half a file would count as a smaller edit than the
 * one that was made.
 */
function decodeArgument(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value.startsWith('"') ? undefined : value;
  }
}

/** Tool arguments under the names the workflow classifier reads. */
export function classifierInput(args: any): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  const input: Record<string, unknown> = {
    command: args.CommandLine,
    cwd: args.Cwd,
    file_path: args.Path ?? args.TargetFile ?? args.AbsolutePath,
    old_string: args.Target ?? args.TargetContent,
    new_string: args.Replacement ?? args.ReplacementContent,
    content: args.Content ?? args.CodeContent,
  };
  if (Array.isArray(args.ReplacementChunks)) {
    input["edits"] = args.ReplacementChunks.map((chunk: any) => ({
      old_string: chunk?.TargetContent,
      new_string: chunk?.ReplacementContent,
    }));
  }
  for (const key of Object.keys(input)) if (input[key] === undefined) delete input[key];
  return input;
}

/** What the engineer typed, without the context Antigravity wraps around it. */
export function promptText(content: unknown): string {
  if (typeof content !== "string") return "";
  const request = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
  if (request) return request[1];
  return content.replace(/<([A-Z_]+)>[\s\S]*?<\/\1>/g, "").trim();
}

/** Some steps store their text as a JSON string inside the JSON string. */
function stepText(content: unknown): string {
  if (typeof content !== "string") return "";
  if (!content.startsWith('"')) return content;
  try {
    const inner: unknown = JSON.parse(content);
    return typeof inner === "string" ? inner : content;
  } catch {
    return content;
  }
}

const SHELL_TOOL = "run_command";

const EXIT_LINE = /^Command exited with code (-?\d+)\b/m;

/**
 * A finished tool step's outcome. A denied or cancelled call did not run. Only
 * a shell call's text can carry an exit code: a file the agent read may well
 * be a saved command log.
 */
export function stepOutcome(step: any, tool: string): ToolOutcome {
  if (STOPPED.has(step?.status)) return "not-run";
  if (step?.status === "ERROR") return isDenied(step) ? "not-run" : "failure";
  if (typeof step?.exit_code === "number") return step.exit_code === 0 ? "success" : "failure";
  if (step?.status !== "DONE") return "unknown";
  if (tool !== SHELL_TOOL) return "success";
  // The tool's own preamble; whatever it printed comes after this line.
  const exit = stepText(step.content)
    .split(/^Command output:/m)[0]
    .match(EXIT_LINE);
  if (exit) return Number(exit[1]) === 0 ? "success" : "failure";
  return "success";
}

const isDenied = (step: any): boolean =>
  typeof step?.error === "string" && /^permission check failed\b/i.test(step.error);

export interface Transcript {
  id: string;
  file: string;
}

/** Tags each record with its transcript, under the timestamp key the merge reads. */
async function* taggedRecords(file: string, stream: number): AsyncGenerator<JsonlLine> {
  for await (const line of jsonlRecords(file)) {
    if (!line.ok) yield line;
    else {
      const step: any = line.value;
      yield { ok: true, value: { timestamp: step?.created_at, stream, step } };
    }
  }
}

/**
 * Folds a conversation, with the transcripts of the subagents it started, into
 * one session record. Exported for the tests.
 */
export async function parseSession(
  main: Transcript,
  subagents: Transcript[],
  workspace: string | null,
  report: HarnessReport,
  ctx: CollectContext,
): Promise<SessionRecord | null> {
  const s = newSessionRecord(hash16(main.id), workspace ? hash16(workspace) : "unknown");
  const prompts = new PromptGauge(s.counts);
  const models = new Set<string>();
  let mcpCalls = 0;
  let subagentRuns = 0;
  let peakContextTokens = 0;
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  let turnTools = 0;
  let turnStopped = false;
  const turnClock = new TurnClock();
  const workflow = new WorkflowTracker({
    sequenceKnown: true,
    commandObservation: true,
    deliveryObservation: true,
  });
  if (workspace) workflow.projectDir(workspace);

  const files = [main, ...subagents].map((transcript) => transcript.file);
  // Per transcript: the calls of its last request still waiting for a result.
  const pending: { callId: string; tool: string }[][] = files.map(() => []);
  const compact = files.map((file) => basename(file) === "transcript.jsonl");
  // Background commands by task id, waiting for the message that settles them.
  const tasks = new Map<string, string>();
  let calls = 0;

  const closeTurn = () => {
    const activeMs = turnClock.stop();
    if (activeMs === null) return;
    s.agentic.maxToolCallsPerTurn = Math.max(s.agentic.maxToolCallsPerTurn, turnTools);
    if (activeMs > 0) {
      s.agentic.longestTurnMs = Math.max(s.agentic.longestTurnMs ?? 0, activeMs);
    }
    turnTools = 0;
  };

  const settle = (callId: string, outcome: ToolOutcome, text: string) => {
    if (outcome === "failure") s.counts.toolErrors++;
    workflow.toolResult(outcome, callId, null, text);
  };

  for await (const line of mergeByTimestamp(files.map(taggedRecords))) {
    const { step, stream }: any = line.ok ? line.value : {};
    if (!step || typeof step !== "object") {
      report.parseErrors++;
      workflow.uncertainSequence();
      continue;
    }
    const ts = toMs(step.created_at);
    workflow.at(ts);
    if (ts !== null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
    }
    const isMain = stream === 0;

    // Escape cancels every step in flight at once: one interruption a turn.
    if (isMain && STOPPED.has(step.status) && !turnStopped) {
      turnStopped = true;
      s.counts.interruptions++;
    }

    if (step.type === "USER_INPUT") {
      pending[stream] = [];
      if (isMain) {
        closeTurn();
        turnStopped = false;
        s.counts.userPrompts++;
        prompts.add(promptText(step.content));
        s.agentic.turns++;
        workflow.humanTurn();
        turnClock.start(ts);
      }
    } else if (step.type === "PLANNER_RESPONSE") {
      if (isMain && typeof step.content === "string" && step.content.trim()) {
        s.counts.assistantMessages++;
      }
      const model = typeof step.model === "string" && step.model ? step.model : null;
      if (model) models.add(model);
      if (typeof step.input_tokens === "number" || typeof step.output_tokens === "number") {
        const bucket = usageBucket(s.models, model ?? "unknown");
        const input = Number(step.input_tokens) || 0;
        const cacheRead = Number(step.cache_read_tokens) || 0;
        bucket.input += input;
        bucket.output += Number(step.output_tokens) || 0;
        bucket.cacheRead += cacheRead;
        if (isMain) peakContextTokens = Math.max(peakContextTokens, input + cacheRead);
      }
      pending[stream] = [];
      for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
        if (typeof call?.name !== "string") continue;
        let args: any = call.args ?? {};
        if (compact[stream]) {
          args = Object.fromEntries(
            Object.entries(args).map(([key, value]) => [key, decodeArgument(value)]),
          );
        }
        const isMcp = call.name === "call_mcp_tool";
        // The MCP tool's name is an argument the model wrote, so it can hold
        // anything. It helps classify the call here but is never reported.
        const name = isMcp ? "mcp" : call.name;
        if (isMcp || name.startsWith("mcp_")) mcpCalls++;
        if (SUBAGENT_TOOLS.has(name)) subagentRuns++;
        s.counts.toolCalls++;
        s.tools[name] = (s.tools[name] ?? 0) + 1;
        if (isMain) turnTools++;
        const callId = `call-${calls++}`;
        const known = isMcp
          ? `mcp:${typeof args.ToolName === "string" ? args.ToolName : "unknown"}`
          : name.startsWith("browser_")
            ? "webfetch"
            : (CLASSIFIER_NAMES[name] ?? name);
        workflow.toolCall(known, classifierInput(args), callId);
        pending[stream].push({ callId, tool: name });
      }
    } else if (step.type === "SYSTEM_MESSAGE") {
      const text = stepText(step.content);
      const task = text.match(/\bTask id "([^"]+)" finished with result:/);
      const callId = task ? tasks.get(task[1]) : undefined;
      if (task && callId) {
        tasks.delete(task[1]);
        const exit = text.split(/^Command output:/m)[0].match(EXIT_LINE);
        settle(
          callId,
          exit ? (Number(exit[1]) === 0 ? "success" : "failure") : "unknown",
          text.slice((task.index ?? 0) + task[0].length),
        );
      }
    } else if (step.source === "MODEL" && !NON_TOOL_STEPS.has(step.type)) {
      const call = pending[stream].shift();
      if (call) {
        const text = stepText(step.content);
        const task = step.status === "RUNNING" ? text.match(/\btask id: (\S+)/) : null;
        if (task) tasks.set(task[1], call.callId);
        else {
          if (isDenied(step)) s.counts.toolDenials++;
          settle(call.callId, stepOutcome(step, call.tool), text);
        }
      }
    }
    turnClock.tick(ts);
  }
  closeTurn();

  if (lastTs !== null && lastTs < ctx.since.getTime()) return null;
  if (s.counts.userPrompts === 0 && s.counts.assistantMessages === 0) return null;

  s.startedAt = toIso(firstTs);
  s.endedAt = toIso(lastTs);
  // A subagent whose parent conversation is gone: its only prompt is a
  // message from another agent, never one the engineer wrote.
  s.isSubagent = s.counts.userPrompts === 0;
  s.flags = {
    models: [...models].sort(),
    mcpCalls,
    subagentRuns,
    // Absent, not zero, when no request recorded its tokens.
    ...(Object.keys(s.models).length > 0 ? { peakContextTokens } : {}),
  };
  s.workflow = workflow.finish();
  keepChangedFiles(s, workflow);
  const estimated = workflow.estimatedOutcome();
  s.outcome.additions = estimated.additions;
  s.outcome.deletions = estimated.deletions;
  s.outcome.filesChanged = estimated.filesChanged;
  // The desktop app can run without a project. The edited files still name
  // their repository, which is all the git attribution needs.
  const edited = changedFilesOf(s)?.paths.find((path) => isAbsolute(path));
  const dir = workspace ?? (edited ? dirname(edited) : null);
  if (dir) ctx.recordProjectDir?.(s.id, dir);
  return s;
}

/** Folder and parent of each conversation, from whatever index is readable. */
interface ConversationIndex {
  workspaces: Map<string, string>;
  parents: Map<string, string>;
}

function firstFolder(uris: unknown): string | null {
  try {
    const list: unknown = JSON.parse(String(uris));
    for (const uri of Array.isArray(list) ? list : []) {
      if (typeof uri === "string" && uri.startsWith("file://")) return fileURLToPath(uri);
    }
  } catch {
    // Empty for a conversation without a project, or a remote folder's URI.
  }
  return null;
}

async function readIndex(root: string, index: ConversationIndex): Promise<void> {
  const DatabaseSync = await databaseSync();
  if (DatabaseSync) {
    let db: any;
    try {
      db = new DatabaseSync(join(root, "conversation_summaries.db"), { readOnly: true });
      for (const row of db.prepare("SELECT * FROM conversation_summaries").iterate()) {
        const id = String(row.conversation_id);
        const folder = firstFolder(row.workspace_uris);
        if (folder) index.workspaces.set(id, folder);
        if (typeof row.parent_conversation_id === "string" && row.parent_conversation_id) {
          index.parents.set(id, row.parent_conversation_id);
        }
      }
    } catch {
      // Missing, locked or from another version: sessions still parse.
    } finally {
      db?.close();
    }
  }
  // The CLI also logs each prompt with its folder, which covers interactive
  // sessions where node:sqlite is unavailable. The prompt text is not read.
  try {
    for await (const line of jsonlRecords(join(root, "history.jsonl"))) {
      const entry: any = line.ok ? line.value : null;
      const id = entry?.conversationId;
      if (typeof id !== "string" || typeof entry.workspace !== "string") continue;
      if (!index.workspaces.has(id)) index.workspaces.set(id, entry.workspace);
    }
  } catch {
    // Only the CLI writes one.
  }
}

interface Conversation extends Transcript {
  mtimeMs: number;
}

/** The conversation's transcript, preferring the one with untouched arguments. */
async function findTranscript(brain: string, id: string): Promise<Conversation | null> {
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const file = join(brain, id, ".system_generated", "logs", name);
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0) return { id, file, mtimeMs: info.mtimeMs };
    } catch {
      // Not every conversation has both, or either.
    }
  }
  return null;
}

/** Every `antigravity*` app folder's report. `root` is `~/.gemini`. */
export async function collectFrom(root: string, ctx: CollectContext): Promise<HarnessReport> {
  const report = emptyReport("antigravity", `${displayPath(root)}/antigravity*/brain`);
  const conversations = new Map<string, Conversation>();
  const index: ConversationIndex = { workspaces: new Map(), parents: new Map() };
  const list = async (dir: string) => {
    try {
      return (await readdir(dir)).sort();
    } catch {
      return [];
    }
  };
  for (const app of await list(root)) {
    if (!app.startsWith("antigravity")) continue;
    const brain = join(root, app, "brain");
    const ids = await list(brain);
    if (ids.length === 0) continue;
    report.detected = true;
    await readIndex(join(root, app), index);
    for (const id of ids) {
      const found = await findTranscript(brain, id);
      if (!found) continue;
      // An imported or backed-up conversation exists in two app folders.
      const known = conversations.get(id);
      if (!known || found.mtimeMs > known.mtimeMs) conversations.set(id, found);
      for (const child of await list(join(brain, id, ".system_generated", "subagents"))) {
        if (child.endsWith(".json")) index.parents.set(child.slice(0, -5), id);
      }
    }
  }

  /** The conversation a subagent reports to in the end; itself when top-level. */
  const topLevel = (id: string): string => {
    const seen = new Set<string>();
    for (let at = id; ;) {
      seen.add(at);
      const parent = index.parents.get(at);
      if (!parent || seen.has(parent) || !conversations.has(parent)) return at;
      at = parent;
    }
  };
  const subagents = new Map<string, Conversation[]>();
  const mains: Conversation[] = [];
  for (const conversation of conversations.values()) {
    const top = topLevel(conversation.id);
    if (top === conversation.id) mains.push(conversation);
    else subagents.set(top, [...(subagents.get(top) ?? []), conversation]);
  }

  for (const main of mains) {
    report.sessionsScanned++;
    const children = subagents.get(main.id) ?? [];
    const newest = Math.max(main.mtimeMs, ...children.map((child) => child.mtimeMs));
    if (newest < ctx.since.getTime()) continue;
    try {
      ctx.verbose(`antigravity: parsing ${displayPath(main.file)}`);
      const workspace = index.workspaces.get(main.id) ?? null;
      const session = await parseSession(main, children, workspace, report, ctx);
      if (session) {
        report.sessions.push(session);
        report.sessionsIncluded++;
      }
    } catch {
      report.parseErrors++;
    }
  }
  return report;
}

export const antigravity: Adapter = {
  harness: "antigravity",
  collect: (ctx) => collectFrom(home(".gemini"), ctx),
};
