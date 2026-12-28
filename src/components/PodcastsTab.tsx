import { ButtonItem, DropdownItem, PanelSection, PanelSectionRow, Spinner, TextField } from "@decky/ui";
import { toaster } from "@decky/api";
import { useEffect, useMemo, useState } from "react";
import { FaCheck, FaPlus } from "react-icons/fa";
import {
  Episode,
  Feed,
  getContinueListening,
  getSettings,
  getSubscriptions,
  HistoryItem,
  loadFeed,
  Podcast,
  searchPodcasts,
  setSetting,
  subscribe,
  topPodcasts,
  unsubscribe,
  withTimeout,
} from "../lib/backend";
import { orderEpisodes } from "../lib/feed";
import { formatTime, player } from "../lib/player";
import { ApplePodcastsImport } from "./ApplePodcastsImport";
import { ArtworkRow } from "./ArtworkRow";
import { ListRow } from "./ListRow";
import { CATEGORY_ROWS, PodcastCategories } from "./PodcastCategories";

function fmtDate(ts: number) {
  return ts ? new Date(ts * 1000).toLocaleDateString() : "";
}

function playEpisode(podcast: Podcast, feed: Feed, ep: Episode) {
  const nearEnd = ep.duration && ep.position > ep.duration - 30;
  player.play({
    id: ep.guid,
    source: "podcast",
    title: ep.title,
    subtitle: podcast.title || feed.title,
    artwork: ep.artwork || podcast.artwork,
    url: ep.url,
    duration: ep.duration,
    startAt: nearEnd ? 0 : ep.position,
    feedUrl: podcast.feedUrl,
  });
}

function resume(h: HistoryItem) {
  player.play({
    id: h.guid,
    source: "podcast",
    title: h.title,
    subtitle: h.show,
    artwork: h.artwork,
    url: h.url,
    duration: h.duration,
    startAt: h.position,
    feedUrl: h.feedUrl,
  });
}

const timeLeft = (h: HistoryItem) =>
  h.duration ? `${formatTime(Math.max(0, h.duration - h.position))} left` : `stopped at ${formatTime(h.position)}`;

/** Shows can have thousands of episodes: draw this many rows at a time to keep the menu quick. */
const PAGE = 60;
/** With a controller, the next rows are added when the focus gets this close to the end. */
const NEAR_END = 10;

const ORDERS = [
  { data: "newest", label: "Newest first" },
  { data: "oldest", label: "Oldest first" },
];

function EpisodeList({ podcast, onBack }: { podcast: Podcast; onBack: () => void }) {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subscribed, setSubscribed] = useState(false);
  const [oldestFirst, setOldestFirst] = useState<string[]>([]);
  const [shown, setShown] = useState(PAGE);

  useEffect(() => {
    // The saved order comes first, so the list doesn't flip over after it appears.
    Promise.all([loadFeed(podcast.feedUrl), getSettings().catch(() => null)])
      .then(([f, s]) => {
        setOldestFirst(s?.oldestFirst ?? []);
        setFeed(f);
      })
      .catch((e) => setError(String(e)));
    getSubscriptions().then((subs) => setSubscribed(subs.some((s) => s.feedUrl === podcast.feedUrl)));
  }, [podcast.feedUrl]);

  const oldest = oldestFirst.includes(podcast.feedUrl);
  const episodes = useMemo(() => orderEpisodes(feed?.episodes ?? [], oldest), [feed, oldest]);
  const showMore = () => setShown((n) => n + PAGE);

  const setOrder = (order: string) => {
    const others = oldestFirst.filter((u) => u !== podcast.feedUrl);
    const next = order === "oldest" ? [...others, podcast.feedUrl] : others;
    setOldestFirst(next);
    setShown(PAGE);
    setSetting("oldestFirst", next).catch(() => undefined);
  };

  const toggleSub = async () => {
    if (subscribed) await unsubscribe(podcast.feedUrl);
    else await subscribe(podcast);
    setSubscribed(!subscribed);
    toaster.toast({ title: podcast.title, body: subscribed ? "Removed from library" : "Added to library" });
  };

  return (
    <PanelSection title={podcast.title}>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={onBack}>
          ← Back
        </ButtonItem>
      </PanelSectionRow>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={toggleSub}>
          {subscribed ? <><FaCheck /> In library</> : <><FaPlus /> Add to library</>}
        </ButtonItem>
      </PanelSectionRow>
      {error ? <PanelSectionRow><div style={{ color: "#ff6b6b" }}>{error}</div></PanelSectionRow> : null}
      {!feed && !error ? <PanelSectionRow><Spinner style={{ height: 32 }} /></PanelSectionRow> : null}
      {feed && episodes.length > 1 ? (
        <PanelSectionRow>
          <DropdownItem
            label="Episode order"
            rgOptions={ORDERS}
            selectedOption={oldest ? "oldest" : "newest"}
            onChange={(o) => setOrder(o.data)}
          />
        </PanelSectionRow>
      ) : null}
      {feed && episodes.slice(0, shown).map((ep, i) => (
        <PanelSectionRow key={`${i}-${ep.guid}`}>
          <ListRow
            artwork={ep.artwork || podcast.artwork}
            title={ep.title}
            subtitle={[
              fmtDate(ep.published),
              ep.duration ? formatTime(ep.duration) : "",
              ep.position ? `resume ${formatTime(ep.position)}` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => playEpisode(podcast, feed, ep)}
            onGamepadFocus={i >= shown - NEAR_END && shown < episodes.length ? showMore : undefined}
          />
        </PanelSectionRow>
      ))}
      {shown < episodes.length ? (
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={showMore}>
            Show more episodes ({shown} of {episodes.length})
          </ButtonItem>
        </PanelSectionRow>
      ) : null}
    </PanelSection>
  );
}

