# Decky Loader and Steam platform notes

The rules this plugin follows, each checked against a primary source. Read this before
changing how the plugin talks to the network, the backend or the Steam UI.

Sources:
- Decky Loader source: <https://github.com/SteamDeckHomebrew/decky-loader>
  (`backend/pyinstaller.spec`, `backend/decky_loader/plugin/sandboxed_plugin.py`,
  `backend/decky_loader/plugin/plugin.py`, `backend/decky_loader/utilities.py`,
  `frontend/src/plugin-loader.tsx`)
- Official plugin template: <https://github.com/SteamDeckHomebrew/decky-plugin-template>
- Decky wiki (plugin development, store submission): <https://wiki.deckbrew.xyz>
- Types: `node_modules/@decky/api/dist/index.d.ts`, `node_modules/@decky/ui`

## 1. The Python backend runs in Decky's frozen Python

Decky Loader is a PyInstaller binary. `main.py` is executed by **that** interpreter, which
contains only the standard-library modules Decky itself imports, plus the `hiddenimports`
in `pyinstaller.spec` (`logging.handlers`, `sqlite3`, `http.server`, `socketserver`,
`configparser`). Your system Python and `pip` are irrelevant on the device.

- Importing a module that isn't bundled fails at load. `sandboxed_plugin.py` then logs
  `Failed to start <plugin>!` and exits the backend process.
- A dead backend **does not return an error to the UI**: `plugin.execute_method` waits for
  the socket forever, so every `callable()` hangs. Always wrap calls in a timeout.
- Third-party Python packages must be vendored in `py_modules/` (added to `sys.path`).

**This plugin's rule:** `main.py` stores data, runs the short-lived phone sign-in endpoint and copies
the Widevine library for full-length songs (section 7),
using only `asyncio`, `socket`, `json`, `os`, `time`, `typing` (and `sys`/`platform` for
diagnostics). Decky's own event loop is asyncio, which depends on `socket`, so both are always
bundled. No `http.server`, `hmac` or `secrets`. `tests/test_backend.py` enforces the allowlist.
Settings hold the Apple Music sign-in, so `settings.json` is owner-only (0600). On load the
plugin also tightens copies left in the folders older versions used (`decky-sidetrack`,
`decky-apple-music`), and once it has its own settings file it takes the sign-in out of them, so
signing out leaves no copy behind.

## 2. The `decky` module

Only names defined in `decky_loader/plugin/imports/decky.py` exist, for example
`DECKY_PLUGIN_SETTINGS_DIR`, `DECKY_PLUGIN_RUNTIME_DIR`, `DECKY_PLUGIN_LOG_DIR`,
`DECKY_PLUGIN_DIR`, `DECKY_USER_HOME`, `logger`, `emit`. There is no `DECKY_SETTINGS_DIR`.

## 3. Calling the backend (`api_version: 1`)

- `Plugin()` is instantiated, then `_main()` runs as a task. Calls can arrive before
  `_main` finishes, so load state lazily.
- `callable("name")(a, b)` calls `await plugin.name(a, b)` with positional args decoded
  from JSON. The return value goes through `json.dumps`, so return JSON types only.
- An exception becomes a rejected promise in the UI with `str(e)` as the message.
- Methods starting with `_` can't be called from the UI.

## 4. Network access from the UI: `fetchNoCors`

`fetchNoCors(url, init)` from `@decky/api` sends the request through Decky's own backend
(`/fetch` route, aiohttp with certifi). It avoids CORS and certificate problems and needs
no Python in the plugin. Headers are passed as a plain object. This plugin uses it for
Apple's public catalog and for podcast feeds (`src/lib/apple.ts`).

The one exception is the signed-in Apple Music API (`src/lib/library.ts`). Decky's proxy logs
the final request headers at debug level, which would write the developer token and the Music
User Token into Decky's logs. Apple's API answers cross-origin requests with
`Access-Control-Allow-Origin: *` and allows the `Authorization` and `Music-User-Token`
headers (MusicKit JS depends on it), so these requests use plain `fetch` from Steam's browser,
with no cookies or referrer.

Decky 3.3.1 streams the response body to the UI, and an `AbortSignal` in `init` reaches the
underlying `fetch`. So `apple.ts` reads bodies in chunks with a byte cap (20 MB for feeds,
counted after decompression) and puts the whole download, not just the headers, under one
20-second deadline. Cancelling the reader or aborting stops the transfer.

