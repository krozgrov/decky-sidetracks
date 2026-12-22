/**
 * Global playback engine. It lives at module scope inside Steam's shared JS
 * context, so audio keeps playing after the Quick Access Menu is closed and
 * while a game runs.
 */
import { getExternalResourceURL, toaster } from "@decky/api";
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

export type RepeatMode = "off" | "all" | "one";

export interface PlayerState {
  track: Track | null;
  playing: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  volume: number;
  rate: number;
  error: string | null;
  /** Music only: podcasts ignore both. */
  repeat: RepeatMode;
  shuffle: boolean;
  /** Apple's autoplay: similar music after the queue ends. Full-length songs only. */
  autoplay: boolean;
}

type Listener = (s: PlayerState) => void;

/**
 * How long a full-length song may sit loading before it is restarted. Steam's Widevine can stop
 * handing MusicKit keys partway through a long session (Apple's license renewal), and MusicKit then
 * waits forever without an error.
 */
export const STALL_MS = 15000;

class Player {
  private audio: HTMLAudioElement;
  private listeners = new Set<Listener>();
  private lastSaved = 0;
  private mkBound = false;
  /** Songs in a row MusicKit couldn't play, so a queue of them doesn't skip forever. */
  private mkFailures = 0;
  private proxied = false;
  /** Up-next list for previews; podcasts skip within the episode instead. */
  private queue: Track[] = [];
  private queueIndex = -1;
  /** The queue in its own order while shuffle has reordered `queue`. */
  private unshuffled: Track[] | null = null;
  state: PlayerState = {
    track: null,
    playing: false,
    buffering: false,
    position: 0,
    duration: 0,
    volume: 0.8,
    rate: 1,
    error: null,
    repeat: "off",
    shuffle: false,
    autoplay: true,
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
      else if (this.state.repeat === "one") void a.play();
      else if (this.queueIndex + 1 < this.queue.length) void this.playQueued(this.queueIndex + 1);
      else if (this.state.repeat === "all") void this.playQueued(0);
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
      const P = MK.PlaybackStates;
      if (s === P.playing) this.mkFailures = 0;
      const buffering = s === P.loading || s === P.waiting || (P.stalled !== undefined && s === P.stalled);
      if (buffering) this.watchStall();
      else this.clearStall();
      this.set({ playing: s === P.playing, buffering });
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
    music.addEventListener("mediaPlaybackError", (e: unknown) => {
      if (this.state.track?.source === "applemusic") this.musicKitFailed(e);
    });
  }

  /**
   * A song MusicKit can't play (explicit content refused, not in the catalog, …): say why and
   * move on to the next song in the queue instead of stopping there.
   */
  /** Counts each song start we ask MusicKit for, so one failure is handled once. */
  private mkAttempt = 0;
  private handledFailure = "";

  private currentMusicKitId(): string | undefined {
    const q = mk.get()?.queue;
    return q?.currentItem?.id ?? q?.items?.[q?.position]?.id;
  }

  /** Counts everything we start or stop, so a slow Apple Music start can tell it was replaced. */
  private startId = 0;
  /** Starts the last request again, when Apple Music never got as far as a queue. */
  private retryStart: (() => void) | null = null;

  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  /** The song last restarted for stalling, so a song that stalls again is skipped instead. */
  private stalledSong = "";

  private watchStall() {
    if (!this.stallTimer) this.stallTimer = setTimeout(() => void this.recoverStall(), STALL_MS);
  }

  private clearStall() {
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
  }

