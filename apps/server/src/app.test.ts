import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { PREVIEW_ITEM_LIMIT } from "@genesis-lists/shared";
import { buildApp } from "./app.js";
import { OidcLoginError } from "./oidc.js";
import { BODY_LIMIT_BYTES } from "./util.js";

function getCookie(res: { headers: Record<string, unknown> }) {
  const raw = res.headers["set-cookie"];
  if (!raw) return undefined;
  const first = Array.isArray(raw) ? raw[0] : String(raw);
  return first.split(";")[0];
}

function pickCookie(
  res: { headers: Record<string, unknown> },
  name: string,
) {
  const raw = res.headers["set-cookie"];
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : [String(raw)];
  const match = list.find((c) => String(c).startsWith(`${name}=`));
  return match ? String(match).split(";")[0] : undefined;
}

function oidcStartAuthorizeUrl(start: {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
}): URL {
  if (start.statusCode === 302) {
    const location = start.headers.location;
    assert.equal(typeof location, "string");
    return new URL(location as string);
  }
  assert.equal(start.statusCode, 200);
  const match = start.body.match(/content="0;url=([^"]+)"/);
  assert.ok(match, "expected meta refresh to the IdP");
  return new URL(match[1].replaceAll("&amp;", "&").replaceAll("&quot;", '"'));
}

