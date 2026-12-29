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
import base64, json
def record(flags,typ,body):
    return bytes([flags,len(typ),len(body)])+typ+body
vcard="BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nORG:Studio\r\nTEL:111\r\nTEL:222\r\nEND:VCARD"
text="One\r\nTwo"
link="https://example.invalid/A_(B)"
samples=[
 ("vcard",vcard,record(0xd2,b'text/vcard',vcard.encode())),
 ("text",text,record(0xd1,b'T',b'\x02en'+text.encode())),
 ("url",link,record(0x91,b'U',b'\x04'+link[8:].encode())+record(0x54,b'android.com:pkg',b'org.example.demo')),
]
def b64(raw):return base64.b64encode(raw).decode()
def init(kind,content,raw):
    return "Object.assign(db[0],"+json.dumps(dict(kind=kind,payloadText=content,summary=content,ndefBase64=b64(raw)))+");"
def scan(kind,content,raw):
    event=json.dumps(dict(kind=kind,payloadText=content,summary=content,ndefBase64=b64(raw)))
    return """tap('[data-tab=read]');await wait(310);const item={...tag,..."""+event+"""};ev().onTagScanned(item);await wait(50);"""
def textRecord(s):return record(0xd1,b'T',b'\x02en'+s.encode())
multi=record(0x91,b'T',b'\x02enFirst')+record(0x51,b'T',b'\x02enSecond')
vc=samples[0][2]
aar=samples[2][2]
testVc=scan("vcard",vcard,vc)
testMulti=scan("text","First",multi)
opened="q('#task-ok').closest('dialog').open"
guard="return ["+opened+",db.length,jobs.length]"
editor="q('#edit-form').requestSubmit();"
setup=setup.replace('if(k==="getCardsJson")','if(k==="encodeMultiNdef")return b64("BT");if(k==="getCardsJson")')
btname='A'*61
oob=bytes([71,0,6,5,4,3,2,1,62,9])+btname.encode()
bt=init('bluetooth','01:02:03:04:05:06',record(0xd2,b'application/vnd.bluetooth.ep.oob',oob))+"Object.assign(db[0],{btName:'A'.repeat(61),btMac:'01:02:03:04:05:06'});window.btSource=db[0].ndefBase64;"
checks=[]
again="tap('[data-kind=text]');"
toggle="tap('[data-kind=url]');"+again
for label,steps in [('重按文本',again),('切到网址再回文本',toggle)]:
    checks += [
      (label+'原样直写','',testMulti+steps+"direct();return jobs[0]?.bytes===item.ndefBase64", True),
      (label+'修改再保存','',testMulti+steps+"edit('input-text','Edited');save();"+guard,[True,2,0]),
      (label+'原样保存','',testMulti+steps+"save();return [db[2]?.ndefBase64===item.ndefBase64,db[2]?.uid]",[True,'66:55:44:33']),
    ]
uidForm="tap('[data-tab=read]');await wait(300);tap('[data-kind=uid]');"
newText=again+"edit('input-text','new text');save();return [db.length,db[2]?.uid||'']"
checks += [
 ('纯UID草稿不污染文本','',uidForm+"edit('input-uid','04:01:02:03');"+newText,[3,'']),
 ('错误UID不阻塞文本','',uidForm+"edit('input-uid','ZZ');"+newText,[3,'']),
 ('切回UID保留手填草稿','',uidForm+"edit('input-uid','04:01:02:03');"+again+"tap('[data-kind=uid]');save();return db[2]?.uid",'04:01:02:03'),
 ('改建网址不携带旧UID','',testMulti+"tap('[data-kind=url]');edit('input-url','https://example.org/');save();return [db.length,db[2]?.uid||'']",[3,'']),
 ('复合卡换单条新扫描','',testMulti+toggle+"ev().onTagScanned({...tag,ndefBase64:b64('New'),payloadText:'New'});await wait(50);save();return db[2]?.ndefBase64===b64('New')",True),
]
fake='https://example.org/path?note=AAR:org.example.fake'
fakeUrl=init('url',fake,record(0xd1,b'U',b'\x04'+fake[8:].encode()))
checks+=[
 ('网址含AAR文字',fakeUrl,openEdit+"return q('#edit-aar').value",''),
 ('只改网址不附加假应用',fakeUrl,openEdit+"edit('edit-url','https://example.org/b');"+editor+"return [db[0].aarPkg,calls.some(c=>c[0]==='encodeMultiNdef')]",['',False]),
 ('真实应用记录',init('url',link,aar),openEdit+"return q('#edit-aar').value",'org.example.demo'),
 ('旧卡无字节保留摘要回填',"Object.assign(db[0],{kind:'url',summary:'https://example.org/ · AAR:org.example.legacy',payloadText:'https://example.org/',ndefBase64:''});",openEdit+"return q('#edit-aar').value",'org.example.legacy'),
]
oldBt=bt+"db[0].btName='Desk';"
for mac,valid in [('AB:CD:01:23:45:67Z',False),('AB/CD/01/23/45/67',False),('ab-cd-01-23-45-67',True),('ABCD01234567',True)]:
    checks += [
    ('蓝牙编辑 '+mac,oldBt,openEdit+"edit('edit-bt-mac',"+json.dumps(mac)+");"+editor+"return [db[0].btMac,calls.some(c=>c[0]==='encodeMultiNdef')]",['AB:CD:01:23:45:67' if valid else '01:02:03:04:05:06',valid]),
    ('蓝牙新建 '+mac,'',"""tap('[data-tab=read]');await wait(330);tap('[data-inline-scene="bt-oob"]');q('#tpl-bt-mac').value="""+json.dumps(mac)+";save();return [db.length,calls.some(c=>c[0]==='encodeMultiNdef')]",[3 if valid else 2,valid])]
vBack="tap('[data-kind=url]');tap('[data-inline-scene=vcard]');"
savedRaw="save();return [db.length,db[2]?.ndefBase64===item.ndefBase64]"
checks += [
 ('切回名片保留公司和双电话','',testVc+vBack+savedRaw,[3,True]),
 ('切回名片修改仍确认','',testVc+vBack+"edit('rc-vc-name','Alex');direct();"+guard,[True,2,0]),
 ('主动清空后不恢复原字节','',testMulti+toggle+"tap('#scan-body-clear-btn');"+again+"edit('input-text','First');"+savedRaw,[3,False]),
 ('网址应用卡切回保留应用','',scan('url',link,aar)+again+"tap('[data-kind=url]');"+savedRaw,[3,True]),
 ('扫描与手填UID相互独立','',testMulti+"tap('[data-kind=uid]');edit('input-uid','04:01:02:03');"+again+"const orig=q('#input-uid').value;tap('[data-kind=uid]');return [orig,q('#input-uid').value]",['66:55:44:33','04:01:02:03']),
 ('回到原类型取消修改','',testMulti+toggle+"edit('input-text','Edited');direct();tap('#task-cancel');return [jobs.length, db.length,q('#input-text').value]",[0,2,'Edited']),
]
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

