/** Says on the home network where Genesis Lists is, with mDNS (ADR 0009). */
import { createSocket, type Socket } from "node:dgram";
import os from "node:os";
import makeMdns, { type MulticastDNS } from "multicast-dns";
import type { Answer, Packet } from "dns-packet";

export const SERVICE_TYPE = "_genesis-lists._tcp.local";
const ALL_TYPES = "_services._dns-sd._udp.local";
/** How long others remember it, in case it stops without a goodbye. */
const TTL_SECONDS = 120;
/** A program that does not keep listening gets answers for less long (RFC 6762, 6.7). */
const SHORT_TTL_SECONDS = 10;
const MDNS_PORT = 5353;
const MDNS_GROUP = "224.0.0.251";
const CHECK_TIMEOUT_MS = 3000;
/** How long others have to say that they announce the same one. */
const OTHERS_MS = 1500;
/**
 * Networks of containers, virtual machines and VPNs. Nobody at home is there. Docker's own
 * have a number in their name: `br-lan` is somebody's home.
 */
const NOT_AT_HOME =
  /^(docker|br-[0-9a-f]{12}$|veth|cni|flannel|cali|podman|lxc|lxd|virbr|vnet|vmnet|vboxnet|tun|tap|wg|tailscale|zt)/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An address of this computer at home, with its network. */
export type HomeAddress = { address: string; netmask: string };

function toNumber(ip: string): number {
  return ip.split(".").reduce((all, part) => all * 256 + Number(part), 0);
}

