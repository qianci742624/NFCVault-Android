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

STANDARD_E2E_SETUP = """
window.q = s => document.querySelector(s);
window.tap = s => q(s).click();
window.b64 = v => btoa(String.fromCharCode(209,1,v.length+3,84,2,101,110)+v);
window.db = ["A","B"].map((name,i)=>({id:"c"+i,name,theme:"sage",kind:"text",
  summary:name,payloadText:name,ndefBase64:b64(name),createdAt:1700000000000}));
window.tag = {uid:"66:55:44:33",hasNdef:true,kind:"text",summary:"SAMPLE",
  payloadText:"SAMPLE",ndefBase64:b64("SAMPLE"),maxSize:144,writable:true};
window.ev = () => window.__vaultEvents;
window.hw = on => ev().onHardwareStatus({nfcEnabled:true,nfcSupported:true,
  writeMode:on,writeLabel:on?jobs.at(-1).op:"",writeSessionId:on?window.sid:""});
window.jobs=[];
window.NFCVault=new Proxy({}, {get:(_,k)=>(...a)=>{
  if(k==="getCardsJson") return JSON.stringify(db);
  if(k==="saveCardsJson"){window.db=JSON.parse(a[0]);return true;}
  if(k==="getWebDavConfig")return "{}";
  if(k==="encodeNdef") return b64(a[1]);
  if(k==="startWriteModeWithGuard" || k==="startWriteMode"){
    jobs.push({bytes:a[0],op:a[1],target:a[3]?JSON.parse(a[3]).uid:null});
    window.sid=a[2]; return true;
  }
}});
window.done = (id,n,ok=true,label='write')=>ev().onTagWritten({ok,sessionId:id,opId:n,label,
  written:ok,verified:ok,uid:tag.uid,message:ok?'ok':'rejected',aborted:!ok});
window.visible = s => !!q(s)?.getClientRects().length && getComputedStyle(q(s)).visibility!=='hidden';
window.wait = ms=>new Promise(done=>setTimeout(done,ms));
window.write = () => {tap('[data-tab=write]');tap('#write-radar');hw(true)};
window.scanned = () => {tap('[data-tab=read]');ev().onTagScanned(tag)};
"""