describe("Genesis Lists API contract", async () => {
  let app: FastifyInstance;
  let dbPath: string;
  let cookieA = "";
  let cookieB = "";
  let listId = "";
  let itemId = "";

  before(async () => {
    dbPath = path.join(os.tmpdir(), `genesis-test-${Date.now()}.db`);
    app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode: "open",
      version: "1.0.0",
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = dbPath + suffix;
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // Windows may briefly keep handles; ignore cleanup errors
      }
    }
  });

  await it("GET /api/health", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      status: "ok",
      version: "1.0.0",
      schemaVersion: 8,
    });
  });

  await it("GET /api/auth/config defaults", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/config" });
    assert.equal(res.statusCode, 200);
    const { instanceId, ...config } = res.json();
    assert.match(instanceId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(config, {
      app: "genesis-lists",
      connections: true,
      registrationOpen: true,
      passwordLoginEnabled: true,
      oidc: {
        enabled: false,
        buttonText: "Login with OAuth",
        autoLaunch: false,
        mobileLogin: true,
      },
    });
  });

  await it("GET /api/auth/config says who it is and where to sign in", async () => {
    const databasePath = path.join(os.tmpdir(), `genesis-instance-${Date.now()}.db`);
    const ask = async (publicUrl?: string) => {
      const one = await buildApp({
        databasePath,
        sessionSecret: "test-secret",
        cookieSecure: false,
        publicUrl,
      });
      const res = await one.inject({ method: "GET", url: "/api/auth/config" });
      await one.close();
      return res.json();
    };
    const first = await ask();
    assert.equal("publicUrl" in first, false);
    const second = await ask("https://lists.example.com");
    assert.equal(second.publicUrl, "https://lists.example.com");
    assert.equal(second.instanceId, first.instanceId);
    const other = await app.inject({ method: "GET", url: "/api/auth/config" });
    assert.notEqual(other.json().instanceId, first.instanceId);
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(databasePath + suffix, { force: true });
    }
  });

  await it("OIDC start is 404 when disabled", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/oidc/start" });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, "NOT_FOUND");
  });

  await it("unauthenticated protected routes are 401", async () => {
    const me = await app.inject({ method: "GET", url: "/api/auth/me" });
    assert.equal(me.statusCode, 401);
    assert.equal(me.json().error.code, "UNAUTHORIZED");

    const lists = await app.inject({ method: "GET", url: "/api/lists" });
    assert.equal(lists.statusCode, 401);
    assert.equal(lists.json().error.code, "UNAUTHORIZED");
  });

  await it("invalid bodies are 400 VALIDATION_ERROR", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "not-an-email", password: "short" },
    });
    assert.equal(register.statusCode, 400);
    assert.equal(register.json().error.code, "VALIDATION_ERROR");

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "alice@example.com", password: "short" },
    });
    assert.equal(login.statusCode, 400);
    assert.equal(login.json().error.code, "VALIDATION_ERROR");
  });

  await it("oversize body is 400 VALIDATION_ERROR", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      headers: { "content-type": "application/json" },
      payload: { email: "alice@example.com", password: "x".repeat(BODY_LIMIT_BYTES) },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, "VALIDATION_ERROR");
  });

  await it("register alice", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "alice@example.com", password: "password1" },
    });
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.email, "alice@example.com");
    assert.equal(body.name, "alice");
    assert.ok(body.id);
    cookieA = getCookie(res)!;
    assert.ok(cookieA.includes("genesis_session="));
    // Signed cookies are value.signature
    assert.match(cookieA, /^genesis_session=.+\./);
  });

  await it("create list without auth is 401; invalid name is 400", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: "/api/lists",
      payload: { name: "Groceries" },
    });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.json().error.code, "UNAUTHORIZED");

    const invalid = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie: cookieA },
      payload: { name: "   " },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, "VALIDATION_ERROR");
  });

  await it("duplicate email conflicts", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "alice@example.com", password: "password1" },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, "CONFLICT");
  });

  await it("racing registrations for one email conflict rather than crash", async () => {
    const [first, second] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "race@example.com", password: "password1" },
      }),
      app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "race@example.com", password: "password1" },
      }),
    ]);

    const codes = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(codes, [201, 409]);
    const loser = first.statusCode === 409 ? first : second;
    assert.equal(loser.json().error.code, "CONFLICT");
  });

  await it("email case and surrounding space do not make a second account", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "  ALICE@Example.com ", password: "password1" },
    });
    assert.equal(res.statusCode, 409);

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "Alice@EXAMPLE.com", password: "password1" },
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().email, "alice@example.com");
  });

  await it("register bob", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "bob@example.com", password: "password1" },
    });
    assert.equal(res.statusCode, 201);
    cookieB = getCookie(res)!;
  });

  await it("GET /api/auth/me", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().email, "alice@example.com");
    assert.equal(res.json().name, "alice");
    assert.deepEqual(res.json().authProviders, ["local"]);
  });

  await it("PATCH /api/auth/me renames the account", async () => {
    const unauth = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      payload: { name: "Alice" },
    });
    assert.equal(unauth.statusCode, 401);

    const invalid = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
      payload: { name: "   " },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, "VALIDATION_ERROR");

    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
      payload: { name: "  Alice Smith  " },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().name, "Alice Smith");
    assert.equal(res.json().email, "alice@example.com");

    const directory = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: { cookie: cookieB },
    });
    const names = (directory.json().users as Array<{ name: string }>).map(
      (u) => u.name,
    );
    assert.ok(names.includes("Alice Smith"));

    const restore = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
      payload: { name: "alice" },
    });
    assert.equal(restore.statusCode, 200);
  });

  await it("display names may not carry control or bidi characters", async () => {
    // Names are not unique, so a name that renders as someone else's is a
    // mis-sharing risk in the picker.
    for (const name of ["bob\nadmin", "alice\u202ebob", "carol\u2066x"]) {
      const res = await app.inject({
        method: "PATCH",
        url: "/api/auth/me",
        headers: { cookie: cookieA },
        payload: { name },
      });
      assert.equal(res.statusCode, 400, `${JSON.stringify(name)} must be refused`);
      assert.equal(res.json().error.code, "VALIDATION_ERROR");
    }

    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: "spoof@example.com",
        password: "password1",
        name: "alice\u202e",
      },
    });
    assert.equal(register.statusCode, 400);

    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
    });
    assert.equal(me.json().name, "alice", "a refused rename must not take effect");
  });

  await it("create and list lists", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie: cookieA },
      payload: { name: "Groceries" },
    });
    assert.equal(create.statusCode, 201);
    listId = create.json().id;
    assert.deepEqual(create.json().previewItems, []);
    assert.equal(create.json().itemCount, 0);
    assert.equal(create.json().checkedItemCount, 0);
    assert.equal(create.json().isOwner, true);
    assert.equal(create.json().ownerName, "alice");

    const list = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieA },
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().lists.length, 1);
    assert.equal(list.json().lists[0].name, "Groceries");
    assert.deepEqual(list.json().lists[0].previewItems, []);
    assert.equal(list.json().lists[0].itemCount, 0);
    assert.equal(list.json().lists[0].checkedItemCount, 0);
    assert.equal(list.json().lists[0].isOwner, true);
    assert.equal(list.json().lists[0].ownerName, "alice");
  });

  await it("bob cannot see alice lists", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieB },
    });
    assert.equal(res.json().lists.length, 0);
  });

  await it("rename list", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/lists/${listId}`,
      headers: { cookie: cookieA },
      payload: { name: "Weekly shop" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().name, "Weekly shop");
    assert.equal(res.json().itemCount, 0);
    assert.equal(res.json().checkedItemCount, 0);
    assert.deepEqual(res.json().previewItems, []);
  });

  await it("add edit toggle items", async () => {
    const create = await app.inject({
      method: "POST",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieA },
      payload: { text: "Milk" },
    });
    assert.equal(create.statusCode, 201);
    itemId = create.json().id;
    assert.equal(create.json().checked, false);
    assert.equal(create.json().position, 0);

    const listed = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieA },
    });
    assert.equal(listed.json().lists[0].itemCount, 1);
    assert.equal(listed.json().lists[0].checkedItemCount, 0);
    assert.equal(listed.json().lists[0].previewItems.length, 1);
    assert.equal(listed.json().lists[0].previewItems[0].id, itemId);
    assert.equal(listed.json().lists[0].previewItems[0].text, "Milk");
    assert.equal(listed.json().lists[0].previewItems[0].checked, false);

    const listsWithPreview = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieA },
    });
    assert.equal(listsWithPreview.statusCode, 200);
    const previewList = listsWithPreview.json().lists[0];
    assert.equal(previewList.itemCount, 1);
    assert.equal(previewList.checkedItemCount, 0);
    assert.equal(previewList.previewItems.length, 1);
    assert.equal(previewList.previewItems[0].text, "Milk");
    assert.equal(previewList.previewItems[0].checked, false);

    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/lists/${listId}`,
      headers: { cookie: cookieA },
      payload: { name: "Weekly shop" },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().itemCount, 1);
    assert.equal(renamed.json().checkedItemCount, 0);
    assert.equal(renamed.json().previewItems[0].text, "Milk");

    const patch = await app.inject({
      method: "PATCH",
      url: `/api/items/${itemId}`,
      headers: { cookie: cookieA },
      payload: { text: "Oat milk", checked: true },
    });
    assert.equal(patch.statusCode, 200);
    assert.equal(patch.json().text, "Oat milk");
    assert.equal(patch.json().checked, true);

    const items = await app.inject({
      method: "GET",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieA },
    });
    assert.equal(items.json().items.length, 1);
    assert.equal(items.json().items[0].text, "Oat milk");
  });

  await it("list previews show only unticked items up to limit and report checkedItemCount", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie: cookieA },
      payload: { name: "Preview test" },
    });
    assert.equal(created.statusCode, 201);
    const previewListId = created.json().id as string;

    const getPreviewList = async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/lists",
        headers: { cookie: cookieA },
      });
      assert.equal(res.statusCode, 200);
      return (res.json().lists as Array<{
        id: string;
        itemCount: number;
        checkedItemCount: number;
        previewItems: Array<{ id: string; text: string; checked: boolean }>;
      }>).find((l) => l.id === previewListId)!;
    };

    const itemIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: `/api/lists/${previewListId}/items`,
        headers: { cookie: cookieA },
        payload: { text: `Item ${i}` },
      });
      assert.equal(res.statusCode, 201);
      itemIds.push(res.json().id as string);
    }

    // Tick position 0 and position 2; previews should skip them and fill all 8 slots.
    for (const idx of [0, 2]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/items/${itemIds[idx]}`,
        headers: { cookie: cookieA },
        payload: { checked: true },
      });
      assert.equal(res.statusCode, 200);
    }

    const mixed = await getPreviewList();
    assert.equal(mixed.itemCount, 12);
    assert.equal(mixed.checkedItemCount, 2);
    assert.equal(mixed.previewItems.length, PREVIEW_ITEM_LIMIT);
    assert.deepEqual(
      mixed.previewItems.map((i) => i.text),
      ["Item 1", "Item 3", "Item 4", "Item 5", "Item 6", "Item 7", "Item 8", "Item 9"],
    );
    assert.ok(mixed.previewItems.every((i) => i.checked === false));

    // PATCH /api/lists/:id returns the same unticked previews and counts.
    const patchedList = await app.inject({
      method: "PATCH",
      url: `/api/lists/${previewListId}`,
      headers: { cookie: cookieA },
      payload: { name: "Preview renamed" },
    });
    assert.equal(patchedList.statusCode, 200);
    assert.equal(patchedList.json().itemCount, 12);
    assert.equal(patchedList.json().checkedItemCount, 2);
    assert.deepEqual(
      (patchedList.json().previewItems as Array<{ text: string }>).map((i) => i.text),
      ["Item 1", "Item 3", "Item 4", "Item 5", "Item 6", "Item 7", "Item 8", "Item 9"],
    );

    // Unticking position 0 restores it at the front of previewItems.
    const untick = await app.inject({
      method: "PATCH",
      url: `/api/items/${itemIds[0]}`,
      headers: { cookie: cookieA },
      payload: { checked: false },
    });
    assert.equal(untick.statusCode, 200);

    const restored = await getPreviewList();
    assert.equal(restored.itemCount, 12);
    assert.equal(restored.checkedItemCount, 1);
    assert.equal(restored.previewItems.length, PREVIEW_ITEM_LIMIT);
    assert.deepEqual(
      restored.previewItems.map((i) => i.text),
      ["Item 0", "Item 1", "Item 3", "Item 4", "Item 5", "Item 6", "Item 7", "Item 8"],
    );

    // Tick every item: previewItems is empty while itemCount and checkedItemCount equal 12.
    for (const id of itemIds) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/items/${id}`,
        headers: { cookie: cookieA },
        payload: { checked: true },
      });
      assert.equal(res.statusCode, 200);
    }

    const allTicked = await getPreviewList();
    assert.equal(allTicked.itemCount, 12);
    assert.equal(allTicked.checkedItemCount, 12);
    assert.deepEqual(allTicked.previewItems, []);

    // Untick one item, then clear checked items: checkedItemCount resets to 0.
    const keepOne = await app.inject({
      method: "PATCH",
      url: `/api/items/${itemIds[5]}`,
      headers: { cookie: cookieA },
      payload: { checked: false },
    });
    assert.equal(keepOne.statusCode, 200);

    const clearRes = await app.inject({
      method: "DELETE",
      url: `/api/lists/${previewListId}/items/checked`,
      headers: { cookie: cookieA },
    });
    assert.equal(clearRes.statusCode, 204);

    const afterClear = await getPreviewList();
    assert.equal(afterClear.itemCount, 1);
    assert.equal(afterClear.checkedItemCount, 0);
    assert.deepEqual(
      afterClear.previewItems.map((i) => ({ text: i.text, checked: i.checked })),
      [{ text: "Item 5", checked: false }],
    );

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/lists/${previewListId}`,
      headers: { cookie: cookieA },
    });
    assert.equal(removed.statusCode, 204);
  });

  await it("clear checked items leaves unchecked and is idempotent", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie: cookieA },
      payload: { name: "Clear me" },
    });
    assert.equal(created.statusCode, 201);
    const clearListId = created.json().id as string;

    const milk = await app.inject({
      method: "POST",
      url: `/api/lists/${clearListId}/items`,
      headers: { cookie: cookieA },
      payload: { text: "Milk" },
    });
    const bread = await app.inject({
      method: "POST",
      url: `/api/lists/${clearListId}/items`,
      headers: { cookie: cookieA },
      payload: { text: "Bread" },
    });
    assert.equal(milk.statusCode, 201);
    assert.equal(bread.statusCode, 201);

    const tick = await app.inject({
      method: "PATCH",
      url: `/api/items/${milk.json().id}`,
      headers: { cookie: cookieA },
      payload: { checked: true },
    });
    assert.equal(tick.statusCode, 200);

    const clear = await app.inject({
      method: "DELETE",
      url: `/api/lists/${clearListId}/items/checked`,
      headers: { cookie: cookieA },
    });
    assert.equal(clear.statusCode, 204);

    const remaining = await app.inject({
      method: "GET",
      url: `/api/lists/${clearListId}/items`,
      headers: { cookie: cookieA },
    });
    assert.equal(remaining.statusCode, 200);
    assert.deepEqual(
      remaining.json().items.map((item: { text: string; checked: boolean }) => ({
        text: item.text,
        checked: item.checked,
      })),
      [{ text: "Bread", checked: false }],
    );

    const again = await app.inject({
      method: "DELETE",
      url: `/api/lists/${clearListId}/items/checked`,
      headers: { cookie: cookieA },
    });
    assert.equal(again.statusCode, 204);

    const still = await app.inject({
      method: "GET",
      url: `/api/lists/${clearListId}/items`,
      headers: { cookie: cookieA },
    });
    assert.equal(still.json().items.length, 1);

    const foreign = await app.inject({
      method: "DELETE",
      url: `/api/lists/${clearListId}/items/checked`,
      headers: { cookie: cookieB },
    });
    assert.equal(foreign.statusCode, 404);
    assert.equal(foreign.json().error.code, "NOT_FOUND");

    const missing = await app.inject({
      method: "DELETE",
      url: "/api/lists/00000000-0000-4000-8000-000000000000/items/checked",
      headers: { cookie: cookieA },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, "NOT_FOUND");

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/lists/${clearListId}`,
      headers: { cookie: cookieA },
    });
    assert.equal(removed.statusCode, 204);
  });

  await it("bob gets 404 on alice list and items", async () => {
    const getItems = await app.inject({
      method: "GET",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieB },
    });
    assert.equal(getItems.statusCode, 404);
    assert.equal(getItems.json().error.code, "NOT_FOUND");

    const patchItem = await app.inject({
      method: "PATCH",
      url: `/api/items/${itemId}`,
      headers: { cookie: cookieB },
      payload: { text: "Stolen" },
    });
    assert.equal(patchItem.statusCode, 404);
    assert.equal(patchItem.json().error.code, "NOT_FOUND");

    const deleteItem = await app.inject({
      method: "DELETE",
      url: `/api/items/${itemId}`,
      headers: { cookie: cookieB },
    });
    assert.equal(deleteItem.statusCode, 404);
    assert.equal(deleteItem.json().error.code, "NOT_FOUND");
  });

  await it("delete item", async () => {
    const del = await app.inject({
      method: "DELETE",
      url: `/api/items/${itemId}`,
      headers: { cookie: cookieA, "content-type": "application/json" },
    });
    assert.equal(del.statusCode, 204);

    const items = await app.inject({
      method: "GET",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieA },
    });
    assert.equal(items.json().items.length, 0);

    const create = await app.inject({
      method: "POST",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieA },
      payload: { text: "Eggs" },
    });
    assert.equal(create.statusCode, 201);
    itemId = create.json().id;
  });

  await it("delete list cascades items", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/api/lists/${listId}`,
      headers: { cookie: cookieA },
    });
    assert.equal(res.statusCode, 204);

    const lists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieA },
    });
    assert.equal(lists.json().lists.length, 0);

    const items = await app.inject({
      method: "GET",
      url: `/api/lists/${listId}/items`,
      headers: { cookie: cookieA },
    });
    assert.equal(items.statusCode, 404);

    const leftoverItem = await app.inject({
      method: "PATCH",
      url: `/api/items/${itemId}`,
      headers: { cookie: cookieA },
      payload: { checked: false },
    });
    assert.equal(leftoverItem.statusCode, 404);
  });

  await it("logout", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie: cookieA },
    });
    assert.equal(res.statusCode, 204);

    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieA },
    });
    assert.equal(me.statusCode, 401);
  });

  await it("login works", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bob@example.com", password: "password1" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().email, "bob@example.com");
    cookieB = getCookie(res)!;
  });

  await it("change password", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: cookieB },
      payload: { currentPassword: "wrongpass", newPassword: "password2" },
    });
    assert.equal(bad.statusCode, 401);

    const otherSession = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bob@example.com", password: "password1" },
    });
    assert.equal(otherSession.statusCode, 200);
    const cookieOther = getCookie(otherSession)!;

    const ok = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: cookieB },
      payload: { currentPassword: "password1", newPassword: "password2" },
    });
    assert.equal(ok.statusCode, 204);

    const otherMe = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieOther },
    });
    assert.equal(otherMe.statusCode, 401);

    const meStill = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieB },
    });
    assert.equal(meStill.statusCode, 200);

    const oldLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bob@example.com", password: "password1" },
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bob@example.com", password: "password2" },
    });
    assert.equal(newLogin.statusCode, 200);
  });

  await it("bad login", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "bob@example.com", password: "wrongpass" },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, "UNAUTHORIZED");
  });

  await it("malformed JSON body returns 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{not-json",
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, "VALIDATION_ERROR");
  });
});

describe("registration gate", async () => {
  async function withApp(
    registrationMode: "bootstrap" | "closed" | "open",
    run: (app: FastifyInstance) => Promise<void>,
  ) {
    const dbPath = path.join(
      os.tmpdir(),
      `genesis-reg-${registrationMode}-${Date.now()}.db`,
    );
    const app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode,
      version: "1.0.0",
    });
    await app.ready();
    try {
      await run(app);
    } finally {
      await app.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
        } catch {
          // Windows may briefly keep handles
        }
      }
    }
  }

  await it("bootstrap allows the first account then closes", async () => {
    await withApp("bootstrap", async (app) => {
      const open = await app.inject({
        method: "GET",
        url: "/api/auth/registration",
      });
      assert.equal(open.statusCode, 200);
      assert.deepEqual(open.json(), { open: true });

      const first = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "owner@example.com", password: "password1" },
      });
      assert.equal(first.statusCode, 201);

      const closed = await app.inject({
        method: "GET",
        url: "/api/auth/registration",
      });
      assert.deepEqual(closed.json(), { open: false });

      const second = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "guest@example.com", password: "password1" },
      });
      assert.equal(second.statusCode, 403);
      assert.equal(second.json().error.code, "FORBIDDEN");
    });
  });

  await it("closed rejects registration even when there are no users", async () => {
    await withApp("closed", async (app) => {
      const status = await app.inject({
        method: "GET",
        url: "/api/auth/registration",
      });
      assert.deepEqual(status.json(), { open: false });

      const res = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "owner@example.com", password: "password1" },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error.code, "FORBIDDEN");
    });
  });
});

describe("OIDC auth", async () => {
  async function withOidcApp(
    opts: {
      disablePasswordLogin?: boolean;
      autoRegister?: boolean;
      exchange: (callbackUrl: URL) => {
        issuer: string;
        subject: string;
        email: string;
        name: string;
      };
    },
    run: (app: FastifyInstance) => Promise<void>,
  ) {
    const { createMockOidcProvider } = await import("./oidc.js");
    const dbPath = path.join(os.tmpdir(), `genesis-oidc-${Date.now()}.db`);
    const settings = {
      enabled: true,
      issuerUrl: "https://idp.example.com/application/o/genesis/",
      clientId: "test-client",
      clientSecret: "test-secret",
      scope: "openid profile email",
      buttonText: "Sign in with Authentik",
      autoRegister: opts.autoRegister ?? true,
      autoLaunch: true,
      emailClaim: "email",
      nameClaim: "name",
      disablePasswordLogin: opts.disablePasswordLogin ?? false,
      requireEmailVerified: true,
      redirectUri: "https://lists.example.com/api/auth/oidc/callback",
    };
    const oidc = createMockOidcProvider(settings, {
      exchange: opts.exchange,
    });
    const app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret-at-least-32-characters-long",
      cookieSecure: false,
      registrationMode: "open",
      version: "1.0.0",
      oidc,
    });
    await app.ready();
    try {
      await run(app);
    } finally {
      await app.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore
        }
      }
    }
  }

  await it("config exposes OIDC and password disable blocks login/register", async () => {
    await withOidcApp(
      {
        disablePasswordLogin: true,
        exchange: () => {
          throw new Error("unused");
        },
      },
      async (app) => {
        const config = await app.inject({ method: "GET", url: "/api/auth/config" });
        assert.equal(config.statusCode, 200);
        const { instanceId, ...rest } = config.json();
        assert.equal(typeof instanceId, "string");
        assert.deepEqual(rest, {
          app: "genesis-lists",
          connections: true,
          registrationOpen: false,
          passwordLoginEnabled: false,
          oidc: {
            enabled: true,
            buttonText: "Sign in with Authentik",
            autoLaunch: true,
            mobileLogin: true,
          },
        });

        const reg = await app.inject({
          method: "GET",
          url: "/api/auth/registration",
        });
        assert.deepEqual(reg.json(), { open: false });

        const login = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { email: "alice@example.com", password: "password1" },
        });
        assert.equal(login.statusCode, 403);

        const register = await app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: { email: "alice@example.com", password: "password1" },
        });
        assert.equal(register.statusCode, 403);
      },
    );
  });

  await it("OIDC start redirects and callback creates user with email", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-alice-1",
          email: "alice@example.com",
          name: "Alice Example",
        }),
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start",
        });
        assert.equal(start.statusCode, 302);
        const location = start.headers.location as string;
        assert.ok(location.startsWith("https://idp.example.com/authorize"));
        const state = new URL(location).searchParams.get("state");
        assert.ok(state);
        const oidcCookie = pickCookie(start, "genesis_oidc_state");
        assert.ok(oidcCookie);

        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state!)}`,
          headers: { cookie: oidcCookie! },
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(callback.headers.location, "/");
        const cookie = pickCookie(callback, "genesis_session")!;
        assert.ok(cookie.includes("genesis_session="));

        const me = await app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { cookie },
        });
        assert.equal(me.statusCode, 200);
        assert.equal(me.json().email, "alice@example.com");
        assert.equal(me.json().name, "Alice Example");
        assert.deepEqual(me.json().authProviders, ["oidc"]);

        const change = await app.inject({
          method: "POST",
          url: "/api/auth/change-password",
          headers: { cookie },
          payload: { currentPassword: "password1", newPassword: "password2" },
        });
        assert.equal(change.statusCode, 403);
      },
    );
  });

  await it("OIDC callback without state cookie is rejected (login CSRF)", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-csrf",
          email: "csrf@example.com",
          name: "Csrf",
        }),
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start",
        });
        const state = new URL(start.headers.location as string).searchParams.get(
          "state",
        )!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(callback.headers.location, "/login?error=oidc&reason=missing_state_cookie");
        assert.equal(pickCookie(callback, "genesis_session"), undefined);
      },
    );
  });

  await it("OIDC links onto an account registered before the IdP", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-bob-9",
          email: "bob@example.com",
          name: "Bob From The IdP",
        }),
      },
      async (app) => {
        const register = await app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: { email: "bob@example.com", password: "password1" },
        });
        assert.equal(register.statusCode, 201);
        const localId = register.json().id;

        const start = await app.inject({ method: "GET", url: "/api/auth/oidc/start" });
        const state = new URL(start.headers.location as string).searchParams.get(
          "state",
        )!;
        const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
          headers: { cookie: oidcCookie },
        });
        const cookie = pickCookie(callback, "genesis_session")!;
        const me = await app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { cookie },
        });
        assert.equal(me.json().id, localId);
        assert.equal(me.json().email, "bob@example.com");
        // The IdP name claim must not overwrite a name the account already had.
        assert.equal(me.json().name, "bob");
        assert.deepEqual(me.json().authProviders.sort(), ["local", "oidc"]);
      },
    );
  });

  await it("OIDC refuses to move an email onto an account that already holds it", async () => {
    let call = 0;
    await withOidcApp(
      {
        exchange: () => {
          call += 1;
          return {
            issuer: "https://idp.example.com/application/o/genesis",
            subject: "sub-dave",
            email: call === 1 ? "dave@example.com" : "carol@example.com",
            name: "Dave",
          };
        },
      },
      async (app) => {
        const carol = await app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: { email: "carol@example.com", password: "password1" },
        });
        const carolId = carol.json().id;

        async function signInWithOidc() {
          const start = await app.inject({
            method: "GET",
            url: "/api/auth/oidc/start",
          });
          const state = new URL(
            start.headers.location as string,
          ).searchParams.get("state")!;
          const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
          return app.inject({
            method: "GET",
            url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
            headers: { cookie: oidcCookie },
          });
        }

        const first = await signInWithOidc();
        assert.equal(first.headers.location, "/");

        const second = await signInWithOidc();
        assert.equal(second.headers.location, "/login?error=oidc&reason=email_taken");
        assert.equal(pickCookie(second, "genesis_session"), undefined);

        const carolLogin = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { email: "carol@example.com", password: "password1" },
        });
        assert.equal(carolLogin.statusCode, 200);
        assert.equal(carolLogin.json().id, carolId);
        assert.deepEqual(carolLogin.json().authProviders, ["local"]);
      },
    );
  });

  await it("OIDC auto-register off rejects an unknown email", async () => {
    await withOidcApp(
      {
        autoRegister: false,
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-nobody",
          email: "nobody@example.com",
          name: "Nobody",
        }),
      },
      async (app) => {
        const start = await app.inject({ method: "GET", url: "/api/auth/oidc/start" });
        const state = new URL(start.headers.location as string).searchParams.get(
          "state",
        )!;
        const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
          headers: { cookie: oidcCookie },
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(callback.headers.location, "/login?error=oidc&reason=auto_register_disabled");
      },
    );
  });

  await it("OIDC callback with unverified email redirects with email_unverified", async () => {
    await withOidcApp(
      {
        exchange: () => {
          throw new OidcLoginError(
            "email_unverified",
            "OIDC token does not assert email_verified",
          );
        },
      },
      async (app) => {
        const start = await app.inject({ method: "GET", url: "/api/auth/oidc/start" });
        const state = new URL(start.headers.location as string).searchParams.get(
          "state",
        )!;
        const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
          headers: { cookie: oidcCookie },
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(
          callback.headers.location,
          "/login?error=oidc&reason=email_unverified",
        );
      },
    );
  });

  await it("Android OIDC callback redirects to HTTPS handoff with a ticket", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-android-1",
          email: "android@example.com",
          name: "Android User",
        }),
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start?client=android",
        });
        assert.equal(start.statusCode, 200);
        assert.match(start.headers["content-type"] ?? "", /text\/html/);
        assert.ok(start.body.includes("Continue to sign-in"));
        const state = oidcStartAuthorizeUrl(start).searchParams.get("state")!;
        const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
        assert.ok(oidcCookie);

        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
          headers: { cookie: oidcCookie },
        });
        assert.equal(callback.statusCode, 302);
        const location = callback.headers.location as string;
        assert.ok(
          location.startsWith("/api/auth/oidc/android-handoff?"),
          `expected handoff redirect, got ${location}`,
        );
        const ticket = new URL(location, "http://localhost").searchParams.get(
          "ticket",
        );
        assert.ok(ticket);
        assert.equal(pickCookie(callback, "genesis_session"), undefined);

        const handoff = await app.inject({
          method: "GET",
          url: location,
        });
        assert.equal(handoff.statusCode, 200);
        assert.match(handoff.headers["content-type"] ?? "", /text\/html/);
        assert.equal(pickCookie(handoff, "genesis_session"), undefined);
        const html = handoff.body;
        assert.ok(
          html.includes(
            `uk.co.xeiverse.genesislists://oauth-callback?ticket=${encodeURIComponent(ticket!)}`,
          ) ||
            html.includes(
              `uk.co.xeiverse.genesislists://oauth-callback?ticket=${ticket}`,
            ),
        );
        assert.ok(html.includes("Open Genesis Lists"));
        assert.ok(html.includes("location.replace"));

        const exchange = await app.inject({
          method: "POST",
          url: "/api/auth/oidc/mobile-exchange",
          payload: { ticket },
        });
        assert.equal(exchange.statusCode, 200);
        assert.equal(exchange.json().email, "android@example.com");
        const sessionCookie = pickCookie(exchange, "genesis_session")!;
        assert.ok(sessionCookie.includes("genesis_session="));

        const me = await app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { cookie: sessionCookie },
        });
        assert.equal(me.statusCode, 200);
        assert.equal(me.json().email, "android@example.com");

        const reuse = await app.inject({
          method: "POST",
          url: "/api/auth/oidc/mobile-exchange",
          payload: { ticket },
        });
        assert.equal(reuse.statusCode, 401);
        assert.equal(reuse.json().error.code, "UNAUTHORIZED");
      },
    );
  });

  await it("Android OIDC callback without the state cookie is rejected", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-android-nocookie",
          email: "android-nocookie@example.com",
          name: "Android No Cookie",
        }),
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start?client=android",
        });
        const state = oidcStartAuthorizeUrl(start).searchParams.get("state")!;

        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(
          callback.headers.location,
          "/api/auth/oidc/android-handoff?error=oidc&reason=missing_state_cookie",
        );
      },
    );
  });

  await it("Android OIDC failure redirects to the handoff bridge", async () => {
    await withOidcApp(
      {
        exchange: () => {
          throw new Error("should not run");
        },
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start?client=android",
        });
        const state = oidcStartAuthorizeUrl(start).searchParams.get("state")!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?error=access_denied&state=${encodeURIComponent(state)}`,
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(
          callback.headers.location,
          "/api/auth/oidc/android-handoff?error=oidc&reason=idp_error",
        );

        const handoff = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/android-handoff?error=oidc",
        });
        assert.equal(handoff.statusCode, 200);
        assert.ok(
          handoff.body.includes(
            "uk.co.xeiverse.genesislists://oauth-callback?error=oidc",
          ),
        );
        assert.equal(pickCookie(handoff, "genesis_session"), undefined);
      },
    );
  });

  await it("android-handoff HTML contains the app scheme for a ticket", async () => {
    await withOidcApp(
      {
        exchange: () => {
          throw new Error("unused");
        },
      },
      async (app) => {
        const handoff = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/android-handoff?ticket=test-ticket-123",
        });
        assert.equal(handoff.statusCode, 200);
        assert.match(handoff.headers["content-type"] ?? "", /text\/html/);
        assert.ok(
          handoff.body.includes(
            "uk.co.xeiverse.genesislists://oauth-callback?ticket=test-ticket-123",
          ),
        );
        assert.ok(handoff.body.includes('href="uk.co.xeiverse.genesislists://'));
        assert.equal(pickCookie(handoff, "genesis_session"), undefined);
      },
    );
  });

  await it("non-android OIDC callback still redirects to /", async () => {
    await withOidcApp(
      {
        exchange: () => ({
          issuer: "https://idp.example.com/application/o/genesis",
          subject: "sub-web-1",
          email: "web@example.com",
          name: "Web User",
        }),
      },
      async (app) => {
        const start = await app.inject({
          method: "GET",
          url: "/api/auth/oidc/start",
        });
        const state = new URL(start.headers.location as string).searchParams.get(
          "state",
        )!;
        const oidcCookie = pickCookie(start, "genesis_oidc_state")!;
        const callback = await app.inject({
          method: "GET",
          url: `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
          headers: { cookie: oidcCookie },
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(callback.headers.location, "/");
        assert.ok(pickCookie(callback, "genesis_session"));
      },
    );
  });
});

