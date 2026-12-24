import { c, padEnd, track } from "../ui.js";
import { displayPath } from "../util.js";
import { canOpenBrowser, openBrowser } from "./browser.js";
import {
  BEON_CLIENT_ID,
  CLIENT_ID,
  fetchIdentity,
  requestDeviceCode,
  requestToken,
} from "./client.js";
import { clearCredential, credentialPath, readCredential, writeCredential } from "./store.js";
import { type Credential, DeviceFlowError, type Identity } from "./types.js";

export { credentialPath } from "./store.js";
export { DeviceFlowError } from "./types.js";
export type { Credential, Identity } from "./types.js";

/** Env var escape hatch for CI and other places a browser cannot open. */
export const TOKEN_ENV_VAR = "AI_SCORE_TOKEN";

/**
 * The token from AI_SCORE_TOKEN, or undefined when it is unset or empty. The
 * one reader of that variable: what gets sent (`resolveToken`), who `whoami`
 * reports, and whether the CLI says a run came from the BEON login must all
 * agree on whether the override is in effect.
 */
export function envToken(): string | undefined {
  return process.env[TOKEN_ENV_VAR] || undefined;
}

export interface AuthContext {
  /** Origin of the ai-score server, e.g. https://ai-score.beon.tech */
  baseUrl: string;
  /** Never spawn a browser; just print the URL. */
  noBrowser: boolean;
  /**
   * The BEON command: sign in with a BEON Google account so results reach AI
   * Coding Pulse. Its token is cached apart from the default one, so a BEONer
   * can keep a personal GitHub login on the same machine.
   */
  beon?: boolean;
  staging?: boolean;
  log: (message: string) => void;
}

/** The server origin, e.g. for auth endpoints. */
export function originOf(baseUrl: string): string {
  return new URL(baseUrl).origin;
}

/**
 * Cache key: the origin, so dev and production tokens cannot be confused, plus
 * a `#beon` suffix for the BEON login so it never overwrites (or is sent in
 * place of) the default one.
 */
export function credentialKey(baseUrl: string, beon = false): string {
  return beon ? `${originOf(baseUrl)}#beon` : originOf(baseUrl);
}

/**
 * Set by a wrapper package to the command its users actually type, so hints
 * name that instead of the underlying CLI (`npx @beon-tech/beoner-ai-score`).
 */
export const INVOKED_AS_ENV_VAR = "AI_SCORE_INVOKED_AS";

