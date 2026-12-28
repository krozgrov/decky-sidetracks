# SideTracks: developer guide

Technical details that used to live in the README. Users don't need any of this.

## Installing from source

```bash
pnpm install
pnpm build
# copy to the device (Decky's plugin folder is ~/homebrew/plugins)
rsync -av --exclude node_modules ./ deck@steamdeck:~/homebrew/plugins/decky-sidetracks/
ssh deck@steamdeck 'sudo systemctl restart plugin_loader'
```


## Apple Music sign-in and full-length playback

Apple only allows full-length Apple Music playback outside its own apps through **MusicKit JS**, which
needs two things:

1. **A developer token.** It identifies SideTracks to Apple. Users never see it: release builds
   make a fresh one from SideTracks' MusicKit key and build it into `dist/index.js`
   (`tools/embed_developer_token.py`, run by the Build workflow's release job). Set it up once:
   - In the Apple Developer portal, register a **Media ID** with **MusicKit**, then create a key
     under **Keys** with **Media Services** linked to it. Download the `.p8` file (once only) and
     keep it in a password manager.
   - Run `bash tools/configure_github.sh`. It creates an environment named `release` that only
     `main` may use, a ruleset that stops `v*` tags being moved or deleted, and turns on
     immutable releases. Then add three secrets to that environment (Settings → Environments →
     release): `MUSICKIT_KEY_P8` (the whole `.p8` file), `MUSICKIT_KEY_ID`, `MUSICKIT_TEAM_ID`.
     Only the Build workflow's release job uses that environment, and only on `main` when there
     is a new version to publish, so pull requests and tags can't read the key.
   - Each token lasts 180 days. The **Apple Music token check** workflow fails, and GitHub emails
     you, when the latest release is 150 days old: publish a new release before then.
   - Without the secrets, builds work but Apple Music sign-in is unavailable. For local testing,
     make a token with `tools/generate_developer_token.py` and put it in the plugin's
     `settings.json` as `"musicDeveloperToken"`.
   - The key must never be committed. The token in a release is visible to anyone who unpacks
     the zip; that is normal for MusicKit apps. If it's abused, revoke the key in the portal,
     create a new one, update the secrets and publish a release.
2. **Your Apple Music sign-in, from your phone.** Apple's sign-in popup can't open inside Game Mode
   (see `docs/DECKY_PLATFORM_NOTES.md`), so in **Settings** choose **Sign in with your phone**. The
   Deck shows a QR code; scan it with a phone on the same Wi-Fi, tap **Sign in with Apple Music**
   and sign in. The phone hands the sign-in back to the Deck and the QR code closes.

   How it stays safe: the Deck listens only on your local network, only for 5 minutes, and only
   for one sign-in with a random one-time code from the QR code. The QR code also carries a
   one-time encryption key: the phone encrypts Apple's token with it before sending it to the
   Deck, so the token never crosses the network in the clear, and only the Deck's UI can read
   it. Everything travels in the URL fragment, which browsers never send to a web server, and
   the phone page only talks to a private (home-network) address.

   The phone page is `site/signin/index.html` and `signin.js`, published by GitHub Pages at
   `https://krozgrov.github.io/decky-sidetracks/signin/`. You can host the page on any HTTPS site instead and set
   `signinPageUrl` in the plugin's `settings.json`.

3. **Widevine in Steam's browser.** Full Apple Music tracks are Widevine-encrypted. Steam's browser
   (CEF, Chromium 126) has Chrome's Linux Widevine support built in but ships no library, so
   **Settings → Full-length songs** copies the one Flathub Chrome or Brave already has into Steam's
   browser profile and writes the hint file Chromium reads at startup. One Steam restart follows.
   Details and the exact paths are in `docs/DECKY_PLATFORM_NOTES.md` section 7. Without it, songs
   play as 30-second previews; previews and podcasts never need DRM.

Podcasts never need any of this. Podcast episodes are ordinary audio files from each show's public RSS
feed.

## How it works

```
Quick Access Menu (React, @decky/ui)
 ├─ Podcasts tab ──► Decky fetchNoCors ──► iTunes Search / Lookup, Apple top charts, RSS feeds
 │                   (feed XML parsed in the UI)
 ├─ Music tab ─────► Decky fetchNoCors ──► iTunes Search (previews)
 │                └► MusicKit JS v3 (full catalog, needs tokens)
 ├─ Player (module-level HTMLAudioElement, Decky media proxy fallback; or MusicKit)
 └─ Python backend (main.py) ──► settings.json (library, resume positions, tokens)
```

| Path | What it does |
|---|---|
| `main.py` | Backend: stores settings, podcast library and resume positions |
| `src/lib/apple.ts` | Apple search, charts and feeds via Decky's `fetchNoCors` |
| `src/lib/applePodcasts.ts` | Reads the shows followed in Apple Podcasts from Apple's web player |
| `src/lib/feed.ts` | Parses podcast RSS feeds with the browser's XML parser |
| `src/lib/player.ts` | Playback engine shared by podcasts, previews and MusicKit |
| `src/lib/musickit.ts` | Loads and wraps MusicKit JS |
| `src/lib/library.ts` | Your Apple Music library (Apple Music API) |
| `src/components/*` | Quick Access Menu UI |
| `src/components/ApplePodcastsImport.tsx` | Settings → Import from Apple Podcasts |
| `src/components/FullLengthSongs.tsx` | Settings → Full-length songs (Widevine for Steam's browser) |
| `tools/generate_developer_token.py` | Makes a MusicKit developer token from your `.p8` key |
| `tests/` | Backend unit tests and the end-to-end UI harness (`tests/ui`) |
| `docs/DECKY_PLATFORM_NOTES.md` | Decky and Steam platform rules this plugin follows, with sources |

Settings are stored in `~/homebrew/settings/decky-sidetracks/settings.json`. Your developer and user
tokens are stored there in plain text, so treat that file like a password.

## Development

```bash
pnpm install
pnpm watch          # rebuild on change
pnpm typecheck
python3 -m unittest discover tests
pnpm build && pnpm build:harness && pnpm test:ui   # end-to-end harness in Chromium
```


## Apple Music library

`src/lib/library.ts` calls the Apple Music API (`api.music.apple.com/v1/me/...`) through Decky's
`fetchNoCors` with the developer token and the Music User Token: library playlists, albums, artists
and recently played tracks. Songs play in full through MusicKit when MusicKit is signed in and
Steam's browser has Widevine (`fullPlayback()` in `src/components/MusicTab.tsx`), otherwise as
30-second previews (`include=catalog` supplies the preview links).
