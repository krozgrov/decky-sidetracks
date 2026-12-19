/**
 * The signed-in user's Apple Music library, from the Apple Music API.
 *
 * Needs the developer token and the Music User Token from phone sign-in. Unlike the other
 * Apple calls, these go straight from Steam's browser with `fetch`, not through Decky's
 * fetchNoCors: Decky's proxy logs request headers at debug level, which would put both
 * tokens in Decky's logs. Apple's API allows cross-origin requests with these headers
 * (MusicKit JS relies on it), and this works even where MusicKit JS itself can't load.
 */
import { formatArtwork } from "./artwork";

const API = "https://api.music.apple.com/v1";
const TIMEOUT_MS = 20000;

export interface Tokens {
  developerToken: string;
  userToken: string;
}

export type LibraryKind = "playlist" | "album" | "artist" | "song";

export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  title: string;
  subtitle: string;
  artwork: string;
  /** Catalog id used to play the full song through MusicKit. */
  catalogId?: string;
  /** Storefront for a recommendation outside the user's library. */
  storefront?: string;
  /** 30-second preview, used when full-length playback isn't available. */
  previewUrl?: string;
  duration?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function get(path: string, t: Tokens): Promise<any> {
  const res = await Promise.race([
    fetch(`${API}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${t.developerToken}`, "Music-User-Token": t.userToken },
      credentials: "omit",
      referrerPolicy: "no-referrer",
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Apple Music didn't respond")), TIMEOUT_MS)),
  ]);
  if (res.status === 401 || res.status === 403) {
    throw new Error("Your Apple Music sign-in has expired. Sign in again in Settings.");
  }
  if (!res.ok) throw new Error(`Apple Music error (HTTP ${res.status})`);
  return res.json();
}

/**
 * Whether the saved sign-in still works. Only an explicit refusal from Apple (401/403)
 * counts as expired: offline or a slow reply counts as fine, so nobody is asked to sign
 * in again just because the Deck has no internet.
 */
export async function checkSignIn(t: Tokens): Promise<"ok" | "expired"> {
  try {
    await get("/me/storefront", t);
    return "ok";
  } catch (e) {
    return e instanceof Error && e.message.includes("sign-in has expired") ? "expired" : "ok";
  }
}

function toItem(r: any, kind: LibraryKind): LibraryItem {
  const a = r.attributes ?? {};
  const catalog = r.relationships?.catalog?.data?.[0]?.attributes;
  const subtitle =
    kind === "playlist"
      ? a.description?.standard ?? "Playlist"
      : kind === "artist"
        ? "Artist"
        : kind === "album"
          ? a.artistName ?? ""
          : [a.artistName, a.albumName].filter(Boolean).join(" · ");
  return {
    id: r.id,
    kind,
    title: a.name ?? "",
    subtitle,
    artwork: formatArtwork(a.artwork ?? catalog?.artwork),
    // The catalog relationship has the song's current id; playParams can hold an older one.
    catalogId:
      r.relationships?.catalog?.data?.[0]?.id ?? a.playParams?.catalogId ?? (r.type === "songs" ? r.id : undefined),
    previewUrl: a.previews?.[0]?.url ?? catalog?.previews?.[0]?.url,
    duration: a.durationInMillis ? Math.round(a.durationInMillis / 1000) : undefined,
  };
}

const list = async (path: string, kind: LibraryKind, t: Tokens) =>
  ((await get(path, t)).data ?? []).map((r: any) => toItem(r, kind)).filter((i: LibraryItem) => i.title);

const PAGE = 100;
const MAX_TRACKS = 1000;

