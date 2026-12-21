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
import { logPlayback } from "./backend";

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
    // MusicKit renews song licenses on its own and only logs a warning when that fails, then
    // stalls. Keep its warnings so a stall on the Deck shows Apple's reason (see notePlayback).
    logLevel: WARNING,
    logHandler: onMusicKitLog,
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
  // Phone sign-in hands over only the token, so MusicKit here never hears Apple's answer about
  // explicit content and may go on an old or guessed value. While it thinks explicit content is
  // restricted it asks Apple's catalog for clean songs only, so explicit songs in a playlist
  // "could not be resolved". Apple's playback server still enforces a real restriction on the
  // account (CONTENT_RESTRICTED), so clearing the local flag doesn't bypass anything.
  try {
    instance.restrictedEnabled = false;
  } catch {
    /* older builds: nothing to clear */
  }
  return instance;
}

/** MusicKit's logging levels (WARNING 30, ERROR 40). */
const WARNING = 30;
const ERROR = 40;

export interface PlaybackLogEntry {
  time: number;
  level: "warning" | "error";
  text: string;
}

const KEEP = 20;
const recent: PlaybackLogEntry[] = [];

/** The latest MusicKit warnings and playback errors, newest last, for Settings → Diagnostics. */
export const playbackLog = (): PlaybackLogEntry[] => recent.slice();

/**
 * Hides anything that could be a token or license: JWTs, long base64 runs and URL queries.
 * Apple's warnings only need their message, error code and HTTP status to be useful.
 */
export function scrub(text: string): string {
  return text
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[token]")
    .replace(/\?\S*/g, "?…")
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, "[…]")
    .replace(/[\u0000-\u001f]+/g, " ")
    .slice(0, 300);
}

/** One line for a value MusicKit logged. Other objects are left out: they can hold tokens. */
function describeArg(a: any): string {
  if (a === null || a === undefined) return "";
  if (typeof a !== "object") return String(a);
  const parts = [
    a.name,
    typeof (a.errorCode ?? a.reason) === "string" ? (a.errorCode ?? a.reason) : "",
    a.message ?? a.description,
    a.statusCode !== undefined ? `status ${a.statusCode}` : "",
    a.data?.status !== undefined ? `status ${a.data.status}` : "",
  ];
  return parts.filter((p) => typeof p === "string" && p).join(" ");
}

/**
 * Keeps a playback problem for Diagnostics and writes it to the Decky log, so the reason for a
 * stall can be read afterwards. A message repeated right away is kept once.
 */
export function notePlayback(level: "warning" | "error", text: string) {
  const line = scrub(text).trim();
  if (!line) return;
  const last = recent[recent.length - 1];
  if (last?.text === line && last.level === level) {
    last.time = Date.now();
    return;
  }
  recent.push({ time: Date.now(), level, text: line });
  if (recent.length > KEEP) recent.shift();
  logPlayback(level, line).catch(() => undefined);
}

function onMusicKitLog(record: any) {
  const level = typeof record?.level === "number" ? record.level : 0;
  if (level < WARNING) return;
  const args = Array.isArray(record.args) ? record.args.map(describeArg).filter(Boolean) : [];
  const name = String(record.namespace ?? "").split("/").pop();
  notePlayback(level >= ERROR ? "error" : "warning", [name ? `[${name}]` : "", record.message, ...args].filter(Boolean).join(" "));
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
export async function playSongs(ids: string[], index: number): Promise<{ skipped: number }> {
  if (!instance) throw new Error("MusicKit is not configured");
  let skipped = 0;
  try {
    await instance.setQueue({ songs: ids, startWith: index, startPlaying: true });
  } catch (e) {
    // One song Apple can't find (removed, or not sold in this country) fails the whole queue.
    // Leave those out and queue the rest, starting from the chosen song or the next one.
    const missing = new Set(unresolvedIds(e));
    const keep = ids.filter((id) => !missing.has(id));
    if (!missing.size || !keep.length) throw e;
    skipped = ids.length - keep.length;
    const next = ids.slice(index).find((id) => !missing.has(id));
    index = next ? keep.indexOf(next) : 0;
    ids = keep;
    await instance.setQueue({ songs: ids, startWith: index, startPlaying: true });
  }
  // If this MusicKit build ignores startWith, move to the chosen song ourselves.
  const pos = instance.queue?.position;
  if (index > 0 && typeof pos === "number" && pos !== index) await instance.changeToMediaAtIndex(index);
  return { skipped };
}

/** The song ids in MusicKit's "One or more items could not be resolved: 1, 2" error. */
export function unresolvedIds(e: any): string[] {
  if (errorCode(e) !== "NOT_FOUND") return [];
  if (Array.isArray(e?.data)) return e.data.map((d: any) => String(d?.id)).filter(Boolean);
  const text = String(e?.message ?? e ?? "");
  const at = text.indexOf("resolved:");
  return at < 0 ? [] : (text.slice(at).match(/\d+/g) ?? []);
}

/** MusicKit's reason for an error (MKError.errorCode), e.g. CONTENT_RESTRICTED. */
export function errorCode(e: any): string {
  const code = e?.errorCode ?? e?.reason;
  if (typeof code === "string") return code;
  const m = /^([A-Z_]{4,}):/.exec(String(e?.message ?? e ?? ""));
  return m ? m[1] : "";
}

/** A short explanation of why a song didn't play. */
export function describeError(e: any, title: string): string {
  switch (errorCode(e)) {
    case "CONTENT_RESTRICTED":
      return `Apple Music wouldn't play “${title}” because it's marked explicit.`;
    case "NOT_FOUND":
    case "CONTENT_UNAVAILABLE":
      return `“${title}” isn't available on Apple Music.`;
    case "GEO_BLOCK":
      return `“${title}” isn't available in your country.`;
    default: {
      const text = String(e?.description ?? e?.message ?? e ?? "");
      return text || "Apple Music playback failed (DRM may be unsupported)";
    }
  }
}

export interface PlaybackCheck {
  /** MusicKit JS loaded and configured with a developer token. */
  musicKit: string;
  /** MusicKit considers the user signed in (needed for full tracks). */
  signedIn: boolean;
  /** Widevine DRM in this browser (needed for full tracks on Linux). */
  widevine: string;
  /** Whether MusicKit here holds back explicit songs. */
  explicit: string;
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
    explicit: !instance ? "unknown" : instance.restrictedEnabled ? "restricted" : "allowed",
  };
}
