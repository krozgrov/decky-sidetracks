"""Offline tests for the backend. Run: python3 -m unittest discover tests"""
import ast
import asyncio
import json
import os
import stat
import sys
import tempfile
import types
import unittest

ROOT = os.path.join(os.path.dirname(__file__), "..")

# Stub the `decky` module that Decky Loader injects at runtime. Only names that
# exist in Decky's real module (decky_loader/plugin/imports/decky.py) belong here.
_tmp = tempfile.mkdtemp()
decky = types.ModuleType("decky")
decky.DECKY_PLUGIN_SETTINGS_DIR = _tmp
decky.logger = types.SimpleNamespace(info=print, error=print, warning=print)
EMITTED = []


async def _emit(event, *args):
    EMITTED.append((event, args))


decky.emit = _emit
sys.modules["decky"] = decky
sys.path.insert(0, ROOT)

import main  # noqa: E402

# Modules known to be inside Decky Loader's frozen Python: imported by Decky
# itself (see its backend/decky_loader and pyinstaller.spec hiddenimports).
# Anything else may be missing on a real device and stops the backend loading.
# socket: asyncio can't work without it, so it is always in the bundle.
ALLOWED_IMPORTS = {"asyncio", "json", "os", "socket", "sys", "platform", "time", "typing", "decky"}


class FreshSettingsDir(unittest.TestCase):
    """Each test gets its own empty Decky settings directory."""

    def setUp(self):
        # In a folder of its own: the plugin looks beside it for its old settings folders.
        decky.DECKY_PLUGIN_SETTINGS_DIR = os.path.join(tempfile.mkdtemp(), "decky-sidetracks")
        os.mkdir(decky.DECKY_PLUGIN_SETTINGS_DIR)
        # Never look at the real home or /var/lib/flatpak of the machine running the tests.
        decky.DECKY_USER_HOME = tempfile.mkdtemp()
        main.FLATPAK_SYSTEM_DIR = os.path.join(decky.DECKY_USER_HOME, "flatpak-system")


class ImportGuardTests(unittest.TestCase):
    def test_main_only_imports_modules_decky_bundles(self):
        with open(os.path.join(ROOT, "main.py"), encoding="utf-8") as f:
            tree = ast.parse(f.read())
        used = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                used.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                used.add(node.module)
        self.assertEqual(used - ALLOWED_IMPORTS, set(), "main.py imports modules Decky may not bundle")


class DeckyProtocolTests(FreshSettingsDir):
    """Call every public method the way Decky does: positional args decoded from
    JSON, and the result must survive json.dumps (Decky's socket response)."""

    def test_public_methods_return_json(self):
        p = main.Plugin()
        pod = {"collectionId": 1, "title": "T", "artist": "A", "artwork": "", "feedUrl": "https://x/f"}
        calls = {
            "get_settings": [],
            "set_setting": ["country", "gb"],
            "get_subscriptions": [],
            "subscribe": [pod],
            "unsubscribe": ["https://x/f"],
            "get_progress": [["a"]],
            "save_progress": ["a", 30.5, {"title": "E", "url": "https://x/a.mp3", "duration": 600}],
            "get_continue_listening": [],
            "get_diagnostics": [],
            "start_phone_signin": [],
            "cancel_phone_signin": [],
            "get_music_user_token": [],
            "set_music_user_token": ["token"],
            "check_host": ["127.0.0.1"],
            "log_playback": ["warning", "license renewal failed"],
            "widevine_status": [],
            "widevine_enable": [],
            "widevine_disable": [],
        }
        public = {n for n in dir(main.Plugin) if not n.startswith("_") and callable(getattr(main.Plugin, n))}
        self.assertEqual(public, set(calls), "update this test when adding backend methods")
        async def run_all():
            for name, args in calls.items():
                args = json.loads(json.dumps(args))
                json.dumps(await getattr(p, name)(*args))

        asyncio.run(run_all())


