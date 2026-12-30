"""在 3.2.0 源码根目录运行。所有数据和桥接事件均为模拟，仅启动本机 HTTP 服务。"""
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
  if(k==="describeNdef")return JSON.stringify({kind:"text",summary:"Sample",payloadText:"Sample"});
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
setup=setup.replace('if(k==="getCardsJson")', '''if(k==="encodeVcard")return b64("REBUILT:"+a[0]);
  if(k==="startWriteModeWithGuard"&&window.reject)return false;
  if(k==="getCardsJson")''')
setup+=r"""
window.readSample=async(kind,value)=>{
 tap('[data-tab=read]');await wait(320);
 window.original=b64('ORIGINAL-'+kind);
 ev().onTagScanned({...tag,kind,payloadText:value,summary:kind,ndefBase64:original,wifiPass:kind==='wifi'?'Demo':''});
 await wait(50)
};
window.edit=(id,v)=>{const f=q('#'+id); if(f.closest('[hidden]'))throw Error('hidden '+id);f.value=v;f.dispatchEvent(new Event('input',{bubbles:true}));};
window.save=()=>q('#card-form').requestSubmit();
window.direct=()=>tap('#write-direct-btn');
window.checkEmpty=()=>[db.length,jobs.length,q('#form-status').dataset.error];
window.got=()=>jobs[0]?.bytes===window.original?'original':jobs.length?atob(jobs[0].bytes).slice(7):'none';
window.toasts=()=>calls.filter(a=>a[0]==='showToast').map(x=>x[1]);
"""
checks=[]
openEdit="""const c=q('#wallet-stack .wallet-card');const ptr=t=>c.dispatchEvent(new PointerEvent('pointer'+t,{pointerType:'touch',bubbles:true,pointerId:1,clientX:70,clientY:150}));ptr('down');await wait(400);ptr('up');await wait(205);tap('#cmenu-edit');await wait(350);if(q('#edit-name').value!=='A')throw Error('not editing A');edit('edit-name','changed');"""
setup=setup.replace('if(k==="saveCardsJson"){','if(k==="saveCardsJson"){if(window.failWrite)return false;')
importPage="""tap('[data-tab=settings]');await wait(300);tap('[data-detail="6"]');await wait(300);
const box=q('#qr-share-input'),status=q('#qr-import-status'),panel=q('#vault-panel');
const code=payload=>'nfcvault://c1/'+btoa(JSON.stringify(payload)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const run=async data=>{box.value=code(data);tap('#qr-share-import');await wait(120)};
const good={k:'text',n:'C',d:b64('C')},dup={...good,d:b64('A')};
const retained=()=>[!!box.value,!q('#detail-6').hidden,db.length];
"""
checks=[
 ('保存失败保留分享码和入口','',importPage+"window.failWrite=true;await run(good);return [...retained(),!status.hidden]",[True,True,2,True]),
 ('取消重复卡保留分享码','',importPage+"await run(dup);tap('#vault-close');return retained()",[True,True,2]),
 ('重复卡待决定时保留分享码','',importPage+"await run(dup);return [!!box.value,panel.open,db.length]",[True,True,2]),
 ('确认另存后清空','',importPage+"await run(dup);[...panel.querySelectorAll('button')].find(b=>b.textContent==='另存为新卡片').click();return retained()",[False,False,3]),
 ('重复卡另存失败允许重试','',importPage+"await run(dup);window.failWrite=true;[...panel.querySelectorAll('button')].find(b=>b.textContent==='另存为新卡片').click();return retained()",[True,True,2]),
 ('普通成功清空','',importPage+"await run(good);return retained()",[False,False,3]),
 ('保留读取页草稿','',"""tap('[data-tab=read]');await wait(320);tap('[data-kind=text]');edit('input-text','my note');"""+importPage+"await run(good);return [db.length,q('#input-text').value]",[3,'my note']),
 ('不清空后来粘贴的新码','',importPage+"box.value=code(good);tap('#qr-share-import');box.value='next';await wait(100);return box.value",'next'),
 ('输入字段与卡种矛盾拒绝','',importPage+"await run({k:'text',u:'04:01:02:03'});return [...retained(),!status.hidden]",[True,True,2,True]),
 ('合法UID导入','',importPage+"await run({k:'uid',u:'04:01:02:03'});return [db.length,db[2]?.uid]",[3,'04:01:02:03']),
 ('无效UID不能静默纠正','',importPage+"await run({k:'uid',u:'04:01:02:03Z'});return retained()",[True,True,2]),
 ('重复点按只处理一次','',importPage+"box.value=code(good);tap('#qr-share-import');tap('#qr-share-import');await wait(150);return [db.length,panel.open]",[3,False]),
 ('失败后再次提交','',importPage+"window.failWrite=true;await run(good);window.failWrite=false;tap('#qr-share-import');await wait(120);return retained()",[False,False,3]),
]
roundtrip="""const m=await import('./share_qr.mjs');const ctrl=m.createShareQrController({el:()=>null});
const base={name:'A',theme:'indigo',kind:'text',ndefBase64:b64('Hi')};
const make=async obj=>await ctrl.buildCardShareCode({...base,...obj});
const rt=async obj=>m.parseCardShareCodeRaw(await make(obj));
"""
checks += [
 ('超过256字符回填','',roundtrip+"const x='Data'.repeat(80);const c=await rt({kind:'multi',multiRecords:[{type:'text',value1:x}]});return c.multiRecords[0].value1.length",320),
 ('长蓝牙名称','',roundtrip+"const c=await rt({kind:'bluetooth',btMac:'AA:BB:CC:DD:EE:FF',btName:'B'.repeat(60)});return c.btName.length",60),
 ('七条记录不截到六条','',roundtrip+"const c=await rt({kind:'multi',multiRecords:Array.from({length:7},(_,i)=>({type:'text',value1:String(i)}))});return c.multiRecords.length",7),
 ('小卡强制c1保留文字纹理','',roundtrip+"window.CompressionStream=undefined;const c=await rt({pattern:'glyph',patternText:'通勤'});return [c.theme,c.pattern,c.patternText]",['indigo','glyph','通勤']),
 ('压缩码保留波纹','',roundtrip+"const raw=await make({pattern:'wave',name:'x'.repeat(50),ndefBase64:b64('W'.repeat(126))});const c=await m.parseCardShareCodeRaw(raw);return [raw.includes('://c2/'),c.pattern]",[True,'wave']),
 ('未选择文字时不带旧字','',roundtrip+"const c=await rt({pattern:'topo',patternText:'old'});return [c.pattern,c.patternText||'']",['topo','']),
 ('超出导入上限不生成','',roundtrip+"window.CompressionStream=undefined;try{await make({ndefBase64:'A'.repeat(35000)});return false}catch{return true}",True),
 ('普通卡保留原始字节','',roundtrip+"const c=await rt({});return c.ndefBase64===base.ndefBase64",True),
]
sharing=openEdit.split("tap('#cmenu-edit')")[0]+"""tap('#cmenu-share');await wait(250);const cp=q('#vault-body .qr-actions .btn-primary');"""
for result in ['true','false']:
 checks.append(('剪贴板回退'+result,'',sharing+"Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});document.execCommand=()=>"+result+";cp.click();await wait(80);return cp.textContent.includes('已复制')",result=='true'))