/** Every track of a playlist or album: Apple returns at most 100 per page. */
async function allTracks(path: string, t: Tokens): Promise<LibraryItem[]> {
  const out: LibraryItem[] = [];
  for (let offset = 0; offset < MAX_TRACKS; offset += PAGE) {
    const include = path.startsWith("/me/") ? "include=catalog&" : "";
    const res = await get(`${path}?${include}limit=${PAGE}&offset=${offset}`, t);
    for (const r of res.data ?? []) {
      if (r.type !== "songs" && r.type !== "library-songs") continue;
      const item = toItem(r, "song");
      if (item.title) out.push(item);
    }
    if (!res.next || !res.data?.length) break;
  }
  return out;
}

export const playlists = (t: Tokens) => list("/me/library/playlists?limit=100", "playlist", t);
export const albums = (t: Tokens) => list("/me/library/albums?limit=100", "album", t);
export const artists = (t: Tokens) => list("/me/library/artists?limit=100", "artist", t);
export const recentlyPlayed = (t: Tokens) => list("/me/recent/played/tracks?limit=30", "song", t);

/** What's inside a playlist, album or artist. */
export function contents(item: LibraryItem, t: Tokens): Promise<LibraryItem[]> {
  const id = encodeURIComponent(item.id);
  if (item.storefront && (item.kind === "playlist" || item.kind === "album")) {
    return allTracks(`/catalog/${item.storefront}/${item.kind}s/${id}/tracks`, t);
  }
  if (item.kind === "playlist") return allTracks(`/me/library/playlists/${id}/tracks`, t);
  if (item.kind === "album") return allTracks(`/me/library/albums/${id}/tracks`, t);
  if (item.kind === "artist") return list(`/me/library/artists/${id}/albums?limit=100`, "album", t);
  return Promise.resolve([]);
}

export interface MusicShelf {
  title: string;
  items: LibraryItem[];
}

export async function recommendations(t: Tokens): Promise<MusicShelf[]> {
  const response = await get("/me/recommendations?limit=10", t);
  const groups: MusicShelf[] = [];
  for (const group of response.data ?? []) {
    const items: LibraryItem[] = [];
    for (const resource of group.relationships?.contents?.data ?? []) {
      const kind = resource.type === "playlists" ? "playlist" : resource.type === "albums" ? "album" :
        resource.type === "songs" ? "song" : null;
      if (!kind || !resource.id || !resource.attributes?.name) continue;
      const storefront = resource.href?.match(/^\/v1\/catalog\/([a-z]{2})\//)?.[1];
      if (!storefront && kind !== "song") continue;
      items.push({ ...toItem(resource, kind), storefront });
    }
    const title = group.attributes?.title?.stringForDisplay;
    // The Music tab already loads a dedicated history row.
    if (items.length && !/^recently played$/i.test(title?.trim())) groups.push({ title, items });
  }

  // Prefer Apple's own Top Picks. Otherwise feature one pick from each group.
  const featured = groups.find((group) => /^top picks$/i.test(group.title));
  const categories = groups.filter((group) => group !== featured && group.title);
  if (featured) return [featured, ...categories];
  if (!groups.length) return [];
  const picks = groups.length === 1 ? groups[0].items : groups.map((group) => group.items[0]);
  return [{ title: "Top Picks", items: picks }, ...(groups.length > 1 ? categories : [])];
}

/** Supplement sparse recommendations with charts from the listener's storefront. */
export async function catalogCharts(t: Tokens): Promise<MusicShelf[]> {
  const storefront = (await get("/me/storefront", t)).data?.[0]?.id;
  if (!/^[a-z]{2}$/.test(storefront)) return [];
  const { results } = await get(`/catalog/${storefront}/charts?types=albums,playlists&limit=10`, t);
  const shelves: MusicShelf[] = [];
  for (const kind of ["album", "playlist"] as const) {
    const chart = results?.[`${kind}s`]?.[0];
    const items: LibraryItem[] = [];
    for (const resource of chart?.data ?? []) {
      if (!resource.id || !resource.attributes?.name) continue;
      items.push({ ...toItem(resource, kind), storefront });
    }
    if (items.length) shelves.push({ title: kind === "album" ? "Top Albums" : "Top Playlists", items });
  }
  return shelves;
}
