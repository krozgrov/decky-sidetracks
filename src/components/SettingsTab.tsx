import { ButtonItem, DropdownItem, PanelSection, PanelSectionRow, showModal, ToggleField } from "@decky/ui";
import { toaster } from "@decky/api";
import { useEffect, useState } from "react";
import {
  checkAppleReachable,
  Diagnostics,
  getDiagnostics,
  getMusicUserToken,
  getSettings,
  phoneSigninUrl,
  setCountry,
  setMusicUserToken,
  setSetting,
  Settings,
  startPhoneSignin,
  withTimeout,
} from "../lib/backend";
import { checkSignIn } from "../lib/library";
import { newPairingKey, openSealedToken } from "../lib/pairing";
import { player } from "../lib/player";
import { ApplePodcastsImport } from "./ApplePodcastsImport";
import { FullLengthSongs } from "./FullLengthSongs";
import { PhoneSigninModal } from "./PhoneSignin";
import * as mk from "../lib/musickit";
import { developerToken } from "../lib/token";

const DEFAULTS: Settings = {
  country: "us",
  signinPageUrl: "https://krozgrov.github.io/decky-sidetracks/signin/",
  subscriptions: [],
  volume: 0.8,
  playbackRate: 1,
  autoplay: true,
  oldestFirst: [],
  musicDeveloperToken: "",
  widevineEnabled: false,
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const COUNTRIES = ["us", "ca", "gb", "au", "nz", "ie", "de", "fr", "es", "it", "nl", "se", "jp", "br", "mx", "in"];

export async function initMusicKitFromSettings(s: Settings): Promise<void> {
  const dev = developerToken(s.musicDeveloperToken);
  if (!dev) return;
  const user = await getMusicUserToken();
  if (!user) return;
  try {
    await mk.configure(dev, user);
  } catch (e) {
    console.warn("[sidetracks] MusicKit init failed", e);
  }
}

export function SettingsTab() {
  const [s, setS] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [playbackLog, setPlaybackLog] = useState<mk.PlaybackLogEntry[]>([]);
  const [apple, setApple] = useState<string | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [playback, setPlayback] = useState<mk.PlaybackCheck | null>(null);
  const [userToken, setUserToken] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    withTimeout(getSettings(), 10000, "Plugin backend")
      .then(async (v) => {
        setS(v);
        setUserToken(await withTimeout(getMusicUserToken(), 10000, "Plugin backend"));
      })
      .catch((e) => {
        console.error("[sidetracks] get_settings failed", e);
        setLoadError(errText(e));
        setS(DEFAULTS);
      });
  }, []);

  // Offer "Sign in again" only when Apple actually refuses the saved sign-in.
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    const dev = developerToken(s?.musicDeveloperToken);
    if (!dev || !userToken.trim()) return;
    let live = true;
    void checkSignIn({ developerToken: dev, userToken: userToken.trim() }).then((r) => {
      if (live) setExpired(r === "expired");
    });
    return () => {
      live = false;
    };
  }, [s?.musicDeveloperToken, userToken]);

  const runDiagnostics = async () => {
    setDiagBusy(true);
    setPlaybackLog(mk.playbackLog());
    setDiagError(null);
    setApple("checking…");
    const appleCheck = checkAppleReachable()
      .then(() => setApple("reachable"))
      .catch((e) => setApple(`unreachable (${errText(e)})`));
    const playbackCheck = mk
      .playbackCheck()
      .then(setPlayback)
      .catch(() => setPlayback(null));
    try {
      setDiag(await withTimeout(getDiagnostics(), 10000, "Plugin backend"));
    } catch (e) {
      setDiag(null);
      setDiagError(errText(e));
    }
    await Promise.all([appleCheck, playbackCheck]);
    setDiagBusy(false);
  };

  if (!s) {
    return (
      <PanelSection title="Settings">
        <PanelSectionRow>
          <div style={{ fontSize: 12, opacity: 0.75 }}>Loading settings…</div>
        </PanelSectionRow>
      </PanelSection>
    );
  }

  const signedIn = !!userToken.trim();
  const dev = developerToken(s.musicDeveloperToken);

  /** Apply saved tokens to MusicKit. Full playback is experimental; failures are reported, not fatal. */
  const applyTokens = async (dev: string, user: string) => {
    try {
      await mk.configure(dev, user || undefined);
    } catch (e) {
      console.warn("[sidetracks] MusicKit configure failed", e);
      toaster.toast({ title: "Apple Music", body: `Signed in, but MusicKit didn't load: ${errText(e)}` });
    }
  };

  const signInWithPhone = async () => {
    setBusy(true);
    try {
      const key = newPairingKey();
      const session = await withTimeout(startPhoneSignin(), 10000, "Plugin backend");
      const url = phoneSigninUrl(s?.signinPageUrl || DEFAULTS.signinPageUrl, session, dev, key);
      showModal(
        <PhoneSigninModal
          url={url}
          expiresIn={session.expiresIn}
          open={(sealed) => openSealedToken(key, session.code, sealed)}
          onSignedIn={async (token) => {
            if (!(await setMusicUserToken(token))) throw new Error("The Deck couldn't save the sign-in");
            setUserToken(token);
            toaster.toast({ title: "Apple Music", body: "Signed in from your phone" });
            void applyTokens(dev, token);
          }}
        />,
      );
    } catch (e) {
      toaster.toast({ title: "Apple Music", body: `Couldn't start phone sign-in: ${errText(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    await mk.unauthorize().catch(() => undefined);
    await setMusicUserToken("");
    setUserToken("");
  };

  return (
    <>
      {loadError ? (
        <PanelSection title="Problem loading settings">
          <PanelSectionRow>
            <div style={{ color: "#ff6b6b", fontSize: 12, wordBreak: "break-word" }}>
              {loadError}. Showing defaults; changes may not be saved. Run Diagnostics below and check
              Decky's plugin log.
            </div>
          </PanelSectionRow>
        </PanelSection>
      ) : null}
      <PanelSection title="General">
        <PanelSectionRow>
          <DropdownItem
            label="Store country"
            rgOptions={COUNTRIES.map((c) => ({ data: c, label: c.toUpperCase() }))}
            selectedOption={s.country}
            onChange={(o) => {
              setSetting("country", o.data);
              setCountry(o.data);
              setS({ ...s, country: o.data });
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Autoplay"
            description="When a song, album or playlist ends, keep playing similar music. Full-length songs only."
            checked={s.autoplay ?? true}
            onChange={(on: boolean) => {
              player.setAutoplay(on);
              setS({ ...s, autoplay: on });
            }}
          />
        </PanelSectionRow>
      </PanelSection>
      <PanelSection title="Apple Music account">
        {signedIn ? null : (
          <PanelSectionRow>
            <div style={{ fontSize: 12, opacity: 0.75 }}>Sign in to see your playlists, albums and artists.</div>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <div style={{ fontSize: 12, color: expired ? "#ff6b6b" : undefined }} data-testid="signin-status">
            {!signedIn ? "Not signed in" : expired ? "Your Apple Music sign-in has expired." : "✅ Signed in to Apple Music"}
          </div>
        </PanelSectionRow>
        {!signedIn || expired ? (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={busy || !dev}
              onClick={signInWithPhone}
              description={dev ? "Shows a QR code to scan with your phone." : "Apple Music sign-in isn't available in this build."}
            >
              {busy ? "Starting…" : expired ? "Sign in again with your phone" : "Sign in with your phone"}
            </ButtonItem>
          </PanelSectionRow>
        ) : null}
        {signedIn ? (
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={disconnect}>
              Sign out
            </ButtonItem>
          </PanelSectionRow>
        ) : null}
      </PanelSection>
      <FullLengthSongs />
      <ApplePodcastsImport />
      <PanelSection title="Diagnostics">
        <PanelSectionRow>
          <ButtonItem layout="below" disabled={diagBusy} onClick={runDiagnostics}>
            {diagBusy ? "Checking…" : "Run diagnostics"}
          </ButtonItem>
        </PanelSectionRow>
        {diagError ? (
          <PanelSectionRow>
            <div style={{ color: "#ff6b6b", fontSize: 12, wordBreak: "break-word" }}>
              Backend not responding: {diagError}
            </div>
          </PanelSectionRow>
        ) : null}
        {apple ? (
          <PanelSectionRow>
            <div style={{ fontSize: 12, color: apple.startsWith("unreachable") ? "#ff6b6b" : undefined }}>
              Apple servers (via Decky): {apple}
            </div>
          </PanelSectionRow>
        ) : null}
        {playback ? (
          <PanelSectionRow>
            <div style={{ fontSize: 12, lineHeight: 1.5, wordBreak: "break-word" }}>
              <div>MusicKit: {playback.musicKit}</div>
              <div style={{ color: signedIn && !playback.signedIn ? "#ff6b6b" : undefined }}>
                MusicKit signed in: {playback.signedIn ? "yes" : "no"}
              </div>
              <div style={{ color: playback.widevine.startsWith("available") ? undefined : "#ff6b6b" }}>
                Widevine DRM: {playback.widevine}
              </div>
              <div>Explicit songs: {playback.explicit}</div>
              <div style={{ opacity: 0.6 }}>Full-length songs need both. Otherwise songs play as 30-second previews.</div>
            </div>
          </PanelSectionRow>
        ) : null}
        {playback ? (
          <PanelSectionRow>
            <div data-testid="playback-log" style={{ fontSize: 12, lineHeight: 1.5, wordBreak: "break-word" }}>
              <div>Recent MusicKit problems: {playbackLog.length ? "" : "none"}</div>
              {playbackLog
                .slice(-5)
                .reverse()
                .map((p) => (
                  <div key={`${p.time}-${p.text}`} style={{ opacity: 0.75, color: p.level === "error" ? "#ff6b6b" : undefined }}>
                    {new Date(p.time).toLocaleTimeString()} {p.text}
                  </div>
                ))}
              {playbackLog.length ? <div style={{ opacity: 0.6 }}>All of them are also in the Decky log.</div> : null}
            </div>
          </PanelSectionRow>
        ) : null}
        {diag ? (
          <PanelSectionRow>
            <div style={{ fontSize: 12, lineHeight: 1.5, wordBreak: "break-word" }}>
              <div>Backend: {diag.backend}</div>
              <div>Python: {diag.python}</div>
              <div>System: {diag.platform}</div>
              <div style={{ opacity: 0.6 }}>Settings file: {diag.settingsPath}</div>
            </div>
          </PanelSectionRow>
        ) : null}
      </PanelSection>
    </>
  );
}
