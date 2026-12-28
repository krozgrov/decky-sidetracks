/**
 * Apple's public catalog services, called from the UI through Decky's
 * fetchNoCors. Decky's own backend makes the request, so CORS, TLS
 * certificates and Python modules are not this plugin's problem.
 */
import { fetchNoCors } from "@decky/api";
import type { Podcast, Song } from "./backend";
import { checkDestination } from "./urlPolicy";

const ITUNES_SEARCH = "https://itunes.apple.com/search";
const ITUNES_LOOKUP = "https://itunes.apple.com/lookup";
const TOP_CHART = (country: string, limit: number) =>
  `https://rss.marketingtools.apple.com/api/v2/${country}/podcasts/top/${limit}/podcasts.json`;
const TOP_SONGS = (country: string, limit: number) =>
  `https://rss.marketingtools.apple.com/api/v2/${country}/music/most-played/${limit}/songs.json`;

let country = "us";
export const setCountry = (c: string) => {
  country = c || "us";
};

const TIMEOUT_MS = 20000;
const MAX_FEED_BYTES = 20 * 1024 * 1024;

/** Reads at most `max` bytes, cancelling the download (and Decky's upstream request) past that. */
async function readCapped(res: Response, max: number, tooLarge: string): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(tooLarge);
    }
    out += decoder.decode(value, { stream: true });
  }
}

/**
 * GET through Decky's proxy. The deadline covers the whole download, not just the headers,
 * and aborting it stops the transfer.
 */
