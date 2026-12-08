/**
 * Global playback engine. It lives at module scope inside Steam's shared JS
 * context, so audio keeps playing after the Quick Access Menu is closed and
 * while a game runs.
 */
import { getExternalResourceURL } from "@decky/api";
import { formatArtwork } from "./artwork";
import { saveProgress, setSetting } from "./backend";
import * as mk from "./musickit";
import { allowedUrl, checkDestination } from "./urlPolicy";

export type Source = "podcast" | "preview" | "applemusic";

export interface Track {
  id: string;
  source: Source;
  title: string;
  subtitle: string;
  artwork: string;
  url?: string;
  duration?: number;
  startAt?: number;
  /** Podcast feed, so "Continue listening" can open the show. */
  feedUrl?: string;
}

export interface PlayerState {
  track: Track | null;
  playing: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  volume: number;
  rate: number;
  error: string | null;
}

type Listener = (s: PlayerState) => void;

class Player {
  private audio: HTMLAudioElement;
  private listeners = new Set<Listener>();
  private lastSaved = 0;
  private mkBound = false;
  private proxied = false;
  /** Up-next list for previews; podcasts skip within the episode instead. */
  private queue: Track[] = [];
  private queueIndex = -1;
  state: PlayerState = {
    track: null,
    playing: false,
    buffering: false,
    position: 0,
    duration: 0,
    volume: 0.8,
    rate: 1,
    error: null,
  };

