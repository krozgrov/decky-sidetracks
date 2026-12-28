/**
 * End-to-end harness: runs the built plugin (dist/index.js) in Chromium the way
 * Decky Loader runs it inside the Steam client, with the real main.py behind it.
 *
 *   pnpm build && pnpm test:ui
 *
 * - Steam's React and @decky/ui are provided as window globals (runtime.js).
 * - @decky/api connects to a stand-in loader whose callable() goes to main.py
 *   through py_bridge.py, using Decky's request/response protocol.
 * - fetchNoCors and getExternalResourceURL go to Decky's /fetch proxy URL,
 *   which this harness answers from tests/ui/fixtures (no real network).
 * - Any request the plugin makes that the harness doesn't expect fails the run.
 */
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const FIX = path.join(__dirname, "fixtures");
const OUT = path.join(__dirname, ".build");
const BUNDLE = path.join(ROOT, "dist", "index.js");
const RUNTIME = path.join(OUT, "runtime.js");

/** A short tone as a WAV file, so <audio> really plays. */
function makeWav(seconds = 15, rate = 8000) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 3000), 44 + i * 2);
  return buf;
}
const WAV = makeWav();
const SIGNIN_PAGE = "https://krozgrov.github.io/decky-sidetracks/signin/";
// A made-up token in the JWT shape, built in pieces so secret scanners don't flag it.
const FAKE_DEV_TOKEN = ["eyJhbGciOiJFUzI1NiJ9", "eyJpc3MiOiJURVNUIn0", "fake-signature"].join(".");
// Stands in for Apple's MusicKit JS on the phone: configure() then authorize() returns a token.
const FAKE_MUSICKIT = `
  window.MusicKit = {
    configure: async ({ developerToken }) => {
      if (!developerToken) throw new Error("no developer token");
      return { authorize: async () => "fake-music-user-token" };
    },
  };
  document.dispatchEvent(new Event("musickitloaded"));
`;

// Stands in for Apple's MusicKit JS inside Steam: a signed-in instance with a real queue, so
// full-length playback can be followed without Apple's servers or DRM.
const FAKE_DECK_MUSICKIT = `
(() => {
  const titles = { 901: "Highway Song", 902: "Exit Ramp" };
  const on = {};
  const fire = (n) => (on[n] || []).forEach((f) => f({}));
  const music = {
    isAuthorized: true,
    storefrontId: "us",
    volume: 1,
    playbackState: 0,
    currentPlaybackTime: 0,
    currentPlaybackDuration: 0,
    queue: { position: -1, items: [], length: 0 },
    nowPlayingItem: null,
    restrictedEnabled: true, // as if an old value were left in Steam's browser storage
    repeatMode: 0,
    shuffleMode: 0,
    autoplayEnabled: false, // MusicKit's default
    addEventListener: (n, f) => (on[n] = on[n] || []).push(f),
    async setQueue(o) {
      window.__mkQueues.push(o);
      const ids = o.items ? o.items.map((s) => s.id) : [o.song || o.playlist || o.album];
      const items = ids.map((id) => ({ id }));
      this.queue = { position: o.startWith || 0, items, length: items.length };
      this._go();
    },
    _go() {
      const id = this.queue.items[this.queue.position].id;
      this.nowPlayingItem = { id, title: titles[id] || "Item " + id, artistName: "Library Artist" };
      fire("nowPlayingItemDidChange");
      if (window.__mkRestricted.includes(id)) {
        // Like Apple's playback server refusing an explicit song (failure 3082).
        this.playbackState = 0;
        on.mediaPlaybackError?.forEach((f) =>
          f({ errorCode: "CONTENT_RESTRICTED", message: "To play this item, remove the explicit content restriction." }),
        );
        return;
      }
      const stall = window.__mkStall.indexOf(id);
      if (stall >= 0) {
        // Like Widevine running out of keys: MusicKit sits loading with no error.
        window.__mkStall.splice(stall, 1);
        this.playbackState = 1;
        fire("playbackStateDidChange");
        return;
      }
      this.playbackState = 2;
      fire("playbackStateDidChange");
    },
    api: {
      // Like MusicKit's: rejects on an HTTP error, and leaves data undefined when the body isn't JSON.
      async music(path, query) {
        window.__mkLookups.push({ path, ids: query.ids });
        const failure = window.__mkLookupFailures.shift();
        if (failure === "not json") return { data: undefined };
        if (failure) throw Object.assign(new Error("HTTP " + failure), { errorCode: "NETWORK_ERROR", data: { status: failure } });
        const ids = query.ids.split(",").filter((id) => !window.__mkMissing.includes(id));
        return { data: { data: ids.map((id) => ({ id, type: "songs", attributes: { name: titles[id] } })) } };
      },
    },
    async changeToMediaAtIndex(i) { this.queue.position = i; this._go(); },
    async skipToNextItem() {
      if (this.queue.position < this.queue.items.length - 1) { this.queue.position++; this._go(); }
    },
    async skipToPreviousItem() {
      if (this.queue.position > 0) { this.queue.position--; this._go(); }
    },
    play() {}, pause() {}, stop() {},
    seekToTime(t) { window.__mkSeeks.push(t); },
  };
  window.__mkStall = [];
  window.__mkSeeks = [];
  window.__mkQueues = [];
  window.__mkLookups = [];
  window.__mkLookupFailures = [];
  window.__mkMissing = [];
  window.__mkRestricted = [];
  window.__mk = music;
  window.MusicKit = {
    version: "harness",
    PlayerRepeatMode: { none: 0, one: 1, all: 2 },
    PlayerShuffleMode: { off: 0, songs: 1 },
    PlaybackStates: { none: 0, loading: 1, playing: 2, paused: 3, stopped: 4, ended: 5, waiting: 8 },
    configure: async (o) => {
      window.__mkConfigured = true;
      window.__mkOptions = o;
      return music;
    },
  };
  document.dispatchEvent(new Event("musickitloaded"));
})();
`;

