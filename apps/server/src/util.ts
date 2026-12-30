import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ApiErrorBody, ErrorCode } from "@genesis-lists/shared";

export function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
) {
  const body: ApiErrorBody = { error: { code, message } };
  return reply.status(status).send(body);
}

export const SESSION_COOKIE = "genesis_session";
/** Binds OIDC `state` to the browser that started login (login CSRF mitigation). */
export const OIDC_STATE_COOKIE = "genesis_oidc_state";
export const SESSION_DAYS = 30;
export const BODY_LIMIT_BYTES = 16 * 1024;
export const DEV_SESSION_SECRET = "dev-insecure-session-secret-change-me";
export const MIN_SESSION_SECRET_LENGTH = 32;

const WEAK_SESSION_SECRETS = new Set([
  DEV_SESSION_SECRET,
  "change-me",
  "change-me-to-a-long-random-string",
  "replace-with-long-random-value",
  "secret",
]);

function isWeakSessionSecret(secret: string): boolean {
  return (
    WEAK_SESSION_SECRETS.has(secret) || secret.length < MIN_SESSION_SECRET_LENGTH
  );
}

export function envFlag(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  return raw.trim().toLowerCase() === "true";
}

/** Where a browser opens Genesis Lists, as an origin. `undefined` if it is not set. */
export function resolvePublicUrl(opts: {
  publicBaseUrl: string | undefined;
  cookieSecure: boolean;
}): string | undefined {
  const raw = opts.publicBaseUrl?.trim();
  if (!raw) {
    if (opts.cookieSecure) {
      console.warn(
        "Warning: COOKIE_SECURE=true, but PUBLIC_BASE_URL is not set. Programs at home, such as Genesis, then do not know where people can sign in. Set it to your https address.",
      );
    }
    return undefined;
  }
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (url?.protocol !== "https:" && url?.protocol !== "http:") {
    console.warn("Warning: PUBLIC_BASE_URL is not a web address, such as https://lists.example.com.");
    return undefined;
  }
  return url.origin;
}

export function resolvePort(raw: string | undefined): number {
  const port = Number(raw?.trim() || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ANNOUNCE_PORT must be a port, such as 3000.");
  }
  return port;
}

export type RegistrationMode = "open" | "closed" | "bootstrap";

/** Empty and `bootstrap` match an unset env var (first account, then closed). */
export function resolveRegistrationMode(raw: string | undefined): RegistrationMode {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "" || value === "bootstrap") return "bootstrap";
  if (value === "true") return "open";
  if (value === "false") return "closed";
  throw new Error(
    "ALLOW_REGISTRATION must be true, false, bootstrap, or unset.",
  );
}

export function resolveSessionSecret(opts: {
  sessionSecret: string | undefined;
  cookieSecure: boolean;
}): string {
  const trimmed = opts.sessionSecret?.trim();
  const secret = trimmed || DEV_SESSION_SECRET;
  const weak = !trimmed || isWeakSessionSecret(secret);

  if (opts.cookieSecure && weak) {
    throw new Error(
      `SESSION_SECRET is required when COOKIE_SECURE=true. Use at least ${MIN_SESSION_SECRET_LENGTH} random characters; do not use a placeholder.`,
    );
  }

  if (weak) {
    console.warn(
      "Warning: using a weak or default SESSION_SECRET. Set a strong secret before exposing this instance.",
    );
  }

  return secret;
}

export type AuthUser = { id: string; email: string; name: string };

/** How the request was authenticated (session cookie, Bearer PAT, or a connection's key). */
export type AuthMethod = "session" | "bearer" | "connection";

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
    authMethod?: AuthMethod;
  }
}

/** Tokens and keys are random, so a plain hash is enough to store them by. */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function readBearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
}

export function nowIso() {
  return new Date().toISOString();
}

export function uuid() {
  return crypto.randomUUID();
}

export async function requireUser(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user) {
    return sendError(reply, 401, "UNAUTHORIZED", "Authentication required");
  }
  return request.user;
}

/** Cookie session only — rejects Bearer PATs (account, directory, token management). */
export async function requireSessionUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthUser | undefined> {
  if (!request.user || request.authMethod !== "session") {
    sendError(reply, 401, "UNAUTHORIZED", "Authentication required");
    return undefined;
  }
  return request.user;
}

/** Paths where a personal access token may authenticate (list/item APIs). */
export function pathAllowsBearerAuth(urlPath: string): boolean {
  const path = urlPath.split("?")[0] ?? "";
  return (
    path === "/api/lists" ||
    path.startsWith("/api/lists/") ||
    path.startsWith("/api/items/")
  );
}
