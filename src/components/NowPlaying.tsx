import { DialogButton, Focusable, PanelSection, PanelSectionRow, SliderField } from "@decky/ui";
import { FaBackward, FaForward, FaPause, FaPlay, FaStepBackward, FaStepForward, FaStop } from "react-icons/fa";
import { MdRepeat, MdRepeatOne, MdShuffle } from "react-icons/md";
import { usePlayer } from "../lib/hooks";
import { formatTime, player } from "../lib/player";
import { Artwork, TwoLine } from "./Artwork";

const btn = { minWidth: 0, flex: 1, padding: "8px 0", display: "flex", justifyContent: "center" };

export function NowPlaying() {
  const s = usePlayer();
  if (!s.track) return null;
  const t = s.track;
  const isPodcast = t.source === "podcast";
  const label =
    t.source === "preview" ? "Apple Music · 30s preview" : t.source === "applemusic" ? "Apple Music" : "Podcast";
  const tracks = player.hasQueue; // next/previous change track instead of skipping

  return (
    <PanelSection title="Now Playing">
      <PanelSectionRow>
        <div style={{ display: "flex", gap: 10, alignItems: "center", padding: "4px 0" }}>
          <Artwork src={t.artwork} size={56} />
          <TwoLine title={t.title} subtitle={`${t.subtitle} · ${label}`} />
        </div>
      </PanelSectionRow>
      {s.error ? (
        <PanelSectionRow>
          <div style={{ color: "#ff6b6b", fontSize: 12, overflowWrap: "anywhere" }}>{s.error}</div>
        </PanelSectionRow>
      ) : null}
      <PanelSectionRow>
        <SliderField
          label={`${formatTime(s.position)} / ${formatTime(s.duration)}${s.buffering ? " · buffering…" : ""}`}
          value={Math.floor(s.position)}
          min={0}
          max={Math.max(1, Math.floor(s.duration))}
          step={isPodcast ? 15 : 5}
          onChange={(v) => player.seek(v)}
        />
      </PanelSectionRow>
      <PanelSectionRow>
        <Focusable style={{ display: "flex", gap: 10, padding: "4px 2px" }} flow-children="horizontal">
          <DialogButton style={btn} onClick={() => player.previous()} aria-label={tracks ? "Previous" : "Back 15 seconds"}>
            {tracks ? <FaStepBackward /> : <FaBackward />}
          </DialogButton>
          <DialogButton style={btn} onClick={() => player.toggle()}>
            {s.playing ? <FaPause /> : <FaPlay />}
          </DialogButton>
          <DialogButton style={btn} onClick={() => player.next()} aria-label={tracks ? "Next" : "Forward 30 seconds"}>
            {tracks ? <FaStepForward /> : <FaForward />}
          </DialogButton>
          <DialogButton style={btn} onClick={() => player.stop()}>
            <FaStop />
          </DialogButton>
        </Focusable>
      </PanelSectionRow>
      {!isPodcast ? (
        <PanelSectionRow>
          <Focusable style={{ display: "flex", gap: 10, padding: "0 2px 4px" }} flow-children="horizontal">
            <DialogButton
              style={{ ...btn, opacity: s.shuffle ? 1 : 0.45 }}
              onClick={() => player.setShuffle(!s.shuffle)}
              aria-label={s.shuffle ? "Shuffle on" : "Shuffle off"}
              aria-pressed={s.shuffle}
            >
              <MdShuffle />
            </DialogButton>
            <DialogButton
              style={{ ...btn, opacity: s.repeat === "off" ? 0.45 : 1 }}
              onClick={() => player.cycleRepeat()}
              aria-label={s.repeat === "one" ? "Repeat one" : s.repeat === "all" ? "Repeat all" : "Repeat off"}
              aria-pressed={s.repeat !== "off"}
            >
              {s.repeat === "one" ? <MdRepeatOne /> : <MdRepeat />}
            </DialogButton>
          </Focusable>
        </PanelSectionRow>
      ) : null}
      <PanelSectionRow>
        <SliderField
          label="Volume"
          value={Math.round(s.volume * 100)}
          min={0}
          max={100}
          step={5}
          onChange={(v) => player.setVolume(v / 100)}
        />
      </PanelSectionRow>
      {isPodcast ? (
        <PanelSectionRow>
          <SliderField
            label={`Speed ${s.rate.toFixed(2)}×`}
            value={s.rate * 100}
            min={50}
            max={300}
            step={25}
            onChange={(v) => player.setRate(v / 100)}
          />
        </PanelSectionRow>
      ) : null}
    </PanelSection>
  );
}
