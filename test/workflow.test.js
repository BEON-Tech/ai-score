import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { describe, it } from "node:test";
import {
  codexDetachedIdFromInput,
  codexDetachedIdFromOutput,
  codexOutcome,
} from "../dist/adapters/codex.js";
import { editDiff, toolOutcome, verificationVerdict, WorkflowTracker } from "../dist/workflow.js";

const tracker = () =>
  new WorkflowTracker({
    sequenceKnown: true,
    commandObservation: true,
    deliveryObservation: true,
  });

describe("workflow evidence", () => {
  it("recognises a change verified in the same human turn", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");

    assert.deepEqual(t.finish(), {
      classifierVersion: 5,
      codeChange: "success",
      sequenceKnown: true,
      finalVerification: "passed",
      stalePass: null,
      autonomousVerifiedChange: true,
      recoveredFromFailure: null,
      failedChecks: 0,
      delivery: "not-observed",
      verificationKinds: ["test"],
    });
  });

  it("invalidates a passing check when another edit follows it, but reports the stale pass", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Edit", {}, "edit-2", "success");

    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "not-run");
    assert.equal(evidence.stalePass, true);
  });

  it("reports a stale pass when a trailing opaque command hides the final verdict", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Edit", {}, "edit-2", "success");
    t.toolCall("Bash", { command: "./deploy.sh" }, "opaque", "success");

    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "unknown");
    assert.equal(evidence.stalePass, true);
  });

  it("does not call a never-checked session a stale pass", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");

    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "not-run");
    assert.equal(evidence.stalePass, false);
  });

  it("does not let an agent memory note invalidate a passing check", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "Write",
      { file_path: `${homedir()}/.claude/projects/x/memory/note.md` },
      "memory",
      "success",
    );
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.autonomousVerifiedChange, true);
  });

  it("does not count sessions that only write agent state as coding", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall(
      "Write",
      { file_path: `${homedir()}/.claude/projects/x/memory/MEMORY.md` },
      "memory",
      "success",
    );
    t.toolCall(
      "Write",
      { file_path: `${tmpdir()}/claude-501/scratchpad/plan.md` },
      "scratch",
      "success",
    );
    assert.equal(t.finish().codeChange, "none");
  });

  it("keeps writes inside a dot-directory project as mutations", () => {
    const t = tracker();
    t.projectDir(`${homedir()}/.config/nvim`);
    t.humanTurn();
    t.toolCall("Write", { file_path: `${homedir()}/.config/nvim/init.lua` }, "edit", "success");
    assert.equal(t.finish().codeChange, "success");
  });

  it("keeps mutations with relative targets conservative", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Write", { file_path: "memory/note.json" }, "note", "success");
    assert.equal(t.finish().finalVerification, "not-run");
  });

  it("reads a docs-only session as no code change (v5)", () => {
    // Spec-driven development: one session writes the spec, the next writes
    // the code. The spec session has nothing to check or ship.
    const spec = tracker();
    spec.humanTurn();
    spec.toolCall("Write", { file_path: "docs/spec.md" }, "spec", "success");
    spec.toolCall("Edit", { file_path: "/repo/README.md" }, "readme", "success");
    assert.equal(spec.finish().codeChange, "none");

    // A docs write after a passing check does not invalidate it either.
    const noted = tracker();
    noted.humanTurn();
    noted.toolCall("Edit", { file_path: "src/a.ts" }, "edit", "success");
    noted.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    noted.toolCall("Write", { file_path: "CHANGELOG.md" }, "notes", "success");
    assert.equal(noted.finish().finalVerification, "passed");

    // Spec and code in one session is still a coding session.
    const mixed = tracker();
    mixed.humanTurn();
    mixed.toolCall("Write", { file_path: "docs/spec.md" }, "spec", "success");
    mixed.toolCall("Write", { file_path: "src/feature.ts" }, "code", "success");
    assert.equal(mixed.finish().codeChange, "success");
  });

  it("classifies apply_patch by the files its patch touches", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "apply_patch",
      {
        input: `*** Begin Patch\n*** Update File: ${homedir()}/.codex/notes.md\n*** End Patch`,
      },
      "patch",
      "success",
    );
    assert.equal(t.finish().finalVerification, "passed");
  });

  it("invalidates a passing check when a later shell command cannot be classified", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Bash", { command: "./project-specific-script" }, "custom", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("records a failed check that is repaired and rerun", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pytest" }, "test-1", "failure");
    t.toolCall("Edit", {}, "edit-2", "success");
    t.toolCall("Bash", { command: "pytest" }, "test-2", "success");

    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.recoveredFromFailure, true);
  });

  it("does not let an unrelated passing check hide a failed test", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "failure");
    t.toolCall("Edit", {}, "edit-2", "success");
    t.toolCall("Bash", { command: "pnpm lint" }, "lint", "success");
    assert.equal(t.finish().finalVerification, "failed");
  });

  it("does not let a rejected rerun erase an unresolved failed check", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test-1", "failure");
    t.toolCall("Edit", {}, "edit-2", "success");
    t.toolCall("Bash", { command: "pnpm lint" }, "lint", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test-2", "not-run");
    assert.equal(t.finish().finalVerification, "failed");
  });

  it("orders overlapping tool calls by completion, not by call", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit");
    t.toolCall("Bash", { command: "pnpm test" }, "test");
    t.toolResult("success", "test");
    t.toolResult("success", "edit");
    // The edit finished after the check, so the check proves nothing.
    assert.equal(t.finish().finalVerification, "not-run");
    assert.equal(t.finish().sequenceKnown, true);
  });

  it("keeps parallel calls in one turn observable when results resolve in order", () => {
    const t = tracker();
    t.humanTurn();
    // One assistant message with two tool_use blocks: both calls precede both
    // results in the log. This must not read as an unorderable sequence.
    t.toolCall("Read", {}, "read");
    t.toolCall("Edit", {}, "edit");
    t.toolResult("success", "read");
    t.toolResult("success", "edit");
    t.toolCall("Bash", { command: "pnpm test" }, "test");
    t.toolResult("success", "test");
    const evidence = t.finish();
    assert.equal(evidence.sequenceKnown, true);
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.autonomousVerifiedChange, true);
  });

  it("does not verify a mutation whose result is still pending", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("NotebookEdit", {}, "edit-2");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("does not certify mutation-like custom tool names as code changes", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("NotebookEdit", {}, "edit-2", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("does not classify commands merely printed by another executable", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "echo pnpm test" }, "echo", "success");
    const evidence = t.finish();
    // `echo` is a harmless observation, so the session stays observable — but
    // the printed command must never register as a verification.
    assert.equal(evidence.finalVerification, "not-run");
    assert.deepEqual(evidence.verificationKinds, []);
  });

  it("classifies && chains by their strongest classifiable segment", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "cd app && pnpm build && pnpm test" }, "chain", "success");
    const evidence = t.finish();
    // An && chain only reaches its last command when everything before it
    // succeeded, so the chain reports as its final verification segment.
    assert.equal(evidence.finalVerification, "passed");
    assert.deepEqual(evidence.verificationKinds, ["test"]);
  });

  it("keeps && chains with an opaque segment unclassified", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test && ./deploy.sh" }, "chain", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("reads a piped check's verdict from the runner summary, not the pipe's exit", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test 2>&1 | tail -8" }, "test");
    // tail exits 0 even when the tests failed; only the summary line counts.
    t.toolResult("success", "test", null, "...\n Tests  2 failed | 7 passed (9)\n...");
    assert.equal(t.finish().finalVerification, "failed");
  });

  it("treats marker-free wrapper output through tail as a pass", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm typecheck 2>&1 | tail -5" }, "check");
    t.toolResult("success", "check", null, "> ai-score@0.1.7 typecheck\n> tsc\n");
    assert.equal(t.finish().finalVerification, "passed");
  });

  it("does not trust marker-free output when head may have cut the marker", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm typecheck 2>&1 | head -5" }, "check");
    t.toolResult("success", "check", null, "> ai-score@0.1.7 typecheck\n> tsc\n");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("classifies heredoc commit chains despite quoted newlines and pipes", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "Bash",
      {
        command:
          "git add -A && git commit -m \"$(cat <<'EOF'\nfeat: a | b; c\nEOF\n)\" && git push",
      },
      "ship",
      "success",
    );
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.delivery, "observed");
  });

  it("classifies stdin-heredoc commits as delivery, not opaque changes", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "Bash",
      {
        command: "git add -A && git commit -F - <<'EOF'\nfeat: a | b; c\n\nbody text\nEOF",
      },
      "ship",
      "success",
    );
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.delivery, "observed");
  });

  it("certifies checks gated ahead of an unpiped ship chain", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall(
      "Bash",
      { command: 'pnpm test && git add -A && git commit -m "x" && git push' },
      "ship",
      "success",
    );
    const evidence = t.finish();
    // The && chain only reaches the push when the tests exited 0.
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.autonomousVerifiedChange, true);
    assert.equal(evidence.delivery, "observed");
    assert.deepEqual(evidence.verificationKinds, ["test"]);
  });

  it("certifies piped checks in a ship chain only when every check is markable", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall(
      "Bash",
      {
        command:
          'pnpm typecheck 2>&1 | tail -3 && pnpm test 2>&1 | tail -8 && git commit -am "x" && git push',
      },
      "ship",
    );
    // Both checks are pnpm-run scripts (marker on failure) and both pipes
    // keep the end of the stream, so marker-free output is a pass.
    t.toolResult("success", "ship", null, "> tsc\n> vitest run\n[main abc123] x\n");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.equal(evidence.delivery, "observed");
  });

  it("does not certify a ship chain whose checks cannot prove their verdict", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall(
      "Bash",
      {
        // oxlint runs bare (no runner failure marker) and its pipe would let
        // the chain ship even when it failed, so its silence proves nothing.
        command:
          'pnpm typecheck 2>&1 | tail -3 && pnpm exec oxlint src 2>&1 | tail -2 && git commit -am "x" && git push',
      },
      "ship",
    );
    t.toolResult("success", "ship", null, "> tsc\nclean\n[main abc123] x\n");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "unknown");
    assert.equal(evidence.delivery, "observed");
  });

  it("keeps unquoted heredocs with expansions opaque", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "Bash",
      { command: "git commit -F - <<EOF\nrelease $(date)\nEOF" },
      "ship",
      "success",
    );
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("keeps remote API tools out of the code-change boundary", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("mcp__plugin_vercel__get_runtime_logs", {}, "logs", "success");
    t.toolCall("Bash", { command: "gh api repos/o/r/pulls -f title=x" }, "api", "success");
    assert.equal(t.finish().finalVerification, "passed");
  });

  it("still treats filesystem MCP tools as potential edits", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("mcp__filesystem__write_file", {}, "fs", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("treats a successful literal shell write as a new unchecked change", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Bash", { command: "echo done > src/marker.ts" }, "redir", "success");
    assert.equal(t.finish().finalVerification, "not-run");
    assert.deepEqual(t.changedFileSet().paths, ["src/marker.ts"]);
  });

  it("keeps read-only shell wrappers after a passing check observable", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall(
      "Bash",
      { command: 'git -C "/private/repo" status 2>/dev/null' },
      "status",
      "success",
    );
    t.toolCall("Bash", { command: "git checkout -b feature" }, "branch", "success");
    t.toolCall("Bash", { command: "pnpm --version >/dev/null" }, "version", "success");
    t.toolCall(
      "Bash",
      { command: "git rev-parse @{upstream} 2>/dev/null || echo none" },
      "fallback",
      "success",
    );
    t.toolCall("SendMessage", {}, "message", "success");
    assert.equal(t.finish().finalVerification, "passed");
  });

  it("recognises checks across ecosystems, not just the JS toolchain", () => {
    for (const command of [
      "bundle exec rspec",
      "uv run pytest -q",
      "poetry run pytest",
      "python -m unittest discover",
      "mix test",
      "rake test",
      "deno test",
      "dart test",
      "flutter test",
      "swift test",
      "zig build test",
      "make check",
      "ctest --output-on-failure",
      "./gradlew test",
      "./mvnw test",
      "vendor/bin/phpunit",
      "php artisan test",
      "cargo check",
      "phpstan analyse",
      "dart analyze",
      "mix compile",
      "swift build",
      "make",
      "./gradlew build",
      "rubocop",
      "flake8 src",
      "black --check .",
      "prettier --check src",
      "cargo fmt --check",
      "deno lint",
      "mix format --check-formatted",
      "terraform validate",
    ]) {
      const t = tracker();
      t.humanTurn();
      t.toolCall("Edit", {}, "edit", "success");
      t.toolCall("Bash", { command }, command, "success");
      assert.equal(t.finish().finalVerification, "passed", command);
    }
  });

  it("reads cross-ecosystem runner summaries as verdicts", () => {
    assert.equal(verificationVerdict("[INFO] BUILD SUCCESS\n[INFO] Total time: 3s"), "success");
    assert.equal(verificationVerdict("BUILD SUCCESSFUL in 2s"), "success");
    assert.equal(verificationVerdict("[ERROR] BUILD FAILURE"), "failure");
    assert.equal(verificationVerdict("make: *** [test] Error 2"), "failure");
    assert.equal(verificationVerdict("10 examples, 0 failures"), "success");
    assert.equal(verificationVerdict("4 tests, 0 failures"), "success");
    assert.equal(verificationVerdict("10 examples, 2 failures"), "failure");
    assert.equal(verificationVerdict("All checks passed!"), "success");
    // django / unittest
    assert.equal(verificationVerdict("Ran 42 tests in 0.512s\n\nOK"), "success");
    assert.equal(verificationVerdict("Ran 42 tests in 0.512s\n\nOK (skipped=2)"), "success");
    assert.equal(verificationVerdict("Ran 42 tests in 0.5s\n\nFAILED (failures=1)"), "failure");
    // rails minitest
    assert.equal(verificationVerdict("12 runs, 30 assertions, 0 failures, 0 errors"), "success");
    assert.equal(verificationVerdict("12 runs, 30 assertions, 2 failures, 0 errors"), "failure");
    assert.equal(verificationVerdict("12 runs, 30 assertions, 0 failures, 1 errors"), "failure");
    // dotnet
    assert.equal(verificationVerdict("Passed!  - Failed:     0, Passed:     5"), "success");
    assert.equal(verificationVerdict("Failed!  - Failed:     2, Passed:     3"), "failure");
    assert.equal(verificationVerdict("Build succeeded.\n    0 Warning(s)"), "success");
    assert.equal(verificationVerdict("Build FAILED.\n    2 Error(s)"), "failure");
    // cypress
    assert.equal(verificationVerdict("  All specs passed!    00:12  4  4"), "success");
  });

  it("classifies the supported stacks' native check commands", () => {
    for (const command of [
      // django / flask / fastapi
      "python manage.py test",
      "python3 manage.py test apps.users",
      "./manage.py test",
      "django-admin test",
      "python manage.py check",
      "uv run python -m pytest",
      "python3.12 -m pytest",
      "python -m django test",
      ".venv/bin/pytest",
      "coverage run -m pytest",
      "uv run --extra dev pytest",
      "uv pytest",
      "python -m mypy src",
      // rails
      "rails test",
      "bin/rails test:models",
      "bundle exec rails test",
      "bin/rspec",
      "bin/rake test",
      "rake test:units",
      "rails spec",
      "bin/rails spec",
      "rake spec",
      // react / node / typescript
      "npm t",
      "npm run test-unit",
      "pnpm run test.e2e",
      "npx playwright test",
      "cypress run",
      "react-scripts test",
      "next build",
      "vite build",
      "next lint",
      "mocha",
      "npm exec vitest",
      "node_modules/.bin/jest",
      "pnpm turbo run test",
      "nx test",
      "vue-tsc",
      "hatch test",
      // custom runners
      "just test",
      "./scripts/test.sh",
      "bash scripts/run-tests.sh",
      // dotnet
      "dotnet test",
      "dotnet build",
      "dotnet watch test",
      "dotnet vstest",
    ]) {
      const t = tracker();
      t.humanTurn();
      t.toolCall("Edit", {}, "edit", "success");
      t.toolCall("Bash", { command }, command, "success");
      assert.equal(t.finish().finalVerification, "passed", command);
    }
  });

  it("classifies long slash-heavy opaque commands in linear time", () => {
    // codex desktop exec cells pass JS source as the command; the path-prefix
    // stripper's old (?:\S+?[/\\])* backtracked exponentially on tokens like
    // this and froze whole scans.
    const command =
      'const r = await Promise.all([tools.exec_command({cmd:"sed -n 1,220p ' +
      "/Users/x/.codex/skills/vercel-react-best-practices/deep/nested/path/with/many/parts/SKILL.md" +
      '",workdir:"/Users/x/.codex/worktrees/9a83/admin-dashboard"})])';
    const t = tracker();
    t.humanTurn();
    const start = performance.now();
    t.toolCall("exec", command, "opaque", "success");
    assert.ok(performance.now() - start < 1000, "classification must not backtrack");
  });

  it("recognises versioned python and venv checks inside a chain", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "cd app && python3.12 -m pytest" }, "test", "success");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.deepEqual(evidence.verificationKinds, ["test"]);
  });

  it("reads a wrapped custom script as a test from the runner banner", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "./scripts/ci.sh" }, "ci");
    t.toolResult("success", "ci", null, "===== 5 passed in 0.12s =====");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "passed");
    assert.deepEqual(evidence.verificationKinds, ["test"]);
  });

  it("does not treat deploy or migrate scripts as checks", () => {
    for (const [command, output] of [
      ["./deploy.sh", "Build succeeded.\n    0 Warning(s)"],
      ["./migrate.sh", ""],
    ]) {
      const t = tracker();
      t.humanTurn();
      t.toolCall("Edit", {}, "edit", "success");
      t.toolCall("Bash", { command }, "script");
      t.toolResult("success", "script", null, output);
      const evidence = t.finish();
      assert.equal(evidence.finalVerification, "unknown", command);
      assert.deepEqual(evidence.verificationKinds, [], command);
    }
  });

  it("does not treat POSIX test as a check", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "test -f package.json" }, "posix", "success");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "unknown");
    assert.deepEqual(evidence.verificationKinds, []);
  });

  it("reads a check's own summary when a || fallback consumed its exit code", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pytest || echo failed" }, "test");
    t.toolResult("success", "test", null, "1 failed, 3 passed in 0.2s");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "failed");
    assert.deepEqual(evidence.verificationKinds, ["test"]);
  });

  it("does not count a denied check as a check that ran", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "not-run");
    assert.deepEqual(t.finish().verificationKinds, []);
  });

  it("reads oxlint and oxfmt summaries as check verdicts", () => {
    assert.equal(verificationVerdict("Found 0 warnings and 0 errors."), "success");
    assert.equal(verificationVerdict("Found 3 warnings and 0 errors."), "success");
    assert.equal(verificationVerdict("Found 1 warning and 2 errors."), "failure");
    assert.equal(
      verificationVerdict("Checking formatting...\n\nAll matched files use the correct format."),
      "success",
    );

    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "npx oxlint src 2>&1 | tail -5" }, "lint");
    t.toolResult("success", "lint", null, "Found 0 warnings and 0 errors.");
    assert.equal(t.finish().finalVerification, "passed");
  });

  it("does not let an or-fallback turn a failed check into evidence", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test || true" }, "test", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("does not count help or dry-run invocations as evidence", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "vitest --help" }, "help", "success");
    t.toolCall("Bash", { command: "gh pr create --dry-run" }, "pr", "success");
    const evidence = t.finish();
    assert.equal(evidence.finalVerification, "not-run");
    assert.equal(evidence.delivery, "not-observed");
  });

  it("does not count collection and configuration-only commands as checks", () => {
    for (const command of [
      "npm run test --if-present",
      "jest --listTests",
      "pytest --collect-only",
      "tsc --showConfig",
    ]) {
      const t = tracker();
      t.humanTurn();
      t.toolCall("Edit", {}, "edit", "success");
      t.toolCall("Bash", { command }, command, "success");
      assert.equal(t.finish().finalVerification, "not-run", command);
    }
  });

  it("keeps generic database writes out of code-change evidence", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("database_write", {}, "db", "success");
    assert.equal(t.finish().codeChange, "none");
  });

  it("does not reuse a pass from before the final edit", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit-1", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    t.toolCall("Edit", {}, "edit-2", "success");
    t.toolCall("Bash", { command: "pnpm lint" }, "lint", "not-run");
    assert.equal(t.finish().finalVerification, "not-run");
  });

  it("does not classify external MCP edits as code mutations", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("mcp__notion__edit_page", {}, "mcp", "success");
    assert.equal(t.finish().codeChange, "none");
  });

  it("does not turn unknown ordering into a completion claim", () => {
    const t = new WorkflowTracker({ sequenceKnown: false, commandObservation: true });
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    assert.equal(t.finish().finalVerification, "unknown");
  });

  it("keeps rejected and failed tool outcomes distinct", () => {
    assert.equal(toolOutcome({ status: "completed", userDecision: "rejected" }), "not-run");
    assert.equal(toolOutcome({ status: "error" }), "failure");
    assert.equal(toolOutcome({ is_error: false }), "success");
    assert.equal(toolOutcome('{"exit_code":1}'), "failure");
    assert.equal(toolOutcome({ isError: false, output: "Process exited with code 1" }), "failure");
    assert.equal(
      toolOutcome({
        isError: false,
        content: [{ type: "text", text: "Process exited with code 1" }],
      }),
      "failure",
    );
    assert.equal(toolOutcome({ status: "completed", success: false }), "failure");
    assert.equal(toolOutcome({ status: "completed", error: false }), "success");
    assert.equal(
      toolOutcome({ status: "completed", metadata: { output: "Process exited with code 2" } }),
      "failure",
    );
    assert.equal(
      toolOutcome({ state: { status: "completed" }, output: "Process exited with code 2" }),
      "failure",
    );
    assert.equal(toolOutcome("Process exited with code 0"), "success");
    assert.equal(toolOutcome("Process exited with code 2"), "failure");
  });

  it("reads codex's prose exec wrapper without keeping the output", () => {
    assert.equal(codexOutcome("Script completed\nWall time: 1.2 seconds\n..."), "success");
    assert.equal(codexOutcome([{ type: "input_text", text: "Script failed\n..." }]), "failure");
    assert.equal(codexOutcome("exec_command failed for `/bin/zsh -lc 'x'`"), "failure");
    assert.equal(codexOutcome("aborted by user after 3.1s"), "not-run");
    assert.equal(codexOutcome("Script running with cell ID 4"), "unknown");
    // Structured statuses still win over the prose wrapper.
    assert.equal(codexOutcome('{"exit_code":1}'), "failure");
  });

  it("settles a detached codex check from its polling result", () => {
    assert.equal(codexDetachedIdFromOutput("Process running with session ID 89726"), "89726");
    assert.equal(codexDetachedIdFromOutput("Script running with cell ID 4"), "4");
    assert.equal(codexDetachedIdFromInput('{"session_id":89726}'), "89726");
    assert.equal(codexDetachedIdFromInput({ cellId: "4" }), "4");

    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("exec_command", { cmd: "pnpm test" }, "exec");
    t.toolResult("unknown", "exec");
    t.toolCall("write_stdin", { session_id: 89726 }, "poll");
    t.toolResult("success", "poll");
    t.toolResult("success", "exec");

    assert.equal(t.finish().finalVerification, "passed");
  });

  it("never retains command text in the wire-safe result", () => {
    const secret = "API_KEY=do-not-upload /private/project pnpm test";
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: secret }, "shell", "success");
    assert.doesNotMatch(JSON.stringify(t.finish()), /do-not-upload|private\/project/);
  });
});

