import { execFile } from "node:child_process";
import { realpathSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { HarnessReport } from "./types.js";
import { childEnvironment, toMs } from "./util.js";
import { changedFilesOf, type ChangedFiles } from "./workflow.js";

const run = promisify(execFile);

/**
 * Delivery evidence the harness cannot see: engineers who commit and push
 * from a script or a second terminal ship real work that never appears in
 * the session transcript, so "no PR link in the transcript" must not read as
 * "didn't ship". This module consults local git history — read-only, offline
 * — and stamps each session with the number of its author's commits that
 * belong to it.
 *
 * A commit belongs to a session when it touches a file that session's agent
 * edited and lands within `DELIVERY_FILES_WINDOW_MS` of its end — so the
 * next-morning commit counts, and a parallel session's commit to other files
 * does not. Without a file match, a nearby commit could belong to an
 * entirely different task. Incomplete history cannot prove a negative.
 *
 * What is read: `git config user.email` (to attribute commits to this
 * machine's identity, never sent), `git log` timestamps and the file names
 * each commit touched. What is sent: a count per session, and which rule
 * produced it. No hashes, no messages, no branch names, no paths.
 */

/**
 * How long after a session a commit touching its files still belongs to it:
 * long enough for "reviewed it, committed the next morning" and a weekend in
 * between, short enough that a file edited again weeks later is new work.
 */
export const DELIVERY_FILES_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** One of the author's commits: when, and the repository-relative files it touched. */
export interface LocalCommit {
  time: number;
  files: string[];
}

/** Unknown when no edited file could be matched or the evidence is incomplete. */
export function attributeCommits(
  commits: LocalCommit[],
  start: number | null,
  end: number | null,
  edited: {
    files: Set<string>;
    complete: boolean;
    firstEdit?: Map<string, number>;
    nextEdit?: Map<string, number>;
  } | null,
): number | null {
  if (!edited?.files.size || start === null || end === null || end < start) return null;
  let ambiguous = false;
  const count = commits.filter((commit) => {
    if (commit.time > end + DELIVERY_FILES_WINDOW_MS) return false;
    return commit.files.some((file) => {
      // Git stores seconds, harnesses record milliseconds.
      if (!edited.files.has(file) || commit.time + 999 < (edited.firstEdit?.get(file) ?? start))
        return false;
      // After another session edits the same file the later commit cannot
      // be assigned to this session on that path alone.
      if (commit.time + 999 >= (edited.nextEdit?.get(file) ?? Infinity)) {
        ambiguous = true;
        return false;
      }
      return true;
    });
  }).length;
  return count || (edited.complete && !ambiguous) ? count : null;
}

/**
 * A session's edited files as paths relative to the repository root, in
 * git's forward-slash form. Relative paths are taken against the session's
 * directory, as the harness wrote them; files outside the repository drop.
 */
export function repoRelative(changed: ChangedFiles, sessionDir: string, root: string): Set<string> {
  const files = new Set<string>();
  const slash = (path: string) => path.replace(/\\/g, "/");
  // git reports the root with symlinks resolved (macOS: /var → /private/var),
  // while harnesses record the folder as the engineer opened it.
  let realDir = sessionDir;
  try {
    realDir = realpathSync(sessionDir);
  } catch {
    /* gone since the session — compare as recorded */
  }
  const dirPrefix = slash(sessionDir).replace(/\/+$/, "") + "/";
  for (const path of changed.paths) {
    let absolute = isAbsolute(path) ? slash(path) : join(realDir, path);
    if (absolute.startsWith(dirPrefix)) absolute = join(realDir, absolute.slice(dirPrefix.length));
    const rel = slash(relative(root, absolute));
    if (rel && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)) files.add(rel);
  }
  return files;
}

/** Parses `git log --name-only --pretty=format:%x1e%ct` into commits. */
export function parseCommitLog(log: string): LocalCommit[] {
  const commits: LocalCommit[] = [];
  for (const record of log.split("\x1e")) {
    const lines = record.split("\n").map((line) => line.trim());
    const time = Number(lines[0]) * 1000;
    if (!lines[0] || !Number.isFinite(time)) continue;
    commits.push({ time, files: lines.slice(1).filter(Boolean) });
  }
  return commits;
}