export function PodcastsTab() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Podcast[] | null>(null);
  const [library, setLibrary] = useState<Podcast[] | null>(null);
  const [categoryRows, setCategoryRows] = useState(CATEGORY_ROWS);
  const [heading, setHeading] = useState("");
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Podcast | null>(null);
  const [viewAll, setViewAll] = useState(false);
  const [recent, setRecent] = useState<HistoryItem[]>([]);

  const loadLibrary = () => {
    withTimeout(getSubscriptions()).then(setLibrary).catch(() => setLibrary((l) => l ?? []));
  };

  useEffect(() => {
    loadLibrary();
    getContinueListening().then(setRecent).catch(() => undefined);
  }, [open]);

  const run = async (fn: () => Promise<Podcast[]>, title: string) => {
    setLoading(true);
    setHeading(title);
    try {
      setResults(await fn());
    } catch (e) {
      toaster.toast({ title: "Apple Podcasts", body: String(e) });
      setResults([]);
    } finally {
      setLoading(false);
    }
  };

  if (open) return <EpisodeList podcast={open} onBack={() => setOpen(null)} />;

  if (viewAll) {
    return (
      <PanelSection title="Your Library">
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => setViewAll(false)}>
            ← Back
          </ButtonItem>
        </PanelSectionRow>
        {library?.map((p) => (
          <PanelSectionRow key={p.feedUrl}>
            <ListRow artwork={p.artwork} title={p.title} subtitle={p.artist} onClick={() => setOpen(p)} />
          </PanelSectionRow>
        ))}
      </PanelSection>
    );
  }

  return (
    <>
      {recent.length ? (
        <PanelSection title="Continue listening">
          {recent.slice(0, 5).map((h) => (
            <PanelSectionRow key={h.guid}>
              <ListRow artwork={h.artwork} title={h.title} subtitle={`${h.show} · ${timeLeft(h)}`} onClick={() => resume(h)} />
            </PanelSectionRow>
          ))}
        </PanelSection>
      ) : null}

      {library?.length ? (
        <ArtworkRow
          title="Your Library"
          large
          tiles={library.map((p) => ({ title: p.title, artwork: p.artwork, onClick: () => setOpen(p) }))}
        >
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => setViewAll(true)}>
              View all
            </ButtonItem>
          </PanelSectionRow>
        </ArtworkRow>
      ) : (
        <PanelSection title="Your Library">
          <PanelSectionRow>
            <div style={{ fontSize: 12, opacity: 0.7 }}>Open a show and choose “Add to library” to keep it here.</div>
          </PanelSectionRow>
        </PanelSection>
      )}

      <ApplePodcastsImport onImported={loadLibrary} />

      <PodcastCategories
        library={library}
        rows={categoryRows}
        onMore={() => setCategoryRows((n) => n + CATEGORY_ROWS)}
        onOpen={setOpen}
      />

      <PanelSection title="Find podcasts">
        <PanelSectionRow>
          <TextField
            label="Show name or topic"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") run(() => searchPodcasts(query), `Results for “${query}”`);
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" disabled={!query.trim()} onClick={() => run(() => searchPodcasts(query), `Results for “${query}”`)}>
            Search
          </ButtonItem>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => run(() => topPodcasts(25), "Top 25 podcasts")}>
            Browse top charts
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>

      {loading || results ? (
        <PanelSection title={heading}>
          {loading ? <PanelSectionRow><Spinner style={{ height: 32 }} /></PanelSectionRow> : null}
          {!loading && results?.length === 0 ? <PanelSectionRow><div>No podcasts found.</div></PanelSectionRow> : null}
          {!loading &&
            results?.map((p) => (
              <PanelSectionRow key={p.feedUrl}>
                <ListRow artwork={p.artwork} title={p.title} subtitle={p.artist} onClick={() => setOpen(p)} />
              </PanelSectionRow>
            ))}
        </PanelSection>
      ) : null}

    </>
  );
}
