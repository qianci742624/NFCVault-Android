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
setup=setup.replace('if(k==="getCardsJson")','if(k==="encodeMultiNdef")return b64("BUILT");if(k==="getCardsJson")')
editor="q('#edit-form').requestSubmit();"
enter=openEdit+"tap('#edit-open-multi');await wait(90);"
row="q('#multi-rec-list .multi-rec-item').querySelector('input,textarea')"
update="""const put=(el,str)=>{el.value=str;el.dispatchEvent(new Event('input',{bubbles:true}))};"""
keep="""return [db[0].name,db[0].ndefBase64===original,calls.some(x=>x[0]==='encodeMultiNdef')]"""
stay="""return [db[0].name,db[0].ndefBase64===original,jobs.length]"""
def obj(**kw):return 'Object.assign(db[0],'+json.dumps(kw)+');window.original=db[0].ndefBase64;'
def rows(items,aar='',payload='First',kind='multi',raw=multi):
    recs=[dict(type=x[0],value1=x[1],value2=x[2] if len(x)>2 else '') for x in items]
    return obj(kind=kind,summary=payload,payloadText=payload,aarPkg=aar,multiRecords=recs,ndefBase64=b64(raw))
basic=rows([('text','First'),('text','Second')])
lines='First\nSecond'
ice=rows([('text',lines),('tel','1234')],payload=lines,kind='text',raw=record(0x91,b'T',b'\x02enFirst\nSecond')+record(0x51,b'U',b'\x051234'))
pure=rows([],aar='org.example.app',payload='org.example.app',raw=record(0xd4,b'android.com:pkg',b'org.example.app'))
rename="q('#multi-card-name').value='Renamed';tap('#multi-save-btn');"
editRow=lambda value:update+'put('+row+','+json.dumps(value)+');'
saveMulti="tap('#multi-save-btn');"
checks=[
 ('复合卡仅改名保留原字节',basic,enter+rename+keep,['Renamed',True,False]),
 ('仅应用记录不虚构网址',pure,enter+'return '+row+'.value',''),
 ('仅应用记录改名保留原字节',pure,enter+rename+keep,['Renamed',True,False]),
 ('紧急卡多行回填',ice,enter+'return '+row+'.value',lines),
 ('紧急卡多行编辑保留换行',ice,enter+editRow('A\nB')+saveMulti+'return db[0].multiRecords[0].value1','A\nB'),
 ('紧急卡改名保留原类型',ice,enter+rename+"return [db[0].kind,db[0].ndefBase64===original]",['text',True]),
 ('修改第一条仍保留第二条',basic,enter+editRow('New')+saveMulti+'return db[0].multiRecords.map(r=>r.value1)',['New','Second']),
 ('清空第一条不能隐式删除',basic,enter+editRow('')+saveMulti+stay,['A',True,0]),
 ('清空第一条不能启动写入',basic,enter+editRow('')+"tap('#multi-write-btn');"+stay,['A',True,0]),
 ('主动删除一条可以保存',basic,enter+"tap('#multi-rec-list .danger-mini');"+saveMulti+"return db[0].multiRecords.map(r=>r.value1)",['Second']),
 ('无效应用包名拦截',basic,enter+"q('#multi-aar-pkg').value='broken';"+saveMulti+stay,['A',True,0]),
 ('改用无效MIME拦截',rows([('mime','text/plain','hello'),('text','Second')]),enter+editRow('broken')+saveMulti+stay,['A',True,0]),
 ('空MIME正文拦截',rows([('mime','text/plain','hello'),('text','Second')]),enter+update+"put(q('#multi-rec-list .multi-rec-item').querySelectorAll('input,textarea')[1],'');"+saveMulti+stay,['A',True,0]),
 ('无明细旧卡禁止猜成网址',rows([]),enter+"return !q('#tool-sheet').classList.contains('is-open')",True),
 ('超过六条不截断进入编辑',rows([('text',str(i)) for i in range(7)]),enter+"return !q('#tool-sheet').classList.contains('is-open')",True),
 ('不支持的记录不显示为网址',rows([('unknown','A')]),enter+"return !q('#tool-sheet').classList.contains('is-open')",True),
]
wifi=obj(kind='wifi',payloadText=' Desk ',wifiPass=' ABCDEFG ',summary='Wi-Fi ·  Desk ',ndefBase64=b64(record(0xd2,b'application/vnd.wfa.wsc',bytes.fromhex('10450006')+b' Desk '+bytes.fromhex('10270009')+b' ABCDEFG ')))
create="""tap('[data-tab=read]');await wait(320);tap('[data-kind=wifi]');edit('input-ssid',' Desk ');edit('input-pass',' ABCDEFG ');"""
sent="return calls.find(x=>x[0]==='encodeNdef'&&x[1]==='wifi')?.slice(2)"
checks += [
 ('WiFi仅改卡名',wifi,openEdit+editor+'return [db[0].payloadText,db[0].ndefBase64===original]',[' Desk ',True]),
 ('WiFi改密码不改名称',wifi,openEdit+"edit('edit-pass','new value');"+editor+sent,[' Desk ','new value']),
 ('新建WiFi保留边缘空格','',create+'save();'+sent,[' Desk ',' ABCDEFG ']),
 ('直接写WiFi保留边缘空格','',create+'direct();'+sent,[' Desk ',' ABCDEFG ']),
 ('空白网络名仍拒绝','',create+"edit('input-ssid','  ');save();return db.length",2),
 ('访客WiFi表单保留空格','',"""tap('[data-lab-hce=wifi]');q('#lab-wf-ssid').value=' Desk ';q('#lab-wf-pass').value=' ABCDEFG ';tap('#lab-hce-save');"""+sent,[' Desk ',' ABCDEFG ']),
]
checks += [
 ('应用摘要与双记录不符时不能冒充单条',rows([],aar='org.example.app',payload='org.example.app'),enter+"return [q('#tool-sheet').classList.contains('is-open'),q('#edit-sheet').classList.contains('is-open')]",[False,True]),
 ('仅应用卡改包名不添加网址',pure,enter+"q('#multi-aar-pkg').value='org.example.new';"+saveMulti+"return [db[0].aarPkg,db[0].multiRecords.length]",['org.example.new',0]),
 ('保留两条记录且修改不触发写入',basic,enter+editRow('First updated')+saveMulti+"return [db[0].multiRecords.length,jobs.length]",[2,0]),
 ('多行MIME正文可编辑',rows([('mime','text/plain','A\nB'),('text','Second')]),enter+"return q('#multi-rec-list .multi-rec-item').querySelectorAll('input,textarea')[1].value",'A\nB'),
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

