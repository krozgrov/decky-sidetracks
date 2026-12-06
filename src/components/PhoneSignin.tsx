import { addEventListener, removeEventListener } from "@decky/api";
import { DialogButton, ModalRoot } from "@decky/ui";
import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { cancelPhoneSignin } from "../lib/backend";

/** Square QR code drawn as one SVG path, so it stays sharp at any size. */
export function QrCode({ text, size = 320 }: { text: string; size?: number }) {
  const { path, count } = useMemo(() => {
    const qr = qrcode(0, "L");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { path: d, count: n };
  }, [text]);
  const quiet = 4; // white margin scanners need
  const box = count + quiet * 2;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`${-quiet} ${-quiet} ${box} ${box}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code for phone sign-in"
      data-signin-url={text}
      style={{ background: "#fff", borderRadius: 8 }}
    >
      <path d={path} fill="#000" />
    </svg>
  );
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, s % 60)).padStart(2, "0")}`;

interface Props {
  url: string;
  expiresIn: number;
  /** Decrypts the sealed token the phone sent (lib/pairing.ts). */
  open: (sealed: string) => Promise<string>;
  onSignedIn: (token: string) => Promise<void>;
  closeModal?: () => void;
}

/** Full-screen modal: a large QR code is far easier for a phone to scan than one in the side menu. */
export function PhoneSigninModal({ url, expiresIn, open, onSignedIn, closeModal }: Props) {
  const [left, setLeft] = useState(expiresIn);
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState("");

  useEffect(() => {
    const listener = addEventListener<[{ ok: boolean; sealed?: string }]>("phone_signin", async (r) => {
      if (!r?.ok || !r.sealed) return;
      try {
        // The backend has already closed the one-time endpoint: a token that doesn't open
        // means a forged or damaged sign-in, and the only way on is to start again.
        const token = await open(r.sealed);
        await onSignedIn(token);
        setDone(true);
        setTimeout(() => closeModal?.(), 1500);
      } catch (e) {
        console.warn("[sidetracks] phone sign-in couldn't be opened", e);
        setFailed("Sign-in didn't finish. Close this and try again.");
      }
    });
    const timer = setInterval(() => setLeft((s) => s - 1), 1000);
    return () => {
      removeEventListener("phone_signin", listener);
      clearInterval(timer);
    };
  }, []);

  const close = () => {
    if (!done) cancelPhoneSignin().catch(() => undefined);
    closeModal?.();
  };
  const expired = left <= 0 && !done && !failed;

  return (
    <ModalRoot closeModal={close} onCancel={close}>
      <div style={{ display: "flex", gap: 24, alignItems: "center", padding: 8 }}>
        {failed ? (
          <div style={{ width: 320, textAlign: "center" }} data-testid="signin-failed">
            {failed}
          </div>
        ) : expired ? (
          <div style={{ width: 320, textAlign: "center" }}>Code expired. Close this and start again.</div>
        ) : done ? (
          <div style={{ width: 320, textAlign: "center", fontSize: 22 }}>Signed in ✅</div>
        ) : (
          <QrCode text={url} />
        )}
        <div style={{ flex: 1 }}>
          <h2 style={{ marginTop: 0 }}>Sign in with your phone</h2>
          <ol style={{ paddingLeft: 20, lineHeight: 1.6 }}>
            <li>Connect your phone to the same Wi-Fi as this Deck.</li>
            <li>Scan the code with the phone's camera.</li>
            <li>Tap <b>Sign in with Apple Music</b> and sign in with your Apple Account.</li>
          </ol>
          {!expired && !done && !failed ? (
            <div style={{ opacity: 0.7 }} data-testid="signin-countdown">
              Waiting for your phone… code expires in {mmss(left)}
            </div>
          ) : null}
          <DialogButton style={{ marginTop: 16 }} onClick={close}>
            {done ? "Done" : "Cancel"}
          </DialogButton>
        </div>
      </div>
    </ModalRoot>
  );
}
