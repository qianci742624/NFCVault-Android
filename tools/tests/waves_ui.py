"""Run with Python Playwright and Chromium. Test data stays in the browser."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
from threading import Thread
from playwright.sync_api import sync_playwright

base = Path(__file__).resolve().parents[2] / "app/src/main/assets/web"
server = ThreadingHTTPServer(("127.0.0.1",0),partial(SimpleHTTPRequestHandler,directory=str(base)))
Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"),args=["--no-sandbox"])
    page = browser.new_page(viewport={"width":390,"height":844},has_touch=True)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.set_default_timeout(3000)
    page.add_init_script("""window.db=[
      {id:"c_1",name:"支付宝贴纸",theme:"pearl",kind:"url",ndefBase64:"0QEBVAA="},
      {id:"c_2",name:"门禁卡 10:49",theme:"copper",uid:"AB:CD:EF:01",kind:"uid"},
      {id:"c_3",name:"门禁卡 10:49",theme:"clay",uid:"AB:CD:EF:02",kind:"uid"}];
      window.calls=[];
      window.NFCVault = new Proxy({}, {get:(_,key)=>(...args)=>{
        calls.push(key);
        if(key==="getCardsJson")return JSON.stringify(db);
        if(key==="saveCardsJson"){window.db=JSON.parse(args[0]);return true}
        if(key==="encodeNdef")return "0QEBVAA=";
        if(key==="activateHceCard"||key==="startWriteMode")return true;
      }});""")
    page.goto("http://127.0.0.1:%d/"%server.server_port)
    js=page.evaluate
    tap=page.tap
    def press(text): page.get_by_role("button",name=text,exact=True).tap()
    def scan():
        js('__vaultEvents.onTagScanned({uid:"AB:CD:EF:01",sak:"08",techs:"NfcA",summary:"private",maxSize:128,writable:true})')
    def tab(name):
        tap("[data-tab="+name+"]")
        page.wait_for_timeout(350)
    js('__vaultEvents.onHardwareStatus({nfcEnabled:true,nfcSupported:true})')
    assert page.locator(".wallet-card .nfc-wave-icon").count()==3
    assert page.locator(".wallet-card .quick-emulate-btn").count()==1
    assert js('new Set([...document.querySelectorAll(".wallet-card .nfc-wave-icon")].map(i=>i.getBoundingClientRect().x)).size===1')
    assert js('[...document.querySelectorAll(".wallet-card .nfc-wave-icon")].every(i=>getComputedStyle(i).opacity==="0.75")')
    def selected():
        return page.locator('#create-swatches .is-selected').get_attribute('data-theme-card')
    assert selected() not in ('copper','clay')
    wave=page.locator('.wallet-card .nfc-wave-icon').last.bounding_box()
    page.touchscreen.tap(wave['x']+10,wave['y']+10)
    page.wait_for_timeout(380)
    assert not page.locator('#focus-card .card-wave').is_visible()
    assert not js('calls.includes("applyRootUidAsync")')
    tap('#focus-close-btn')
    page.wait_for_timeout(410)
    tap('.quick-emulate-btn')
    assert js('calls.includes("activateHceCard")')
    assert page.locator('.quick-emulate-btn.is-active').count()==1
    js('__vaultEvents.onHardwareStatus({activeRootCardId:"c_3",activeHceId:""})')
    assert page.locator('.wallet-card .card-wave.is-active').count()==1
    page.emulate_media(reduced_motion="reduce")
    assert js('getComputedStyle(document.querySelector(".card-wave.is-active svg")).animationName==="none"')
    js('__vaultEvents.onHardwareStatus({nfcEnabled:false})')
    assert page.locator('.wallet-card .card-wave.is-active').count()==0
    js('__vaultEvents.onHardwareStatus({nfcEnabled:true,activeRootCardId:""})')
    tab("read")
    tap('#create-swatches [data-theme-card="clay"]')
    js('__vaultEvents.onTagScanned({uid:"11:22:33:44",techs:"NfcA"})')
    tap("#save-card")
    assert js('db.map(c=>c.theme).join(",")==="pearl,copper,clay,clay"')
    assert selected() not in ("clay","copper")
    assert not errors,errors
    print("PASS: waves, alignment, UID preview, NDEF shortcut, animation, color choices")
    browser.close()
server.shutdown()
