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
window.ev=()=>window.__vaultEvents;
window.hw=extra=>ev().onHardwareStatus({nfcSupported:true,nfcEnabled:true,
  nfcMode:"idle",writeMode:false,activeHceId:"",proToolMode:"",...extra});
window.wait=ms=>new Promise(done=>setTimeout(done,ms));
window.starts=[];
window.stops=0;
window.NFCVault=new Proxy({
  getCardsJson:()=>"[]",
  getWebDavConfig:()=>"{}",
  startScanSession:id=>{starts.push(id);return !window.rejectRead},
  setScanMode:on=>{if(!on)stops++}
},{get:(obj,key)=>obj[key]??(()=>undefined)});
"""
enter="""
const pref=q('#setting-auto-read');
pref.checked=!window.manual;
pref.dispatchEvent(new Event('change',{bubbles:true}));
tap('[data-tab=read]');await wait(350);
const radar=()=>tap('#radar-box');
const resume=()=>ev().onHostResumed();
const vis=hidden=>{Object.defineProperty(document,'hidden',{value:hidden,configurable:true});
  document.dispatchEvent(new Event('visibilitychange'));};
const idle=(more={})=>hw({scanMode:false,...more});
const live=id=>hw({scanMode:true,nfcMode:'read',scanSessionId:id});
const failed=id=>ev().onReaderUnavailable({mode:'read',scanSessionId:id});
const paused=id=>ev().onReadInterrupted?.({scanSessionId:id,reason:'pause'});
const tag=id=>ev().onTagScanned({kind:'text',uid:'04:03:02:01',hasNdef:true,
    summary:'A',payloadText:'A',ndefBase64:'0QEEVAJlbkE=',scanSessionId:id});
const title=()=>q('#radar-title').textContent;
const info=()=>[starts.length,title(),q('#input-text').value];
const active=()=>q('#radar-box').getAttribute('aria-pressed')==='true';
if(window.manual)radar();
const first=starts[0];
if(!first)throw Error('没有开始首轮读取');
"""
one=[1,'正在读取','']
two=[2,'正在读取','']
stop=[1,'等待读取','']
got=[1,'等待读取','A']
manual="window.manual=true;"
checks=[
 ('原会话正常接收','',"tag(first);return info()",got),
 ('无关空闲快照不换号','',"idle();return info()",one),
 ('空闲快照后原结果仍有效','',"idle();tag(first);return info()",got),
 ('空闲快照后手动读取结果仍有效',manual,"idle();tag(first);return info()",got),
 ('原生启动失败先发空闲','',"idle();failed(first);return [starts.length,active(),q('#form-status').dataset.error]",[1,False,'true']),
 ('失败后回前台不自动再试','',"idle();failed(first);resume();return info()",stop),
 ('读失败后才到空闲','',"failed(first);idle();return info()",stop),
 ('同一会话连续三条空闲','',"for(let i=0;i<3;i++){idle();await wait(270)}return info()",one),
 ('手动停止后迟到开启状态','',"radar();live(first);return info()",stop),
 ('完成后迟到开启状态','',"tag(first);live(first);return info()",got),
 ('手动停止后再点一次就能读取','',"radar();live(first);radar();return info()",two),
 ('手动会话停止后迟到状态',manual,"radar();live(first);return info()",stop),
 ('离开再进后拒绝旧状态','',"radar();radar();live(first);tag(first);return info()",two),
 ('旧会话失败不影响新会话','',"radar();radar();failed(first);return info()",two),
 ('快速空闲不能让雷达误显示停止','',"radar();radar();idle();return info()",two),
 ('快速空闲后有效结果必须通知原生停止','',"radar();radar();const n=stops;idle();tag(starts[1]);return [stops-n,...info()]",[1,2,'等待读取','A']),
 ('应用暂停时不在后台自动开读','',"paused(first);idle();return info()",stop),
 ('应用暂停且页面未隐藏','',"paused(first);resume();resume();return info()",two),
 ('应用暂停后不接受旧会话','',"paused(first);resume();tag(first);return info()",two),
 ('页面隐藏且应用暂停只恢复一次','',"vis(true);paused(first);idle();vis(false);resume();return info()",two),
 ('暂停后手动模式不自动开读',manual,"paused(first);resume();return info()",stop),
 ('恢复失败后解锁允许恢复','',"vis(true);window.rejectRead=true;vis(false);window.rejectRead=false;resume();resume();return info()",[3,'正在读取','']),
 ('恢复被拒绝后用户手动开停优先','',"vis(true);window.rejectRead=true;vis(false);window.rejectRead=false;radar();radar();resume();return info()",[3,'等待读取','']),
 ('尝试恢复时用户已经切页','',"vis(true);window.rejectRead=true;vis(false);window.rejectRead=false;tap('[data-tab=cards]');resume();return starts.length",2),
 ('工具占用不自动抢回','',"idle({nfcMode:'pro',proToolMode:'inspect'});resume();return info()",stop),
 ('写入占用不自动抢回','',"idle({nfcMode:'write',writeMode:true});resume();return info()",stop),
 ('HCE占用不自动抢回','',"idle({activeHceId:'test'});resume();return info()",stop),
 ('NFC关闭后重新开启不自动重试','',"idle({nfcEnabled:false});idle();resume();return info()",stop),
 ('没有切后台只重新获得焦点','',"resume();resume();return info()",one),
 ('旧中断通知不影响新会话','',"radar();radar();paused(first);resume();return info()",two),
 ('系统标签分发先停止旧会话','',"ev().onReadInterrupted?.({scanSessionId:first,reason:'incoming'});idle();resume();return info()",stop),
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
                page.evaluate("()=>{tap('#disclaimer-accept');hw({scanMode:false})}")
                page.wait_for_timeout(350)
                got=page.evaluate("async ()=>{"+enter+code+"}")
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
