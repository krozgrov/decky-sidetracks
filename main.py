"""Backend for SideTracks, a Decky plugin for Apple Music and Apple Podcasts.

Deliberately small: it only stores what must survive a reboot (settings,
podcast library, resume positions) in Decky's per-plugin settings directory.

It also checks where a podcast host name resolves (`check_host`), so a hostile feed can't aim
Decky's proxy at the user's home network.

Everything else happens in the UI:
  * Apple web requests go through Decky's own `fetchNoCors` (src/lib/apple.ts)
  * podcast RSS is parsed with the browser's XML parser (src/lib/feed.ts)
  * audio plays in the Steam client (src/lib/player.ts)

IMPORTANT: Decky runs this file inside its own frozen (PyInstaller) Python, which
only contains the standard-library modules Decky itself uses. Importing anything
else stops the backend from starting. tests/test_backend.py enforces an allowlist.
"""

import asyncio
import json
import os
import socket  # always present: asyncio itself depends on it
import time
from typing import Any

import decky  # provided by Decky Loader at runtime

DEFAULT_SETTINGS: dict[str, Any] = {
    "country": "us",
    # HTTPS page the phone opens; see site/signin and docs/DECKY_PLATFORM_NOTES.md
    "signinPageUrl": "https://krozgrov.github.io/decky-sidetracks/signin/",
    "subscriptions": [],  # [{collectionId, title, artist, artwork, feedUrl}]
    "progress": {},  # {episodeGuid: seconds}
    "history": {},  # {episodeGuid: {title, show, artwork, url, duration, feedUrl, position, updated}}
    "volume": 0.8,
    "playbackRate": 1.0,
    "autoplay": True,  # keep playing similar music when the queue ends (full-length songs)
    "oldestFirst": [],  # feed URLs of the shows listed oldest episode first
    "musicDeveloperToken": "",
    "musicUserToken": "",
    "widevineEnabled": False,  # user turned on full-length songs (see "Full-length songs" below)
}
# Earlier names of the plugin, newest first: settings are imported from the first one found.
OLD_PLUGIN_FOLDERS = ("decky-sidetrack", "decky-apple-music")
OLD_SIGNIN_PAGE_URLS = (
    "https://krozgrov.github.io/decky-sidetrack/signin/",
    "https://krozgrov.github.io/decky-apple-music/signin/",
)
MAX_PROGRESS_ENTRIES = 500
MAX_HISTORY_ENTRIES = 30
FINISHED_WITHIN_SECONDS = 30  # this close to the end counts as finished (5% for short audio)
HISTORY_FIELDS = ("title", "show", "artwork", "url", "duration", "feedUrl")
MAX_FIELD_CHARS = 4096  # titles, ids and addresses come from podcast feeds, which anyone can write
# Not in get_settings or set_setting. The sign-in has its own pair of calls, so it isn't part of
# every settings read the UI makes (or anything that logs one).
PRIVATE_KEYS = ("progress", "history", "musicUserToken")
MAX_TOKEN_CHARS = 8192

# ---------- phone sign-in (QR pairing) ----------
# The Deck opens a short-lived HTTP endpoint on the local network. The phone's
# sign-in page (HTTPS, see site/signin) runs Apple's MusicKit sign-in, encrypts the
# token with the AES-GCM key from the QR code (src/lib/pairing.ts), then navigates to
# http://<deck>/callback#code=..&sealed=.. ; that page posts both back to /pair on the
# same origin. The backend never sees the token: it checks the one-time code, then hands
# the sealed token to the UI, which holds the key. Single use, 5-minute expiry.
PAIRING_TTL_SECONDS = 300
MAX_REQUEST_BYTES = 16 * 1024
MAX_SEALED_CHARS = 12000
BASE64URL = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")

