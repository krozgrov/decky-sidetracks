# Changelog

What changed in each SideTracks release, newest first. Downloads are on the
[Releases page](https://github.com/krozgrov/decky-sidetracks/releases).

## v0.10.2 – Safer podcasts and sign-out

- A broken or malicious podcast feed with a huge title, episode ID or address can no longer cut off
  Decky's connection for all your plugins.
- Signing out now also removes your Apple Music sign-in from settings left behind by the plugin's
  earlier names. If you've already signed out, this happens the next time SideTracks loads.

## v0.10.1 – Apple Podcasts import moves to Settings

- **Import from Apple Podcasts** (beta) is now in **Settings**. Do both steps again whenever you want to
  bring in shows you've followed since.
- The import now suggests signing in to Apple with your password, because a passkey from another
  device may not connect.

## v0.10.0 – Import your Apple Podcasts shows

- **Beta**: add the shows you follow in Apple Podcasts to **Your Library**. In the Podcasts tab, open
  Apple Podcasts and sign in on Apple's own page, then select **Add the shows I follow**. Run it again
  after you follow new shows. SideTracks reads only the names and IDs of your shows, never your
  password or sign-in.
- **Your Library** is now near the top of the Podcasts tab as an artwork row. Select **View all** for
  the full list.

## v0.9.0 – Full podcast library and categories

- Shows now list every episode in their feed, not only the latest 60. More episodes load as you
  scroll, or select **Show more episodes**. Some publishers only keep recent episodes in their feed.
- Choose **Newest first** or **Oldest first** for each show, so you can start a story from the
  beginning. SideTracks remembers your choice.
- The Podcasts tab has artwork rows for **Top Podcasts** and categories such as **Comedy** and
  **Fiction**. Genres of the shows in your library come first. No sign-in needed.

## v0.8.4 – Playlist playback fix

- Fixed playlists stopping at 0:00 with "Unable to read body as JSON for https://…". SideTracks now
  looks up a playlist's songs in fewer requests and tries again when Apple Music doesn't answer
  properly.
- If Apple Music still isn't responding, the panel says so in plain words, and **Play** tries again.
  **Settings → Diagnostics** and the Decky log show the error code Apple sent.
- A song that appears twice in a playlist no longer makes playback start at the wrong song.

## v0.8.3 – Buffering fix

- Fixed songs getting stuck on buffering after a long listening session. If a full-length song
  keeps loading, SideTracks starts it again where it stopped, and skips to the next song if it
  gets stuck again.
- When a song gets stuck, **Settings → Diagnostics** and the Decky log now show the reason Apple's
  MusicKit gave, so the cause can be tracked down.

## v0.8.2 – Recently Played

- Fixed duplicate **Recently Played** entries in the Music tab. Select **View all** below the
  artwork row to open the full list of recent songs.

## v0.8.1 – Apple Music categories

- Personalized categories now appear directly below **Recently Played**, above **Your Library** and **Search**.
- When fewer than two categories appear beyond Top Picks, SideTracks also shows **Top Albums** and
  **Top Playlists** from your Apple Music region when available.

## v0.8.0 – Apple Music recommendations

- Sign in to browse **Top Picks**, **Recently Played** and personalized categories in horizontal
  artwork rows. Select a recent song to play it or open an album or playlist to choose a track.
- If Apple Music doesn't send a Top Picks section, SideTracks builds one from your recommendations.
  Radio stations aren't included.

## v0.7.1 – Maintenance

- Updated the build and test tools, including TypeScript 7, Decky UI 5 and Playwright.
  Playback and settings are unchanged.

## v0.7.0 – Autoplay

- **Added**: Autoplay. When a song, album or playlist ends, similar music keeps playing, like the
  Apple Music app. It's on by default; turn it off in **Settings → General → Autoplay**.
  Full-length songs only.
- **Docs**: Troubleshooting explains how to allow explicit songs if Apple Music refuses them.

## v0.6.1 – Explicit songs play

- **Fixed**: Albums and playlists with explicit songs failed with "One or more items could not be
  resolved", and explicit songs could be refused as restricted, even when your account allows them.
- **Changed**: A song Apple Music won't play is skipped with a short message saying why, instead
  of stopping playback.
- **Added**: Settings → Diagnostics shows whether explicit songs are allowed.

## v0.6.0 – Playlists play through, shuffle and repeat

- **Fixed**: Playing a song from one of your playlists or albums played only that song, and Next
  did nothing. The whole playlist or album now plays in order, and Next and Previous move through it.
- **Added**: **Play all** at the top of a playlist or album.
- **Added**: Shuffle and repeat buttons in Now Playing for music. Repeat goes from all, to one song,
  to off.
- **Fixed**: Playlists and albums with more than 100 songs now show every song (up to 1,000).

## v0.5.6 – Changelog

- **Changed**: Notes for every release are now in the changelog; the README shows
  the latest two. The plugin itself is unchanged from v0.5.5.

## v0.5.5 – Charts load again

- **Fixed**: Top Songs and the podcast charts failed to load ("HTTP 502") because Apple moved its
  chart service to a new address. SideTracks now uses the new address.

## v0.5.4 – More hardening

- **Changed**: Podcast artwork whose address leads into your home network isn't loaded, the same
  check feeds and episodes already get.
- **Changed**: Settings and Widevine files are always written as new files, so a link left in
  their place can't redirect them, and settings copies left by older versions of the plugin are
  made readable only by your user account.
- **Changed**: After you sign in on your phone, it says **Sent to your Deck**; the Deck confirms
  when it's signed in.

## v0.5.3 – Security hardening

- **Changed**: Phone sign-in encrypts your Apple Music sign-in with a one-time key from the QR
  code, so it never crosses your network in the clear. Update SideTracks before signing in again:
  older versions can't sign in with the new sign-in page.
- **Changed**: Podcast feeds, episodes and artwork that point at your home network (your router or
  other devices) are refused, and very large feeds are cut off at 20 MB.
- **Changed**: Your settings file, which holds your Apple Music sign-in, is readable only by your
  user account, and your sign-in no longer appears in Decky's logs.
- **Changed**: Turning full-length songs on or off only ever touches SideTracks' own copy of
  Widevine.
- **Fixed**: The Deck's sign-in page shows "Finishing sign-in…" instead of a stray code.

## v0.5.2 – New logo

- **Added**: SideTracks has a logo, and Apple's sign-in window on your phone now shows it.
- **Added**: A [SideTracks home page](https://krozgrov.github.io/decky-sidetracks/) with download
  and install links.
- **Changed**: Shorter sign-in text on the Music tab.

## v0.5.1 – Tidier Settings and album art

- **Changed**: Settings shows **Sign in again with your phone** only when your Apple Music sign-in
  has expired.
- **Changed**: **Full-length songs** is a single switch in Settings. Turning it on offers to restart
  Steam now or later.
- **Fixed**: Now Playing shows album art for full-length songs instead of a grey box.
- **Fixed**: Album and playlist artwork no longer fails to load for some items.

## v0.5.0 – Full-length songs

- **Added**: With an Apple Music subscription, play full-length songs instead of 30-second previews.
  See [Full-length songs](README.md#full-length-songs).
