import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { childEnvironment } from "../util.js";

const PROJECT = "ai-score-app";
const TEAM = "beon-tech";
const VERCEL_CLI = "vercel@69.2.0";
const LOGIN_HINT =
  "Run 'npx vercel login' with an account that has access to BEON's AI Score project.";
class StagingError extends Error {}

function execute(cwd: string, env: NodeJS.ProcessEnv, command: string[], login = false) {
  return new Promise<string>((resolve, reject) => {
    const [file, ...args] = command;
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: login ? ["inherit", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    });
    const deadline = setTimeout(() => child.kill(), login ? 300_000 : 90_000).unref();
    let output = "";
    let errors = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (login) process.stderr.write(chunk);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      errors += chunk;
      if (login) process.stderr.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(deadline);
      if (code === 0) return resolve(output);
      // Native and JS versions can report errors on different streams.
      if (
        /"reason"\s*:\s*"network_error"|\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ETIMEDOUT|ECONNRESET)\b/.test(
          output + "\n" + errors,
        )
      ) {
        return reject(
          new StagingError("Could not reach Vercel or npm. Check your connection and retry."),
        );
      }
      reject(new Error("Vercel command failed"));
    });
  });
}

// Windows npm installations ship a batch shim alongside a POSIX shell file.
// Use cmd only for the fixed shim name. A missing native executable produces
// ENOENT so the same private install path works on every platform.
export function vercelCommand(dirs: string[], platform = process.platform): string[] {
  if (platform !== "win32") return ["vercel"];
  for (const dir of dirs) {
    if (existsSync(join(dir, "vercel.exe"))) return ["vercel.exe"];
    if (existsSync(join(dir, "vercel.cmd"))) return ["cmd.exe", "/d", "/c", "vercel.cmd"];
  }
  return ["vercel.exe"];
}

// Use a private project root outside the checkout and shared temp directories.
// npm exec adds ancestor bin directories to PATH. Instead install without
// scripts, then launch the pinned entry point with this Node executable.
export async function stagingToken(prompt: boolean): Promise<string> {
  const cwd = await mkdtemp(join(homedir(), ".ai-score-vercel-"));
  try {
    await writeFile(join(cwd, "package.json"), '{"private":true}\n', { flag: "wx" });
    const env = childEnvironment();
    const path = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[path] = (env[path] ?? "")
      .split(delimiter)
      .filter((dir) => isAbsolute(dir) && !/(^|[\\/])node_modules[\\/]\.bin[\\/]*$/i.test(dir))
      .join(delimiter);
    const command = vercelCommand(env[path].split(delimiter).filter(Boolean));
    let installed = false;
    const run = async (login: boolean) => {
      const args = login
        ? ["login"]
        : ["project", "token", PROJECT, "--scope", TEAM, "--json", "--non-interactive"];
      if (!installed) {
        try {
          return await execute(cwd, env, [...command, ...args], login);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        // Windows npm uses a batch shim. Only constant arguments go through cmd.
        const npm = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "npm"] : ["npm"];
        try {
          await execute(cwd, env, [
            ...npm,
            "install",
            "--ignore-scripts",
            "--prefix=.",
            "--global=false",
            "--no-audit",
            "--no-fund",
            "--no-save",
            "--prefer-offline",
            "--workspaces=false",
            "--registry=https://registry.npmjs.org",
            VERCEL_CLI,
          ]);
        } catch (error) {
          if (error instanceof StagingError) throw error;
          throw new StagingError("Could not set up Vercel CLI. Install Vercel CLI and retry.");
        }
        installed = true;
      }
      return execute(
        cwd,
        env,
        [process.execPath, join(cwd, "node_modules/vercel/dist/vc.js"), ...args],
        login,
      );
    };
    return await requestProjectToken(prompt, run, askToLogin);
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

export async function requestProjectToken(
  prompt: boolean,
  run: (login: boolean) => Promise<string>,
  confirm: () => Promise<boolean>,
): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt === 1) await run(true);
      const { token } = JSON.parse(await run(false));
      if (typeof token === "string" && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return token;
    } catch (error) {
      if (error instanceof StagingError) throw error;
      // Never surface a raw token response or subprocess error.
    }
    if (attempt || !prompt || !(await confirm())) break;
  }
  throw new Error("Could not get a Vercel token for staging. " + LOGIN_HINT);
}