async function get(url: string, max = MAX_FEED_BYTES, tooLarge = "Response is too large"): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchNoCors(url, { method: "GET", signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return await readCapped(res, max, tooLarge);
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`${new URL(url).host} took too long to answer`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const getJson = async <T>(url: string): Promise<T> => JSON.parse(await get(url)) as T;

/* eslint-disable @typescript-eslint/no-explicit-any */
function toPodcast(r: any): Podcast {
  return {
    collectionId: r.collectionId,
    title: r.collectionName || r.trackName || "",
    artist: r.artistName || "",
    artwork: r.artworkUrl600 || r.artworkUrl100 || "",
    feedUrl: r.feedUrl || "",
    genre: r.primaryGenreName || "",
  };
}

export async function searchPodcasts(term: string, limit = 25): Promise<Podcast[]> {
  if (!term.trim()) return [];
  const q = new URLSearchParams({ media: "podcast", entity: "podcast", term, limit: String(limit), country });
  const data = await getJson<{ results?: any[] }>(`${ITUNES_SEARCH}?${q}`);
  return (data.results ?? []).filter((r) => r.feedUrl).map(toPodcast);
}

export async function topPodcasts(limit = 25): Promise<Podcast[]> {
  const chart = await getJson<{ feed?: { results?: { id: string }[] } }>(TOP_CHART(country, limit));
  const ids = (chart.feed?.results ?? []).map((r) => r.id);
  if (!ids.length) return [];
  const q = new URLSearchParams({ id: ids.join(","), entity: "podcast", country });
  const data = await getJson<{ results?: any[] }>(`${ITUNES_LOOKUP}?${q}`);
  const byId = new Map((data.results ?? []).map((r) => [String(r.collectionId), r]));
  return ids.map((id) => byId.get(id)).filter((r) => r?.feedUrl).map(toPodcast);
}

/** A show on a chart. Charts don't include feed addresses: see lookupPodcast. */
export interface ChartShow {
  id: string;
  title: string;
  artwork: string;
}

export interface Genre {
  id: number;
  name: string;
}

const CHART_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const charts = new Map<string, { at: number; shows: Promise<ChartShow[]> }>();

/** Top shows in this country, overall or in one of Apple's podcast genres. Kept between menu opens. */
export function podcastChart(genre?: number): Promise<ChartShow[]> {
  const url = `https://itunes.apple.com/${country}/rss/toppodcasts/limit=25/${genre ? `genre=${genre}/` : ""}json`;
  const cached = charts.get(url);
  if (cached && Date.now() - cached.at < CHART_MAX_AGE_MS) return cached.shows;
  const shows = getJson<{ feed?: { entry?: any } }>(url).then((d) =>
    // Apple sends a lone entry without its list.
    [d.feed?.entry ?? []].flat().map((e: any) => ({
      id: String(e.id?.attributes?.["im:id"] ?? ""),
      title: e["im:name"]?.label ?? "",
      artwork: e["im:image"]?.at(-1)?.label ?? "",
    })),
  );
  charts.set(url, { at: Date.now(), shows });
  shows.catch(() => charts.delete(url)); // try again next time
  return shows;
}

export async function lookupPodcast(id: string): Promise<Podcast> {
  const [show] = await lookupPodcasts([id]);
  if (!show) throw new Error("This show has no public feed, so SideTracks can't play it.");
  return show;
}

/** The shows with these Apple ids, in the same order, without those that have no public feed. */
export async function lookupPodcasts(ids: string[]): Promise<Podcast[]> {
  const BATCH = 100;
  const byId = new Map<string, any>();
  for (let i = 0; i < ids.length; i += BATCH) {
    const q = new URLSearchParams({ id: ids.slice(i, i + BATCH).join(","), entity: "podcast", country });
    const data = await getJson<{ results?: any[] }>(`${ITUNES_LOOKUP}?${q}`);
    for (const r of data.results ?? []) if (r.feedUrl) byId.set(String(r.collectionId), r);
  }
  return ids.filter((id) => byId.has(id)).map((id) => toPodcast(byId.get(id)));
}

const PODCASTS_GENRE = 26; // the parent of every podcast genre

/** The main genre of each show, most common first. Asks Apple, as saved names depend on the country. */
export async function libraryGenres(library: Podcast[]): Promise<Genre[]> {
  const ids = library.map((p) => p.collectionId).filter(Boolean).slice(0, 50);
  if (!ids.length) return [];
  const q = new URLSearchParams({ id: ids.join(","), entity: "podcast", country });
  const data = await getJson<{ results?: any[] }>(`${ITUNES_LOOKUP}?${q}`);
  const counts = new Map<number, Genre & { shows: number }>();
  for (const r of data.results ?? []) {
    const id = Number((r.genreIds ?? []).find((g: string) => Number(g) !== PODCASTS_GENRE));
    if (!id) continue;
    const genre = counts.get(id) ?? { id, name: r.primaryGenreName || "", shows: 0 };
    genre.shows++;
    counts.set(id, genre);
  }
  return [...counts.values()].sort((a, b) => b.shows - a.shows).map(({ id, name }) => ({ id, name }));
}

/** A podcast feed: anyone can write one, so its address must lead to the public internet. */
export async function fetchFeed(feedUrl: string): Promise<string> {
  const url = await checkDestination(feedUrl);
  return get(url.href, MAX_FEED_BYTES, "Podcast feed is too large");
}

function toSong(r: any): Song {
  return {
    id: String(r.trackId),
    title: r.trackName || "",
    artist: r.artistName || "",
    album: r.collectionName || "",
    artwork: (r.artworkUrl100 || "").replace("100x100", "300x300"),
    previewUrl: r.previewUrl || "",
    duration: Math.floor((r.trackTimeMillis || 0) / 1000),
  };
}

export async function searchSongs(term: string, limit = 25): Promise<Song[]> {
  if (!term.trim()) return [];
  const q = new URLSearchParams({ media: "music", entity: "song", term, limit: String(limit), country });
  const data = await getJson<{ results?: any[] }>(`${ITUNES_SEARCH}?${q}`);
  return (data.results ?? []).map(toSong);
}

/** Apple Music's most-played songs, with 30-second preview URLs. No account needed. */
export async function topSongs(limit = 20): Promise<Song[]> {
  const chart = await getJson<{ feed?: { results?: { id: string }[] } }>(TOP_SONGS(country, limit));
  const ids = (chart.feed?.results ?? []).map((r) => r.id);
  if (!ids.length) return [];
  const q = new URLSearchParams({ id: ids.join(","), country });
  const data = await getJson<{ results?: any[] }>(`${ITUNES_LOOKUP}?${q}`);
  const byId = new Map((data.results ?? []).filter((r) => r.wrapperType === "track").map((r) => [String(r.trackId), r]));
  return ids.map((id) => byId.get(id)).filter((r) => r?.previewUrl).map(toSong);
}

/** Used by Diagnostics. */
export async function checkAppleReachable(): Promise<void> {
  await getJson(`${ITUNES_SEARCH}?${new URLSearchParams({ term: "test", media: "podcast", limit: "1" })}`);
}
