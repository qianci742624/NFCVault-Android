"""在 3.2.0（367） 源码根目录运行。所有数据和桥接事件均为模拟，仅启动本机 HTTP 服务。"""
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
helpers='''
const assetKey='nfcvault-sticker-assets-v1';
const record=()=>JSON.parse(localStorage.getItem(assetKey))[tag.uid];
const badge=()=>q('#sticker-assets-list .lab-badge')?.textContent;
const scan=()=>{tap('[data-tab=read]');ev().onTagScanned(tag)};
const eye=()=>tap('#wallet-privacy-btn');
const note=()=>q('#write-radar-sub').innerText;
const msg=()=>q('#write-result-msg').innerText;
const mismatch=()=>{ev().onTagWritten({ok:false,written:false,aborted:true,sessionId:sid,label:'write',
 uid:'11:22:33:44',message:'目标贴纸 UID 不一致（预期 66:55:44:33，当前 11:22:33:44），已中止写入以防误覆盖',opId:1});hw(false)};
const failedVerify=()=>{ev().onTagWritten({ok:false,written:true,verified:false,sessionId:sid,
 label:jobs.at(-1).op,uid:tag.uid,opId:2,message:'已写入，未能回读'});hw(false)};
'''
asset='''localStorage.setItem("nfcvault-sticker-assets-v1",JSON.stringify({
 [tag.uid]:{tagUid:tag.uid,cardId:"c0",cardName:"A",ndefHash:"previous",writtenAt:1}
}));'''
target="scan();tap('#scan-asset-sync');hw(true);await wait(350);"
openAssets='''tap('[data-tab=settings]');await wait(340);tap('[data-detail="3"]');await wait(330);
tap('[data-open-tool=assets]');await wait(380);const row=q('.asset-meta');
if(!row.getClientRects().length)throw Error("asset not visible");'''
saved='''tap('[data-tab=write]');await wait(310);tap('#write-radar');hw(true);done(sid,1,true,'batch');
tap('#write-radar');hw(false);if(badge()!=='已同步')throw Error('no initial binding');'''
wipe=saved+"tap('#write-wipe-btn');tap('#task-ok');hw(true);"
checks=[
 ('历史回填不冒充现场核对',asset+"tag.ndefBase64=db[0].ndefBase64;",'''scan();tap('#read-history-toggle');tap('.log-entry.is-clickable');
 return [q('#scan-asset-text').textContent.includes('历史'),q('#scan-asset-sync').hidden]''',[True,True]),
 ('旧历史不能回滚已核对状态',asset,'''scan();await wait(140);ev().onTagScanned({...tag,ndefBase64:db[0].ndefBase64,summary:'A',payloadText:'A'});
 tap('#read-history-toggle');const rows=document.querySelectorAll('.log-entry.is-clickable');
 if(rows.length!==2)throw Error('history entries: '+rows.length);rows[1].click();
 return [q('#input-text').value,badge(),q('#scan-asset-sync').hidden]''',['SAMPLE','已同步',True]),
 ('蓝牙同时含矛盾地址',bt,qr+"await run({k:'multi',b:['01:02:03:04:05:07','Other'],r:[{type:'text',value1:'C'}]});return model().btName",'Box'),
 ('编号覆盖改变状态','',saved+'''tap('[data-tab=settings]');await wait(350);tap('[data-detail="3"]');await wait(350);
 tap('[data-open-tool=batch-serial]');tap('[data-serial-kind=text]');q('#serial-template').value='ITEM-{n}';
 q('#serial-count').value='3';tap('#serial-start-btn');if(!sid.startsWith('serial_'))throw Error('no serial');
 done(sid,2);return [badge(),record().cardId]''',['待同步','c0']),
 ('无源内容不能声称核对一致',asset+"db[0].ndefBase64='';db[0].kind='uid';db[0].uid='AA:BB:CC:DD';",
  "scan();return [q('#scan-asset-text').textContent.includes('核对一致'),q('#scan-asset-sync').hidden,badge()]",[False,True,'原卡无内容']),
 ('重新打开工具仍待同步','',wipe+"done(sid,2,true,'wipe');hw(false);"+openAssets+"return badge()",'待同步'),
 ('已有NDEF跳过格式化','',saved+"tap('#write-format-btn');tap('#task-ok');hw(true);done(sid,2,false,'format');return badge()",'已同步'),
 ('实读相符修复过期状态',asset+"tag.ndefBase64=db[0].ndefBase64;","scan();return badge()",'已同步'),
 ('清空后重新写入','',wipe+"done(sid,2,true,'wipe');hw(false);tap('#write-radar');hw(true);done(sid,3,true,'batch');return badge()",'已同步'),
 ('闭眼指定同步仍校验目标',asset,target+"return [note().includes(tag.uid),jobs.at(-1).target]",[False,'66:55:44:33']),
 ('睁眼可见再闭眼',asset,target+"eye();const a=note().includes(tag.uid);eye();return [a,note().includes(tag.uid)]",[True,False]),
 ('闭眼重试',asset,target+"mismatch();return [note().includes('重试'),note().includes(tag.uid)]",[True,False]),
 ('错误不展示两张卡号',asset,target+"mismatch();return [msg().includes('不一致'),msg().includes(tag.uid),msg().includes('11:22:33:44')]",[True,False,False]),
 ('睁眼查看错误后再隐藏',asset,target+"mismatch();eye();const a=msg().includes(tag.uid);eye();return [a,msg().includes(tag.uid)]",[True,False]),
 ('资产卡号跟随眼睛',asset,openAssets+"const has=()=>row.innerText.includes(tag.uid);const a=has();eye();return [a,has()]",[False,True]),
 ('清空保留原关联','',wipe+"done(sid,2,true,'wipe');hw(false);return [badge(),record().cardId]",['待同步','c0']),
 ('未写入不改资产','',wipe+"done(sid,2,false,'wipe');return badge()",'已同步'),
 ('忽略过期的清空','',wipe+"done('old',2,true,'wipe');return badge()",'已同步'),
 ('清空其他标签','',wipe+"tag.uid='11:22:33:44';done(sid,2,true,'wipe');return badge()",'已同步'),
 ('已写未回读','',wipe+"failedVerify();return [badge(),!!q('.asset-actions .accent-action')]",['待核对',False]),
 ('回读失败不解除待核对','',wipe+"failedVerify();tag.ndefReadStatus='read_error';scan();return badge()",'待核对'),
 ('实读内容一致恢复','',wipe+"failedVerify();tag.ndefBase64=db[0].ndefBase64;scan();return badge()",'已同步'),
 ('实读其他内容','',saved+"scan();return badge()",'待同步'),
 ('临时卡覆盖保留原绑定','',saved+'''scan();await wait(320);tap('#write-direct-btn');await wait(180);hw(true);
 if(jobs.length!==2)throw Error('no temp write');done(sid,2,true,jobs.at(-1).op);return [badge(),record().cardId]''',['待同步','c0']),
 ('格式化成功','',saved+"tap('#write-format-btn');tap('#task-ok');hw(true);ev().onTagWritten({ok:true,formatted:true,label:'format',uid:tag.uid,sessionId:sid,opId:2});return badge()",'待同步'),
 ('工具清空','',saved+"tap('#lab-wipe-btn');tap('#task-ok');hw(true);done(sid,2,true,'wipe');return badge()",'待同步'),
 ('链接不被复合元数据覆盖',url,qr+"await run({k:'multi',r:[{type:'text',value1:'C'}]});return [model().mode,model().url]",['url','https://example.org']),
 ('蓝牙不被复合元数据覆盖',bt,qr+"await run({k:'multi',r:[{type:'text',value1:'C'}]});return [model().mode,model().btName]",['bluetooth','Box']),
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
