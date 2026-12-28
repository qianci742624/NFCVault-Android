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

  var color = isHex(look.color) ? look.color : (isHex(sys.accent) ? sys.accent : colors[0]);
  var seed = look.style === "mono" ? "#626266" : (look.style === "soft" ? mix(color, "#81818d", 0.48) : color);
  var bg = black ? "#000000" : mix(dark ? "#111113" : "#f6f5f7", seed, look.style === "tinted" ? 0.135 : 0.052);
  var surface = mix(dark ? (black ? "#101011" : "#212124") : "#fffdfe", seed, look.style === "tinted" ? 0.07 : 0.018);
  var text = dark ? "#f6f5fa" : "#1c1c20";

  root.setAttribute("data-theme", themeMode);
  root.dataset.effective = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light";
  root.style.setProperty("--bg", bg);
  root.style.setProperty("--nav-bg", bg);
  root.style.setProperty("--focus-bg", bg);
  root.style.setProperty("--surface", surface);
  root.style.setProperty("--dock-bg", surface);
  root.style.setProperty("--text", text);
})();
