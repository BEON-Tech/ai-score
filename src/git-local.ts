import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import type { HarnessReport, SessionRecord } from "./types.js";
import { toMs } from "./util.js";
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
 * does not. A session whose edits are unknown (or partly unknown: an edit
 * through the shell names no file) falls back to time alone: any of the
 * author's commits in the repository during the session or within
 * `DELIVERY_SLACK_MS` after it.
 *
 * A session's folder may be gone by now, typically a worktree removed after
 * its branch merged. Git is then asked at the nearest folder still on disk.
 *
 * What is read: `git config user.email` (to attribute commits to this
 * machine's identity, never sent), `git log` timestamps and the file names
 * each commit touched. What is sent: a count per session, and which rule
 * produced it. No hashes, no messages, no branch names, no paths.
 */

/** Commit scripts run right after the agent stops; give them half an hour. */
export const DELIVERY_SLACK_MS = 30 * 60 * 1000;

/**
 * How long after a session a commit touching its files still belongs to it:
 * long enough for "reviewed it, committed the next morning" and a weekend in
 * between, short enough that a file edited again weeks later is new work.
 */
export const DELIVERY_FILES_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** Commits inside [start, end + slack], or null when the window is unknown. */
export function countCommitsInWindow(
  commitTimes: number[],
  start: number | null,
  end: number | null,
  slackMs = DELIVERY_SLACK_MS,
): number | null {
  if (start === null && end === null) return null;
  const from = start ?? (end as number);
  const to = (end ?? (start as number)) + slackMs;
  return commitTimes.filter((time) => time >= from && time <= to).length;
}

/** One of the author's commits: when, and the repository-relative files it touched. */
export interface LocalCommit {
  time: number;
  files: string[];
}

export type CommitMatch = "files" | "files+time" | "time";

/**
 * The commits that belong to one session, by the rule in the module comment.
 * `edited` holds the session's edited files relative to the repository root;
 * null or empty means none is known. Null count when the session has no
 * clock at all.
 */
export function attributeCommits(
  commits: LocalCommit[],
  start: number | null,
  end: number | null,
  edited: { files: Set<string>; complete: boolean } | null,
): { count: number | null; match: CommitMatch } {
  if (start === null && end === null) return { count: null, match: "time" };
  const from = start ?? (end as number);
  const last = end ?? (start as number);
  const inTimeWindow = (commit: LocalCommit) =>
    commit.time >= from && commit.time <= last + DELIVERY_SLACK_MS;
  if (!edited || edited.files.size === 0) {
    return { count: commits.filter(inTimeWindow).length, match: "time" };
  }
  const touchesEdits = (commit: LocalCommit) =>
    commit.time >= from &&
    commit.time <= last + DELIVERY_FILES_WINDOW_MS &&
    commit.files.some((file) => edited.files.has(file));
  if (edited.complete) {
    return { count: commits.filter(touchesEdits).length, match: "files" };
  }
  return {
    count: commits.filter((commit) => touchesEdits(commit) || inTimeWindow(commit)).length,
    match: "files+time",
  };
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
  const realDir = realLocation(sessionDir);
  const dirPrefix = slash(sessionDir).replace(/\/+$/, "") + "/";
  for (const path of changed.paths) {
    let absolute = isAbsolute(path) ? slash(path) : join(realDir, path);
    if (absolute.startsWith(dirPrefix)) absolute = join(realDir, absolute.slice(dirPrefix.length));
    const rel = slash(relative(root, absolute));
    if (rel && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)) files.add(rel);
  }
  return files;
}

/**
 * Where to look for a session folder that is gone from disk. A worktree is
 * removed once its branch merges, but the repository it belonged to is still
 * there, a few folders up. `existing` is the nearest ancestor still on disk;
 * `removed` is the topmost folder that is gone, which after `git worktree
 * remove` is the worktree's root. Null when the folder is still there.
 */
export function removedDir(dir: string): { existing: string; removed: string } | null {
  if (existsSync(dir)) return null;
  let removed = dir;
  let existing = dirname(dir);
  while (!existsSync(existing) && dirname(existing) !== existing) {
    removed = existing;
    existing = dirname(existing);
  }
  return { existing, removed };
}

