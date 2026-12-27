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
      if (localStorage.getItem("vault-motion")==="off") {
        db[2].hideInfo=true;
        db[2].bgImage="sample.svg";
      }
      window.calls=[];
      window.NFCVault = new Proxy({}, {get:(_,key)=>(...args)=>{
        calls.push(key);
        if(key==="getCardsJson")return JSON.stringify(db);
        if(key==="saveCardsJson"){window.db=JSON.parse(args[0]);return true}
        if(key==="encodeNdef")return "0QEBVAA=";
        if(key==="activateHceCard")return !db[2].hideInfo;
      }});""")
    page.goto("http://127.0.0.1:%d/"%server.server_port)
    js=page.evaluate
    tap=page.tap
    js("__vaultEvents.onHardwareStatus({nfcEnabled:true,nfcSupported:true})")
    def card(number):
        page.locator(".wallet-card").nth(number).tap(position={"x":50,"y":30})
    def settle():
        page.wait_for_timeout(425)
    def restored():
        page.wait_for_selector(".is-flight-source, .is-closing, #focus-stage.is-open",state="detached",timeout=1200)
        assert not js('document.querySelector(".is-flight-source, .is-closing, #focus-stage.is-open")')
        assert js('[...document.querySelectorAll(".wallet-card")].every(c=>getComputedStyle(c).opacity==="1" && getComputedStyle(c).transform==="none")')
    settle()
    for width in [320,412,390]:
        page.set_viewport_size({"width":width,"height":844})
        sizes=js('[...document.querySelectorAll(".wallet-card")].map(c=>c.getBoundingClientRect())')
        assert abs(sizes[1]["top"]-sizes[0]["top"]-72)<1, sizes
        assert abs(sizes[0]["width"]/sizes[0]["height"]-1.586)<.01
    card(2)
    page.wait_for_timeout(85)
    js('__vaultEvents.onBackPressed()')
    restored()
    card(1)
    settle()
    assert js('document.querySelector("#focus-stage").dataset.ready==="false"')
    assert not js('calls.includes("applyRootUidAsync")')
    assert page.inner_text('#focus-caption')=="UID 门禁卡 · 未激活"
    fc=page.locator('#focus-card')
    r=fc.bounding_box()
    x,y=r["x"]+55,r["y"]+40
    page.mouse.move(x,y)
    page.mouse.down()
    page.mouse.move(x,y+25,steps=3)
    page.mouse.up()
    settle()
    assert abs(fc.bounding_box()["y"]-r["y"])<1
    prior=js('calls.filter(k=>k==="triggerHaptic").length')
    page.mouse.move(x,y)
    page.mouse.down()
    page.mouse.move(x,y+108,steps=8)
    assert fc.bounding_box()["y"]>r["y"]+50
    page.mouse.up()
    restored()
    assert js('calls.filter(k=>k==="triggerHaptic").length')==prior+1
    card(0)
    settle()
    assert js('document.querySelector("#focus-stage").dataset.ready==="true"')
    tap("#focus-close-btn")
    restored()
    page.route("**/card-bg/sample.svg",lambda route:route.fulfill(
        content_type="image/svg+xml",body='<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#2080c0"/></svg>'))
    js('localStorage.setItem("vault-motion","off")')
    page.reload()
    card(2)
    settle()
    assert 'EF02' not in page.inner_text('#focus-caption')
    page.wait_for_function('document.querySelector("#focus-stage").style.getPropertyValue("--stage-tint").replaceAll(" ","")==="rgb(32,128,192)"')
    tap("#focus-close-btn")
    restored()
    card(0)
    settle()
    assert js('document.querySelector("#focus-stage").dataset.ready==="false"')
    assert not js('document.querySelector("#focus-stage").style.getPropertyValue("--stage-tint")')
    assert not errors,errors
    print("PASS: geometry, interrupted flight, drag, haptic, preview and HCE")
