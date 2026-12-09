import { definePlugin } from "@decky/api";
import { Focusable, DialogButton, PanelSection, PanelSectionRow, staticClasses } from "@decky/ui";
import { ReactElement, useState } from "react";
import { FaCog, FaHeadphones, FaMusic, FaPodcast } from "react-icons/fa";
import { MusicTab } from "./components/MusicTab";
import { NowPlaying } from "./components/NowPlaying";
import { PodcastsTab } from "./components/PodcastsTab";
import { initMusicKitFromSettings, SettingsTab } from "./components/SettingsTab";
import * as mk from "./lib/musickit";
import { getSettings, setCountry } from "./lib/backend";
import { player } from "./lib/player";

type Tab = "podcasts" | "music" | "settings";
let lastTab: Tab = "podcasts";

function TabBar({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const items: [Tab, ReactElement, string][] = [
    ["podcasts", <FaPodcast />, "Podcasts"],
    ["music", <FaMusic />, "Music"],
    ["settings", <FaCog />, "Settings"],
  ];
  return (
    <PanelSection>
      <PanelSectionRow>
        <Focusable style={{ display: "flex", gap: 10, padding: "4px 2px" }} flow-children="horizontal">
          {items.map(([id, icon, label]) => (
            <DialogButton
              key={id}
              onClick={() => setTab(id)}
              style={{
                minWidth: 0,
                flex: 1,
                padding: "8px 0",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 2,
                fontSize: 11,
                opacity: tab === id ? 1 : 0.55,
                borderBottom: tab === id ? "2px solid #fa2d48" : "2px solid transparent",
              }}
            >
              {icon}
              {label}
            </DialogButton>
          ))}
        </Focusable>
      </PanelSectionRow>
    </PanelSection>
  );
}

function Content() {
  const [tab, setTabState] = useState<Tab>(lastTab);
  const setTab = (t: Tab) => {
    lastTab = t;
    setTabState(t);
  };

  return (
    <>
      <TabBar tab={tab} setTab={setTab} />
      <NowPlaying />
      {tab === "podcasts" ? <PodcastsTab /> : null}
      {tab === "music" ? <MusicTab onOpenSettings={() => setTab("settings")} /> : null}
      {tab === "settings" ? <SettingsTab /> : null}
    </>
  );
}

export default definePlugin(() => {
  // Restore volume / speed and, if configured, warm up MusicKit in the background.
  // Also check once whether Steam's browser has Widevine (full-length songs).
  void mk.widevineAvailable();
  getSettings()
    .then((s) => {
      setCountry(s.country);
      player.setVolume(s.volume ?? 0.8, false);
      player.setRate(s.playbackRate ?? 1, false);
      player.setAutoplay(s.autoplay ?? true, false);
      return initMusicKitFromSettings(s);
    })
    .catch((e) => console.warn("[sidetracks] settings load failed", e));

  return {
    name: "SideTracks",
    titleView: <div className={staticClasses.Title}>SideTracks</div>,
    content: <Content />,
    icon: <FaHeadphones />,
    onDismount() {
      // Plugin is being unloaded (not just the QAM closing): stop audio.
      player.stop();
    },
  };
});
