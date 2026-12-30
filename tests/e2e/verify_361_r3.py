import os
import functools, http.server, pathlib, threading
from playwright.sync_api import sync_playwright

WEB = pathlib.Path("app/src/main/assets/web").resolve()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}
    def log_message(self, *args):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(QuietHandler, directory=str(WEB)))
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()

results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(f"[{'PASS' if cond else 'FAIL'}] {name}" + (f" ({detail})" if detail else ""))


def new_context_and_open(browser, auto_sync=False):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, has_touch=True)
    page = ctx.new_page()
    page.set_default_timeout(7000)
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda msg: errors.append(f"console.error: {msg.text}") if msg.type == "error" else None)

    init_auto = "true" if auto_sync else "false"
    page.add_init_script(f"""
      window.b64 = v => btoa(String.fromCharCode(209,1,v.length+3,84,2,101,110)+v);
      window.uploadSeq = 0;
      window.mockUploadReturn = null;     // null -> auto-increment, number -> force return
      window.mockUploadThrow = false;
      window.mockDownloadReturn = true;   // boolean
      window.mockDownloadThrow = false;
      window.calls = {{
        dl: 0,
        ul: [],
        saveCfg: [],
        finishWebDav: [],
        openArchive: [],
        finishArchive: [],
        getCards: 0,
        toasts: [],
      }};
      window.db = [
        {{ id: "c_hex", name: "自定义玫红卡", kind: "url", summary: "https://example.com", payloadText: "https://example.com", ndefBase64: b64("https://example.com"), theme: "#e11d48", pattern: "topo", createdAt: 1700000000000 }},
        {{ id: "c_light", name: "浅色自定义卡", kind: "url", summary: "https://example.org", payloadText: "https://example.org", ndefBase64: b64("https://example.org"), theme: "#f5e6a8", pattern: "topo", createdAt: 1699999999000 }},
      ];
      window.NFCVault = new Proxy({{}}, {{ get: (_, k) => (...a) => {{
        if (k === "getCardsJson") {{ window.calls.getCards += 1; return JSON.stringify(window.db); }}
        if (k === "saveCardsJson") {{ window.db = JSON.parse(a[0]); return true; }}
        if (k === "getWebDavConfig") return JSON.stringify({{ url: "https://dav.example.com/vault", username: "u", hasPassword: true, hasPassphrase: true, autoSync: {init_auto} }});
        if (k === "saveWebDavConfig") {{ window.calls.saveCfg.push([a[0], a[1], a[4]]); return true; }}
        if (k === "syncWebDavUploadAsync") {{
          if (window.mockUploadThrow) throw new Error("boom upload");
          if (window.mockUploadReturn !== null) {{ window.calls.ul.push(window.mockUploadReturn); return window.mockUploadReturn; }}
          const id = ++window.uploadSeq;
          window.calls.ul.push(id);
          return id;
        }}
        if (k === "syncWebDavDownloadAsync") {{
          if (window.mockDownloadThrow) throw new Error("boom download");
          window.calls.dl += 1;
          return window.mockDownloadReturn;
        }}
        if (k === "finishWebDavRestore") {{ window.calls.finishWebDav.push([Boolean(a[0]), Number(a[1])]); return true; }}
        if (k === "openArchive") {{ window.calls.openArchive.push([Boolean(a[0]), String(a[1] || "")]); return true; }}
        if (k === "finishArchive") {{ window.calls.finishArchive.push(Boolean(a[0])); return true; }}
        if (k === "startScanSession") return true;
        if (k === "setScanMode") return true;
        if (k === "encodeNdef") return b64(a[1] || "ok");
        if (k === "showToast") {{ window.calls.toasts.push([a[0], Boolean(a[1])]); return true; }}
        if (k === "systemAppearance") return JSON.stringify({{ dark: false, scale: 1 }});
        if (["setBackInterceptEnabled","onThemeChanged","triggerHaptic","onAppReady","setKeepScreenOn"].includes(k)) return true;
        return null;
      }}}});
      try {{ localStorage.setItem("nfcvault-layout", "grid"); }} catch {{}}
    """)
    page.goto(f"http://127.0.0.1:{port}/index.html", wait_until="networkidle")
    page.wait_for_timeout(240)
    disc = page.locator("#disclaimer-accept, #disclaimer-ok")
    if disc.count() and disc.first.is_visible():
        disc.first.click()
        page.wait_for_timeout(120)

    # Open Settings -> Backup & Recovery
    page.locator('.dock-btn[data-tab="settings"]').click()
    page.wait_for_timeout(180)
    page.locator('[data-detail="2"]').first.click()
    page.wait_for_timeout(200)
    page.evaluate("""() => {
      const f = document.getElementById('webdav-fold');
      if (f) f.open = true;
      document.getElementById('webdav-url').value = 'https://dav.example.com/vault';
      document.getElementById('webdav-key').value = 'secret123';
    }""")
    return ctx, page, errors