# Raw bytes: \u escapes below are for JavaScript, not Python.
CALLBACK_PAGE = rb"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SideTracks</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;
min-height:90vh;margin:0;text-align:center;padding:1rem}h1{font-size:1.4rem}.err{color:#ff6b6b}</style>
</head><body><main><h1 id="t">Finishing sign-in&hellip;</h1><p id="m"></p></main>
<script>
(async () => {
  const p = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  const t = document.getElementById("t"), m = document.getElementById("m");
  const fail = (msg) => { t.textContent = "Sign-in didn't finish"; m.textContent = msg; m.className = "err"; };
  if (p.get("error")) return fail(p.get("error"));
  try {
    const r = await fetch("/pair", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: p.get("code") || "", sealed: p.get("sealed") || "" }) });
    const j = await r.json();
    if (!r.ok || !j.ok) return fail(j.error || "The Deck refused this sign-in.");
    t.textContent = "Sent to your Deck \u2705";
    m.textContent = "Your Deck finishes signing in and closes the QR code. You can close this page.";
  } catch (e) { fail("Couldn't reach your Steam Deck. Is the phone on the same Wi-Fi?"); }
})();
</script></body></html>"""


def _lan_ip() -> str:
    """Address other devices on the network can reach. No packets are sent."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


# ---------- outside addresses ----------
# Decky's fetchNoCors proxy makes requests from the Deck itself, so a hostile podcast feed could
# point it at the user's router or other services on the home network. The UI rejects such
# addresses written out (src/lib/urlPolicy.ts); this checks where a host name really leads.
# Ranges that never belong to the public internet:
def _v4(a: int, b: int, c: int, d: int) -> int:
    return (a << 24) | (b << 16) | (c << 8) | d


NON_PUBLIC_V4 = (
    (_v4(0, 0, 0, 0), 8),  # "this network"
    (_v4(10, 0, 0, 0), 8),  # private
    (_v4(100, 64, 0, 0), 10),  # carrier-grade NAT
    (_v4(127, 0, 0, 0), 8),  # loopback
    (_v4(169, 254, 0, 0), 16),  # link-local
    (_v4(172, 16, 0, 0), 12),  # private
    (_v4(192, 0, 0, 0), 24),  # IETF protocol assignments
    (_v4(192, 0, 2, 0), 24),  # documentation
    (_v4(192, 168, 0, 0), 16),  # private
    (_v4(198, 18, 0, 0), 15),  # benchmarking
    (_v4(198, 51, 100, 0), 24),  # documentation
    (_v4(203, 0, 113, 0), 24),  # documentation
    (_v4(224, 0, 0, 0), 3),  # multicast, reserved, broadcast
)


def _public_v4(packed: bytes) -> bool:
    n = int.from_bytes(packed, "big")
    return not any(n >> (32 - bits) == net >> (32 - bits) for net, bits in NON_PUBLIC_V4)


def _public_ip(addr: str) -> bool:
    """True for an address on the public internet (no ipaddress module in Decky's Python)."""
    try:
        return _public_v4(socket.inet_pton(socket.AF_INET, addr))
    except OSError:
        pass
    try:
        b = socket.inet_pton(socket.AF_INET6, addr.split("%", 1)[0])
    except OSError:
        return False
    if b[:12] == bytes(10) + b"\xff\xff":  # IPv4-mapped
        return _public_v4(b[12:])
    if b[0] & 0xE0 != 0x20:  # only global unicast, 2000::/3
        return False
    # Teredo and 6to4 carry an IPv4 address inside; documentation is never real
    return b[:4] not in (b"\x20\x01\x00\x00", b"\x20\x01\x0d\xb8") and b[:2] != b"\x20\x02"


async def _addresses(host: str) -> list[str]:
    """Every address a host name resolves to. Replaced in the UI harness."""
    infos = await asyncio.get_running_loop().getaddrinfo(host, None, type=socket.SOCK_STREAM)
    return [info[4][0] for info in infos]


def _same(a: str, b: str) -> bool:
    """Constant-time string comparison (hmac may not be bundled)."""
    if len(a) != len(b):
        return False
    diff = 0
    for x, y in zip(a.encode(), b.encode()):
        diff |= x ^ y
    return diff == 0