/** What Apple (and podcast hosts) would answer, keyed by the real URL. */
function fixtureFor(url, headers = {}, sparse = false) {
  const u = new URL(url);
  const json = (f) => ({ status: 200, contentType: "application/json", body: fs.readFileSync(path.join(FIX, f)) });
  if (u.host === "api.music.apple.com") {
    if (headers.authorization !== `Bearer ${FAKE_DEV_TOKEN}` || headers["music-user-token"] !== "fake-music-user-token") {
      return { status: 401, contentType: "application/json", body: "{}" };
    }
    if (u.pathname === "/v1/me/recommendations") {
      const group = (title, type, id, name) => ({
        attributes: { title: { stringForDisplay: title } },
        relationships: { contents: { data: [
          { type, id, href: `/v1/catalog/gb/${type}/${id}`, attributes: { name } },
        ] } },
      });
      return { status: 200, contentType: "application/json", body: JSON.stringify({ data: sparse ? [
        group("Top Picks", "playlists", "pl.mix", "Favorites Mix"),
      ] : [
        group("Made for You", "playlists", "pl.mix", "Favorites Mix"),
        group("Rock Essentials", "albums", "123", "The Record"),
        group("Recently Played", "albums", "234", "Duplicate History"),
        group("Radio", "stations", "456", "Radio Station"),
      ] }) };
    }
    if (u.pathname === "/v1/catalog/us/charts" && u.searchParams.get("types") === "albums,playlists") {
      return { status: 200, contentType: "application/json", body: JSON.stringify({ results: {
        albums: [{ data: [{ id: "789", attributes: { name: "Chart Album" } }] }],
        playlists: [{ data: [{ id: "pl.top", attributes: { name: "Chart Playlist" } }] }],
      } }) };
    }
    if (u.pathname === "/v1/catalog/us/albums/789/tracks") return json("am-recent.json");
    if (["/v1/catalog/gb/playlists/pl.mix/tracks", "/v1/catalog/gb/albums/123/tracks"].includes(u.pathname)) {
      return json("am-recent.json");
    }
    if (u.pathname === "/v1/me/library/playlists") return json("am-playlists.json");
    if (u.pathname === "/v1/me/library/playlists/p.road/tracks" && u.searchParams.get("include") === "catalog") {
      return json("am-playlist-tracks.json");
    }
    if (u.pathname === "/v1/me/recent/played/tracks") return json("am-recent.json");
    if (u.pathname === "/v1/me/storefront") {
      return { status: 200, contentType: "application/json", body: JSON.stringify({ data: [{ id: "us", type: "storefronts" }] }) };
    }
    return null;
  }
  if (u.host === "itunes.apple.com" && u.pathname === "/search") {
    return json(u.searchParams.get("media") === "music" ? "song-search.json" : "podcast-search.json");
  }
  if (u.host === "itunes.apple.com" && u.pathname === "/lookup") {
    // Shows followed in Apple Podcasts (9000 and up). 9002 has no public feed.
    const followed = (u.searchParams.get("id") ?? "").split(",").filter((id) => /^90\d\d$/.test(id));
    if (followed.length) {
      const results = followed.map((id) => ({ collectionId: Number(id), collectionName: `Followed ${id - 9000}`, artistName: "Host",
        artworkUrl600: "https://is1-ssl.mzstatic.com/test/600x600.jpg", genreIds: ["1487", "26"], primaryGenreName: "History",
        ...(id === "9002" ? {} : { feedUrl: `https://feeds.example.com/${id}.xml` }) }));
      return { status: 200, contentType: "application/json", body: JSON.stringify({ results: results.reverse() }) };
    }
    return json(u.searchParams.get("entity") === "podcast" ? "lookup.json" : "song-lookup.json");
  }
  const chart = u.host === "itunes.apple.com" && u.pathname.match(/^\/(\w\w)\/rss\/toppodcasts\/limit=25\/(?:genre=(\d+)\/)?json$/);
  if (chart) {
    const entry = {
      "im:name": { label: `Chart show ${chart[1]} ${chart[2] ?? "all"}` },
      "im:image": [{ label: "https://is1-ssl.mzstatic.com/test/170x170bb.png" }],
      id: { attributes: { "im:id": chart[2] === "1488" ? "9999" : "1001" } }, // 9999: Apple has no feed for it
    };
    return { status: 200, contentType: "application/json", body: JSON.stringify({ feed: { entry: chart[2] ? entry : [entry] } }) };
  }
  if (u.host === "rss.marketingtools.apple.com") {
    return json(u.pathname.includes("/music/most-played/") ? "top-songs.json" : "top-chart.json");
  }
  if (u.host === "feeds.example.com") {
    return { status: 200, contentType: "application/rss+xml", body: fs.readFileSync(path.join(FIX, "feed.xml")) };
  }
  if (u.host === "audio-ssl.itunes.apple.com" || u.host === "media.example.com") {
    return { status: 200, contentType: "audio/wav", body: WAV };
  }
  return null;
}

/** Steam's browser profile and, optionally, a Widevine library from Brave, in a throwaway home. */
function fakeHome(widevine) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "decky-home-"));
  if (widevine === "none") return home;
  const profile = path.join(home, ".local/share/Steam/config/htmlcache");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "Local State"), "{}");
  if (widevine === "source") {
    const cdm = path.join(home, ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/WidevineCdm/4.10.3112.0");
    fs.mkdirSync(path.join(cdm, "_platform_specific/linux_x64"), { recursive: true });
    fs.writeFileSync(path.join(cdm, "manifest.json"), JSON.stringify({ version: "4.10.3112.0", "x-cdm-interface-versions": "10" }));
    fs.writeFileSync(path.join(cdm, "_platform_specific/linux_x64/libwidevinecdm.so"), "fake");
  }
  return home;
}

/** Decky drops its connection for every plugin when one message reaches this size. */
const DECKY_MESSAGE_LIMIT = 4 * 1024 * 1024;

class Backend {
  constructor({ dead = false, settings = null, widevine = "none" } = {}) {
    this.dead = dead;
    this.home = fakeHome(widevine);
    // In a folder of its own: the backend looks beside it for the plugin's old settings folders.
    this.settingsDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "decky-settings-")), "decky-sidetracks");
    fs.mkdirSync(this.settingsDir);
    if (settings) fs.writeFileSync(path.join(this.settingsDir, "settings.json"), JSON.stringify(settings));
    this.pending = new Map();
    this.nextId = 1;
    this.log = "";
    if (dead) return; // like a backend that crashed on import: calls never answer
    this.proc = spawn("python3", [path.join(__dirname, "py_bridge.py")], {
      env: { ...process.env, HARNESS_SETTINGS_DIR: this.settingsDir, HARNESS_HOME: this.home },
    });
    let buf = "";
    this.proc.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.event) {
          this.onEvent?.(msg.event, msg.args);
          continue;
        }
        this.pending.get(msg.id)?.(msg);
        this.pending.delete(msg.id);
      }
    });
    this.proc.stderr.on("data", (d) => (this.log += d));
  }
  call(method, args) {
    if (this.dead) return new Promise(() => {});
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ id, method, args }) + "\n");
    });
  }
  widevineHint() {
    const f = path.join(this.home, ".local/share/Steam/config/htmlcache/WidevineCdm/latest-component-updated-widevine-cdm");
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  }
  settingsFile() {
    const f = path.join(this.settingsDir, "settings.json");
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  }
  stop() {
    this.proc?.kill();
  }
}

/** Serves site/ as GitHub Pages would, at https://krozgrov.github.io/decky-sidetracks/. */
async function servePhoneSite(context) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png" };
  await context.route("https://krozgrov.github.io/**", (r) => {
    let rel = new URL(r.request().url()).pathname.replace(/^\/decky-sidetracks\//, "");
    if (rel === "" || rel.endsWith("/")) rel += "index.html";
    const file = path.join(ROOT, "site", rel);
    if (!file.startsWith(path.join(ROOT, "site")) || !fs.existsSync(file)) return r.fulfill({ status: 404 });
    return r.fulfill({ contentType: types[path.extname(file)] ?? "application/octet-stream", body: fs.readFileSync(file) });
  });
}

