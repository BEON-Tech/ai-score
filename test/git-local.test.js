import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  annotateLocalCommits,
  attributeCommits,
  DELIVERY_FILES_WINDOW_MS,
  parseCommitLog,
  repoRelative,
} from "../dist/git-local.js";
import { CHANGED_FILES } from "../dist/workflow.js";

const MIN = 60_000;

describe("local git delivery evidence — attribution by edited files", () => {
  const start = 1_000_000_000_000;
  const end = start + 60 * MIN;
  const HOUR = 60 * MIN;
  const commits = [
    { time: end + 10 * MIN, files: ["src/other.ts"] }, // someone else's work, right after
    { time: end + 20 * HOUR, files: ["src/a.ts", "README.md"] }, // the next morning, our file
    { time: end + DELIVERY_FILES_WINDOW_MS + HOUR, files: ["src/a.ts"] }, // weeks of new work later
  ];
  const edited = (complete) => ({ files: new Set(["src/a.ts"]), complete });

  it("credits the next-morning commit that touches the session's files, not a neighbour's", () => {
    assert.equal(attributeCommits(commits, start, end, edited(true)), 1);
    assert.equal(attributeCommits(commits, start, end, edited(false)), 1);
  });

  it("leaves incomplete, undated and time-only matches unknown", () => {
    assert.equal(attributeCommits(commits, start, end, null), null);
    assert.equal(attributeCommits(commits, start, null, edited(true)), null);
    assert.equal(attributeCommits([commits[0]], start, end, edited(false)), null);
    assert.equal(attributeCommits([commits[0]], start, end, edited(true)), 0);
    const early = [{ time: start + MIN, files: ["src/a.ts"] }];
    assert.equal(
      attributeCommits(early, start, end, {
        ...edited(true),
        firstEdit: new Map([["src/a.ts", end]]),
      }),
      0,
    );
  });

  it("leaves the next session’s same-file commit ambiguous for the earlier session", () => {
    const nextEdit = new Map([["src/a.ts", end + HOUR]]);
    assert.equal(attributeCommits(commits, start, end, { ...edited(true), nextEdit }), null);
    assert.equal(
      attributeCommits([{ time: end, files: ["src/a.ts"] }, ...commits], start, end, {
        ...edited(true),
        nextEdit,
      }),
      1,
    );
  });

  it("parses git's name-only log, commits with no files included", () => {
    const log = "\x1e1700000000\nsrc/a.ts\nsrc/b.ts\n\x1e1700000100\n\x1e1700000200\nREADME.md";
    assert.deepEqual(parseCommitLog(log), [
      { time: 1_700_000_000_000, files: ["src/a.ts", "src/b.ts"] },
      { time: 1_700_000_100_000, files: [] },
      { time: 1_700_000_200_000, files: ["README.md"] },
    ]);
  });

  it("maps edited paths onto the repository root and drops files outside it", () => {
    const changed = { paths: ["/w/app/src/a.ts", "src/b.ts", "/elsewhere/c.ts"], complete: true };
    assert.deepEqual([...repoRelative(changed, "/w/app", "/w/app")].sort(), [
      "src/a.ts",
      "src/b.ts",
    ]);
    // A session opened in a subfolder still lands on the root's paths.
    assert.deepEqual(
      [...repoRelative({ paths: ["x.ts"], complete: true }, "/w/app/pkg", "/w/app")],
      ["pkg/x.ts"],
    );
  });

  it("attributes real commits end to end, and never serializes the paths", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ai-score-git-"));
    const gitIn = (args, env = {}) =>
      execFileSync("git", ["-C", repo, ...args], {
        env: { ...process.env, ...env },
        stdio: "pipe",
      });
    gitIn(["init", "-q"]);
    gitIn(["config", "user.email", "dev@example.com"]);
    gitIn(["config", "user.name", "Dev"]);
    mkdirSync(join(repo, "src"));
    const commitAt = (file, iso) => {
      writeFileSync(join(repo, file), iso);
      gitIn(["add", file]);
      gitIn(["commit", "-q", "-m", "c"], { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
    };
    commitAt("src/other.ts", "2026-07-01T10:10:00Z"); // during the session, not its file
    gitIn(["checkout", "-qb", "feature"]);
    commitAt("src/a.ts", "2026-07-02T09:00:00Z"); // the next morning, its file
    gitIn(["checkout", "-q", "-"]);
    gitIn(["branch", "-D", "feature"]);
    writeFileSync(join(repo, "none.ts"), "uncommitted");
    gitIn(["add", "none.ts"]);
    gitIn(["stash", "push", "-q"], {
      GIT_AUTHOR_DATE: "2026-07-02T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-07-02T10:00:00Z",
    });
    const session = {
      id: "s1",
      startedAt: "2026-07-01T09:00:00Z",
      endedAt: "2026-07-01T10:00:00Z",
      outcome: { localCommits: null },
    };
    session[CHANGED_FILES] = { paths: [join(repo, "src", "a.ts")], complete: true };
    const timeOnly = {
      id: "s2",
      startedAt: "2026-07-01T09:00:00Z",
      endedAt: "2026-07-01T10:00:00Z",
      outcome: { localCommits: null },
    };
    const miss = {
      ...session,
      id: "miss",
      outcome: { localCommits: null },
      [CHANGED_FILES]: { paths: [join(repo, "none.ts")], complete: true },
    };
    const remote = { ...session, id: "remote", outcome: { localCommits: null } };
    const scan = (now) =>
      annotateLocalCommits(
        [
          {
            report: { sessions: [session, timeOnly, miss, remote] },
            dirs: new Map([
              ["s1", repo],
              ["s2", repo],
              ["miss", repo],
            ]),
          },
        ],
        new Date("2026-06-01T00:00:00Z"),
        () => {},
        new Date(now),
      );
    await scan("2026-07-03");
    assert.equal(miss.outcome.localCommits, null);
    await scan("2026-07-06");
    assert.equal(miss.outcome.localCommits, 0);
    assert.equal(remote.outcome.localCommits, null);
    assert.deepEqual(session.outcome, { localCommits: 1, localCommitsMatch: "files" });
    assert.deepEqual(timeOnly.outcome, { localCommits: null });
    assert.ok(!JSON.stringify(session).includes("a.ts"));
    rmSync(repo, { recursive: true, force: true });
  });
});