/** The login command to suggest, matching the flavour in use. */
export function loginCommand(beon = false, staging = false): string {
  const invokedAs = process.env[INVOKED_AS_ENV_VAR];
  const command = invokedAs
    ? `${invokedAs} login`
    : beon
      ? "ai-score login --beon"
      : "ai-score login";
  return staging ? command + " --staging" : command;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Full browser login. Prints the user code, opens the approval page, then polls
 * until the engineer approves. Resolves to the stored credential.
 */
export async function login(ctx: AuthContext): Promise<Credential> {
  const origin = originOf(ctx.baseUrl);
  const clientId = ctx.beon ? BEON_CLIENT_ID : CLIENT_ID;
  const device = await requestDeviceCode(origin, clientId);
  const url = device.verification_uri_complete ?? device.verification_uri;

  // The code is the one thing here the engineer has to read carefully and
  // compare against the page, so it gets the emphasis.
  const labelWidth = track("open").length;
  ctx.log("");
  ctx.log(`  ${c.faint(padEnd(track("code"), labelWidth))}   ${c.bold(c.blue(device.user_code))}`);
  ctx.log(`  ${c.faint(padEnd(track("open"), labelWidth))}   ${c.under(c.muted(url))}`);
  ctx.log("");
  ctx.log(
    `  ${c.faint("⌐")} ${c.muted("Approve the request only if the page shows the same code.")}`,
  );
  if (ctx.beon) {
    ctx.log(`  ${c.faint("⌐")} ${c.muted("Sign in with your BEON Google account.")}`);
  }
  ctx.log("");

  if (!ctx.noBrowser && canOpenBrowser()) openBrowser(url);
  ctx.log(`  ${c.faint("waiting for approval…")}`);

  const token = await poll(
    origin,
    device.device_code,
    device.interval,
    device.expires_in,
    clientId,
  );
  const identity = await fetchIdentity(origin, token.access_token).catch(() => null);
  const credential: Credential = {
    token: token.access_token,
    expiresAt:
      token.expires_in > 0 ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null,
    identity,
  };
  writeCredential(credentialKey(ctx.baseUrl, ctx.beon), credential);
  ctx.log(
    `  ${c.ok("✓")} ${c.text(`signed in as ${describe(identity)}`)}` +
      ` ${c.faint(`· token cached in ${displayPath(credentialPath())}`)}`,
  );
  ctx.log("");
  return credential;
}

async function poll(
  origin: string,
  deviceCode: string,
  intervalSeconds: number,
  expiresInSeconds: number,
  clientId: string,
) {
  const deadline = Date.now() + expiresInSeconds * 1000;
  // The server rejects polls that arrive faster than its own interval, and
  // clock jitter makes an exact match a coin flip — hence the cushion.
  let waitMs = intervalSeconds * 1000 + 500;
  let consecutiveNetworkErrors = 0;

  while (Date.now() < deadline) {
    await sleep(waitMs);
    try {
      return await requestToken(origin, deviceCode, clientId);
    } catch (err) {
      if (!(err instanceof DeviceFlowError)) throw err;
      switch (err.code) {
        case "authorization_pending":
          consecutiveNetworkErrors = 0;
          continue;
        case "slow_down":
          waitMs += 5000;
          continue;
        case "network_error":
          // A blip should not throw away a login the engineer may have already
          // approved; a sustained outage should still fail.
          if (++consecutiveNetworkErrors >= 3) throw err;
          continue;
        default:
          throw err;
      }
    }
  }
  throw new DeviceFlowError("expired_token", "the login request expired — run login again");
}

export function logout(baseUrl: string, beon = false): boolean {
  return clearCredential(credentialKey(baseUrl, beon));
}

/** Cached credential for this origin, or null. Does not touch the network. */
export function cached(baseUrl: string, beon = false): Credential | null {
  return readCredential(credentialKey(baseUrl, beon));
}

/**
 * Confirms with the server who a stored token belongs to. Returns null when
 * there is no token, or when the server no longer accepts it.
 */
export async function whoami(baseUrl: string, beon = false): Promise<Identity | null> {
  const origin = originOf(baseUrl);
  const token = envToken() ?? readCredential(credentialKey(baseUrl, beon))?.token;
  if (!token) return null;
  return await fetchIdentity(origin, token);
}

/**
 * The token to submit with. Order: env var, cached credential, then an
 * interactive login when allowed. Throws with actionable guidance otherwise.
 */
export async function resolveToken(ctx: AuthContext & { allowLogin: boolean }): Promise<string> {
  const fromEnv = envToken();
  if (fromEnv) return fromEnv;

  const existing = cached(ctx.baseUrl, ctx.beon);
  if (existing) return existing.token;

  if (!ctx.allowLogin) {
    if (ctx.staging) throw new Error(`not signed in — run \`${loginCommand(ctx.beon, true)}\``);
    throw new Error(
      `not signed in — run \`${loginCommand(ctx.beon)}\`, or set ${TOKEN_ENV_VAR} for non-interactive use`,
    );
  }
  ctx.log("not signed in — starting login.");
  const credential = await login(ctx);
  return credential.token;
}

/** Called after a 401 so the next run does not retry a dead token. */
export function invalidate(baseUrl: string, beon = false): void {
  clearCredential(credentialKey(baseUrl, beon));
}

export function describe(identity: Identity | null): string {
  if (!identity) return "(unknown account)";
  if (identity.name && identity.email) return `${identity.name} <${identity.email}>`;
  return identity.email ?? identity.name ?? "(unknown account)";
}
