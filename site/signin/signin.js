// Phone sign-in page logic. Kept out of index.html so the page's CSP can forbid inline script.
(() => {
  // Everything arrives in the URL fragment, which browsers never send to this web server.
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  const deck = params.get("deck") || "";
  const code = params.get("code") || "";
  const developerToken = params.get("dt") || "";
  const sealKey = params.get("k") || "";
  const msg = document.getElementById("msg");
  const go = document.getElementById("go");
  const fail = (text) => { msg.textContent = text; msg.className = "err"; go.disabled = true; };

  // Only hand the sealed token to a Deck on the local network (private IPv4 address).
  // Returns the callback URL rebuilt from the validated numbers, never the raw input.
  const localDeckCallback = (url) => {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" || u.pathname !== "/" || u.search || u.hash || u.username || u.password) return null;
      const m = u.hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
      if (!m) return null;
      const ip = m.slice(1, 5).map(Number);
      if (ip.some((n) => n > 255)) return null;
      const [a, b] = ip;
      if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return null;
      const port = u.port ? Number(u.port) : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return `http://${ip.join(".")}:${port}/callback`;
    } catch { return null; }
  };

  if (!deck || !code || !developerToken) return fail("This link is incomplete. Scan the QR code on your Deck again.");
  const callback = localDeckCallback(deck);
  if (!callback) return fail("This link doesn't point to a Steam Deck on your home network.");
  if (!/^[0-9a-f]{32}$/.test(code)) return fail("This link has an invalid code. Scan the QR code again.");
  if (!/^[A-Za-z0-9_-]{43}$/.test(sealKey)) {
    return fail("This QR code is from an older SideTracks. Update SideTracks on your Deck, then scan again.");
  }

  // The token goes to the Deck over plain HTTP, so it travels encrypted (AES-GCM) with the key
  // from the QR code, which never leaves this phone. The pairing code is bound in as additional
  // data. src/lib/pairing.ts on the Deck opens it.
  const toBase64Url = (bytes) => {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const fromBase64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const seal = async (token) => {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(sealKey), "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder();
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: data.encode(code) }, key, data.encode(token)));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return toBase64Url(out);
  };

  const backToDeck = (fragment) => {
    location.href = `${callback}#${new URLSearchParams({ code, ...fragment })}`;
  };

  let music;
  document.addEventListener("musickitloaded", async () => {
    try {
      music = await MusicKit.configure({ developerToken, app: { name: "SideTracks", build: "1.0" } });
      go.disabled = false;
    } catch (e) {
      fail(`Apple rejected the developer token: ${e && e.message ? e.message : e}`);
    }
  });

  go.addEventListener("click", async () => {
    go.disabled = true;
    msg.textContent = "Waiting for Apple…";
    try {
      const token = await music.authorize(); // opens Apple's sign-in window
      if (!token) throw new Error("Apple didn't return a token");
      msg.textContent = "Sending to your Deck…";
      backToDeck({ sealed: await seal(token) });
    } catch (e) {
      const text = e && e.message ? e.message : String(e);
      fail(`Sign-in didn't finish: ${text}`);
      go.disabled = false;
    }
  });

  const s = document.createElement("script");
  s.src = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
  s.async = true;
  s.onerror = () => fail("Couldn't load Apple's MusicKit. Check your phone's internet connection.");
  document.head.appendChild(s);
})();