def reset_calls(page):
    page.evaluate("""() => {
      window.calls.dl = 0;
      window.calls.ul = [];
      window.calls.saveCfg = [];
      window.calls.finishWebDav = [];
      window.calls.openArchive = [];
      window.calls.finishArchive = [];
      window.calls.getCards = 0;
      window.calls.toasts = [];
    }""")


def close_panel_if_open(page):
    page.evaluate("""() => {
      const p = document.getElementById('vault-panel');
      if (p && p.open) {
        document.getElementById('vault-close').disabled = false;
        document.getElementById('vault-close').click();
      }
    }""")
    page.wait_for_timeout(60)


def controls_state(page):
    return page.evaluate("""() => {
      const ids = ['webdav-download','webdav-upload','webdav-auto','webdav-url','webdav-user','webdav-pass','webdav-key'];
      return Object.fromEntries(ids.map(id => [id, Boolean(document.getElementById(id)?.disabled)]));
    }""")


def edit_first_card_save(page, new_name):
    # Open wallet -> long/context menu or settings back -> card context menu -> edit -> save
    page.evaluate("() => window.__vaultEvents.onBackPressed()")
    page.wait_for_timeout(120)
    page.locator('.dock-btn[data-tab="cards"]').click()
    page.wait_for_timeout(160)
    # Trigger card context menu via real 340ms long-press on first card
    card_loc = page.locator('.wallet-card[data-card-id="c_hex"]')
    box = card_loc.bounding_box()
    cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.wait_for_timeout(420)
    page.mouse.up()
    page.wait_for_timeout(120)
    page.locator('#cmenu-edit').click()
    page.wait_for_timeout(160)
    page.locator('#edit-name').fill(new_name)
    page.locator('#edit-save').click()
    page.wait_for_timeout(180)
    # Back to settings -> backup
    page.locator('.dock-btn[data-tab="settings"]').click()
    page.wait_for_timeout(120)
    page.locator('[data-detail="2"]').first.click()
    page.wait_for_timeout(120)


