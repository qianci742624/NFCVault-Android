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
for kind,field,value in [('url','url','https://example.invalid/start'),('text','text','SAMPLE'),('wifi','ssid','Office')]:
    load=f"await readSample('{kind}','{value}');"
    blank=load+f"edit('input-{field}','  ');"
    checks.extend([
       (kind+'清空后保存','',blank+'save();return checkEmpty()',[2,0,"true"]),
       (kind+'清空后直写','',blank+'direct();return checkEmpty()',[2,0,"true"]),
       (kind+'无改动直写','',load+'direct();return got()','original'),
       (kind+'修改后直写','',load+f"edit('input-{field}','new');direct();return got()",'new'),
    ])
vc=r"""await readSample('vcard','BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nORG:Lab\r\nTEL:123\r\nTEL:456\r\nEND:VCARD');"""
checks += [
 ('可清空Wi-Fi密码','',"""await readSample('wifi','Office');edit('input-pass','');direct();return calls.filter(c=>c[0]==='encodeNdef').at(-1)?.slice(1)""",["wifi","Office",""]),
 ('空白SSID且改密码','',"""await readSample('wifi','Office');edit('input-ssid','');edit('input-pass','Other');direct();return checkEmpty()""",[2,0,"true"]),
 ('原始记录中填写新链接','',"""await readSample('raw','application/demo');edit('input-url','https://example.invalid/new');direct();return got()""","https://example.invalid/new"),
 ('原始记录中填链接保存','',"""await readSample('raw','application/demo');edit('input-url','https://example.invalid/new');save();return [db.at(-1).kind,db.at(-1).payloadText]""",["url","https://example.invalid/new"]),
 ('原始记录不编辑','',"""await readSample('raw','application/demo');direct();return got()""",'original'),
 ('仅应用包记录留空不丢','',"""await readSample('url','');save();return db.at(-1).ndefBase64===original""",True),
 ('换行文本直写','',r"""await readSample('text','Line1\r\nLine2');direct();return got()""",'original'),
 ('换行文本保存','',r"""await readSample('text','Line1\r\nLine2');save();return db.at(-1).ndefBase64===original""",True),
 ('首尾空格保存','',"""await readSample('text','  trimmed  ');save();return db.at(-1).ndefBase64===original""",True),
 ('原链接末尾括号','',"""await readSample('url','https://example.invalid/A_(B)');save();return db.at(-1).ndefBase64===original""",True),
 ('名片未改直写','',vc+"direct();return got()",'original'),
 ('名片仅改卡名','',vc+"edit('card-name','Test');save();return [db.at(-1).name,db.at(-1).ndefBase64===original]",['Test',True]),
 ('名片修改姓名','',vc+"""edit('rc-vc-name','New');direct();return got()""",'REBUILT:New'),
 ('未受理能重试','window.reject=true;',"""await readSample('text','SAMPLE');direct();window.reject=false;tap('#write-radar');return jobs.length""",1),
 ('关闭NFC不启动','',"""await readSample('text','SAMPLE');ev().onHardwareStatus({nfcEnabled:false,nfcSupported:true,writeMode:false});direct();return jobs.length""",0),
 ('扫描正文可见换行','',r"""await readSample('text','First\r\nSecond');return q('#input-text').value""","First\nSecond"),
 ('扫描后编辑两行','',r"""await readSample('text','start');edit('input-text','One\nTwo');direct();return got()""","One\nTwo"),
 ('清空名片字段','',vc+"""edit('rc-vc-name','');edit('rc-vc-phone','');direct();return checkEmpty()""",[2,0,"true"]),
 ('先后扫两张名片','',vc+"""ev().onTagScanned({...tag,kind:'vcard',payloadText:'FN:Bob',ndefBase64:b64('second')});direct();return got()""",'second'),
]
openEdit="""const c=q('#wallet-stack .wallet-card');const ptr=t=>c.dispatchEvent(new PointerEvent('pointer'+t,{pointerType:'touch',bubbles:true,pointerId:1,clientX:70,clientY:150}));ptr('down');await wait(400);ptr('up');await wait(205);tap('#cmenu-edit');await wait(350);if(q('#edit-name').value!=='A')throw Error('not editing A');edit('edit-name','changed');"""
for name,kind,value in [('换行','text','Hi\r\nThere'),('空格','text','  Hi  '),('带括号网址','url','https://example.invalid/A_(B)')]:
    import json
    init="Object.assign(db[0],{kind:'"+kind+"',payloadText:"+json.dumps(value)+",summary:"+json.dumps(value)+",ndefBase64:b64('original')});"
    checks.append((name+'仅改卡名',init,openEdit+"""q('#edit-form').requestSubmit();return [db[0].name,db[0].ndefBase64===b64('original'),db[0].payloadText]""",['changed',True,value]))
checks.append(('编辑新正文','',openEdit+r"""edit('edit-text','One\nTwo');q('#edit-form').requestSubmit();return [db[0].payloadText,atob(db[0].ndefBase64).slice(7)]""",["One\nTwo","One\nTwo"]))
for name,value,want in [
 ('完整网址带括号','https://example.invalid/A_(B)','https://example.invalid/A_(B)'),
 ('深链含嵌套网址','demo://open?next=https://example.invalid/path','demo://open?next=https://example.invalid/path'),
 ('带说明的分享文本','Go to https://example.invalid/home now','https://example.invalid/home'),
]:
 init="Object.assign(db[0],{kind:'url',payloadText:'https://example.invalid/',summary:'https://example.invalid/'});"
 checks.append((name+'新建','',"""tap('[data-tab=read]');await wait(300);edit('input-url',"""+json.dumps(value)+""");direct();return got()""",want))
 checks.append((name+'编辑',init,openEdit+"edit('edit-url',"+json.dumps(value)+");q('#edit-form').requestSubmit();return db[0].payloadText",want))
checks.append(('窄屏多行输入','',r"""await readSample('text','Hi\nHello');const f=q('#input-text'),r=f.getBoundingClientRect();return r.width>0&&r.right<=innerWidth&&r.left>=0&&f.scrollHeight<=f.clientHeight+1""",True))
# Extra fidelity checks use fixed NDEF wire records for the input, not the encoder stub.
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
for kind,content,raw in samples:
    ndef=base64.b64encode(raw).decode()
    event=json.dumps(dict(kind=kind,payloadText=content,ndefBase64=ndef))
    scan="""tap('[data-tab=read]');await wait(320);const item={...tag,..."""+event+"""};ev().onTagScanned(item);await wait(65);"""
    checks.append((kind+'样本保存原始字节','',scan+"save();return db.at(-1).ndefBase64===item.ndefBase64",True))
    checks.append((kind+'样本直写原始字节','',scan+"direct();return jobs[0]?.bytes===item.ndefBase64",True))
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

