/**
 * Thin wrapper around Apple's MusicKit JS v3.
 *
 * Full-length Apple Music playback needs:
 *   1. a developer token (JWT signed with an Apple Developer MusicKit key), and
 *   2. a Music User Token from a signed-in Apple Music subscriber.
 * Full tracks are DRM protected (Widevine in Chromium). Whether the Steam
 * client's embedded Chromium can decrypt them depends on the Steam build, so
 * this path is EXPERIMENTAL. 30-second previews never need any of this.
 */

import { formatArtwork } from "./artwork";

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    MusicKit?: any;
  }
}

const SCRIPT_URL = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
let loading: Promise<any> | null = null;
let instance: any = null;

function loadScript(): Promise<any> {
  if (window.MusicKit) return Promise.resolve(window.MusicKit);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = SCRIPT_URL;
    el.async = true;
    el.dataset.webComponents = "false";
    const timer = setTimeout(() => reject(new Error("Timed out loading MusicKit JS")), 20000);
    document.addEventListener(
      "musickitloaded",
      () => {
        clearTimeout(timer);
        resolve(window.MusicKit);
      },
      { once: true },
    );
    el.onerror = () => {
      clearTimeout(timer);
      loading = null;
      reject(new Error("Could not load MusicKit JS (network or CSP blocked)"));
    };
    document.head.appendChild(el);
  });
  return loading;
}

export async function configure(developerToken: string, musicUserToken?: string): Promise<any> {
  const MK = await loadScript();
  instance = await MK.configure({
    developerToken,
    app: { name: "SideTracks", build: "1.0" },
  });
  if (musicUserToken) {
    // Lets users paste a token obtained on another device when the
    // in-client authorization popup cannot be shown.
    try {
      instance.musicUserToken = musicUserToken;
    } catch {
      /* read-only in some builds; authorize() is then required */
    }
  }
  return instance;
}

export const get = (): any => instance;
export const isConfigured = () => !!instance;
export const isAuthorized = () => !!instance?.isAuthorized;

export async function authorize(): Promise<string> {
  if (!instance) throw new Error("MusicKit is not configured");
  return instance.authorize();
}

export async function unauthorize(): Promise<void> {
  await instance?.unauthorize();
}

export type CatalogKind = "songs" | "albums" | "playlists" | "stations";

export interface CatalogItem {
  id: string;
  kind: CatalogKind;
  title: string;
  subtitle: string;
  artwork: string;
}

export async function search(term: string, limit = 10): Promise<CatalogItem[]> {
  if (!instance) throw new Error("MusicKit is not configured");
  const storefront = instance.storefrontId || "us";
  const res = await instance.api.music(`/v1/catalog/${storefront}/search`, {
    term,
    types: "songs,albums,playlists,stations",
    limit,
  });
  const results = res?.data?.results ?? {};
  const out: CatalogItem[] = [];
  for (const kind of ["songs", "albums", "playlists", "stations"] as CatalogKind[]) {
    for (const item of results[kind]?.data ?? []) {
      const a = item.attributes ?? {};
      out.push({
        id: item.id,
        kind,
        title: a.name ?? "",
        subtitle: a.artistName ?? a.curatorName ?? a.editorialNotes?.short ?? "",
        artwork: formatArtwork(a.artwork),
      });
    }
  }
  return out;
}

export async function playItem(item: CatalogItem): Promise<void> {
  if (!instance) throw new Error("MusicKit is not configured");
  const key = item.kind.slice(0, -1); // songs -> song
  await instance.setQueue({ [key]: item.id, startPlaying: true });
}

/**
 * Queue catalog songs in order and start at `index`, so next, previous and the end of a
 * song move through the list (a playlist or album) instead of stopping after one song.
 */
export async function playSongs(ids: string[], index: number): Promise<void> {
  if (!instance) throw new Error("MusicKit is not configured");
  await instance.setQueue({ songs: ids, startWith: index, startPlaying: true });
  // If this MusicKit build ignores startWith, move to the chosen song ourselves.
  const pos = instance.queue?.position;
  if (index > 0 && typeof pos === "number" && pos !== index) await instance.changeToMediaAtIndex(index);
}

export interface PlaybackCheck {
  /** MusicKit JS loaded and configured with a developer token. */
  musicKit: string;
  /** MusicKit considers the user signed in (needed for full tracks). */
  signedIn: boolean;
  /** Widevine DRM in this browser (needed for full tracks on Linux). */
  widevine: string;
}

/** Asks the browser for Widevine the way MusicKit does for Apple Music's encrypted audio. */
async function widevineSupport(): Promise<string> {
  if (!navigator.requestMediaKeySystemAccess) return "not supported (no EME)";
  const audio = (robustness: string) => [
    { initDataTypes: ["cenc"], audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness }] },
  ];
  for (const robustness of ["SW_SECURE_CRYPTO", ""]) {
    try {
      await navigator.requestMediaKeySystemAccess("com.widevine.alpha", audio(robustness));
      return robustness ? `available (${robustness})` : "available";
    } catch (e) {
      if (robustness) continue;
      return `not available (${e instanceof Error ? e.name || e.message : String(e)})`;
    }
  }
  return "not available";
}

let widevineCheck: Promise<boolean> | null = null;
let widevineKnown: boolean | null = null;

/**
 * Whether Steam's browser has Widevine. It only changes when Steam restarts, so it is
 * checked once per session (started at plugin load, see index.tsx).
 */
export function widevineAvailable(): Promise<boolean> {
  widevineCheck ??= widevineSupport()
    .then((s) => s.startsWith("available"))
    .catch(() => false)
    .then((ok) => (widevineKnown = ok));
  return widevineCheck;
}

/** Synchronous view of widevineAvailable(): false until the check has finished. */
export const hasWidevine = (): boolean => widevineKnown === true;

/** What full-length playback depends on, for Settings → Diagnostics. */
export async function playbackCheck(): Promise<PlaybackCheck> {
  const version = window.MusicKit?.version ? ` ${window.MusicKit.version}` : "";
  return {
    musicKit: instance ? `configured${version}` : window.MusicKit ? `loaded${version}, not configured` : "not loaded",
    signedIn: !!instance?.isAuthorized,
    widevine: await widevineSupport(),
  };
}
