import { Artwork, TwoLine } from "./Artwork";
import { DialogButton, Focusable, ButtonItem, PanelSection, PanelSectionRow, Spinner, TextField } from "@decky/ui";
import { toaster } from "@decky/api";
import { useEffect, useState } from "react";
import { getMusicUserToken, getSettings, searchSongs, Song, topSongs, withTimeout } from "../lib/backend";
import * as lib from "../lib/library";
import * as mk from "../lib/musickit";
import { developerToken } from "../lib/token";
import { player, Track } from "../lib/player";
import { ListRow } from "./ListRow";

type Row = { key: string; title: string; subtitle: string; artwork: string; play: () => void };

const songTrack = (s: Song): Track => ({
  id: s.id,
  source: "preview",
  title: s.title,
  subtitle: s.artist,
  artwork: s.artwork,
  url: s.previewUrl,
  duration: 30,
});

/** Rows that play in order: tapping one queues the rest after it. */
const previewRows = (songs: Song[]): Row[] => {
  const playable = songs.filter((s) => s.previewUrl);
  const tracks = playable.map(songTrack);
  return playable.map((s, i) => ({
    key: s.id,
    title: s.title,
    subtitle: `${s.artist} · ${s.album}`,
    artwork: s.artwork,
    play: () => player.playList(tracks, i),
  }));
};

/** Full songs need MusicKit signed in and Widevine in Steam's browser; otherwise MusicKit plays previews. */
const fullPlayback = () => mk.isConfigured() && mk.isAuthorized() && mk.hasWidevine();

/** Play a library song in full when MusicKit works, otherwise its 30-second preview. */
function playLibrarySongs(songs: lib.LibraryItem[], i: number) {
  const s = songs[i];
  // The whole list goes to MusicKit as its queue, so a playlist or album plays through
  // and next/previous move within it. Songs with no catalog id (uploads) can't be queued.
  const full = songs.filter((x) => x.catalogId);
  const at = full.indexOf(s);
  if (fullPlayback() && at >= 0) {
    void player.playAppleMusicList(
      full.map((x) => ({ id: x.catalogId!, kind: "songs", title: x.title, subtitle: x.subtitle, artwork: x.artwork })),
      at,
    );
    return;
  }
  const playable = songs.filter((x) => x.previewUrl);
  const start = playable.indexOf(s);
  if (start < 0) {
    toaster.toast({ title: s.title, body: "No preview available for this song." });
    return;
  }
  player.playList(
    playable.map((x) => ({
      id: x.id,
      source: "preview",
      title: x.title,
      subtitle: x.subtitle,
      artwork: x.artwork,
      url: x.previewUrl,
      duration: 30,
    })),
    start,
  );
}

// Keep public charts between menu opens. Personal pages stay within the signed-in tab.
let cachedTop: Song[] | null = null;


interface View {
  key: string;
  title: string;
  load: () => Promise<lib.LibraryItem[]>;
}

function LibraryView({ cache, view, tokens, onOpen, onBack }: {
  cache: Map<string, lib.LibraryItem[]>;
  view: View;
  tokens: lib.Tokens;
  onOpen: (v: View) => void;
  onBack: () => void;
}) {
  const [items, setItems] = useState<lib.LibraryItem[] | null>(cache.get(view.key) ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cache.has(view.key)) return;
    view
      .load()
      .then((r) => {
        cache.set(view.key, r);
        setItems(r);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [view.key]);

  const songs = (items ?? []).filter((x) => x.kind === "song");
  const open = (item: lib.LibraryItem) => {
    if (item.kind === "song") playLibrarySongs(songs, songs.indexOf(item));
    else onOpen({ key: `${item.kind}:${item.id}`, title: item.title, load: () => lib.contents(item, tokens) });
  };

  return (
    <PanelSection title={view.title}>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={onBack}>
          ← Back
        </ButtonItem>
      </PanelSectionRow>
      {error ? <PanelSectionRow><div style={{ color: "#ff6b6b" }}>{error}</div></PanelSectionRow> : null}
      {!items && !error ? <PanelSectionRow><Spinner style={{ height: 32 }} /></PanelSectionRow> : null}
      {items?.length === 0 ? <PanelSectionRow><div>Nothing here yet.</div></PanelSectionRow> : null}
      {songs.length > 1 ? (
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => playLibrarySongs(songs, 0)}>
            ▶ Play all
          </ButtonItem>
        </PanelSectionRow>
      ) : null}
      {items?.map((item) => (
        <PanelSectionRow key={item.id}>
          <ListRow artwork={item.artwork} title={item.title} subtitle={item.subtitle} onClick={() => open(item)} />
        </PanelSectionRow>
      ))}
    </PanelSection>
  );
}

