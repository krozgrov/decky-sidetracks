/**
 * Reads the shows followed in Apple Podcasts from Apple's own web player, open in Steam's browser.
 *
 * Apple has no public API for them, and its podcast service refuses SideTracks' Apple Music
 * credentials. So the user signs in on Apple's page, and Decky runs a short script in that page to
 * read the show names and ids it lists. The script never touches cookies, storage or tokens.
 */
import { executeInTab, fetchNoCors } from "@decky/api";

export const APPLE_PODCASTS_URL = "https://podcasts.apple.com/us/home";
const HOST = "podcasts.apple.com";
/** Where Steam's browser lists its open pages; Decky itself uses the same address. */
const PAGES_URL = "http://localhost:8080/json";

export interface FollowedShow {
  id: string;
  title: string;
}

export interface PageState {
  signedIn: boolean;
  onShows: boolean;
  shows: FollowedShow[];
}

/**
 * One short step in Apple's page: go to Shows if needed, otherwise scroll so it loads more, and
 * report what is listed. A string, so the build can't add helpers the page doesn't have.
 */
export const READ_SHOWS = `(() => {
  if (location.hostname !== "${HOST}") return "";
  const link = document.querySelector('a[data-testid="shows"][href*="/library/shows"]');
  const onShows = /\\/library\\/shows\\/?$/.test(location.pathname);
  const found = new Map();
  if (link && !onShows) link.click();
  if (link && onShows) {
    const links = [...document.querySelectorAll('main a[href*="/podcast/"]')];
    for (const a of links) {
      const id = (new URL(a.href).pathname.match(/\\/id(\\d+)$/) || [])[1];
      const title = (a.getAttribute("aria-label") || a.innerText || "").trim().slice(0, 200);
      if (id && !found.has(id)) found.set(id, title);
    }
    // Apple loads more only when its scrolling panel reaches the very end, below the last show.
    for (let e = links[links.length - 1]; e; e = e.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = e.scrollHeight;
    }
  }
  return JSON.stringify({
    signedIn: !!link,
    onShows,
    shows: [...found].map(([id, title]) => ({ id, title })),
  });
})()`;

/** The title of the open Apple Podcasts page. Page addresses can hold sign-in codes: keep none. */
async function applePageTitle(): Promise<string | null> {
  const res = await fetchNoCors(PAGES_URL, { method: "GET" });
  if (!res.ok) throw new Error(`Steam's browser didn't list its pages (HTTP ${res.status})`);
  const pages = (await res.json()) as { title?: string; url?: string }[];
  const page = pages.find((p) => {
    try {
      return new URL(p.url ?? "").hostname === HOST;
    } catch {
      return false;
    }
  });
  return page?.title ?? null;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Follows the list until it stops growing. `onStep` hears how many shows are found so far. */
export async function readFollowedShows(onStep: (count: number) => void): Promise<FollowedShow[]> {
  const STEP_MS = 700;
  const SETTLED_STEPS = 6; // about 4 seconds without a new show
  const LOAD_STEPS = 20; // Apple's page can take a while to list the first shows
  const MAX_STEPS = 200;
  let shows: FollowedShow[] = [];
  let quiet = 0;
  let signedOut = 0;
  for (let step = 0; step < MAX_STEPS; step++) {
    const title = await applePageTitle(); // it changes as the page moves
    if (title === null) throw new Error("Apple Podcasts isn't open. Open it first, and leave it open.");
    const { success, result } = await executeInTab(title, false, READ_SHOWS);
    // The title may change between the two calls: just try again.
    const state = success && typeof result === "string" && result ? (JSON.parse(result) as PageState) : null;
    if (state && !state.signedIn && ++signedOut >= 6) {
      throw new Error("Apple Podcasts is open, but you aren't signed in there yet.");
    }
    if (state?.signedIn) signedOut = 0;
    if (state && state.shows.length > shows.length) {
      shows = state.shows;
      quiet = 0;
      onStep(shows.length);
    } else if (++quiet >= (shows.length ? SETTLED_STEPS : LOAD_STEPS)) {
      if (!shows.length && !state) throw new Error("Couldn't read Apple's page.");
      return shows;
    }
    await wait(STEP_MS);
  }
  return shows;
}