class PhoneSigninTests(FreshSettingsDir, unittest.IsolatedAsyncioTestCase):
    """The pairing endpoint, over real sockets."""

    async def asyncSetUp(self):
        EMITTED.clear()
        self.p = main.Plugin()
        self.info = await self.p.start_phone_signin()
        host, port = self.info["deckUrl"].removeprefix("http://").split(":")
        self.addr = (host, int(port))

    async def asyncTearDown(self):
        await self.p.cancel_phone_signin()

    async def request(self, raw: bytes) -> tuple[int, bytes]:
        reader, writer = await asyncio.open_connection(*self.addr)
        writer.write(raw)
        await writer.drain()
        data = await reader.read()
        writer.close()
        head, _, body = data.partition(b"\r\n\r\n")
        return int(head.split(b" ")[1]), body

    async def post_pair(self, payload: dict) -> tuple[int, dict]:
        body = json.dumps(payload).encode()
        status, out = await self.request(
            b"POST /pair HTTP/1.1\r\nHost: deck\r\nContent-Type: application/json\r\n"
            + f"Content-Length: {len(body)}\r\n\r\n".encode() + body
        )
        return status, json.loads(out)

    async def test_returns_lan_url_and_one_time_code(self):
        self.assertTrue(self.info["deckUrl"].startswith("http://"))
        self.assertEqual(len(self.info["code"]), 32)
        self.assertEqual(self.info["expiresIn"], main.PAIRING_TTL_SECONDS)

    async def test_callback_page_served(self):
        status, body = await self.request(b"GET /callback HTTP/1.1\r\nHost: deck\r\n\r\n")
        self.assertEqual(status, 200)
        self.assertIn(b"/pair", body)
        self.assertIn(b"Finishing sign-in&hellip;", body)  # not a literal \u2026

    async def test_unknown_path_404(self):
        status, _ = await self.request(b"GET /settings.json HTTP/1.1\r\nHost: deck\r\n\r\n")
        self.assertEqual(status, 404)

    async def test_wrong_code_rejected_and_nothing_saved(self):
        status, out = await self.post_pair({"code": "0" * 32, "sealed": "c3RvbGVu"})
        self.assertEqual(status, 403)
        self.assertFalse(out["ok"])
        self.assertEqual(self.p.settings["musicUserToken"], "")
        self.assertEqual(EMITTED, [])

    async def test_right_code_hands_sealed_token_to_ui_and_closes(self):
        status, out = await self.post_pair({"code": self.info["code"], "sealed": "AAAA-bbbb_CCCC"})
        self.assertEqual((status, out["ok"]), (200, True))
        # The backend never sees the token: the UI holds the key and saves it
        self.assertEqual(self.p.settings["musicUserToken"], "")
        await asyncio.sleep(0.05)
        self.assertEqual(EMITTED, [("phone_signin", ({"ok": True, "sealed": "AAAA-bbbb_CCCC"},))])
        with self.assertRaises(OSError):  # single use: endpoint is gone
            await asyncio.open_connection(*self.addr)

    async def test_code_is_used_up_before_the_reply_is_written(self):
        status, _, finish = await self.p._pair({"code": self.info["code"], "sealed": "AAAA"})
        self.assertEqual((status, finish), (200, True))
        self.assertEqual(self.p._pair_code, "")
        status, _, _ = await self.p._pair({"code": self.info["code"], "sealed": "AAAA"})
        self.assertEqual(status, 410)

    async def test_expired_code_rejected(self):
        self.p._pair_expires = 0
        status, out = await self.post_pair({"code": self.info["code"], "sealed": "bGF0ZQ"})
        self.assertEqual(status, 410)
        self.assertEqual(self.p.settings["musicUserToken"], "")

    async def test_missing_or_plaintext_token_rejected(self):
        for payload in ({"sealed": ""}, {"token": "plain-user-token"}, {"sealed": "not base64url!"},
                        {"sealed": "A" * (main.MAX_SEALED_CHARS + 1)}):
            status, _ = await self.post_pair({"code": self.info["code"], **payload})
            self.assertEqual(status, 400, payload)
        self.assertEqual(self.p.settings["musicUserToken"], "")
        self.assertEqual(EMITTED, [])

    async def test_oversized_body_rejected(self):
        status, _ = await self.request(
            b"POST /pair HTTP/1.1\r\nHost: deck\r\nContent-Length: 999999\r\n\r\n"
        )
        self.assertEqual(status, 400)