async function git(dir: string, args: string[], maxBuffer = 4 * 1024 * 1024): Promise<string> {
  const { stdout } = await run("git", ["-C", dir, "-c", "log.showSignature=false", ...args], {
    timeout: 8_000,
    maxBuffer,
    windowsHide: true,
    env: {
      ...childEnvironment(),
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  return stdout;
}

/**
 * This machine's own non-merge commits in the repository containing `dir`,
 * newest window only, with the files each touched, plus the repository root
 * those file names are relative to. Throws when `dir` is not a repository,
 * git is missing, or no identity is configured — the caller treats all of
 * those as "unmeasurable", never as zero.
 */
async function ownCommits(
  dir: string,
  since: Date,
): Promise<{ root: string; commits: LocalCommit[]; complete: boolean }> {
  const email = await git(dir, ["config", "user.email"]).catch(() => "");
  const emails = new Set(
    [email, ...(process.env.AI_SCORE_GIT_EMAILS ?? "").split(",")]
      .map((address) => address.trim().toLowerCase())
      .filter((address) => /^[^<>\s@]+@[^<>\s@]+$/.test(address)),
  );
  if (!emails.size) throw new Error("no git identity");
  const root = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  // HEAD retains commits from deleted branches and rebases. Walking every
  // reflog would also count stash index snapshots as authored commits.
  const heads = await git(dir, [
    "reflog",
    "show",
    "--format=%H",
    `--since=${since.toISOString()}`,
    "--max-count=1000",
    "HEAD",
  ]);
  const revisions = [...new Set(heads.split("\n").filter((id) => /^[a-f0-9]{40,64}$/.test(id)))];
  const truncated = heads.trim().split("\n").length >= 1000;
  const log = await git(
    dir,
    [
      "-c",
      "core.quotePath=false",
      "log",
      "--branches",
      "--remotes",
      "--tags",
      "HEAD",
      ...revisions,
      "--no-ext-diff",
      "--no-textconv",
      "--no-merges",
      "--fixed-strings",
      "--regexp-ignore-case",
      ...Array.from(emails, (email) => `--author=<${email}>`),
      `--since=${since.toISOString()}`,
      "--max-count=20001",
      "--name-only",
      "--pretty=format:%x1e%ct",
      "--",
    ],
    64 * 1024 * 1024,
  );
  const commits = parseCommitLog(log);
  return { root, commits, complete: !truncated && commits.length <= 20000 };
}

/** Resolve the repo actually edited, including a sibling or linked worktree.
 * Never walk up from a deleted worktree and assign its edits to the parent. */
function repositoryFor(file: string): string | null {
  let dir = dirname(file);
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (/[\\/]\.claude[\\/]worktrees$/.test(dir)) return null;
    dir = dirname(dir);
  }
  return null;
}

export async function annotateLocalCommits(
  entries: Array<{ report: HarnessReport; dirs: Map<string, string> }>,
  since: Date,
  verbose: (message: string) => void,
  now = new Date(),
): Promise<void> {
  // A different session can start during the attribution grace period.
  // Index timestamps only, scoped to the same absolute worktree path.
  const edits = new Map<string, number[]>();
  for (const { report, dirs } of entries) {
    for (const session of report.sessions) {
      const cwd = dirs.get(session.id);
      if (session.isSubagent || !cwd || !isAbsolute(cwd)) continue;
      for (const [path, ms] of changedFilesOf(session)?.firstEdit ?? []) {
        const key = resolve(cwd, path);
        const times = edits.get(key) ?? [];
        times.push(ms);
        edits.set(key, times);
      }
    }
  }
  for (const times of edits.values()) times.sort((a, b) => a - b);
  const history = new Map<string, Awaited<ReturnType<typeof ownCommits>> | null>();
  for (const { report, dirs } of entries) {
    for (const session of report.sessions) {
      if (session.isSubagent) continue;
      const changed = changedFilesOf(session);
      if (!changed?.paths.length) continue;
      const cwd = dirs.get(session.id);
      // A remote workspace may report absolute paths that also exist
      // on this machine. Only adapters with a local directory opt in.
      if (!cwd || !isAbsolute(cwd)) continue;
      const groups = new Map<string, Map<string, number>>();
      let complete = changed.complete;
      for (const path of changed.paths) {
        const absolute = resolve(cwd, path);
        const dir = repositoryFor(absolute);
        if (!dir) {
          complete = false;
          continue;
        }
        const group = groups.get(dir) ?? new Map<string, number>();
        group.set(absolute, changed.firstEdit?.get(path) ?? toMs(session.startedAt) ?? 0);
        groups.set(dir, group);
      }
      let total = 0;
      const end = toMs(session.endedAt);
      for (const [dir, group] of groups) {
        if (!history.has(dir)) {
          try {
            history.set(dir, await ownCommits(dir, since));
          } catch {
            verbose(`git: history unavailable for ${dir}`);
            history.set(dir, null);
          }
        }
        const repo = history.get(dir);
        if (!repo?.commits.length) {
          complete = false;
          continue;
        }
        if (!repo.complete) complete = false;
        const firstEdit = new Map<string, number>();
        const nextEdit = new Map<string, number>();
        for (const [file, ms] of group) {
          const [rel] = repoRelative({ paths: [file], complete: true }, dir, repo.root);
          if (!rel) {
            complete = false;
            continue;
          }
          firstEdit.set(rel, ms);
          const next = end === null ? undefined : edits.get(file)?.find((time) => time > end);
          if (next !== undefined) nextEdit.set(rel, next);
        }
        const count = attributeCommits(
          repo.commits.filter((c) => c.time <= now.getTime()),
          toMs(session.startedAt),
          end,
          { files: new Set(firstEdit.keys()), firstEdit, nextEdit, complete },
        );
        if (count === null) complete = false;
        else total += count;
      }
      // Keep a fresh negative out of older servers' 30-minute denominator too.
      if (
        !total &&
        (!complete ||
          !groups.size ||
          end === null ||
          end + DELIVERY_FILES_WINDOW_MS > now.getTime())
      )
        continue;
      session.outcome.localCommits = total;
      session.outcome.localCommitsMatch = "files";
    }
  }
}
