import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { childEnvironment } from "../util.js";

class VercelNetworkError extends Error {}

const PROJECT = "ai-score-app";
const TEAM = "beon-tech";
const VERCEL_CLI = "vercel@69.2.0";
const LOGIN_HINT =
  "Run 'npx vercel login' with an account that has access to BEON's AI Score project.";

// Keep npm below the user's home, outside both the current checkout and
// shared temp directories. Establish our own project root for npm discovery.
async function runVercel(login: boolean): Promise<string> {
  const cwd = await mkdtemp(join(homedir(), ".ai-score-vercel-"));
  try {
    await writeFile(join(cwd, "package.json"), '{"private":true}\n', { flag: "wx" });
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
        const command = useNpx
          ? [
              "npx",
              "--yes",
              "--ignore-scripts",
              "--workspaces=false",
              "--registry=https://registry.npmjs.org",
              "--package=" + VERCEL_CLI,
              "--",
              "vercel",
            ]
          : ["vercel"];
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
          if (code === 0) return resolve(output);
          // A connectivity failure cannot be fixed by replacing a valid login.
          if (/"reason"\s*:\s*"network_error"/.test(output)) {
            return reject(
              new VercelNetworkError("Could not reach Vercel. Check your connection and retry."),
            );
          }
          reject(new Error("Vercel command failed"));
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
  } catch (error) {
    if (error instanceof VercelNetworkError) throw error;
    if (prompt && (await confirm())) {
      try {
        await run(true);
        return await read();
      } catch (retryError) {
        if (retryError instanceof VercelNetworkError) throw retryError;
      }
    }
    throw new Error("Could not get a Vercel token for staging. " + LOGIN_HINT);
  }
}