# ---------- full-length songs: Widevine for Steam's own browser ----------
# Apple Music only sends full tracks to a browser with Widevine DRM. Steam's browser
# (CEF, Chromium 126) has Chrome's Linux Widevine support built in but ships no library.
# Chromium loads a library named by the hint file <profile>/WidevineCdm/<HINT>, read at
# browser startup, so Steam needs one restart. We copy the library from a browser the
# user already has (Flathub Chrome or Brave); nothing is downloaded or redistributed.
# See docs/DECKY_PLATFORM_NOTES.md section 7.
FLATPAK_SYSTEM_DIR = "/var/lib/flatpak"
WIDEVINE_DIR = "WidevineCdm"
WIDEVINE_HINT = "latest-component-updated-widevine-cdm"
WIDEVINE_MARKER = ".sidetracks"  # lists the versions SideTracks copied, so we only ever remove our own
WIDEVINE_LIBRARY = os.path.join("_platform_specific", "linux_x64", "libwidevinecdm.so")
STEAM_CDM_INTERFACE = "10"  # CDM interface Steam's Chromium 126 loads


def _home() -> str:
    return getattr(decky, "DECKY_USER_HOME", "") or os.path.expanduser("~")


def _strict_version(version: str) -> bool:
    """A Widevine version such as 4.10.3112.0. It names a folder we create and later delete,
    so nothing else (no slashes, dots-only, spaces or non-ASCII digits) is accepted."""
    parts = version.split(".") if isinstance(version, str) else []
    return 2 <= len(parts) <= 6 and all(0 < len(p) <= 9 and p.isascii() and p.isdigit() for p in parts)


def _version_key(version: str) -> tuple[int, ...]:
    return tuple(int(x) for x in version.split(".")) if _strict_version(version) else ()


def _trusted_file(path: str) -> bool:
    """A regular file (not a link) owned by us or root that no other user can modify."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    regular = (st.st_mode & 0o170000) == 0o100000
    return regular and st.st_uid in (0, os.getuid()) and not st.st_mode & 0o022


def _read_cdm(folder: str) -> dict[str, str] | None:
    """A usable Widevine folder: manifest with a version, Steam's interface, and the library."""
    try:
        with open(os.path.join(folder, "manifest.json"), encoding="utf-8") as f:
            manifest = json.load(f)
    except (OSError, ValueError):
        return None
    version = str(manifest.get("version", ""))
    interfaces = [x.strip() for x in str(manifest.get("x-cdm-interface-versions", "")).split(",")]
    if not _version_key(version) or STEAM_CDM_INTERFACE not in interfaces:
        return None
    # Steam's browser will load this library, so take it only from a plain file that only
    # its owner (this user, or root for system Flatpaks) can change.
    if not _trusted_file(os.path.join(folder, WIDEVINE_LIBRARY)):
        return None
    return {"version": version, "path": folder}


def _steam_profile() -> str | None:
    """Steam's browser profile (the folder holding `Local State`)."""
    home = _home()
    for candidate in (
        os.path.join(home, ".local", "share", "Steam", "config", "htmlcache"),
        os.path.join(home, ".steam", "steam", "config", "htmlcache"),
    ):
        if os.path.isfile(os.path.join(candidate, "Local State")):
            return os.path.realpath(candidate)
    return None


def _widevine_sources() -> list[dict[str, str]]:
    """Widevine libraries already on the Deck, newest first."""
    home = _home()
    fixed = [
        ("Google Chrome", os.path.join(root, "app", "com.google.Chrome", "current", "active", "files", "extra", WIDEVINE_DIR))
        for root in (FLATPAK_SYSTEM_DIR, os.path.join(home, ".local", "share", "flatpak"))
    ]
    # Browsers that download Widevine themselves keep one folder per version in their profile.
    versioned = [
        ("Google Chrome", os.path.join(home, ".var", "app", "com.google.Chrome", "config", "google-chrome", WIDEVINE_DIR)),
        ("Brave", os.path.join(home, ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", WIDEVINE_DIR)),
    ]
    found = []
    for name, folder in fixed:
        cdm = _read_cdm(folder)
        if cdm:
            found.append({**cdm, "name": name})
    for name, parent in versioned:
        try:
            children = os.listdir(parent)
        except OSError:  # missing, or (as in Chrome's Flatpak) an empty marker file
            continue
        for child in children:
            cdm = _read_cdm(os.path.join(parent, child))
            if cdm:
                found.append({**cdm, "name": name})
    return sorted(found, key=lambda c: _version_key(c["version"]), reverse=True)


NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)


def _create_exclusive(path: str) -> int:
    """A brand-new file to write. Whatever is at `path` is removed first (a link is removed, not
    followed), and anything that appears there in between makes the open fail, so a link planted
    in Steam's profile or the settings folder can't redirect the write. Created owner-only
    (Steam's browser runs as the same user); callers may widen it afterwards."""
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass  # nothing there yet, which is the usual case
    return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o600)