  /**
   * MusicKit has been loading the current song for STALL_MS. Start the song again where it
   * stopped, which asks Apple for a new key; if that song stalls again, skip it.
   */
  private async recoverStall() {
    this.stallTimer = undefined;
    const music = mk.get();
    if (!music || !this.isMK || !this.state.buffering) return;
    const id = this.currentMusicKitId() ?? "";
    const title = this.state.track?.title ?? "This song";
    const position: number = music.queue?.position ?? -1;
    if (!id || position < 0 || id === this.stalledSong) {
      mk.notePlayback("warning", `“${title}” stalled again after a restart, skipping it`);
      this.musicKitFailed(new Error(`“${title}” stopped loading from Apple Music.`));
      return;
    }
    this.stalledSong = id;
    const at: number = music.currentPlaybackTime || this.state.position || 0;
    mk.notePlayback("warning", `“${title}” stalled at ${Math.round(at)}s, restarting it`);
    this.mkAttempt++;
    this.watchStall(); // the restart itself may hang
    try {
      await Promise.resolve(music.stop());
      await music.changeToMediaAtIndex(position);
      if (at > 1) await music.seekToTime(at);
    } catch (e) {
      this.musicKitFailed(e);
    }
  }

  private musicKitFailed(e: unknown) {
    const music = mk.get();
    // The same failure can arrive both as an event and as a rejected promise: act once.
    const key = `${this.mkAttempt}:${this.currentMusicKitId() ?? ""}`;
    if (key === this.handledFailure) return;
    this.handledFailure = key;
    const message = mk.describeError(e, this.state.track?.title ?? "This song");
    const code = mk.errorCode(e);
    mk.notePlayback("error", `${code ? code + ": " : ""}${message}`);
    const length: number = music?.queue?.length ?? music?.queue?.items?.length ?? 0;
    const position: number = music?.queue?.position ?? -1;
    const hasNext = position >= 0 && (position < length - 1 || (this.state.repeat === "all" && length > 1));
    this.mkFailures++;
    if (music && hasNext && this.mkFailures < length) {
      toaster.toast({ title: "Skipped a song", body: message });
      this.set({ error: null, buffering: true });
      this.mkAttempt++;
      this.watchStall();
      Promise.resolve(music.skipToNextItem()).catch((err: unknown) => this.musicKitFailed(err));
      return;
    }
    this.clearStall();
    this.set({ buffering: false, playing: false, error: message });
  }

  /** Play a list of HTTP streams in order, starting at `index`. */
  playList(tracks: Track[], index: number) {
    this.queue = tracks;
    this.queueIndex = index;
    this.unshuffled = null;
    if (this.state.shuffle) this.shuffleQueue();
    void this.playQueued(this.queueIndex);
  }

  /** Puts the current track first and the rest in random order. */
  private shuffleQueue() {
    const current = this.queue[this.queueIndex];
    if (!current || this.queue.length < 2) return;
    this.unshuffled = this.queue;
    const rest = this.queue.filter((t) => t !== current);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    this.queue = [current, ...rest];
    this.queueIndex = 0;
  }

  setShuffle(on: boolean) {
    this.set({ shuffle: on });
    if (this.isMK) {
      this.applyMusicKitModes();
    } else if (on && !this.unshuffled) {
      this.shuffleQueue();
    } else if (!on && this.unshuffled) {
      const current = this.queue[this.queueIndex];
      this.queue = this.unshuffled;
      this.queueIndex = Math.max(0, this.queue.indexOf(current));
      this.unshuffled = null;
    }
  }

  /** Off → repeat all → repeat one → off, like Apple Music. */
  cycleRepeat() {
    const next: Record<RepeatMode, RepeatMode> = { off: "all", all: "one", one: "off" };
    this.set({ repeat: next[this.state.repeat] });
    if (this.isMK) this.applyMusicKitModes();
  }

  setAutoplay(on: boolean, save = true) {
    if (save) setSetting("autoplay", on).catch(() => undefined);
    this.set({ autoplay: on });
    this.applyMusicKitModes();
  }