  constructor() {
    this.audio = new Audio();
    this.audio.preload = "auto";
    const a = this.audio;
    a.addEventListener("play", () => this.set({ playing: true, error: null }));
    a.addEventListener("pause", () => {
      this.set({ playing: false });
      this.persist(true);
    });
    a.addEventListener("waiting", () => this.set({ buffering: true }));
    a.addEventListener("playing", () => this.set({ buffering: false }));
    a.addEventListener("loadedmetadata", () => this.set({ duration: a.duration || 0 }));
    a.addEventListener("timeupdate", () => {
      this.set({ position: a.currentTime });
      this.persist(false);
    });
    a.addEventListener("ended", () => {
      this.set({ playing: false });
      const t = this.state.track;
      if (t?.source === "podcast") saveProgress(t.id, 0);
      else this.playQueued(this.queueIndex + 1);
    });
    a.addEventListener("error", () => {
      // The Steam UI may refuse some external media. Retry once through Decky's
      // own media proxy, which Decky documents as the way to play streams.
      const t = this.state.track;
      if (t?.url && !this.proxied) {
        this.proxied = true;
        const at = a.currentTime || t.startAt || 0;
        console.warn("[sidetracks] direct playback failed, retrying via Decky proxy", a.error);
        this.load(getExternalResourceURL(t.url), at);
        return;
      }
      this.set({ playing: false, buffering: false, error: "Could not play this audio stream" });
    });
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<PlayerState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l(this.state));
  }

  private persist(force: boolean) {
    const t = this.state.track;
    if (t?.source !== "podcast") return;
    const now = Date.now();
    if (!force && now - this.lastSaved < 15000) return;
    this.lastSaved = now;
    const meta = {
      title: t.title,
      show: t.subtitle,
      artwork: t.artwork,
      url: t.url ?? "",
      duration: this.audio.duration || t.duration || 0,
      feedUrl: t.feedUrl ?? "",
    };
    saveProgress(t.id, this.audio.currentTime, meta).catch(() => undefined);
  }

  private bindMusicKit() {
    const music = mk.get();
    if (!music || this.mkBound) return;
    this.mkBound = true;
    const MK = window.MusicKit;
    music.addEventListener("playbackStateDidChange", () => {
      if (this.state.track?.source !== "applemusic") return;
      const s = music.playbackState;
      this.set({
        playing: s === MK.PlaybackStates.playing,
        buffering: s === MK.PlaybackStates.loading || s === MK.PlaybackStates.waiting,
      });
    });
    music.addEventListener("playbackTimeDidChange", () => {
      if (this.state.track?.source !== "applemusic") return;
      this.set({ position: music.currentPlaybackTime, duration: music.currentPlaybackDuration });
    });
    music.addEventListener("nowPlayingItemDidChange", () => {
      const item = music.nowPlayingItem;
      if (!item || this.state.track?.source !== "applemusic") return;
      this.set({
        track: {
          ...this.state.track,
          id: item.id,
          title: item.title,
          subtitle: item.artistName ?? "",
          // MusicKit gives Apple's template (…/{w}x{h}bb.jpg): fill it in, or the image 404s.
          artwork: formatArtwork(item.artwork ?? item.artworkURL) || this.state.track.artwork,
        },
      });
    });
    music.addEventListener("mediaPlaybackError", (e: { message?: string }) =>
      this.set({ error: e?.message ?? "Apple Music playback failed (DRM may be unsupported)" }),
    );
  }

  /** Play a list of HTTP streams in order, starting at `index`. */
  playList(tracks: Track[], index: number) {
    this.queue = tracks;
    void this.playQueued(index);
  }

  private async playQueued(i: number) {
    const t = this.queue[i];
    if (!t) return;
    this.queueIndex = i;
    await this.start(t);
  }

  /** Play an HTTP audio stream (podcast episode or 30s preview). */
  async play(track: Track) {
    this.queue = [];
    this.queueIndex = -1;
    await this.start(track);
  }

  private async start(track: Track) {
    if (this.state.track?.source === "applemusic") mk.get()?.stop();
    this.persist(true);
    this.set({ track, position: track.startAt ?? 0, duration: track.duration ?? 0, error: null, buffering: true });
    this.proxied = false;
    this.audio.playbackRate = track.source === "podcast" ? this.state.rate : 1;
    let url: string;
    try {
      // Episode addresses come from podcast feeds, which anyone can write. Steam's browser and,
      // on fallback, Decky's proxy fetch them from the Deck, so they must lead off the home network.
      // Previews come from Apple's catalog and must play even when the backend is down.
      const raw = track.url ?? "";
      url = (track.source === "podcast" ? await checkDestination(raw) : allowedUrl(raw)).href;
    } catch (e) {
      if (this.state.track !== track) return; // something else started meanwhile
      this.audio.removeAttribute("src");
      this.set({ playing: false, buffering: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (this.state.track !== track) return;
    await this.load(url, track.startAt ?? 0);
  }

  private async load(src: string, startAt: number) {
    this.audio.src = src;
    this.audio.volume = this.state.volume;
    this.audio.playbackRate = this.state.track?.source === "podcast" ? this.state.rate : 1;
    if (startAt) {
      this.audio.addEventListener(
        "loadedmetadata",
        () => {
          this.audio.currentTime = startAt;
        },
        { once: true },
      );
    }
    try {
      await this.audio.play();
    } catch (e) {
      // A failing source also fires the element's "error" event, which owns the
      // proxy retry and the final message. AbortError means a newer load replaced
      // this one. Anything else (e.g. NotAllowedError) is reported here.
      const name = e instanceof DOMException ? e.name : "";
      if (name !== "NotSupportedError" && name !== "AbortError") {
        this.set({ playing: false, buffering: false, error: String(e) });
      }
    }
  }

  /** Hand playback over to MusicKit (full Apple Music tracks). */
  playAppleMusic(item: mk.CatalogItem) {
    return this.startAppleMusic(item, () => mk.playItem(item));
  }

  /** Play full Apple Music songs in order from `index`, as MusicKit's queue. */
  playAppleMusicList(items: mk.CatalogItem[], index: number) {
    const item = items[index];
    if (!item) return Promise.resolve();
    return this.startAppleMusic(item, () =>
      mk.playSongs(
        items.map((i) => i.id),
        index,
      ),
    );
  }

  private async startAppleMusic(item: mk.CatalogItem, play: () => Promise<void>) {
    this.audio.pause();
    this.queue = [];
    this.queueIndex = -1;
    this.bindMusicKit();
    this.set({
      track: { id: item.id, source: "applemusic", title: item.title, subtitle: item.subtitle, artwork: item.artwork },
      position: 0,
      duration: 0,
      error: null,
      buffering: true,
    });
    const music = mk.get();
    if (music) music.volume = this.state.volume;
    try {
      await play();
    } catch (e) {
      this.set({ buffering: false, playing: false, error: String(e) });
    }
  }

  private get isMK() {
    return this.state.track?.source === "applemusic";
  }

  toggle() {
    if (!this.state.track) return;
    if (this.isMK) {
      const m = mk.get();
      this.state.playing ? m?.pause() : m?.play();
    } else {
      this.audio.paused ? this.audio.play() : this.audio.pause();
    }
  }

  seek(seconds: number) {
    const s = Math.max(0, Math.min(seconds, this.state.duration || seconds));
    if (this.isMK) mk.get()?.seekToTime(s);
    else this.audio.currentTime = s;
    this.set({ position: s });
  }

  skip(delta: number) {
    this.seek(this.state.position + delta);
  }

  /** True when next/previous change track rather than skip within one. */
  get hasQueue() {
    return this.isMK || this.queue.length > 1;
  }

  next() {
    if (this.isMK) mk.get()?.skipToNextItem();
    else if (this.queue.length) void this.playQueued(Math.min(this.queueIndex + 1, this.queue.length - 1));
    else this.skip(30);
  }

  previous() {
    if (this.isMK) mk.get()?.skipToPreviousItem();
    else if (this.queue.length) {
      if (this.audio.currentTime > 3) this.seek(0);
      else void this.playQueued(Math.max(this.queueIndex - 1, 0));
    } else this.skip(-15);
  }

  private saveTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  private persistSetting(key: "volume" | "playbackRate", value: number) {
    clearTimeout(this.saveTimers[key]);
    this.saveTimers[key] = setTimeout(() => setSetting(key, value).catch(() => undefined), 1000);
  }

  setVolume(v: number, save = true) {
    if (save) this.persistSetting("volume", v);
    this.audio.volume = v;
    const m = mk.get();
    if (m) m.volume = v;
    this.set({ volume: v });
  }

  setRate(r: number, save = true) {
    if (save) this.persistSetting("playbackRate", r);
    if (this.state.track?.source === "podcast") this.audio.playbackRate = r;
    this.set({ rate: r });
  }

  stop() {
    this.persist(true);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    if (this.isMK) mk.get()?.stop();
    this.queue = [];
    this.set({ track: null, playing: false, position: 0, duration: 0, buffering: false });
  }
}

export const player = new Player();

export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? h + ":" : ""}${mm}:${String(s).padStart(2, "0")}`;
}
