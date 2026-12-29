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
asset = """localStorage.setItem("nfcvault-sticker-assets-v1",JSON.stringify({
  [tag.uid]:{tagUid:tag.uid,cardId:"c0",cardName:"A",ndefHash:"previous",writtenAt:1}
}));"""
target = "scanned();tap('#scan-asset-sync');hw(true);"
serial = """tap('[data-open-tool=batch-serial]');tap('[data-serial-kind=text]');
 q('#serial-template').value='ITEM-{n}';q('#serial-count').value='3';tap('#serial-start-btn');"""
dupe = """scanned();q('#card-form').requestSubmit();
 const update=[...document.querySelectorAll('#vault-body button')].find(b=>b.textContent==='更新已有卡片');
 if(!update)throw Error('没打开重复检测');update.click();"""
new_b="""tap('[data-tab=read]');await wait(280);
 ev().onTagScanned({...tag,uid:"11:11:11:11",summary:"B",payloadText:"B",ndefBase64:b64("B")});
 await wait(220);
 if(q('#input-text').value!=='B' || q('#write-direct-btn').disabled)throw Error('新表单没有就绪');
 const count=jobs.length;tap('#write-direct-btn');await wait(120);
 return jobs.slice(count).map(t=>[atob(t.bytes).slice(7),t.target])"""

setup += """
const baseBridge=NFCVault;window.calls=[];
window.NFCVault=new Proxy({}, {get:(_,k)=>(...a)=>{
 calls.push([k,...a]);
 if(k==='startProTool')return true;
 if(k==='probeRootAsync')return true;
 return baseBridge[k](...a);
}});
"""
enter = """tap('[data-tab=write]');await wait(350);
tap('[data-tab=settings]'); await wait(350);tap('[data-detail="3"]');await wait(350);"""
lock = """tap('[data-open-tool=lock]');tap('#lab-lock-btn');tap('#task-ok');"""
exit_a=target+"""done(sid,11,false);hw(false);await wait(300);
const exitBtn=q('#write-cancel-sync');if(!visible('#write-cancel-sync'))throw Error('missing exit');
exitBtn.focus();"""
checks = [
 ("锁定收到旧批次成功", "", """write();const old=sid;tap('[data-tab=settings]'); await wait(350);tap('[data-detail="3"]');hw(false);await wait(300);"""+lock+"""
 if(jobs.at(-1).op!=='lock')throw Error('not locked');
 hw(true);done(old,45,true,'batch');const n=calls.length;tap('#tool-sheet-close');
 return calls.slice(n).some(x=>x[0]==='stopWriteMode')""",True),
 ("待结算时重试同一目标",asset,target+"""const first=sid;hw(false);await wait(130);
 tap('#write-radar');done(first,7);return [jobs.length,db[0].useCount||0]""",[1,1]),
 ("退出同步键盘",asset,exit_a+"""exitBtn.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return jobs.length""",1),
 ("退出同步触屏对照",asset,exit_a+"""exitBtn.click();return [jobs.length,exitBtn.hidden]""",[1,True]),
 ("跳过最后一条已成功项", "",enter+serial+"""done(sid,21);await wait(330);done(sid,22);await wait(330);done(sid,23);
 tap('#serial-skip-btn');await wait(320);return [jobs.length,q('#serial-log').children.length,q('#serial-skip-btn').hidden]""",[3,3,True]),
 ("编号第二张回读失败后再次开始", "",enter+serial+"""done(sid,1);await wait(410);
 ev().onTagWritten({ok:false,written:true,verified:false,label:'write',sessionId:sid,uid:tag.uid,opId:2});
 tap('#serial-start-btn');return [jobs.map(j=>atob(j.bytes).slice(7)),q('#serial-log').children.length]""",[["ITEM-001","ITEM-002"],2]),
 ("体检重开清旧卡", "",enter+"""tap('[data-open-tool=checkup]');tap('#checkup-run-btn');
 const cid=JSON.parse(calls.find(x=>x[0]==='startProTool')[2]).__proSessionId;
 ev().onProToolResult({proSessionId:cid,ok:true,tool:'tag_checkup',uid:tag.uid});
 if(q('#checkup-result').hidden)throw Error('no result');
 tap('#tool-sheet-close');tap('[data-open-tool=checkup]');tap('#checkup-run-btn');
 return [q('#checkup-result').hidden,q('#checkup-uid').textContent===tag.uid]""",[True,False]),
 ("编号过渡期跳过", "",enter+serial+"""done(sid,1);tap('#serial-skip-btn');await wait(400);
 return jobs.map(j=>atob(j.bytes).slice(7))""",["ITEM-001","ITEM-002"]),
 ("读取预览清除", "", """scanned();tap('#scan-body-clear-btn');return [q('#scan-preview').hidden,q('#input-text').value]""",[True,""]),
]
start="""tap('[data-tab=read]');await wait(370);tap('#radar-box');const id=calls.find(x=>x[0]==='startScanSession')[1];"""
recv="""ev().onTagScanned({...tag,scanSessionId:id}); return [q('#scan-preview').hidden,q('#input-text').value]"""
checks += [
("切走后晚到","",start+"tap('[data-tab=settings]');await wait(360);"+recv,[True,""]),
("停止后晚到", "",start+"tap('#radar-box');"+recv,[True,""]),
("正常读取", "",start+recv,[False,"SAMPLE"]),
("旧号到新会话", "",start+"tap('#radar-box');tap('#radar-box');"+recv,[True,""]),
("同号替换输入", "",start+"""ev().onTagScanned({...tag,scanSessionId:id}); q('#input-text').value='EDIT';"""+recv,[False,"EDIT"]),
("原生拒绝", "",start+"""return q('#radar-box').getAttribute('aria-pressed')""","false"),
]
setup=setup.replace("if(k==='startProTool')","if(k==='startScanSession')return !window.deny;if(k==='startProTool')")
checks[-1]=(checks[-1][0],"window.deny=true;",*checks[-1][2:])
failed = 0
with ThreadingHTTPServer(("127.0.0.1",0), partial(Files,directory=str(assets))) as server:
    Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM") or None,args=['--disable-dev-shm-usage','--disable-gpu'])
        for name,init,code,want in checks:
            page=browser.new_page(viewport={"width":320 if name.startswith("窄屏") else 390,"height":844},has_touch=True)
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
