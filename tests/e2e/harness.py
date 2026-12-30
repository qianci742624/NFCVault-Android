"""Shared local HTTP static-asset server & Chromium launcher for NFCVault X E2E suites."""
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
from threading import Thread

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
ASSETS_DIR = (REPO_ROOT / "app/src/main/assets/web").resolve()
assert (ASSETS_DIR / "app.mjs").is_file(), f"未找到前端资源目录：{ASSETS_DIR}"

DEFAULT_CHROMIUM_ARGS = ["--disable-dev-shm-usage", "--disable-gpu"]


class QuietWebHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}

    def log_message(self, *args):
        pass


@contextmanager
def serve_web_assets(directory: Path = ASSETS_DIR):
    """Starts a quiet local ThreadingHTTPServer serving web assets on an ephemeral loopback port."""
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietWebHandler, directory=str(directory))) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield server
        finally:
            server.shutdown()


def launch_chromium(playwright, extra_args=None):
    """Launches headless Chromium honoring the optional CHROMIUM env override."""
    args = list(DEFAULT_CHROMIUM_ARGS)
    if extra_args:
        args.extend(extra_args)
    return playwright.chromium.launch(executable_path=os.getenv("CHROMIUM") or None, args=args)


def build_base_mock_bridge_js(extra_handlers: str = "") -> str:
    """Returns a minimal reusable window.NFCVault Proxy init script for Playwright E2E suites."""
    return f"""
window.NFCVault = new Proxy({{}}, {{
  get: (_, k) => (...a) => {{
    if (k === "getCardsJson") return JSON.stringify(window.db || []);
    if (k === "saveCardsJson") {{ window.db = JSON.parse(a[0]); return true; }}
    if (k === "getWebDavConfig") return "{{}}";
    if (k === "systemAppearance") return JSON.stringify({{ dark: false, scale: 1 }});
    {extra_handlers}
    return null;
  }},
}});
"""