### 4a. Addresses from podcast feeds

Anyone can write a podcast feed, and both Decky's proxy and Steam's browser fetch from the Deck
itself, so a hostile feed could aim them at the user's router or other home services.
`src/lib/urlPolicy.ts` applies one policy to feed addresses, episode audio and artwork:

- `allowedUrl` refuses non-HTTP(S) schemes, user names or passwords in the address, and
  hosts written as a local destination: private, loopback, link-local, CGNAT, multicast
  and reserved IPv4 ranges, IPv6 outside global unicast, `localhost`, `.local`, `.lan`,
  `.home.arpa` and similar names, and single-label names such as `router`.
- `checkDestination` also asks the backend's `check_host`, which resolves the name with
  `asyncio`'s `getaddrinfo` and refuses it if any address is non-public (`main.py`, without
  the `ipaddress` module Decky's Python lacks). Feeds and podcast episodes use this. Previews
  come from Apple's catalog and only get `allowedUrl`, so they still play with the backend down.
- Artwork, drawn as a CSS background, gets `allowedUrl` and, unless the host is Apple's
  `mzstatic.com`, `checkDestination` before it's drawn (`src/components/Artwork.tsx`); hosts that
  passed recently are drawn at once. Its normalized `href` is used, which can't contain a quote
  or line break, so it can't escape `url("…")`.

