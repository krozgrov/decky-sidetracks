[![GitHub release](https://img.shields.io/github/release/krozgrov/decky-sidetracks.svg)](https://github.com/krozgrov/decky-sidetracks/releases)
[![GitHub stars](https://img.shields.io/github/stars/krozgrov/decky-sidetracks.svg)](https://github.com/krozgrov/decky-sidetracks/stargazers)
![GitHub License](https://img.shields.io/github/license/krozgrov/decky-sidetracks)

# SideTracks for Steam Deck

<img src="docs/sidetracks-logo.png" alt="SideTracks logo" width="120" height="120">

**Music and podcasts while you play.** SideTracks adds Apple Podcasts and Apple Music to your Steam
Deck's Quick Access Menu (the `…` button), so you can listen without leaving your game. It works on
Steam Deck and other SteamOS devices with [Decky Loader](https://decky.xyz) installed.

---

## Sponsor

If you find SideTracks useful, consider supporting development:

<a href="https://www.buymeacoffee.com/krozgrov" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" style="height: 60px !important;width: 217px !important;"></a>

---

## What's new

### v0.9.0 – Full podcast library and categories

- Shows now list every episode in their feed, not only the latest 60. More episodes load as you
  scroll, or select **Show more episodes**. Some publishers only keep recent episodes in their feed.
- Choose **Newest first** or **Oldest first** for each show, so you can start a story from the
  beginning. SideTracks remembers your choice.
- The Podcasts tab has artwork rows for **Top Podcasts** and categories such as **Comedy** and
  **Fiction**. Genres of the shows in your library come first. No sign-in needed.

### v0.8.4 – Playlist playback fix

- Fixed playlists stopping at 0:00 with "Unable to read body as JSON for https://…". SideTracks now
  looks up a playlist's songs in fewer requests and tries again when Apple Music doesn't answer
  properly.
- If Apple Music still isn't responding, the panel says so in plain words, and **Play** tries again.
  **Settings → Diagnostics** and the Decky log show the error code Apple sent.
- A song that appears twice in a playlist no longer makes playback start at the wrong song.

Earlier releases are in the [changelog](CHANGELOG.md).

---

# **Podcast Features**

- Browse **Top Podcasts** and categories such as **Comedy**, **True Crime** and **Fiction** in artwork rows.
  Genres of the shows in your library come first. No sign-in needed.
- Search for any show
- Add shows to **Your Library**
- Browse every episode in a show's feed, newest or oldest first. SideTracks remembers the order for
  each show, so you can start a story from the beginning.
- **Continue listening** picks up exactly where you stopped
- Play at 0.5× to 3× speed

---

# **Apple Music Features**

- Play 30-second previews of any song, or of today's Top Songs. No Apple Music subscription needed.
- Sign in for **Top Picks**, **Recently Played** and personalized categories such as **Made for You**.
  Select an album or playlist to browse tracks, or a recent song to play it.
- Use **Your Library** to browse **your playlists, albums, artists and recently
  played** songs (see [Signing in to Apple Music](#signing-in-to-apple-music-optional))
- With an Apple Music subscription, turn on **full-length songs** (see
  [Full-length songs](#full-length-songs))

Audio keeps playing when you close the menu or switch games, and it mixes with your game's sound.
Use the Now Playing controls at the top of SideTracks to pause, skip, seek and change the volume.

---

# **Installation**

## Prerequisites

1. A Steam Deck or other SteamOS device.
2. [Decky Loader](https://decky.xyz) installed.

## Install from ZIP

1. Download **`decky-sidetracks.zip`** from the
   [latest release](https://github.com/krozgrov/decky-sidetracks/releases/latest).
2. On your Deck, open the Quick Access Menu (`…`) → **Decky** → ⚙️ Settings. Turn on
   **Developer mode**, then go to the **Developer** tab and choose **Install plugin from ZIP file**.
3. Open the Quick Access Menu again and find **SideTracks** in the Decky tab.

---

# **Configuration**

## Signing in to Apple Music (optional)

You don't need to sign in for podcasts or song previews.

To see your own library, open **Settings** in SideTracks and choose **Sign in with your phone**:

1. A QR code appears on your Deck.
2. Scan it with your phone's camera. Your phone must be on the same Wi-Fi as your Deck.
3. Tap **Sign in with Apple Music** and sign in with your Apple Account.
4. Your phone says **Sent to your Deck**, then the Deck says **Signed in ✅** and the QR code closes.

The QR code only works for 5 minutes, and only once. Your sign-in goes straight from your phone to
your Deck over your home network, encrypted with a one-time key from the QR code.

## Full-length songs

Apple Music only sends full songs to a browser with Widevine, the copy protection Netflix and
Spotify also use. Steam's built-in browser supports Widevine but doesn't come with it, so songs play
as 30-second previews until you turn on full-length songs:

1. Install **Google Chrome** (or **Brave**) from Discover in Desktop Mode, and open it once. That
   gives your Deck the Widevine library.
2. Sign in to Apple Music in SideTracks (above). Full songs need an Apple Music subscription.
3. In SideTracks, open **Settings** and turn on **Full-length songs**.
4. Choose **Restart** when asked, or **Later**: full songs start the next time Steam or your Deck
   starts. That first start takes a little longer than usual.

SideTracks copies the Widevine library Chrome already downloaded into Steam's browser data. It
doesn't download anything or change Steam's own files. To undo it, turn the same switch off. If you
clear Steam's web browser data, SideTracks puts the copy back the next time it loads.

---

# **Privacy**

SideTracks talks only to Apple's services and to the podcast feeds you choose. Your library, resume
points and sign-in are stored only on your Deck.

---

# License

MIT License – see [LICENSE](LICENSE) for details.

SideTracks is an unofficial, independent project. It is not affiliated with, endorsed by, or
sponsored by Apple Inc. Apple Music and Apple Podcasts are trademarks of Apple Inc., used here only
to describe what SideTracks works with.

SideTracks is built with the help of AI coding tools (Claude Code), with a human in the loop: every
change is reviewed by a person, checked by automated tests and tried on a real Steam Deck before
release.

---

# Support

For issues or feature requests, open an issue:
https://github.com/krozgrov/decky-sidetracks/issues

Include the output of **Settings → Run diagnostics** in SideTracks.

## Troubleshooting

- **Nothing loads.** Check that your Deck is online. **Settings → Run diagnostics** shows what's
  working.
- **Songs still stop at 30 seconds.** Check the **Full-length songs** switch in Settings says
  **On.**, and **Settings → Run diagnostics** shows **Widevine DRM: available** and **MusicKit
  signed in: yes**. After a Steam update, choose **Update Widevine** if it's offered, or update
  Chrome in Discover.
- **Explicit songs won't play ("marked explicit"), even though they play on your iPhone.** Apple
  Music on the web has its own parental controls, separate from your iPhone's Screen Time, and
  SideTracks follows them. On a computer, open [music.apple.com](https://music.apple.com), click
  your profile (bottom left) → **Settings**, and under **Parental Controls** allow **Explicit**
  for Music. Then in SideTracks choose **Settings → Sign out** and sign in again with your phone.
- **The QR code expired.** Close it and choose **Sign in with your phone** again.
- **Your phone says it can't reach your Deck.** Make sure both are on the same Wi-Fi network (not a
  guest network).

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and
[docs/DECKY_PLATFORM_NOTES.md](docs/DECKY_PLATFORM_NOTES.md).
