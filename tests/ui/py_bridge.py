"""Runs main.py the way Decky Loader does, for the UI harness.

Mirrors decky_loader/plugin/sandboxed_plugin.py: a `decky` module is injected,
main.py is loaded with spec_from_file_location, Plugin() is instantiated,
_main() runs as a task, and each call is {"id", "method", "args"} -> a JSON
response {"id", "res", "success"} where an exception becomes success=false and
res=str(e). One JSON message per line on stdin/stdout.
"""
import asyncio
import json
import logging
import os
import sys
import types
from importlib.util import module_from_spec, spec_from_file_location

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
settings_dir = os.environ["HARNESS_SETTINGS_DIR"]

decky = types.ModuleType("decky")
decky.DECKY_PLUGIN_SETTINGS_DIR = settings_dir
# A throwaway home: Steam's browser profile and Chrome/Brave Widevine fixtures live here.
decky.DECKY_USER_HOME = os.environ["HARNESS_HOME"]
decky.logger = logging.getLogger("plugin")
logging.basicConfig(stream=sys.stderr, level=logging.INFO)


async def _emit(event, *args):
    sys.stdout.write(json.dumps({"event": event, "args": list(args)}) + "\n")
    sys.stdout.flush()


decky.emit = _emit

# Where the harness's hosts "resolve". intranet.example.com stands in for a public-looking name
# that leads into the home network.
FAKE_DNS = {
    "feeds.example.com": "93.184.215.14",
    "media.example.com": "93.184.215.14",
    "audio-ssl.itunes.apple.com": "17.253.144.10",
    "intranet.example.com": "192.168.1.20",
}


async def _fake_dns(host):
    if host not in FAKE_DNS:
        raise OSError(f"harness has no DNS entry for {host}")
    return [FAKE_DNS[host]]
sys.modules["decky"] = decky
sys.modules["decky_plugin"] = decky


async def main():
    spec = spec_from_file_location("_", os.path.join(ROOT, "main.py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    module.FLATPAK_SYSTEM_DIR = os.path.join(decky.DECKY_USER_HOME, "flatpak-system")  # never the real one
    module._addresses = _fake_dns  # no real DNS: the harness serves every host itself
    plugin = module.Plugin()
    asyncio.get_event_loop().create_task(plugin._main())

    loop = asyncio.get_event_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    while line := await reader.readline():
        data = json.loads(line)
        d = {"id": data["id"], "res": None, "success": True}
        try:
            if data["method"].startswith("_"):
                raise RuntimeError(f"tried to call private method {data['method']}")
            d["res"] = await getattr(plugin, data["method"])(*data["args"])
        except Exception as e:
            d["res"] = str(e)
            d["success"] = False
        sys.stdout.write(json.dumps(d, ensure_ascii=False) + "\n")
        sys.stdout.flush()


asyncio.run(main())
