import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { childEnvironment } from "../util.js";

const PROJECT = "ai-score-app";
const TEAM = "beon-tech";
const VERCEL_CLI = "vercel@69.2.0";
const LOGIN_HINT =
  "Run 'npx vercel login' with an account that has access to BEON's AI Score project.";

// Run outside the caller's repository. Its .vercel link, .npmrc and npm
// scripts must not select the project or the executable that handles login.
async function runVercel(login: boolean): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "ai-score-vercel-"));
  try {
    const env = childEnvironment();
    const path = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[path] = (env[path] ?? "")
      .split(delimiter)
      .filter((dir) => isAbsolute(dir) && !/(^|[\\/])node_modules[\\/]\.bin[\\/]*$/i.test(dir))
      .join(delimiter);
    const args = login
      ? ["login"]
      : ["project", "token", PROJECT, "--scope", TEAM, "--json", "--non-interactive"];
    const windows = process.platform === "win32";
    // Windows npm shims are batch files. Only fixed arguments reach cmd.
    const execute = (useNpx: boolean) =>
      new Promise<string>((resolve, reject) => {
        const command = useNpx ? ["npx", "--yes", VERCEL_CLI] : ["vercel"];
        const [file, ...argv] = windows
          ? ["cmd.exe", "/d", "/c", ...command, ...args]
          : [...command, ...args];
        const child = spawn(file, argv, {
          cwd,
          env,
          stdio: login ? ["inherit", 2, 2] : ["ignore", "pipe", "ignore"],
        });
        // spawn's built-in timeout can keep Node alive after ENOENT on the npx fallback.
        const deadline = setTimeout(() => child.kill(), login ? 300_000 : 90_000).unref();
        let output = "";
        child.stdout?.setEncoding("utf8").on("data", (chunk) => {
          output += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => {
          clearTimeout(deadline);
          if (code === 0) resolve(output);
          else reject(new Error("Vercel command failed"));
        });
      });
    try {
      return await execute(windows);
    } catch (err) {
      if (!windows && (err as NodeJS.ErrnoException).code === "ENOENT") return await execute(true);
      throw err;
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function askToLogin(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      "Could not access AI Score staging. Sign in to Vercel now? [y/N] ",
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// Only the project token is requested. Never print command output or raw errors.
export async function stagingToken(
  prompt: boolean,
  run = runVercel,
  confirm = askToLogin,
): Promise<string> {
  async function read() {
    const { token } = JSON.parse(await run(false));
    if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      throw new Error("Invalid project token");
    }
    return token;
  }
  try {
    return await read();
  } catch {
    if (prompt && (await confirm())) {
      try {
        await run(true);
        return await read();
      } catch {
        // Project access is required even after a successful Vercel login.
      }
    }
    throw new Error("Could not get a Vercel token for staging. " + LOGIN_HINT);
  }
}