Feed text also reaches the backend: episode ids (`get_progress`), titles and addresses
(`save_progress`) and host names (`check_host`). Decky's UI and backend talk over one WebSocket shared by
all plugins, which closes when a message reaches 4 MiB (aiohttp's default; Decky 3.3.1 and 4.0.0). The UI
then resends every unanswered call on each reconnect, so one oversized call cuts off every plugin until
Steam's UI reloads. `src/lib/feed.ts` limits titles, ids and addresses, `allowedUrl` refuses addresses over
4096 characters and host names over 253, and `save_progress` limits them again. The UI harness fails any
scenario that sends the backend more than 2 MiB at once.

What the plugin can't do: Decky's proxy follows redirects itself, and it and Steam's browser
resolve names again after the check. A feed host that redirects to, or briefly re-resolves to
(DNS rebinding), a home-network address isn't caught. Closing that needs Decky Loader to check
destinations, including on each redirect. Tests: `OutsideAddressTests` in
`tests/test_backend.py` and the two hostile-feed scenarios in the UI harness (its backend
answers DNS from a fixed table in `tests/ui/py_bridge.py`).

## 5. Audio and other media

- Play audio in the UI with an `HTMLAudioElement` created at module scope. It keeps playing
  while the Quick Access Menu is closed and a game runs.
- Decky's `getExternalResourceURL(url)` returns a proxied URL that Decky's source describes
  as "useful for audio/video streams". The proxy forwards request headers (including
  `Range`, so seeking works). The player tries the direct URL first and falls back to this
  proxy if the element reports an error (`src/lib/player.ts`).

## 6. Frontend bundle

- Build with `@decky/rollup`. It maps `react`, `react/jsx-runtime`, `react-dom` and
  `@decky/ui` to Steam's globals (`SP_REACT`, `SP_JSX`, `SP_REACTDOM`, `DFL`) and must
  produce a **single** `dist/index.js`. Don't use dynamic `import()`, which would split it.
- `tsconfig.json` uses `"jsx": "react-jsx"`, matching the template.
- Use `@decky/ui` components for anything focusable so controller navigation works.

## 7. Steam UI limits relevant to Apple Music

- **Popups:** the Steam UI isn't a normal browser tab. Decky opens external pages with
  `Navigation.NavigateToExternalWeb(url)`, not `window.open`. MusicKit's `authorize()`
  relies on a popup that reports back to its opener, so signing in to Apple Music from
  Game Mode is not expected to work. The plugin uses a phone sign-in instead (section 7a).
- **DRM:** full Apple Music tracks need Widevine. Confirmed on a Deck (December 2026):
  - Steam's browser (`~/.local/share/Steam/steamrt64/libcef.so`, Chromium 126) contains Chrome's
    Linux Widevine code (`chrome/common/media/cdm_registration.cc`, "Registering hinted
    Widevine") but no `libwidevinecdm.so`, so `requestMediaKeySystemAccess("com.widevine.alpha")`
    fails and MusicKit plays 30-second previews.
  - Its profile is `~/.local/share/Steam/config/htmlcache` (the folder with `Local State`;
    Steam passes it as `-cachedir`). Chromium reads `<profile>/WidevineCdm/latest-component-updated-widevine-cdm`
    (JSON `{"Path": "<profile>/WidevineCdm/<version>"}`) **at browser startup**. The hint must be
    inside `WidevineCdm`; in the profile root it is ignored, and a path outside
    `<profile>/WidevineCdm` isn't trusted.
  - The library comes from a browser the user already has: Flathub Chrome bundles it at
    `/var/lib/flatpak/app/com.google.Chrome/current/active/files/extra/WidevineCdm` (4.10.3112.0,
    CDM interface 10, which Chromium 126 loads). Chrome's own profile only has an empty
    `WidevineCdm` file. Brave downloads versions into its profile's `WidevineCdm/<version>`.
  - With the copy and the hint in place, Steam restarted (the first start is slower), Diagnostics
    reports Widevine available and Apple Music plays full tracks through MusicKit. No sandbox flags
    were needed.
  - Linux has no Widevine VMP check, so no signing is involved. A Steam update that moves to a
    Chromium needing a newer CDM interface would show "not available" again until a newer
    library is copied (Settings offers **Update Widevine**).
  - `main.py` does the copy with `os` only (`widevine_*` methods), records what it copied in
    `WidevineCdm/.sidetracks` and only ever removes its own copies.
  - Anything that can write Steam's profile can edit that marker, so only strict version names
    (digits and dots, such as `4.10.3112.0`) count from it, and each one only ever names
    `WidevineCdm/<version>`. A `WidevineCdm` that is a link is refused, removal never follows
    links, and a source folder containing links isn't copied. Files are written through a
    fresh exclusive, no-follow create (`O_EXCL | O_NOFOLLOW`), so a link planted at a copy or
    temporary path is replaced, never written through. `settings.json` is saved the same way.
  - A source library must be a plain file (not a link) owned by this user or root that no other
    user can modify. Nothing stronger is possible: Linux Widevine libraries carry no signature the
    plugin could check, and Chrome's and Brave's user folders are writable by the Deck user anyway.
  - Widevine can stop handing MusicKit keys partway through a long listening session (a known
    MusicKit JS problem with Widevine license renewal; Safari's FairPlay doesn't have it). MusicKit
    then sits loading with no error. `player.ts` restarts a song that has been loading for
    `STALL_MS` at the point it stopped, and skips it if it stalls again.
  - MusicKit renews each song's Widevine license itself: when Apple's license answer carries
    `renew-after`, it opens a new key session at that time and sends a `renew` request. It has no
    public call to renew early, and a failed renewal is only logged, at warning level. So
    `musickit.ts` configures MusicKit with `logLevel: 30` and a `logHandler`, keeps the last 20
    warnings and playback errors for Settings → Diagnostics, and sends them to the Decky log through
    `log_playback`. Only the message, error code and HTTP status are kept, and JWTs, URL queries
    and long base64 runs are replaced first: MusicKit's logged objects can carry both tokens.

  - Given song ids, MusicKit's `setQueue` looks them up 16 at a time, all at once, ignores the HTTP
    status and fails the whole queue with "Unable to read body as JSON for https://…" if one answer
    is empty or HTML (429, 5xx, 401). So `playSongs` in `musickit.ts` looks songs up itself with
    `instance.api.music`, 100 at a time, retries temporary failures and hands MusicKit the loaded
    songs as `items`. The failed request's HTTP status goes to Diagnostics and the Decky log.

  30-second previews and podcasts are plain audio files and need neither an account nor DRM.

## 7a. Phone sign-in (QR code)

1. `start_phone_signin()` opens an asyncio HTTP endpoint on the Deck's LAN address (never
   `0.0.0.0`), on a random port, with a random 128-bit one-time code and a 5-minute expiry.
2. The UI makes a fresh 256-bit AES-GCM key with Web Crypto (`src/lib/pairing.ts`; Steam's UI
   at `https://steamloopback.host` is a secure context) and shows a QR code for
   `<signinPageUrl>#deck=http://<ip>:<port>&code=<code>&dt=<developer token>&k=<key>`.
   The page is HTTPS (MusicKit sign-in needs a secure origin), so it is hosted on GitHub Pages.
3. The phone page (`site/signin/signin.js`) checks the Deck address is a private IPv4 address,
   the code is 32 hex characters and the key is there, runs `MusicKit.authorize()`, encrypts
   the token with the key (random 12-byte IV, the code as additional data), then navigates to
   `http://<deck>/callback#code=..&sealed=..`. A top-level navigation from HTTPS to a local
   HTTP address is allowed where a `fetch` would be blocked as mixed content.
4. The Deck's `/callback` page posts the fragment to `/pair` on its own origin. The backend
   compares the code in constant time, uses it up before writing any reply, closes the
   endpoint (single use) and calls `decky.emit("phone_signin", {"ok": true, "sealed": ..})`.
   It never sees the token and needs no crypto module.
5. The modal decrypts the sealed token with the key it kept in memory and saves it with
   `set_setting`. A token that doesn't decrypt (forged, damaged, or sealed for another
   sign-in) is refused; the code is already used up, so the user starts again.