class OutsideAddressTests(unittest.IsolatedAsyncioTestCase):
    """check_host: where a feed or episode host really leads (Decky's proxy fetches from the Deck)."""

    def test_public_and_non_public_addresses(self):
        public = ["8.8.8.8", "93.184.215.14", "172.32.0.1", "::ffff:8.8.8.8", "2606:4700::1111"]
        local = ["10.1.2.3", "192.168.1.1", "127.0.0.1", "172.31.255.255", "100.64.0.1", "169.254.169.254",
                 "0.0.0.0", "224.0.0.1",  # noqa: S104 - a test value, not a bind address
                 "255.255.255.255", "::", "::1", "fe80::1", "fe80::1%eth0", "fc00::1",
                 "::ffff:192.168.0.1", "2001:db8::1", "2002:c0a8:101::1", "2001:0:1::1", "64:ff9b::a00:1", "bogus"]
        for a in public:
            self.assertTrue(main._public_ip(a), a)
        for a in local:
            self.assertFalse(main._public_ip(a), a)

    async def check(self, host, *addrs, error=None):
        async def fake(h):
            self.assertEqual(h, host.strip("[]").rstrip(".").lower())
            if error:
                raise error
            return list(addrs)

        real, main._addresses = main._addresses, fake
        try:
            return await main.Plugin().check_host(host)
        finally:
            main._addresses = real

    async def test_public_host_allowed(self):
        self.assertEqual(await self.check("feeds.example.com", "93.184.215.14", "2606:4700::1"), {"ok": True})

    async def test_host_leading_home_refused(self):
        r = await self.check("intranet.example.com", "192.168.1.20")
        self.assertFalse(r["ok"])
        self.assertIn("local network", r["error"])

    async def test_any_private_address_refuses_the_host(self):
        self.assertFalse((await self.check("mixed.example.com", "93.184.215.14", "127.0.0.1"))["ok"])

    async def test_lookup_failure_refuses(self):
        r = await self.check("nowhere.example.com", error=OSError("no such host"))
        self.assertFalse(r["ok"])
        self.assertIn("Couldn't look up", r["error"])

    async def test_empty_or_oversized_host_refused(self):
        p = main.Plugin()
        self.assertFalse((await p.check_host(""))["ok"])
        self.assertFalse((await p.check_host("a" * 300))["ok"])

    async def test_real_lookup_of_an_ip_literal(self):
        self.assertFalse((await main.Plugin().check_host("127.0.0.1"))["ok"])
        self.assertTrue((await main.Plugin().check_host("8.8.8.8"))["ok"])