async function startPlugin(
  browser,
  { dead = false, blockDirectMedia = false, settings = null, widevine = "none", feedXml = null, sparse = false, musicKit = false } = {},
) {
  const backend = new Backend({ dead, settings, widevine });
  const page = await browser.newPage();
  // Full-length playback: Steam's browser reports Widevine and MusicKit loads (faked).
  if (musicKit) await page.addInitScript(() => (navigator.requestMediaKeySystemAccess = async () => ({})));
  const problems = [];
  const hits = { proxy: [], direct: [] };
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console error: ${m.text()}`);
  });
  await page.exposeFunction("__pyCall", (method, args) => {
    const size = Buffer.byteLength(JSON.stringify(args));
    if (size > DECKY_MESSAGE_LIMIT / 2) {
      problems.push(`${method} sent ${size} bytes to the backend, too close to Decky's limit`);
      return new Promise(() => {});
    }
    return backend.call(method, args);
  });
  backend.onEvent = (event, args) =>
    page.evaluate(([e, a]) => window.__emit(e, a), [event, args]).catch(() => {});

  await page.route("**/*", async (route) => {
    const url = route.request().url();
    const u = new URL(url);
    if (u.host === "harness.local") {
      if (u.pathname === "/") {
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><div id="root"></div><script src="/runtime.js"></script></body></html>`,
        });
      }
      if (u.pathname === "/runtime.js") return route.fulfill({ contentType: "text/javascript", body: fs.readFileSync(RUNTIME) });
      if (u.pathname === "/dist/index.js") return route.fulfill({ contentType: "text/javascript", body: fs.readFileSync(BUNDLE) });
    }
    if (u.host === "127.0.0.1:1337" && u.pathname === "/fetch") {
      const target = u.searchParams.get("fetch_url");
      hits.proxy.push(target);
      if (feedXml && new URL(target).host === "feeds.example.com") {
        return route.fulfill({ status: 200, contentType: "application/rss+xml", body: feedXml });
      }
      const fx = fixtureFor(target, route.request().headers());
      if (fx) return route.fulfill({ status: fx.status, contentType: fx.contentType, body: fx.body });
      problems.push(`unexpected proxied request: ${target}`);
      return route.fulfill({ status: 404, body: "no fixture" });
    }
    if (u.host === "api.music.apple.com") {
      // Straight from Steam's browser, never via Decky's proxy (which logs headers). Apple
      // allows cross-origin requests, so answer like Apple does.
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization,music-user-token",
        "access-control-allow-methods": "GET,OPTIONS",
      };
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      hits.direct.push(url);
      const fx = fixtureFor(url, route.request().headers(), sparse);
      if (fx) return route.fulfill({ status: fx.status, contentType: fx.contentType, body: fx.body, headers: cors });
      problems.push(`unexpected Apple Music API request: ${url}`);
      return route.fulfill({ status: 404, headers: cors, body: "no fixture" });
    }
    if (u.host === "is1-ssl.mzstatic.com") return route.fulfill({ status: 204 }); // artwork
    if (u.host === "js-cdn.music.apple.com") {
      if (musicKit) return route.fulfill({ contentType: "text/javascript", body: FAKE_DECK_MUSICKIT });
      return route.abort(); // MusicKit: not available offline
    }
    const fx = fixtureFor(url);
    if (fx && fx.contentType === "audio/wav") {
      hits.direct.push(url);
      if (blockDirectMedia) return route.abort("blockedbyclient");
      return route.fulfill({ status: 200, contentType: fx.contentType, body: fx.body });
    }
    problems.push(`unexpected direct request: ${url}`);
    return route.abort();
  });

  // Steam's UI runs on https://steamloopback.host, a secure context (Web Crypto needs one)
  await page.goto("https://harness.local/");
  await page.evaluate(() => window.__mount("/dist/index.js"));
  await page.getByText("SideTracks").first().waitFor();
  return { page, backend, problems, hits };
}

const tab = (page, name) => page.getByRole("button", { name, exact: true }).click();
const nowPlayingTime = (page) =>
  page.locator('section[data-panel="Now Playing"] .slider-label').first().textContent();

async function waitForPlayback(page) {
  await page.locator('section[data-panel="Now Playing"]').waitFor();
  // position label moves past 0:00 only when audio is really playing
  await page.waitForFunction(() => {
    const el = document.querySelector('section[data-panel="Now Playing"] .slider-label');
    return el && /^0:0[1-9]/.test(el.textContent);
  }, null, { timeout: 15000 });
}

const scenarios = {
  async "plugin loads and every tab renders"(browser) {
    const ctx = await startPlugin(browser);
    for (const t of ["Music", "Settings", "Podcasts"]) await tab(ctx.page, t);
    await ctx.page.getByText("Your Library").waitFor();
    return ctx;
  },

  async "settings load from the backend and diagnostics pass"(browser) {
    const ctx = await startPlugin(browser);
    await tab(ctx.page, "Settings");
    await ctx.page.getByLabel("Store country").waitFor();
    if (!(await ctx.page.getByRole("button", { name: "Sign in with your phone" }).isDisabled())) {
      throw new Error("phone sign-in should stay disabled in a build without a developer token");
    }
    await ctx.page.getByText("Apple Music sign-in isn't available in this build.").waitFor();
    if (await ctx.page.getByText(/developer token/i).count()) throw new Error("Settings mentions developer tokens");
    await ctx.page.getByRole("button", { name: "Run diagnostics" }).click();
    await ctx.page.getByText("Backend: ok").waitFor();
    await ctx.page.getByText("Apple servers (via Decky): reachable").waitFor();
    await ctx.page.getByLabel("Store country").selectOption("gb");
    await ctx.page.waitForTimeout(300);
    if (ctx.backend.settingsFile().country !== "gb") throw new Error("country not saved by backend");
    return ctx;
  },

  async "music tab opens with Top Songs and one tap plays a preview (no account)"(browser) {
    const ctx = await startPlugin(browser);
    await tab(ctx.page, "Music");
    await ctx.page.getByText("Sign in to see your playlists, albums and artists.", { exact: false }).waitFor();
    await ctx.page.getByText("Top Songs · 30-second previews").waitFor();
    await ctx.page.getByText("Chart Song One").click();
    await ctx.page.getByText("Chart Artist · Apple Music · 30s preview").waitFor();
    await waitForPlayback(ctx.page);
    if (!ctx.hits.direct.some((u) => u.includes("preview-701"))) throw new Error("preview was not requested");
    // the chart is a queue: Next goes to the second song
    await ctx.page.getByRole("button", { name: "Next" }).click();
    await ctx.page.locator('section[data-panel="Now Playing"]').getByText("Chart Song Two").waitFor();
    if (await ctx.page.getByText("Not a track").count()) throw new Error("non-track lookup result shown");
    return ctx;
  },

  async "music search plays a 30-second preview"(browser) {
    const ctx = await startPlugin(browser);
    await tab(ctx.page, "Music");
    await ctx.page.getByLabel("Songs, albums, artists").fill("harness");
    await ctx.page.getByRole("button", { name: "Search", exact: true }).click();
    await ctx.page.getByText("Harness Song One").click();
    await ctx.page.getByText("Test Artist · Apple Music · 30s preview").waitFor();
    await waitForPlayback(ctx.page);
    if (!ctx.hits.direct.some((u) => u.includes("preview-501"))) throw new Error("preview was not requested");
    return ctx;
  },

  async "preview falls back to Decky's media proxy when direct audio is blocked"(browser) {
    const ctx = await startPlugin(browser, { blockDirectMedia: true });
    await tab(ctx.page, "Music");
    await ctx.page.getByLabel("Songs, albums, artists").fill("harness");
    await ctx.page.getByRole("button", { name: "Search", exact: true }).click();
    await ctx.page.getByText("Harness Song Two").click();
    await waitForPlayback(ctx.page);
    if (!ctx.hits.proxy.some((u) => u.includes("preview-502"))) throw new Error("proxy fallback not used");
    // the blocked direct attempt logs a media error; that one is expected
    ctx.problems = ctx.problems.filter((p) => !/ERR_BLOCKED_BY_CLIENT|Failed to load resource/.test(p));
    return ctx;
  },

  async "podcast: browse charts, open show, play, save to library, resume"(browser) {
    const ctx = await startPlugin(browser);
    await ctx.page.getByRole("button", { name: "Browse top charts" }).click();
    await ctx.page.getByText("Hardcore Test History").first().click();
    await ctx.page.getByText("Episode 1: Origins & More").waitFor();
    await ctx.page.getByRole("button", { name: /Add to library/ }).click();
    await ctx.page.getByText("Episode 2: The Sequel").click();
    await waitForPlayback(ctx.page);
    await ctx.page.waitForTimeout(6500); // let it play past the 5s resume threshold
    await ctx.page.locator('section[data-panel="Now Playing"] button').nth(1).click(); // pause -> saves position
    await ctx.page.waitForTimeout(500);
    const s = ctx.backend.settingsFile();
    if (s.subscriptions?.[0]?.feedUrl !== "https://feeds.example.com/history.xml") throw new Error("not added to library");
    if (!(s.progress?.["history-ep-2"] > 0)) {
      throw new Error(`resume position not saved: ${JSON.stringify(s.progress)} (time ${await nowPlayingTime(ctx.page)})`);
    }
    // Back on the Podcasts home: the episode is under Continue listening, with the show in the library.
    await ctx.page.getByRole("button", { name: "← Back" }).click();
    const cont = ctx.page.locator('section[data-panel="Continue listening"]');
    await cont.getByText("Episode 2: The Sequel").waitFor();
    await ctx.page.locator('section[data-panel="Your Library"]').getByText("Hardcore Test History").waitFor();
    const before = Number(s.progress["history-ep-2"]);
    await ctx.page.locator('section[data-panel="Now Playing"] button').nth(3).click(); // stop
    await cont.getByText("Episode 2: The Sequel").click();
    await ctx.page.waitForFunction((min) => {
      const el = document.querySelector('section[data-panel="Now Playing"] .slider-label');
      if (!el) return false;
      const [m, sec] = el.textContent.split(" / ")[0].split(":").map(Number);
      return m * 60 + sec >= min;
    }, before, { timeout: 10000 });
    return ctx;
  },

  async "podcast: every episode of a long show, oldest first, and the order is remembered"(browser) {
    const items = Array.from({ length: 1500 }, (_, i) => {
      const n = 1500 - i; // feeds list the newest first
      const date = new Date(Date.UTC(2020, 0, n)).toUTCString();
      return `<item><title>Chapter ${n}.</title><guid>https://feeds.example.com/long-show/episodes/chapter-${n}</guid><pubDate>${date}</pubDate>
        <enclosure url="https://media.example.com/ch-${n}.mp3" type="audio/mpeg" length="1"/></item>`;
    });
    const feedXml = `<?xml version="1.0"?><rss><channel><title>Long Show</title>${items.join("")}</channel></rss>`;
    const ctx = await startPlugin(browser, { feedXml });
    const { page } = ctx;
    const rows = page.getByText(/^Chapter \d+\.$/);
    const expectRows = async (count, first, last) => {
      await page.waitForFunction((n) => (document.body.innerText.match(/Chapter \d+\./g) ?? []).length === n, count, { timeout: 5000 });
      const titles = await rows.allTextContents();
      if (titles[0] !== `Chapter ${first}.` || titles.at(-1) !== `Chapter ${last}.`) {
        throw new Error(`expected chapters ${first} to ${last}, got ${titles[0]} to ${titles.at(-1)}`);
      }
    };
    const openShow = async () => {
      await page.getByRole("button", { name: "Browse top charts" }).click();
      await page.getByText("Hardcore Test History").first().click();
    };

    await openShow();
    await expectRows(60, 1500, 1441);
    await page.getByRole("button", { name: "Show more episodes (60 of 1500)" }).click(); // touch
    await expectRows(120, 1500, 1381);
    await page.getByRole("button", { name: /Chapter 1382\./ }).focus(); // controller nears the end
    await expectRows(180, 1500, 1321);

    await page.getByLabel("Episode order").selectOption("oldest");
    await expectRows(60, 1, 60);
    await page.getByRole("button", { name: "← Back" }).click();
    await openShow();
    await expectRows(60, 1, 60);
    const saved = ctx.backend.settingsFile().oldestFirst;
    if (JSON.stringify(saved) !== '["https://feeds.example.com/history.xml"]') throw new Error(`order not saved: ${saved}`);
    await page.getByLabel("Episode order").selectOption("newest");
    await expectRows(60, 1500, 1441);
    // All the way to the first chapter, where the button goes away.
    const more = page.getByRole("button", { name: /Show more episodes/ });
    while (await more.count()) await more.click();
    await expectRows(1500, 1500, 1);
    return ctx;
  },

  async "podcast home: Top Podcasts, then the library's genres before other categories"(browser) {
    const ctx = await startPlugin(browser);
    const { page } = ctx;
    const panel = (name) => page.locator(`section[data-panel="${name}"]`);
    const known = ["Top Podcasts", "History", "Comedy", "True Crime", "Fiction", "News", "Society & Culture", "Your Library", "Find podcasts"];
    const expectOrder = async (...expected) => {
      const read = () => page.locator("section[data-panel]").evaluateAll((n) => n.map((x) => x.dataset.panel));
      let order;
      for (let i = 0; i < 50; i++) {
        order = (await read()).filter((p) => known.includes(p)).join();
        if (order === expected.join()) return;
        await page.waitForTimeout(100);
      }
      throw new Error(`expected ${expected}, got ${order}`);
    };
    await expectOrder("Your Library", "Top Podcasts", "Comedy", "True Crime", "Fiction", "News", "Find podcasts");

    // A show without a feed says so; another opens and, once saved, brings its genre to the front.
    await panel("True Crime").getByText("Chart show us 1488").click();
    await page.waitForFunction(() => window.__toasts.some((t) => /no public feed/.test(t.body)));
    await panel("Fiction").getByText("Chart show us 1483").click();
    await page.getByText("Episode 2: The Sequel").waitFor();
    await page.getByRole("button", { name: /Add to library/ }).click();
    await page.getByRole("button", { name: "In library" }).waitFor();
    await page.getByRole("button", { name: "← Back" }).click();
    await expectOrder("Your Library", "Top Podcasts", "History", "Comedy", "True Crime", "Fiction", "Find podcasts");

    // Saved shows come first as artwork; View all lists them with their hosts, and Back returns there.
    await panel("Your Library").getByRole("button", { name: "View all" }).click();
    await panel("Your Library").getByText("Test Host").waitFor();
    await panel("Your Library").getByText("Hardcore Test History").click();
    await page.getByText("Episode 2: The Sequel").waitFor();
    await page.getByRole("button", { name: "← Back" }).click();
    await panel("Your Library").getByText("Test Host").waitFor();
    await page.getByRole("button", { name: "← Back" }).click();
    await panel("Top Podcasts").waitFor();

    // More adds rows; going back to the menu reuses the charts already loaded.
    const top = ctx.hits.proxy.filter((u) => u.endsWith("/us/rss/toppodcasts/limit=25/json")).length;
    if (top !== 1) throw new Error(`Top Podcasts was fetched ${top} times`);
    await page.getByRole("button", { name: "More categories" }).click();
    await expectOrder("Your Library", "Top Podcasts", "History", "Comedy", "True Crime", "Fiction", "News", "Society & Culture", "Find podcasts");

    // Charts follow the store country.
    await tab(page, "Settings");
    await page.getByLabel("Store country").selectOption("gb");
    await tab(page, "Podcasts");
    await panel("Top Podcasts").getByText("Chart show gb all").waitFor();
    return ctx;
  },

  async "podcast: shows followed in Apple Podcasts are added from Apple's own page"(browser) {
    const had = { collectionId: 9001, title: "Followed 1", artist: "Host", artwork: "", feedUrl: "https://feeds.example.com/9001.xml" };
    const ctx = await startPlugin(browser, { settings: { subscriptions: [had] } });
    const { page } = ctx;
    // A stand-in for Apple's web player with the parts the reader relies on: a Shows link only when
    // signed in, and a list that grows by 30 when scrolled to its end.
    const apple = await browser.newPage();
    await apple.route("**/*", (r) => r.fulfill({ contentType: "text/html", body: `<title>Apple Podcasts</title><nav></nav>
      <main style="height:300px;overflow:auto;padding-bottom:200px"></main><script>
      window.signIn = () => (document.querySelector("nav").innerHTML = '<a data-testid="shows" href="/us/library/shows">Shows</a>');
      let n = 0; const main = document.querySelector("main");
      const more = () => { for (let i = 0; i < 30 && n < 75; i++, n++) main.insertAdjacentHTML("beforeend",
        '<p style="height:40px"><a aria-label="Followed ' + n + '" href="/us/podcast/x/id' + (9000 + n) + '">x</a></p>'); };
      document.querySelector("nav").addEventListener("click", (e) => { e.preventDefault(); history.pushState({}, "", "/us/library/shows"); document.title = "Shows"; more(); });
      main.addEventListener("scroll", () => { if (main.scrollTop + main.clientHeight > main.scrollHeight - 5) setTimeout(more, 100); });
      </script>` }));
    let pages = [{ title: "SharedJSContext", url: "https://steamloopback.host/index.html" }];
    await page.route("http://127.0.0.1:1337/fetch?*localhost%3A8080*", (r) => r.fulfill({ json: pages }));
    await page.exposeFunction("__execInTab", async (title, code) => {
      if (title !== (await apple.title())) return { success: false, result: "Tab not found" };
      return { success: true, result: await apple.evaluate(code) };
    });
    const status = (text) => page.getByTestId("apple-podcasts-status").filter({ hasText: text }).waitFor({ timeout: 20000 });
    const count = () => page.getByRole("button", { name: "2. Add the shows I follow" }).click();

    if (await page.getByText("Import from Apple Podcasts").count()) throw new Error("the import is still in the Podcasts tab");
    await tab(page, "Settings");
    await count();
    await status("isn't open");
    await page.getByRole("button", { name: "1. Open Apple Podcasts" }).click();
    await apple.goto(await page.evaluate(() => window.__opened));
    const list = async () => (pages = [{ title: "Elsewhere", url: "https://example.com/?u=https://podcasts.apple.com" }, { title: await apple.title(), url: apple.url() }]);
    await list();
    await count();
    await status("aren't signed in");
    await apple.evaluate(() => window.signIn());
    const following = setInterval(() => list().catch(() => {}), 50); // Steam's list follows the title
    await count();
    await status("Found 75 shows, added 73. 1 show can't be added");
    const titles = () => ctx.backend.settingsFile().subscriptions.map((s) => s.title);
    const expected = ["Followed 0", ...Array.from({ length: 72 }, (_, i) => `Followed ${i + 3}`), "Followed 1"];
    if (titles().join() !== expected.join()) throw new Error(`library: ${titles()}`);
    await count(); // again: nothing twice
    await status("Found 75 shows, added 0.");
    if (titles().length !== 74) throw new Error(`library has ${titles().length} shows`);
    clearInterval(following);
    await tab(page, "Podcasts");
    await page.locator('section[data-panel="Your Library"]').getByText("Followed 74").waitFor();
    await apple.close();
    return ctx;
  },

  async "podcast: a hostile feed can't reach the home network"(browser) {
    // Any request to these hosts lands in ctx.problems as unexpected, failing the scenario.
    const hostile = fs
      .readFileSync(path.join(FIX, "feed.xml"), "utf8")
      .replace("https://media.example.com/history-ep-2.mp3", "http://192.168.1.1/admin.mp3")
      .replace("https://media.example.com/history-ep-1.mp3", "https://intranet.example.com/ep1.mp3")
      .replaceAll("https://is1-ssl.mzstatic.com/test/600x600.jpg", "https://intranet.example.com/art.png"); // public-looking name, private address
    const intranetShow = {
      collectionId: 9,
      title: "Intranet Show",
      artist: "Nobody",
      artwork: "http://router/logo.png",
      feedUrl: "https://intranet.example.com/feed.xml",
      genre: "",
    };
    const ctx = await startPlugin(browser, { feedXml: hostile, settings: { subscriptions: [intranetShow] } });

    // A feed whose public-looking name leads into the home network isn't fetched.
    await ctx.page.locator('section[data-panel="Your Library"]').getByText("Intranet Show").click();
    await ctx.page.getByText("intranet.example.com points at your local network, so SideTracks won't open it.").waitFor();
    await ctx.page.getByRole("button", { name: "← Back" }).click();

    // Episodes that point there don't play, and the feed's artwork isn't loaded.
    await ctx.page.getByRole("button", { name: "Browse top charts" }).click();
    await ctx.page.getByText("Hardcore Test History").first().click();
    await ctx.page.getByText("Episode 2: The Sequel").click();
    await ctx.page.getByText("192.168.1.1 is on your local network, so SideTracks won't open it.").waitFor();
    await ctx.page.getByText("Episode 1: Origins & More").click();
    await ctx.page.getByText("intranet.example.com points at your local network, so SideTracks won't open it.").waitFor();
    await ctx.page.waitForTimeout(500); // give any stray request time to show up
    if (ctx.hits.proxy.some((u) => !/^https:\/\/(itunes\.apple\.com|rss\.marketingtools\.apple\.com|feeds\.example\.com)\//.test(u))) {
      throw new Error(`proxied a request it shouldn't have: ${ctx.hits.proxy.join(", ")}`);
    }
    return ctx;
  },

  async "podcast: a feed with huge text can't break Decky's connection"(browser) {
    // Any message near Decky's limit lands in ctx.problems, failing the scenario.
    const huge = "A".repeat(5 * 1024 * 1024);
    const xml = fs
      .readFileSync(path.join(FIX, "feed.xml"), "utf8")
      .replace("<guid>history-ep-1</guid>", `<guid>${huge}</guid>`)
      .replace("<title>Episode 2: The Sequel</title>",
        `<title>Episode 2: The Sequel ${huge}</title><itunes:image href="https://${"a.".repeat(1000)}example.com/art.png"/>`)
      .replace("</channel>", `<item><title>Unplayable</title><enclosure url="https://media.example.com/${huge}"/></item></channel>`);
    const ctx = await startPlugin(browser, { feedXml: xml });
    await ctx.page.getByRole("button", { name: "Browse top charts" }).click();
    await ctx.page.getByText("Hardcore Test History").first().click();
    // The long id gives way to the episode's address; an episode without a usable address is left out.
    await ctx.page.getByText("Episode 1: Origins & More").click();
    await waitForPlayback(ctx.page);
    if (await ctx.page.getByText("Unplayable").count()) throw new Error("listed an episode with a 5 MB address");
    await ctx.page.getByText("Episode 2: The Sequel").first().click();
    await waitForPlayback(ctx.page);
    await ctx.page.waitForTimeout(6000); // resume points are kept after 5 seconds
    await ctx.page.locator('section[data-panel="Now Playing"] button').nth(3).click(); // stop
    await ctx.page.waitForTimeout(500);
    const saved = Object.values(ctx.backend.settingsFile().history ?? {});
    if (saved.length !== 1 || !/^Episode 2: The Sequel A+$/.test(saved[0].title) || saved[0].title.length !== 500) {
      throw new Error(`unexpected resume points: ${JSON.stringify(saved).slice(0, 300)}`);
    }
    return ctx;
  },

  async "podcast: an oversized feed is cut off, not read to the end"(browser) {
    const huge = `<?xml version="1.0"?><rss><channel><title>Huge</title>${" ".repeat(21 * 1024 * 1024)}</channel></rss>`;
    const ctx = await startPlugin(browser, { feedXml: huge });
    await ctx.page.getByRole("button", { name: "Browse top charts" }).click();
    await ctx.page.getByText("Hardcore Test History").first().click();
    await ctx.page.getByText("Podcast feed is too large").waitFor();
    return ctx;
  },

  async "music library: signed-in user browses playlists and plays a song"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
    });
    // Settings: a valid sign-in offers only Sign out, not another sign-in.
    await tab(ctx.page, "Settings");
    await ctx.page.getByTestId("signin-status").filter({ hasText: "Signed in to Apple Music" }).waitFor();
    await ctx.page.getByRole("button", { name: "Sign out" }).waitFor();
    await ctx.page.waitForTimeout(300); // let the sign-in check answer
    if (await ctx.page.getByRole("button", { name: /Sign in/ }).count()) throw new Error("sign-in offered while signed in");
    await tab(ctx.page, "Music");
    if (await ctx.page.getByText(/Enable full-length songs/).count()) throw new Error("full-length setting shown in Music");
    await ctx.page.getByRole("button", { name: "Playlists" }).click();
    await ctx.page.getByText("Songs for the long drive").waitFor();
    await ctx.page.getByText("Road Trip").click();
    await ctx.page.getByText("Highway Song").click();
    await ctx.page.locator('section[data-panel="Now Playing"]').getByText("Highway Song").waitFor();
    await waitForPlayback(ctx.page); // no MusicKit or Widevine here, so the preview plays
    if (!ctx.hits.direct.some((u) => u.includes("preview-901"))) throw new Error("library preview not requested");
    // The tokens never pass through Decky's proxy, whose debug log records request headers.
    if (ctx.hits.proxy.some((u) => new URL(u).host === "api.music.apple.com")) {
      throw new Error("Apple Music API called through Decky's proxy");
    }
    if (!ctx.hits.direct.some((u) => u.includes("/v1/me/library/playlists"))) throw new Error("library not requested");
    const nowPlaying = await ctx.page.locator('section[data-panel="Now Playing"]').innerHTML();
    if (/\{[whcf]\}/.test(nowPlaying)) throw new Error("Now Playing artwork still has Apple's {w}x{h} template");
    // The playlist is the queue: Next plays its second song.
    await ctx.page.getByRole("button", { name: "Next" }).click();
    await ctx.page.locator('section[data-panel="Now Playing"]').getByText("Exit Ramp").waitFor();
    await ctx.page.waitForFunction(() => {
      const el = document.querySelector('section[data-panel="Now Playing"] .slider-label');
      return el && /^0:0[1-9]/.test(el.textContent);
    }, null, { timeout: 15000 });
    if (!ctx.hits.direct.some((u) => u.includes("preview-902"))) throw new Error("Next did not play the playlist's second song");
    // Repeat all: Next on the last song goes back to the first.
    await ctx.page.getByRole("button", { name: "Repeat off" }).click();
    await ctx.page.getByRole("button", { name: "Repeat all" }).waitFor();
    await ctx.page.getByRole("button", { name: "Next" }).click();
    await ctx.page.locator('section[data-panel="Now Playing"]').getByText("Highway Song").waitFor();
    // Shuffle keeps the current song playing; turning it off again restores the order.
    await ctx.page.getByRole("button", { name: "Shuffle off" }).click();
    await ctx.page.getByRole("button", { name: "Shuffle on" }).click();
    await ctx.page.getByRole("button", { name: "Shuffle off" }).waitFor();
    await ctx.page.locator('section[data-panel="Now Playing"]').getByText("Highway Song").waitFor();
    await ctx.page.getByRole("button", { name: "← Back" }).click();
    await ctx.page.getByRole("button", { name: "← Back" }).click();
    await ctx.page.locator('section[data-panel="Recently Played"]').getByRole("button", { name: "View all" }).click();
    await ctx.page.getByText("Played Yesterday").waitFor();
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music library: full-length playlist plays through and skips"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
      musicKit: true,
    });
    await ctx.page.waitForFunction(() => window.__mkConfigured === true);
    // MusicKit's leftover explicit-content flag is cleared, so explicit songs aren't held back.
    if (await ctx.page.evaluate(() => window.__mk.restrictedEnabled)) throw new Error("explicit restriction not cleared");
    await tab(ctx.page, "Music");
    await ctx.page.getByRole("button", { name: "Playlists" }).click();
    await ctx.page.getByText("Road Trip").click();
    const np = ctx.page.locator('section[data-panel="Now Playing"]');
    // Tapping the second song queues the whole playlist and starts there.
    await ctx.page.getByText("Exit Ramp").click();
    await np.getByText("Exit Ramp").waitFor();
    // Autoplay (similar music after the queue ends) is on by default, like Apple Music.
    if (!(await ctx.page.evaluate(() => window.__mk.autoplayEnabled))) throw new Error("autoplay not turned on");
    let queues = await ctx.page.evaluate(() => window.__mkQueues);
    const q = queues[queues.length - 1];
    if (JSON.stringify(q.items.map((s) => s.id)) !== JSON.stringify(["901", "902"]) || q.startWith !== 1) {
      throw new Error(`playlist not queued in MusicKit: ${JSON.stringify(q)}`);
    }
    await ctx.page.getByRole("button", { name: "Previous" }).click();
    await np.getByText("Highway Song").waitFor();
    await ctx.page.getByRole("button", { name: "Next" }).click();
    await np.getByText("Exit Ramp").waitFor();
    // Play all starts at the top.
    await ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    await np.getByText("Highway Song").waitFor();
    queues = await ctx.page.evaluate(() => window.__mkQueues);
    if (queues[queues.length - 1].startWith !== 0) throw new Error("Play all did not start at the first song");
    // Shuffle and repeat go to MusicKit's own modes.
    const modes = () => ctx.page.evaluate(() => [window.__mk.shuffleMode, window.__mk.repeatMode]);
    await ctx.page.getByRole("button", { name: "Shuffle off" }).click();
    await ctx.page.getByRole("button", { name: "Repeat off" }).click();
    if (JSON.stringify(await modes()) !== "[1,2]") throw new Error(`shuffle/repeat all not set: ${await modes()}`);
    await ctx.page.getByRole("button", { name: "Repeat all" }).click();
    if (JSON.stringify(await modes()) !== "[1,1]") throw new Error(`repeat one not set: ${await modes()}`);
    await ctx.page.getByRole("button", { name: "Repeat one" }).click();
    await ctx.page.getByRole("button", { name: "Shuffle on" }).click();
    if (JSON.stringify(await modes()) !== "[0,0]") throw new Error(`modes not turned off: ${await modes()}`);
    // A song Apple refuses to play is skipped, with a message, instead of stalling the playlist.
    await ctx.page.evaluate(() => (window.__mkRestricted = ["901"]));
    await ctx.page.getByText("Highway Song", { exact: true }).last().click();
    await np.getByText("Exit Ramp").waitFor();
    const toasts = await ctx.page.evaluate(() => window.__toasts.map((t) => t.body).join(" | "));
    if (!/wouldn't play “Highway Song” because it's marked explicit/.test(toasts)) throw new Error(`no skip message: ${toasts}`);
    if (await np.getByText(/explicit/).count()) throw new Error("error left on screen after skipping");
    // A song Apple can't find is left out of the queue; the rest still plays.
    await ctx.page.evaluate(() => {
      window.__mkRestricted = [];
      window.__mkMissing = ["901"];
    });
    await ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    await np.getByText("Exit Ramp").waitFor();
    queues = await ctx.page.evaluate(() => window.__mkQueues);
    const last = queues[queues.length - 1];
    if (JSON.stringify(last.items.map((s) => s.id)) !== JSON.stringify(["902"]) || last.startWith !== 0) {
      throw new Error(`missing song not dropped: ${JSON.stringify(last)}`);
    }
    await ctx.page.waitForFunction(() => window.__toasts.some((t) => /1 song isn't available/.test(t.body)));
    // When every song fails, the reason stays on screen.
    await ctx.page.evaluate(() => {
      window.__mkMissing = [];
      window.__mkRestricted = ["901", "902"];
    });
    await ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    await np.getByText(/“Exit Ramp” because it's marked explicit/).waitFor();
    // Settings → Autoplay off reaches MusicKit and is saved.
    await tab(ctx.page, "Settings");
    const autoplay = ctx.page.getByRole("checkbox", { name: "Autoplay" });
    if (!(await autoplay.isChecked())) throw new Error("Autoplay switch should start on");
    await autoplay.uncheck();
    await ctx.page.waitForTimeout(300);
    if (await ctx.page.evaluate(() => window.__mk.autoplayEnabled)) throw new Error("autoplay not turned off in MusicKit");
    if (ctx.backend.settingsFile().autoplay !== false) throw new Error("autoplay setting not saved");
    return ctx;
  },

  async "music library: a failed song lookup is retried, then explained"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
      musicKit: true,
    });
    await ctx.page.waitForFunction(() => window.__mkConfigured === true);
    await tab(ctx.page, "Music");
    await ctx.page.getByRole("button", { name: "Playlists" }).click();
    await ctx.page.getByText("Road Trip").click();
    const np = ctx.page.locator('section[data-panel="Now Playing"]');
    const playAll = () => ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    const lookups = () => ctx.page.evaluate(() => window.__mkLookups.length);
    const failWith = (list) => ctx.page.evaluate((l) => (window.__mkLookupFailures = l), list);
    await ctx.page.clock.install();
    // "Too many requests", then an answer that isn't JSON: both are tried again and the song plays.
    await failWith([429, "not json"]);
    await playAll();
    await ctx.page.clock.runFor(1500);
    await ctx.page.clock.runFor(3500);
    await ctx.page.waitForFunction(() => window.__mk.playbackState === 2 && window.__mkQueues.length === 1);
    if ((await lookups()) !== 3) throw new Error(`expected 3 lookups: ${await lookups()}`);
    if (await np.getByText(/isn't responding/).count()) throw new Error("error shown after a retry worked");
    // Something else started while waiting to try again: the old request must not take over.
    await failWith([503]);
    await playAll();
    await ctx.page.waitForFunction(() => window.__mkLookups.length === 4);
    await ctx.page.getByText("Exit Ramp").last().click();
    await ctx.page.waitForFunction(() => window.__mkQueues.length === 2);
    await ctx.page.clock.runFor(5000);
    await np.getByText("Exit Ramp").waitFor();
    if ((await ctx.page.evaluate(() => window.__mkQueues.length)) !== 2) throw new Error("replaced request still queued");
    // Apple keeps failing: a readable reason without the web address, and Play starts it again.
    await failWith([502, 502, 502]);
    await playAll();
    await ctx.page.clock.runFor(1500);
    await ctx.page.clock.runFor(3500);
    await np.getByText("Apple Music isn't responding right now. Press Play to try again.").waitFor();
    if (/https?:/.test(await np.innerText())) throw new Error("web address shown to the user");
    await np.getByRole("button").nth(1).click();
    await ctx.page.waitForFunction(() => window.__mkQueues.length === 3);
    await np.getByText("Highway Song").waitFor();
    if (await np.getByText(/isn't responding/).count()) throw new Error("error left on screen after Play");
    if (!/trying again: .*status 429/.test(ctx.backend.log)) throw new Error(`HTTP status not logged: ${ctx.backend.log}`);
    // A refused sign-in isn't retried.
    const before = await lookups();
    await failWith([401]);
    await playAll();
    await np.getByText(/sign-in has expired/).waitFor();
    if ((await lookups()) !== before + 1) throw new Error("expired sign-in retried");
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music library: a song stuck loading is restarted, then skipped"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
      musicKit: true,
    });
    await ctx.page.waitForFunction(() => window.__mkConfigured === true);
    await tab(ctx.page, "Music");
    await ctx.page.getByRole("button", { name: "Playlists" }).click();
    await ctx.page.getByText("Road Trip").click();
    const np = ctx.page.locator('section[data-panel="Now Playing"]');
    await ctx.page.clock.install();
    // Stuck once, as if 3 minutes in: the song starts again from there.
    await ctx.page.evaluate(() => {
      window.__mkStall = ["901"];
      window.__mk.currentPlaybackTime = 180;
    });
    await ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    await np.getByText("Highway Song").waitFor();
    await ctx.page.clock.runFor(16000);
    await ctx.page.waitForFunction(() => window.__mk.playbackState === 2 && window.__mkSeeks.includes(180));
    if (await ctx.page.evaluate(() => window.__mk.queue.position) !== 0) throw new Error("restart moved off the stuck song");
    // Stuck again after the restart: skipped, with a message.
    await ctx.page.evaluate(() => {
      window.__mkStall = ["901", "901"];
      window.__mk.currentPlaybackTime = 0;
    });
    await ctx.page.getByRole("button", { name: "▶ Play all" }).click();
    await ctx.page.clock.runFor(16000);
    await ctx.page.clock.runFor(16000);
    await np.getByText("Exit Ramp").waitFor();
    const toasts = await ctx.page.evaluate(() => window.__toasts.map((t) => t.body).join(" | "));
    if (!/“Highway Song” stopped loading/.test(toasts)) throw new Error(`no skip message: ${toasts}`);
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music library: MusicKit license warnings reach Diagnostics and the Decky log, without tokens"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
      musicKit: true,
    });
    await ctx.page.waitForFunction(() => window.__mkConfigured === true);
    const level = await ctx.page.evaluate(() => window.__mkOptions.logLevel);
    if (level !== 30) throw new Error(`MusicKit not asked for warnings: ${level}`);
    // What MusicKit's player logs when Apple refuses a license renewal.
    await ctx.page.evaluate((jwt) => {
      const log = window.__mkOptions.logHandler;
      log({ level: 2, namespace: "mk/player", message: "debug noise", args: [] });
      const record = { level: 30, namespace: "mk/player", message: "Passing license response error to Hls.js", args: [{ statusCode: 403 }] };
      log(record);
      log(record);
      log({
        level: 40,
        namespace: "mk/player",
        message: "license request failed for https://play.itunes.apple.com/license?token=" + jwt,
        args: [{ errorCode: "MEDIA_LICENSE", message: "Bearer " + jwt, headers: { Authorization: jwt } }],
      });
    }, FAKE_DEV_TOKEN);
    await tab(ctx.page, "Settings");
    await ctx.page.getByRole("button", { name: "Run diagnostics" }).click();
    const panel = ctx.page.getByTestId("playback-log");
    await panel.getByText(/\[player\] Passing license response error to Hls.js status 403/).waitFor();
    await panel.getByText(/MEDIA_LICENSE/).waitFor();
    const text = await panel.innerText();
    if (/debug noise/.test(text)) throw new Error("debug messages kept");
    if ((text.match(/status 403/g) || []).length !== 1) throw new Error(`repeat not folded: ${text}`);
    await ctx.page.waitForTimeout(300);
    const backendLog = ctx.backend.log;
    if (!/MusicKit: \[player\] Passing license response error to Hls.js status 403/.test(backendLog)) {
      throw new Error(`warning not in the Decky log: ${backendLog}`);
    }
    for (const where of [text, backendLog]) {
      if (where.includes("fake-signature") || where.includes("eyJ")) throw new Error(`token leaked: ${where}`);
    }
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music home: recommendations, categories and recent songs"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
    });
    await tab(ctx.page, "Music");
    const panel = (name) => ctx.page.locator(`section[data-panel="${name}"]`);
    await panel("Made for You").getByText("Favorites Mix").waitFor();
    if (await panel("Radio").count()) throw new Error("unsupported station displayed");
    for (const [section, title] of [["Top Picks", "Favorites Mix"], ["Rock Essentials", "The Record"]]) {
      await panel(section).getByText(title).click();
      await panel(title).getByText("Played Yesterday").waitFor();
      await ctx.page.getByRole("button", { name: "← Back" }).click();
    }
    await panel("Recently Played").getByText("Played Yesterday").waitFor();
    if (await ctx.page.getByText("Recently Played", { exact: true }).count() !== 1) {
      throw new Error("Expected exactly one Recently Played heading or shortcut");
    }
    await panel("Recently Played").getByText("Played Yesterday").click();
    await panel("Now Playing").getByText("Played Yesterday").waitFor();
    await waitForPlayback(ctx.page);
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music home: only Top Picks gets regional charts above the library"(browser) {
    const ctx = await startPlugin(browser, {
      sparse: true,
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "fake-music-user-token" },
    });
    await tab(ctx.page, "Music");
    await ctx.page.locator('section[data-panel="Top Playlists"]').getByText("Chart Playlist").waitFor();
    const panels = await ctx.page.locator("section[data-panel]").evaluateAll(nodes => nodes.map(n => n.dataset.panel));
    const order = ["Top Picks", "Recently Played", "Top Albums", "Top Playlists", "Your Library", "Search"];
    if (panels.filter(p => order.includes(p)).join() !== order.join()) throw new Error(panels.join());
    await ctx.page.getByText("Chart Album", { exact: true }).click();
    await ctx.page.getByText("Played Yesterday").waitFor();
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "music library: an expired sign-in says so"(browser) {
    const ctx = await startPlugin(browser, {
      settings: { musicDeveloperToken: FAKE_DEV_TOKEN, musicUserToken: "expired-token" },
    });
    await tab(ctx.page, "Music");
    await ctx.page.getByRole("button", { name: "Albums" }).click();
    await ctx.page.getByText("Your Apple Music sign-in has expired. Sign in again in Settings.").waitFor();
    await tab(ctx.page, "Settings");
    await ctx.page.getByTestId("signin-status").filter({ hasText: "has expired" }).waitFor();
    await ctx.page.getByRole("button", { name: "Sign in again with your phone" }).waitFor();
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED|status of 401/.test(p));
    return ctx;
  },

  async "phone sign-in: QR code, phone signs in with Apple, Deck receives the token"(browser) {
    // Stands in for the token release builds have built in.
    const ctx = await startPlugin(browser, { settings: { musicDeveloperToken: FAKE_DEV_TOKEN } });
    await tab(ctx.page, "Settings");
    await ctx.page.getByRole("button", { name: "Sign in with your phone" }).click();
    const qr = ctx.page.locator("svg[data-signin-url]");
    await qr.waitFor();
    await ctx.page.getByTestId("signin-countdown").waitFor();
    const url = await qr.getAttribute("data-signin-url");
    const u = new URL(url);
    if (u.origin + u.pathname !== SIGNIN_PAGE) throw new Error(`QR points at ${u.origin + u.pathname}`);
    const frag = new URLSearchParams(u.hash.slice(1));
    if (
      frag.get("dt") !== FAKE_DEV_TOKEN ||
      !/^[0-9a-f]{32}$/.test(frag.get("code")) ||
      !/^[A-Za-z0-9_-]{43}$/.test(frag.get("k"))
    ) {
      throw new Error(`bad QR fragment: ${u.hash}`);
    }

    // The phone: its own browser, the real sign-in page, Apple's MusicKit faked.
    const phone = await browser.newContext({ ...require("playwright").devices["iPhone 13"] });
    const ph = await phone.newPage();
    const phoneProblems = [];
    ph.on("pageerror", (e) => phoneProblems.push(`phone page error: ${e.message}`));
    // Includes Content Security Policy violations on the sign-in page
    ph.on("console", (m) => m.type() === "error" && phoneProblems.push(`phone console error: ${m.text()}`));
    await servePhoneSite(phone);
    await phone.route("https://js-cdn.music.apple.com/**", (r) =>
      r.fulfill({ contentType: "text/javascript", body: FAKE_MUSICKIT }),
    );
    // CI machines rarely have a home-network (private) address, which the page insists on.
    // Present the Deck to the phone as 10.0.0.99 and forward that to the real endpoint.
    const realDeck = frag.get("deck");
    const fakeDeck = `http://10.0.0.99:${new URL(realDeck).port}`;
    const sentToDeck = [];
    await phone.route(`${fakeDeck}/**`, async (r) => {
      sentToDeck.push(r.request().url(), r.request().postData() ?? "");
      const res = await r.fetch({ url: r.request().url().replace(fakeDeck, realDeck) });
      await r.fulfill({ response: res });
    });
    frag.set("deck", fakeDeck);
    await ph.goto(`${SIGNIN_PAGE}#${frag}`);
    if ((await ph.evaluate(() => location.hash)) !== "") throw new Error("phone page kept tokens in the URL");
    await ph.getByRole("button", { name: "Sign in with Apple Music" }).click();
    await ph.getByText("Sent to your Deck ✅").waitFor({ timeout: 15000 });
    await phone.close();
    if (phoneProblems.length) throw new Error(phoneProblems.join("\n"));
    // The hop to the Deck is plain HTTP: the token must only cross it encrypted.
    if (!sentToDeck.some((x) => x.includes("sealed"))) throw new Error("phone sent no sealed token");
    if (sentToDeck.some((x) => x.includes("fake-music-user-token"))) throw new Error("token sent to the Deck in the clear");

    // The Deck notices, saves the token and updates the UI.
    await ctx.page.getByText("Signed in ✅").waitFor();
    await ctx.page.getByTestId("signin-status").filter({ hasText: "Signed in to Apple Music" }).waitFor();
    if (ctx.backend.settingsFile().musicUserToken !== "fake-music-user-token") throw new Error("token not saved");
    // MusicKit itself can't load in the harness (no Apple CDN); that warning is expected.
    ctx.problems = ctx.problems.filter((p) => !/MusicKit|musickit|net::ERR_FAILED/.test(p));
    return ctx;
  },

  async "phone sign-in: a forged code is refused and the Deck stays signed out"(browser) {
    // Stands in for the token release builds have built in.
    const ctx = await startPlugin(browser, { settings: { musicDeveloperToken: FAKE_DEV_TOKEN } });
    await tab(ctx.page, "Settings");
    await ctx.page.getByRole("button", { name: "Sign in with your phone" }).click();
    const url = new URL(await ctx.page.locator("svg[data-signin-url]").getAttribute("data-signin-url"));
    const deck = new URLSearchParams(url.hash.slice(1)).get("deck");
    const phone = await browser.newContext();
    const ph = await phone.newPage();
    await ph.goto(`${deck}/callback#code=${"0".repeat(32)}&sealed=attacker`);
    await ph.getByText("Wrong sign-in code. Scan the QR code on the Deck again.").waitFor();
    await phone.close();
    if (ctx.backend.settingsFile().musicUserToken) throw new Error("forged token was saved");
    await ctx.page.getByTestId("signin-countdown").waitFor(); // still waiting for the real phone
    return ctx;
  },

  async "phone sign-in: a token not sealed with the QR code's key is refused"(browser) {
    // Someone on the network who saw the one-time code still can't plant their own token.
    const ctx = await startPlugin(browser, { settings: { musicDeveloperToken: FAKE_DEV_TOKEN } });
    await tab(ctx.page, "Settings");
    await ctx.page.getByRole("button", { name: "Sign in with your phone" }).click();
    const url = new URL(await ctx.page.locator("svg[data-signin-url]").getAttribute("data-signin-url"));
    const frag = new URLSearchParams(url.hash.slice(1));
    const forged = Buffer.alloc(64, 7).toString("base64url");
    const phone = await browser.newContext();
    const ph = await phone.newPage();
    await ph.goto(`${frag.get("deck")}/callback#code=${frag.get("code")}&sealed=${forged}`);
    await ph.getByText("Sent to your Deck ✅").waitFor(); // the backend can't tell; the Deck UI can
    await phone.close();
    await ctx.page.getByTestId("signin-failed").waitFor();
    if (ctx.backend.settingsFile().musicUserToken) throw new Error("forged token was saved");
    return ctx;
  },

  async "full-length songs: toggle on copies Brave's Widevine and offers a Steam restart; off removes it"(browser) {
    const ctx = await startPlugin(browser, { widevine: "source" });
    await ctx.page.evaluate(() => {
      window.SteamClient = { User: { StartRestart: () => (window.__steamRestarted = true) } };
    });
    await tab(ctx.page, "Settings");
    const toggle = ctx.page.getByRole("checkbox", { name: "Full-length songs" });
    await ctx.page.getByText("Uses the Widevine library from Brave.").waitFor();
    await toggle.click(); // controlled toggle: it turns on once the backend answers
    const dialog = ctx.page.getByRole("dialog");
    await dialog.getByText("Restart Steam now?").waitFor();
    await dialog.getByRole("button", { name: "Restart" }).click();
    if (!(await ctx.page.evaluate(() => window.__steamRestarted))) throw new Error("Steam restart not requested");
    await ctx.page.getByText("Turns on after Steam restarts.").waitFor();
    if (!(await toggle.isChecked())) throw new Error("toggle not on after enabling");
    const hint = ctx.backend.widevineHint();
    if (!hint || !hint.Path.endsWith(path.join("WidevineCdm", "4.10.3112.0"))) {
      throw new Error(`hint file wrong: ${JSON.stringify(hint)}`);
    }
    if (!ctx.backend.settingsFile().widevineEnabled) throw new Error("widevineEnabled not saved");
    await toggle.click();
    await ctx.page.getByText("Uses the Widevine library from Brave.").waitFor();
    if (ctx.backend.widevineHint()) throw new Error("hint file left behind after turning off");
    return ctx;
  },

  async "full-length songs: no Widevine library on the Deck says how to get one"(browser) {
    const ctx = await startPlugin(browser, { widevine: "profile" });
    await tab(ctx.page, "Settings");
    await ctx.page.getByText("Install Google Chrome from Discover first.").waitFor();
    if (!(await ctx.page.getByRole("checkbox", { name: "Full-length songs" }).isDisabled())) {
      throw new Error("toggle enabled with no Widevine library to copy");
    }
    return ctx;
  },

  async "dead backend: settings still render and explain the problem"(browser) {
    const ctx = await startPlugin(browser, { dead: true });
    await tab(ctx.page, "Settings");
    await ctx.page.getByText(/Plugin backend did not respond within 10s/).waitFor({ timeout: 15000 });
    await ctx.page.getByRole("button", { name: "Sign in with your phone" }).waitFor();
    // previews don't need the backend at all
    await tab(ctx.page, "Music");
    await ctx.page.getByLabel("Songs, albums, artists").fill("harness");
    await ctx.page.getByRole("button", { name: "Search", exact: true }).click();
    await ctx.page.getByText("Harness Song One").click();
    await waitForPlayback(ctx.page);
    ctx.problems = ctx.problems.filter((p) => !/get_settings failed|settings load failed/.test(p));
    return ctx;
  },
};

