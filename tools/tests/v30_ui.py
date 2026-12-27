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
    page.add_init_script("""window.db=[{id:"c_1",name:"测试卡",theme:"sage",uid:"AB:CD:EF:01",kind:"uid",createdAt:1700000000000}];
      window.calls=[];
      window.NFCVault = new Proxy({}, {get:(_,key)=>(...args)=>{
        calls.push(key);
        if(key==="getCardsJson")return JSON.stringify(db);
        if(key==="saveCardsJson"){window.db=JSON.parse(args[0]);return true}
        if(key==="encodeNdef")return "0QEBVAA=";
        if(key==="startWriteMode")return true;
      }});""")
    page.add_init_script('localStorage.setItem("vault-look-v1",JSON.stringify({glass:"ultra",dock:"fixed"}))')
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
    tab("settings")
    tap('[data-detail="0"]')
    assert not page.locator("#look-summary,#glass-mode").count()
    assert '主题模式' in page.locator('.look-block h4').first.inner_text()
    tap('[data-theme-value="dark"]')
    tap('[data-theme-value="light"]')
    tap('#detail-back')
    tap('#qr-import-open')
    press('从相册选择二维码图片')
    assert js('calls.includes("pickQrImage")')
    js('__vaultEvents.onQrImage({code:"bad"})')
    page.wait_for_selector(".panel-notice")
    js("""__vaultEvents.onQrImage({code:"nfcvault://c1/"+btoa(JSON.stringify({n:"QRtest",u:"11:22:33:44",k:"uid"})).replace(/=+$/,"")})""")
    page.wait_for_selector('#vault-body .btn-primary')
    press("保存到卡包")
    page.wait_for_timeout(430)
    assert js('db.length===2 && db[1].name==="QRtest"')
    def openfirst():
        page.locator('.wallet-card').first.tap(position={"x":35,"y":27})
        page.wait_for_timeout(440)
    openfirst()
    tap("#focus-info")
    press("二维码分享")
    page.wait_for_selector('.qr-svg')
    page.locator('.qr-svg').screenshot(path='/tmp/scanned30.png')
    tap("#vault-close")
    def swipe():
        js("""() => {
        const el=document.querySelector('#focus-card');
        for(const [type,x] of [['pointerdown',250],['pointermove',155],['pointerup',155]]) {
          el.dispatchEvent(new PointerEvent(type,{pointerId:1,isPrimary:true,clientX:x,clientY:260,bubbles:true}));
        }}""")
    js('document.querySelector("#focus-card").setPointerCapture=()=>{}')
    swipe()
    js('__vaultEvents.onBackPressed()')
    page.wait_for_timeout(450)
    assert not js('document.querySelector(".is-flight-source")||document.querySelector("#focus-stage.is-open")')
    openfirst()
    swipe()
    page.wait_for_timeout(440)
    assert page.inner_text("#focus-card-name")=="QRtest"
    tap("#focus-close-btn")
    page.wait_for_timeout(420)
    assert page.locator(".wallet-card.is-flight-source").count()==0
    js('__vaultEvents.onRootAction({ok:false,message:"错误日志".repeat(200),log:"长日志 Killed"});__vaultEvents.onRootProbe({hasRoot:true,log:"环境"})')
    assert "Killed" in page.locator("#root-log").text_content()
    assert len(page.inner_text("#app-toast"))<30
    assert not errors,errors
    print("PASS: theme, QR import, sharing, interrupted swipe, return, long log")
    browser.close()
server.shutdown()