class PluginTests(FreshSettingsDir):
    def setUp(self):
        super().setUp()
        self.p = main.Plugin()
        asyncio.run(self.p._main())

    def test_subscriptions_and_progress(self):
        pod = {"collectionId": 1, "title": "T", "artist": "A", "artwork": "", "feedUrl": "https://x/feed"}
        run = asyncio.run
        self.assertEqual(len(run(self.p.subscribe(pod))), 1)
        self.assertEqual(len(run(self.p.subscribe(pod))), 1)  # no duplicates
        run(self.p.save_progress("g", 120.7))
        reloaded = main.Plugin()
        run(reloaded._main())
        self.assertEqual(reloaded.settings["progress"]["g"], 120)
        self.assertEqual(run(reloaded.get_progress(["g", "missing"])), {"g": 120})
        self.assertEqual(len(run(reloaded.get_subscriptions())), 1)
        self.assertNotIn("progress", run(reloaded.get_settings()))
        run(self.p.save_progress("g", 2))  # near start clears it
        self.assertNotIn("g", self.p.settings["progress"])
        self.assertEqual(run(self.p.unsubscribe("https://x/feed")), [])

    def test_continue_listening(self):
        run = asyncio.run
        meta = {"title": "Ep 1", "show": "Show", "artwork": "", "url": "https://x/1.mp3", "duration": 3600,
                "feedUrl": "https://x/feed", "evil": "dropped"}
        run(self.p.save_progress("e1", 600, meta))
        run(self.p.save_progress("e2", 100, {**meta, "title": "Ep 2", "url": "https://x/2.mp3"}))
        run(self.p.save_progress("e1", 700))  # a later save without meta keeps the details
        items = run(self.p.get_continue_listening())
        self.assertEqual([i["guid"] for i in items], ["e1", "e2"])  # most recent first
        self.assertEqual(items[0]["position"], 700)
        self.assertEqual(items[0]["title"], "Ep 1")
        self.assertNotIn("evil", items[0])
        self.assertNotIn("history", run(self.p.get_settings()))
        self.assertFalse(run(self.p.set_setting("history", {})))
        run(self.p.save_progress("e1", 3590))  # within 30 s of the end: finished
        self.assertEqual([i["guid"] for i in run(self.p.get_continue_listening())], ["e2"])
        self.assertNotIn("e1", self.p.settings["progress"])
        run(self.p.save_progress("e3", 50))  # no details known: resume only, not listed
        self.assertEqual(len(run(self.p.get_continue_listening())), 1)
        for i in range(40):
            run(self.p.save_progress(f"x{i}", 60, {**meta, "url": f"https://x/{i}.mp3"}))
        self.assertEqual(len(run(self.p.get_continue_listening())), main.MAX_HISTORY_ENTRIES)

    def test_settings_live_in_decky_plugin_settings_dir(self):
        self.assertTrue(self.p.settings_path.startswith(decky.DECKY_PLUGIN_SETTINGS_DIR))

    def test_log_playback_writes_one_clean_line(self):
        lines = []
        saved = decky.logger
        decky.logger = types.SimpleNamespace(info=print, error=lines.append, warning=lines.append)
        try:
            self.assertTrue(asyncio.run(self.p.log_playback("warning", "renewal failed\nstatus 403")))
            self.assertTrue(asyncio.run(self.p.log_playback("error", "x" * 1000)))
            self.assertFalse(asyncio.run(self.p.log_playback("info", "ignored")))
            self.assertFalse(asyncio.run(self.p.log_playback("warning", "  ")))
        finally:
            decky.logger = saved
        self.assertEqual(lines[0], "MusicKit: renewal failed status 403")
        self.assertEqual(len(lines), 2)
        self.assertLessEqual(len(lines[1]), len("MusicKit: ") + 300)

    def test_set_setting_guards(self):
        self.assertTrue(asyncio.run(self.p.set_setting("volume", 0.5)))
        self.assertFalse(asyncio.run(self.p.set_setting("progress", {})))
        self.assertFalse(asyncio.run(self.p.set_setting("bogus", 1)))
        self.assertTrue(self.p.settings["autoplay"])  # on by default, like Apple Music
        self.assertTrue(asyncio.run(self.p.set_setting("autoplay", False)))
        self.assertFalse(self.p.settings["autoplay"])

    def test_episode_order_is_remembered(self):
        self.assertEqual(asyncio.run(self.p.get_settings())["oldestFirst"], [])
        self.assertTrue(asyncio.run(self.p.set_setting("oldestFirst", ["https://x/feed"])))
        reloaded = main.Plugin()
        self.assertEqual(asyncio.run(reloaded.get_settings())["oldestFirst"], ["https://x/feed"])


class RenameMigrationTests(unittest.TestCase):
    def _import_from(self, folder, url):
        root = tempfile.mkdtemp()
        old = os.path.join(root, folder)
        os.makedirs(old)
        with open(os.path.join(old, "settings.json"), "w", encoding="utf-8") as f:
            json.dump({"musicUserToken": "kept", "signinPageUrl": url,
                       "subscriptions": [{"feedUrl": "https://x/f"}]}, f)
        decky.DECKY_PLUGIN_SETTINGS_DIR = os.path.join(root, "decky-sidetracks")
        p = main.Plugin()
        s = asyncio.run(p.get_settings())
        self.assertEqual(asyncio.run(p.get_music_user_token()), "kept")
        self.assertNotIn("musicUserToken", s)
        self.assertEqual(len(s["subscriptions"]), 1)
        self.assertEqual(s["signinPageUrl"], main.DEFAULT_SETTINGS["signinPageUrl"])
        self.assertIn("decky-sidetracks", s["signinPageUrl"])
        asyncio.run(p.save_progress("g", 60))  # first save writes the new folder
        self.assertTrue(os.path.exists(os.path.join(root, "decky-sidetracks", "settings.json")))

    def test_settings_from_every_old_plugin_folder_are_imported(self):
        for folder, url in zip(main.OLD_PLUGIN_FOLDERS, main.OLD_SIGNIN_PAGE_URLS):
            with self.subTest(folder=folder):
                self._import_from(folder, url)


