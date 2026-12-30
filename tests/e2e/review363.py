"""363 分享导入和重复卡更新。在仓库根目录运行，只使用模拟数据。"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

assets = Path("app/src/main/assets/web").resolve()
assert (assets / "app.mjs").is_file()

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
window.wait=ms=>new Promise(done=>setTimeout(done,ms));
window.ev=()=>window.__vaultEvents;
window.hw=extra=>ev().onHardwareStatus({nfcEnabled:true,nfcSupported:true,...extra});
window.writes=0;
window.NFCVault=new Proxy({
 getCardsJson:()=>JSON.stringify(db),
 getWebDavConfig:()=>"{}",
 saveCardsJson:json=>{writes++;window.db=JSON.parse(json);return true},
 describeNdef:d=>{
   if(window.badBridge)throw Error("test");
   if(d==="AA=="||d==="%%%")return "";
   return JSON.stringify({kind:"text",summary:"Sample",payloadText:"Sample"});
 }
},{get:(o,k)=>o[k]??(()=>undefined)});
"""
start="""tap('[data-tab=settings]');await wait(300);tap('[data-detail="6"]');await wait(300);
const box=q('#qr-share-input'),status=q('#qr-import-status'),panel=q('#vault-panel');
const code=payload=>'nfcvault://c1/'+btoa(JSON.stringify(payload)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const run=async data=>{box.value=code(data);tap('#qr-share-import');await wait(120)};
const good={k:'text',n:'C',d:b64('C')},dup={...good,d:b64('A')};
const button=label=>[...panel.querySelectorAll('button')].find(b=>b.textContent===label);
const update=()=>button('更新已有卡片').click();
const stopped=()=>[writes,!!box.value,!status.hidden,db[0].name];
"""
blocked=[0,True,True,"A"]
uid="db[0].uid='04:01:02:03';"
checks=[
 ("原生拒绝单字节", "", "await run({...good,d:'AA=='});return stopped()",blocked),
 ("无效编码", "", "await run({...good,d:'%%%'});return stopped()",blocked),
 ("解码异常", "window.badBridge=true;", "await run(good);return stopped()",blocked),
 ("同号坏数据不可替换", uid,"await run({...good,u:db[0].uid,d:'AA=='});if(panel.open)update();return stopped()",blocked),
 ("UID与NDEF并存", "", "await run({...good,k:'uid',u:'04:01:02:03'});return stopped()",blocked),
 ("正常纯UID", "", "await run({k:'uid',u:'04:01:02:03'});return [db[2]?.kind,!!box.value]",["uid",False]),
 ("正常NDEF", "", "await run(good);return [db[2]?.ndefBase64===good.d,!!box.value]",[True,False]),
 ("失败后重试", "", "await run({...good,d:'AA=='});await run(good);return [writes,db.length,db[2]?.name]",[1,3,'C']),
 ("同号主动换内容",uid,"await run({...good,u:db[0].uid});update();return [db[0].name,db[0].ndefBase64===good.d]",['C',True]),
 ("同内容更新保留统计","Object.assign(db[0],{pinned:true,useCount:7});","await run(dup);update();return [db[0].name,db[0].pinned,db[0].useCount]",['C',True,7]),
 ("核对中启用HCE","","await run(dup);hw({activeHceId:'c0'});update();return stopped()",blocked),
 ("核对中启用Root",uid,"await run({...good,u:db[0].uid});hw({activeRootCardId:'c0'});update();return stopped()",blocked),
 ("别的卡模拟","","await run(dup);hw({activeHceId:'c1'});update();return db[0].name",'C'),
 ("开始前已模拟","","hw({activeHceId:'c0'});await run(dup);return button('更新已有卡片').disabled",True),
 ("活动卡可另存","","await run(dup);hw({activeHceId:'c0'});button('另存为新卡片').click();return [db[0].name,db.length]",['A',3]),
]
multi="""Object.assign(db[0],{kind:'multi',payloadText:'A',ndefBase64:btoa(String.fromCharCode(145,1,4,84,2,101,110,65,81,1,4,84,2,101,110,66)),multiRecords:[{type:'text',value1:'A'},{type:'text',value1:'B'}]});"""
auto="""const link='nfcvault://auto/c0';Object.assign(db[0],{kind:'auto',payloadText:link,ndefBase64:btoa(String.fromCharCode(209,1,link.length+1,85,0)+link),autoSteps:[{type:'toast',value1:'hi'}]});"""
checks += [
 ("复合卡重导缺编排",multi,"await run({...dup,k:'multi',d:db[0].ndefBase64});update();return [db[0].name,db[0].multiRecords?.length]",["C",2]),
 ("相同字节误降级",multi,"await run({...dup,d:db[0].ndefBase64});update();return [db[0].kind,db[0].multiRecords?.length]",["multi",2]),
 ("保留同号读取参数",uid+"Object.assign(db[0],{techs:'NfcA',maxSize:144,writable:true,ats:'01'});","await run({...dup,u:db[0].uid});update();return [db[0].techs,db[0].maxSize,db[0].writable,db[0].ats]",['NfcA',144,True,'01']),
 ("任务链接不能覆盖步骤",auto,"await run({...dup,k:'url',d:db[0].ndefBase64});update();return [writes,db[0].kind,db[0].autoSteps?.length]",[0,'auto',1]),
 ("任务链接可另存",auto,"await run({...dup,k:'url',d:db[0].ndefBase64});button('另存为新卡片').click();return [db[0].kind,db.length]",['auto',3]),
]
read="""tap('[data-tab=read]');await wait(320);
ev().onTagScanned({uid:db[0].uid,hasNdef:true,kind:'text',summary:'A',payloadText:'A',
  ndefBase64:db[0].ndefBase64,maxSize:504,writable:false,techs:'NfcA'});
await wait(80);q('#card-form').requestSubmit();await wait(100);update();"""
checks += [
 ("复合卡贴回再读",uid+multi,read+"return [db[0].kind,db[0].multiRecords?.length,db[0].maxSize,db[0].writable]",["multi",2,504,False]),
 ("已改内容不得混回旧记录",uid+multi,"await run({...good,u:db[0].uid});update();return [db[0].kind,!!db[0].multiRecords,db[0].ndefBase64===good.d]",['text',False,True]),
 ("复合卡可另存普通副本",multi,"await run({...dup,d:db[0].ndefBase64});button('另存为新卡片').click();return [db[0].multiRecords.length,db[2].kind]",[2,'text']),
 ("已有完整编排遇到部分记录",multi,"await run({...dup,k:'multi',d:db[0].ndefBase64,r:[{type:'text',value1:'A'}],incomplete:true});update();return [!!db[0].incompleteMulti,db[0].multiRecords?.length]",[False,2]),
]
aar="""const pkg='org.example.app';Object.assign(db[0],{kind:'multi',payloadText:pkg,aarPkg:pkg,multiRecords:[],
ndefBase64:btoa(String.fromCharCode(212,15,pkg.length)+'android.com:pkg'+pkg)});"""
checks += [
 ("保留纯应用卡",aar,"await run({...dup,k:'raw',d:db[0].ndefBase64});update();return [db[0].kind,db[0].aarPkg]",['multi','org.example.app']),
 ("同条数但字段缺失",multi,"await run({...dup,k:'multi',d:db[0].ndefBase64,r:[{type:'text',value1:'A'},{type:'text'}]});update();return db[0].multiRecords[1].value1",'B'),
 ("桥接缺失","NFCVault.describeNdef=false;","await run(good);return stopped()",blocked),
 ("写入文案","","tap('[data-tab=write]');await wait(300);return q('#write-radar-sub').textContent",'轻点开始写入，将标签靠近设备背面'),
]
failed=0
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
                page.evaluate("()=>{tap('#disclaimer-accept');hw({})}")
                page.wait_for_timeout(350)
                got=page.evaluate("async ()=>{"+start+code+"}")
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
