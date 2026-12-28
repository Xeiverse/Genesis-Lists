import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { isHomeReturnAddress } from "@genesis-lists/shared";
import { buildApp } from "./app.js";

const BACK = "http://192.168.1.10:8002/back";

describe("connections", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-connections-"));
  let app: FastifyInstance;
  let alice = "";
  let bob = "";

  async function ask(
    method: InjectOptions["method"],
    url: string,
    as?: string,
    payload?: object,
    more: Record<string, string> = {},
  ) {
    const who: Record<string, string> = !as
      ? {}
      : as.startsWith("glc_")
        ? { authorization: `Bearer ${as}` }
        : { cookie: as };
    return app.inject({ method, url, headers: { ...who, ...more }, payload });
  }

  async function register(email: string) {
    const res = await ask("POST", "/api/auth/register", undefined, {
      email,
      password: "password1",
    });
    return String(res.headers["set-cookie"]).split(";")[0];
  }

  function proof() {
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    return { codeVerifier, codeChallenge };
  }

  async function allow(as: string) {
    const { codeVerifier, codeChallenge } = proof();
    const res = await ask("POST", "/api/auth/connections", as, {
      name: "Genesis",
      redirectUri: BACK,
      codeChallenge,
    });
    assert.equal(res.statusCode, 201);
    return { code: res.json().code as string, codeVerifier, redirectUri: BACK };
  }

  async function connect(as: string): Promise<string> {
    const res = await ask("POST", "/api/connections/token", undefined, await allow(as));
    assert.equal(res.statusCode, 201);
    assert.match(res.json().key, /^glc_/);
    return res.json().key;
  }

  before(async () => {
    const staticDir = path.join(dir, "web");
    fs.mkdirSync(staticDir);
    fs.writeFileSync(path.join(staticDir, "index.html"), "<p>app</p>");
    app = await buildApp({
      databasePath: path.join(dir, "test.db"),
      sessionSecret: "test-secret",
      cookieSecure: false,
      registrationMode: "open",
      staticDir,
    });
    alice = await register("alice@example.com");
    bob = await register("bob@example.com");
  });

  after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true });
  });

  await it("goes back only to a computer at home", () => {
    for (const good of [BACK, "http://10.0.0.5:8002/back", "http://172.31.0.1/back", "http://127.0.0.1:8002/back"]) {
      assert.equal(isHomeReturnAddress(good), true, good);
    }
    for (const bad of [
      "https://192.168.1.10:8002/back",
      "http://example.com/back",
      "http://8.8.8.8/back",
      "http://172.32.0.1/back",
      "http://192.168.1.10.example.com/back",
      "http://192.168.1.10@example.com/back",
      "http://a:b@192.168.1.10/back",
      "http://192.168.1.10:8002/other",
      "http://192.168.1.10:8002/back?next=x",
      "http://192.168.1.10:8002/back#x",
      "javascript:alert(1)",
      "",
    ]) {
      assert.equal(isHomeReturnAddress(bad), false, bad);
    }
  });

  await it("only a signed-in person can allow it, on the page itself", async () => {
    const asked = { name: "Genesis", redirectUri: BACK, codeChallenge: proof().codeChallenge };
    const url = "/api/auth/connections";
    assert.equal((await ask("POST", url, undefined, asked)).statusCode, 401);
    const key = await connect(alice);
    assert.equal((await ask("POST", url, key, asked)).statusCode, 403);
    for (const from of ["cross-site", "same-site", "none"]) {
      const res = await ask("POST", url, alice, asked, { "sec-fetch-site": from });
      assert.equal(res.statusCode, 403, from);
    }
    const res = await ask("POST", url, alice, asked, { "sec-fetch-site": "same-origin" });
    assert.equal(res.statusCode, 201);
    for (const wrong of [
      { ...asked, redirectUri: "https://example.com/back" },
      { ...asked, codeChallenge: "short" },
      { ...asked, name: "" },
    ]) {
      assert.equal((await ask("POST", url, alice, wrong)).statusCode, 400);
    }
  });

  await it("a code works once, and only with its proof and address", async () => {
    const good = await allow(alice);
    const url = "/api/connections/token";
    assert.equal((await ask("POST", url, undefined, good)).statusCode, 201);
    assert.equal((await ask("POST", url, undefined, good)).statusCode, 400);

    for (const change of [
      { codeVerifier: proof().codeVerifier },
      { redirectUri: "http://192.168.1.11:8002/back" },
    ]) {
      const asked = await allow(alice);
      assert.equal((await ask("POST", url, undefined, { ...asked, ...change })).statusCode, 400);
      // A wrong try uses it up.
      assert.equal((await ask("POST", url, undefined, asked)).statusCode, 400);
    }
  });

  await it("a code is too old after five minutes", async (t) => {
    const asked = await allow(alice);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * 60 * 1000 + 1 });
    const res = await ask("POST", "/api/connections/token", undefined, asked);
    t.mock.timers.reset();
    assert.equal(res.statusCode, 400);
  });

  await it("its keys work with lists and nothing else", async () => {
    const main = await connect(alice);
    const made = await ask("POST", "/api/connection/keys", main, { name: "Genesis: Kitchen" });
    assert.equal(made.statusCode, 201);
    for (const key of [main, made.json().key as string]) {
      const list = (await ask("POST", "/api/lists", key, { name: "Shopping" })).json();
      const item = await ask("POST", `/api/lists/${list.id}/items`, key, { text: "milk" });
      assert.equal(item.statusCode, 201);
      const itemUrl = `/api/items/${item.json().id}`;
      assert.equal((await ask("PATCH", itemUrl, key, { checked: true })).statusCode, 200);
      assert.equal((await ask("DELETE", `/api/lists/${list.id}/items/checked`, key)).statusCode, 204);
      const items = await ask("GET", `/api/lists/${list.id}/items`, key);
      assert.deepEqual(items.json(), { items: [] });
      assert.ok((await ask("GET", "/api/lists", key)).json().lists.length > 0);

      const forbidden: Array<[InjectOptions["method"], string, object?]> = [
        ["DELETE", `/api/lists/${list.id}`],
        ["PATCH", `/api/lists/${list.id}`, { name: "Mine" }],
        ["GET", `/api/lists/${list.id}/members`],
        ["PUT", `/api/lists/${list.id}/members`, { userIds: [] }],
        ["GET", "/api/users"],
        ["GET", "/api/auth/me"],
        ["PATCH", "/api/auth/me", { name: "Mallory" }],
        ["GET", "/api/auth/tokens"],
        ["POST", "/api/auth/tokens", { name: "x" }],
        ["GET", "/api/auth/connections"],
      ];
      for (const [method, url, body] of forbidden) {
        assert.equal((await ask(method, url, key, body)).statusCode, 403, `${method} ${url}`);
      }
      assert.equal((await ask("GET", "/api/lists", alice)).json().lists.at(-1).name, "Shopping");
    }
  });

  await it("only its own key can make, see and delete keys", async () => {
    const main = await connect(alice);
    const made = (await ask("POST", "/api/connection/keys", main, { name: "Genesis: Kitchen" })).json();
    for (const [method, url] of [
      ["GET", "/api/connection"],
      ["DELETE", "/api/connection"],
      ["POST", "/api/connection/keys"],
      ["DELETE", `/api/connection/keys/${made.id}`],
    ] as Array<[InjectOptions["method"], string]>) {
      assert.equal((await ask(method, url, made.key)).statusCode, 403, `${method} ${url}`);
      assert.equal((await ask(method, url)).statusCode, 401, `${method} ${url}`);
      assert.equal((await ask(method, url, alice)).statusCode, 401, `${method} ${url}`);
    }
    const seen = (await ask("GET", "/api/connection", main)).json();
    assert.equal(seen.userName, "alice");
    assert.deepEqual(seen.keys, [{ id: made.id, name: "Genesis: Kitchen" }]);
    assert.equal(JSON.stringify(seen).includes("glc_"), false);

    // One connection cannot touch the keys of another.
    const other = await connect(bob);
    const url = `/api/connection/keys/${made.id}`;
    assert.equal((await ask("DELETE", url, other)).statusCode, 404);
    assert.equal((await ask("DELETE", url, main)).statusCode, 204);
    assert.equal((await ask("DELETE", url, main)).statusCode, 404);
    assert.equal((await ask("GET", "/api/lists", made.key)).statusCode, 401);
    assert.equal((await ask("GET", "/api/lists", main)).statusCode, 200);
  });

  await it("ending it ends all of its keys, and no others", async () => {
    const [first, second] = [await connect(bob), await connect(bob)];
    const made = (await ask("POST", "/api/connection/keys", first, { name: "Kitchen" })).json();
    assert.equal((await ask("DELETE", "/api/connection", first)).statusCode, 204);
    for (const key of [first, made.key]) {
      assert.equal((await ask("GET", "/api/lists", key)).statusCode, 401);
    }
    assert.equal((await ask("GET", "/api/lists", second)).statusCode, 200);

    // The person can do the same in Settings, but only with their own.
    const { id } = (await ask("GET", "/api/connection", second)).json();
    const shown = (await ask("GET", "/api/auth/connections", bob)).json().connections;
    assert.ok(shown.some((c: { id: string; name: string }) => c.id === id && c.name === "Genesis"));
    const url = `/api/auth/connections/${id}`;
    assert.equal((await ask("DELETE", url, alice)).statusCode, 404);
    assert.equal((await ask("DELETE", url, bob)).statusCode, 204);
    assert.equal((await ask("GET", "/api/lists", second)).statusCode, 401);
  });

  await it("changing the password ends them, and codes that wait", async () => {
    const carol = await register("carol@example.com");
    const key = await connect(carol);
    const waiting = await allow(carol);
    const change = await ask("POST", "/api/auth/change-password", carol, {
      currentPassword: "password1",
      newPassword: "password2",
    });
    assert.equal(change.statusCode, 204);
    assert.equal((await ask("GET", "/api/lists", key)).statusCode, 401);
    const late = await ask("POST", "/api/connections/token", undefined, waiting);
    assert.equal(late.statusCode, 400);
  });

  await it("the page cannot be put inside another one", async () => {
    // All of them show it.
    for (const path of ["/connect", "/connect/", "/CONNECT", "/%63onnect", "//connect"]) {
      const page = await ask("GET", `${path}?name=Genesis`);
      assert.equal(page.statusCode, 200, path);
      assert.equal(page.headers["x-frame-options"], "DENY", path);
      assert.equal(page.headers["content-security-policy"], "frame-ancestors 'none'", path);
    }
    assert.equal((await ask("GET", "/settings")).headers["x-frame-options"], undefined);
  });
});
