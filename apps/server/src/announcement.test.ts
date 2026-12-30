import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import http from "node:http";
import type { Socket } from "node:dgram";
import type { AddressInfo } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, it } from "node:test";
import type { MulticastDNS } from "multicast-dns";
import {
  announcement,
  Announcer,
  answer,
  elsewhere,
  findOriginal,
  homeAddresses,
  isNear,
  SERVICE_TYPE,
  whoAnswers,
} from "./announcement.js";

const ID = "3f0c1c5e-2b7e-4a53-9a55-0d5c8f0c7a11";
const WHAT = { id: ID, port: 3000, address: "192.168.1.20" };
const HOME = { address: "192.168.1.20", netmask: "255.255.255.0" };
const NAME = `Genesis-Lists-3f0c1c5e.${SERVICE_TYPE}`;

function card(address: string, more: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo[] {
  const one = { address, netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false };
  return [{ ...one, cidr: null, ...more } as NetworkInterfaceInfo];
}

describe("homeAddresses", () => {
  it("leaves out everything where nobody at home is", () => {
    const found = homeAddresses({
      lo: card("127.0.0.1", { internal: true }),
      eth0: card("192.168.1.20"),
      br0: card("10.0.0.5"),
      docker0: card("172.17.0.1"),
      "br-1a2b3c4d5e6f": card("172.18.0.1"),
      "br-lan": card("192.168.2.1"),
      wg0: card("10.8.0.2"),
      ppp0: card("10.9.0.2", { netmask: "255.255.255.255" }),
      eth1: card("203.0.113.7"),
      wlan0: card("fe80::1", { family: "IPv6" }),
    });
    assert.deepEqual(
      found.map((one) => one.address),
      ["192.168.1.20", "10.0.0.5", "192.168.2.1"],
    );
  });

  it("knows what is in the same network", () => {
    assert.equal(isNear(HOME, "192.168.1.77"), true);
    assert.equal(isNear(HOME, "192.168.2.77"), false);
    assert.equal(isNear({ address: "192.168.68.1", netmask: "255.255.252.0" }, "192.168.71.9"), true);
  });
});

describe("announcement", () => {
  it("says where it is and which one, and nothing else", () => {
    assert.deepEqual(announcement(WHAT), [
      { name: SERVICE_TYPE, type: "PTR", ttl: 120, data: NAME },
      {
        name: NAME,
        type: "SRV",
        ttl: 120,
        data: { port: 3000, target: "genesis-lists-3f0c1c5e.local", priority: 0, weight: 0 },
      },
      { name: NAME, type: "TXT", ttl: 120, data: [`id=${ID}`] },
      { name: "genesis-lists-3f0c1c5e.local", type: "A", ttl: 120, data: "192.168.1.20" },
    ]);
    assert.ok(announcement(WHAT, 0).every((one) => "ttl" in one && one.ttl === 0));
  });

  it("answers what it is asked", () => {
    const kinds = (name: string, type: "PTR" | "A" | "SRV" | "ANY" | "AAAA") => {
      const found = answer(WHAT, { questions: [{ name, type }] });
      return found && [found.answers, found.additionals].map((all) => all?.map((one) => one.type));
    };
    assert.deepEqual(kinds(SERVICE_TYPE.toUpperCase(), "PTR"), [["PTR"], ["SRV", "TXT", "A"]]);
    assert.deepEqual(kinds("genesis-lists-3f0c1c5e.local", "A"), [["A"], []]);
    assert.deepEqual(kinds(NAME, "ANY"), [["SRV", "TXT"], []]);
    assert.deepEqual(kinds("_services._dns-sd._udp.local", "PTR"), [["PTR"], []]);
    assert.equal(kinds("_home-assistant._tcp.local", "PTR"), undefined);
    assert.equal(kinds("genesis-lists-3f0c1c5e.local", "AAAA"), undefined);
  });

  it("does not repeat what somebody knows", () => {
    const questions = [{ name: SERVICE_TYPE, type: "PTR" as const }];
    const known = (ttl: number, data = NAME) => [
      { name: SERVICE_TYPE, type: "PTR" as const, ttl, data },
    ];
    assert.equal(answer(WHAT, { questions, answers: known(100) }), undefined);
    assert.ok(answer(WHAT, { questions, answers: known(20) }));
    assert.ok(answer(WHAT, { questions, answers: known(100, `Other.${SERVICE_TYPE}`) }));
  });
});

class FakeMdns extends EventEmitter {
  sent: { what: Record<string, unknown>; to?: { address: string; port: number } }[] = [];
  isGone = false;
  asked = 0;

  respond(what: Record<string, unknown>, to?: unknown, done?: () => void) {
    if (typeof to === "function") {
      (to as () => void)();
      this.sent.push({ what });
      return;
    }
    this.sent.push({ what, to: to as { address: string; port: number } | undefined });
    done?.();
  }

  query() {
    this.asked += 1;
  }

  destroy(done: () => void) {
    this.isGone = true;
    done();
  }
}

/** A card that it has joined already refuses to be joined again. */
function newAnnouncer(mdns: FakeMdns, card = { isNew: false }) {
  const addMembership = () => {
    if (!card.isNew) throw new Error("addMembership EADDRINUSE");
  };
  const socket = { addMembership } as unknown as Socket;
  return new Announcer(WHAT, HOME, assert.fail, socket, mdns as unknown as MulticastDNS);
}

describe("Announcer", () => {
  it("notices that its network card was gone", async () => {
    const card = { isNew: true };
    const mdns = new FakeMdns();
    const announcer = newAnnouncer(mdns, card);
    assert.equal(announcer.hasLostItsCard(), false, "not before it is ready");
    card.isNew = false;
    mdns.emit("ready");
    assert.equal(announcer.hasLostItsCard(), false);
    card.isNew = true;
    assert.equal(announcer.hasLostItsCard(), true);
    await announcer.stop();
  });

  it("announces, answers neighbours, and says goodbye", async () => {
    const mdns = new FakeMdns();
    const announcer = newAnnouncer(mdns);
    mdns.emit("ready");
    assert.deepEqual(mdns.sent.splice(0), [{ what: { answers: announcement(WHAT) }, to: undefined }]);

    const query = { id: 7, questions: [{ name: SERVICE_TYPE, type: "PTR" }] };
    mdns.emit("query", query, { address: "172.17.0.3", port: 5353 });
    assert.equal(mdns.sent.length, 0);

    mdns.emit("query", query, { address: "192.168.1.9", port: 5353 });
    const [toAll] = mdns.sent.splice(0);
    assert.equal(toAll.to, undefined);

    mdns.emit("query", query, { address: "192.168.1.9", port: 40000 });
    const [toOne] = mdns.sent.splice(0);
    assert.deepEqual([toOne.to?.address, toOne.to?.port], ["192.168.1.9", 40000]);
    assert.equal(toOne.what.id, 7);
    assert.deepEqual(toOne.what.questions, query.questions);

    await announcer.stop();
    assert.deepEqual(mdns.sent, [{ what: { answers: announcement(WHAT, 0) } }]);
    assert.equal(mdns.isGone, true);
  });
});

describe("whoAnswers", () => {
  it("only knows a Genesis Lists with an id", async () => {
    let status = 200;
    let says: unknown = { app: "genesis-lists", instanceId: ID };
    const server = http.createServer((_request, response) => {
      response.writeHead(status, status === 302 ? { location: "/elsewhere" } : {});
      response.end(typeof says === "string" ? says : JSON.stringify(says));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const ask = () => whoAnswers("127.0.0.1", port);
    assert.equal(await ask(), ID);
    for (const other of [
      { app: "genesis-lists" },
      { app: "another", instanceId: ID },
      { app: "genesis-lists", instanceId: "not an id" },
      "<html>",
      "null",
    ]) {
      says = other;
      assert.equal(await ask(), undefined);
    }
    says = { app: "genesis-lists", instanceId: ID };
    status = 302;
    assert.equal(await ask(), undefined);
    await new Promise((done) => server.close(done));
    assert.equal(await ask(), undefined);
  });
});

describe("a copy of the same database", () => {
  const own = ["127.0.0.1", "192.168.1.20", "192.168.1.21"];
  const said = (more: Partial<typeof WHAT>, ttl?: number) => ({
    answers: announcement({ ...WHAT, ...more }, ttl),
  });

  it("knows its original from itself and from others", () => {
    assert.deepEqual(elsewhere(WHAT, said({ address: "192.168.1.50", port: 3001 }), own), [
      { address: "192.168.1.50", port: 3001 },
    ]);
    // On the same computer.
    assert.deepEqual(elsewhere(WHAT, said({ port: 3100 }), own), [
      { address: "192.168.1.20", port: 3100 },
    ]);
    assert.deepEqual(elsewhere(WHAT, said({ address: "192.168.1.21" }), own), []);
    assert.deepEqual(elsewhere(WHAT, said({ address: "192.168.1.50" }, 0), own), []);
    const id = "aaaaaaaa-2b7e-4a53-9a55-0d5c8f0c7a11";
    assert.deepEqual(elsewhere(WHAT, said({ id, address: "192.168.1.50" }), own), []);
    assert.deepEqual(elsewhere(WHAT, {}, own), []);
  });

  it("only counts an original that answers", async () => {
    let id = ID;
    const server = http.createServer((_request, response) => {
      response.end(JSON.stringify({ app: "genesis-lists", instanceId: id }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const look = async () => {
      const mdns = new FakeMdns();
      const found = findOriginal(WHAT, HOME, mdns as unknown as MulticastDNS, 20);
      mdns.emit("response", said({ address: "127.0.0.1", port }));
      const original = await found;
      assert.equal(mdns.isGone, true);
      assert.equal(mdns.asked, 2);
      return original;
    };
    assert.deepEqual(await look(), { address: "127.0.0.1", port });
    // The first eight characters are the same, so its name is too.
    id = "3f0c1c5e-0000-4000-8000-000000000000";
    assert.equal(await look(), undefined);
    await new Promise((done) => server.close(done));
    assert.equal(await look(), undefined);
  });
});
