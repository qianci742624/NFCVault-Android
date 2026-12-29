"""在 3.1.0 源码根目录运行。所有数据和桥接事件均为模拟，仅启动本机 HTTP 服务。"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

assets = Path("app/src/main/assets/web").resolve()
assert (assets / "app.mjs").is_file(), "请在含 app/ 的项目根目录运行"

class Files(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}
    def log_message(self, *args):
        pass

setup = """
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
setup += """
const baseBridge=NFCVault;window.calls=[];
window.NFCVault=new Proxy({}, {get:(_,k)=>(...a)=>{
 calls.push([k,...a]);
 if(k==='syncWebDavUploadAsync')return window.denyTransfer?0:calls.filter(c=>c[0]===k).length;
 if(k==='syncWebDavDownloadAsync')return !window.denyTransfer;
 if(k==='startProTool')return true;
 if(k==='probeRootAsync')return true;
 return baseBridge[k](...a);
}});
"""
setup=setup.replace("if(k==='startProTool')","if(k==='startScanSession')return !window.deny;if(k==='startProTool')")
failed = 0
go="""tap('[data-tab=write]');await wait(350);tap('#write-radar');if(jobs.length!==1)throw Error('start missing');"""
failure="""ev().onReaderUnavailable({mode:'write',writeSessionId:sid,writeLabel:'batch'});"""
idle="""hw(false);"""
retry="""const disabled=q('#write-radar').getAttribute('aria-disabled');const warnings=calls.filter(x=>x[0]==='showToast'&&x[2]===true).length;tap('#write-radar');return [disabled,warnings,jobs.length]"""
tmp="""scanned();await wait(350);tap('[data-tab=write]');await wait(350);const b=q('.is-temp-source');if(!b)throw Error('no temporary item');"""
drag="""const fire=(t,x)=>b.dispatchEvent(new PointerEvent(t,{pointerId:71,bubbles:true,clientX:x,clientY:20,pointerType:'touch'}));fire('pointerdown',260);fire('pointermove',136);"""
still="""return !!q('.is-temp-source')"""
checks=[
("写入空闲后报错", "",go+idle+failure+retry,['false',1,2]),
("写入报错后空闲", "",go+failure+idle+retry,['false',1,2]),
("旧会话报错不释放","",go+idle+failure.replace("writeSessionId:sid","writeSessionId:'old'")+retry,['true',0,1]),
("核对时重复点启动","",go+idle+retry,['true',0,1]),
("核对中切换来源","",go+idle+"""document.querySelectorAll('.write-source-item')[1].click();return q('.write-source-item.is-selected .source-name').textContent""",'A'),
("左滑取消保留临时来源","",tmp+drag+"fire('pointercancel',136);"+still,True),
("左滑正常松手移除临时来源","",tmp+drag+"fire('pointerup',136);"+still,False),
("写入已接受但状态未到时禁止删除","",tmp+"b.click();tap('#write-radar');if(!jobs.length)throw Error('not started');"+drag+"fire('pointerup',136);"+still,True),
("已进入写入状态禁止删除","",tmp+"b.click();tap('#write-radar');hw(true);"+drag+"fire('pointerup',136);"+still,True),
("闭眼时写入结果隐去UID","",go+"""hw(true);done(sid,1,true,'batch');return [q('#wallet-privacy-btn').getAttribute('aria-pressed'),q('#write-result-msg').innerText.includes(tag.uid)]""",['false',False]),
]
checks += [
("核对后收到成功即解锁","",go+idle+"""done(sid,1,true,'batch');return [q('#write-source-list').inert,q('#write-radar').getAttribute('aria-disabled')]""",[False,'false']),
("无ID失败不解锁","",go+idle+failure.replace("writeSessionId:sid,","")+"""return q('#write-radar').getAttribute('aria-disabled')""",'true'),
("切换眼睛同步显示及隐藏结果","",go+"""hw(true);done(sid,1,true,'batch');const seen=()=>q('#write-result-msg').innerText.includes(tag.uid);tap('#wallet-privacy-btn');const a=seen();tap('#wallet-privacy-btn');return [a,seen()]""",[True,False]),
("无回调超时后可重试","",go+idle+"""await wait(6250);"""+retry,['false',0,2]),
]
checks += [
("核对后成功不提示继续贴卡","",go+idle+"""done(sid,1,true,'batch');return q('#write-result-msg').innerText.includes('继续贴下一张')""",False),
("活动批量保留继续贴卡","",go+"""hw(true);done(sid,1,true,'batch');return q('#write-result-msg').innerText.includes('继续贴下一张')""",True),
]
with ThreadingHTTPServer(("127.0.0.1",0), partial(Files,directory=str(assets))) as server:
    Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM") or None,args=['--disable-dev-shm-usage','--disable-gpu'])
        for name,init,code,want in checks:
            page=browser.new_page(viewport={"width":390,"height":844},has_touch=True)
            errors=[]
            page.on("pageerror",lambda err:errors.append(str(err)))
            try:
                page.add_init_script(setup+init)
                page.goto("http://127.0.0.1:%d/"%server.server_port,timeout=12000)
                page.evaluate("()=>{tap('#disclaimer-accept');hw(false)}")
                page.wait_for_timeout(350)
                got=page.evaluate("async ()=>{"+code+"}")
                ok=(got==want and not errors)
                print("PASS" if ok else "FAIL",name,"实际",got,"期望",want,errors or "")
                failed+=int(not ok)
            except Exception as exc:
                print("ERROR",name,exc)
                failed+=1
            finally:
                page.close()
        browser.close()
    server.shutdown()
print(len(checks)-failed, "/", len(checks), "passed")
raise SystemExit(1 if failed else 0)