/** `dir` with symlinks resolved, as far as it still exists on disk. */
function realLocation(dir: string): string {
  const gone = removedDir(dir);
  try {
    if (!gone) return realpathSync(dir);
    return join(realpathSync(gone.existing), relative(gone.existing, dir));
  } catch {
    return dir;
  }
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
  const { stdout } = await run("git", ["-C", dir, ...args], {
    timeout: 8_000,
    maxBuffer,
    windowsHide: true,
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
): Promise<{ root: string; commits: LocalCommit[] }> {
  const email = (await git(dir, ["config", "user.email"])).trim();
  if (!email) throw new Error("no git identity");
  const root = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  const log = await git(
    dir,
    [
      "log",
      "--all",
      "--no-merges",
      "--fixed-strings",
      `--author=${email}`,
      `--since=${since.toISOString()}`,
      "--max-count=20000",
      "--name-only",
      "--pretty=format:%x1e%ct",
    ],
    64 * 1024 * 1024,
  );
  return { root, commits: parseCommitLog(log) };
}

/** What git still knows about folders that are gone from disk. */
interface RemovedFolders {
  /** Roots of worktrees deleted by hand, which git lists until it prunes them. */
  worktrees: string[];
  /** Files ever committed under the folders; null when git could not say. */
  committed: string[] | null;
}

async function lookUpRemoved(root: string, folders: string[]): Promise<RemovedFolders> {
  const found: RemovedFolders = { worktrees: [], committed: null };
  try {
    const list = await git(root, ["worktree", "list", "--porcelain"]);
    for (const line of list.split("\n")) {
      const path = line.startsWith("worktree ") ? line.slice("worktree ".length).trim() : "";
      if (path && !existsSync(path)) found.worktrees.push(path);
    }
    // The whole history, not just the report's window: a subfolder may have
    // been committed long before the session that worked in it.
    const paths = folders.map((folder) => slashed(relative(root, folder)));
    const committed: string[] = [];
    for (let i = 0; i < paths.length; i += 100) {
      const names = await git(
        root,
        [
          "--literal-pathspecs",
          "-c",
          "core.quotePath=false",
          "log",
          "--all",
          "--full-history",
          "--format=",
          "--name-only",
          "--",
          ...paths.slice(i, i + 100),
        ],
        64 * 1024 * 1024,
      );
      for (const name of names.split("\n")) if (name) committed.push(name);
    }
    found.committed = [...new Set(committed)];
  } catch {
    /* committed stays null: nothing is assumed about these folders */
  }
  return found;
}

function slashed(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * The edited files of a session whose folder is gone, relative to the root of
 * the checkout it ran in. `guessed` when git no longer knows that root: the
 * files may then prove a commit, but finding none proves nothing.
 */
function filesOfRemoved(
  changed: ChangedFiles,
  dir: string,
  removed: string,
  root: string,
  known: RemovedFolders,
): { files: Set<string>; guessed: boolean } {
  const real = slashed(realLocation(dir)) + "/";
  const worktree = known.worktrees
    .filter((path) => real.startsWith(slashed(path) + "/"))
    .sort((a, b) => b.length - a.length)[0];
  if (worktree) return { files: repoRelative(changed, dir, worktree), guessed: false };

  const files = repoRelative(changed, dir, root);
  if (!known.committed) return { files, guessed: true };
  const folder = realLocation(removed);
  const prefix = slashed(relative(root, folder)) + "/";
  // Committed under its own path: a plain subfolder of the repository.
  if (known.committed.some((file) => file.startsWith(prefix))) return { files, guessed: false };
  // Otherwise most likely a worktree, which mirrored the repository root.
  for (const file of repoRelative(changed, dir, folder)) files.add(file);
  return { files, guessed: true };
}

/**
 * Fills `outcome.localCommits` (and `localCommitsMatch`) for every session
 * whose adapter recorded a working directory. One `git log` per distinct
 * directory still on disk, sessions bucketed onto it in memory. Directories
 * that fail stay null for their sessions — silent, because "not a repo" and
 * "git not installed" are normal here.
 */
export async function annotateLocalCommits(
  entries: Array<{ report: HarnessReport; dirs: Map<string, string> }>,
  since: Date,
  verbose: (message: string) => void,
): Promise<void> {
  // Sessions bucket by the folder git is asked about, so the removed worktrees
  // of one repository share a single `git log`.
  const byDir = new Map<string, Array<{ session: SessionRecord; dir: string; removed?: string }>>();
  for (const { report, dirs } of entries) {
    for (const session of report.sessions) {
      const dir = dirs.get(session.id);
      if (!dir) continue;
      const gone = removedDir(dir);
      const gitDir = gone?.existing ?? dir;
      const entry = { session, dir, removed: gone?.removed };
      const bucket = byDir.get(gitDir);
      if (bucket) bucket.push(entry);
      else byDir.set(gitDir, [entry]);
    }
  }

  const matched: Record<CommitMatch, number> = { files: 0, "files+time": 0, time: 0 };
  for (const [gitDir, bucket] of byDir) {
    let repo: { root: string; commits: LocalCommit[] };
    try {
      repo = await ownCommits(gitDir, since);
    } catch {
      verbose(`git: skipping ${gitDir} — not a repository, no git, or no identity`);
      continue;
    }
    const gone = new Set(bucket.flatMap(({ removed }) => (removed ? [realLocation(removed)] : [])));
    const known = gone.size > 0 ? await lookUpRemoved(repo.root, [...gone]) : null;
    for (const { session, dir, removed } of bucket) {
      const changed = changedFilesOf(session);
      let edited: { files: Set<string>; complete: boolean } | null = null;
      let guessed = false;
      if (changed && removed && known) {
        const found = filesOfRemoved(changed, dir, removed, repo.root, known);
        edited = { files: found.files, complete: changed.complete };
        guessed = found.guessed;
      } else if (changed) {
        edited = { files: repoRelative(changed, dir, repo.root), complete: changed.complete };
      }
      const { count, match } = attributeCommits(
        repo.commits,
        toMs(session.startedAt),
        toMs(session.endedAt),
        edited,
      );
      if (guessed && count === 0 && match !== "time") continue;
      session.outcome.localCommits = count;
      if (count !== null) {
        session.outcome.localCommitsMatch = match;
        matched[match]++;
      }
    }
  }
  verbose(
    `git: commits attributed by files ${matched.files}, files+time ${matched["files+time"]}, time ${matched.time}`,
  );
}
