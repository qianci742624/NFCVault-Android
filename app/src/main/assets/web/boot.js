(function () {
  var root = document.documentElement;
  var firstBootError = "";

  function revealBootError(msg) {
    if (!firstBootError && msg) firstBootError = String(msg);
    root.classList.remove("is-booting");
    try {
      if (window.NFCVault && typeof window.NFCVault.onAppReady === "function") {
        window.NFCVault.onAppReady();
      }
    } catch (e) { console.warn("[NFCVault:boot.ready]", e); }

    var paint = function () {
      var tip = document.getElementById("wallet-tip");
      if (tip && firstBootError) {
        tip.hidden = false;
        tip.textContent = "启动异常（已降级恢复界面）：" + firstBootError;
      }
    };
    if (document.getElementById("wallet-tip")) {
      paint();
    } else if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", paint, { once: true });
    }
  }

  window.addEventListener("error", function (ev) {
    var detail = (ev && ev.message) || (ev && ev.error && ev.error.message) || "脚本加载或运行失败";
    if (ev && ev.filename) {
      var file = String(ev.filename).split("/").pop();
      detail = file + (ev.lineno ? ":" + ev.lineno : "") + " " + detail;
    }
    console.error("[NFCVault:globalError]", detail, ev && ev.error);
    if (root.classList.contains("is-booting")) {
      revealBootError(detail);
    }
  });

  window.addEventListener("unhandledrejection", function (ev) {
    var reason = ev && ev.reason;
    var detail = (reason && reason.message) ? reason.message : String(reason || "未处理的异步异常");
    console.error("[NFCVault:unhandledRejection]", detail, reason);
    if (root.classList.contains("is-booting")) {
      revealBootError(detail);
    }
  });
  var colors = ["#4d608c", "#ec4946", "#087ff1", "#c530dd", "#f92a60", "#fc8e27", "#ffcc12", "#31bf5c", "#8d8e93"];
  var isHex = function (v) { return /^#[0-9a-f]{6}$/i.test(v || ""); };
  var mix = function (a, b, t) {
    var out = "#";
    for (var i = 1; i <= 5; i += 2) {
      var av = parseInt(a.slice(i, i + 2), 16);
      var bv = parseInt(b.slice(i, i + 2), 16);
      out += Math.round(av * (1 - t) + bv * t).toString(16).padStart(2, "0");
    }
    return out;
  };

  var themeMode = "auto";
  try {
    var t = localStorage.getItem("nfcvault-theme");
    if (t === "light" || t === "dark" || t === "auto") themeMode = t;
  } catch (e) { console.warn("[NFCVault:boot]", e); }

  var look = { black: "normal", color: colors[0], style: "vivid" };
  try {
    var rawLook = localStorage.getItem("vault-look-v1");
    if (rawLook) {
      var parsed = JSON.parse(rawLook);
      if (parsed && typeof parsed === "object") {
        if (parsed.black === "black") look.black = "black";
        if (typeof parsed.color === "string") look.color = parsed.color;
        if (typeof parsed.style === "string") look.style = parsed.style;
      }
    }
  } catch (e) { console.warn("[NFCVault:boot]", e); }

  var sys = {};
  try {
    if (window.NFCVault && typeof window.NFCVault.systemAppearance === "function") {
      sys = JSON.parse(window.NFCVault.systemAppearance() || "{}");
    }
  } catch (e) { console.warn("[NFCVault:boot]", e); }

  var sysDark = typeof sys.dark === "boolean"
    ? sys.dark
    : (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  var dark = themeMode === "dark" || (themeMode === "auto" && sysDark);
  var black = dark && look.black === "black";

  var luminance = function (c) {
    var vals = [1, 3, 5].map(function (i) {
      var x = parseInt(c.slice(i, i + 2), 16) / 255;
      return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * vals[0] + 0.7152 * vals[1] + 0.0722 * vals[2];
  };
  var legible = function (c, isDark) {
    for (var i = 0; i < 30 && (isDark ? luminance(c) < 0.37 : luminance(c) > 0.143); i++) {
      c = mix(c, isDark ? "#ffffff" : "#000000", 0.08);
    }
    return c;
  };

  var color = isHex(look.color) ? look.color : (isHex(sys.accent) ? sys.accent : colors[0]);
  var seed = look.style === "mono" ? "#626266" : (look.style === "soft" ? mix(color, "#81818d", 0.48) : color);
  var accent = legible(seed, dark);
  var bg = black ? "#000000" : mix(dark ? "#111113" : "#f6f5f7", seed, look.style === "tinted" ? 0.135 : 0.052);
  var surface = mix(dark ? (black ? "#101011" : "#212124") : "#fffdfe", seed, look.style === "tinted" ? 0.07 : 0.018);
  var well = mix(surface, seed, dark ? 0.14 : 0.105);
  var tone = mix(surface, accent, dark ? 0.19 : 0.14);
  var text = dark ? "#f6f5fa" : "#1c1c20";

  root.setAttribute("data-theme", themeMode);
  root.dataset.effective = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light";
  root.style.setProperty("--bg", bg);
  root.style.setProperty("--nav-bg", bg);
  root.style.setProperty("--focus-bg", bg);
  root.style.setProperty("--surface", surface);
  root.style.setProperty("--dock-bg", surface);
  root.style.setProperty("--well", well);
  root.style.setProperty("--well-focus", dark ? (black ? "#1d1d21" : mix(surface, "#ffffff", 0.08)) : surface);
  root.style.setProperty("--text", text);
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-soft", tone);
  root.style.setProperty("--soft-bg", tone);
  root.style.setProperty("--soft-fg", accent);
  root.style.setProperty("--ghost-bg", well);
  root.style.setProperty("--ghost-fg", text);
  root.style.setProperty("--cta-bg", accent);
  root.style.setProperty("--cta-fg", dark ? "#141417" : "#ffffff");
  root.style.setProperty("--ring", tone);
  root.style.setProperty("--on-primary", dark ? "#17171a" : "#ffffff");
  root.style.setProperty("--preview-color", color);
})();