describe("edit diff estimates", () => {
  it("counts lines from Edit arguments", () => {
    assert.deepEqual(editDiff("Edit", { old_string: "a\nb", new_string: "a\nb\nc" }), {
      adds: 3,
      dels: 2,
    });
  });

  it("sums MultiEdit entries and reads Write content", () => {
    assert.deepEqual(
      editDiff("MultiEdit", {
        edits: [
          { old_string: "x", new_string: "y" },
          { old_string: "", new_string: "1\n2" },
        ],
      }),
      { adds: 3, dels: 1 },
    );
    assert.deepEqual(editDiff("Write", { content: "1\n2\n3" }), { adds: 3, dels: 0 });
  });

  it("returns null for non-edit tools and empty edits", () => {
    assert.equal(editDiff("Read", { file_path: "x" }), null);
    assert.equal(editDiff("Edit", { old_string: "", new_string: "" }), null);
  });

  it("counts the +/- lines of an apply_patch body", () => {
    assert.deepEqual(
      editDiff("apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old line\n+new line\n+another\n*** End Patch",
      }),
      { adds: 2, dels: 1 },
    );
  });

  it("banks a mutation's implied diff only when its result succeeds", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", { file_path: "/p/a.ts", old_string: "x", new_string: "y\nz" }, "ok");
    t.toolCall("Edit", { file_path: "/p/b.ts", old_string: "x", new_string: "y" }, "denied");
    t.toolCall("Write", { file_path: "/p/a.ts", content: "1\n2" }, "pending");
    t.toolResult("success", "ok");
    t.toolResult("not-run", "denied");
    // "pending" never settles — no known completion, nothing banked.

    assert.deepEqual(t.estimatedOutcome(), { filesChanged: 1, additions: 2, deletions: 1 });
  });

  it("counts distinct files, not edit calls", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall(
      "Edit",
      { file_path: "/p/a.ts", old_string: "x", new_string: "y" },
      "one",
      "success",
    );
    t.toolCall(
      "Edit",
      { file_path: "/p/a.ts", old_string: "y", new_string: "z" },
      "two",
      "success",
    );
    t.toolCall("Write", { file_path: "/p/b.ts", content: "1" }, "three", "success");

    assert.equal(t.estimatedOutcome().filesChanged, 2);
  });

  it("reports null, never zero, when nothing was measured", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Bash", { command: "pnpm test" }, "test", "success");
    assert.deepEqual(t.estimatedOutcome(), {
      filesChanged: null,
      additions: null,
      deletions: null,
    });
  });
});

