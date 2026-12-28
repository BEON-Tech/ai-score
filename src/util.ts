import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CAPABILITIES } from "./capabilities.js";
import type {
  HarnessName,
  HarnessReport,
  SessionCounts,
  SessionRecord,
  TokenUsage,
} from "./types.js";

// Vercel env run can supply a project's full environment. Keep protected runs
// limited to the settings Git and the desktop launcher need. Environment names
// are case-insensitive on Windows.
const launcherKeys = new Set([
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_DIRS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XAUTHORITY",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
]);

export function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const protectedRun = Boolean(env.AI_SCORE_VERCEL_OIDC_ORIGIN?.trim());
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const name = key.toUpperCase();
      if (protectedRun) return launcherKeys.has(name);
      return name !== "VERCEL_OIDC_TOKEN" && name !== "AI_SCORE_TOKEN";
    }),
  );
}

export function hash16(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function home(...segments: string[]): string {
  return join(homedir(), ...segments);
}

export function displayPath(path: string): string {
  const h = homedir();
  return path.startsWith(h) ? `~${path.slice(h.length)}` : path;
}

export function toMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return null;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function toIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export type JsonlLine = { ok: true; value: unknown } | { ok: false };

export async function* jsonlRecords(file: string): AsyncGenerator<JsonlLine> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        yield { ok: true, value: JSON.parse(trimmed) };
      } catch {
        yield { ok: false };
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Time-ordered merge of transcripts that are each already in time order. The
 * earliest stream wins ties and a record without a timestamp inherits its
 * predecessor's, so within one file the original order always survives.
 */
export async function* mergeByTimestamp(
  streams: AsyncGenerator<JsonlLine>[],
): AsyncGenerator<JsonlLine> {
  const heads = await Promise.all(
    streams.map(async (stream) => ({ stream, next: await stream.next(), ts: -Infinity })),
  );
  const stamp = (head: (typeof heads)[number]) => {
    if (head.next.done || !head.next.value.ok) return;
    const ts = toMs((head.next.value.value as any)?.timestamp);
    if (ts !== null) head.ts = ts;
  };
  heads.forEach(stamp);
  for (;;) {
    let pick: (typeof heads)[number] | null = null;
    for (const head of heads) {
      if (!head.next.done && (pick === null || head.ts < pick.ts)) pick = head;
    }
    if (pick === null || pick.next.done) return;
    yield pick.next.value;
    pick.next = await pick.stream.next();
    stamp(pick);
  }
}

export async function listFilesRecursive(dir: string, suffix: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(full, suffix)));
    else if (entry.name.endsWith(suffix)) out.push(full);
  }
  return out;
}

/**
 * `node:sqlite` only exists from Node 22.5, and this package supports 20. The
 * harnesses that keep their sessions in SQLite ask for the driver here and set
 * a `skippedReason` when it is missing, so an old Node loses one harness rather
 * than the whole scan.
 */
export async function databaseSync(): Promise<any | null> {
  // Importing node:sqlite prints "ExperimentalWarning: SQLite is an
  // experimental feature" to stderr, right into the middle of the report.
  // Swallow just that one warning for the duration of the import.
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    if (String(warning).includes("SQLite")) return;
    (emitWarning as Function).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return DatabaseSync;
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

export const NEEDS_SQLITE = "requires Node.js >= 22.5 (node:sqlite)";

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

export function usageBucket(models: Record<string, TokenUsage>, model: string): TokenUsage {
  return (models[model] ??= emptyUsage());
}

export function emptyReport(harness: HarnessName, dataPath: string | null): HarnessReport {
  return {
    harness,
    detected: false,
    dataPath,
    latestVersion: null,
    sessionsScanned: 0,
    sessionsIncluded: 0,
    parseErrors: 0,
    skippedReason: null,
    capabilities: CAPABILITIES[harness],
    sessions: [],
  };
}

/**
 * The text inside a tool result, whatever shape the harness stored it in —
 * a bare string, AI SDK content parts, a JSON-encoded envelope. Inspected
 * transiently by the workflow classifier for the runner's own pass/fail
 * summary line; the raw value is never serialized.
 */
export function resultTextOf(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length < 1_000_000) {
      try {
        return resultTextOf(JSON.parse(trimmed), depth + 1) ?? value;
      } catch {
        return value;
      }
    }
    return value.length > 0 ? value : null;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => resultTextOf(entry, depth + 1))
      .filter((text): text is string => text !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["text", "value", "output", "stdout", "result", "content", "message"]) {
    const text = resultTextOf(record[key], depth + 1);
    if (text !== null) return text;
  }
  return null;
}