with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.getenv("CHROMIUM") or None)

    # ============================================================
    # Suite A: New P1 Upload Guard, Config Lock, Reject/Throw, Merge Button UX
    # ============================================================
    ctx, page, errors = new_context_and_open(b, auto_sync=False)

    # N1: Double-click upload emits 1 upload & disables all 7 controls
    reset_calls(page)
    page.evaluate("""() => {
      const up = document.getElementById('webdav-upload');
      up.click();
      up.click();
      up.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }""")
    page.wait_for_timeout(60)
    cs_up = controls_state(page)
    n1 = page.evaluate("() => ({ ul: window.calls.ul, saveCfg: window.calls.saveCfg.length })")
    check("N1: double-click upload sends 1 call & disables all 7 WebDAV controls",
          len(n1["ul"]) == 1 and n1["ul"][0] == 1 and n1["saveCfg"] == 1 and all(cs_up.values()), f"n1={n1} cs={cs_up}")

    # N2: While upload pending, clicking download emits 0 calls
    page.evaluate("() => document.getElementById('webdav-download').click()")
    page.wait_for_timeout(40)
    n2_dl = page.evaluate("() => window.calls.dl")
    check("N2: download blocked while upload pending (0 calls)", n2_dl == 0, f"dl={n2_dl}")

    # N3: While upload pending, config inputs disabled & no second saveCfg
    n3_cfg = page.evaluate("""() => {
      const auto = document.getElementById('webdav-auto');
      const url = document.getElementById('webdav-url');
      return { autoDisabled: auto.disabled, urlDisabled: url.disabled, saveCfgCount: window.calls.saveCfg.length };
    }""")
    check("N3: config controls disabled during upload (saveCfg=1)",
          n3_cfg["autoDisabled"] and n3_cfg["urlDisabled"] and n3_cfg["saveCfgCount"] == 1, str(n3_cfg))

    # Finish upload A (opId=1) -> controls re-enable
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 1, message: '上传完成 1' })")
    page.wait_for_timeout(60)
    cs_free = controls_state(page)
    check("N3b: matching upload opId=1 releases all 7 controls", not any(cs_free.values()), str(cs_free))

    # N4: Start upload B (opId=2) -> duplicate completion for A (opId=1) arrives -> B stays busy, 0 third upload
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-upload').click();
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 1, message: 'stale upload A' });
      document.getElementById('webdav-upload').click();
    }""")
    page.wait_for_timeout(60)
    cs_b = controls_state(page)
    n4 = page.evaluate("() => ({ ul: window.calls.ul, status: document.getElementById('webdav-status').textContent })")
    check("N4: stale upload A completion ignored while B active (0 third call)",
          n4["ul"] == [2] and all(cs_b.values()) and "stale" not in n4["status"], f"n4={n4} cs={cs_b}")
    # Finish B (opId=2)
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 2, message: '上传完成 2' })")
    page.wait_for_timeout(60)
    check("N4b: upload B completion unlocks all 7 controls", not any(controls_state(page).values()))

    # N5: During download pending, all 7 controls disabled & saveCfg only once
    reset_calls(page)
    page.evaluate("() => document.getElementById('webdav-download').click()")
    page.wait_for_timeout(60)
    cs_dl = controls_state(page)
    n5 = page.evaluate("() => ({ dl: window.calls.dl, saveCfg: window.calls.saveCfg.length })")
    check("N5: download pending disables all 7 controls (saveCfg=1)",
          n5["dl"] == 1 and n5["saveCfg"] == 1 and all(cs_dl.values()), f"n5={n5} cs={cs_dl}")

    # N6: Merge button UX: Confirm -> disabled '合并中…' + dismiss becomes '关闭' -> click '关闭' keeps restoring until merge finishes
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 1, preview: true, add: 1, skip: 0, names: ['MergeMe'] })")
    page.wait_for_timeout(60)
    page.locator('#vault-body button:has-text("确认合并")').click()
    page.wait_for_timeout(60)
    n6_mid = page.evaluate("""() => {
      const btns = [...document.querySelectorAll('#vault-body button')];
      return btns.map(b => ({ text: b.textContent, disabled: b.disabled }));
    }""")
    page.locator('#vault-body button:has-text("关闭")').click()
    page.wait_for_timeout(60)
    n6_closed = page.evaluate("""() => ({
      open: document.getElementById('vault-panel').open,
      finishWebDav: window.calls.finishWebDav,
      upDisabled: document.getElementById('webdav-upload').disabled,
      dlDisabled: document.getElementById('webdav-download').disabled,
    })""")
    check("N6: confirm changes button to disabled '合并中…' and dismiss to '关闭' without cancelling",
          n6_mid == [{"text": "合并中…", "disabled": True}, {"text": "关闭", "disabled": False}]
          and (not n6_closed["open"]) and n6_closed["finishWebDav"] == [[True, 1]]
          and n6_closed["upDisabled"] and n6_closed["dlDisabled"], f"mid={n6_mid} closed={n6_closed}")
    # Merge finishes -> unlocks
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 1, merged: 1, message: '已合并 1 张' })")
    page.wait_for_timeout(60)
    check("N6b: merge completion releases all 7 controls", not any(controls_state(page).values()))

    # N7: Stale download receipt while NOT restoring is ignored (no status overwrite / toast)
    reset_calls(page)
    st_before = page.evaluate("() => document.getElementById('webdav-status').textContent")
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: false, opType: 'download', opId: 1, message: 'LATE_ERR_NOISE' })")
    page.wait_for_timeout(60)
    n7 = page.evaluate("() => ({ status: document.getElementById('webdav-status').textContent, toasts: window.calls.toasts })")
    check("N7: stale download receipt ignored when not restoring",
          n7["status"] == st_before and len(n7["toasts"]) == 0, str(n7))

    # N8: Upload rejected (returns 0) & Upload throws -> stays unlocked + error status + toast
    reset_calls(page)
    page.evaluate("() => { window.mockUploadReturn = 0; document.getElementById('webdav-upload').click(); }")
    page.wait_for_timeout(60)
    n8a = page.evaluate("() => ({ status: document.getElementById('webdav-status').textContent, toasts: window.calls.toasts, busy: document.getElementById('webdav-upload').disabled })")
    page.evaluate("() => { window.mockUploadReturn = null; window.mockUploadThrow = true; document.getElementById('webdav-upload').click(); window.mockUploadThrow = false; }")
    page.wait_for_timeout(60)
    n8b = page.evaluate("() => ({ status: document.getElementById('webdav-status').textContent, toasts: window.calls.toasts, busy: document.getElementById('webdav-upload').disabled })")
    check("N8: upload queue reject (0) & throw unlock UI with error status and toast",
          n8a["status"] == "上传未启动，请重试" and (not n8a["busy"]) and len(n8a["toasts"]) == 1 and n8a["toasts"][0][1] is True
          and n8b["status"] == "上传未启动，请重试" and (not n8b["busy"]) and len(n8b["toasts"]) == 2 and n8b["toasts"][1][1] is True,
          f"a={n8a} b={n8b}")

    # N9: Download rejected (returns false) & Download throws -> unlocks + error status + toast
    reset_calls(page)
    page.evaluate("() => { window.mockDownloadReturn = false; document.getElementById('webdav-download').click(); }")
    page.wait_for_timeout(60)
    n9a = page.evaluate("() => ({ status: document.getElementById('webdav-status').textContent, toasts: window.calls.toasts, busy: document.getElementById('webdav-download').disabled })")
    page.evaluate("() => { window.mockDownloadReturn = true; window.mockDownloadThrow = true; document.getElementById('webdav-download').click(); window.mockDownloadThrow = false; }")
    page.wait_for_timeout(60)
    n9b = page.evaluate("() => ({ status: document.getElementById('webdav-status').textContent, toasts: window.calls.toasts, busy: document.getElementById('webdav-download').disabled })")
    check("N9: download queue reject (false) & throw unlock UI with error status and toast",
          n9a["status"] == "下载未启动，请重试" and (not n9a["busy"]) and len(n9a["toasts"]) == 1 and n9a["toasts"][0][1] is True
          and n9b["status"] == "下载未启动，请重试" and (not n9b["busy"]) and len(n9b["toasts"]) == 2 and n9b["toasts"][1][1] is True,
          f"a={n9a} b={n9b}")

    # ============================================================
    # Suite B: Shared #vault-panel 5 Interleaving Scenarios + Cancel/Dup/Normal
    # ============================================================
    # S1: Local password dialog open, cloud download fails
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      document.getElementById('import-vault').click();
      document.querySelector('#vault-body input[type="password"]').value = 'secret1234';
      window.__vaultEvents.onWebDavResult({ ok: false, opType: 'download', opId: 2, message: '网络超时' });
    }""")
    page.wait_for_timeout(60)
    s1 = page.evaluate("() => ({ open: document.getElementById('vault-panel').open, pw: document.querySelector('#vault-body input[type=\"password\"]')?.value || '', busy: document.getElementById('webdav-download').disabled })")
    check("S1: cloud failure preserves open local password dialog & input", s1["open"] and s1["pw"] == "secret1234" and (not s1["busy"]), str(s1))
    close_panel_if_open(page)

    # S2: Local password dialog open, cloud preview arrives
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      document.getElementById('import-vault').click();
      document.querySelector('#vault-body input[type="password"]').value = 'secret5678';
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 3, preview: true, add: 1, skip: 0, names: ['A'] });
    }""")
    page.wait_for_timeout(60)
    s2 = page.evaluate("() => ({ open: document.getElementById('vault-panel').open, pw: document.querySelector('#vault-body input[type=\"password\"]')?.value || '', fw: window.calls.finishWebDav, busy: document.getElementById('webdav-download').disabled })")
    check("S2: cloud preview preserves local dialog & cancels opId=3 once", s2["open"] and s2["pw"] == "secret5678" and s2["fw"] == [[False, 3]] and (not s2["busy"]), str(s2))
    close_panel_if_open(page)

    # S3: Local waiting -> cloud preview -> local preview -> close
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      document.getElementById('import-vault').click();
      document.querySelector('#vault-body input[type="password"]').value = 'archivepw99';
      document.querySelector('#vault-body button[type="submit"]').click();
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 4, preview: true, add: 1, skip: 0, names: ['C4'] });
      window.__vaultEvents.onArchive({ add: 1, skip: 0, names: ['LocalCard4'] });
    }""")
    page.wait_for_timeout(60)
    page.locator('#vault-body button:has-text("取消")').click()
    page.wait_for_timeout(60)
    s3 = page.evaluate("() => ({ open: document.getElementById('vault-panel').open, fw: window.calls.finishWebDav, fa: window.calls.finishArchive, busy: document.getElementById('webdav-download').disabled })")
    check("S3: local wait -> cloud preview -> local preview -> close cancels each once", (not s3["open"]) and s3["fw"] == [[False, 4]] and s3["fa"] == [False] and (not s3["busy"]), str(s3))

    # S4: Local preview open + cloud failure
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      window.__vaultEvents.onArchive({ add: 1, skip: 0, names: ['LocalKeep'] });
      window.__vaultEvents.onWebDavResult({ ok: false, opType: 'download', opId: 5, message: '云端失败' });
    }""")
    page.wait_for_timeout(60)
    s4 = page.evaluate("() => ({ open: document.getElementById('vault-panel').open, body: document.getElementById('vault-body').textContent, fa: window.calls.finishArchive.length, busy: document.getElementById('webdav-download').disabled })")
    check("S4: cloud failure keeps local preview & 0 local cancels", s4["open"] and "LocalKeep" in s4["body"] and s4["fa"] == 0 and (not s4["busy"]), str(s4))
    close_panel_if_open(page)

    # S5: Cloud confirmed merge + close -> local input -> merge completes
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 6, preview: true, add: 1, skip: 0, names: ['CloudNew'] });
    }""")
    page.wait_for_timeout(50)
    page.locator('#vault-body button:has-text("确认合并")').click()
    page.wait_for_timeout(50)
    page.locator('#vault-body button:has-text("关闭")').click()
    page.wait_for_timeout(50)
    page.evaluate("""() => {
      document.getElementById('import-vault').click();
      document.querySelector('#vault-body input[type="password"]').value = 'keepme9999';
      window.db = [...window.db, { id: 'c_cloud_new', name: 'CloudNew', kind: 'text', summary: 'hi', payloadText: 'hi', ndefBase64: b64('hi'), theme: 'slate', pattern: 'none', createdAt: 1700000001000 }];
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 6, merged: 1, message: '已恢复 1 张' });
    }""")
    page.wait_for_timeout(60)
    s5 = page.evaluate("() => ({ open: document.getElementById('vault-panel').open, pw: document.querySelector('#vault-body input[type=\"password\"]')?.value || '', gc: window.calls.getCards, hasNew: document.body.textContent.includes('CloudNew'), busy: document.getElementById('webdav-upload').disabled })")
    check("S5: late cloud merge reloads cards & preserves local input", s5["open"] and s5["pw"] == "keepme9999" and s5["gc"] >= 1 and s5["hasNew"] and (not s5["busy"]), str(s5))
    close_panel_if_open(page)

    # S6: Cancel status + duplicate preview DOM identity + late cancel A doesn't unlock B
    reset_calls(page)
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 7, preview: true, add: 1, skip: 0, names: ['Dup'] });
      const btn = [...document.querySelectorAll('#vault-body button')].find(b => b.textContent === '确认合并');
      btn.focus();
      window.__btnRef = btn;
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 7, preview: true, add: 1, skip: 0, names: ['Dup2'] });
    }""")
    page.wait_for_timeout(50)
    dup_ok = page.evaluate("() => { const btn = [...document.querySelectorAll('#vault-body button')].find(b => b.textContent === '确认合并'); return btn === window.__btnRef && document.activeElement === btn && !document.getElementById('vault-body').textContent.includes('Dup2'); }")
    page.locator('#vault-body button:has-text("取消")').click()
    page.wait_for_timeout(50)
    cancel_status = page.evaluate("() => document.getElementById('webdav-status').textContent")
    page.evaluate("""() => {
      document.getElementById('webdav-download').click();
      window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 7, cancelled: true, message: 'late A' });
    }""")
    page.wait_for_timeout(50)
    still_busy = page.evaluate("() => document.getElementById('webdav-download').disabled && document.getElementById('webdav-upload').disabled")
    page.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'download', opId: 8, preview: true, add: 1, skip: 0, names: ['B8'] })")
    page.wait_for_timeout(50)
    page.locator('#vault-body button:has-text("取消")').click()
    page.wait_for_timeout(50)
    check("S6: dup preview keeps btn/focus, cancel sets 已取消云端恢复, late A doesn't unlock B",
          dup_ok and cancel_status == "已取消云端恢复" and still_busy, f"dup={dup_ok} st={cancel_status!r} busy={still_busy}")

    # ============================================================
    # Suite C: Color Picker real text-insertion (maxlength=64 check!)
    # ============================================================
    page.evaluate("() => window.__vaultEvents.onBackPressed()")
    page.wait_for_timeout(150)
    page.locator('[data-detail="0"]').first.click()
    page.wait_for_timeout(180)
    page.locator('#custom-color').click()
    page.wait_for_timeout(140)
    init_color = page.evaluate("() => JSON.parse(localStorage.getItem('vault-look-v1') || '{}').color || ''")

    def insert_and_confirm(text):
        inp = page.locator('#color-picker-hex')
        inp.click()
        inp.press("ControlOrMeta+a")
        inp.press("Backspace")
        page.keyboard.insert_text(text)
        page.wait_for_timeout(40)
        page.locator('#color-picker-confirm').click()
        page.wait_for_timeout(50)
        return page.evaluate("""() => ({
          open: document.getElementById('color-picker-dialog').open,
          val: document.getElementById('color-picker-hex').value,
          errVisible: !document.getElementById('color-picker-error').hidden,
          saved: JSON.parse(localStorage.getItem('vault-look-v1') || '{}').color || '',
        })""")

    overlong_res = {}
    for sample in ("#11223344", "#1234567", "11223344", "12G34AB", "", "#"):
        overlong_res[sample] = insert_and_confirm(sample)
    check("C1: insert_text rejects #11223344/#1234567/11223344/12G34AB/empty/# without truncation",
          all(v["open"] and v["errVisible"] and v["val"] == k and v["saved"] == init_color for k, v in overlong_res.items()),
          str(overlong_res))

    abc_res = insert_and_confirm("ABC")
    page.locator('#custom-color').click()
    page.wait_for_timeout(100)
    hex6_res = insert_and_confirm("#abcdef")
    check("C2: insert_text accepts ABC -> #aabbcc and #abcdef -> #abcdef",
          (not abc_res["open"]) and abc_res["saved"] == "#aabbcc" and (not hex6_res["open"]) and hex6_res["saved"] == "#abcdef",
          f"abc={abc_res} hex6={hex6_res}")

    expected_markers = (
        "WebDAV upload not queued",
        "boom upload",
        "WebDAV download not queued",
        "boom download",
    )
    unexpected = [e for e in errors if not any(m in e for m in expected_markers)]
    check("Zero pageerror / unexpected console.error in Suite A/B/C",
          len(unexpected) == 0 and len(errors) == 4, f"total={len(errors)} unexpected={unexpected}")
    ctx.close()

    # ============================================================
    # Suite D: 3 Follow-up Auto-Upload (uploadAgain) Timing Tests
    # ============================================================
    # D1: autoSync=true, edit card during upload -> 1 follow-up upload after ~3s
    ctx_d1, p_d1, err_d1 = new_context_and_open(b, auto_sync=True)
    reset_calls(p_d1)
    p_d1.evaluate("() => document.getElementById('webdav-upload').click()")
    p_d1.wait_for_timeout(60)
    edit_first_card_save(p_d1, "改名触发补传1")
    p_d1.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 1, message: 'done 1' })")
    p_d1.wait_for_timeout(1000)
    ul_mid = p_d1.evaluate("() => window.calls.ul")
    p_d1.wait_for_timeout(2500)
    ul_end = p_d1.evaluate("() => window.calls.ul")
    check("D1: autoSync=true + edit during upload schedules 1 follow-up after 3s debounce",
          ul_mid == [1] and ul_end == [1, 2] and len(err_d1) == 0, f"mid={ul_mid} end={ul_end} err={err_d1}")
    ctx_d1.close()

    # D2: autoSync=false, edit card during upload -> 0 follow-up uploads
    ctx_d2, p_d2, err_d2 = new_context_and_open(b, auto_sync=False)
    reset_calls(p_d2)
    p_d2.evaluate("() => document.getElementById('webdav-upload').click()")
    p_d2.wait_for_timeout(60)
    edit_first_card_save(p_d2, "关闭自动不补传")
    p_d2.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 1, message: 'done 1' })")
    p_d2.wait_for_timeout(3400)
    ul_d2 = p_d2.evaluate("() => window.calls.ul")
    check("D2: autoSync=false + edit during upload sends 0 follow-up uploads",
          ul_d2 == [1] and len(err_d2) == 0, f"ul={ul_d2} err={err_d2}")
    ctx_d2.close()

    # D3: autoSync=true, edit during upload A -> A finishes -> manual upload B cancels timer -> B finishes -> 0 redundant upload
    ctx_d3, p_d3, err_d3 = new_context_and_open(b, auto_sync=True)
    reset_calls(p_d3)
    p_d3.evaluate("() => document.getElementById('webdav-upload').click()")
    p_d3.wait_for_timeout(60)
    edit_first_card_save(p_d3, "手动取消补传")
    p_d3.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 1, message: 'done 1' })")
    p_d3.wait_for_timeout(400)
    p_d3.evaluate("() => document.getElementById('webdav-upload').click()")
    p_d3.wait_for_timeout(80)
    p_d3.evaluate("() => window.__vaultEvents.onWebDavResult({ ok: true, opType: 'upload', opId: 2, message: 'done 2' })")
    p_d3.wait_for_timeout(3400)
    ul_d3 = p_d3.evaluate("() => window.calls.ul")
    check("D3: manual upload before debounce cancels queued follow-up (no 3rd upload)",
          ul_d3 == [1, 2] and len(err_d3) == 0, f"ul={ul_d3} err={err_d3}")
    ctx_d3.close()

    b.close()

srv.shutdown()
failed = [r for r in results if not r[1]]
print(f"\nTOTAL: {len(results)-len(failed)}/{len(results)} passed")
raise SystemExit(1 if failed else 0)