function isPrivate(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function homeAddresses(
  networks: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): HomeAddress[] {
  return Object.entries(networks)
    .filter(([name]) => !NOT_AT_HOME.test(name))
    .flatMap(([, all]) => all ?? [])
    .filter((one) => one.family === "IPv4" && !one.internal && isPrivate(one.address))
    // Between two computers only, such as a VPN.
    .filter((one) => one.netmask !== "255.255.255.255")
    .map(({ address, netmask }) => ({ address, netmask }));
}

/** Whether both are in the same network, so that they can reach each other. */
export function isNear(home: HomeAddress, other: string): boolean {
  const mask = toNumber(home.netmask);
  // `>>> 0`, because the operators of bits give negative numbers.
  return (toNumber(home.address) & mask) >>> 0 === (toNumber(other) & mask) >>> 0;
}

/** The id of the Genesis Lists that answers there, or `undefined` if none does. */
export async function whoAnswers(address: string, port: number): Promise<string | undefined> {
  try {
    const answer = await fetch(`http://${address}:${port}/api/auth/config`, {
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!answer.ok) return undefined;
    const config = (await answer.json()) as { app?: unknown; instanceId?: unknown } | null;
    const id = config?.instanceId;
    const isIt = config?.app === "genesis-lists" && typeof id === "string" && UUID.test(id);
    return isIt ? id : undefined;
  } catch {
    return undefined;
  }
}

/** What is said about one address. */
export type Announced = { id: string; port: number; address: string };

type Records = { pointer: Answer; others: Answer[] };

function records({ id, port, address }: Announced, ttl: number): Records {
  const name = `Genesis-Lists-${id.slice(0, 8)}`;
  const instance = `${name}.${SERVICE_TYPE}`;
  const host = `${name.toLowerCase()}.local`;
  return {
    pointer: { name: SERVICE_TYPE, type: "PTR", ttl, data: instance },
    others: [
      { name: instance, type: "SRV", ttl, data: { port, target: host, priority: 0, weight: 0 } },
      { name: instance, type: "TXT", ttl, data: [`id=${id}`] },
      // Never said to replace others: this computer may have two addresses at home.
      { name: host, type: "A", ttl, data: address },
    ],
  };
}

/** Everything, to be sent without being asked. With `ttl` 0 it is a goodbye. */
export function announcement(what: Announced, ttl = TTL_SECONDS): Answer[] {
  const { pointer, others } = records(what, ttl);
  return [pointer, ...others];
}

/** What to answer, or `undefined` if somebody else is asked, or the answer is known. */
export function answer(
  what: Announced,
  // Its types do not know the question for everything, `ANY`.
  query: { questions?: { name: string; type: string }[]; answers?: Answer[] },
  ttl = TTL_SECONDS,
): { answers: Answer[]; additionals: Answer[] } | undefined {
  const { pointer, others } = records(what, ttl);
  const all = [pointer, ...others];
  const isSame = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
  const answers = new Set<Answer>();
  for (const { name, type } of query.questions ?? []) {
    if (isSame(name, ALL_TYPES) && (type === "PTR" || type === "ANY")) {
      answers.add({ name: ALL_TYPES, type: "PTR", ttl, data: SERVICE_TYPE });
    }
    for (const one of all) {
      if (isSame(name, one.name) && (type === one.type || type === "ANY")) answers.add(one);
    }
  }
  const isKnown = (query.answers ?? []).some(
    (one) =>
      one.type === "PTR" &&
      isSame(one.name, SERVICE_TYPE) &&
      isSame(String(one.data), String((pointer as { data: unknown }).data)) &&
      (one.ttl ?? 0) >= TTL_SECONDS / 2,
  );
  if (isKnown) answers.delete(pointer);
  if (answers.size === 0) return undefined;
  const more = answers.has(pointer) ? others.filter((one) => !answers.has(one)) : [];
  return { answers: [...answers], additionals: more };
}

/** Where a response says that this same Genesis Lists is, other than here. */
export function elsewhere(
  what: Announced,
  response: { answers?: Answer[]; additionals?: Answer[] },
  own: string[],
): { address: string; port: number }[] {
  const all = [...(response.answers ?? []), ...(response.additionals ?? [])];
  const [service, , host] = records(what, TTL_SECONDS).others;
  const isOf = (one: Answer, other: Answer) => one.name.toLowerCase() === other.name.toLowerCase();
  // One with `ttl` 0 is a goodbye.
  const ports = all.flatMap((one) =>
    one.type === "SRV" && one.ttl !== 0 && isOf(one, service) ? [one.data.port] : [],
  );
  const addresses = all.flatMap((one) =>
    one.type === "A" && one.ttl !== 0 && isOf(one, host) ? [one.data] : [],
  );
  return addresses
    .flatMap((address) => ports.map((port) => ({ address, port: port ?? 0 })))
    .filter(({ address, port }) => !own.includes(address) || port !== what.port);
}

/**
 * Where the same Genesis Lists is announced already, so that this one is a copy of its
 * database. It must really answer there: an announcement can be old, or somebody's joke.
 */
export async function findOriginal(
  what: Announced,
  home: HomeAddress,
  mdns: MulticastDNS = makeMdns({ interface: home.address, bind: "0.0.0.0" }),
  waitMs = OTHERS_MS,
): Promise<{ address: string; port: number } | undefined> {
  const own = Object.values(os.networkInterfaces()).flatMap((all) =>
    (all ?? []).map((one) => one.address),
  );
  const heard = new Map<string, { address: string; port: number }>();
  const ask = () => mdns.query({ questions: [{ name: SERVICE_TYPE, type: "PTR" }] });
  // Without a socket nobody is heard. The Announcer then says what is wrong.
  mdns.on("error", () => {});
  mdns.on("warning", () => {});
  mdns.on("response", (response) => {
    for (const one of elsewhere(what, response, own)) heard.set(`${one.address}:${one.port}`, one);
  });
  ask();
  // The first can get lost.
  const again = setTimeout(ask, waitMs / 2);
  await new Promise((done) => setTimeout(done, waitMs));
  clearTimeout(again);
  await new Promise<void>((done) => mdns.destroy(() => done()));
  const found = await Promise.all(
    [...heard.values()].map(async (one) =>
      (await whoAnswers(one.address, one.port)) === what.id ? one : undefined,
    ),
  );
  return found.find((one) => one !== undefined);
}

/** Announces one address until it is stopped. */
export class Announcer {
  private readonly mdns: MulticastDNS;
  private again: NodeJS.Timeout | undefined;
  private isReady = false;

  constructor(
    readonly what: Announced,
    private readonly home: HomeAddress,
    onError: (error: Error) => void,
    private readonly socket: Socket = createSocket({ type: "udp4", reuseAddr: true }),
    mdns?: MulticastDNS,
  ) {
    // Bound to all, because one that is bound to its own address hears no questions.
    this.mdns = mdns ?? makeMdns({ interface: home.address, bind: "0.0.0.0", socket });
    this.mdns.on("error", onError);
    this.mdns.on("warning", () => {
      // Somebody sent something that is not DNS, or the network card is gone.
    });
    this.mdns.on("query", (query, from) => this.reply(query, from));
    this.mdns.on("ready", () => {
      this.isReady = true;
      this.say();
      // The first can get lost.
      this.again = setTimeout(() => this.say(), 1000);
    });
  }

  /**
   * Whether its address is now on another network card, or on the same one that was gone.
   * Then it hears and says nothing any more. Joining again only works on such a card.
   */
  hasLostItsCard(): boolean {
    if (!this.isReady) return false;
    try {
      this.socket.addMembership(MDNS_GROUP, this.home.address);
      return true;
    } catch {
      return false;
    }
  }

  private say() {
    this.mdns.respond({ answers: announcement(this.what) });
  }

  private reply(query: Packet, from: { address: string; port: number }) {
    // It also hears what comes in through the other network cards.
    if (!isNear(this.home, from.address)) return;
    if (from.port === MDNS_PORT) {
      const found = answer(this.what, query);
      if (found) this.mdns.respond(found);
      return;
    }
    // Asked by a simple program, which only hears what is sent to itself.
    const found = answer(this.what, query, SHORT_TTL_SECONDS);
    if (found) {
      const { id, questions } = query;
      this.mdns.respond({ ...found, id, questions }, from);
    }
  }

  async stop() {
    clearTimeout(this.again);
    const goodbye = { answers: announcement(this.what, 0) };
    await new Promise<void>((done) => this.mdns.respond(goodbye, () => done()));
    await new Promise<void>((done) => this.mdns.destroy(() => done()));
  }
}
