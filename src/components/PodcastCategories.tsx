import { ButtonItem, PanelSection, PanelSectionRow } from "@decky/ui";
import { toaster } from "@decky/api";
import { useEffect, useRef, useState } from "react";
import { ChartShow, Genre, libraryGenres, lookupPodcast, Podcast, podcastChart } from "../lib/backend";
import { ArtworkRow } from "./ArtworkRow";

/** Apple's main podcast categories, in the order they are offered. */
const CATEGORIES: Genre[] = [
  { id: 1303, name: "Comedy" },
  { id: 1488, name: "True Crime" },
  { id: 1483, name: "Fiction" },
  { id: 1489, name: "News" },
  { id: 1324, name: "Society & Culture" },
  { id: 1502, name: "Leisure" },
  { id: 1487, name: "History" },
  { id: 1545, name: "Sports" },
  { id: 1309, name: "TV & Film" },
  { id: 1533, name: "Science" },
  { id: 1318, name: "Technology" },
  { id: 1310, name: "Music" },
  { id: 1304, name: "Education" },
  { id: 1512, name: "Health & Fitness" },
  { id: 1321, name: "Business" },
  { id: 1301, name: "Arts" },
  { id: 1305, name: "Kids & Family" },
  { id: 1314, name: "Religion & Spirituality" },
  { id: 1511, name: "Government" },
];
/** Category rows shown at first, and added by "More categories". */
export const CATEGORY_ROWS = 4;

function ChartRow({ title, genre, large, onSelect }: {
  title: string;
  genre?: number;
  large?: boolean;
  onSelect: (show: ChartShow) => void;
}) {
  const [shows, setShows] = useState<ChartShow[]>([]);
  useEffect(() => {
    let active = true;
    podcastChart(genre)
      .then((s) => active && setShows(s))
      .catch(() => undefined); // no row: the library and search still work
    return () => {
      active = false;
    };
  }, [genre]);
  if (!shows.length) return null;
  const tiles = shows.map((s) => ({ title: s.title, artwork: s.artwork, onClick: () => onSelect(s) }));
  return <ArtworkRow title={title} tiles={tiles} large={large} />;
}

/**
 * Top Podcasts, then category charts: the genres of the shows in the library first (the most common
 * one leading), then Apple's main categories. `library` is null until it has loaded.
 */
export function PodcastCategories({ library, rows, onMore, onOpen }: {
  library: Podcast[] | null;
  rows: number;
  onMore: () => void;
  onOpen: (podcast: Podcast) => void;
}) {
  const [mine, setMine] = useState<Genre[] | null>(null);
  useEffect(() => {
    if (!library) return;
    let active = true;
    libraryGenres(library)
      .catch(() => [])
      .then((g) => active && setMine(g));
    return () => {
      active = false;
    };
  }, [library]);

  const opening = useRef(false);
  const select = async (show: ChartShow) => {
    if (opening.current) return;
    opening.current = true;
    try {
      onOpen(await lookupPodcast(show.id));
    } catch (e) {
      toaster.toast({ title: show.title, body: e instanceof Error ? e.message : String(e) });
    } finally {
      opening.current = false;
    }
  };

  // Wait for the library's genres, so rows don't change places after they appear.
  const own = (mine ?? []).slice(0, CATEGORY_ROWS).map((g) => CATEGORIES.find((c) => c.id === g.id) ?? g);
  const categories = mine ? [...own, ...CATEGORIES.filter((c) => !own.some((o) => o.id === c.id))] : [];

  return (
    <>
      <ChartRow title="Top Podcasts" large onSelect={select} />
      {categories.slice(0, rows).map((c) => (
        <ChartRow key={c.id} title={c.name} genre={c.id} onSelect={select} />
      ))}
      {rows < categories.length ? (
        <PanelSection>
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={onMore}>
              More categories
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      ) : null}
    </>
  );
}