export function newSessionRecord(id: string, projectId: string): SessionRecord {
  return {
    id,
    projectId,
    startedAt: null,
    endedAt: null,
    isSubagent: false,
    counts: {
      userPrompts: 0,
      assistantMessages: 0,
      toolCalls: 0,
      toolErrors: 0,
      toolDenials: 0,
      interruptions: 0,
      promptWords: 0,
      repromptedPrompts: 0,
      describedPrompts: 0,
    },
    tools: {},
    models: {},
    costUsd: null,
    flags: {},
    agentic: { turns: 0, maxToolCallsPerTurn: 0, longestTurnMs: null },
    outcome: {
      prLinks: 0,
      filesChanged: null,
      additions: null,
      deletions: null,
      distinctGitBranches: null,
      localCommits: null,
    },
    workflow: {
      classifierVersion: 5,
      codeChange: "none",
      sequenceKnown: false,
      finalVerification: "unknown",
      stalePass: null,
      autonomousVerifiedChange: null,
      recoveredFromFailure: null,
      failedChecks: null,
      delivery: "unknown",
      verificationKinds: [],
    },
  };
}

/** Words counted per prompt stop here, so one pasted log cannot carry a window's mean. */
export const PROMPT_WORD_CAP = 200;
/** Word-set overlap (Jaccard) at which a prompt counts as a re-send of the previous one. */
export const REPROMPT_SIMILARITY = 0.6;
/** Both prompts must have this many distinct words — "yes" after "yes" is not a re-send. */
export const REPROMPT_MIN_WORDS = 5;

/**
 * Description's two counts, taken from human prompt text on the way past. The
 * text is never stored: between prompts only the previous prompt's normalized
 * word set survives, for one similarity comparison, and the sums live in the
 * session's `counts`.
 *
 * ponytail: token-set Jaccard on consecutive prompts is the whole re-prompt
 * detector; an embedding model would catch paraphrases but the local sample
 * (2.6% of prompts at 0.6) already separates re-sends from new asks.
 */
export class PromptGauge {
  private previous: Set<string> | null = null;

  constructor(private readonly counts: SessionCounts) {}

  add(text: string): void {
    this.counts.describedPrompts++;
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    this.counts.promptWords += Math.min(words, PROMPT_WORD_CAP);
    const current = new Set(
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((word) => word.length > 1),
    );
    if (
      this.previous !== null &&
      this.previous.size >= REPROMPT_MIN_WORDS &&
      current.size >= REPROMPT_MIN_WORDS
    ) {
      let shared = 0;
      for (const word of current) if (this.previous.has(word)) shared++;
      if (shared / (this.previous.size + current.size - shared) >= REPROMPT_SIMILARITY) {
        this.counts.repromptedPrompts++;
      }
    }
    this.previous = current;
  }
}

/**
 * Idle gaps longer than this between a turn's records don't count toward its
 * active duration. Long enough that a slow build or a long test run still
 * counts as agent work; short enough that a session left open overnight no
 * longer produces a multi-day "turn" (observed: a 66-hour one).
 */
export const TURN_IDLE_GAP_MS = 30 * 60 * 1000;

/**
 * Active duration of one turn: the sum of gaps between consecutive record
 * timestamps, with idle gaps (> TURN_IDLE_GAP_MS) excluded. Replaces the
 * prompt-to-last-record subtraction, which counted every hour of untouched
 * terminal as turn time.
 *
 * Usage: `start(ts)` on the record that opens a turn, `tick(ts)` on every
 * record afterwards (safe to call while closed — it's a no-op), `stop()` to
 * close. `start(null)` opens a turn whose clock begins at the first
 * timestamped tick.
 */
export class TurnClock {
  private open = false;
  private last: number | null = null;
  private activeMs = 0;

  start(ts: number | null): void {
    this.open = true;
    this.last = ts;
    this.activeMs = 0;
  }

  tick(ts: number | null): void {
    if (!this.open || ts === null) return;
    if (this.last === null) {
      this.last = ts;
      return;
    }
    const gap = ts - this.last;
    if (gap <= 0) return;
    if (gap <= TURN_IDLE_GAP_MS) this.activeMs += gap;
    this.last = ts;
  }

  /** Active ms of the closed turn, or null when no turn was open. */
  stop(): number | null {
    if (!this.open) return null;
    const ms = this.activeMs;
    this.open = false;
    this.last = null;
    this.activeMs = 0;
    return ms;
  }
}