(async () => {
  for (const f of [BUNDLE, RUNTIME]) {
    if (!fs.existsSync(f)) throw new Error(`${f} missing: run pnpm build && pnpm build:harness`);
  }
  const only = process.argv[2];
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  let failed = 0;
  for (const [name, run] of Object.entries(scenarios)) {
    if (only && !name.includes(only)) continue;
    let ctx;
    const t0 = Date.now();
    try {
      ctx = await run(browser);
      if (ctx.problems.length) throw new Error(ctx.problems.join("\n  "));
      console.log(`✔ ${name} (${Date.now() - t0} ms)`);
    } catch (e) {
      failed++;
      console.log(`✘ ${name}\n  ${e.message.split("\n").join("\n  ")}`);
      if (ctx?.backend?.log) console.log(`  backend log:\n${ctx.backend.log.replace(/^/gm, "    ")}`);
      const page = ctx?.page ?? browser.contexts().at(-1)?.pages().at(-1);
      if (page) await page.screenshot({ path: path.join(OUT, `fail-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
    } finally {
      ctx?.backend?.stop();
      await ctx?.page?.close().catch(() => {});
    }
  }
  await browser.close();
  console.log(failed ? `\n${failed} scenario(s) failed` : "\nall scenarios passed");
  process.exit(failed ? 1 : 0);
})();
