"""在 3.2.0（366） 源码根目录运行。所有数据和桥接事件均为模拟，仅启动本机 HTTP 服务。"""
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
window.wait = ms=>new Promise(done=>setTimeout(done,ms));
const baseBridge=NFCVault;window.calls=[];
window.NFCVault=new Proxy({}, {get:(_,k)=>(...a)=>{
 calls.push([k,...a]);
 if(k==='startScanSession')return true;
 return baseBridge[k](...a);
}});
"""
failed = 0

helpers="""
const snap=(statusSeq,overrides={})=>ev().onHardwareStatus({statusSeq,nfcEnabled:true,nfcSupported:true,
  nfcMode:'idle',scanMode:false,writeMode:false,writeSessionId:'',writeLabel:'',proToolMode:'',
  lastReadStartId:'',lastWriteStartId:'',...overrides});
const scan=()=>tap('#radar-box'),writeTap=()=>tap('#write-radar');
const armed=()=>q('#write-radar').getAttribute('aria-pressed')==='true';
const locked=()=>q('#write-source-list').inert;
const settling=()=>q('#write-radar-sub').textContent.includes('核对');
const reading=()=>q('#radar-box').getAttribute('aria-pressed')==='true';
const starts=()=>calls.filter(c=>c[0]==='startScanSession');
const pro={nfcMode:'pro',proToolMode:'inspect'};
const writing=id=>({nfcMode:'write',writeMode:true,writeLabel:'batch',writeSessionId:id,lastWriteStartId:id});
const read=id=>({nfcMode:'read',scanMode:true,scanSessionId:id,lastReadStartId:id});
snap(1);
"""
r="""tap('[data-tab=read]');await wait(300);scan();const id=starts()[0][1];"""
receive="""snap(3,read(id));ev().onTagScanned({...tag,scanSessionId:id});return [starts().length,q('#input-text').value];"""
w="""tap('[data-tab=write]');await wait(300);writeTap();if(!window.sid)throw Error('start failed');const w1=window.sid;"""
checks=[
 ('读卡前采集的工具状态迟到','',r+'snap(2,pro);'+receive,[1,'SAMPLE']),
 ('读卡前采集的写入状态迟到','',r+"snap(2,writing('ws_old'));"+receive,[1,'SAMPLE']),
 ('读卡前采集的关闭状态迟到','',r+'snap(2,{nfcEnabled:false});'+receive,[1,'SAMPLE']),
 ('当前会话后真实工具接管','',r+"snap(2,{...pro,lastReadStartId:id});return reading()",False),
 ('当前会话后真实关闭','',r+"snap(2,{nfcEnabled:false,lastReadStartId:id});return reading()",False),
 ('先收到新版再收到旧版','',r+"snap(4,read(id));snap(3,pro);return reading()",True),
 ('停止后重新开读不受上一轮占用干扰','',r+"""scan();scan();const next=starts()[1][1];snap(2,{...pro,lastReadStartId:id});snap(3,read(next));
 ev().onTagScanned({...tag,scanSessionId:next});return q('#input-text').value""",'SAMPLE'),
 ('真实HCE接管','',r+"ev().onReadInterrupted({reason:'hce',scanSessionId:id});ev().onHostResumed();return [reading(),starts().length]",[False,1]),
 ('尚未收到新写入状态前旧空闲到达','',w+"snap(2);return [settling(),locked()]",[False,True]),
 ('写入前旧空闲不能吞掉取消','',w+"snap(2);writeTap();return [locked(),settling()]",[False,False]),
 ('用户取消后写入状态迟到','',w+"writeTap();snap(2,writing(w1));return [armed(),locked()]",[False,False]),
 ('取消后迟到状态不多吃一次点击','',w+"writeTap();snap(2,writing(w1));writeTap();return jobs.length",2),
 ('写入停止后重复同一快照','',w+"snap(2,writing(w1));writeTap();snap(2,writing(w1));return [armed(),locked()]",[False,False]),
 ('真实写入后进入核对','',w+"snap(2,writing(w1));snap(3,{lastWriteStartId:w1});return [armed(),settling(),locked()]",[False,True,True]),
 ('首个状态就是本轮结束','',w+"snap(2,{lastWriteStartId:w1});return [settling(),locked()]",[True,True]),
 ('本轮写入确认后允许重试','',w+"snap(2,{lastWriteStartId:w1});done(w1,1,true,'batch');writeTap();return jobs.length",2),
 ('第二次写入前收到上轮空闲','',w+"writeTap();writeTap();snap(2,{lastWriteStartId:w1});return [jobs.length,settling()]",[2,False]),
 ('当前会话正常开始','',w+"snap(2,writing(w1));return [armed(),locked()]",[True,True]),
 ('无新字段时兼容原空闲结算','',w+"hw(false);return settling()",True),
 ('旧桥无顺序号仍支持开读','',r+"hw(false);ev().onTagScanned({...tag,scanSessionId:id});return q('#input-text').value",'SAMPLE'),
]
# The old snapshot must not keep the real Stop action from reaching the bridge.
checks.append(('取消确实通知原生','',w+"""const n=()=>calls.filter(x=>x[0]==='stopWriteMode').length;
 const before=n();snap(2);writeTap();return n()-before""",1))
checks.append(('工具写入走独立入口','',"""snap(2,writing('serial_demo'));return locked()""",True))
qr="""tap('[data-tab=settings]');await wait(310);tap('[data-detail="6"]');await wait(310);
const run=async payload=>{
  q('#qr-share-input').value='nfcvault://c1/'+btoa(JSON.stringify({d:db[0].ndefBase64,n:'C',...payload}))
    .replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  tap('#qr-share-import');await wait(90);
  const btn=[...q('#vault-panel').querySelectorAll('button')].find(b=>b.textContent==='更新已有卡片');
  if(!btn)throw Error("no duplicate dialog");btn.click();
  if(db[0].name!=='C')throw Error('save failed');
};
const model=()=>m.resolveEditableCardModel(db[0]);
const m=await import('./app_state.mjs');
"""
fixture="""const orig=NFCVault;
window.NFCVault=new Proxy(orig,{get:(t,k)=>k==='describeNdef'?()=>JSON.stringify(desc):t[k]});
const mac='01:02:03:04:05:06',pkg='org.example.app';
const rec=(flags,type,data)=>String.fromCharCode(flags,type.length,data.length)+type+data;
"""
bt=fixture+"""const desc={kind:'raw',summary:'MIME',payloadText:'application/vnd.bluetooth.ep.oob'};
const wire=String.fromCharCode(13,0,6,5,4,3,2,1,4,9)+'Box';
Object.assign(db[0],{kind:'bluetooth',btMac:mac,btName:'Box',summary:'Speaker',payloadText:mac,
 ndefBase64:btoa(rec(210,desc.payloadText,wire))});"""
url=fixture+"""const desc={kind:'raw',summary:'MIME',payloadText:'android.com:pkg'};
Object.assign(db[0],{kind:'url',aarPkg:pkg,summary:'https://example.org',payloadText:'https://example.org',
 ndefBase64:btoa(rec(145,'U',String.fromCharCode(4)+'example.org')+rec(84,'android.com:pkg',pkg))});"""
multi=fixture+"""const desc={kind:'text',summary:'A',payloadText:'A'};
const body=String.fromCharCode(2)+'en';
Object.assign(db[0],{kind:'multi',multiRecords:[{type:'text',value1:'A'},{type:'text',value1:'B'}],
 ndefBase64:btoa(rec(145,'T',body+'A')+rec(81,'T',body+'B'))});"""
checks+=[
 ('同字节蓝牙带地址缺名称',bt,qr+"await run({k:'bluetooth',b:['01:02:03:04:05:06','']});return [model().btMac,model().btName]",['01:02:03:04:05:06','Box']),
 ('同字节蓝牙地址矛盾',bt,qr+"await run({k:'bluetooth',b:['01:02:03:04:05:07','Other']});return [model().btMac,model().btName]",['01:02:03:04:05:06','Box']),
 ('同字节蓝牙按原始类型读回',bt,qr+"await run({k:'raw'});return model().btName",'Box'),
 ('同字节链接保留真实应用',url,qr+"await run({k:'url',p:'org.example.other'});return model().aarPkg",'org.example.app'),
 ('同字节链接不把类型名当作网址',url,qr+"await run({k:'raw'});return model().url",'https://example.org'),
 ('同字节复合卡不凭空加记录',multi,qr+"await run({k:'multi',r:['A','B','C'].map(value1=>({type:'text',value1}))});return db[0].multiRecords.length",2),
 ('完整记录确实多于本地可恢复',multi+"db[0].multiRecords.pop();",qr+"await run({k:'multi',r:['A','B'].map(value1=>({type:'text',value1}))});return db[0].multiRecords.length",2),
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
                got=page.evaluate("async ()=>{"+helpers+code+"}")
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