def _fake_cdm(folder, version, interfaces="10", library=True):
    """A Widevine folder like Chrome's: manifest.json and the library."""
    lib_dir = os.path.join(folder, "_platform_specific", "linux_x64")
    os.makedirs(lib_dir, exist_ok=True)
    with open(os.path.join(folder, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump({"version": version, "x-cdm-interface-versions": interfaces}, f)
    if library:
        lib = os.path.join(lib_dir, "libwidevinecdm.so")
        with open(lib, "wb") as f:
            f.write(b"\x7fELF fake " + version.encode())
        os.chmod(lib, 0o700)  # owner-only; the copy must keep it
    return folder


class WidevineTests(FreshSettingsDir):
    """Full-length songs: copying a Widevine library into Steam's browser profile."""

    def setUp(self):
        super().setUp()
        self.home = decky.DECKY_USER_HOME
        self.profile = os.path.join(self.home, ".local", "share", "Steam", "config", "htmlcache")
        os.makedirs(self.profile)
        open(os.path.join(self.profile, "Local State"), "w").close()
        self.chrome = os.path.join(
            main.FLATPAK_SYSTEM_DIR, "app", "com.google.Chrome", "current", "active", "files", "extra", "WidevineCdm"
        )
        self.brave = os.path.join(
            self.home, ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", "WidevineCdm"
        )
        self.p = main.Plugin()
        self.folder = os.path.join(os.path.realpath(self.profile), "WidevineCdm")

    def run_(self, coro):
        return asyncio.run(coro)

    def hint(self):
        with open(os.path.join(self.folder, "latest-component-updated-widevine-cdm"), encoding="utf-8") as f:
            return json.load(f)

    def test_no_source_says_install_chrome(self):
        status = self.run_(self.p.widevine_status())
        self.assertTrue(status["profileFound"])
        self.assertIsNone(status["sourceVersion"])
        result = self.run_(self.p.widevine_enable())
        self.assertFalse(result["ok"])
        self.assertIn("Google Chrome", result["error"])
        self.assertFalse(os.path.exists(self.folder))

    def test_no_steam_profile_changes_nothing(self):
        os.remove(os.path.join(self.profile, "Local State"))
        _fake_cdm(self.chrome, "4.10.3112.0")
        self.assertFalse(self.run_(self.p.widevine_status())["profileFound"])
        self.assertFalse(self.run_(self.p.widevine_enable())["ok"])
        self.assertFalse(os.path.exists(self.folder))

    def test_picks_newest_compatible_source(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        _fake_cdm(os.path.join(self.brave, "4.10.9999.0"), "4.10.9999.0", interfaces="11")  # wrong interface
        _fake_cdm(os.path.join(self.brave, "4.10.5000.0"), "4.10.5000.0", library=False)  # no library
        _fake_cdm(os.path.join(self.brave, "4.10.4000.0"), "4.10.4000.0", interfaces="9,10")
        status = self.run_(self.p.widevine_status())
        self.assertEqual((status["sourceVersion"], status["sourceName"]), ("4.10.4000.0", "Brave"))

    def test_chrome_profile_marker_file_is_ignored(self):
        # Chrome's Flatpak leaves an empty file named WidevineCdm in its profile.
        marker = os.path.join(self.home, ".var", "app", "com.google.Chrome", "config", "google-chrome", "WidevineCdm")
        os.makedirs(os.path.dirname(marker))
        open(marker, "w").close()
        _fake_cdm(self.chrome, "4.10.3112.0")
        self.assertEqual(self.run_(self.p.widevine_status())["sourceVersion"], "4.10.3112.0")

    def test_enable_copies_and_writes_hint_inside_widevinecdm(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        result = self.run_(self.p.widevine_enable())
        self.assertEqual((result["ok"], result["version"], result["source"]), (True, "4.10.3112.0", "Google Chrome"))
        dest = os.path.join(self.folder, "4.10.3112.0")
        self.assertEqual(self.hint(), {"Path": dest})
        lib = os.path.join(dest, "_platform_specific", "linux_x64", "libwidevinecdm.so")
        self.assertEqual(os.stat(lib).st_mode & 0o777, 0o700)
        self.assertFalse(os.path.exists(os.path.join(self.profile, "latest-component-updated-widevine-cdm")))
        status = self.run_(self.p.widevine_status())
        self.assertEqual((status["enabled"], status["installedVersion"], status["updateAvailable"]), (True, "4.10.3112.0", False))
        self.assertEqual([n for n in os.listdir(self.folder) if n.endswith(".tmp")], [])

    def test_update_replaces_our_older_copy(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        self.run_(self.p.widevine_enable())
        _fake_cdm(os.path.join(self.brave, "4.10.4000.0"), "4.10.4000.0")
        self.assertTrue(self.run_(self.p.widevine_status())["updateAvailable"])
        self.run_(self.p.widevine_enable())
        self.assertEqual(self.hint(), {"Path": os.path.join(self.folder, "4.10.4000.0")})
        self.assertFalse(os.path.exists(os.path.join(self.folder, "4.10.3112.0")))

    def test_disable_removes_only_our_copy(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        foreign = _fake_cdm(os.path.join(self.folder, "1.0.0.0"), "1.0.0.0")  # not ours: must survive
        self.run_(self.p.widevine_enable())
        self.assertTrue(self.run_(self.p.widevine_disable())["ok"])
        self.assertTrue(os.path.isdir(foreign))
        self.assertFalse(os.path.exists(os.path.join(self.folder, "4.10.3112.0")))
        self.assertFalse(os.path.exists(os.path.join(self.folder, "latest-component-updated-widevine-cdm")))
        status = self.run_(self.p.widevine_status())
        self.assertEqual((status["enabled"], status["installedVersion"]), (False, None))

    def test_disable_cleans_up_empty_folder(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        self.run_(self.p.widevine_enable())
        self.run_(self.p.widevine_disable())
        self.assertFalse(os.path.exists(self.folder))

    def test_hint_outside_profile_is_not_trusted(self):
        elsewhere = _fake_cdm(os.path.join(self.home, "elsewhere", "4.10.3112.0"), "4.10.3112.0")
        os.makedirs(self.folder)
        with open(os.path.join(self.folder, "latest-component-updated-widevine-cdm"), "w") as f:
            json.dump({"Path": elsewhere}, f)
        self.assertIsNone(self.run_(self.p.widevine_status())["installedVersion"])

    def test_main_restores_copy_after_steam_clears_browser_data(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        self.run_(self.p.widevine_enable())
        main._remove_tree(self.folder)  # Steam -> Clear web browser data
        restarted = main.Plugin()
        self.run_(restarted._main())
        self.assertEqual(self.run_(restarted.widevine_status())["installedVersion"], "4.10.3112.0")

    def write_marker(self, versions):
        os.makedirs(self.folder, exist_ok=True)
        with open(os.path.join(self.folder, ".sidetracks"), "w") as f:
            json.dump({"versions": versions}, f)

    def test_edited_marker_cannot_delete_outside_widevinecdm(self):
        victim = os.path.join(self.home, "victim")
        os.makedirs(victim)
        open(os.path.join(victim, "keep.txt"), "w").close()
        sibling = os.path.join(os.path.dirname(self.folder), "Default")
        os.makedirs(sibling)
        self.write_marker(["../../../../victim", "../Default", "/etc", "..", ".", "4.10", " 4.1", "٤.١", {"x": 1}])
        self.assertTrue(self.run_(self.p.widevine_disable())["ok"])
        self.assertTrue(os.path.isfile(os.path.join(victim, "keep.txt")))
        self.assertTrue(os.path.isdir(sibling))

    def test_marker_that_is_not_a_dict_is_ignored(self):
        os.makedirs(self.folder)
        with open(os.path.join(self.folder, ".sidetracks"), "w") as f:
            json.dump(["../victim"], f)
        self.assertTrue(self.run_(self.p.widevine_disable())["ok"])

    def test_widevinecdm_link_is_refused(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        elsewhere = os.path.join(self.home, "elsewhere")
        os.makedirs(elsewhere)
        os.symlink(elsewhere, os.path.join(self.profile, "WidevineCdm"))
        self.assertFalse(self.run_(self.p.widevine_enable())["ok"])
        self.assertEqual(os.listdir(elsewhere), [])
        self.assertFalse(self.run_(self.p.widevine_disable())["ok"])

    def test_untrusted_libraries_are_not_sources(self):
        world = _fake_cdm(os.path.join(self.brave, "4.10.9000.0"), "4.10.9000.0")
        lib = os.path.join(world, "_platform_specific", "linux_x64", "libwidevinecdm.so")
        os.chmod(lib, os.stat(lib).st_mode | stat.S_IWOTH)  # noqa: S103 - deliberately unsafe: the case under test
        linked = _fake_cdm(os.path.join(self.brave, "4.10.8000.0"), "4.10.8000.0", library=False)
        real = _fake_cdm(os.path.join(self.home, "planted"), "4.10.8000.0")
        os.symlink(os.path.join(real, "_platform_specific", "linux_x64", "libwidevinecdm.so"),
                   os.path.join(linked, "_platform_specific", "linux_x64", "libwidevinecdm.so"))
        _fake_cdm(os.path.join(self.brave, "4.10.4000.0"), "4.10.4000.0")
        self.assertEqual(self.run_(self.p.widevine_status())["sourceVersion"], "4.10.4000.0")

    def test_odd_manifest_versions_are_not_sources(self):
        for i, version in enumerate(["../4.10.1.0", "4.10.1.0/..", "4", "4.10.1.0 ", "+4.10.1.0", "4.1٠.1.0"]):
            _fake_cdm(os.path.join(self.brave, f"odd{i}"), version)
        self.assertIsNone(self.run_(self.p.widevine_status())["sourceVersion"])

    def test_link_at_hint_temp_path_is_not_followed(self):
        _fake_cdm(self.chrome, "4.10.3112.0")
        target = os.path.join(self.home, "victim.txt")
        with open(target, "w") as f:
            f.write("untouched")
        os.makedirs(self.folder)
        os.symlink(target, os.path.join(self.folder, "latest-component-updated-widevine-cdm.tmp"))
        self.assertTrue(self.run_(self.p.widevine_enable())["ok"])
        with open(target) as f:
            self.assertEqual(f.read(), "untouched")
        self.assertEqual(self.hint(), {"Path": os.path.join(self.folder, "4.10.3112.0")})

    def test_links_inside_a_source_are_not_copied(self):
        src = _fake_cdm(self.chrome, "4.10.3112.0")
        os.symlink("/etc/passwd", os.path.join(src, "extra"))
        result = self.run_(self.p.widevine_enable())
        self.assertFalse(result["ok"])
        self.assertIn("link", result["error"])


class MusicUserTokenTests(FreshSettingsDir):
    """The Apple Music sign-in has its own calls and stays out of the general settings."""

    def test_token_kept_apart_from_settings(self):
        p = main.Plugin()
        self.assertTrue(asyncio.run(p.set_music_user_token("  user-token  ")))
        self.assertEqual(asyncio.run(p.get_music_user_token()), "user-token")
        self.assertNotIn("musicUserToken", asyncio.run(p.get_settings()))
        self.assertFalse(asyncio.run(p.set_setting("musicUserToken", "sneaky")))
        self.assertEqual(asyncio.run(main.Plugin().get_music_user_token()), "user-token")

    def test_sign_out_and_bad_values(self):
        p = main.Plugin()
        asyncio.run(p.set_music_user_token("t"))
        self.assertTrue(asyncio.run(p.set_music_user_token("")))
        self.assertEqual(asyncio.run(p.get_music_user_token()), "")
        self.assertFalse(asyncio.run(p.set_music_user_token(123)))
        self.assertFalse(asyncio.run(p.set_music_user_token("x" * (main.MAX_TOKEN_CHARS + 1))))


class SettingsFileTests(FreshSettingsDir):
    """The settings file holds the Apple Music sign-in, so only its owner may read it."""

    def path(self):
        return os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, "settings.json")

    def test_saved_owner_only(self):
        old = os.umask(0o022)
        try:
            asyncio.run(main.Plugin().set_setting("country", "gb"))
        finally:
            os.umask(old)
        self.assertEqual(os.stat(self.path()).st_mode & 0o777, 0o600)

    def test_older_world_readable_file_is_tightened_on_load(self):
        with open(self.path(), "w") as f:
            json.dump({"musicUserToken": "kept"}, f)
        os.chmod(self.path(), os.stat(self.path()).st_mode | stat.S_IRGRP | stat.S_IROTH)  # as older versions saved it
        asyncio.run(main.Plugin().get_settings())
        self.assertEqual(os.stat(self.path()).st_mode & 0o777, 0o600)

    def legacy(self, folder, **more):
        old = os.path.join(os.path.dirname(decky.DECKY_PLUGIN_SETTINGS_DIR), folder)
        os.makedirs(old)
        path = os.path.join(old, "settings.json")
        with open(path, "w") as f:
            json.dump({"musicUserToken": "old-copy", **more}, f)
        os.chmod(path, os.stat(path).st_mode | stat.S_IRGRP | stat.S_IROTH)  # as older versions saved it
        return path

    def test_legacy_copies_are_tightened_after_import(self):
        old = self.legacy("decky-apple-music")
        p = main.Plugin()
        self.assertEqual(asyncio.run(p.get_music_user_token()), "old-copy")
        self.assertEqual(os.stat(old).st_mode & 0o777, 0o600)

    def test_legacy_copies_are_tightened_even_when_current_exists(self):
        old = self.legacy("decky-sidetrack")
        asyncio.run(main.Plugin().set_setting("country", "gb"))
        asyncio.run(main.Plugin().get_settings())
        self.assertEqual(os.stat(old).st_mode & 0o777, 0o600)

    def read(self, path):
        with open(path) as f:
            return json.load(f)

    def test_signing_out_clears_the_sign_in_left_under_an_old_name(self):
        old = self.legacy("decky-apple-music", subscriptions=[{"feedUrl": "https://feeds.example.com/a.xml"}])
        p = main.Plugin()
        self.assertEqual(asyncio.run(p.get_music_user_token()), "old-copy")
        self.assertEqual(self.read(old)["musicUserToken"], "old-copy")  # needed until it's saved here
        self.assertTrue(asyncio.run(p.set_music_user_token("")))
        self.assertEqual(self.read(old), {"musicUserToken": "", "subscriptions": [{"feedUrl": "https://feeds.example.com/a.xml"}]})
        self.assertEqual(os.stat(old).st_mode & 0o777, 0o600)
        self.assertEqual(asyncio.run(main.Plugin().get_music_user_token()), "")

    def test_old_sign_in_is_cleared_on_load_once_imported(self):
        old = self.legacy("decky-sidetrack")
        asyncio.run(main.Plugin().set_setting("country", "gb"))  # imports, then saves under the new name
        p = main.Plugin()
        self.assertEqual(asyncio.run(p.get_music_user_token()), "old-copy")  # still signed in
        self.assertEqual(self.read(old)["musicUserToken"], "")

    def test_old_sign_in_is_kept_when_the_current_settings_are_unreadable(self):
        old = self.legacy("decky-sidetrack")
        with open(self.path(), "w") as f:
            f.write("{broken")
        asyncio.run(main.Plugin().get_settings())
        self.assertEqual(self.read(old)["musicUserToken"], "old-copy")

    def test_link_at_old_settings_is_left_alone(self):
        target = os.path.join(decky.DECKY_USER_HOME, "victim.json")
        with open(target, "w") as f:
            json.dump({"musicUserToken": "not ours"}, f)
        folder = os.path.join(os.path.dirname(decky.DECKY_PLUGIN_SETTINGS_DIR), "decky-sidetrack")
        os.makedirs(folder)
        os.symlink(target, os.path.join(folder, "settings.json"))
        asyncio.run(main.Plugin().set_music_user_token(""))
        self.assertEqual(self.read(target)["musicUserToken"], "not ours")

    def test_huge_feed_text_is_not_saved(self):
        p = main.Plugin()
        huge = "x" * (5 * 1024 * 1024)
        self.assertFalse(asyncio.run(p.save_progress(huge, 60)))
        meta = {"title": huge, "show": "Show", "artwork": huge, "url": "https://media.example.com/a.mp3", "duration": 600}
        self.assertTrue(asyncio.run(p.save_progress("ep", 60, meta)))
        [entry] = asyncio.run(p.get_continue_listening())
        self.assertEqual(entry["title"], "x" * main.MAX_FIELD_CHARS)
        self.assertNotIn("artwork", entry)
        self.assertEqual((entry["show"], entry["position"]), ("Show", 60))
        self.assertLess(os.path.getsize(self.path()), 20_000)

    def test_link_at_temp_path_is_not_followed(self):
        target = os.path.join(decky.DECKY_USER_HOME, "victim.txt")
        with open(target, "w") as f:
            f.write("untouched")
        os.symlink(target, self.path() + ".tmp")
        self.assertTrue(asyncio.run(main.Plugin().set_setting("country", "gb")))
        with open(target) as f:
            self.assertEqual(f.read(), "untouched")
        self.assertFalse(os.path.islink(self.path()))
        self.assertEqual(os.stat(self.path()).st_mode & 0o777, 0o600)


class EarlyCallTests(FreshSettingsDir):
    def test_methods_work_before_main(self):
        p = main.Plugin()  # _main not awaited yet
        self.assertEqual(asyncio.run(p.get_settings())["country"], "us")
        diag = asyncio.run(p.get_diagnostics())
        self.assertEqual(diag["backend"], "ok")


if __name__ == "__main__":
    unittest.main()