describe("shared lists", async () => {
  let app: FastifyInstance;
  let dbPath: string;
  let cookieAlice = "";
  let cookieBob = "";
  let cookieCarol = "";
  let aliceId = "";
  let bobId = "";
  let carolId = "";
  let sharedListId = "";
  let sharedItemId = "";

  before(async () => {
    dbPath = path.join(os.tmpdir(), `genesis-share-${Date.now()}.db`);
    app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode: "open",
      version: "1.0.0",
    });
    await app.ready();

    const alice = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "alice@example.com", password: "password1" },
    });
    cookieAlice = getCookie(alice)!;
    aliceId = alice.json().id;

    const bob = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "bob@example.com", password: "password1" },
    });
    cookieBob = getCookie(bob)!;
    bobId = bob.json().id;

    const carol = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "carol@example.com", password: "password1" },
    });
    cookieCarol = getCookie(carol)!;
    carolId = carol.json().id;

    const created = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie: cookieAlice },
      payload: { name: "Household" },
    });
    sharedListId = created.json().id;
  });

  after(async () => {
    await app.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = dbPath + suffix;
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  });

  await it("GET /api/users lists the directory", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: { cookie: cookieAlice },
    });
    assert.equal(res.statusCode, 200);
    const users = res.json().users as Array<{
      id: string;
      name: string;
      email?: string;
    }>;
    assert.equal(users.length, 3);
    assert.deepEqual(
      users.map((u) => u.name).sort(),
      ["alice", "bob", "carol"],
    );
    assert.deepEqual(
      users.map((u) => u.email).sort(),
      ["alice@example.com", "bob@example.com", "carol@example.com"],
      "display names are not unique, so the address is what tells people apart",
    );
    assert.ok(users.some((u) => u.id === aliceId));
    assert.ok(users.some((u) => u.id === bobId));
    assert.ok(users.some((u) => u.id === carolId));
  });

  await it("owner can put members; bob sees shared list", async () => {
    const put = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: [bobId] },
    });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().members.length, 1);
    assert.equal(put.json().members[0].userId, bobId);
    assert.equal(put.json().members[0].name, "bob");

    const get = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
    });
    assert.equal(get.statusCode, 200);
    assert.equal(get.json().members.length, 1);

    const bobLists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieBob },
    });
    assert.equal(bobLists.statusCode, 200);
    assert.equal(bobLists.json().lists.length, 1);
    assert.equal(bobLists.json().lists[0].id, sharedListId);
    assert.equal(bobLists.json().lists[0].isOwner, false);
    assert.equal(bobLists.json().lists[0].ownerName, "alice");

    const carolLists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieCarol },
    });
    assert.equal(carolLists.json().lists.length, 0);
  });

  await it("member can read write rename and clear; cannot delete or manage members", async () => {
    const add = await app.inject({
      method: "POST",
      url: `/api/lists/${sharedListId}/items`,
      headers: { cookie: cookieBob },
      payload: { text: "Milk" },
    });
    assert.equal(add.statusCode, 201);
    sharedItemId = add.json().id;

    const rename = await app.inject({
      method: "PATCH",
      url: `/api/lists/${sharedListId}`,
      headers: { cookie: cookieBob },
      payload: { name: "Household shop" },
    });
    assert.equal(rename.statusCode, 200);
    assert.equal(rename.json().name, "Household shop");
    assert.equal(rename.json().isOwner, false);
    assert.equal(rename.json().ownerName, "alice");

    const tick = await app.inject({
      method: "PATCH",
      url: `/api/items/${sharedItemId}`,
      headers: { cookie: cookieBob },
      payload: { checked: true },
    });
    assert.equal(tick.statusCode, 200);

    const clear = await app.inject({
      method: "DELETE",
      url: `/api/lists/${sharedListId}/items/checked`,
      headers: { cookie: cookieBob },
    });
    assert.equal(clear.statusCode, 204);

    const add2 = await app.inject({
      method: "POST",
      url: `/api/lists/${sharedListId}/items`,
      headers: { cookie: cookieBob },
      payload: { text: "Bread" },
    });
    assert.equal(add2.statusCode, 201);
    sharedItemId = add2.json().id;

    const delItem = await app.inject({
      method: "DELETE",
      url: `/api/items/${sharedItemId}`,
      headers: { cookie: cookieBob },
    });
    assert.equal(delItem.statusCode, 204);

    const delList = await app.inject({
      method: "DELETE",
      url: `/api/lists/${sharedListId}`,
      headers: { cookie: cookieBob },
    });
    assert.equal(delList.statusCode, 403);
    assert.equal(delList.json().error.code, "FORBIDDEN");

    const getMembers = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieBob },
    });
    assert.equal(getMembers.statusCode, 403);

    const putMembers = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieBob },
      payload: { userIds: [carolId] },
    });
    assert.equal(putMembers.statusCode, 403);
  });

  await it("carol still gets 404; put rejects owner and unknown ids", async () => {
    const items = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedListId}/items`,
      headers: { cookie: cookieCarol },
    });
    assert.equal(items.statusCode, 404);

    const invalidAsStranger = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieCarol },
      payload: { userIds: "not-an-array" },
    });
    assert.equal(invalidAsStranger.statusCode, 404);
    assert.equal(invalidAsStranger.json().error.code, "NOT_FOUND");

    const invalidAsMember = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieBob },
      payload: { userIds: "not-an-array" },
    });
    assert.equal(invalidAsMember.statusCode, 403);
    assert.equal(invalidAsMember.json().error.code, "FORBIDDEN");

    const ownerAsMember = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: [aliceId] },
    });
    assert.equal(ownerAsMember.statusCode, 400);
    assert.equal(ownerAsMember.json().error.code, "VALIDATION_ERROR");

    const unknown = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: ["00000000-0000-4000-8000-000000000099"] },
    });
    assert.equal(unknown.statusCode, 400);
  });

  await it("owner leave is 400; member can leave; revoke removes access", async () => {
    const ownerLeave = await app.inject({
      method: "DELETE",
      url: `/api/lists/${sharedListId}/members/me`,
      headers: { cookie: cookieAlice },
    });
    assert.equal(ownerLeave.statusCode, 400);

    const leave = await app.inject({
      method: "DELETE",
      url: `/api/lists/${sharedListId}/members/me`,
      headers: { cookie: cookieBob },
    });
    assert.equal(leave.statusCode, 204);

    const bobLists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { cookie: cookieBob },
    });
    assert.equal(bobLists.json().lists.length, 0);

    const bobItems = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedListId}/items`,
      headers: { cookie: cookieBob },
    });
    assert.equal(bobItems.statusCode, 404);

    const reshare = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: [bobId, carolId] },
    });
    assert.equal(reshare.statusCode, 200);
    assert.equal(reshare.json().members.length, 2);

    const revoke = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: [bobId] },
    });
    assert.equal(revoke.statusCode, 200);
    assert.equal(revoke.json().members.length, 1);
    assert.equal(revoke.json().members[0].userId, bobId);

    const carolGone = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedListId}/items`,
      headers: { cookie: cookieCarol },
    });
    assert.equal(carolGone.statusCode, 404);

    const clearAll = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedListId}/members`,
      headers: { cookie: cookieAlice },
      payload: { userIds: [] },
    });
    assert.equal(clearAll.statusCode, 200);
    assert.equal(clearAll.json().members.length, 0);
  });
});

