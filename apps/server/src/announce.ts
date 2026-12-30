/**
 * Announces Genesis Lists at home (ADR 0009). A program of its own, because it needs the
 * network of the host, and Genesis Lists itself does not.
 */
import {
  Announcer,
  findOriginal,
  homeAddresses,
  whoAnswers,
  type HomeAddress,
} from "./announcement.js";
import { resolvePort } from "./util.js";

const LOOK_AGAIN_MS = 30_000;
/** Genesis Lists may just be starting. */
const LOOK_SOON_MS = 5_000;
/** So long that it is no longer just starting. */
const MANY_MISSES = 4;

const port = resolvePort(process.env.ANNOUNCE_PORT);
const announcers = new Map<string, Announcer>();
/**
 * Where the original of a copy is, by id. Kept until this program restarts: otherwise the
 * copy would take its place whenever the original is away for a moment.
 */
const originals = new Map<string, string>();
let said = "";
let misses = 0;
let isStopping = false;

function log(message: string) {
  if (message !== said) console.log(message);
  said = message;
}

async function look() {
  const homes = homeAddresses();
  const found = await Promise.all(
    homes.map(async (home) => ({ home, id: await whoAnswers(home.address, port) })),
  );
  if (isStopping) return;
  const now = new Map<string, { home: HomeAddress; id: string }>(
    found.flatMap(({ home, id }) => (id ? [[`${home.address} ${id}`, { home, id }] as const] : [])),
  );
  await Promise.all(
    [...now].map(async ([key, { home, id }]) => {
      if (announcers.has(key) || originals.has(id)) return;
      const original = await findOriginal({ id, port, address: home.address }, home);
      if (original) originals.set(id, `http://${original.address}:${original.port}`);
    }),
  );
  if (isStopping) return;
  const copyOf = [...now.values()].map(({ id }) => originals.get(id)).find(Boolean);
  for (const [key, { id }] of now) {
    if (originals.has(id)) now.delete(key);
  }
  for (const [key, announcer] of announcers) {
    if (now.has(key) && !announcer.hasLostItsCard()) continue;
    announcers.delete(key);
    await announcer.stop();
  }
  for (const [key, { home, id }] of now) {
    if (announcers.has(key)) continue;
    const what = { id, port, address: home.address };
    const onError = (error: Error) => {
      console.error(`Cannot announce Genesis Lists: ${error.message}`);
      process.exit(1);
    };
    announcers.set(key, new Announcer(what, home, onError));
  }
  misses = now.size > 0 || copyOf ? 0 : misses + 1;
  if (now.size > 0) {
    const all = [...now.values()].map(({ home }) => `http://${home.address}:${port}`);
    log(`Announcing Genesis Lists at home: ${all.join(", ")}`);
  } else if (copyOf) {
    log(
      `This is a copy of the Genesis Lists at ${copyOf}, so it is not announced. ` +
        "If the other one is gone for good, restart this service.",
    );
  } else if (homes.length === 0) {
    log("This computer has no address at home, so there is nothing to announce.");
  } else if (misses >= MANY_MISSES) {
    const all = homes.map(({ address }) => address).join(", ");
    log(
      `Genesis Lists does not answer on port ${port} of ${all}, so it is not announced. ` +
        "The port must be open at home, not only to this computer, and ANNOUNCE_PORT must be that port.",
    );
  }
}

async function stop() {
  if (isStopping) return;
  isStopping = true;
  await Promise.all([...announcers.values()].map((one) => one.stop()));
  process.exit(0);
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);

while (!isStopping) {
  await look();
  const rest = announcers.size > 0 ? LOOK_AGAIN_MS : LOOK_SOON_MS;
  await new Promise((done) => setTimeout(done, rest));
}
