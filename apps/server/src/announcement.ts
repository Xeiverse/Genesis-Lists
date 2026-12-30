/** Says on the home network where Genesis Lists is, with mDNS (ADR 0009). */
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
const CHECK_TIMEOUT_MS = 3000;
/** Networks of containers, virtual machines and VPNs. Nobody at home is there. */
const NOT_AT_HOME =
  /^(docker|br-|veth|cni|flannel|cali|podman|lxc|lxd|virbr|vnet|vmnet|vboxnet|tun|tap|wg|tailscale|zt)/i;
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

/** Announces one address until it is stopped. */
export class Announcer {
  private readonly mdns: MulticastDNS;
  private again: NodeJS.Timeout | undefined;

  constructor(
    readonly what: Announced,
    private readonly home: HomeAddress,
    onError: (error: Error) => void,
    mdns?: MulticastDNS,
  ) {
    // Bound to all, because one that is bound to its own address hears no questions.
    this.mdns = mdns ?? makeMdns({ interface: home.address, bind: "0.0.0.0" });
    this.mdns.on("error", onError);
    this.mdns.on("warning", () => {
      // Somebody sent something that is not DNS, or the network card is gone.
    });
    this.mdns.on("query", (query, from) => this.reply(query, from));
    this.mdns.on("ready", () => {
      this.say();
      // The first can get lost.
      this.again = setTimeout(() => this.say(), 1000);
    });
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
