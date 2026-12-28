import { callable } from "@decky/api";
import { fetchFeed } from "./apple";
import { parseFeed } from "./feed";

export type { ChartShow, Genre } from "./apple";
export { checkAppleReachable, libraryGenres, lookupPodcast, lookupPodcasts, podcastChart, searchPodcasts, searchSongs, setCountry, topPodcasts, topSongs } from "./apple";

export interface Podcast {
  collectionId: number;
  title: string;
  artist: string;
  artwork: string;
  feedUrl: string;
  genre?: string;
}

export interface Episode {
  guid: string;
  title: string;
  url: string;
  mime: string;
  published: number;
  duration: number;
  artwork: string;
  position: number;
}

export interface Feed {
  title: string;
  author: string;
  artwork: string;
  description: string;
  episodes: Episode[];
}

export interface Song {
  id: string;
  title: string;
  artist: string;
  album: string;
  artwork: string;
  previewUrl: string;
  duration: number;
}

export interface Settings {
  country: string;
  signinPageUrl: string;
  subscriptions: Podcast[];
  volume: number;
  playbackRate: number;
  /** Keep playing similar music after a song, album or playlist ends (full-length songs). */
  autoplay: boolean;
  /** Feed addresses of the shows listed oldest episode first. */
  oldestFirst: string[];
  musicDeveloperToken: string;
  widevineEnabled: boolean;
}

export const getSettings = callable<[], Settings>("get_settings");
export const setSetting = callable<[key: keyof Settings, value: unknown], boolean>("set_setting");
/** The Apple Music sign-in is kept out of the settings above; "" means signed out. */
/** Writes a playback warning (already stripped of tokens) to the Decky log. */
export const logPlayback = callable<[level: "warning" | "error", text: string], boolean>("log_playback");
export const getMusicUserToken = callable<[], string>("get_music_user_token");
export const setMusicUserToken = callable<[token: string], boolean>("set_music_user_token");

export const getProgress = callable<[guids: string[]], Record<string, number>>("get_progress");

export const getSubscriptions = callable<[], Podcast[]>("get_subscriptions");
export const subscribe = callable<[podcast: Podcast], Podcast[]>("subscribe");
export const unsubscribe = callable<[feedUrl: string], Podcast[]>("unsubscribe");
export interface EpisodeMeta {
  title: string;
  show: string;
  artwork: string;
  url: string;
  duration: number;
  feedUrl: string;
}
/** An episode on the "Continue listening" list. */
export interface HistoryItem extends EpisodeMeta {
  guid: string;
  position: number;
  updated: number;
}
export const saveProgress = callable<[guid: string, seconds: number, meta?: EpisodeMeta], boolean>("save_progress");
export const getContinueListening = callable<[], HistoryItem[]>("get_continue_listening");

/** Episode ids per backend call: thousands at once make a message big enough to strain its reader. */
const PROGRESS_BATCH = 100;

/** Fetch a feed via Decky, parse it here, and attach resume positions from the backend. */
export async function loadFeed(feedUrl: string): Promise<Feed> {
  const feed = parseFeed(await fetchFeed(feedUrl));
  const batches: Episode[][] = [];
  for (let i = 0; i < feed.episodes.length; i += PROGRESS_BATCH) batches.push(feed.episodes.slice(i, i + PROGRESS_BATCH));
  await Promise.all(
    batches.map(async (batch) => {
      const progress = await getProgress(batch.map((e) => e.guid));
      for (const ep of batch) ep.position = progress[ep.guid] ?? 0;
    }),
  );
  return feed;
}


export interface Diagnostics {
  backend: string;
  python: string;
  platform: string;
  settingsPath: string;
}

export interface PhoneSignin {
  deckUrl: string;
  code: string;
  expiresIn: number;
}
export const startPhoneSignin = callable<[], PhoneSignin>("start_phone_signin");
export const cancelPhoneSignin = callable<[], boolean>("cancel_phone_signin");

/**
 * The link inside the QR code. Everything is in the fragment, which browsers never send to the
 * web server. `key` encrypts the token on its way back (see lib/pairing.ts).
 */
export function phoneSigninUrl(pageUrl: string, s: PhoneSignin, developerToken: string, key: string): string {
  const hash = new URLSearchParams({ deck: s.deckUrl, code: s.code, dt: developerToken, k: key });
  return `${pageUrl.split("#")[0]}#${hash}`;
}

export const getDiagnostics = callable<[], Diagnostics>("get_diagnostics");

/** Full-length songs: a Widevine library copied into Steam's browser profile (see main.py). */
export interface WidevineStatus {
  profileFound: boolean;
  enabled: boolean;
  /** The copy Steam's browser loads at its next start. */
  installedVersion: string | null;
  /** The newest Widevine library found on the Deck (Flathub Chrome or Brave). */
  sourceVersion: string | null;
  sourceName: string | null;
  updateAvailable: boolean;
}

export interface WidevineResult {
  ok: boolean;
  version?: string;
  source?: string;
  error?: string;
}

export const widevineStatus = callable<[], WidevineStatus>("widevine_status");
export const widevineEnable = callable<[], WidevineResult>("widevine_enable");
export const widevineDisable = callable<[], WidevineResult>("widevine_disable");

/** Reject if the backend doesn't answer, so the UI never waits forever. */
export function withTimeout<T>(p: Promise<T>, ms = 10000, what = "Backend"): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} did not respond within ${ms / 1000}s`)), ms),
    ),
  ]);
}
