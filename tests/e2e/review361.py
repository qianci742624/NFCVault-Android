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
testAar=scan("url",link,aar)
opened="q('#task-ok').closest('dialog').open"
guard="return ["+opened+",db.length,jobs.length]"
cases=[
 ('多电话名片',testVc,"edit('rc-vc-name','Amy');"),
 ('复合文本',testMulti,"edit('input-text','Next');"),
 ('附带应用网址',testAar,"edit('input-url','https://example.invalid/new');")
]
for label,read,change in cases:
    checks += [
     (label+'改后保存前确认','',read+change+'save();'+guard,[True,2,0]),
     (label+'改后直写前确认','',read+change+'direct();'+guard,[True,2,0]),
     (label+'取消保留内容','',read+change+"direct();tap('#task-cancel');return [db.length,jobs.length,document.documentElement.dataset.page]",[2,0,'read']),
     (label+'确认直写一次','',read+change+"direct();tap('#task-ok');return [jobs.length,jobs[0]?.bytes!==item.ndefBase64]",[1,True]),
     (label+'不改不弹窗','',read+"direct();return ["+opened+",jobs[0]?.bytes===item.ndefBase64]",[False,True])
    ]
editor="q('#edit-form').requestSubmit();"
for label,data,change in [('名片',init("vcard",vcard,vc),"edit('edit-vc-name','Amy');"),('多记录',init("text","First",multi),"edit('edit-text','Next');")]:
    checks += [
      (label+'编辑先确认',data,openEdit+change+editor+"return ["+opened+",db[0].name]",[True,'A']),
      (label+'编辑取消',data,openEdit+change+editor+"tap('#task-cancel');return [db[0].name,q('#edit-name').value]",['A','changed']),
      (label+'编辑确认',data,openEdit+change+editor+"tap('#task-ok');return db[0].name",'changed'),
      (label+'仅改卡名',data,openEdit+editor+"return ["+opened+",db[0].name]",[False,'changed']),
    ]
for label,kind,content,raw,expected in [
 ('文本含名片标记','text',vcard,textRecord(vcard),'text'),
 ('网址后附名片','url',link,record(0x91,b'U',b'\x04'+link[8:].encode())+record(0x52,b'text/vcard',vcard.encode()),'url'),
 ('网址包含包名样式文字','url','https://example.invalid/android.com:pkgcom.example.app',record(0xd1,b'U',b'\x04example.invalid/android.com:pkgcom.example.app'),'url'),
 ('标准应用记录','url',link,aar,'url')
]:
    checks.append((label,init(kind,content,raw),openEdit+"""return [['text','url','vcard'].find(t=>!q('#edit-group-'+t).hidden),q('#edit-aar').value]""",[expected,'org.example.demo' if label=='标准应用记录' else '']))
for ident,want in [('04:01:02:03','04:01:02:03'),('04-01-02-03','04:01:02:03'),('04 01 02 03','04:01:02:03'),('04010203040506','04:01:02:03:04:05:06'),('04010203040506070809','04:01:02:03:04:05:06:07:08:09'),('04:01:02:03Z',None),('04:01/02:03',None),('04:01:02:03:04',None)]:
    checks.append(('手填'+ident,'',"""tap('[data-tab=read]');await wait(300);tap('[data-kind=uid]');edit('input-uid',"""+json.dumps(ident)+""");save();return db[2]?.uid||null""",want))
onlyOrg="BEGIN:VCARD\r\nVERSION:3.0\r\nORG:Studio\r\nEND:VCARD"
onlyRaw=record(0xd2,b'text/vcard',onlyOrg.encode())
checks += [
 ('只有公司字段时仍可改卡名',init('vcard',onlyOrg,onlyRaw),openEdit+editor+"return [db[0].name,db[0].ndefBase64==="+json.dumps(b64(onlyRaw))+"]",['changed',True]),
 ('读页保存确认后仅一次', '',testMulti+"edit('input-text','Next');save();tap('#task-ok');tap('#task-ok');return db.length",3),
 ('读页取消不增加卡片', '',testMulti+"edit('input-text','Next');save();tap('#task-cancel');return [db.length,q('#input-text').value]",[2,'Next']),
 ('编辑页错误UID不覆盖',"Object.assign(db[0],{kind:'uid',uid:'01:02:03:04',ndefBase64:''})",openEdit+"edit('edit-uid','04:01:02:03Z');"+editor+"return db[0].uid",'01:02:03:04'),
]
# AAR with an explicit ID field. Do not mistake the ID for a package prefix.
aarId=record(0x91,b'U',b'\x04'+link[8:].encode())+bytes([0x5c,15,16,3])+b'android.com:pkg'+b'abc'+b'org.example.demo'
checks += [('含记录ID的应用卡',init('url',link,aarId),openEdit+"return q('#edit-aar').value",'org.example.demo')]
checks.append(('主动清空全部名片字段仍拦截',init("vcard",vcard,vc),openEdit+"edit('edit-vc-name','');edit('edit-vc-phone','');"+editor+"return ["+opened+",db[0].name]",[False,'A']))
checks.append(('普通文本仅改正文直接保存','',openEdit+"edit('edit-text','Hello');"+editor+"return ["+opened+",db[0].payloadText]",[False,'Hello']))
setup=setup.replace('if(k==="getCardsJson")','if(k==="encodeMultiNdef")return b64("BT");if(k==="getCardsJson")')
person=r'Doe, Jane; QA\Lab'
escaped=r'Doe\, Jane\; QA\\Lab'
card="BEGIN:VCARD\r\nVERSION:3.0\r\nFN:"+escaped+"\r\nTEL:111\r\nEND:VCARD"
encoded=record(0xd2,b'text/vcard',card.encode())
sc=scan("vcard",card,encoded)
ed=init("vcard",card,encoded)
btname='A'*61
oob=bytes([71,0,6,5,4,3,2,1,62,9])+btname.encode()
bt=init('bluetooth','01:02:03:04:05:06',record(0xd2,b'application/vnd.bluetooth.ep.oob',oob))+"Object.assign(db[0],{btName:'A'.repeat(61),btMac:'01:02:03:04:05:06'});window.btSource=db[0].ndefBase64;"
checks += [
 ('读页名片标点','',sc+"return q('#rc-vc-name').value",person),
 ('编辑页名片标点',ed,openEdit+"return q('#edit-vc-name').value",person),
 ('改电话传给编码器的姓名',ed,openEdit+"edit('edit-vc-phone','222');"+editor+"return calls.find(a=>a[0]==='encodeVcard')?.[1]",person),
 ('名片未改直写原字节','',sc+"direct();return jobs[0]?.bytes===item.ndefBase64",True),
 ('历史蓝牙仅改卡名',bt,openEdit+editor+"return [db[0].name,db[0].btName.length,btSource===db[0].ndefBase64]",['changed',61,True]),
 ('蓝牙改为66字节仍拦截',bt,openEdit+"edit('edit-bt-name','设备'.repeat(11));"+editor+"return [db[0].name,db[0].btName.length]",['A',61]),
 ('蓝牙改为60字节成功',bt,openEdit+"edit('edit-bt-name','设备'.repeat(10));"+editor+"return [db[0].name,db[0].btName.length]",['changed',20]),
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

