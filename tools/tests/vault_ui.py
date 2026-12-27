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
    tab("read")
    scan()
    tap("#save-card")
    press("查看已有卡片")
    assert "AB:CD:EF:01" in page.inner_text("#vault-body")
    press("返回重复检测")
    press("更新已有卡片")
    assert js('db.length===1 && db[0].theme==="sage" && db[0].id==="c_1"')
    tab("read")
    scan()
    tap("#save-card")
    press("另存为新卡片")
    assert js('db.length===2 && db[0].id!==db[1].id')
    tab("read")
    scan()
    tap("#read-history")
    assert page.locator(".log-entry").count()==3
    assert js('!localStorage["vault-scan-log-1"].includes("AB:CD") && !localStorage["vault-scan-log-1"].includes("private")')
    press("暂停记录")
    press("清空历史")
    press("确认清空")
    tap("#vault-close")
    scan()
    assert js('localStorage.getItem("vault-scan-log-1")===null')
    js('__vaultEvents.onTagScanned({uid:"AB:CD:EF:01",hasNdef:true,kind:"text",payloadText:"ok",ndefBase64:"0QEBVAA="})')
    tap("#save-card")
    assert "内容不同" in page.inner_text("#vault-body")
    press("另存为新卡片")
    tab("write")
    assert page.locator(".write-source-item:disabled").count()==2
    page.locator(".write-source-item:enabled").first.tap()
    tap("#write-toggle")
    js('__vaultEvents.onTagWritten({label:"write",ok:false,message:"未能回读"})')
    assert page.inner_text("#write-result-msg")=="未能回读"
    tab("settings")
    tap('[data-detail="4"]')
    tap("#export-vault")
    page.fill("#vault-body input:first-of-type","password1")
    page.fill("#vault-body input:last-of-type","password2")
    press("选择保存位置")
    assert "不一致" in page.inner_text("#vault-body")
    page.fill("#vault-body input:last-of-type","password1")
    press("选择保存位置")
    assert js('calls.includes("openArchive")')
    js('__vaultEvents.onArchive({exported:3})')
    tap("#import-vault")
    page.fill("#vault-body input","password1")
    press("选择备份文件")
    js('__vaultEvents.onArchive({add:2,skip:1,names:["甲","乙"]})')
    press("确认合并")
    js('__vaultEvents.onArchive({merged:2})')
    assert "2 张" in page.inner_text("#archive-status")
    page.set_viewport_size({"width":320,"height":680})
    js('document.documentElement.style.fontSize="22.4px"')
    tap("#import-vault")
    assert js('document.querySelector("#vault-panel").scrollWidth <= document.querySelector("#vault-panel").clientWidth')
    js('__vaultEvents.onBackPressed()')
    assert not errors,errors
    print("PASS: duplicate review, details, history, writer, backup UI, small layout")
    browser.close()
server.shutdown()
