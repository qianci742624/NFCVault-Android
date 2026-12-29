import { CARD_THEME_LABELS, CARD_THEME_META, isHexColor, isLightHex, normalizeCardColor } from "./app_state.mjs";

const byId = id => document.getElementById(id);
const root = document.documentElement;
const storageKey = "vault-look-v1";
const colors = ["#4d608c","#ec4946","#087ff1","#c530dd","#f92a60","#fc8e27","#ffcc12","#31bf5c","#8d8e93"];
const styles = {vivid:"鲜明",tinted:"染色",soft:"柔和",mono:"单色"};
const cardPatterns = {none:"关闭",chevron:"折线",topo:"等高线",wave:"波纹",glyph:"文字"};
const fonts = {default:["默认",'-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Noto Sans CJK SC", system-ui, sans-serif'],sans:["无衬线",'Roboto, "Noto Sans CJK SC", sans-serif'],serif:["衬线",'"Noto Serif CJK SC", Georgia, serif'],mono:["等宽",'"SF Mono", ui-monospace, Menlo, Consolas, monospace']};
const defaults = {black:"normal",color:colors[0],style:"vivid",cardColor:"auto",cardPattern:"none",dock:"float",icons:false,font:"default",size:"system",scale:100};
const clamp = n => Math.min(140,Math.max(80,n));
const hex = value => /^#[0-9a-f]{6}$/i.test(value);
const mix = (a,b,t) => "#" + [1,3,5].map(i => Math.round(parseInt(a.slice(i,i+2),16)*(1-t)+parseInt(b.slice(i,i+2),16)*t).toString(16).padStart(2,"0")).join("");
function luminance(c) {
  const [r,g,b] = [1,3,5].map(i => parseInt(c.slice(i,i+2),16)/255)
    .map(x => x<=.04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
  return .2126*r+.7152*g+.0722*b;
}
function legible(color, dark) {
  for (let i=0; i<30 && (dark ? luminance(color)<.37 : luminance(color)>.143); i++)
    color=mix(color,dark?"#ffffff":"#000000",.08);
  return color;
}
const paths = {
  mode:"M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  black:"M3 4h18v14H3zM9 21h6M12 18v3M6 7h12v8H6z",
  color:"M12 3a9 9 0 1 0 0 18c4 0-1-5 3-5h2c7 0 4-13-5-13M7 11h.5M10 7h.5M15 8h.5M17 12h.5",
  pattern:"M3 7c3-2 6-2 9 0s6 2 9 0M3 12c3-2 6-2 9 0s6 2 9 0M3 17c3-2 6-2 9 0s6 2 9 0",
  dock:"M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11",
  motion:"M3 7h8M2 12h6M3 17h8m10-5a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  icons:"M3 3h18v18H3zM4 17l5-5 3 3 3-3 6 6M8 8h.5",
  font:"M4 20 12 3l8 17M7 14h10",size:"M2 4h13M8.5 4v16M13 10h9m-4.5 0v10"
};
function section(id,title,body,extra="") {
  return '<section class="look-block"><h4><svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[id]+'"/></svg>'+title+extra+'</h4>'+body+'</section>';
}
function rows(key,values) {
  return '<div class="look-list" id="'+key+'-mode">'+Object.entries(values).map(([value,label])=>
    '<button type="button" class="look-row '+(key==="theme"?"theme-btn":"")+'" data-key="'+key+'" data-'+key+'-value="'+value+'" value="'+value+'"><i class="thumb '+key+'-'+value+'"></i><span>'+label+'</span></button>'
  ).join("")+'</div>';
}
function segments(key,values) {
  return '<div class="look-segments">'+Object.entries(values).map(([value,label])=>
    '<button type="button" data-key="'+key+'" value="'+value+'">'+label+'</button>').join("")+'</div>';
}
function buildCardColorGridHtml() {
  const autoBtn = '<button type="button" class="card-color-dot card-color-auto" data-key="cardColor" value="auto" aria-label="自动轮换" title="自动轮换"><span>自动</span></button>';
  const presetBtns = CARD_THEME_META.map((m) =>
    '<button type="button" class="card-color-dot'+(isLightHex(m.hex)?" is-light":"")+'" data-key="cardColor" data-theme-card="'+m.key+'" value="'+m.key+'" aria-label="'+m.label+'" title="'+m.label+'"></button>'
  ).join("");
  const customBtn = '<button type="button" id="default-card-custom-color" class="card-color-dot swatch-picker" aria-label="自定义默认卡片颜色" title="自定义颜色"></button>';
  return '<div class="look-card-defaults">'
    + '<div class="look-sub-inline"><span>默认颜色</span><span id="default-card-color-label" class="look-default-pill">自动轮换</span></div>'
    + '<div id="default-card-palette" class="card-color-grid">'+autoBtn+presetBtns+customBtn+'</div>'
    + '</div>'
    + '<div class="look-sub">默认纹理</div>'
    + segments("cardPattern",cardPatterns);
}
export function setupAppearance({ onEffectiveChange, onHaptic, openColorPicker, onDefaultCardAppearanceChange } = {}) {
  let state = {...defaults}, system = {};
  try { Object.assign(state,JSON.parse(localStorage.getItem(storageKey))); } catch (err) { console.warn("[NFCVault:appearance.load]", err); }
  if (!Object.prototype.hasOwnProperty.call(fonts,state.font)) state.font="default";
  if (!Object.prototype.hasOwnProperty.call(styles,state.style)) state.style="vivid";
  state.cardColor = normalizeCardColor(state.cardColor);
  if (!Object.prototype.hasOwnProperty.call(cardPatterns,state.cardPattern)) state.cardPattern="none";
  state.scale=clamp(Number(state.scale)||100);
  function readSystem() {
    try { system=JSON.parse(window.NFCVault.systemAppearance()); } catch { system={}; }
  }
  readSystem();
  const groups=byId("appearance-groups");
  groups.innerHTML =
    section("mode","主题模式",rows("theme",{auto:"自动",light:"浅色",dark:"深色"}))+
    section("black","纯黑模式",rows("black",{normal:"标准",black:"纯黑"}))+
    section("color","主题色彩",'<div id="palette"></div><div id="custom-editor" hidden><label>自定义颜色 <input id="custom-hex" spellcheck="false" maxlength="7" placeholder="#4D608C"></label><button type="button" id="hex-ok">应用</button></div><div class="look-sub">配色风格</div>'+segments("style",styles),'<button id="reset-color" aria-label="重置颜色" type="button">↺</button>')+
    section("pattern","新建卡片颜色纹理",buildCardColorGridHtml(),'<button id="reset-card-defaults" aria-label="重置新建卡片默认外观" type="button">↺</button>')+
    section("dock","底栏",rows("dock",{float:"悬浮",fixed:"固定"}))+
    section("motion","选项卡动画",rows("motion",{slide:"滑动",fade:"淡入",off:"关闭动画"}))+
    section("font","字体",segments("font",Object.fromEntries(Object.entries(fonts).map(([k,v])=>[k,v[0]]))))+
    section("size","文字缩放",segments("size",{system:"跟随系统",custom:"自定义"})+
      '<div id="scale-preview"><div><b>Aa</b><output id="scale-value" for="scale"></output></div><p>应用内的文字将以这个大小显示</p><label><small>A</small><input aria-label="文字缩放" type="range" id="scale" min="80" max="140" step="5"><strong>A</strong></label></div>',
      '<button type="button" id="reset-scale" aria-label="重置缩放">↺</button>');
  const slider=byId("scale");
  const choices = [...colors];
  if (hex(system.accent)) choices.unshift("system");
  for (const c of choices) {
    const b=document.createElement("button");
    b.type="button"; b.dataset.key="color"; b.value=c;
    b.setAttribute("aria-label",c==="system"?"系统取色":c);
    b.style.setProperty("--swatch",c==="system"?system.accent:c);
    if (c==="system") {
      b.className="system-swatch";
      b.title="系统取色";
    }
    byId("palette").append(b);
  }
  byId("palette").insertAdjacentHTML("beforeend",'<button type="button" id="custom-color" aria-label="自定义颜色">＋</button>');
  const save=()=>{try {localStorage.setItem(storageKey,JSON.stringify(state));} catch (err) { console.warn("[NFCVault:appearance.save]", err); }};
  function update(key,value) {
    state[key]=value;
    save();refresh();
    if (key==="cardColor" || key==="cardPattern") {
      onDefaultCardAppearanceChange?.(state.cardColor, state.cardPattern);
    }
    onHaptic?.();
  }
  groups.addEventListener("click",e=>{
    const btn=e.target.closest("button[data-key]");
    if (!btn || ["motion","theme"].includes(btn.dataset.key)) return;
    update(btn.dataset.key,btn.value);
  });
  byId("reset-color").onclick=()=>{state.style="vivid"; update("color",colors[0]);};
  byId("reset-card-defaults").onclick=()=>{
    state.cardColor="auto";
    state.cardPattern="none";
    save();refresh();
    onDefaultCardAppearanceChange?.(state.cardColor, state.cardPattern);
    onHaptic?.();
  };
  byId("custom-color").onclick=()=>{
    if (typeof openColorPicker === "function") {
      openColorPicker({
        title: "自定义主题色",
        initialHex: hex(state.color) ? state.color : colors[0],
        previewText: "主题预览",
        presets: colors,
        onConfirm: (picked) => {
          update("color", picked.toLowerCase());
          const editor = byId("custom-editor");
          if (editor) editor.hidden = true;
        },
      });
      return;
    }
    const editor=byId("custom-editor");
    editor.hidden=!editor.hidden;
    if (!editor.hidden) {
      byId("custom-hex").value=hex(state.color)?state.color:colors[0];
      byId("custom-hex").focus();
    }
  };
  byId("default-card-custom-color").onclick=()=>{
    const initial = isHexColor(state.cardColor) ? state.cardColor : (CARD_THEME_META.find(m => m.key === state.cardColor)?.hex || "#1677ff");
    if (typeof openColorPicker === "function") {
      openColorPicker({
        title: "新建卡片默认颜色",
        initialHex: initial,
        previewText: "NFC 卡片",
        onConfirm: (picked) => update("cardColor", picked.toLowerCase()),
      });
    }
  };
  byId("hex-ok").onclick=()=>{
    const field=byId("custom-hex");
    const c="#"+field.value.trim().replace(/^#/,"");
    if (!hex(c)) { field.setCustomValidity("请输入六位十六进制颜色"); field.reportValidity(); return; }
    update("color",c.toLowerCase()); byId("custom-editor").hidden=true;
  };
  byId("custom-hex").oninput=e=>e.target.setCustomValidity("");
  byId("reset-scale").onclick=()=>update("scale",100);
  function preview(value) {
    byId("scale-value").textContent=value+"%";
    byId("scale-preview").style.setProperty("--sample",value/100);
  }
  slider.oninput=()=>preview(+slider.value);
  slider.onchange=()=>update("scale",+slider.value);
  function refresh() {
    const systemDark = system.dark ?? matchMedia("(prefers-color-scheme: dark)").matches;
    const dark = root.dataset.theme === "dark" || (root.dataset.theme === "auto" && systemDark);
    root.dataset.effective = dark ? "dark" : "light";
    const black=dark && state.black==="black";
    const scale=state.size==="system"?clamp(Math.round((system.scale||1)*100)):state.scale;
    const color=hex(state.color)?state.color:hex(system.accent)?system.accent:colors[0];
    const seed=state.style==="mono"?"#626266":state.style==="soft"?mix(color,"#81818d",.48):color;
    const accent=legible(seed,dark);
    const bg=black?"#000000":mix(dark?"#111113":"#f6f5f7",seed,state.style==="tinted" ? .135 : .052);
    const surface=mix(dark?(black?"#101011":"#212124"):"#fffdfe",seed,state.style==="tinted" ? .07 : .018);
    const well=mix(surface,seed,dark ? .14 : .105);
    const tone=mix(surface,accent,dark ? .19 : .14);
    const text=dark?"#f6f5fa":"#1c1c20";
    const vars={bg,surface,well,text,accent,"accent-soft":tone,"well-focus":dark?(black?"#1d1d21":mix(surface,"#ffffff",.08)):surface,"soft-bg":tone,"soft-fg":accent,"ghost-bg":well,"ghost-fg":text,"cta-bg":accent,"cta-fg":dark?"#141417":"#ffffff","font-sans":fonts[state.font][1],"nav-bg":bg,"dock-bg":surface,"focus-bg":bg,"ring":tone,"on-primary":dark?"#17171a":"#ffffff","preview-color":color};
    for (const [name,value] of Object.entries(vars)) root.style.setProperty("--"+name,value);
    root.style.fontSize=16*scale/100+"px";
    root.style.colorScheme=dark?"dark":"light";
    root.dataset.dock=state.dock;
    root.dataset.defaultCardColor=state.cardColor;
    root.dataset.defaultCardPattern=state.cardPattern;
    delete root.dataset.glass;
    root.classList.remove("filled");
    root.classList.toggle("large-type",scale>115);
    for (const btn of groups.querySelectorAll("button[data-key]")) {
      const key=btn.dataset.key;
      if (key!=="motion" && key!=="theme") btn.setAttribute("aria-pressed",String(state[key]===btn.value));
    }
    const custom=!choices.includes(state.color);
    byId("custom-color").setAttribute("aria-pressed",String(custom));
    byId("custom-color").textContent=custom?"":"＋";
    const cardCustomBtn = byId("default-card-custom-color");
    const cardIsCustomHex = isHexColor(state.cardColor);
    if (cardCustomBtn) {
      cardCustomBtn.classList.toggle("is-custom-active", cardIsCustomHex);
      cardCustomBtn.classList.toggle("is-light", cardIsCustomHex && isLightHex(state.cardColor));
      cardCustomBtn.setAttribute("aria-pressed", String(cardIsCustomHex));
      if (cardIsCustomHex) cardCustomBtn.style.setProperty("--custom-swatch", state.cardColor.toLowerCase());
      else cardCustomBtn.style.removeProperty("--custom-swatch");
    }
    const cardColorLabel = byId("default-card-color-label");
    if (cardColorLabel) {
      cardColorLabel.textContent = state.cardColor === "auto"
        ? "自动轮换"
        : (cardIsCustomHex ? state.cardColor.toUpperCase() : (CARD_THEME_LABELS[state.cardColor] || "自动轮换"));
    }
    const resetCardBtn = byId("reset-card-defaults");
    if (resetCardBtn) resetCardBtn.hidden = state.cardColor === "auto" && state.cardPattern === "none";
    slider.disabled=state.size==="system";
    slider.value=scale;
    byId("reset-scale").hidden=slider.disabled || scale===100;
    preview(scale);
    onEffectiveChange?.(root.dataset.theme||"auto",dark,bg);
  }
  window.refreshAppearance=()=>{readSystem();refresh();};
  document.addEventListener("visibilitychange",()=>{if (!document.hidden) window.refreshAppearance();});
  return {refresh};
}
