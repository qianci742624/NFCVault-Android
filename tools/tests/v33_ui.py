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
    page.add_init_script("""window.db=[{id:"c_1",name:"支付宝贴纸",theme:"pearl",ndefBase64:"0QEBVAA=",uid:"AB:CD:EF:01",kind:"uid",createdAt:1700000000000}];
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
    field=page.locator("#card-name")
    wait=page.wait_for_timeout
    def read(uid):
        js('(uid)=>__vaultEvents.onTagScanned({uid,hasNdef:false})',uid)
    def save():
        tap("#save-card")
        wait(420)
    tab("read")
    scan()
    assert field.input_value()=="门禁卡 1"
    assert "支付宝贴纸" in page.inner_text("#form-status")
    tap("#clear-form")
    read("AB:CD:EF:02")
    assert field.input_value()=="门禁卡 1"
    save()
    tab("read")
    read("AB:CD:EF:02")
    assert field.input_value()=="门禁卡 2"
    tap("#save-card")
    press("更新已有卡片")
    wait(400)
    assert js("db[1].name")=="门禁卡 1"
    tab("read")
    read("AB:CD:EF:03")
    assert field.input_value()=="门禁卡 2"
    save()
    assert js("db.map(c=>c.name)")==["支付宝贴纸","门禁卡 1","门禁卡 2"]
    page.locator(".wallet-card").nth(1).tap(position={"x":45,"y":26})
    wait(485)
    tap("#start-uid")
    assert page.locator("#confirm-task").is_visible()
    tap("#task-cancel")
    assert not js("calls.includes('applyRootUidAsync')")
    tap("#focus-close-btn")
    wait(60)
    assert js('getComputedStyle(document.querySelector("#focus-card")).opacity==="1"')
    wait(425)
    tab("read")
    for kind,prefix in [("url","网址"),("text","文本"),("wifi","Wi-Fi"),("uid","门禁卡")]:
        tap('[data-kind="'+kind+'"]')
        assert field.get_attribute("placeholder")==prefix+(" 3" if kind=="uid" else " 1")
    field.fill("自定义")
    read("AB:CD:EF:04")
    assert field.input_value()=="自定义"
    tap("#clear-form")
    js('__vaultEvents.onTagScanned({uid:"01:23:45:67",kind:"raw",hasNdef:true,ndefBase64:"0QEBVAA="})')
    assert field.input_value()=="NFC 贴纸 1"
    tap("#clear-form")
    tab("settings")
    tap('[data-detail="1"]')
    tap("#setting-auto-name")
    page.reload()
    tab("read")
    read("AB:CD:EF:03")
    assert not field.input_value() and field.get_attribute("required") is not None
    tab("settings")
    tap('[data-detail="1"]')
    tap("#setting-auto-name")
    tap("#detail-back")
    tab("read")
    assert field.input_value()=="门禁卡 3"
    assert not errors,errors
    print("PASS: naming, duplicate, cancel, privacy, Root confirmation, persistent counters")
