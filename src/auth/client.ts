import { type DeviceCode, DeviceFlowError, type DeviceToken, type Identity } from "./types.js";

/**
 * This file is the credential chokepoint: every request that carries or obtains
 * a token is here, and nothing here ever sees a payload. Its sibling
 * ../send.ts is the payload chokepoint and never obtains credentials.
 *
 * Deliberately hand-rolled against better-auth's documented endpoints rather
 * than using better-auth's client, so this package keeps zero runtime
 * dependencies and stays auditable by reading src/.
 */

/** Must match CLI_CLIENT_ID on the server. */
export const CLIENT_ID = "ai-score-cli";

/**
 * The BEON command's client (`--beon`). The server only lets a BEON Google
 * account approve a code minted for it, and stamps that BEONer on every run
 * submitted with the resulting token, which is how results reach AI Coding
 * Pulse. Must match BEON_CLI_CLIENT_ID on the server.
 */
export const BEON_CLIENT_ID = "ai-score-cli-beon";

const TIMEOUT_MS = 15_000;

const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// A URL override must never retarget an ambient Vercel credential. Require
// an explicit, independent HTTPS origin and never follow a protected redirect.
export function deploymentAuth(url: string, headers: Record<string, string>): RequestInit {
  const pin = process.env.AI_SCORE_VERCEL_OIDC_ORIGIN?.trim();
  if (!pin) return { headers };
  const target = new URL(url);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    (pin !== target.origin && pin !== target.origin + "/")
  ) {
    throw new Error("AI_SCORE_VERCEL_OIDC_ORIGIN must match the AI Score HTTPS origin");
  }
  const token = process.env.VERCEL_OIDC_TOKEN?.trim();
  if (!token || !/^[A-Za-z0-9._-]+$/.test(token)) {
    throw new Error("Protected deployment requires a valid VERCEL_OIDC_TOKEN");
  }
  return { headers: { ...headers, "x-vercel-trusted-oidc-idp-token": token }, redirect: "error" };
}

// A deployment login page does not mean the cached AI Score session expired.
export function checkDeploymentAccess(response: Response): void {
  if (
    process.env.AI_SCORE_VERCEL_OIDC_ORIGIN?.trim() &&
    (response.status === 401 || response.status === 403) &&
    (response.headers.has("x-vercel-error") ||
      !response.headers.get("content-type")?.includes("application/json"))
  ) {
    throw new Error(
      "Deployment access denied. Check your Vercel login and project access, then retry.",
    );
  }
}

async function post(url: string, body: unknown): Promise<unknown> {
  const auth = deploymentAuth(url, { "content-type": "application/json" });
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      ...auth,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeviceFlowError("network_error", `could not reach ${url}: ${(err as Error).message}`);
  }
  checkDeploymentAccess(response);
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new DeviceFlowError(
      "invalid_response",
      `HTTP ${response.status} from ${url} was not JSON: ${text.slice(0, 200)}`,
    );
  }
  // better-auth reports device-flow errors as 4xx with an OAuth-shaped body,
  // rather than GitHub's 200-with-an-error-field convention.
  if (!response.ok) {
    const record = asRecord(parsed);
    const code = typeof record.error === "string" ? record.error : `http_${response.status}`;
    const description =
      typeof record.error_description === "string" ? record.error_description : text.slice(0, 200);
    throw new DeviceFlowError(code, description);
  }
  return parsed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function authBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/auth`;
}

export async function requestDeviceCode(
  baseUrl: string,
  clientId: string = CLIENT_ID,
): Promise<DeviceCode> {
  const raw = asRecord(await post(`${authBase(baseUrl)}/device/code`, { client_id: clientId }));
  if (typeof raw.device_code !== "string" || typeof raw.user_code !== "string") {
    throw new DeviceFlowError("invalid_response", "server did not return a device code");
  }
  return {
    device_code: raw.device_code,
    user_code: raw.user_code,
    verification_uri: String(raw.verification_uri ?? `${baseUrl}/device`),
    verification_uri_complete:
      typeof raw.verification_uri_complete === "string" ? raw.verification_uri_complete : undefined,
    expires_in: typeof raw.expires_in === "number" ? raw.expires_in : 600,
    interval: typeof raw.interval === "number" ? raw.interval : 5,
  };
}

/**
 * One token attempt. Throws DeviceFlowError with `authorization_pending` while
 * the engineer has not decided yet — the caller decides how long to keep going.
 */
export async function requestToken(
  baseUrl: string,
  deviceCode: string,
  clientId: string = CLIENT_ID,
): Promise<DeviceToken> {
  const raw = asRecord(
    await post(`${authBase(baseUrl)}/device/token`, {
      grant_type: DEVICE_CODE_GRANT,
      device_code: deviceCode,
      client_id: clientId,
    }),
  );
  if (typeof raw.access_token !== "string") {
    throw new DeviceFlowError("invalid_response", "server did not return an access token");
  }
  return {
    access_token: raw.access_token,
    token_type: String(raw.token_type ?? "Bearer"),
    expires_in: typeof raw.expires_in === "number" ? raw.expires_in : 0,
  };
}

/**
 * Resolves the identity behind a token. `null` means the server rejected it
 * (expired or revoked), which callers treat as "not logged in".
 */
export async function fetchIdentity(baseUrl: string, token: string): Promise<Identity | null> {
  const url = `${authBase(baseUrl)}/get-session`;
  const auth = deploymentAuth(url, { authorization: `Bearer ${token}` });
  let response: Response;
  try {
    response = await fetch(url, {
      ...auth,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeviceFlowError(
      "network_error",
      `could not reach ${baseUrl}: ${(err as Error).message}`,
    );
  }
  checkDeploymentAccess(response);
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) {
    throw new DeviceFlowError("invalid_response", `HTTP ${response.status} verifying the token`);
  }
  const body = await response.text();
  if (body === "" || body === "null") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new DeviceFlowError("invalid_response", "session response was not JSON");
  }
  const user = asRecord(asRecord(parsed).user);
  if (typeof user.id !== "string") return null;
  return {
    name: typeof user.name === "string" && user.name !== "" ? user.name : null,
    email: typeof user.email === "string" && user.email !== "" ? user.email : null,
  };
}