The HTTP hop only ever carries the code and ciphertext. Everything travels in URL fragments,
which are never sent to a server, and both pages remove them from the address bar straight
away. The sign-in page's Content Security Policy allows scripts only from itself and Apple's
MusicKit CDN, and network requests only to Apple. Tests: `PhoneSigninTests` in
`tests/test_backend.py` and the three phone sign-in scenarios in the UI harness (a second
browser plays the phone; the harness serves the Deck UI over `https://` like Steam does).

## 7b. Focus highlight in list rows

A bare `DialogButton` used as a full-width row draws its focus glow past its edges and over
the rows around it. Rows are built on `Field` (`focusable`, `highlightOnFocus`, `onActivate`),
Steam's own QAM row, which highlights inside its bounds (`src/components/ListRow.tsx`).

## 7c. Shows followed in Apple Podcasts

The Apple Music API has no podcast endpoints (`Unknown library resource type 'podcasts'`), and the
service Apple's web player uses (`amp-api.podcasts.apple.com`) answers 401 to SideTracks' developer
token (checked December 2026). So `src/lib/applePodcasts.ts` reads the list from Apple's own page:

- The user signs in at `podcasts.apple.com` in Steam's browser. `fetchNoCors` reads the browser's page
  list at `http://localhost:8080/json` (as Decky does) to find that page's title, and Decky's
  `executeInTab` runs a short script in it. Page addresses can hold sign-in codes: never log or keep them.
- The script returns show names and ids only. It must not read cookies, storage or tokens.
- `/library/shows` can't be opened by address; the page's own **Shows** link has to be clicked, and it
  exists only when signed in. More shows load when the scrolling panel reaches its very end.
- Confirmed on a Steam Deck in December 2026: password sign-in completes in Steam's browser, though Apple
  answered "There was an error. Please try later" on one try first. A passkey from another device
  (QR code, needs Bluetooth on both) hung at "Connecting…".
- Apple can change this page at any time. The import only adds shows, so a failure loses nothing.

## 8. Packaging and distribution

Zip layout (from the template README):

```
decky-sidetracks/
  dist/index.js      required
  package.json       required
  plugin.json        required
  main.py            required when there's a Python backend
  LICENSE            required
  README.md          optional
```

For the Decky plugin store: the template asks for pnpm v9 in CI and for the template's
license to be kept at the bottom of `LICENSE` when a plugin is derived from it.

## 9. How we test without a device

- `python -m unittest discover tests`: backend logic, the import allowlist, and every
  public method called the way Decky calls it (JSON in, `json.dumps` out).
- `pnpm build && pnpm build:harness && pnpm test:ui`: runs the real `dist/index.js` in
  Chromium with stand-ins for Steam's React, `@decky/ui` and Decky's loader API.
  `main.py` runs behind it through `tests/ui/py_bridge.py`, which copies Decky's loading
  and messaging code. Apple's services are answered from `tests/ui/fixtures`.
  Scenarios: every tab renders, settings and diagnostics, a preview plays, the proxy
  fallback, previews playing as a queue, the podcast flow with library, resume and
  Continue listening, a long show's full episode list in both orders, podcast categories, importing shows from a stand-in for Apple's page, the signed-in Apple Music library (and an expired sign-in), phone sign-in (a second browser
  plays the phone, with Apple's MusicKit faked) and a forged code, and a dead backend.

What only a device can confirm: Steam's real CSP and media policy, controller focus and
navigation, MusicKit loading and DRM, and Apple's live responses.