def _owner_only(path: str) -> None:
    """Makes a regular file saved with looser permissions 0600. Leaves links alone."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if (st.st_mode & 0o170000) == 0o100000 and st.st_mode & 0o077:
        os.chmod(path, 0o600)


def _copy_tree(src: str, dst: str) -> None:
    """Copy a folder, keeping file modes (shutil may not be bundled). Refuses links inside it."""
    for root, dirs, files in os.walk(src):
        target = os.path.join(dst, os.path.relpath(root, src))
        os.makedirs(target, exist_ok=True)
        for name in dirs + files:
            if os.path.islink(os.path.join(root, name)):
                raise OSError(f"refusing to copy the link {os.path.join(root, name)}")
        for name in files:
            source = os.path.join(root, name)
            dest = os.path.join(target, name)
            with open(source, "rb") as fin, os.fdopen(_create_exclusive(dest), "wb") as fout:
                while chunk := fin.read(1024 * 1024):
                    fout.write(chunk)
                os.fchmod(fout.fileno(), os.fstat(fin.fileno()).st_mode & 0o777)


def _remove_tree(path: str) -> None:
    if not os.path.lexists(path):
        return
    if os.path.islink(path) or not os.path.isdir(path):
        os.remove(path)
        return
    for root, dirs, files in os.walk(path, topdown=False):
        for name in files:
            os.remove(os.path.join(root, name))
        for name in dirs:
            p = os.path.join(root, name)
            os.remove(p) if os.path.islink(p) else os.rmdir(p)
    os.rmdir(path)


def _widevine_folder(profile: str) -> str:
    """<profile>/WidevineCdm, refusing a link that would send our copies and deletions elsewhere."""
    folder = os.path.join(profile, WIDEVINE_DIR)
    if os.path.islink(folder):
        raise OSError(f"{folder} is a link")
    return folder


def _our_versions(marker_path: str) -> set[str]:
    """Versions the marker says we copied. Anyone who can write Steam's profile can edit it, so
    only plain version names count: each becomes <folder>/<version> and nothing else."""
    data = _read_json(marker_path, {})
    versions = data.get("versions", []) if isinstance(data, dict) else []
    return {v for v in versions if isinstance(v, str) and _strict_version(v)}


def _write_json(path: str, data: Any) -> None:
    tmp = path + ".tmp"
    with os.fdopen(_create_exclusive(tmp), "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def _history_fields(meta: dict[str, Any]) -> dict[str, Any]:
    """The episode details worth keeping. Long names are cut short, long addresses left out."""
    kept = {}
    for k in HISTORY_FIELDS:
        value = meta.get(k)
        if k not in meta or (isinstance(value, str) and len(value) > MAX_FIELD_CHARS and k not in ("title", "show")):
            continue
        kept[k] = value[:MAX_FIELD_CHARS] if isinstance(value, str) else value
    return kept


def _read_json(path: str, default: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


class Plugin:
    settings: dict[str, Any]
    settings_path: str
    _pair_server: Any = None
    _pair_code: str = ""
    _pair_expires: float = 0.0
    _pair_timer: Any = None
    _pair_sealed: str = ""

    # ---------- lifecycle ----------
    def _ensure(self):
        """Load settings on first use, in case the UI calls in before _main has run."""
        if getattr(self, "settings_path", None):
            return
        self.settings_path = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, "settings.json")
        self.settings = json.loads(json.dumps(DEFAULT_SETTINGS))  # deep copy: no shared dicts
        path = self.settings_path
        if not os.path.exists(path):
            # Installed under the old name? Bring over the library, resume points and sign-in.
            for old in self._old_settings():
                if os.path.exists(old):
                    path = old
                    decky.logger.info(f"Importing settings from {old}")
                    break
        loaded = False
        try:
            with open(path, "r", encoding="utf-8") as f:
                self.settings.update(json.load(f))
            loaded = True
        except FileNotFoundError:
            pass  # first run: no settings saved yet, keep defaults
        except Exception as e:  # corrupt file: keep defaults
            decky.logger.error(f"Failed to read settings: {e}")
        if self.settings.get("signinPageUrl") in OLD_SIGNIN_PAGE_URLS:
            self.settings["signinPageUrl"] = DEFAULT_SETTINGS["signinPageUrl"]
        # Older versions saved with the default (often world-readable) permissions, including the
        # copies under the plugin's old names, which hold the sign-in until it has been imported.
        for settings_file in (self.settings_path, *self._old_settings()):
            try:
                _owner_only(settings_file)
            except OSError as e:
                decky.logger.warning(f"Couldn't make {settings_file} owner-only: {e}")
        if loaded and path == self.settings_path:
            self._forget_old_signins()

    def _old_settings(self) -> list[str]:
        """Where the plugin kept its settings under its earlier names."""
        parent = os.path.dirname(decky.DECKY_PLUGIN_SETTINGS_DIR)
        return [os.path.join(parent, folder, "settings.json") for folder in OLD_PLUGIN_FOLDERS]

    def _forget_old_signins(self):
        """Takes the Apple Music sign-in out of the old settings files, so signing out leaves no copy.
        Only once this plugin has its own settings file: until then the old one is still needed."""
        for path in self._old_settings():
            if os.path.islink(path):
                continue
            old = _read_json(path, None)
            if not isinstance(old, dict) or not old.get("musicUserToken"):
                continue
            try:
                _write_json(path, {**old, "musicUserToken": ""})
            except OSError as e:
                decky.logger.warning(f"Couldn't remove the old sign-in from {path}: {e}")

    async def _main(self):
        self._ensure()
        decky.logger.info("SideTracks backend loaded")
        # Steam's "clear web browser data" removes the Widevine copy: put it back.
        # It takes effect the next time Steam starts; the UI says so.
        if self.settings.get("widevineEnabled") and _steam_profile() and not self._installed_widevine():
            result = self._enable_widevine()
            decky.logger.info(f"Restored Widevine for full-length songs: {result.get('version') or result.get('error')}")

    async def _unload(self):
        await self._stop_pairing()
        if getattr(self, "settings_path", None):
            self._save()
        decky.logger.info("SideTracks backend unloaded")

    async def _uninstall(self):
        pass

    def _save(self):
        """Owner-only (0600): the file holds the Apple Music sign-in."""
        os.makedirs(os.path.dirname(self.settings_path), exist_ok=True)
        tmp = self.settings_path + ".tmp"
        with os.fdopen(_create_exclusive(tmp), "w", encoding="utf-8") as f:
            json.dump(self.settings, f)
        os.replace(tmp, self.settings_path)

    # ---------- settings ----------
    async def get_settings(self) -> dict[str, Any]:
        self._ensure()
        # never hand the progress maps to the UI; they can grow large
        return {k: v for k, v in self.settings.items() if k not in PRIVATE_KEYS}

    async def set_setting(self, key: str, value: Any) -> bool:
        self._ensure()
        if key not in DEFAULT_SETTINGS or key in (*PRIVATE_KEYS, "subscriptions"):
            return False
        self.settings[key] = value
        self._save()
        return True

    async def log_playback(self, level: str, text: str) -> bool:
        """A MusicKit warning or playback error from the UI, kept in the Decky log for debugging."""
        if level not in ("warning", "error") or not isinstance(text, str):
            return False
        line = "".join(c if c.isprintable() else " " for c in text[:300]).strip()
        if not line:
            return False
        (decky.logger.error if level == "error" else decky.logger.warning)(f"MusicKit: {line}")
        return True

    async def get_music_user_token(self) -> str:
        """The Apple Music sign-in from phone sign-in, or "" when signed out."""
        self._ensure()
        return str(self.settings.get("musicUserToken") or "")

    async def set_music_user_token(self, token: str) -> bool:
        """Saves the sign-in the UI decrypted after phone sign-in; "" signs out."""
        self._ensure()
        if not isinstance(token, str) or len(token) > MAX_TOKEN_CHARS:
            return False
        self.settings["musicUserToken"] = token.strip()
        self._save()
        self._forget_old_signins()
        return True

    # ---------- podcast library ----------
    async def get_subscriptions(self) -> list[dict[str, Any]]:
        self._ensure()
        return self.settings.get("subscriptions", [])

    async def subscribe(self, podcast: dict[str, Any]) -> list[dict[str, Any]]:
        self._ensure()
        subs = [s for s in self.settings["subscriptions"] if s.get("feedUrl") != podcast.get("feedUrl")]
        subs.insert(0, podcast)
        self.settings["subscriptions"] = subs
        self._save()
        return subs

    async def unsubscribe(self, feed_url: str) -> list[dict[str, Any]]:
        self._ensure()
        self.settings["subscriptions"] = [
            s for s in self.settings["subscriptions"] if s.get("feedUrl") != feed_url
        ]
        self._save()
        return self.settings["subscriptions"]

    # ---------- resume positions ----------
    async def get_progress(self, guids: list[str]) -> dict[str, int]:
        self._ensure()
        progress = self.settings.get("progress", {})
        return {g: progress[g] for g in guids if g in progress}

    async def save_progress(self, guid: str, seconds: float, meta: dict[str, Any] | None = None) -> bool:
        """Remember where an episode stopped. `meta` (title, show, artwork, url,
        duration, feedUrl) puts it on the "Continue listening" list."""
        self._ensure()
        if not isinstance(guid, str) or len(guid) > MAX_FIELD_CHARS:
            return False
        progress = self.settings.setdefault("progress", {})
        history = self.settings.setdefault("history", {})
        duration = float((meta or history.get(guid) or {}).get("duration") or 0)
        finished = duration > 0 and seconds >= duration - min(FINISHED_WITHIN_SECONDS, duration * 0.05)
        if seconds <= 5 or finished:
            progress.pop(guid, None)
            history.pop(guid, None)
        else:
            progress[guid] = int(seconds)
            entry = history.pop(guid, {})  # re-insert so the newest is last
            if meta:
                entry.update(_history_fields(meta))
            if entry.get("url"):
                entry.update(position=int(seconds), updated=int(time.time()))
                history[guid] = entry
        if len(progress) > MAX_PROGRESS_ENTRIES:  # keep the file small
            for k in list(progress)[: len(progress) - MAX_PROGRESS_ENTRIES]:
                del progress[k]
        if len(history) > MAX_HISTORY_ENTRIES:
            for k in list(history)[: len(history) - MAX_HISTORY_ENTRIES]:
                del history[k]
        self._save()
        return True

    async def get_continue_listening(self) -> list[dict[str, Any]]:
        """Episodes started but not finished, most recent first."""
        self._ensure()
        history = self.settings.get("history", {})
        return [{"guid": g, **e} for g, e in reversed(list(history.items()))]

    # ---------- phone sign-in ----------
    async def start_phone_signin(self) -> dict[str, Any]:
        """Open the pairing endpoint. Returns where the phone should send the token."""
        self._ensure()
        await self._stop_pairing()
        self._pair_code = os.urandom(16).hex()
        self._pair_expires = time.monotonic() + PAIRING_TTL_SECONDS
        ip = _lan_ip()  # listen only on the address the phone will use
        self._pair_server = await asyncio.start_server(self._handle_http, host=ip, port=0)
        port = self._pair_server.sockets[0].getsockname()[1]
        self._pair_timer = asyncio.get_running_loop().call_later(
            PAIRING_TTL_SECONDS, lambda: asyncio.ensure_future(self._stop_pairing())
        )
        deck_url = f"http://{ip}:{port}"
        decky.logger.info(f"Phone sign-in waiting on {deck_url}")
        return {"deckUrl": deck_url, "code": self._pair_code, "expiresIn": PAIRING_TTL_SECONDS}

    async def cancel_phone_signin(self) -> bool:
        await self._stop_pairing()
        return True

    async def _stop_pairing(self):
        if self._pair_timer is not None:
            self._pair_timer.cancel()
            self._pair_timer = None
        server, self._pair_server = self._pair_server, None
        self._pair_code = ""
        if server is not None:
            server.close()
            await server.wait_closed()

    async def _handle_http(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        status, ctype, body = 404, "text/plain", b"Not found"
        finish = False
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
            if len(head) > MAX_REQUEST_BYTES:
                raise ValueError("headers too large")
            lines = head.decode("latin-1").split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {k.strip().lower(): v.strip() for k, _, v in (ln.partition(":") for ln in lines[1:] if ln)}
            path = path.split("?", 1)[0]
            if method == "GET" and path == "/callback":
                status, ctype, body = 200, "text/html; charset=utf-8", CALLBACK_PAGE
            elif method == "POST" and path == "/pair":
                length = int(headers.get("content-length", "0"))
                if length > MAX_REQUEST_BYTES:
                    raise ValueError("body too large")
                data = json.loads(await asyncio.wait_for(reader.readexactly(length), timeout=10) or b"{}")
                status, body, finish = await self._pair(data)
                ctype = "application/json"
        except Exception as e:
            status, ctype, body = 400, "application/json", json.dumps({"ok": False, "error": str(e)}).encode()
        try:
            writer.write(
                f"HTTP/1.1 {status} {'OK' if status == 200 else 'Error'}\r\n"
                f"Content-Type: {ctype}\r\nContent-Length: {len(body)}\r\n"
                "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            await writer.drain()
        finally:
            writer.close()
        if finish:
            sealed, self._pair_sealed = self._pair_sealed, ""
            await self._stop_pairing()
            await decky.emit("phone_signin", {"ok": True, "sealed": sealed})

    async def _pair(self, data: dict[str, Any]) -> tuple[int, bytes, bool]:
        def reply(status: int, ok: bool, error: str = "") -> tuple[int, bytes, bool]:
            return status, json.dumps({"ok": ok, "error": error}).encode(), ok

        if not self._pair_code or time.monotonic() > self._pair_expires:
            return reply(410, False, "This sign-in code expired. Start again on the Deck.")
        if not _same(str(data.get("code", "")), self._pair_code):
            return reply(403, False, "Wrong sign-in code. Scan the QR code on the Deck again.")
        sealed = str(data.get("sealed", ""))
        if not sealed or len(sealed) > MAX_SEALED_CHARS or not set(sealed) <= BASE64URL:
            return reply(400, False, "This sign-in page is out of date. Update SideTracks and scan again.")
        # Used up before anything is written back, so a stalled reply can't leave it valid.
        self._pair_code = ""
        self._pair_sealed = sealed
        decky.logger.info("Phone sign-in received")
        return reply(200, True)

    # ---------- outside addresses ----------
    async def check_host(self, host: str) -> dict[str, Any]:
        """Whether every address `host` resolves to is on the public internet."""
        host = str(host).strip().strip("[]").rstrip(".").lower()
        if not host or len(host) > 253:
            return {"ok": False, "error": "This web address has no valid host."}
        try:
            addrs = await asyncio.wait_for(_addresses(host), timeout=5)
        except (OSError, asyncio.TimeoutError, UnicodeError):
            return {"ok": False, "error": f"Couldn't look up {host}. Check the Deck's internet connection."}
        if not addrs or not all(_public_ip(a) for a in addrs):
            decky.logger.warning(f"Refused {host}: it leads to {', '.join(addrs) or 'nowhere'}")
            return {"ok": False, "error": f"{host} points at your local network, so SideTracks won't open it."}
        return {"ok": True}

    # ---------- diagnostics ----------
    # ---------- full-length songs ----------
    def _installed_widevine(self) -> dict[str, str] | None:
        """The Widevine library Steam's browser will load at its next start, if any."""
        profile = _steam_profile()
        if not profile:
            return None
        hint = _read_json(os.path.join(profile, WIDEVINE_DIR, WIDEVINE_HINT), {})
        path = hint.get("Path") if isinstance(hint, dict) else None
        if not isinstance(path, str) or os.path.dirname(os.path.realpath(path)) != os.path.join(profile, WIDEVINE_DIR):
            return None
        return _read_cdm(path)

    def _enable_widevine(self) -> dict[str, Any]:
        profile = _steam_profile()
        if not profile:
            return {"ok": False, "error": "Steam's browser data wasn't found on this device."}
        sources = _widevine_sources()
        if not sources:
            return {"ok": False, "error": "No Widevine library found. Install Google Chrome from Discover first."}
        source = sources[0]
        version = source["version"]
        try:
            folder = _widevine_folder(profile)
            dest = os.path.join(folder, version)
            marker_path = os.path.join(folder, WIDEVINE_MARKER)
            os.makedirs(folder, exist_ok=True)
            ours = _our_versions(marker_path)
            if not _read_cdm(dest):
                tmp = os.path.join(folder, f".{version}.tmp")
                _remove_tree(tmp)
                _copy_tree(source["path"], tmp)
                _remove_tree(dest)
                os.replace(tmp, dest)
                ours.add(version)
            _write_json(os.path.join(folder, WIDEVINE_HINT), {"Path": dest})
            for old in ours - {version}:  # older copies we made
                _remove_tree(os.path.join(folder, old))
            _write_json(marker_path, {"versions": sorted(ours & {version})})
        except OSError as e:
            decky.logger.error(f"Widevine copy failed: {e}")
            return {"ok": False, "error": f"Couldn't copy Widevine: {e}"}
        self.settings["widevineEnabled"] = True
        self._save()
        decky.logger.info(f"Widevine {version} from {source['name']} ready for Steam's browser")
        return {"ok": True, "version": version, "source": source["name"]}

    async def widevine_status(self) -> dict[str, Any]:
        self._ensure()
        installed = self._installed_widevine()
        sources = _widevine_sources()
        source = sources[0] if sources else None
        return {
            "profileFound": _steam_profile() is not None,
            "enabled": bool(self.settings.get("widevineEnabled")),
            "installedVersion": installed["version"] if installed else None,
            "sourceVersion": source["version"] if source else None,
            "sourceName": source["name"] if source else None,
            "updateAvailable": bool(
                installed and source and _version_key(source["version"]) > _version_key(installed["version"])
            ),
        }

    async def widevine_enable(self) -> dict[str, Any]:
        self._ensure()
        return self._enable_widevine()

    async def widevine_disable(self) -> dict[str, Any]:
        self._ensure()
        self.settings["widevineEnabled"] = False
        self._save()
        profile = _steam_profile()
        if not profile:
            return {"ok": True}
        try:
            folder = _widevine_folder(profile)
            marker_path = os.path.join(folder, WIDEVINE_MARKER)
            ours = _our_versions(marker_path)
            hint_path = os.path.join(folder, WIDEVINE_HINT)
            hint = _read_json(hint_path, {})
            if isinstance(hint, dict) and os.path.basename(str(hint.get("Path", ""))) in ours:
                os.remove(hint_path)
            for version in ours:
                _remove_tree(os.path.join(folder, version))
            _remove_tree(marker_path)
            if os.path.isdir(folder) and not os.listdir(folder):
                os.rmdir(folder)
        except OSError as e:
            decky.logger.error(f"Widevine removal failed: {e}")
            return {"ok": False, "error": f"Couldn't remove Widevine: {e}"}
        decky.logger.info("Widevine for Steam's browser turned off")
        return {"ok": True}

    async def get_diagnostics(self) -> dict[str, Any]:
        """Shown in the Settings tab so on-device problems can be reported."""
        import platform
        import sys

        self._ensure()
        return {
            "backend": "ok",
            "python": sys.version.split()[0],
            "platform": platform.platform(),
            "settingsPath": self.settings_path,
        }
