/**
 * Which web addresses SideTracks will fetch, play or show. Podcast feeds are written by
 * strangers, and Decky's fetchNoCors proxy and Steam's browser both make requests from the
 * Deck itself, so a hostile feed could otherwise point them at the user's router or other
 * services on the home network.
 *
 * `allowedUrl` rejects such addresses when they are written out (IP literals, localhost,
 * .local names, single-label names). `checkDestination` also asks the backend where a host
 * name really leads (main.py `check_host`). Limits: Decky's proxy follows redirects and
 * resolves names again on its own, which the plugin can't see; see
 * docs/DECKY_PLATFORM_NOTES.md.
 */
import { callable } from "@decky/api";

export class BlockedUrlError extends Error {}

/** Longer addresses aren't real, and a huge one would overload Decky's connection (see feed.ts). */
export const MAX_URL_CHARS = 4096;
const MAX_HOST_CHARS = 253; // DNS's own limit

const LOCAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".lan",
  ".home",
  ".home.arpa",
  ".internal",
  ".intranet",
  ".corp",
  ".private",
];

/** IPv4 ranges that never belong to the public internet; main.py has the same list. */
const NON_PUBLIC_V4: [number, number, number, number, number][] = [
  [0, 0, 0, 0, 8],
  [10, 0, 0, 0, 8],
  [100, 64, 0, 0, 10],
  [127, 0, 0, 0, 8],
  [169, 254, 0, 0, 16],
  [172, 16, 0, 0, 12],
  [192, 0, 0, 0, 24],
  [192, 0, 2, 0, 24],
  [192, 168, 0, 0, 16],
  [198, 18, 0, 0, 15],
  [198, 51, 100, 0, 24],
  [203, 0, 113, 0, 24],
  [224, 0, 0, 0, 3],
];

const v4 = (a: number, b: number, c: number, d: number) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

function publicV4(host: string): boolean {
  const [a, b, c, d] = host.split(".").map(Number);
  const n = v4(a, b, c, d);
  return !NON_PUBLIC_V4.some(([w, x, y, z, bits]) => n >>> (32 - bits) === v4(w, x, y, z) >>> (32 - bits));
}

/** Only global unicast (2000::/3), and not the ranges that wrap an IPv4 address or are documentation. */
function publicV6(host: string): boolean {
  const first = host.split(":")[0];
  if (!first) return false; // ::, ::1, ::ffff:…
  const word = parseInt(first, 16);
  if ((word & 0xe000) !== 0x2000 || word === 0x2002) return false;
  return !(word === 0x2001 && /^2001:(0:|:|db8:)/.test(host)); // Teredo, documentation
}

/** Rejects an address that names a local or private destination outright. Returns it normalized. */
export function allowedUrl(raw: string): URL {
  if (raw.length > MAX_URL_CHARS) throw new BlockedUrlError("This web address is too long.");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedUrlError(`Not a web address: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BlockedUrlError(`Unsupported address: ${raw}`);
  if (u.username || u.password) throw new BlockedUrlError("Addresses with a user name or password aren't allowed");
  // The URL parser already turns 2130706433, 0x7f.1 and similar into dotted IPv4.
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.length > MAX_HOST_CHARS) throw new BlockedUrlError("This web address has no valid host.");
  const local = `${host} is on your local network, so SideTracks won't open it.`;
  if (host.startsWith("[")) {
    if (!publicV6(host.slice(1, -1))) throw new BlockedUrlError(local);
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (!publicV4(host)) throw new BlockedUrlError(local);
  } else if (!host.includes(".") || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new BlockedUrlError(local);
  }
  return u;
}

/** For artwork shown as a CSS background: the normalized address, or "" if it isn't allowed. */
export function safeImageUrl(raw?: string): string {
  if (!raw) return "";
  try {
    // href never contains a quote or line break, so it can't escape CSS url("…")
    return allowedUrl(raw).href;
  } catch {
    return "";
  }
}

const checkHost = callable<[host: string], { ok: boolean; error?: string }>("check_host");
const CACHE_MS = 5 * 60 * 1000;
const CHECK_TIMEOUT_MS = 8000; // the backend's own lookup gives up after 5s
type HostCheck = { ok: boolean; error?: string };
const checked = new Map<string, HostCheck & { at: number }>();
/** One backend call per host at a time: a feed's episode list asks for the same artwork host at once. */
const inFlight = new Map<string, Promise<HostCheck>>();

/** Apple's artwork CDN, used by the catalog and Apple Music; needs no lookup. */
const APPLE_ARTWORK = /(^|\.)mzstatic\.com$/;

function askBackend(host: string): Promise<HostCheck> {
  let p = inFlight.get(host);
  if (!p) {
    p = Promise.race([
      checkHost(host),
      new Promise<HostCheck>((resolve) =>
        setTimeout(() => resolve({ ok: false, error: "The plugin backend didn't answer, so this address can't be checked." }), CHECK_TIMEOUT_MS),
      ),
    ])
      .catch((e): HostCheck => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
      .finally(() => inFlight.delete(host));
    inFlight.set(host, p);
  }
  return p;
}

/** `allowedUrl`, plus the backend's check of where the host name resolves. */
export async function checkDestination(raw: string): Promise<URL> {
  const u = allowedUrl(raw);
  const host = u.hostname;
  let r = checked.get(host);
  if (!r || Date.now() - r.at > CACHE_MS) {
    const answer = await askBackend(host);
    r = { ...answer, at: Date.now() };
    if (answer.ok) checked.set(host, r); // a failed check is asked again next time
  }
  if (!r.ok) throw new BlockedUrlError(r.error || `${host} isn't allowed`);
  return u;
}

/**
 * Whether an image address (already through `safeImageUrl`) can be shown right away: Apple's
 * artwork CDN, or a host the backend cleared recently. Anything else waits for `checkDestination`.
 */
export function imageCleared(href: string): boolean {
  if (!href) return false;
  const host = new URL(href).hostname;
  if (APPLE_ARTWORK.test(host)) return true;
  const r = checked.get(host);
  return !!r && r.ok && Date.now() - r.at <= CACHE_MS;
}