  private applyMusicKitModes() {
    const music = mk.get();
    const MK = window.MusicKit;
    if (!music || !MK) return;
    try {
      music.autoplayEnabled = this.state.autoplay;
    } catch (e) {
      console.warn("[sidetracks] MusicKit autoplay failed", e);
    }
    const r = MK.PlayerRepeatMode ?? { none: 0, one: 1, all: 2 };
    const sh = MK.PlayerShuffleMode ?? { off: 0, songs: 1 };
    try {
      music.repeatMode = this.state.repeat === "one" ? r.one : this.state.repeat === "all" ? r.all : r.none;
      music.shuffleMode = this.state.shuffle ? sh.songs : sh.off;
    } catch (e) {
      console.warn("[sidetracks] MusicKit repeat/shuffle failed", e);
    }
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
    this.unshuffled = null;
    await this.start(track);
  }

  private async start(track: Track) {
    this.startId++;
    this.retryStart = null;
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
    return this.startAppleMusic(item, (req) => mk.playItem(item, req));
  }

  /** Play full Apple Music songs in order from `index`, as MusicKit's queue. */
  playAppleMusicList(items: mk.CatalogItem[], index: number) {
    const item = items[index];
    if (!item) return Promise.resolve();
    return this.startAppleMusic(item, (req) =>
      mk
        .playSongs(
          items.map((i) => i.id),
          index,
          req,
        )
        .then(({ skipped }) => {
          if (!skipped) return;
          const body = skipped === 1 ? "1 song isn't available on Apple Music." : `${skipped} songs aren't available on Apple Music.`;
          toaster.toast({ title: "Skipped songs", body });
        }),
    );
  }

  private async startAppleMusic(item: mk.CatalogItem, play: (req: mk.PlayRequest) => Promise<void>) {
    const id = ++this.startId;
    const current = () => this.startId === id;
    this.retryStart = null;
    this.audio.pause();
    this.queue = [];
    this.queueIndex = -1;
    this.unshuffled = null;
    this.mkFailures = 0;
    this.mkAttempt++;
    this.stalledSong = "";
    this.clearStall();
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
    const oldQueue = music?.queue;
    try {
      await play({
        current,
        // Looking songs up has its own time limit; only MusicKit loading the queue can stall.
        starting: () => {
          this.clearStall();
          this.watchStall();
        },
      });
      if (current()) this.applyMusicKitModes();
    } catch (e) {
      if (!current()) return; // something else was started, or playback stopped, meanwhile
      // Skip on only when MusicKit holds the new queue; otherwise it would play the old one.
      if (music?.queue !== oldQueue && this.currentMusicKitId() === item.id) this.musicKitFailed(e);
      else {
        this.clearStall();
        mk.noteError(e);
        music?.stop(); // a previous song may still be playing
        this.retryStart = () => void this.startAppleMusic(item, play);
        const hint = mk.isTemporary(e) ? " Press Play to try again." : "";
        this.set({ buffering: false, playing: false, error: mk.describeError(e, item.title) + hint });
      }
    }
  }

  private get isMK() {
    return this.state.track?.source === "applemusic";
  }

  toggle() {
    if (!this.state.track) return;
    if (this.retryStart) this.retryStart();
    else if (this.isMK) {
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
    if (this.retryStart) this.retryStart(); // MusicKit still holds an older queue
    else if (this.isMK) mk.get()?.skipToNextItem();
    else if (this.queue.length) {
      const last = this.queueIndex + 1 >= this.queue.length;
      void this.playQueued(last ? (this.state.repeat === "all" ? 0 : this.queueIndex) : this.queueIndex + 1);
    }
    else this.skip(30);
  }

  previous() {
    if (this.retryStart) this.retryStart();
    else if (this.isMK) mk.get()?.skipToPreviousItem();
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
    this.startId++;
    this.retryStart = null;
    this.persist(true);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    if (this.isMK) mk.get()?.stop();
    this.clearStall();
    this.queue = [];
    this.unshuffled = null;
    this.set({ track: null, playing: false, position: 0, duration: 0, buffering: false, error: null });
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