describe("personal access tokens (Bearer)", async () => {
  let app: FastifyInstance;
  let dbPath: string;
  let cookie = "";
  let listId = "";

  before(async () => {
    dbPath = path.join(os.tmpdir(), `genesis-pat-${Date.now()}.db`);
    app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode: "open",
      version: "1.0.0",
    });
    await app.ready();

    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "pat@example.com", password: "password1" },
    });
    cookie = getCookie(reg)!;

    const list = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: { cookie },
      payload: { name: "Groceries" },
    });
    listId = list.json().id;
  });

  after(async () => {
    await app.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = dbPath + suffix;
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  });

  await it("token CRUD requires a session cookie (not Bearer)", async () => {
    const unauth = await app.inject({
      method: "GET",
      url: "/api/auth/tokens",
    });
    assert.equal(unauth.statusCode, 401);

    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Genesis" },
    });
    assert.equal(created.statusCode, 201);
    const body = created.json();
    assert.equal(body.name, "Genesis");
    assert.ok(body.id);
    assert.ok(typeof body.token === "string" && body.token.startsWith("gls_"));
    assert.equal(body.lastUsedAt, null);
    const plaintext = body.token as string;

    const listed = await app.inject({
      method: "GET",
      url: "/api/auth/tokens",
      headers: { cookie },
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().tokens.length, 1);
    assert.equal(listed.json().tokens[0].id, body.id);
    assert.equal(listed.json().tokens[0].token, undefined);

    const viaBearer = await app.inject({
      method: "GET",
      url: "/api/auth/tokens",
      headers: { authorization: `Bearer ${plaintext}` },
    });
    assert.equal(viaBearer.statusCode, 401);

    const createViaBearer = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { authorization: `Bearer ${plaintext}` },
      payload: { name: "Another" },
    });
    assert.equal(createViaBearer.statusCode, 401);
  });

  await it("Bearer auth works on list/item routes with the same authz as the owner", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "API" },
    });
    const token = created.json().token as string;

    const lists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(lists.statusCode, 200);
    assert.equal(lists.json().lists.length, 1);
    assert.equal(lists.json().lists[0].id, listId);

    const item = await app.inject({
      method: "POST",
      url: `/api/lists/${listId}/items`,
      headers: { authorization: `Bearer ${token}` },
      payload: { text: "Milk" },
    });
    assert.equal(item.statusCode, 201);
    assert.equal(item.json().text, "Milk");

    const items = await app.inject({
      method: "GET",
      url: `/api/lists/${listId}/items`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(items.statusCode, 200);
    assert.equal(items.json().items.length, 1);

    const meta = await app.inject({
      method: "GET",
      url: "/api/auth/tokens",
      headers: { cookie },
    });
    const row = (meta.json().tokens as Array<{ name: string; lastUsedAt: string | null }>).find(
      (t) => t.name === "API",
    );
    assert.ok(row?.lastUsedAt);

    const bad = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { authorization: "Bearer gls_not-a-real-token" },
    });
    assert.equal(bad.statusCode, 401);
  });

  await it("DELETE revokes a token", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Revoke me" },
    });
    const { id, token } = created.json() as { id: string; token: string };

    const del = await app.inject({
      method: "DELETE",
      url: `/api/auth/tokens/${id}`,
      headers: { cookie },
    });
    assert.equal(del.statusCode, 204);

    const lists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(lists.statusCode, 401);

    const missing = await app.inject({
      method: "DELETE",
      url: `/api/auth/tokens/${id}`,
      headers: { cookie },
    });
    assert.equal(missing.statusCode, 404);
  });

  await it("invalid create body is 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "" },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, "VALIDATION_ERROR");
  });

  await it("Bearer cannot use account or directory routes", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Boundary" },
    });
    const token = created.json().token as string;
    const auth = { authorization: `Bearer ${token}` };

    for (const [method, url, payload] of [
      ["GET", "/api/auth/me", undefined],
      ["PATCH", "/api/auth/me", { name: "No" }],
      [
        "POST",
        "/api/auth/change-password",
        { currentPassword: "password1", newPassword: "password2" },
      ],
      ["POST", "/api/auth/logout", undefined],
      ["GET", "/api/users", undefined],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: auth,
        payload,
      });
      assert.equal(res.statusCode, 401, `${method} ${url}`);
    }
  });

  await it("Bearer can delete lists and rewrite members", async () => {
    const bob = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "pat-bob@example.com", password: "password1" },
    });
    const bobCookie = getCookie(bob)!;
    const bobId = bob.json().id as string;

    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Members" },
    });
    const token = created.json().token as string;
    const auth = { authorization: `Bearer ${token}` };

    const shared = await app.inject({
      method: "POST",
      url: "/api/lists",
      headers: auth,
      payload: { name: "Shared via PAT" },
    });
    assert.equal(shared.statusCode, 201);
    const sharedId = shared.json().id as string;

    const members = await app.inject({
      method: "PUT",
      url: `/api/lists/${sharedId}/members`,
      headers: auth,
      payload: { userIds: [bobId] },
    });
    assert.equal(members.statusCode, 200);
    assert.equal(members.json().members.length, 1);

    const asBob = await app.inject({
      method: "GET",
      url: `/api/lists/${sharedId}/items`,
      headers: { cookie: bobCookie },
    });
    assert.equal(asBob.statusCode, 200);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/lists/${sharedId}`,
      headers: auth,
    });
    assert.equal(del.statusCode, 204);
  });

  await it("user B cannot revoke user A's token", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Alice only" },
    });
    const { id, token } = created.json() as { id: string; token: string };

    const other = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "pat-other@example.com", password: "password1" },
    });
    const otherCookie = getCookie(other)!;

    const del = await app.inject({
      method: "DELETE",
      url: `/api/auth/tokens/${id}`,
      headers: { cookie: otherCookie },
    });
    assert.equal(del.statusCode, 404);

    const lists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(lists.statusCode, 200);
  });

  await it("password change revokes existing PATs", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/tokens",
      headers: { cookie },
      payload: { name: "Will revoke" },
    });
    const token = created.json().token as string;

    const change = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie },
      payload: { currentPassword: "password1", newPassword: "password2" },
    });
    assert.equal(change.statusCode, 204);

    const lists = await app.inject({
      method: "GET",
      url: "/api/lists",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(lists.statusCode, 401);

    const listed = await app.inject({
      method: "GET",
      url: "/api/auth/tokens",
      headers: { cookie },
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(
      (listed.json().tokens as Array<{ name: string }>).some(
        (t) => t.name === "Will revoke",
      ),
      false,
    );

    // Restore password for any later tests in this suite that re-login.
    cookie = getCookie(
      await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "pat@example.com", password: "password2" },
      }),
    )!;
  });
});

describe("directory email visibility", async () => {
  await it("DIRECTORY_SHOW_EMAILS=false strips addresses but keeps the directory usable", async () => {
    const dbPath = path.join(os.tmpdir(), `genesis-directory-${Date.now()}.db`);
    const app = await buildApp({
      databasePath: dbPath,
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode: "open",
      version: "1.0.0",
      directoryShowEmails: false,
    });
    await app.ready();

    try {
      const alice = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "alice@example.com", password: "password1" },
      });
      await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: "bob@example.com", password: "password1" },
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/users",
        headers: { cookie: getCookie(alice)! },
      });
      assert.equal(res.statusCode, 200);
      const users = res.json().users as Array<{ id: string; name: string; email?: string }>;
      assert.equal(users.length, 2, "sharing still needs the full directory");
      assert.ok(
        users.every((u) => u.email === undefined),
        "no address may be returned when the operator opts out",
      );
      assert.deepEqual(users.map((u) => u.name).sort(), ["alice", "bob"]);
    } finally {
      await app.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = dbPath + suffix;
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });
});
