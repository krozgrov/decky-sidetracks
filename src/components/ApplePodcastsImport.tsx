import { ButtonItem, Navigation, PanelSection, PanelSectionRow } from "@decky/ui";
import { useState } from "react";
import { APPLE_PODCASTS_URL, readFollowedShows } from "../lib/applePodcasts";
import { getSubscriptions, lookupPodcasts, subscribe } from "../lib/backend";

const count = (n: number) => `${n} ${n === 1 ? "show" : "shows"}`;

/** Adds the shows followed in Apple Podcasts to the library. Never removes any. */
export function ApplePodcastsImport() {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    setStatus("Reading Apple's page…");
    try {
      const followed = await readFollowedShows((n) => setStatus(`Found ${count(n)} so far…`));
      if (!followed.length) {
        setStatus("Apple Podcasts lists no shows that you follow.");
        return;
      }
      setStatus(`Found ${count(followed.length)}. Adding…`);
      const shows = await lookupPodcasts(followed.map((s) => s.id));
      const saved = new Set((await getSubscriptions()).map((s) => s.feedUrl));
      const fresh = shows.filter((s) => !saved.has(s.feedUrl));
      // Each one goes to the front of the library, so add the last first to keep Apple's order.
      for (const show of [...fresh].reverse()) await subscribe(show);
      const missing = followed.length - shows.length;
      setStatus(
        `Found ${count(followed.length)}, added ${fresh.length}.` +
          (missing ? ` ${count(missing)} can't be added: Apple lists no public feed for them.` : ""),
      );
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PanelSection title="Import from Apple Podcasts (beta)">
      <PanelSectionRow>
        <div style={{ fontSize: 12, opacity: 0.75 }}>
          Adds the shows you follow to Your Library. Do both steps again to bring in new ones.
        </div>
      </PanelSectionRow>
      <PanelSectionRow>
        <ButtonItem
          layout="below"
          description="If Apple asks you to sign in, use your password. A passkey from another device may not connect."
          onClick={() => {
            Navigation.CloseSideMenus();
            Navigation.NavigateToExternalWeb(APPLE_PODCASTS_URL);
          }}
        >
          1. Open Apple Podcasts
        </ButtonItem>
      </PanelSectionRow>
      <PanelSectionRow>
        <ButtonItem layout="below" disabled={busy} onClick={run} description="Leave Apple's page open while this runs.">
          2. Add the shows I follow
        </ButtonItem>
      </PanelSectionRow>
      {status ? <PanelSectionRow><div data-testid="apple-podcasts-status">{status}</div></PanelSectionRow> : null}
    </PanelSection>
  );
}
