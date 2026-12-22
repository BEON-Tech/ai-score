import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Adapter, CollectContext, HarnessReport, SessionRecord } from "../types.js";
import {
  displayPath,
  emptyReport,
  hash16,
  home,
  jsonlRecords,
  listFilesRecursive,
  newSessionRecord,
  PromptGauge,
  toIso,
  toMs,
  TurnClock,
  usageBucket,
} from "../util.js";
import { keepChangedFiles, toolOutcome, WorkflowTracker } from "../workflow.js";
import type { ToolOutcome } from "../workflow.js";

/** Flattens codex's string-or-text-block output for transient inspection. */
export function codexText(output: unknown): string {
  return Array.isArray(output)
    ? output.map((entry: any) => (typeof entry?.text === "string" ? entry.text : "")).join("\n")
    : typeof output === "string"
      ? output
      : "";
}

/**
 * Codex wraps exec output in prose rather than a structured status: the first
 * line reads "Script completed", "Script failed", "aborted by user…", or
 * "Script running with cell ID…" for a call that is still detached. Only the
 * wrapper's own verdict is read; the command output below it is never kept.
 */
export function codexOutcome(output: unknown): ToolOutcome {
  const structured = toolOutcome(output);
  if (structured !== "unknown") return structured;
  const first = codexText(output).trimStart().slice(0, 200);
  if (/^Script completed\b/.test(first)) return "success";
  if (/^(?:Script failed|exec_command failed|apply_patch verification failed)\b/.test(first)) {
    return "failure";
  }
  if (/^aborted by user\b/.test(first)) return "not-run";
  return "unknown";
}

export function codexDetachedIdFromInput(input: unknown): string | null {
  try {
    const value = typeof input === "string" ? JSON.parse(input) : input;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const id = record["session_id"] ?? record["sessionId"] ?? record["cell_id"] ?? record["cellId"];
    return typeof id === "string" || typeof id === "number" ? String(id) : null;
  } catch {
    return null;
  }
}

export function codexDetachedIdFromOutput(output: unknown): string | null {
  return codexText(output).match(/\b(?:session|cell) ID\s+([^\s.]+)/i)?.[1] ?? null;
}

// Desktop emits the operation inside an exec cell as a completed item. Its
// wrapper and sometimes the original call are also present in response_item.
// Index only event kinds and IDs, never command text, output or diffs.
async function completedItems(file: string) {
  const kinds = new Set<string>();
  const ids = new Set<string>();
  // A desktop patch and its response copy can use different identifiers.
  // Keep raw patches in older turns of a session resumed on desktop.
  const patchTurns = new Set<number>();
  let turn = 0;
  for await (const line of jsonlRecords(file)) {
    if (!line.ok) continue;
    const r = line.value as any;
    if (r?.type === "turn_context") turn++;
    if (r?.type !== "event_msg" || r.payload?.type !== "item_completed") continue;
    const item = r.payload.item;
    if (typeof item?.type !== "string") continue;
    kinds.add(item.type);
    if (item.type === "FileChange") patchTurns.add(turn);
    if (typeof item.id === "string") ids.add(item.id);
  }
  return { kinds, ids, patchTurns };
}

function shellCommand(argv: unknown): string | null {
  if (typeof argv === "string") return argv;
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return null;
  if (/^(?:.*[/\\])?(?:ba|z|da|fi)?sh$/.test(argv[0]) && /^-[a-z]*c$/.test(argv[1])) {
    return argv[2] ?? null;
  }
  return argv.join(" ");
}

function fileChanges(workflow: WorkflowTracker, item: any, outcome: ToolOutcome) {
  for (const [path, change] of Object.entries<any>(item.changes ?? {})) {
    if (!change || typeof change !== "object") continue;
    const file_path = change.move_path || path;
    if (change.type === "update") {
      // Only hunk bodies are line edits, not the ---/+++ header.
      const diff = typeof change.unified_diff === "string" ? change.unified_diff : "";
      const hunks = diff.slice(diff.search(/^@@/m) < 0 ? 0 : diff.search(/^@@/m));
      workflow.toolCall(
        "apply_patch",
        { file_path, input: "*** Update File: " + file_path + "\n" + hunks },
        null,
        outcome,
      );
    } else if (change.type === "add" || change.type === "delete") {
      const content = typeof change.content === "string" ? change.content.replace(/\n$/, "") : "";
      workflow.toolCall(
        "edit",
        { file_path, [change.type === "add" ? "new_string" : "old_string"]: content },
        null,
        outcome,
      );
    }
  }
}