describe("delivery evidence and opaque commands", () => {
  it("does not let a non-git opaque command erase negative delivery evidence", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "python scripts/deploy_docs.py --env staging" }, "sh", "success");
    assert.equal(t.finish().delivery, "not-observed");
  });

  it("keeps delivery unknown when an opaque command invokes git", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", { command: "./scripts/ship.sh && git cherry-pick abc123" }, "sh", "success");
    assert.equal(t.finish().delivery, "unknown");
  });

  it("keeps a literal write but leaves a script tail unmeasured", () => {
    const t = tracker();
    t.toolCall(
      "Bash",
      { command: "echo x > src/f.ts && git add -A && ./commit.sh" },
      "sh",
      "success",
    );
    assert.equal(t.finish().codeChange, "success");
    assert.equal(t.finish().delivery, "unknown");
    assert.deepEqual(t.changedFileSet().paths, ["src/f.ts"]);
    assert.equal(t.changedFileSet().complete, false);
  });

  it("keeps delivery unknown when a shell command's text is unreadable", () => {
    const t = tracker();
    t.humanTurn();
    t.toolCall("Edit", {}, "edit", "success");
    t.toolCall("Bash", undefined, "sh", "success");
    assert.equal(t.finish().delivery, "unknown");
  });
});

it("dates confirmed code writes without inventing idle days or trusting failed writes", () => {
  const t = tracker();
  for (const [day, command, outcome] of [
    [1, "cd /project && cat > src/a.ts <<'EOF'\nexport {}\nEOF", "success"],
    [2, "echo x > b.ts", "failure"],
    [3, "echo x > README.md", "success"],
    [4, "printf x > c.ts", "success"],
  ]) {
    t.at(Date.UTC(2026, 0, day));
    t.toolCall("Bash", { command }, String(day), outcome);
  }
  assert.deepEqual(t.editDays(), ["2026-01-01", "2026-01-04"]);
  assert.deepEqual(t.changedFileSet().paths, ["/project/src/a.ts", "c.ts"]);
});

it("requires evidence of a commit or PR after the edit, including in piped commands", () => {
  const t = tracker();
  t.toolCall("Bash", { command: "git commit -m old" }, "early", "success");
  t.toolCall("Edit", {}, "e", "success");
  t.toolCall("Bash", { command: "git push" }, "noop", "success", "Everything up-to-date");
  t.toolCall("Bash", { command: "gh pr create --dry-run" }, "dry", "success");
  assert.notEqual(t.finish().delivery, "observed");
  t.toolCall(
    "Bash",
    { command: "git -C /repo commit -m fix | tail" },
    "c",
    "success",
    "[branch 123abcd] fix",
  );
  assert.equal(t.finish().delivery, "observed");
});
