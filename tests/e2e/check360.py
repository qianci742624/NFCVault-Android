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
setup=setup.replace("calls.push([k,...a]);","calls.push([k,...a]);if(k==='finishWebDavRestore')return !window.reject;")
many="""window.db=Array.from({length:12},(_,i)=>({...db[0],id:'x'+i,name:'Pass '+(i+1)}));"""
drag="""const p=q('.pane-primary'),cs=Array.from(q('#wallet-stack').querySelectorAll('.wallet-card'));
const pos=()=>cs.map(c=>Math.round(c.getBoundingClientRect().top));
const fire=(t,y,n=1)=>{const ev=new Event('touch'+t,{bubbles:true,cancelable:true});ev.touches=Array.from({length:n},(_,i)=>({clientX:144+i*30,clientY:y}));p.dispatchEvent(ev)};
const clean=()=>[q("#wallet-stack"),...cs].every(c=>!c.style.willChange&&!c.style.transform&&!c.style.transition);
const init=pos();fire('start',170);fire('move',650);const now=pos();if(now[0]<=init[0]) throw Error('no pull '+[init,now]);"""
dav="""tap('[data-tab=settings]');await wait(340);tap('[data-detail="4"]');await wait(340);q('#webdav-fold').open=true;q('#webdav-url').value='https://example.invalid/backup/';tap('#webdav-download');"""
preview="""const preview=id=>ev().onWebDavResult({ok:true,opType:'download',preview:true,opId:id,add:1,skip:0,names:['A']});preview(1);
const confirm=()=>[...q('#vault-body').querySelectorAll('button')].find(x=>x.innerText==='确认合并');
const sent=()=>calls.filter(x=>x[0]==='finishWebDavRestore').map(x=>x.slice(1));
const btn=confirm();btn.click();"""
checks=[
("下拉后顺序与间距",many,drag+"""return now.every((v,i)=>!i||v-now[i-1]>=init[i]-init[i-1]-1)?true:[init,now]""",True),
("回弹中再次触摸",many,drag+"""fire('end',0,0);await wait(60);fire('start',170);fire('end',0,0);await wait(510);return clean()||cs[0].style.cssText""",True),
("回弹中再次下拉",many,drag+"""fire('end',0,0);await wait(60);fire('start',170);fire('move',300);fire('end',0,0);await wait(520);return clean()""",True),
("下拉加第二指",many,drag+"""fire('start',220,2);await wait(40);return clean()""",True),
("取消清理",many,drag+"""fire('cancel',0,0);return clean()""",True),
("自然回弹清理",many,drag+"""fire('end',0,0);await wait(520);return clean()""",True),
("拒绝合并退出旧预览","window.reject=true;",dav+preview+"""await wait(360);return [q('#vault-panel').open,q('#webdav-download').disabled,sent()]""",[False,False,[[True,1]]]),
("拒绝后旧按钮不能再提交","window.reject=true;",dav+preview+"""btn.click();return sent()""",[[True,1]]),
("拒绝后旧预览不能占新任务","window.reject=true;",dav+preview+"""await wait(360);if(q('#vault-panel').open)tap('#vault-close');await wait(380);window.reject=false;tap('#webdav-download');preview(1);preview(2);confirm()?.click();return sent().filter(x=>x[0])""",[[True,1],[True,2]]),
("受理后防重复","",dav+preview+"""btn.click();return [btn.textContent,sent()]""",["合并中…",[[True,1]]]),
]
cover="""const p=q('.pane-primary'), head=q('.masthead'), btn=q('[data-view=grid]'); 
p.scrollTop=3500;window.scrollTo(0,3500);await wait(120);
const b=btn.getBoundingClientRect(),target=document.elementFromPoint(b.x+10,b.y+13);
return ((window.scrollY||p.scrollTop)>1000 && b.top>=0 && btn.contains(target))?true:[window.scrollY,p.scrollTop,b.y,target?.className,head.getBoundingClientRect().y];"""
for view in ['stack','list','grid']:
 checks.append(("深滚动仍可点布局"+view,many.replace("length:12","length:60"),"tap('[data-view="+view+"]');await wait(600);"+cover,True))
checks += [
("拒绝后关窗不再发送取消","window.reject=true;",dav+preview+"""await wait(100);if(q('#vault-panel').open)tap('#vault-close');return sent()""",[[True,1]]),
("迟到的失败不释放新下载","window.reject=true;",dav+preview+"""if(q('#vault-panel').open)tap('#vault-close');tap('#webdav-download');ev().onWebDavResult({ok:false,opType:'download',opId:1,message:'old'});return q('#webdav-download').disabled""",True),
("列表不下拉",many,"""tap('[data-view=list]');await wait(650);"""+drag.split('if(now')[0]+"""return now.join()==init.join()""",True),
("网格不下拉",many,"""tap('[data-view=grid]');await wait(650);"""+drag.split('if(now')[0]+"""return now.join()==init.join()""",True),
]
for n in [1,2,8,9,100]:
 checks.append(("规模"+str(n),many.replace("length:12","length:"+str(n)),drag+"""const moved=[q('#wallet-stack'),...cs].filter(el=>el.style.willChange==='transform').length;
 const good=now.every((v,i)=>!i||v-now[i-1]>=init[i]-init[i-1]-1);
 fire('cancel',0,0);return good && moved<=8 && clean();""",True))
checks.append(("回弹后长按换序",many,drag+"""fire('end',0,0);await wait(15);
const c=cs[0],point=(t,y)=>c.dispatchEvent(new PointerEvent('pointer'+t,{pointerId:1,bubbles:true,cancelable:true,clientX:90,clientY:y,pointerType:'touch'}));
point('down',160);await wait(375);point('move',251);point('up',251);await wait(560);
return [db[0].name,db[1].name,q('#wallet-stack').style.transform]""",["Pass 2","Pass 1",""]))
for view in ['stack','list','grid']:
 checks.append(("实际触点"+view,many.replace('length:12','length:60'),"tap('[data-view="+view+"]');await wait(550);"+cover.split('return ((')[0]+"""window.hit='';
 document.addEventListener('pointerdown',e=>window.hit=e.target.closest('[data-view]')?.dataset.view||e.target.className,{once:true,capture:true});
 return [b.x+10,b.y+13]""","grid"))
with ThreadingHTTPServer(("127.0.0.1",0), partial(Files,directory=str(assets))) as server:
    Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM") or None,args=['--disable-dev-shm-usage','--disable-gpu'])
        for name,init,code,want in checks:
            page=browser.new_page(viewport={"width":390,"height":1000 if name.startswith("下拉后顺序") else 844},has_touch=True)
            errors=[]
            page.on("pageerror",lambda err:errors.append(str(err)))
            try:
                page.add_init_script(setup+init)
                page.goto("http://127.0.0.1:%d/"%server.server_port,timeout=12000)
                page.evaluate("()=>{tap('#disclaimer-accept');hw(false)}")
                page.wait_for_timeout(350)
                got=page.evaluate("async ()=>{"+code+"}")
                if name.startswith("实际触点"):
                    page.touchscreen.tap(*got)
                    got=page.evaluate("window.hit")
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