export async function parseSession(
  file: string,
  report: HarnessReport,
  ctx: CollectContext,
): Promise<SessionRecord | null> {
  const s = newSessionRecord(hash16(basename(file)), "unknown");
  const native = await completedItems(file);
  const nativeTools = ["CommandExecution", "FileChange", "McpToolCall"].some((k) =>
    native.kinds.has(k),
  );
  const seen = new Set<string>();
  let haveMeta = false;
  let turn = 0;
  const prompts = new PromptGauge(s.counts);
  const models = new Set<string>();
  const efforts = new Set<string>();
  const approvalPolicies = new Set<string>();
  const collaborationModes = new Set<string>();
  let currentModel = "unknown";
  let lastTokenTotals: any = null;
  let mcpCalls = 0;
  let errors = 0;
  let gitRepo = false;
  let cwd: string | null = null;
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  const turnClock = new TurnClock();
  let turnTools = 0;
  // Desktop returns long-running exec results through later wait/write_stdin calls.
  const detachedCalls = new Map<string, string>();
  const detachedPolls = new Map<string, { processId: string; callId: string }>();
  const workflow = new WorkflowTracker({
    sequenceKnown: true,
    commandObservation: true,
    deliveryObservation: true,
  });

  const closeTurn = () => {
    const activeMs = turnClock.stop();
    if (activeMs === null) return;
    s.agentic.maxToolCallsPerTurn = Math.max(s.agentic.maxToolCallsPerTurn, turnTools);
    if (activeMs > 0) {
      s.agentic.longestTurnMs = Math.max(s.agentic.longestTurnMs ?? 0, activeMs);
    }
    turnTools = 0;
  };

  const prompt = (text: string, ts: number | null) => {
    closeTurn();
    s.counts.userPrompts++;
    prompts.add(text);
    s.agentic.turns++;
    workflow.humanTurn();
    turnClock.start(ts);
  };
  const countTool = (name: string) => {
    s.counts.toolCalls++;
    s.tools[name] = (s.tools[name] ?? 0) + 1;
    turnTools++;
  };
  for await (const parsed of jsonlRecords(file)) {
    if (!parsed.ok) {
      report.parseErrors++;
      workflow.uncertainSequence();
      continue;
    }
    const r: any = parsed.value;
    if (!r || typeof r !== "object") {
      report.parseErrors++;
      workflow.uncertainSequence();
      continue;
    }
    const ts = toMs(r.timestamp);
    if (ts !== null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
    }
    workflow.at(ts);
    const p: any = r.payload ?? {};

    switch (r.type) {
      case "session_meta": {
        // Forked histories may include a later copy of the parent header.
        if (haveMeta) break;
        haveMeta = true;
        const nativeId = p.id ?? p.session_id;
        if (nativeId) s.id = hash16(String(nativeId));
        if (typeof p.cwd === "string") {
          cwd ??= p.cwd;
          s.projectId = hash16(p.cwd);
          workflow.projectDir(p.cwd);
        }
        if (typeof p.cli_version === "string") report.latestVersion = p.cli_version;
        if (p.git) gitRepo = true;
        if (p.parent_thread_id || p.source?.subagent) s.isSubagent = true;
        break;
      }
      case "turn_context": {
        turn++;
        if (typeof p.model === "string") {
          currentModel = p.model;
          models.add(p.model);
        }
        if (typeof p.effort === "string") efforts.add(p.effort);
        if (typeof p.approval_policy === "string") approvalPolicies.add(p.approval_policy);
        const collab = p.collaboration_mode;
        if (typeof collab === "string") collaborationModes.add(collab);
        else if (collab && typeof collab.kind === "string") collaborationModes.add(collab.kind);
        break;
      }
      case "response_item": {
        switch (p.type) {
          case "message":
            if (p.role === "assistant" && !native.kinds.has("AgentMessage"))
              s.counts.assistantMessages++;
            break;
          case "function_call":
          case "custom_tool_call": {
            const name = typeof p.name === "string" ? p.name : "unknown";
            const callId =
              typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : null;
            if (
              (callId && native.ids.has(callId)) ||
              (name === "apply_patch" && native.patchTurns.has(turn)) ||
              (nativeTools && (name === "exec" || name === "wait"))
            )
              break;
            countTool(name);
            workflow.toolCall(name, p.arguments ?? p.input, callId);
            if (callId && ["wait", "write_stdin"].includes(name.toLowerCase())) {
              const processId = codexDetachedIdFromInput(p.arguments ?? p.input);
              const originalCallId = processId ? detachedCalls.get(processId) : null;
              if (processId && originalCallId) {
                detachedPolls.set(callId, { processId, callId: originalCallId });
              }
            }
            break;
          }
          case "function_call_output":
          case "custom_tool_call_output": {
            const output = p.output ?? p.result ?? p;
            const text = codexText(p.output ?? p.result);
            const outcome = codexOutcome(output);
            const callId =
              typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : null;
            workflow.toolResult(outcome, callId, null, text);
            if (callId) {
              const poll = detachedPolls.get(callId);
              if (poll) {
                workflow.toolResult(outcome, poll.callId, null, text);
                if (outcome !== "unknown") {
                  detachedCalls.delete(poll.processId);
                  detachedPolls.delete(callId);
                }
              } else {
                const processId = codexDetachedIdFromOutput(output);
                if (processId) detachedCalls.set(processId, callId);
              }
            }
            break;
          }
        }
        break;
      }
      case "event_msg": {
        switch (p.type) {
          case "item_completed": {
            const item = p.item;
            if (!item || typeof item.type !== "string") break;
            if (typeof item.id === "string") {
              const key = item.type + ":" + item.id;
              if (seen.has(key)) break;
              seen.add(key);
            }
            const outcome = toolOutcome({ status: item.status, exit_code: item.exit_code });
            switch (item.type) {
              case "UserMessage": {
                const content = Array.isArray(item.content) ? item.content : [];
                prompt(
                  content
                    .filter((part: any) => typeof part?.text === "string")
                    .map((part: any) => part.text)
                    .join(" "),
                  ts,
                );
                break;
              }
              case "AgentMessage":
                s.counts.assistantMessages++;
                break;
              case "FileChange":
                countTool("apply_patch");
                fileChanges(workflow, item, outcome);
                break;
              case "CommandExecution": {
                if (item.source === "user_shell") break;
                countTool("exec_command");
                workflow.toolCall(
                  "exec_command",
                  { command: shellCommand(item.command), cwd: item.cwd },
                  null,
                  outcome,
                  typeof item.aggregated_output === "string" ? item.aggregated_output : null,
                );
                break;
              }
              case "McpToolCall": {
                mcpCalls++;
                countTool("mcp");
                workflow.toolCall(
                  "mcp__" + String(item.tool ?? "unknown"),
                  undefined,
                  null,
                  item.result?.isError === true ? "failure" : outcome,
                );
                break;
              }
            }
            break;
          }
          case "user_message":
            if (!native.kinds.has("UserMessage"))
              prompt(typeof p.message === "string" ? p.message : "", ts);
            break;
          case "token_count":
            if (p.info?.total_token_usage) lastTokenTotals = p.info.total_token_usage;
            break;
          case "task_complete":
            if (typeof p.duration_ms === "number") {
              s.agentic.longestTurnMs = Math.max(s.agentic.longestTurnMs ?? 0, p.duration_ms);
            }
            break;
          case "turn_aborted":
            s.counts.interruptions++;
            closeTurn();
            break;
          case "error":
            errors++;
            break;
          case "mcp_tool_call_end": {
            if (native.kinds.has("McpToolCall")) break;
            mcpCalls++;
            const name = p.action_name ?? p.app_name ?? "unknown";
            s.counts.toolCalls++;
            s.tools[`mcp:${name}`] = (s.tools[`mcp:${name}`] ?? 0) + 1;
            break;
          }
        }
        break;
      }
    }
    turnClock.tick(ts);
  }
  closeTurn();

  if (lastTokenTotals) {
    const bucket = usageBucket(s.models, currentModel);
    bucket.input += Number(lastTokenTotals.input_tokens) || 0;
    bucket.output += Number(lastTokenTotals.output_tokens) || 0;
    bucket.cacheRead += Number(lastTokenTotals.cached_input_tokens) || 0;
    bucket.cacheWrite += Number(lastTokenTotals.cache_write_input_tokens) || 0;
    bucket.reasoning += Number(lastTokenTotals.reasoning_output_tokens) || 0;
  }

  if (lastTs !== null && lastTs < ctx.since.getTime()) return null;
  if (s.counts.userPrompts === 0 && s.counts.assistantMessages === 0 && s.counts.toolCalls === 0)
    return null;

  s.startedAt = toIso(firstTs);
  s.endedAt = toIso(lastTs);
  s.flags = {
    models: [...models].sort(),
    efforts: [...efforts].sort(),
    approvalPolicies: [...approvalPolicies].sort(),
    collaborationModes: [...collaborationModes].sort(),
    mcpCalls,
    errors,
    gitRepo,
  };
  s.workflow = workflow.finish();
  keepChangedFiles(s, workflow);
  // No native diff summary; apply_patch arguments imply one.
  const estimated = workflow.estimatedOutcome();
  s.outcome.additions = estimated.additions;
  s.outcome.deletions = estimated.deletions;
  s.outcome.filesChanged = estimated.filesChanged;
  if (cwd) ctx.recordProjectDir?.(s.id, cwd);
  return s;
}

export const codex: Adapter = {
  harness: "codex",
  async collect(ctx) {
    const roots = [home(".codex", "sessions"), home(".codex", "archived_sessions")];
    const report = emptyReport("codex", displayPath(roots[0]));
    const files = (await Promise.all(roots.map((r) => listFilesRecursive(r, ".jsonl")))).flat();
    if (files.length === 0) return report;
    report.detected = true;
    const included = new Set<string>();
    for (const file of files) {
      report.sessionsScanned++;
      try {
        const info = await stat(file);
        if (info.mtimeMs < ctx.since.getTime()) continue;
        ctx.verbose(`codex: parsing ${displayPath(file)}`);
        const session = await parseSession(file, report, ctx);
        if (session && !included.has(session.id)) {
          included.add(session.id);
          report.sessions.push(session);
          report.sessionsIncluded++;
        }
      } catch {
        report.parseErrors++;
      }
    }
    return report;
  },
};