export function MusicTab({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Row[] | null>(cachedTop ? previewRows(cachedTop) : null);
  const [heading, setHeading] = useState("Top Songs");
  const [loading, setLoading] = useState(false);
  const [tokens, setTokens] = useState<lib.Tokens | null>(null);
  const [stack, setStack] = useState<View[]>([]);

  useEffect(() => {
    withTimeout(Promise.all([getSettings(), getMusicUserToken()]))
      .then(([s, user]) => {
        const dev = developerToken(s.musicDeveloperToken);
        if (dev && user.trim()) setTokens({ developerToken: dev, userToken: user.trim() });
      })
      .catch(() => undefined);
    if (cachedTop) return;
    setLoading(true);
    topSongs(20)
      .then((songs) => {
        cachedTop = songs;
        setRows(previewRows(songs));
      })
      .catch((e) => {
        console.error("[sidetracks] top songs failed", e);
        setRows([]);
        toaster.toast({ title: "Music", body: `Couldn't load Top Songs: ${e}` });
      })
      .finally(() => setLoading(false));
  }, []);

  const [cache] = useState(() => new Map<string, lib.LibraryItem[]>());
  const [groups, setGroups] = useState<lib.MusicShelf[]>([]);
  const [charts, setCharts] = useState<lib.MusicShelf[]>([]);
  const [recent, setRecent] = useState<lib.LibraryItem[]>([]);
  useEffect(() => {
    if (!tokens) return;
    let active = true;
    lib.recommendations(tokens).then(async (data) => {
      if (!active) return;
      setGroups(data);
      if (data.length < 3) {
        const fallback = await lib.catalogCharts(tokens);
        const titles = new Set(data.map((group) => group.title.toLowerCase()));
        if (active) setCharts(fallback.filter((group) => !titles.has(group.title.toLowerCase())));
      }
    }).catch(() => { /* Keep the library available when recommendations are offline. */ });
    lib.recentlyPlayed(tokens).then((data) => {
      if (active) setRecent(data);
    }).catch(() => { /* The full history button retries and displays errors. */ });
    return () => { active = false; };
  }, [tokens]);

  const artworkRow = ({ title, items }: lib.MusicShelf, index: number) => {
    if (!tokens || !items.length) return null;
    const size = index === 0 ? 108 : 84;
    const songs = items.filter((item) => item.kind === "song");
    return (
      <PanelSection title={title} key={index}>
        <PanelSectionRow>
          <div onFocus={(event) => event.target.scrollIntoView({ block: "nearest", inline: "nearest" })}>
            <Focusable flow-children="horizontal"
              style={{ display: "flex", gap: 8, overflowX: "auto", padding: "8px 4px" }}>
              {items.map((item, i) => (
                <DialogButton
                  key={`${item.id}:${i}`}
                  aria-label={item.title}
                  style={{ flex: "0 0 auto", minWidth: 0, width: size + 8, height: "auto", padding: 4, lineHeight: 1.3 }}
                  onClick={() => {
                    if (item.kind === "song") playLibrarySongs(songs, songs.indexOf(item));
                    else setStack([{
                      key: `catalog:${item.storefront}:${item.kind}:${item.id}`,
                      title: item.title,
                      load: () => lib.contents(item, tokens),
                    }]);
                  }}
                >
                  <Artwork src={item.artwork} size={size} style={{ marginBottom: 5 }} />
                  <TwoLine title={item.title} />
                </DialogButton>
              ))}
            </Focusable>
          </div>
        </PanelSectionRow>
        {index === -1 && shelf("recent", title, lib.recentlyPlayed, "View all")}
      </PanelSection>
    );
  };

  if (tokens && stack.length) {
    const view = stack[stack.length - 1];
    return (
      <LibraryView
        cache={cache}
        key={view.key}
        view={view}
        tokens={tokens}
        onOpen={(v) => setStack([...stack, v])}
        onBack={() => setStack(stack.slice(0, -1))}
      />
    );
  }

  const shelf = (key: string, title: string, load: (t: lib.Tokens) => Promise<lib.LibraryItem[]>, label = title) => (
    <PanelSectionRow key={key}>
      <ButtonItem layout="below" onClick={() => tokens && setStack([{ key, title, load: () => load(tokens) }])}>
        {label}
      </ButtonItem>
    </PanelSectionRow>
  );

  const search = async () => {
    if (!query.trim()) return;
    setLoading(true);
    setHeading(`Results for “${query}”`);
    try {
      if (fullPlayback()) {
        const items = await mk.search(query, 8);
        setRows(
          items.map((i) => ({
            key: `${i.kind}:${i.id}`,
            title: i.title,
            subtitle: `${i.kind.slice(0, -1)} · ${i.subtitle}`,
            artwork: i.artwork,
            play: () => player.playAppleMusic(i),
          })),
        );
      } else {
        setRows(previewRows(await searchSongs(query, 25)));
      }
    } catch (e) {
      toaster.toast({ title: "Music", body: String(e) });
      setRows([]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      {groups[0] && artworkRow(groups[0], 0)}
      {artworkRow({ title: "Recently Played", items: recent }, -1)}
      {[...groups.slice(1), ...charts].map((group, i) => artworkRow(group, i + 1))}
      <PanelSection title="Your Library">
        {tokens ? (
          <>
            {shelf("playlists", "Playlists", lib.playlists)}
            {!recent.length && shelf("recent", "Recently Played", lib.recentlyPlayed)}
            {shelf("albums", "Albums", lib.albums)}
            {shelf("artists", "Artists", lib.artists)}
          </>
        ) : (
          <>
            <PanelSectionRow>
              <div style={{ fontSize: 12, opacity: 0.75 }}>
                Sign in to see your playlists, albums and artists.
              </div>
            </PanelSectionRow>
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={onOpenSettings}>
                Sign in to Apple Music…
              </ButtonItem>
            </PanelSectionRow>
          </>
        )}
      </PanelSection>
      <PanelSection title="Search">
        <PanelSectionRow>
          <TextField
            label="Songs, albums, artists"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") search();
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" disabled={!query.trim()} onClick={search}>
            Search
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
      {loading || rows ? (
        <PanelSection title={fullPlayback() ? heading : `${heading} · 30-second previews`}>
          {loading ? <PanelSectionRow><Spinner style={{ height: 32 }} /></PanelSectionRow> : null}
          {!loading && rows?.length === 0 ? <PanelSectionRow><div>Nothing found.</div></PanelSectionRow> : null}
          {!loading &&
            rows?.map((r) => (
              <PanelSectionRow key={r.key}>
                <ListRow artwork={r.artwork} title={r.title} subtitle={r.subtitle} onClick={r.play} />
              </PanelSectionRow>
            ))}
        </PanelSection>
      ) : null}
    </>
  );
}
