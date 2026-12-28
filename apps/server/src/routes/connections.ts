import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import {
  allowConnectionSchema,
  connectionTokenSchema,
  createConnectionKeySchema,
  type AllowedConnectionDto,
  type ConnectionDto,
  type ConnectionKeyDto,
  type CreatedConnectionKeyDto,
} from "@genesis-lists/shared";
import type { Db } from "../db/index.js";
import {
  hashSecret,
  nowIso,
  readBearerToken,
  requireSessionUser,
  sendError,
  uuid,
} from "../util.js";

/** Prefix of the keys of connections (ADR 0008). */
const KEY_PREFIX = "glc_";
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_KEYS = 200;

/** All that a key of a connection may do. Anything else is `403`. */
const LIST_WORK = new Set([
  "GET /api/lists",
  "POST /api/lists",
  "GET /api/lists/:id/items",
  "POST /api/lists/:id/items",
  "DELETE /api/lists/:id/items/checked",
  "PATCH /api/items/:id",
  "DELETE /api/items/:id",
]);
/** What only the connection's own key may do, and none that it made. */
const OWN_WORK = new Set([
  "GET /api/connection",
  "DELETE /api/connection",
  "POST /api/connection/keys",
  "DELETE /api/connection/keys/:id",
]);

declare module "fastify" {
  interface FastifyRequest {
    /** Set only for the connection's own key. */
    connectionId?: string;
  }
}

function newKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export async function registerConnections(app: FastifyInstance, db: Db) {
  app.addHook("preHandler", async (request, reply) => {
    if (request.user) return;
    const key = readBearerToken(request);
    if (!key?.startsWith(KEY_PREFIX)) return;

    const row = db
      .prepare(
        `SELECT k.id AS key_id, k.is_main AS is_main, c.id AS connection_id,
                u.id AS id, u.email AS email, u.name AS name
         FROM connection_keys k
         INNER JOIN connections c ON c.id = k.connection_id
         INNER JOIN users u ON u.id = c.user_id
         WHERE k.key_hash = ?`,
      )
      .get(hashSecret(key)) as
      | {
          key_id: string;
          is_main: number;
          connection_id: string;
          id: string;
          email: string;
          name: string;
        }
      | undefined;
    if (!row) return;

    const isMain = row.is_main === 1;
    const work = `${request.method} ${request.routeOptions.url ?? ""}`;
    if (!LIST_WORK.has(work) && !(isMain && OWN_WORK.has(work))) {
      return sendError(reply, 403, "FORBIDDEN", "This key may only work with lists");
    }

    db.prepare(`UPDATE connection_keys SET last_used_at = ? WHERE id = ?`).run(
      nowIso(),
      row.key_id,
    );
    request.user = { id: row.id, email: row.email, name: row.name };
    request.authMethod = "connection";
    if (isMain) request.connectionId = row.connection_id;
  });

  function requireConnection(request: FastifyRequest, reply: FastifyReply) {
    if (!request.connectionId || !request.user) {
      sendError(reply, 401, "UNAUTHORIZED", "Authentication required");
      return undefined;
    }
    return { id: request.connectionId, user: request.user };
  }

  function madeKeys(connectionId: string): ConnectionKeyDto[] {
    return db
      .prepare(
        `SELECT id, name FROM connection_keys
         WHERE connection_id = ? AND is_main = 0 ORDER BY created_at ASC, id ASC`,
      )
      .all(connectionId)
      .map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  function addKey(connectionId: string, name: string, isMain: boolean) {
    const id = uuid();
    const key = newKey();
    db.prepare(
      `INSERT INTO connection_keys (id, connection_id, name, is_main, key_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, connectionId, name, isMain ? 1 : 0, hashSecret(key), nowIso());
    return { id, key };
  }

  // --- For the person, with their session ---

  app.post("/api/auth/connections", async (request, reply) => {
    const user = await requireSessionUser(request, reply);
    if (!user) return;
    // The cookie is not sent from other sites. This also shuts out a sibling
    // subdomain, which counts as the same site.
    const from = request.headers["sec-fetch-site"];
    if (from !== undefined && from !== "same-origin") {
      return sendError(reply, 403, "FORBIDDEN", "Only Genesis Lists itself can allow this");
    }

    const parsed = allowConnectionSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, "VALIDATION_ERROR", "Invalid connection request");
    }

    db.prepare(`DELETE FROM connection_codes WHERE expires_at <= ?`).run(nowIso());
    const code = randomBytes(32).toString("base64url");
    db.prepare(
      `INSERT INTO connection_codes
         (code_hash, user_id, name, redirect_uri, code_challenge, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      hashSecret(code),
      user.id,
      parsed.data.name,
      parsed.data.redirectUri,
      parsed.data.codeChallenge,
      new Date(Date.now() + CODE_TTL_MS).toISOString(),
    );
    return reply.status(201).send({ code });
  });

  app.get("/api/auth/connections", async (request, reply) => {
    const user = await requireSessionUser(request, reply);
    if (!user) return;

    const rows = db
      .prepare(
        `SELECT c.id AS id, c.name AS name, c.created_at AS created_at,
                MAX(k.last_used_at) AS last_used_at
         FROM connections c
         LEFT JOIN connection_keys k ON k.connection_id = c.id
         WHERE c.user_id = ?
         GROUP BY c.id
         ORDER BY c.created_at DESC`,
      )
      .all(user.id) as Array<{
      id: string;
      name: string;
      created_at: string;
      last_used_at: string | null;
    }>;
    const connections: AllowedConnectionDto[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      keys: madeKeys(row.id),
    }));
    return reply.send({ connections });
  });

  app.delete("/api/auth/connections/:id", async (request, reply) => {
    const user = await requireSessionUser(request, reply);
    if (!user) return;

    const { id } = request.params as { id: string };
    const result = db
      .prepare(`DELETE FROM connections WHERE id = ? AND user_id = ?`)
      .run(id, user.id);
    if (Number(result.changes) === 0) {
      return sendError(reply, 404, "NOT_FOUND", "Not found");
    }
    return reply.status(204).send();
  });

  // --- For the program that was let in ---

  app.post("/api/connections/token", async (request, reply) => {
    const refuse = () =>
      sendError(reply, 400, "VALIDATION_ERROR", "Invalid or expired code");

    const parsed = connectionTokenSchema.safeParse(request.body);
    if (!parsed.success) return refuse();

    const codeHash = hashSecret(parsed.data.code);
    const row = db
      .prepare(`SELECT * FROM connection_codes WHERE code_hash = ?`)
      .get(codeHash) as
      | {
          user_id: string;
          name: string;
          redirect_uri: string;
          code_challenge: string;
          expires_at: string;
        }
      | undefined;
    if (!row) return refuse();
    // It works once, also when what comes with it is wrong.
    db.prepare(`DELETE FROM connection_codes WHERE code_hash = ?`).run(codeHash);

    const challenge = createHash("sha256")
      .update(parsed.data.codeVerifier, "ascii")
      .digest("base64url");
    if (
      row.expires_at <= nowIso() ||
      row.redirect_uri !== parsed.data.redirectUri ||
      row.code_challenge !== challenge
    ) {
      return refuse();
    }

    const id = uuid();
    db.prepare(
      `INSERT INTO connections (id, user_id, name, created_at) VALUES (?, ?, ?, ?)`,
    ).run(id, row.user_id, row.name, nowIso());
    const { key } = addKey(id, row.name, true);
    return reply.status(201).header("Cache-Control", "no-store").send({ key });
  });

  app.get("/api/connection", async (request, reply) => {
    const connection = requireConnection(request, reply);
    if (!connection) return;

    const row = db
      .prepare(`SELECT name FROM connections WHERE id = ?`)
      .get(connection.id) as { name: string };
    const body: ConnectionDto = {
      id: connection.id,
      name: row.name,
      userId: connection.user.id,
      userName: connection.user.name,
      keys: madeKeys(connection.id),
    };
    return reply.send(body);
  });

  app.delete("/api/connection", async (request, reply) => {
    const connection = requireConnection(request, reply);
    if (!connection) return;

    db.prepare(`DELETE FROM connections WHERE id = ?`).run(connection.id);
    return reply.status(204).send();
  });

  app.post("/api/connection/keys", async (request, reply) => {
    const connection = requireConnection(request, reply);
    if (!connection) return;

    const parsed = createConnectionKeySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, "VALIDATION_ERROR", "Invalid request body");
    }
    if (madeKeys(connection.id).length >= MAX_KEYS) {
      return sendError(reply, 409, "CONFLICT", "This connection has too many keys");
    }

    const { id, key } = addKey(connection.id, parsed.data.name, false);
    const body: CreatedConnectionKeyDto = { id, name: parsed.data.name, key };
    return reply.status(201).header("Cache-Control", "no-store").send(body);
  });

  app.delete("/api/connection/keys/:id", async (request, reply) => {
    const connection = requireConnection(request, reply);
    if (!connection) return;

    const { id } = request.params as { id: string };
    const result = db
      .prepare(
        `DELETE FROM connection_keys WHERE id = ? AND connection_id = ? AND is_main = 0`,
      )
      .run(id, connection.id);
    if (Number(result.changes) === 0) {
      return sendError(reply, 404, "NOT_FOUND", "Not found");
    }
    return reply.status(204).send();
  });
}