for size,mode in [(100,'light'),(135,'dark')]:
 checks.append(('窄屏文字纹理'+mode,'',openEdit+"""document.documentElement.dataset.effective='"""+mode+"""';document.documentElement.style.fontSize='"""+str(size*16/100)+"""px';q('#edit-appearance-fold').open=true;tap('#edit-pattern-seg [data-pattern=glyph]');await wait(220);const f=q('#edit-pattern-text');edit('edit-pattern-text','通勤');f.focus();const r=f.getBoundingClientRect();const fits=r.width>0&&r.right<=innerWidth+1&&r.left>=-1&&f.scrollHeight<=f.clientHeight+1;q('#edit-form').requestSubmit();return [fits,db[0].pattern,db[0].patternText]""",[True,'glyph','通勤']))
# Two actual text records. The first uses a 4-byte payload length.
import base64,json
body=b'\x02en'+b'Data'*80
binData=b'\x81\x01'+len(body).to_bytes(4,'big')+b'T'+body+b'\x51\x01\x09T\x02enSecond'
wire=json.dumps(base64.b64encode(binData).decode())
newEdit=openEdit.replace("#wallet-stack .wallet-card","#wallet-stack .wallet-card[data-card-id=\"'+db[2].id+'\"]")
again=importPage+roundtrip+"""const wire="""+wire+""";
box.value=await make({kind:'multi',pattern:'glyph',patternText:'通勤',ndefBase64:wire,
multiRecords:[{type:'text',value1:'Data'.repeat(80)},{type:'text',value1:'Second'}]});
tap('#qr-share-import');await wait(650);"""+newEdit
checks += [
 ('新导入卡实际回到外观编辑','',again+"return [q('#edit-pattern-text').value,db[2].ndefBase64===wire]",['通勤',True]),
 ('新导入卡实际回到编排器','',again+"tap('#edit-open-multi');await wait(130);return [...document.querySelectorAll('#multi-rec-list textarea')].map(x=>x.value.length)",[320,6]),
 ('导入复合卡仅改名','',again+"q('#edit-form').requestSubmit();return [db[2].name,db[2].ndefBase64===wire,db[2].multiRecords[0].value1.length]",['changed',True,320]),
]
auto="""const auto=q('#setting-auto-read');auto.checked=true;auto.dispatchEvent(new Event('change',{bubbles:true}));
tap('[data-tab=read]');await wait(340);
const starts=()=>calls.filter(c=>c[0]==='startScanSession');
const vis=hidden=>{Object.defineProperty(document,'hidden',{value:hidden,configurable:true});document.dispatchEvent(new Event('visibilitychange'));};
const cycle=()=>{vis(true);vis(false);ev().onHostResumed();};
const count=()=>starts().length;
const info=()=>[count(),q('#radar-title').textContent];
"""
cases=[
 ('自动进入读取页','',auto+"return info()",[1,'正在读取']),
 ('读取中回前台只重启一次','',auto+"cycle();return info()",[2,'正在读取']),
 ('手动停止后回前台','',auto+"tap('#radar-box');cycle();return info()",[1,'等待读取']),
 ('手动停止后仅宿主恢复','',auto+"tap('#radar-box');ev().onHostResumed();return info()",[1,'等待读取']),
 ('单次读取结束后回前台','',auto+"ev().onTagScanned({...tag,scanSessionId:starts()[0][1]});cycle();return info()",[1,'等待读取']),
 ('恢复时不让意外第二次扫描覆盖草稿','',auto+"ev().onTagScanned({...tag,scanSessionId:starts()[0][1]});edit('input-text','Draft');cycle();if(count()>1) ev().onTagScanned({...tag,scanSessionId:starts()[1][1],payloadText:'Next'});return q('#input-text').value",'Draft'),
 ('重新进页仍自动读卡','',auto+"tap('#radar-box');tap('[data-tab=cards]');await wait(350);tap('[data-tab=read]');await wait(350);return info()",[2,'正在读取']),
 ('后台停止后不接收旧会话','',auto+"cycle();ev().onTagScanned({...tag,scanSessionId:starts()[0][1]});return [count(),q('#input-text').value]",[2,'']),
 ('关闭自动读卡不恢复','',"""tap('[data-tab=read]');await wait(350);ev().onHostResumed();return calls.filter(c=>c[0]==='startScanSession').length""",0),
]
checks+=cases
incoming=importPage+"""await run({k:'multi',n:'A',d:"""+wire+""",r:[{type:'unknown',value1:'First'},{type:'text',value1:'Second'}]});await wait(560);"""+newEdit
tag8="01:02:03:04:05:06:07:08"
recv=importPage+"""await run({k:'text',n:'A',d:b64('Card'),m:'Card',u:'01:02:03:04:05:06:07:08'});await wait(560);"""+newEdit
extraCases=[
 ('明细有缺失不进入不完整编排器','',incoming+"tap('#edit-open-multi');return [q('#tool-sheet').classList.contains('is-open'),q('#edit-sheet').classList.contains('is-open'),db[2].ndefBase64==="+wire+"]",[False,True,True]),
 ('附带八字节标识的NDEF卡仅改名','',recv+"q('#edit-form').requestSubmit();return [db[2].name,db[2].uid]",['changed',tag8]),
 ('八字节标识手改错误不覆盖','',recv+"edit('edit-uid','01:02:03:04:05:06:07:08Z');q('#edit-form').requestSubmit();return [db[2].name,db[2].uid]",['A',tag8]),
]
checks+=extraCases
tagRead="""tap('[data-tab=read]');await wait(320);ev().onTagScanned({...tag,uid:'01:02:03:04:05:06:07:08'});await wait(60);"""
tagCases=[
 ('读取后原样保存八字节标识','',tagRead+"save();return [db.length,db[2]?.uid]",[3,tag8]),
 ('纯UID手填仍按原规则','',"""tap('[data-tab=read]');await wait(350);tap('[data-kind=uid]');edit('input-uid','01:02:03:04:05:06:07:08');save();return db.length""",2),
]
checks+=tagCases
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
