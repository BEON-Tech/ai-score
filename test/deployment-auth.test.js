import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, it } from "node:test";
import { fetchIdentity, requestDeviceCode, requestToken } from "../dist/auth/client.js";
import { requestProjectToken, vercelCommand } from "../dist/auth/staging.js";
import { childEnvironment } from "../dist/util.js";
import { send, UnauthorizedError } from "../dist/send.js";

const origin = "https://score.example.org";
const header = "x-vercel-trusted-oidc-idp-token";
const payload = { client: { version: "test" } };
const initial = { ...process.env };

afterEach(() => {
  for (const key of ["AI_SCORE_VERCEL_OIDC_ORIGIN", "VERCEL_OIDC_TOKEN"]) {
    if (initial[key] === undefined) delete process.env[key];
    else process.env[key] = initial[key];
  }
});

it("keeps Vercel access separate from AI Score auth through login, identity and upload", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({
      path: new URL(url).pathname,
      headers: new Headers(options.headers),
      redirect: options.redirect,
    });
    return Response.json({
      device_code: "device",
      user_code: "code",
      access_token: "session",
      user: { id: "1" },
    });
  });
  process.env.VERCEL_OIDC_TOKEN = "short-lived";
  delete process.env.AI_SCORE_VERCEL_OIDC_ORIGIN;
  await fetchIdentity(origin, "session");
  assert.equal(calls.pop().headers.has(header), false);

  process.env.AI_SCORE_VERCEL_OIDC_ORIGIN = origin;
  await requestDeviceCode(origin);
  await requestToken(origin, "device");
  await fetchIdentity(origin, "session");
  await send(origin + "/api/v1/submissions", payload, "session");
  assert.deepEqual(
    calls.map((c) => c.path),
    [
      "/api/auth/device/code",
      "/api/auth/device/token",
      "/api/auth/get-session",
      "/api/v1/submissions",
    ],
  );
  for (const { headers, redirect } of calls) {
    assert.equal(headers.get(header), "short-lived");
    assert.equal(redirect, "error");
  }
  assert.deepEqual(
    calls.map((c) => c.headers.get("authorization")),
    [null, null, "Bearer session", "Bearer session"],
  );
});

it("refuses other targets and missing credentials before making a request", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected request"));
  process.env.AI_SCORE_VERCEL_OIDC_ORIGIN = origin;
  process.env.VERCEL_OIDC_TOKEN = "short-lived";
  for (const url of [
    "http://score.example.org",
    origin + ".other.org",
    origin + ":8443",
    origin + "@other.org",
  ]) {
    await assert.rejects(send(url, payload, "session"), /origin/);
  }
  delete process.env.VERCEL_OIDC_TOKEN;
  await assert.rejects(requestDeviceCode(origin), /VERCEL_OIDC_TOKEN/);
  assert.equal(fetch.mock.callCount(), 0);
});

it("does not invalidate the user's session for a deployment login page", async (t) => {
  process.env.AI_SCORE_VERCEL_OIDC_ORIGIN = origin;
  process.env.VERCEL_OIDC_TOKEN = "short-lived";
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("login", { status: 401 }),
  );
  await assert.rejects(send(origin, payload, "session"), /Deployment access denied/);
  await assert.rejects(fetchIdentity(origin, "session"), /Deployment access denied/);
  fetch.mock.mockImplementation(async () => Response.json({ error: "expired" }, { status: 401 }));
  await assert.rejects(send(origin, payload, "session"), UnauthorizedError);
});

it("keeps credentials out of Git and browser environments without mutating the caller", () => {
  const env = {
    Path: "/bin",
    HOME: "/home/test",
    VERCEL_OIDC_TOKEN: "private",
    ai_score_token: "also-private",
    DATABASE_URL: "project-secret",
  };
  const ordinary = childEnvironment(env);
  assert.deepEqual(ordinary, { Path: env.Path, HOME: env.HOME, DATABASE_URL: env.DATABASE_URL });
  const protectedEnv = childEnvironment({ ...env, AI_SCORE_VERCEL_OIDC_ORIGIN: origin });
  assert.deepEqual(protectedEnv, { Path: env.Path, HOME: env.HOME });
  assert.equal(env.VERCEL_OIDC_TOKEN, "private");
});

it("offers Vercel login once and retries project access after confirmation", async () => {
  const calls = [];
  const run = async (login) => {
    calls.push(login ? "login" : "token");
    if (calls.length === 1) throw new Error("missing session");
    return login ? "" : JSON.stringify({ token: "header.body.signature" });
  };
  const token = await requestProjectToken(true, run, async () => true);
  assert.equal(token, "header.body.signature");
  assert.deepEqual(calls, ["token", "login", "token"]);
});

it("never logs in silently or discloses Vercel output when access fails", async () => {
  for (const interactive of [false, true]) {
    const calls = [];
    const run = async (login) => {
      calls.push(login);
      return "private-output";
    };
    let asked = false;
    await assert.rejects(
      requestProjectToken(interactive, run, async () => {
        asked = true;
        return false;
      }),
      (err) => {
        assert.match(err.message, /npx vercel login/);
        assert.doesNotMatch(err.message, /private-output/);
        return true;
      },
    );
    assert.deepEqual(calls, [false]);
    assert.equal(asked, interactive);
  }
});

it(
  "isolates the temporary Vercel install and handles network errors on stderr",
  { skip: process.platform === "win32" },
  () => {
    const home = mkdtempSync(join(tmpdir(), "ai-score-home-"));
    try {
      // Only this stub is on PATH. Never invoke the real CLI or request a credential.
      writeFileSync(
        join(home, "npm"),
        `#!/bin/sh
set -eu
[ "$PWD/.." -ef "$HOME" ] && [ -f package.json ] || exit 2
[ "$1" = "install" ] && [ "$2" = "--ignore-scripts" ] || exit 3
/bin/mkdir -p node_modules/vercel/dist
echo 'console.error(JSON.stringify({reason:"network_error",message:"private-output"})); process.exit(1)' > node_modules/vercel/dist/vc.js
`,
        { mode: 0o700 },
      );
      const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
      const result = spawnSync(process.execPath, [cli, "login", "--staging", "--no-browser"], {
        env: { HOME: home, PATH: home, XDG_CONFIG_HOME: home },
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Could not reach Vercel/);
      assert.doesNotMatch(result.stderr, /private-output/);
      assert.deepEqual(readdirSync(home), ["npm"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it("selects Windows Vercel shims without launching the POSIX wrapper", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-score-tools-"));
  try {
    assert.deepEqual(vercelCommand([], "win32"), ["vercel.exe"]);
    writeFileSync(join(dir, "vercel"), "");
    writeFileSync(join(dir, "vercel.cmd"), "");
    assert.deepEqual(vercelCommand([dir], "win32"), ["cmd.exe", "/d", "/c", "vercel.cmd"]);
    assert.deepEqual(vercelCommand([dir], "linux"), ["vercel"]);
    writeFileSync(join(dir, "vercel.exe"), "");
    assert.deepEqual(vercelCommand([dir], "win32"), ["vercel.exe"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
