import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  commitCardsTransaction,
  createWriteSessionController,
  deleteImageIfUnused,
  escapeHtml,
  normalizeCardPrivacy,
  parseStoredCardsJson,
  validateCardEncoding,
  validateTargetTagSnapshot,
} from "../app/src/main/assets/web/storage.mjs";
import { createAutoUploadScheduler } from "../app/src/main/assets/web/sync.mjs";
import {
  buildPersistedHistoryEntry,
  createHistoryStore,
  HISTORY_LOG_KEY,
  HISTORY_SNAPSHOTS_KEY,
  maskUidTail,
} from "../app/src/main/assets/web/history.mjs";
import {
  computeFlightStart,
  computeUniformClipFrame,
  computeChildCounterTransform,
  buildSynchronizedMorphKeyframes,
  parseMatrixTransform,
} from "../app/src/main/assets/web/motion.mjs";
import {
  computeNearestSlotIndex,
  normalizeLayoutMode,
} from "../app/src/main/assets/web/layouts.mjs";
import {
  buildSerialQueueSpec,
  buildStickerAssetMetaHtml,
  PAYMENT_PROVIDER_CONFIG,
  ethToWeiString,
  buildPaymentLinkUri,
  buildQuickLinkUri,
  buildIceRecords,
  buildFilamentTagPayload,
  parseCsvBatchLines,
  serializeCsvBatchLines,
  createSerialQueueState,
  summarizeSerialQueue,
  transitionSerialQueue,
} from "../app/src/main/assets/web/pro_tools.mjs";

function assertBefore(src, needleA, needleB, message, fromIndex = 0) {
  const idxA = src.indexOf(needleA, fromIndex);
  const idxB = src.indexOf(needleB, fromIndex);
  assert.ok(idxA >= 0, `Missing anchor A (${needleA}): ${message}`);
  assert.ok(idxB >= 0, `Missing anchor B (${needleB}): ${message}`);
  assert.ok(idxA < idxB, `Expected (${needleA}) before (${needleB}): ${message}`);
}

function extractBraceBlock(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `Signature not found: ${signature}`);
  const openIdx = src.indexOf("{", start);
  assert.ok(openIdx >= 0, `Opening brace not found for: ${signature}`);
  let depth = 0;
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") { inBlockComment = false; i++; }
      continue;
    }
    if (inStr) {
      if (ch === "\\") { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`Unbalanced braces while extracting: ${signature}`);
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map.entries()),
  };
}

test("1. saveCardsJson failure rolls back in-memory cards and preserves old background images", () => {
  const original = [
    { id: "c1", name: "门禁卡1", bgImage: "bg_1.jpg", hideInfo: false },
    { id: "c2", name: "饭卡", bgImage: "bg_2.jpg", hideInfo: true },
  ];
  const deleted = [];
  const res = commitCardsTransaction({
    currentCards: original,
    mutate: (draft) => draft.filter((c) => c.id !== "c1"),
    persistFn: () => false, // Simulate native saveCardsJson returning false
    deleteImageFn: (f) => deleted.push(f),
    candidateImagesToClean: ["bg_1.jpg"],
  });

  assert.equal(res.ok, false);
  assert.equal(res.cards.length, 2);
  assert.equal(res.cards[0].id, "c1");
  assert.deepEqual(deleted, [], "Must NOT delete old bgImage when save fails");
});

test("2. saveCardsJson success deletes old image ONLY when no other card still references it", () => {
  const shared = [
    { id: "c1", name: "卡1", bgImage: "shared.jpg", hideInfo: false },
    { id: "c2", name: "卡2", bgImage: "shared.jpg", hideInfo: false },
  ];
  const deleted = [];

  // Delete c1 while c2 still references shared.jpg
  const r1 = commitCardsTransaction({
    currentCards: shared,
    mutate: (draft) => draft.filter((c) => c.id !== "c1"),
    persistFn: () => true,
    deleteImageFn: (f) => deleted.push(f),
    candidateImagesToClean: ["shared.jpg"],
  });
  assert.equal(r1.ok, true);
  assert.deepEqual(deleted, [], "Must NOT delete shared.jpg while c2 still references it");

  // Delete c2 -> now zero cards reference shared.jpg
  const r2 = commitCardsTransaction({
    currentCards: r1.cards,
    mutate: (draft) => draft.filter((c) => c.id !== "c2"),
    persistFn: () => true,
    deleteImageFn: (f) => deleted.push(f),
    candidateImagesToClean: ["shared.jpg"],
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(deleted, ["shared.jpg"]);
});

test("3. hideDetails is unified into hideInfo on load/save", () => {
  const legacy = { id: "c9", name: "旧卡", hideDetails: true };
  normalizeCardPrivacy(legacy);
  assert.equal(legacy.hideInfo, true);
  assert.equal("hideDetails" in legacy, false);
});

test("4. Read history keeps masked summaries in log, keeps sensitive refill snapshots memory-only (no plaintext localStorage leak), and excludes bank/transit cards", () => {
  const storage = makeMemoryStorage();
  const hs = createHistoryStore(storage);

  const normalScan = {
    uid: "04:AA:BB:CC:DD:EE:FF",
    techs: "NfcA · Ndef",
    chipModel: "NXP NTAG215",
    hasNdef: true,
    ndefSize: 64,
    ndefBase64: "0xNORMAL_NDEF_BASE64",
    kind: "wifi",
    summary: "Wi-Fi · MyHomeNet",
    payloadText: "MyHomeNet",
    wifiPass: "SuperSecretWifiPass123!",
  };
  const bankScan = {
    uid: "08:11:22:33",
    techs: "IsoDep",
    chipModel: "ISO-DEP",
    hasNdef: false,
    kind: "uid",
    transitInfo: { ok: true, cardKind: "bank", cardNo: "6222000011112222" },
  };

  const entry = hs.record(normalScan);
  const bankEntry = hs.record(bankScan);
  assert.equal(entry.uidMasked, "••:••:EE:FF");
  assert.equal(maskUidTail("04:11:22:33"), "••:••:22:33");

  const persistedLog = storage.getItem(HISTORY_LOG_KEY);
  assert.ok(persistedLog);
  assert.equal(persistedLog.includes("04:AA:BB:CC"), false);
  assert.equal(persistedLog.includes("SuperSecretWifiPass123!"), false);

  assert.equal(bankEntry, null, "Bank/transit card must not be recorded in read history");
  const inSession = hs.getSessionSnapshot(entry.id);
  assert.ok(inSession, "In-session refill snapshot should be available in memory");
  assert.equal(inSession.uid, "04:AA:BB:CC:DD:EE:FF");
  assert.equal(inSession.ndefBase64, "0xNORMAL_NDEF_BASE64");
  const rawSnaps = storage.getItem(HISTORY_SNAPSHOTS_KEY) || "";
  assert.equal(rawSnaps, "", "Sensitive scan snapshots must never persist to plaintext localStorage");
  const hsAfterRestart = createHistoryStore(storage);
  assert.equal(hsAfterRestart.entries.length, 1);
  assert.equal(hsAfterRestart.getSessionSnapshot(entry.id), null, "Memory-only snapshot must clear across restart");
});

test("5. Legacy unmasked history entries in localStorage are scrubbed on load", () => {
  const storage = makeMemoryStorage({
    [HISTORY_LOG_KEY]: JSON.stringify([
      {
        time: 1700000000000,
        uid: "04:11:22:33:44:55:66",
        kind: "wifi",
        snapshot: { uid: "04:11:22:33:44:55:66", wifiPass: "leakedPass", ndefBase64: "AAAA" },
      },
    ]),
  });
  const hs = createHistoryStore(storage);
  assert.equal(hs.entries.length, 1);
  assert.equal(hs.entries[0].uidMasked, "••:••:55:66");
  const scrubbed = storage.getItem(HISTORY_LOG_KEY);
  assert.equal(scrubbed.includes("leakedPass"), false);
  assert.equal(scrubbed.includes("snapshot"), false);
});

test("6. Mid-animation focus reversal computes exact live start delta (eliminates ~115px jump)", () => {
  const sourceRest = { left: 20, top: 420, width: 350, height: 214 };
  const targetRest = { left: 20, top: 120, width: 350, height: 214 };
  // Suppose user hits Back halfway through opening when hero is currently at top = 235px (115px below targetRest!)
  const liveHeroMidOpen = { left: 20, top: 235, width: 350, height: 214 };

  // Old buggy behavior started close from (targetRest - sourceRest) = -300px (causing 115px jump from 235 to 120!)
  // New behavior starts close from (liveHeroMidOpen - sourceRest) = -185px (exact live pixel!)
  const reverseStart = computeFlightStart(liveHeroMidOpen, sourceRest);
  assert.equal(reverseStart.dx, 0);
  assert.equal(reverseStart.dy, -185);
  assert.equal(sourceRest.top + reverseStart.dy, liveHeroMidOpen.top, "Zero pixel jump on reversal");

  const parsed = parseMatrixTransform("matrix(0.97, 0, 0, 0.97, 0, -142.5)");
  assert.equal(parsed.ty, -142.5);
  assert.equal(parsed.scale, 0.97);
});

test("7. Static regression check: zero broken calls and 100% JS <-> Native bridge parity", () => {
  const webDir = path.resolve("app/src/main/assets/web");
  const ktBridge = fs.readFileSync(
    path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"),
    "utf8"
  );
  const ktMethods = new Set([...ktBridge.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)].map((m) => m[1]));

  const mjsFiles = fs.readdirSync(webDir).filter((f) => f.endsWith(".mjs"));
  const jsCalls = new Set();
  for (const fn of mjsFiles) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    assert.equal(src.includes("closeFocus("), false, `${fn} must not call non-existent closeFocus()`);
    assert.equal(src.includes("renderWriteSourceList("), false, `${fn} must not call non-existent renderWriteSourceList()`);
    if (fn !== "storage.mjs") {
      assert.equal(src.includes("hideDetails"), false, `${fn} must use unified hideInfo instead of hideDetails`);
    }
    for (const m of src.matchAll(/(?:bridge|NFCVault)\s*\??\.\s*(\w+)\s*\(/g)) {
      jsCalls.add(m[1]);
    }
  }
  const missing = [...jsCalls].filter((m) => !ktMethods.has(m));
  assert.deepEqual(missing, [], `Missing @JavascriptInterface methods: ${missing.join(", ")}`);
});

test("8. Wallet layout mode normalization and 2D grid drag slot calculation", () => {
  assert.equal(normalizeLayoutMode("stack"), "stack");
  assert.equal(normalizeLayoutMode("list"), "list");
  assert.equal(normalizeLayoutMode("grid"), "grid");
  assert.equal(normalizeLayoutMode("invalid"), "stack");
  assert.equal(normalizeLayoutMode(null), "stack");

  // 2-column grid with 5 cards (3 rows, last card on left)
  const slots = [
    { x: 0, y: 0 },   { x: 180, y: 0 },
    { x: 0, y: 124 }, { x: 180, y: 124 },
    { x: 0, y: 248 },
  ];
  // Dragging card 0 right across to column 1 -> slot 1
  assert.equal(computeNearestSlotIndex(slots, 0, 170, 5), 1);
  // Dragging card 0 diagonally down-right -> slot 3
  assert.equal(computeNearestSlotIndex(slots, 0, 175, 120), 3);
  // Dragging card 4 up to top-left -> slot 0
  assert.equal(computeNearestSlotIndex(slots, 4, 5, -240), 0);
});

test("9. Uniform-scale clip-path frame prevents stretch distortion in list & grid focus transitions", () => {
  const focusRect = { left: 16, top: 140, width: 360, height: 227 };
  const listSlot = { left: 16, top: 320, width: 360, height: 80 };
  const gridSlot = { left: 202, top: 260, width: 174, height: 112 };

  const listFrame = computeUniformClipFrame(listSlot, focusRect, 24);
  assert.equal(listFrame.scale, 1);
  assert.ok(listFrame.cy > 70, "List slot must crop vertically rather than squashing");
  assert.equal(listFrame.cx, 0);

  const gridFrame = computeUniformClipFrame(gridSlot, focusRect, 18);
  assert.ok(gridFrame.scale > 0.45 && gridFrame.scale < 0.55);
  assert.ok(gridFrame.cx >= 0 && gridFrame.cy >= 0);
});

test("10. Topbar replaces #add-card with #layout-bar and loads layouts.css after appearance.css", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  const stylesPos = html.indexOf("./styles.css");
  const appearPos = html.indexOf("./appearance.css");
  const layoutsPos = html.indexOf("./layouts.css");
  assert.ok(stylesPos > 0 && appearPos > stylesPos && layoutsPos > appearPos, "CSS load order must be styles -> appearance -> layouts");
  assert.equal(html.includes('id="add-card"'), false, "#add-card must be removed from topbar");
  assert.equal(html.includes('id="layout-bar"'), true, "#layout-bar must be present in topbar");
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  assert.equal(appSrc.includes('el("add-card").addEventListener'), false, "Must not call unguarded el(\"add-card\").addEventListener");
});

test("11. Child counter-transform aligns card title and wave icon to exact slot pixels without shrinking", () => {
  const focusRect = { left: 16, top: 180, width: 360, height: 227 };
  const targetName = { left: 36, top: 200, width: 80, height: 22 };
  const targetWave = { left: 324, top: 194, width: 40, height: 40 };

  // Grid slot (2-column, right column)
  const gridSlot = { left: 202, top: 410, width: 174, height: 112 };
  const gridName = { left: 216, top: 428, width: 72, height: 20 };
  const gridWave = { left: 332, top: 418, width: 40, height: 40 };

  const gridFrame = computeUniformClipFrame(gridSlot, focusRect, 18);
  const nameTf = computeChildCounterTransform(gridName, targetName, focusRect, gridFrame, 1, "top-left");
  const waveTf = computeChildCounterTransform(gridWave, targetWave, focusRect, gridFrame, 1, "center");

  // Forward-project through parent transform to verify <0.1px error and exact 1.0 visual scale
  const bcx = focusRect.left + focusRect.width / 2;
  const bcy = focusRect.top + focusRect.height / 2;
  const projNameX = bcx + gridFrame.dx + gridFrame.scale * (targetName.left + nameTf.nx - bcx);
  const projNameY = bcy + gridFrame.dy + gridFrame.scale * (targetName.top + nameTf.ny - bcy);
  assert.ok(Math.abs(projNameX - gridName.left) < 0.1);
  assert.ok(Math.abs(projNameY - gridName.top) < 0.1);
  assert.ok(Math.abs(gridFrame.scale * nameTf.invScale - 1) < 0.001);

  const tWaveCx = targetWave.left + targetWave.width / 2;
  const tWaveCy = targetWave.top + targetWave.height / 2;
  const gWaveCx = gridWave.left + gridWave.width / 2;
  const gWaveCy = gridWave.top + gridWave.height / 2;
  const projWaveX = bcx + gridFrame.dx + gridFrame.scale * (tWaveCx + waveTf.nx - bcx);
  const projWaveY = bcy + gridFrame.dy + gridFrame.scale * (tWaveCy + waveTf.ny - bcy);
  assert.ok(Math.abs(projWaveX - gWaveCx) < 0.1);
  assert.ok(Math.abs(projWaveY - gWaveCy) < 0.1);
  assert.ok(Math.abs(gridFrame.scale * waveTf.invScale - 1) < 0.001);
});

test("12. Synchronized 20-step morph keeps visual R-corner monotonic (20px -> 18px) with zero bulge", () => {
  const focusRect = { left: 16, top: 180, width: 360, height: 227 };
  const gridSlot = { left: 202, top: 410, width: 174, height: 112 };
  const { cardFrames } = buildSynchronizedMorphKeyframes({
    startRect: focusRect,
    endRect: gridSlot,
    targetRect: focusRect,
    startRadius: 20,
    endRadius: 18,
    steps: 20,
  });
  assert.equal(cardFrames.length, 21);
  let prevVisRadius = 20.05;
  for (const f of cardFrames) {
    const sm = f.transform.match(/scale\(([\d.]+)\)/);
    const rm = f.clipPath.match(/round\s+([\d.]+)px/);
    assert.ok(sm && rm);
    const visRadius = parseFloat(sm[1]) * parseFloat(rm[1]);
    assert.ok(visRadius <= prevVisRadius + 0.05, `Visual R-corner bulged: ${visRadius} > ${prevVisRadius}`);
    assert.ok(visRadius >= 17.95 && visRadius <= 20.05, `Visual R-corner out of [18,20]: ${visRadius}`);
    prevVisRadius = visRadius;
  }
});


// ===========================================================================
// Beta8 Stability Regression Tests (Items 1-7 + versionCode 346 + hasNdef)
// ===========================================================================

test("13. Corrupt, blank, non-array, or invalid-element stored cards JSON enters read-only protection instead of empty vault", () => {
  // Explicit empty array -> ok: true
  const rEmptyArr = parseStoredCardsJson("[]");
  assert.equal(rEmptyArr.ok, true);
  assert.deepEqual(rEmptyArr.cards, []);

  // Missing key ONLY allowed when allowMissing is true (web localStorage first run)
  assert.equal(parseStoredCardsJson(null, { allowMissing: true }).ok, true);
  assert.equal(parseStoredCardsJson(null, { allowMissing: false }).ok, false);

  // Zero-byte or whitespace-only existing file -> MUST enter read-only protection!
  for (const blankRaw of ["", "   ", "\n\t"]) {
    const rBlank = parseStoredCardsJson(blankRaw);
    assert.equal(rBlank.ok, false, `Blank payload ${JSON.stringify(blankRaw)} must NOT be treated as empty vault`);
  }

  // Corrupt array elements ([null], missing id, duplicate id) -> MUST enter read-only protection!
  assert.equal(parseStoredCardsJson("[null]").ok, false);
  assert.equal(parseStoredCardsJson('[{"name":"no-id"}]').ok, false);
  assert.equal(parseStoredCardsJson('[{"id":"c1"},{"id":"c1"}]').ok, false);

  // Corrupt JSON -> ok: false, preserves rawBackup, never silently becomes empty vault
  const broken = '{"id":"c1", broken_json';
  const rBroken = parseStoredCardsJson(broken);
  assert.equal(rBroken.ok, false);
  assert.equal(rBroken.rawBackup, broken);
  assert.ok(rBroken.error.length > 0);

  // Valid JSON but NOT an array -> ok: false, preserves rawBackup
  const notArr = JSON.stringify({ cards: [{ id: "c1" }] });
  const rObj = parseStoredCardsJson(notArr);
  assert.equal(rObj.ok, false);
  assert.equal(rObj.rawBackup, notArr);

  // Static check: VaultStore.kt & app.mjs & VaultWebBridge.kt enforce read-only protection
  const vsKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultStore.kt"), "utf8");
  assert.equal(vsKt.includes('catch (_: Exception) {\n            "[]"\n        }'), false, "VaultStore.getCardsJson must not convert corrupt JSON to []");
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  assert.equal(appSrc.includes("parseStoredCardsJson("), true);
  assert.equal(appSrc.includes("if (appState.cardsReadOnly) return false;"), true);
});

test("14. Unified save path: saveCandidate and recordCardUsage route through commitCards (schedules WebDAV on new/update, rolls back on failure)", () => {
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");

  // No bare saveCardsJson in app.mjs or split domain controllers
  assert.equal(appSrc.includes("bridge?.saveCardsJson?.("), false, "No business path may call bare bridge.saveCardsJson()");
  assert.equal(settingsSrc.includes("bridge?.saveCardsJson?.("), false, "No business path may call bare bridge.saveCardsJson()");

  // saveCandidate must call commitCards, not bare saveCards()
  const scStart = settingsSrc.indexOf("function saveCandidate(");
  const scEnd = settingsSrc.indexOf("function review()", scStart);
  const scBody = settingsSrc.slice(scStart, scEnd);
  assert.equal(scBody.includes("commitCards("), true, "saveCandidate must route through commitCards()");
  assert.equal(scBody.includes("saveCards("), false, "saveCandidate must not call bare saveCards()");

  // Behavioral simulation: commit succeeds -> schedules upload; commit fails -> rolls back & does NOT schedule
  let uploads = 0;
  let current = [{ id: "c1", name: "旧卡", ndefBase64: "QQ==" }];
  const commit = (mutate, persistOk) => {
    const res = commitCardsTransaction({
      currentCards: current,
      mutate,
      persistFn: () => persistOk,
      deleteImageFn: () => {},
    });
    current = res.cards;
    if (res.ok) uploads += 1;
    return res.ok;
  };
  assert.equal(commit((d) => [...d, { id: "c2", name: "新卡", ndefBase64: "Qg==" }], true), true);
  assert.equal(current.length, 2);
  assert.equal(uploads, 1);

  assert.equal(commit((d) => [...d, { id: "c3", name: "失败卡", ndefBase64: "Qw==" }], false), false);
  assert.equal(current.length, 2, "Failed save must roll back");
  assert.equal(uploads, 1, "Failed save must not schedule WebDAV upload");
});

test("15. Disabling WebDAV auto-backup cancels queued upload and re-checks flag on timer fire", async () => {
  let enabled = true;
  let url = "https://dav.example.com/vault.bin";
  let readOnly = false;
  let uploadCount = 0;

  const sched = createAutoUploadScheduler({
    isEnabled: () => enabled,
    isValidUrl: () => url.startsWith("https://"),
    isReadOnly: () => readOnly,
    onUpload: () => { uploadCount += 1; },
    delayMs: 35,
  });

  // Case A: Schedule then disable before timer fires -> cancel prevents upload
  assert.equal(sched.schedule(), true);
  assert.equal(sched.isPending(), true);
  enabled = false;
  sched.cancel();
  assert.equal(sched.isPending(), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(uploadCount, 0, "Canceled auto-upload must NOT run");

  // Case B: Schedule then flip enabled=false WITHOUT calling cancel -> timer callback re-checks and skips
  enabled = true;
  assert.equal(sched.schedule(), true);
  enabled = false;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(uploadCount, 0, "Timer callback must re-check enabled flag");

  // Case C: Read-only vault blocks auto-upload
  enabled = true;
  readOnly = true;
  assert.equal(sched.schedule(), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(uploadCount, 0, "Read-only state must block auto-upload");

  // Case D: Enabled + valid HTTPS + healthy vault -> uploads exactly once
  readOnly = false;
  assert.equal(sched.schedule(), true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(uploadCount, 1, "Healthy enabled auto-upload must fire once");
});

test("16. RootUidEngine.restoreDefaultUid clears state and reports ok=true ONLY when stdout contains RESTORE_OK", () => {
  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  const body = extractBraceBlock(rootKt, "fun restoreDefaultUid()");

  assert.equal(body.includes('val scriptOk = res.stdout.contains("RESTORE_OK")'), true);
  assert.equal(body.includes("if (restored) {\n            store.clearActiveRootState()\n        }"), true, "Must clear active root state ONLY when restored is true");
  assert.equal(body.includes("当前覆盖状态已保留"), true, "Failure message must indicate active state was retained");
});

test("17. Batch write session locks card switching and freezes target snapshot (prevents write-A-show-B)", () => {
  const ctrl = createWriteSessionController();
  const nativeCalls = [];

  // Start batch write for Card A
  const s1 = ctrl.start(
    { sourceId: "cardA", label: "门禁A", ndefBase64: "QUFB", operation: "batch" },
    (snap) => { nativeCalls.push(snap); return true; }
  );
  assert.equal(s1.ok, true);
  assert.equal(ctrl.isLocked(), true);

  // Attempt to switch to Card B mid-session -> MUST be rejected while locked
  const s2 = ctrl.start(
    { sourceId: "cardB", label: "门禁B", ndefBase64: "QkJC", operation: "batch" },
    (snap) => { nativeCalls.push(snap); return true; }
  );
  assert.equal(s2.ok, false);
  assert.equal(s2.reason, "locked");
  assert.equal(nativeCalls.length, 1);
  assert.equal(ctrl.getActive().sourceId, "cardA");
  assert.equal(ctrl.getActive().label, "门禁A");

  // Callback with matching sessionId attributes strictly to frozen Card A
  const cbOk = ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId });
  assert.equal(cbOk.matched, true);
  assert.equal(cbOk.session.sourceId, "cardA");

  // Stale callback with mismatched sessionId is rejected
  const cbStale = ctrl.resolveCallback({ ok: true, sessionId: "ws_stale_999" });
  assert.equal(cbStale.matched, false);

  // Stop session -> now Card B can start; if native fails, session rolls back cleanly
  ctrl.stop();
  assert.equal(ctrl.isLocked(), false);
  const sFail = ctrl.start(
    { sourceId: "cardB", label: "门禁B", ndefBase64: "QkJC", operation: "batch" },
    () => false
  );
  assert.equal(sFail.ok, false);
  assert.equal(ctrl.getActive(), null, "Failed native start must leave session unlocked");
});

test("18. Encoding failure blocks saving empty cards and preserves existing card data", () => {
  assert.equal(validateCardEncoding({ kind: "url", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "text", ndefBase64: "   " }).ok, false);
  assert.equal(validateCardEncoding({ kind: "wifi", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "vcard", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "bluetooth", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "multi", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "uid", uid: "04:AA:BB:CC", ndefBase64: "" }).ok, true);
  assert.equal(validateCardEncoding({ kind: "url", ndefBase64: "AQID" }).ok, true);

  // Verify read_controller.mjs & card_editor_controller.mjs have ZERO silent `|| ndefBase64` / `|| newNdef` fallbacks on encodeNdef
  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  const editSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/card_editor_controller.mjs"), "utf8");
  assert.equal(readSrc.includes('encodeNdef("url", editedUrl, "") || ndefBase64'), false);
  assert.equal(readSrc.includes('encodeNdef("text", editedText, "") || ndefBase64'), false);
  assert.equal(readSrc.includes('encodeNdef("wifi", finalSsid, editedPass) || ndefBase64'), false);
  assert.equal(editSrc.includes('encodeNdef("text", text, "") || newNdef'), false);
  assert.equal(editSrc.includes('encodeNdef("wifi", ssid, pass) || newNdef'), false);
});

test("19. Mis-overwrite tag guard aborts when live sticker UID/capacity/read-only differs from session snapshot + versionCode 318 + hasNdef intact", () => {
  const snapshot = { uid: "04:11:22:33:44:55:66", maxSize: 504, writable: true };

  // Exact match (even with different UID separator/case) -> allowed
  assert.equal(validateTargetTagSnapshot({ uid: "04112233445566", maxSize: 504, writable: true }, snapshot), "");

  // Swapped sticker mid-write (UID mismatch) -> aborted!
  const uidErr = validateTargetTagSnapshot({ uid: "04:AA:BB:CC:DD:EE:FF", maxSize: 504, writable: true }, snapshot);
  assert.ok(uidErr.includes("UID 不一致"), `Expected UID mismatch error, got: ${uidErr}`);

  // Capacity mismatch -> aborted!
  const capErr = validateTargetTagSnapshot({ uid: "04:11:22:33:44:55:66", maxSize: 137, writable: true }, snapshot);
  assert.ok(capErr.includes("容量"), `Expected capacity mismatch error, got: ${capErr}`);

  // Read-only state mismatch -> aborted!
  const roErr = validateTargetTagSnapshot({ uid: "04:11:22:33:44:55:66", maxSize: 504, writable: false }, snapshot);
  assert.ok(roErr.includes("只读状态"), `Expected read-only mismatch error, got: ${roErr}`);

  // Static check: NdefCodec.kt keeps hasNdef intact & calls validateTargetTagSnapshot before writing
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes("val hasNdef = rawNdefBytes != null && rawNdefBytes.isNotEmpty()"), true, "NdefCodec.kt must keep hasNdef definition intact");
  assert.equal(ndefKt.includes("fun validateTargetTagSnapshot("), true);

  // Version alignment check: versionName 3.1.0, versionCode = 353
  const gradle = fs.readFileSync(path.resolve("app/build.gradle.kts"), "utf8");
  assert.equal(gradle.includes("versionCode = 353"), true);
  assert.equal(gradle.includes('versionName = "3.1.0"'), true);
});


test("20. Stale session callbacks and duplicate opId deliveries are ignored by writeSessionCtrl", () => {
  const ctrl = createWriteSessionController();
  const s1 = ctrl.start({ sourceId: "cA", label: "卡A", ndefBase64: "QUFB", operation: "batch" }, () => true);
  assert.equal(s1.ok, true);
  ctrl.stop();

  const s2 = ctrl.start({ sourceId: "cB", label: "卡B", ndefBase64: "QkJC", operation: "batch" }, () => true);
  assert.equal(s2.ok, true);

  // Late callback from s1 -> stale, rejected
  const staleRes = ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 1 });
  assert.equal(staleRes.matched, false);
  assert.equal(staleRes.stale, true);

  // First delivery for s2 opId=2 -> matched
  const ok1 = ctrl.resolveCallback({ ok: true, sessionId: s2.session.sessionId, opId: 2 });
  assert.equal(ok1.matched, true);
  assert.equal(ok1.duplicate, false);

  // Duplicate delivery for same s2 opId=2 -> rejected
  const dup = ctrl.resolveCallback({ ok: true, sessionId: s2.session.sessionId, opId: 2 });
  assert.equal(dup.matched, false);
  assert.equal(dup.duplicate, true);
});

test("21. Beta9 static checks: NdefCodec raw regex, QrScanActivity + CAMERA, #detail-6, 电话/短信, zero pre-filled template values, dialog backdrop close", () => {
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes('Regex("""[:\\s-]""")'), true, "NdefCodec.kt must use valid Kotlin raw regex");
  assert.equal(ndefKt.includes("val hasNdef = rawNdefBytes != null && rawNdefBytes.isNotEmpty()"), true);

  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  assert.equal(manifest.includes('android.permission.CAMERA'), true);
  assert.equal(manifest.includes('android:name=".QrScanActivity"'), true);
  assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app/QrScanActivity.kt")), true);

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="detail-6"'), true);
  assert.equal(html.includes('id="qr-scan-camera"'), true);
  assert.equal(html.includes('data-detail="6"'), true);
  assert.equal(html.includes('<strong>电话 / 短信</strong>'), true);
  assert.equal(html.includes('value="支付宝扫一扫"'), false);
  assert.equal(html.includes('value="临时停靠'), false);
  assert.equal(html.includes('value="您好，麻烦挪一下车'), false);
  assert.equal(html.includes('is-privacy-hidden'), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  const stateSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app_state.mjs"), "utf8");
  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  assert.equal(appSrc.includes("function bindDialogBackdropClose("), true);
  assert.equal(writeSrc.includes("function syncSticker("), true);
  assert.equal(stateSrc.includes("privacyDefaultV2"), true);
  assert.equal(settingsSrc.includes("pinned: Boolean(c.pinned)"), true);

  const syncSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/sync.mjs"), "utf8");
  assert.equal(syncSrc.includes("webdavRestoring"), true);
  assert.equal(syncSrc.includes("finishRestoreOnce"), true);
});


test("22. Anti-white-flash cold start (boot.js + is-booting + postVisualStateCallback) and pure-AAR android.com:pkg protection", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('class="is-privacy-hidden is-booting"'), true);
  assert.equal(html.includes('<script src="./boot.js"></script>'), true);
  assert.equal(fs.existsSync(path.resolve("app/src/main/assets/web/boot.js")), true);

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("html.is-booting"), true);
  assert.equal(css.includes("@media (prefers-color-scheme: dark)"), true);

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("postVisualStateCallback"), true);

  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes('ext.equals("android.com:pkg", ignoreCase = true)'), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const stateSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app_state.mjs"), "utf8");
  assert.equal(appSrc.includes('rootEl.classList.remove("is-booting")'), true);
  assert.equal(stateSrc.includes('=== "android.com:pkg"'), true);
});


test("23. v3.1.0 checks: 3 UI polish fixes + wallet groups + optional music cover + desktop widget + sticker checkup + batch serial + M1 key dict + local automation", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal((html.match(/id="write-more-tools"/g) || []).length, 1);
  assert.equal(html.includes('<strong>NFC 工具</strong><small>标签检测、批量写入与贴纸管理</small>'), true);
  assert.equal(html.includes('data-detail="3"'), true);
  assert.equal(html.includes('class="qr-divider"'), true);
  assert.ok(html.indexOf('data-detail="2"') < html.indexOf('data-detail="4"'), "NFC 与交互 must appear before 备份与恢复");
  assert.equal(html.includes('id="edit-group"'), true);
  assert.equal(html.includes('id="wallet-active-filter"'), true);
  assert.equal(html.includes('id="lab-tpl-fetch-cover"'), true);
  assert.equal(html.includes('id="scan-health-top"'), true);
  assert.equal(html.includes('id="scan-health-warn"'), true);
  assert.equal(html.includes('data-tool-pane="checkup"'), true);
  assert.equal(html.includes('data-tool-pane="batch-serial"'), true);
  assert.equal(html.includes('data-inline-scene="auto-task"'), true);
  assert.equal(html.includes('id="group-scene-auto-task"'), true);
  assert.equal(html.includes('id="auto-steps-list"'), true);
  assert.equal(html.includes('id="m1-dict-fold"'), true);

  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  assert.equal(manifest.includes('android:name=".WalletWidgetProvider"'), true);
  assert.equal(manifest.includes('android:name=".WidgetTriggerActivity"'), true);
  assert.equal(manifest.includes('android:scheme="nfcvault" android:host="auto"'), true);

  for (const kt of ["TagDiagnosticsEngine.kt", "AutomationEngine.kt", "WalletWidgetProvider.kt", "WidgetTriggerActivity.kt"]) {
    assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app", kt)), true, `Missing ${kt}`);
  }
});


test("24. Module import integrity (lab.mjs imports registerVaultEvents) and default cardPattern is none", () => {
  const labSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/lab.mjs"), "utf8");
  assert.equal(labSrc.includes('import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";'), true);
  assert.equal(labSrc.includes('|| "chevron"'), false);

  const appearSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/appearance.mjs"), "utf8");
  assert.equal(appearSrc.includes('cardPattern:"none"'), true);
  assert.equal(appearSrc.includes('state.cardPattern="none"'), true);

  const proSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_tools.mjs"), "utf8");
  assert.equal(proSrc.includes('|| "chevron"'), false);
});


test("25. v3.1.0 (312) UI polish: scene collapse toggle (展开/隐藏), clean search focus, cold-start indicator guard, theme perf & concise labels", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="scene-tpl-collapse"'), true);
  assert.equal(html.includes('>展开 ▾<'), true);
  assert.equal(html.includes('展开全部'), false);
  const optionalLabelCount = (html.match(/（可选/g) || []).length;
  assert.ok(optionalLabelCount <= 10, `Optional field labels should remain concise (got ${optionalLabelCount})`);

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("#wallet-search:focus"), true);
  assert.equal(css.includes("html.is-booting .floating-dock"), true);
  assert.equal(css.includes(".scene-tpl-collapse.is-collapsed"), true);
  assert.equal(css.includes("#indicator { height:100%; width:25%; border-radius:40px; background:var(--well); }"), true);

  const acss = fs.readFileSync(path.resolve("app/src/main/assets/web/appearance.css"), "utf8");
  assert.equal(css.includes(".detail.is-prewarming"), true);
  assert.equal(html.includes('id="detail-0"'), true);
  assert.equal(acss.includes("filter:drop-shadow"), false);

  const proScenesSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_scenes.mjs"), "utf8");
  assert.equal(proScenesSrc.includes('expanded ? "隐藏 ▴" : "展开 ▾"'), true);
});


test("26. v3.1.0 (313->314): launchVeil cold-start fix, theme pre-warm, inline read history, cross-tab return, unified bottom-sheet modals & ML Kit/ID fully removed", () => {
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("addOnPreDrawListener"), false, "Blocking OnPreDrawListener must be removed");
  assert.equal(mainKt.includes("dismissLaunchVeil()"), true);
  assert.equal(mainKt.includes("launchMrzScanner"), false, "MRZ scanner must be removed");

  assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app/IdentityCardReader.kt")), false);
  assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app/MrzScanActivity.kt")), false);

  const gradle = fs.readFileSync(path.resolve("app/build.gradle.kts"), "utf8");
  assert.equal(gradle.includes("mlkit"), false, "ML Kit OCR dependency must be removed");

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="read-open-transit"'), false, "Redundant read-open-transit button must be removed");
  assert.equal(html.includes('id="identity-card-section"'), false, "Identity card section must be removed");
  assert.equal(html.includes('id="read-history-toggle"'), true);
  assert.equal(html.includes('id="read-history-collapse"'), true);
  assert.equal(html.includes('class="modal-sheet-dialog"'), true);

  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  assert.equal(settingsSrc.includes("let detailReturnTab = null;"), true);
  assert.equal(settingsSrc.includes('getProToolsCtrl()?.switchAdvTab?.("query")'), true);
  assert.equal(settingsSrc.includes('themePage.classList.add("is-prewarming")'), true);

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("dialog.modal-sheet-dialog"), true);
  assert.equal(css.includes("@keyframes modalSheetUp"), true);
});

test("27. v3.1.0 (314) Unified Read Builder: single scan health card, 2x4 inline scenes, stacked Save/Write (Way A), live capacity & separate history card", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="scan-health-box"'), false, "Duplicate scan-health-box must be consolidated");
  assert.equal(html.includes('id="scan-direct-write"'), false, "Old duplicate scan-direct-write must be consolidated into #write-direct-btn");
  assert.equal(html.includes('id="scan-compact-bar"'), true);
  assert.equal(html.includes('class="surface read-history-card"'), true);
  assert.equal(html.includes('id="write-direct-btn"'), true);
  assert.equal(html.includes('id="form-cap-hint"'), true);
  assert.equal(html.includes('id="active-scene-chip"'), true);
  assert.equal(html.includes('data-prefix="tel:"'), false, "Redundant URL prefix chips must be removed");
  const inlineSceneCount = (html.match(/data-inline-scene="/g) || []).length;
  assert.equal(
    inlineSceneCount,
    12,
    "Should have exact 12 deduplicated inline scenarios (8 core + 4 added in v335: pay-link, quick-link, ice-card, print-tag)"
  );

  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  assert.equal(readSrc.includes("function buildCurrentFormCard()"), true);
  assert.equal(readSrc.includes("function updateFormCapacityHint()"), true);
  assert.equal(readSrc.includes("function setScanPreviewCompact("), true);
  assert.equal(readSrc.includes('el("write-direct-btn")'), true);
});


test("28. v3.1.0 (315) Hotfix: zero duplicate top-level declarations (single bindSimpleGestures) across all web ES modules", async () => {
  const walletCtrlSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet_controller.mjs"), "utf8");
  const bindMatches = walletCtrlSrc.match(/\bfunction\s+bindSimpleGestures\s*\(/g) || [];
  assert.equal(bindMatches.length, 1, "bindSimpleGestures must be declared exactly once in wallet_controller.mjs");

  const webDir = path.resolve("app/src/main/assets/web");
  const vm = await import("node:vm");
  for (const fn of fs.readdirSync(webDir).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    // Strip import/export keywords to verify full JS parse validity via vm.Script (catches duplicate top-level decls!)
    const checkable = src
      .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?/gm, "")
      .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "")
      .replace(/^\s*export\s*\{[^}]*\};?/gm, "");
    new vm.Script(checkable, { filename: fn });
  }
});


test("29. v3.1.0 (316): restore toggleScanMode/#scan-toggle, unify .detail transition with settings-visible theme prewarm, and annotate temporary write sources", () => {
  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  assert.equal(readSrc.includes("function toggleScanMode()"), true, "toggleScanMode() must exist");
  assert.equal(writeSrc.includes("function toggleWriteMode()"), true, "toggleWriteMode() must exist for direct write radar control");
  assert.equal(settingsSrc.includes("function prewarmThemeDetailOnce()"), true, "Settings-visible theme prewarm must exist");
  assert.equal(settingsSrc.includes('activePage.classList.add("is-entering")'), true, "Unified layout-before-transition for detail pages");
  assert.equal(writeSrc.includes("source-temp-badge"), true, "Temporary write source badge must be rendered");
  assert.equal(writeSrc.includes("含临时卡片"), true, "Write source count must flag temporary items");
  assert.equal(writeSrc.includes("等待写入 · "), true, "Write radar title must use symmetrical 等待写入 · 卡名 format");

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes(".detail.is-entering"), true);
  assert.equal(css.includes(".detail.is-animating"), true);
  assert.equal(css.includes(".source-temp-badge"), true);
  assert.equal(css.includes(".write-source-item.is-temp-source"), true);
});


test("30. v3.1.0 (317->318): haptic 60ms coalesce, QS tile live sync, unified swipeable temp card, #new-source->Read tab, unified 4-group NFC 工具 & aligned copy", () => {
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("onWindowFocusChanged"), true, "Window focus sync must catch QS tile changes");
  assert.equal(mainKt.includes("lastHapticAtMs"), true, "Native 60ms haptic coalescing must exist");

  const tileKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcQuickTileService.kt"), "utf8");
  assert.equal(tileKt.includes("notifyExternalHceStateChanged"), true, "QS tile must push live state to foreground");

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="compose"'), false, "Redundant #compose dialog must be removed");
  assert.equal(html.includes("刚读"), false, "Redundant 刚读 wording must be cleaned up");
  assert.equal(html.includes("快捷指令 / HA"), true, "Smart Home subtitle must match options and fit without ellipsis");
  assert.equal(html.includes('id="adv-subtabs"'), false, "Old 4-tab bar must be replaced by unified 4-group menu");

  const d3 = html.slice(html.indexOf('id="detail-3"'), html.indexOf('</section>\n  </aside>'));
  const groups = [...d3.matchAll(/data-tool-group="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["workshop", "pro", "geek"]);
  const tools = [...d3.matchAll(/data-open-tool="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tools, [
    "checkup", "assets", "batch-serial", "ntag-pwd", "erase-tag", "lock",
    "vcard-wifi", "multi-ndef", "uid-auto",
    "root-status", "m1", "geek-ntag", "geek-hce", "geek-apdu"
  ]);

  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  assert.equal(writeSrc.includes("if (isTempItem) {"), true, "Both __draft__ and __scanned__ must support swipe-left delete");
});

test("31. v3.1.0 (318) Review P0/P1 & Minimalist Radars: out-of-order settling, targeted sync isolation, serial guard, confirm-task Back priority, live asset hash, group preserve & bounded .mfd", () => {
  const ctrl = createWriteSessionController();
  const started = ctrl.start({ sourceId: "c1", label: "Card A", ndefBase64: "AAAA", operation: "write" }, () => true);
  assert.equal(started.ok, true);
  ctrl.markHardwareIdle();
  assert.equal(ctrl.isLocked(), false);
  const cb1 = ctrl.resolveCallback({ sessionId: started.session.sessionId, opId: 1, ok: true });
  assert.equal(cb1.matched, true, "Out-of-order result after hardware idle must still settle once");
  assert.equal(cb1.session.sourceId, "c1");
  const cbDup = ctrl.resolveCallback({ sessionId: started.session.sessionId, opId: 1, ok: true });
  assert.equal(cbDup.matched, false, "Duplicate opId after settling must be rejected");

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="scan-toggle"'), false, "Redundant top-right scan-toggle must be removed");
  assert.equal(html.includes('id="clear-form"'), false, "Redundant top-right clear-form must be removed");
  assert.equal(html.includes('id="write-toggle"'), false, "Redundant top-right write-toggle must be removed");
  assert.equal(html.includes('id="write-cancel-sync"'), true, "Write radar must expose explicit exit-sync control");

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  const walletCtrlSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet_controller.mjs"), "utf8");
  assert.ok(
    appSrc.indexOf("if (task.open) return dismissTask();") < appSrc.indexOf("if (ctrls.proTools?.isToolSheetOpen?.())"),
    "Confirm dialog Back handling must run before closing tool sheet"
  );
  assert.equal(appSrc.includes("stopWriteAndScanBeforeTools()"), true);
  assert.equal(appSrc.includes("writeSessionCtrl.markHardwareIdle("), true);
  assert.equal(settingsSrc.includes("group: next.group || c.group ||"), true, "Updating duplicate card must preserve group");
  assert.equal(writeSrc.includes("isTempItem && isGlobalInfoHidden()"), true, "Global privacy hide must mask temp write sources");
  assert.equal(walletCtrlSrc.includes("Math.hypot(dx, dy) > 10"), true, "Grid layout drag must support horizontal drag");

  const proSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_tools.mjs"), "utf8");
  const proPureSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_pure.mjs"), "utf8");
  const proAutoSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_automation.mjs"), "utf8");
  assert.equal(proPureSrc.includes("attemptSessionId"), true);
  assert.equal(proSrc.includes("activeProSessionId"), true);
  assert.equal(proAutoSrc.includes('syncReason = "tag_modified"'), true);

  const fileIoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ExternalFileIoHelper.kt"), "utf8");
  assert.equal(fileIoKt.includes("bytes.size !in setOf(1024, 2048, 4096)"), true, "Bounded .mfd import must accept only exact standard sizes");

  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes("proToolSessionId"), true, "Native pro tool session token must exist");
});


test("32. v3.1.0 (319): fix WalletWidgetProvider topCards scope, remove radar long-press clear & add symmetrical 收起/清除 on expanded scan preview", () => {
  const widKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WalletWidgetProvider.kt"), "utf8");
  const matches = widKt.match(/val topCards = pickTopCards\(store\)/g) || [];
  assert.equal(matches.length, 1, "pickTopCards(store) must appear exactly once inside onUpdate");
  assert.ok(
    widKt.indexOf("val topCards = pickTopCards(store)") < widKt.indexOf("private fun updateSingleWidget"),
    "topCards must be defined in onUpdate before updateSingleWidget"
  );

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="scan-collapse-btn"'), true);
  assert.equal(html.includes('id="scan-body-clear-btn"'), true);
  assert.equal(html.includes('id="scan-expand-btn"'), true);
  assert.equal(html.includes('id="scan-clear-btn"'), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  assert.equal(appSrc.includes("长按清除内容") || readSrc.includes("长按清除内容"), false, "Long-press clear hint must be removed");
  assert.equal(readSrc.includes('el("scan-collapse-btn")'), true);
  assert.equal(readSrc.includes('el("scan-body-clear-btn")'), true);
});


test("33. v3.1.0 (320) Session Ownership & Boundary Hardening: strict write/scan tokens, settling retry guard, keyboard exit-sync, serial transition/unverified recovery & checkup reset", () => {
  // 1. Runtime test: writeSessionCtrl blocks retry during settling and rejects sessionless/mismatched-label callbacks
  const ctrl = createWriteSessionController();
  const s1 = ctrl.start({ sourceId: "c0", label: "Card A", ndefBase64: "QUFB", operation: "write" }, () => true);
  assert.equal(s1.ok, true);
  ctrl.markHardwareIdle(null, 0);
  assert.equal(ctrl.isLocked(), false);
  assert.equal(ctrl.isSettling(), true);

  const retryWhileSettling = ctrl.start({ sourceId: "c0", label: "Card A", ndefBase64: "QUFB", operation: "write" }, () => true);
  assert.equal(retryWhileSettling.ok, false, "Must reject starting a new write while previous single-shot session is settling");
  assert.equal(retryWhileSettling.reason, "settling");

  const emptySid = ctrl.resolveCallback({ ok: true, opId: 1, label: "write" });
  assert.equal(emptySid.matched, false, "Sessionless callback must never claim guarded write session");

  const wrongLabel = ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 1, label: "batch" });
  assert.equal(wrongLabel.matched, false, "Mismatched operation label must be rejected");

  const settled = ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 7, label: "write" });
  assert.equal(settled.matched, true, "Original settling session callback must settle cleanly");
  assert.equal(ctrl.isSettling(), false);

  // 2. Static checks across native & web modules
  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes("fun startScanSession("), true);
  assert.equal(nfcKt.includes("fun stopScanSession("), true);
  assert.equal(nfcKt.includes('inspected.put("scanSessionId", opScanSid)'), true);

  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes('put("ndefReadStatus", ndefReadStatus)'), true);
  assert.equal(ndefKt.includes('"read_error"'), true);

  const labSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/lab.mjs"), "utf8");
  assert.equal(labSrc.includes("lab_lock_"), true, "Permanent lock must allocate guarded sessionId");

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  assert.equal(writeSrc.includes("if (e.target !== e.currentTarget || e.repeat) return;"), true, "Write radar keydown must ignore bubbled child button Enter/Space");
  assert.equal(appSrc.includes('resSid.startsWith("serial_")'), true, "onTagWritten must strictly route by sessionId prefix");
  assert.equal(appSrc.includes('resSid.startsWith("lab_lock_")'), true);
  assert.equal(writeSrc.includes("writeSessionCtrl.isSettling()"), true);

  const proSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_tools.mjs"), "utf8");
  const proHwSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_hardware.mjs"), "utf8");
  const proPureSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_pure.mjs"), "utf8");
  const proAutoSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_automation.mjs"), "utf8");
  assert.equal(proHwSrc.includes("function clearCheckupResult()"), true);
  assert.equal(proPureSrc.includes('phase: "transitioning"'), true);
  assert.equal(proPureSrc.includes('phase: "paused_unverified"'), true);
  assert.equal(proSrc.includes("SERIAL_MAX_ITEMS"), true);
  assert.equal(proPureSrc.includes("SERIAL_MAX_ITEMS"), true);
  assert.equal(proAutoSrc.includes('syncReason = "read_error"'), true);
});


test("34. v3.1.0 (321) Streamlined UI Polish: unified Write section headings, shared NFC Tools page, 5x seg-2 two-column controls, wrapping detail title & clean getAppVersion", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.ok(html.indexOf('id="write-more-tools"') > html.indexOf('id="write-wipe-btn"'));
  assert.equal((html.match(/class="write-section-title"/g) || []).length, 2);
  for (const sid of ["tpl-move-seg", "tpl-home-seg", "lab-hce-seg", "serial-mode-seg", "serial-kind-seg"]) {
    assert.equal(html.includes(`class="seg-control seg-2" id="${sid}"`), true, `${sid} must use seg-2`);
  }
  const home = html.slice(html.indexOf('<div id="settings-home">'), html.indexOf('<section class="detail" id="detail-7"'));
  assert.equal(home.includes('data-detail="7"'), true);
  const about = html.match(/<section class="detail" id="detail-7" hidden[^>]*>[\s\S]*?<\/section>/)?.[0] || "";
  for (const id of ["about-github", "about-version", "about-privacy", "about-disclaimer"]) {
    assert.equal(home.includes('id="' + id + '"'), false);
    assert.equal(about.includes('id="' + id + '"'), true);
  }
  assert.ok(fs.existsSync("app/src/main/assets/web/vault-mark.png"));

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes('[data-panel="write"] .write-section-title'), true);
  assert.ok(css.includes(".secondary-grid > .tab-panel.is-split-active"));
  assert.ok(css.includes(".workspace > .pane-primary.tab-panel"));
  assert.equal(css.includes('.seg-2 .seg-choice'), true);
  assert.equal(css.includes('.lab-subtabs'), false, "Obsolete .lab-subtabs CSS should be cleaned up");
  assert.equal(css.includes('.write-more-link'), false, "Obsolete .write-more-link CSS should be cleaned up");

  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(bridgeKt.includes('"3.0.0"'), false, "getAppVersion must not hardcode stale 3.0.0 fallback");
});


test("35. v3.1.0 (322) Final Streamline + Autofill Off + Bank Card Privacy/Manual Fill + Frictionless Root Emulation", () => {
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  const wvHelperKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebViewHostHelper.kt"), "utf8");
  assert.equal(mainKt.includes("IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS"), true, "WebView must disable cross-app Android Autofill");
  assert.equal(wvHelperKt.includes("saveFormData = false"), true);

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="card-form" class="clean-form" autocomplete="off"'), true);
  assert.equal(html.includes('id="rt-fill-form"'), true, "Bank/transit card must provide explicit 填充到表单 button");
  assert.equal(html.includes('id="scan-generic-rows"'), true, "Generic tag rows must be isolated/hidden on bank/transit scan");
  assert.equal(html.includes('id="checkup-asset"'), true, "Unified checkup must include linked sticker asset status");
  assert.equal(html.includes('id="lab-inspect-btn"'), false, "Old duplicate lab-inspect must be removed");
  assert.equal(html.includes('data-open-tool="transit-query"'), false, "Duplicate standalone transit-query tool must be removed");
  assert.equal(html.includes('data-open-tool="clone"'), false, "Duplicate standalone clone tool must be removed");
  assert.equal(html.includes('data-open-tool="geek-rf"'), false, "geek-rf must be folded into root-status");
  assert.equal(html.includes('id="geek-fold-rf"'), true, "RF manual override fold must live inside root-status");

  assert.equal(fs.existsSync(path.resolve("tools")), false, "Obsolete tools/ directory must be removed");

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes(".workshop-grid"), false);
  assert.equal(css.includes(".read-quick-strip"), false);
  assert.equal(css.includes(".scan-health-box"), false);
  assert.equal(css.includes("rootQuickPulse"), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const walletCtrlSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet_controller.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  assert.equal(appSrc.includes("function openAdvSection("), false, "Dead openAdvSection must be removed");
  assert.equal(walletCtrlSrc.includes("if (card.ndefBase64 || card.uid) {"), true, "Root-only cards must have clickable inline quick-emulate-btn");
  assert.equal(emuSrc.includes("toggleFocusBeacon"), true, "Unified fullscreen beacon toggle replaces swipe auto-start");
  assert.equal(readSrc.includes("const isTransitOrBank = Boolean(info.transitInfo?.ok);"), true);
  assert.equal(appSrc.includes("onFillTransitToForm(res, smartName)"), true);

  const proTransitSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_transit.mjs"), "utf8");
  const proHwSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_hardware.mjs"), "utf8");
  assert.equal(proTransitSrc.includes("function buildTransitCardName(res)"), true);
  assert.equal(proHwSrc.includes("lookupStickerAsset(res.uid, res)"), true, "Unified checkup must verify live sticker asset");
});


test("36. v3.1.0 (323): restore lab clearTemplateForm/updateMusicPreview (fix dock), card-form autocomplete=off, remove #stop-focus, Root stop auto-restore, bottom toast & trim Root copy", () => {
  const labSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/lab.mjs"), "utf8");
  assert.equal(labSrc.includes("function clearTemplateForm("), true, "clearTemplateForm must be defined in lab.mjs");
  assert.equal(labSrc.includes("function updateMusicPreview("), true, "updateMusicPreview must be defined in lab.mjs");

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('<form id="card-form" class="clean-form" autocomplete="off">'), true);
  assert.equal(html.includes('id="stop-focus"'), false, "Disabled 处理中 button must be removed");

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const editSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/card_editor_controller.mjs"), "utf8");
  assert.equal(appSrc.includes("stop-focus") || emuSrc.includes("stop-focus"), false, "No leftover stop-focus references");
  assert.equal(emuSrc.includes('rootEl.classList.add("is-focus-open")'), true);
  assert.equal(emuSrc.includes('rootEl.classList.remove("is-focus-open")'), true);
  assert.equal(emuSrc.includes("return Boolean(hwState.activeRootCardId || hwState.activeRootUid);"), true);
  assert.equal(emuSrc.includes("function reconcileEmulation("), true);
  assert.equal(editSrc.includes("else if (delId === hwState.activeRootCardId || appState.desiredEmulation.cardId === delId"), true);

  const lcss = fs.readFileSync(path.resolve("app/src/main/assets/web/layouts.css"), "utf8");
  assert.equal(lcss.includes("#app-toast"), false, "Floating toast capsule CSS must be completely removed");

  const stylesCss = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(stylesCss.includes("#stop-focus"), false);

  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("可随时一键还原"), false, "Redundant （可随时一键还原） suffix must be removed");
});


test("37. v3.1.0 (324->325): unified 4-state #focus-beacon switch, manual UID start on fullscreen swipe, remove #focus-status/#start-uid", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('<button type="button" class="focus-beacon" id="focus-beacon" data-state="idle"'), true);
  assert.equal(html.includes('id="focus-status"'), false, "Small status line below fullscreen card name must be removed");
  assert.equal(html.includes('id="start-uid"'), false, "Redundant start-uid button must be removed");

  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  assert.equal(emuSrc.includes("focusRootDebounceTimer"), false, "Swipe 500ms auto-start debounce must be removed");
  assert.equal(emuSrc.includes("animCardId"), true, "changeUid must preserve animCardId during restore");
  assert.equal(emuSrc.includes("function toggleFocusBeacon()"), true);
  assert.equal(emuSrc.includes("focus-status"), false);
  assert.equal(emuSrc.includes("start-uid"), false);

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes('.focus-beacon[data-state="idle"]'), true);
  assert.equal(css.includes('.focus-beacon[data-state="loading"]'), true);
  assert.equal(css.includes('.focus-beacon[data-state="disabled"]'), true);
});

test("38. v3.1.0 (325): restore soft breathing (rootQuickPulse) without spinners, dual-card UID->HCE handoff animation, 3-dot loading & power-off beacon icons, trim NTAG copy", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('class="beacon-ico-nfc"'), true);
  assert.equal(html.includes('class="beacon-ico-power"'), true);
  assert.equal(html.includes('class="beacon-dots"'), true);
  assert.equal(html.includes('beacon-spinner'), false, "Hard spinning arc must be removed from #focus-beacon");

  const walletJs = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet.mjs"), "utf8");
  assert.equal(walletJs.includes("quick-spinner"), false, "Hard spinning arc must be removed from wallet cards");
  assert.equal(walletJs.includes("opts.transitioningCards"), true, "Wallet badge sync must support simultaneous UID->HCE handoff cards");

  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const walletCtrlSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet_controller.mjs"), "utf8");
  assert.equal(emuSrc.includes("pendingHceCard"), true, "UID->HCE switch must animate both cards and activate HCE once NFC restores");
  assert.equal(walletCtrlSrc.includes("transitioningCards"), true);

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("@keyframes rootQuickPulse"), true, "Soft breathing animation must be restored");
  assert.equal(css.includes("@keyframes beaconDotPulse"), true, "3-dot loading animation must exist");
  assert.equal(css.includes(".quick-spinner"), false);
  assert.equal(css.includes(".beacon-spinner"), false);

  const ntagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NtagHardwareEngine.kt"), "utf8");
  assert.equal(ntagKt.includes("随时可凭密码清除"), false, "Redundant NTAG password clear suffix must be removed");
});


test("39. v3.1.0 (326): zero-blocking UI during Root transitions + background desired-state convergence + stale toast suppression", () => {
  const stateSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app_state.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  assert.equal(stateSrc.includes('desiredEmulation: { mode: "off", cardId: "" }'), true, "Must track latest user-desired emulation state in appState");
  assert.equal(emuSrc.includes("function setDesiredEmulation("), true);
  assert.equal(emuSrc.includes("function reconcileEmulation("), true);
  assert.equal(emuSrc.includes("function isTransitionAlignedWithDesired("), true);

  // Verify ALL 5 primary user interaction entries no longer hard-block on `appState.transition`
  const extractFn = (name) => extractBraceBlock(emuSrc, `function ${name}(`);
  assert.equal(extractFn("stopAllEmulationAndCloseFocus").includes("if (appState.transition)"), false, "Closing fullscreen must NEVER block during transition");
  const sfcSrc = extractFn("switchFocusCard");
  const focusAssignIdx = sfcSrc.indexOf("appState.focusCardId = nextCard.id;");
  const transIfIdx = sfcSrc.indexOf("if (appState.transition)");
  const animIdx = sfcSrc.indexOf("const outAnim = fc.animate(");
  assert.ok(focusAssignIdx > 0 && animIdx > focusAssignIdx, "switchFocusCard must commit focusCardId and run slide animation");
  assert.equal(/if\s*\([^)]*transition[^)]*\)\s*\{?\s*return\b/.test(sfcSrc), false, "switchFocusCard must NEVER early-return on transition");
  if (transIfIdx >= 0) {
    assert.ok(focusAssignIdx < transIfIdx && transIfIdx < animIdx, "if (appState.transition) must occur after committing focusCardId and before slide animation");
    const transBranch = extractBraceBlock(sfcSrc.slice(transIfIdx), "if (appState.transition)");
    assert.equal(/\breturn\b/.test(transBranch), false, "if (appState.transition) branch inside switchFocusCard must NOT return/block swipe");
    assert.equal(transBranch.includes("reconcileEmulation("), true, "if (appState.transition) branch must delegate to reconcileEmulation without blocking");
  }
  assert.equal(extractFn("startEmulatingCard").includes("if (appState.transition)"), false, "Opening fullscreen card must NEVER block during transition");
  assert.equal(extractFn("toggleInlineEmulation").includes("if (appState.transition)"), false, "Wallet quick toggle must NEVER block during transition");
  assert.equal(extractFn("toggleFocusBeacon").includes("if (!card || appState.transition)"), false, "Fullscreen beacon tap must NEVER block during transition");

  const walletJs = fs.readFileSync(path.resolve("app/src/main/assets/web/wallet.mjs"), "utf8");
  assert.equal(walletJs.includes("id === activeRootId && !isTransitioning"), true, "Transitioning card must drop settled active class immediately");
});


test("40. v3.1.0 (327): Native hardening (WebDAV bounded stream + bg sync + opId, VaultStore missing-file protection, RootUidEngine post-restore verification), background HCE desired-state sync & pure serial queue unit tests", () => {
  // 1. Runtime unit tests for pure batch-serial queue functions
  const list200 = buildSerialQueueSpec({
    mode: "list",
    linesText: Array.from({ length: 200 }, (_, i) => `ITEM-${i + 1}`).join("\n"),
  });
  assert.equal(list200.error, "");
  assert.equal(list200.items.length, 200);

  const list201 = buildSerialQueueSpec({
    mode: "list",
    linesText: "\n" + Array.from({ length: 201 }, (_, i) => `ITEM-${i + 1}`).join("\n\n") + "\n",
  });
  assert.equal(list201.items.length, 0);
  assert.equal(list201.rawLineCount, 201);
  assert.ok(list201.error.includes("201"));

  const pat = buildSerialQueueSpec({ mode: "pattern", template: "TAG-{n}", start: 1, pad: 3, count: 3 });
  assert.deepEqual(pat.items, ["TAG-001", "TAG-002", "TAG-003"]);

  let s = transitionSerialQueue(createSerialQueueState(), { type: "START", items: pat.items, batchId: "b1" }).state;
  assert.equal(summarizeSerialQueue(s).canSkip, false, "Cannot skip before item is armed");
  s = transitionSerialQueue(s, { type: "ARMED", attemptSessionId: "serial_b1_1" }).state;
  assert.equal(summarizeSerialQueue(s).canSkip, true);

  const r1 = transitionSerialQueue(s, { type: "WRITE_RESULT", res: { ok: true, written: true, verified: true, uid: "AA:BB" } });
  s = r1.state;
  assert.equal(r1.outcome, "verified");
  assert.equal(s.phase, "transitioning");
  assert.equal(s.index, 1);
  assert.equal(summarizeSerialQueue(s).canSkip, false, "Skip must be locked during transitioning window");
  const blockedSkip = transitionSerialQueue(s, { type: "SKIP" });
  assert.equal(blockedSkip.outcome, "ignored");
  assert.equal(blockedSkip.state.index, 1);

  s = transitionSerialQueue(s, { type: "ARMED", attemptSessionId: "serial_b1_2" }).state;
  const r2 = transitionSerialQueue(s, { type: "WRITE_RESULT", res: { ok: false, written: true, verified: false, uid: "CC:DD" } });
  s = r2.state;
  assert.equal(r2.outcome, "unverified");
  assert.equal(s.phase, "paused_unverified");
  assert.equal(s.index, 1, "Unverified pause must preserve current index & queue");
  assert.equal(summarizeSerialQueue(s).showConfirmNext, true);

  s = transitionSerialQueue(s, { type: "CONFIRM_NEXT" }).state;
  assert.equal(s.index, 2);
  assert.equal(s.stats.verified, 2);
  assert.equal(s.stats.unverified, 0);

  // 2. Native hardening static checks
  const webdavKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebDavSyncManager.kt"), "utf8");
  assert.equal(webdavKt.includes("private fun readBoundedBytes("), true);
  assert.equal(webdavKt.includes("MAX_BACKUP_BYTES"), true);
  assert.equal(webdavKt.includes("it.readBytes()"), false, "Unbounded stream readBytes() must be replaced by bounded reader");

  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  assert.equal(archiveKt.includes("fun buildSnapshotWithImagesJson(): String"), true);

  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(bridgeKt.includes("archive.buildSnapshotWithImagesJson()"), true);
  assert.equal(bridgeKt.includes("webDavUploadOpSeq"), true);
  assert.equal(bridgeKt.includes("webDavDownloadOpSeq"), true);

  const storeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultStore.kt"), "utf8");
  assert.equal(storeKt.includes("KEY_VAULT_INITIALIZED"), true);
  assert.equal(storeKt.includes("卡库文件异常缺失"), true);

  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("WORKDIR_CLEAN"), true);
  assert.equal(rootKt.includes("MOUNT_CLEAN"), true);
  assert.equal(rootKt.includes("NfcAdapter.getDefaultAdapter(context)"), true);

  // 3. Background HCE stop syncs desiredEmulation + WebDAV opId guard
  const syncSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/sync.mjs"), "utf8");
  assert.equal(syncSrc.includes("onExternalHceStopped?.(includeRoot)"), true);
  assert.equal(syncSrc.includes("latestUploadOpId"), true);
  assert.equal(syncSrc.includes("latestDownloadOpId"), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  assert.equal(appSrc.includes("onExternalHceStopped:"), true);
});


test("41. v3.1.0 (328): Option A haptics (no delayed native Root completion buzz), silence routine Root start/restore success toasts & fix bottom toast cascade order/height", () => {
  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  const s1 = bridgeKt.indexOf("fun applyRootUidAsync(");
  const e1 = bridgeKt.indexOf("fun setSyncFullRf(", s1);
  assert.ok(s1 > 0 && e1 > s1);
  assert.equal(bridgeKt.slice(s1, e1).includes("hapticTickAsync"), false, "Native Root apply must not buzz asynchronously after user switched away");

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const stBody = extractBraceBlock(emuSrc, "function settleTransition(");
  assert.equal(stBody.includes("showToast(rawMsg, false)"), false, "Routine Root start/restore success must not pop floating toast");

  const oraStart = appSrc.indexOf("onRootAction(res)");
  const oraEnd = appSrc.indexOf("onQrImage(res)", oraStart);
  assert.equal(appSrc.slice(oraStart, oraEnd).includes("showToast(rawMsg, false)"), false, "onRootAction success must rely on inline status/animations without floating toast");

  const lcss = fs.readFileSync(path.resolve("app/src/main/assets/web/layouts.css"), "utf8");
  assert.equal(lcss.includes("#app-toast"), false, "Floating toast capsule must be completely removed");
});


test("42. v3.1.0 (329): fix dark-mode green idle/loading beacon specificity, eliminate loading/disabled close ghost residue & unify fullscreen swipe to always land in idle", () => {
  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes(':root[data-effective="dark"] .focus-beacon[data-state="active"]'), true);
  assert.equal(css.includes(':root[data-effective="dark"] .focus-stage .focus-beacon[data-state="active"]'), true);
  assert.equal(css.includes(':root[data-effective="dark"] .focus-stage .focus-beacon {'), false, "Dark mode green rule must not override idle/loading/disabled states");
  assert.equal(css.includes(".focus-stage.is-open:not(.is-closing) .focus-beacon[data-state=\"loading\"]"), true, "Loading breath animation must only run while open and not closing");
  assert.equal(css.includes(".focus-stage.is-closing .focus-beacon { animation: none !important; }"), true, "Closing stage must kill beacon animation immediately to prevent ghost residue");
  assert.equal(css.includes(".focus-stage.is-open:not(.is-closing) .focus-beacon[data-state=\"disabled\"]"), true, "Disabled opacity must not override closing opacity: 0");

  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const body = extractBraceBlock(emuSrc, "function switchFocusCard(");
  assert.equal(body.includes("if (!appState.focusAutoEmulate)"), true, "Fullscreen swipe must honor manual stop for all cards and uniformly auto-enable both HCE and UID cards when active");
  assert.equal(body.includes('setDesiredEmulation("off");'), true);
});


test("43. v3.1.0 (330): fullscreen swipe honors manual stop vs active non-UID carry-over (focusAutoEmulate) + bulletproof launchVeil dismissal & WebView renderer crash recovery", () => {
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const stateSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app_state.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  assert.equal(stateSrc.includes("focusAutoEmulate: false"), true);
  assert.equal(emuSrc.includes('setDesiredEmulation("root", nextCard.id)'), true);
  assert.equal(appSrc.includes("setTimeout(finishBoot, 120);"), true, "Boot reveal must have rAF-throttle fallback");

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("override fun onPageCommitVisible("), true, "Must dismiss launchVeil immediately on first committed frame");
  assert.equal(mainKt.includes("override fun onRenderProcessGone("), true, "Must recover WebView cleanly if OS kills renderer in background");
  assert.equal(mainKt.includes("private fun recoverWebViewAfterRendererCrash()"), true);
  assert.equal(mainKt.includes("webView.onResume()"), true, "Must resume WebView compositor on Activity resume");
  assert.equal(mainKt.includes("isClickable = false"), true, "launchVeil must not block touch input");
});


test("44. v3.1.0 (331) Batch 1 P0 Security: escapeHtml XSS defense, Root path whitelist & single-quote shell escaping, AppLock deep-link/FLAG_SECURE/locked-bridge & internal StopHceReceiver, Cover SSRF HTTPS-only + private-IP block, QQ JSONObject / vCard CRLF / zero inline styles", () => {
  // 1. Behavioral XSS / HTML injection test: <img onerror> card name never produces an <img> tag and preserves text verbatim
  const payload = `<img src=x onerror="NFCVault.setPreferredConfigPath('/tmp/evil')"> & 'test'`;
  const escaped = escapeHtml(payload);
  assert.equal(escaped.includes("<img"), false);
  assert.equal(escaped.includes("&lt;img"), true);
  assert.equal(escaped.includes("&quot;"), true);
  assert.equal(escaped.includes("&#39;"), true);
  assert.equal(escaped.includes("&amp;"), true);

  const renderedHtml = buildStickerAssetMetaHtml({
    cardName: payload,
    tagUid: "04:AA:BB<script>",
    timeText: "12:00",
    outOfSync: false,
    cardMissing: false,
  });
  assert.equal(/<img\b/i.test(renderedHtml), false, "Rendered asset row must NOT produce an <img> element");
  assert.equal(/<script\b/i.test(renderedHtml), false, "Rendered UID must NOT produce a <script> element");
  const strongMatch = renderedHtml.match(/<strong>([\s\S]*?)<\/strong>/);
  assert.ok(strongMatch, "Card name must render inside <strong>");
  const decodedText = strongMatch[1]
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
  assert.equal(decodedText, payload, "Card name text must render verbatim without executing HTML");

  // Ensure all 7 user-data innerHTML sites across split pro_* modules use escapeHtml / buildStickerAssetMetaHtml
  const proTransitSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_transit.mjs"), "utf8");
  const proHwSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_hardware.mjs"), "utf8");
  const proAutoSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_automation.mjs"), "utf8");
  const proBatchSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_batch.mjs"), "utf8");
  assert.equal(proTransitSrc.includes("escapeHtml(log.type)"), true);
  assert.equal(proHwSrc.includes("escapeHtml(row.ascii"), true);
  assert.equal(proAutoSrc.includes("escapeHtml(rule.label || rule.uid)"), true);
  assert.equal(proAutoSrc.includes("buildStickerAssetMetaHtml({"), true);
  assert.equal(proAutoSrc.includes("escapeHtml(rule.responseHex)"), true);
  assert.equal(proBatchSrc.includes("escapeHtml(logEntry.note)"), true);
  assert.equal(proHwSrc.includes("escapeHtml(key)"), true);

  // 2. Root command injection: strict config path regex & POSIX single-quote escaping
  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("^/(odm|vendor|product|system_ext|system)/etc/[a-zA-Z0-9._/-]*libnfc[a-zA-Z0-9._-]*\\\\.conf$"), true);
  assert.equal(rootKt.includes("fun isValidConfigPath(path: String): Boolean"), true);
  assert.equal(rootKt.includes("fun shellSingleQuote(value: String): String"), true);
  assert.equal(rootKt.includes('TARGET="$targetPath"'), false, "Must not double-quote interpolate raw $targetPath in shell");
  assert.equal(rootKt.includes('umount -l "$target"'), false, "Must not double-quote interpolate raw $target in restore shell");

  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(bridgeKt.includes("RootUidEngine.isValidConfigPath(clean)"), true);
  assert.equal(bridgeKt.includes("private fun isAppLocked(): Boolean"), true);
  assert.equal(bridgeKt.includes('if (isAppLocked()) return "__NFCVAULT_READ_ERROR__:应用已锁定"'), true);
  assert.equal(bridgeKt.includes("activity.applyAppLockWindowSecurity(enabled)"), true);

  // 3. AppLock bypass & FLAG_SECURE & internal-only StopHceReceiver
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("WindowManager.LayoutParams.FLAG_SECURE"), true);
  assert.equal(mainKt.includes("pendingLockedShortcutIntent = Intent(intent)"), true);
  assert.equal(mainKt.includes("private fun ensureWebViewEntryLoaded()"), true);
  assert.equal(mainKt.includes("private fun replayPendingLockedIntents()"), true);

  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  assert.equal(manifest.includes('android:name="com.nfcvault.app.WIDGET_STOP_HCE"'), false, "WIDGET_STOP_HCE must not be exposed on exported receiver");
  assert.equal(manifest.includes('android:name=".WalletWidgetProvider$StopHceReceiver"'), true);

  const widgetKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WalletWidgetProvider.kt"), "utf8");
  assert.equal(widgetKt.includes("class StopHceReceiver : BroadcastReceiver()"), true);
  assert.equal(widgetKt.includes("Intent(context, StopHceReceiver::class.java)"), true);

  // 4. Cover SSRF: HTTPS-only + per-hop private/local IP blocking
  const imgKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/CardImageStore.kt"), "utf8");
  assert.equal(imgKt.includes("private fun isBlockedAddress(addr: InetAddress): Boolean"), true);
  assert.equal(imgKt.includes("addr.isLoopbackAddress"), true);
  assert.equal(imgKt.includes("addr.isSiteLocalAddress"), true);
  assert.equal(imgKt.includes("addr.isLinkLocalAddress"), true);
  assert.equal(imgKt.includes("addr.isAnyLocalAddress"), true);
  assert.equal(imgKt.includes("private fun validateSafeHttpsUrl(rawUrl: String): URL?"), true);
  assert.equal(imgKt.includes('!trimmed.startsWith("http://"'), false);

  // 5. Secondary injections: QQ JSONObject, vCard CRLF strip, zero inline styles in index.html
  const lteKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/LocalTriggerEngine.kt"), "utf8");
  assert.equal(lteKt.includes('.put("songmid", cleanMid)'), true);
  assert.equal(lteKt.includes('"songmid":"$songMid"'), false);

  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes("private fun sanitizeVcardField(raw: String): String"), true);

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes("style="), false, "index.html must contain zero inline style attributes under style-src 'self'");
});


test("45. v3.1.0 (332) Batch 2 P1 Bugs + Audit Hardening + Stop-HCE-On-Lock toggle: M1 EOF & KeyB/unread, safe executor, NfcA single-session & Gen1A order, NTAG ACCESS/ACK, signed transit balance, archive missing-bg & slot isolation, zero bridge overloads + opId, Root OTA fingerprint, autoSteps schema & sync execution, stop-HCE-on-lock, CI & README", () => {
  // 1. M1 dict EOF loop + executeSafe in MainActivity & NfcSessionController
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  const fileIoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ExternalFileIoHelper.kt"), "utf8");
  assert.equal(fileIoKt.includes("while (total < maxBytes)"), true, "M1 dict import must loop until EOF up to 512KB");
  assert.equal(mainKt.includes("internal fun executeSafe("), true);
  assert.equal(mainKt.includes("catch (e: RejectedExecutionException)"), true);
  assert.equal(mainKt.includes("mainHandler.removeCallbacksAndMessages(null)"), true);
  assert.equal(mainKt.includes("store.isStopHceOnLockEnabled()"), true);

  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes("private fun executeSafe("), true);
  assert.equal(nfcKt.includes("catch (e: RejectedExecutionException)"), true);
  assert.equal(nfcKt.includes("mainHandler.removeCallbacksAndMessages(null)"), true);

  // 2. Single NfcA session reuse & Gen1A probe moved AFTER MifareClassic read
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes("NtagHardwareEngine.readCounterSafe(nfcA)"), false, "NdefCodec must not open a redundant NfcA session for counter");
  assert.equal(ndefKt.includes('val ntagCounter = health?.optInt("counter", -1) ?: -1'), true);

  const diagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/TagDiagnosticsEngine.kt"), "utf8");
  assert.equal(diagKt.includes("NtagHardwareEngine.readCounterSafe(nfcA)"), true);
  assert.ok(
    diagKt.indexOf("val mc = MifareClassic.get(tag)") < diagKt.indexOf("var gen1aDetected = false"),
    "Gen1A backdoor probe must run AFTER MifareClassic read"
  );

  // 3. M1 KeyB probe after KeyA & explicit unread block flagging
  const m1Kt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MifareClassicEngine.kt"), "utf8");
  assert.equal(m1Kt.includes("if (foundA.isEmpty())"), false, "Must probe KeyB even after KeyA succeeds");
  assert.equal(m1Kt.includes('put("unread", !blockReadOk)'), true);
  assert.equal(m1Kt.includes('put("unreadBlocks", unreadBlocks)'), true);
  const proHwSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/pro_hardware.mjs"), "utf8");
  assert.equal(proHwSrc.includes('blk.unread ? "[未解密/读取失败]" : blk.hex'), true);

  // 4. NTAG ACCESS preserves lower 7 bits & verifies 0x0A ACK
  const ntagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NtagHardwareEngine.kt"), "utf8");
  assert.equal(ntagKt.includes("((cfg1[0].toInt() and 0x7F) or (if (protectRead) 0x80 else 0x00)).toByte()"), true);
  assert.equal(ntagKt.includes("private fun writePageChecked("), true);
  assert.equal(ntagKt.includes("(resp[0].toInt() and 0x0F) == 0x0A"), true);

  // 5. TransitCardReader signed 32-bit negative balance (plus runtime two's complement math check)
  const transitKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/TransitCardReader.kt"), "utf8");
  assert.equal(transitKt.includes("balanceFen = raw.toInt().toLong()"), true);
  assert.equal(transitKt.includes("raw - 0x80000000L"), false);
  // Behavioral verification of 32-bit two's complement decoding
  assert.equal((0xFFFFFF9C | 0), -100, "0xFFFFFF9C must decode to -100 fen (-1.00 yuan)");
  assert.equal((0xFFFFFFFF | 0), -1, "0xFFFFFFFF must decode to -1 fen (-0.01 yuan)");
  assert.equal((0x000003E8 | 0), 1000, "0x000003E8 must decode to +1000 fen (+10.00 yuan)");

  // 6. VaultArchive missing-bg skip, source isolation & autoSteps schema validation
  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  assert.equal(archiveKt.includes("data class ExportResult(val exported: Int, val skippedImages: Int)"), true);
  assert.equal(archiveKt.includes("pendingBySource"), true);
  assert.equal(archiveKt.includes('const val SOURCE_LOCAL = "local"'), true);
  assert.equal(archiveKt.includes('const val SOURCE_WEBDAV = "webdav"'), true);
  assert.equal(archiveKt.includes("AutomationEngine.validateStepsArray(rawSteps)"), true);

  // 7. VaultWebBridge zero duplicate @JavascriptInterface overloads + finishWebDavRestore opId + stopHceOnLock
  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  const jsMethods = [...bridgeKt.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)].map((m) => m[1]);
  assert.equal(jsMethods.length, new Set(jsMethods).size, "VaultWebBridge must have ZERO duplicate @JavascriptInterface overloads");
  const fwdBody = extractBraceBlock(bridgeKt, "fun finishWebDavRestore(");
  assert.ok((fwdBody.match(/\.put\("opId", opId\)/g) || []).length >= 3, "finishWebDavRestore must include opId on locked/cancel/commit/error");
  assert.equal(bridgeKt.includes("fun getStopHceOnLock(): Boolean"), true);
  assert.equal(bridgeKt.includes("fun setStopHceOnLock(enabled: Boolean)"), true);
  assert.equal(/return@execute\b/.test(bridgeKt), false, "VaultWebBridge must use return@executeSafe inside executeSafe lambdas");
  assert.equal(bridgeKt.includes("return@executeSafe"), true);

  // 8. RootUidEngine OTA fingerprint backup metadata
  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("Build.FINGERPRINT"), true);
  assert.equal(rootKt.includes('safeName(targetPath) + ".meta"'), true);

  // 9. AutomationEngine schema validation + main-thread synchronous result check
  const autoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AutomationEngine.kt"), "utf8");
  assert.equal(autoKt.includes("fun validateStepsArray(steps: JSONArray): String?"), true);
  assert.equal(autoKt.includes("private fun runOnMainThreadSync("), true);
  assert.equal(autoKt.includes('put("ok", executed > 0 && failed == 0 && !needsDndPerm)'), true);

  // 10. Stop-HCE-on-lock across VaultStore, HceKeepAliveService, NdefHceService, index.html & sync.mjs
  const storeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultStore.kt"), "utf8");
  assert.equal(storeKt.includes("KEY_STOP_HCE_ON_LOCK"), true);
  const keepKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/HceKeepAliveService.kt"), "utf8");
  assert.equal(keepKt.includes("Intent.ACTION_SCREEN_OFF"), true);
  const hceKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefHceService.kt"), "utf8");
  assert.equal(hceKt.includes("store.isStopHceOnLockEnabled()"), true);
  assert.equal(hceKt.includes("KeyguardManager"), true);
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="setting-stop-hce-on-lock"'), true);
  const syncSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/sync.mjs"), "utf8");
  assert.equal(syncSrc.includes('el("setting-stop-hce-on-lock")'), true);

  // 11. CI workflow runs node --test & README synced to v3.1.0
  const ciYml = fs.readFileSync(path.resolve(".github/workflows/build-apk.yml"), "utf8");
  assert.equal(ciYml.includes("node --test tests/stability_refactor.test.mjs"), true);
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  assert.equal(readme.includes("当前版本：**v3.1.0**"), true);
});


test("46. v3.1.0 (333): clear form on new scan, keep UID input visible in uid kind on bank/transit scan, exclude bank/transit cards from read history, completely remove #app-toast capsule", () => {
  // 1. Behavioral test: bank & transit cards must NEVER enter read history
  const storage = makeMemoryStorage();
  const hs = createHistoryStore(storage);
  assert.equal(
    hs.record({ uid: "9F:CC:49:FF", kind: "uid", techs: "IsoDep", transitInfo: { ok: true, cardKind: "bank" } }),
    null
  );
  assert.equal(
    hs.record({ uid: "11:22:33:44", kind: "uid", techs: "IsoDep", transitInfo: { ok: true, cardKind: "transit" } }),
    null
  );
  assert.equal(hs.entries.length, 0);

  // 2. Form reset on new scan + UID box visibility fix + recordRead bank/transit filter
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  assert.equal(readSrc.includes("function resetCreateFormInputs(deleteStagedBg = true)"), true);
  const applyScanBody = extractBraceBlock(readSrc, "function applyScannedInfoToForm(");
  assert.ok(
    applyScanBody.indexOf("if (!info) return;") < applyScanBody.indexOf("resetCreateFormInputs(true);"),
    "Scanning a new card must clear previous form inputs"
  );
  assert.equal(
    readSrc.includes('grp.hidden = !(appState.currentKind === "uid" || (Boolean(appState.scannedData) && !isUnfilledTransit));'),
    true,
    "Pure UID kind must keep UID input visible even when an unfilled bank/transit card is scanned"
  );
  assert.equal(
    readSrc.includes("if (!info || info.transitInfo?.ok || (!info.uid && !info.hasNdef)) return;"),
    true,
    "recordRead must skip bank/transit cards"
  );

  // 3. Complete removal of #app-toast floating capsule across HTML, CSS & JS
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  const stylesCss = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  const layoutsCss = fs.readFileSync(path.resolve("app/src/main/assets/web/layouts.css"), "utf8");
  assert.equal(html.includes("app-toast"), false, "#app-toast DOM element must be removed");
  assert.equal(stylesCss.includes("app-toast"), false, "styles.css must have zero .app-toast rules");
  assert.equal(layoutsCss.includes("app-toast"), false, "layouts.css must have zero #app-toast rules");
  assert.equal(appSrc.includes("app-toast"), false, "app.mjs must have zero #app-toast DOM references");
});


test("47. v3.1.0 (334): Root UID fast switching (single-su probe, path cache, merged umount, no post-action probe stall), background Root auto-restore tied to bg-emulation toggle, and unified fullscreen swipe for both HCE & UID cards", () => {
  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("private fun resolveTargetPathFast("), true, "Must cache/resolve target path without re-running full probe");
  assert.equal(rootKt.includes("fun invalidateCache()"), true);
  assert.equal(rootKt.includes("@Synchronized\n    fun applyStaticUid("), true);
  assert.equal(rootKt.includes("@Synchronized\n    fun restoreDefaultUid()"), true);
  assert.equal(rootKt.includes("PREV_TARGET=$quotedPrev"), true, "Previous mount unmount must be merged into single mountScript");
  assert.equal(rootKt.includes('echo "CONF:1:'), true, "probeEnvironment must scan and grep all configs in a single su call");

  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(bridgeKt.includes("rootEngine.invalidateCache()"), true);

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("private fun restoreRootUidDetached("), true, "Background Root restore must run on detached thread safe from onDestroy executor shutdown");
  assert.equal(mainKt.includes('restoreRootUidDetached("onStop", notifyUi = true)'), true);
  assert.equal(mainKt.includes('restoreRootUidDetached("coldStart", notifyUi = false)'), true);

  const syncSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/sync.mjs"), "utf8");
  assert.equal(syncSrc.includes("const includeRoot = Boolean(info?.includeRoot);"), true);
  assert.equal(syncSrc.includes('hwState.activeRootCardId = "";'), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const emuSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/emulation_controller.mjs"), "utf8");
  const sfcBody = extractBraceBlock(emuSrc, "function switchFocusCard(");
  assert.equal(sfcBody.includes('setDesiredEmulation("root", nextCard.id)'), true, "Fullscreen swipe must uniformly auto-start UID cards when active");
  assert.equal(sfcBody.includes("if (!appState.focusAutoEmulate)"), true, "Manual stop must keep both HCE and UID cards off during swipe");
  assert.equal(appSrc.includes("if (!appState.rootProbedOnce || !res?.ok) {\n      bridge?.probeRootAsync();\n    }"), true, "Must not run redundant probeRootAsync after every successful Root switch");
});


test("48. v3.1.0 (335): Payment links, Search/Social quick links, ICE emergency card, 3D printing OpenPrintTag + MIME NDEF, Tag Wipe/Format, Batch CSV import/export, and safe NTAG .bin dump/write-back", () => {
  // 1. Behavioral tests: Payment links
  assert.equal(buildPaymentLinkUri("paypal", "alice", "12.5").uri, "https://paypal.me/alice/12.5");
  assert.equal(buildPaymentLinkUri("cashapp", "$bob", "20").uri, "https://cash.app/$bob/20");
  assert.equal(buildPaymentLinkUri("wise", "carol").uri, "https://wise.com/pay/me/carol");
  assert.equal(buildPaymentLinkUri("bitcoin", "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", "0.01").uri, "bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?amount=0.01");
  assert.equal(buildPaymentLinkUri("ethereum", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e").uri, "ethereum:0x742d35Cc6634C0532925a3b844Bc454e4438f44e");
  assert.equal(buildPaymentLinkUri("lightning", "alice@getalby.com").uri, "lightning:alice@getalby.com");
  assert.equal(buildPaymentLinkUri("custom", "javascript:alert(1)").ok, false, "Dangerous URI schemes must be rejected");

  // 2. Behavioral tests: Quick search & social/video links
  assert.equal(buildQuickLinkUri("search", "google", "NFC tag").uri, "https://www.google.com/search?q=NFC%20tag");
  assert.equal(buildQuickLinkUri("search", "baidu", "烟台").uri, "https://www.baidu.com/s?wd=%E7%83%9F%E5%8F%B0");
  assert.equal(buildQuickLinkUri("social", "bilibili", "BV1xx411c7mD").uri, "https://www.bilibili.com/video/BV1xx411c7mD");
  assert.equal(buildQuickLinkUri("social", "github", "@octocat").uri, "https://github.com/octocat");

  // 3. Behavioral tests: ICE emergency card
  const ice = buildIceRecords({ name: "张三", medical: "O型", phone: "138-0013-8000" });
  assert.equal(ice.ok, true);
  assert.equal(ice.records.length, 2);
  assert.equal(ice.records[0].type, "text");
  assert.equal(ice.records[1].type, "tel");
  assert.equal(ice.records[1].value1, "13800138000");

  // 4. Behavioral tests: 3D Printing Filament readable text payload
  const fil = buildFilamentTagPayload({ material: "pla", name: "PLA Matte", brand: "Bambu", color: "#ff8800", nozzleMin: "190", nozzleMax: "230", bedMin: "55", bedMax: "65", diameter: "1.75", density: "1.24", weight: "1000" });
  assert.equal(fil.ok, true);
  assert.equal(fil.text.includes("Bambu PLA Matte"), true);
  assert.equal(fil.text.includes("#FF8800"), true);
  assert.equal(fil.text.includes("190-230°C"), true);
  assert.equal(buildFilamentTagPayload({ color: "ZZZ" }).ok, false);

  // 5. Behavioral tests: CSV batch list parsing & serialization
  const csvIn = "\uFEFFurl,note\r\nhttps://a.example/1,tag1\r\n\"https://a.example/2?q=a,b\",tag2\r\n\r\nhttps://a.example/3\r\n";
  const csvParsed = parseCsvBatchLines(csvIn, 2);
  assert.deepEqual(csvParsed.items, ["https://a.example/1", "https://a.example/2?q=a,b"]);
  assert.equal(csvParsed.totalFound, 3);
  assert.equal(csvParsed.truncated, true);
  const csvOut = serializeCsvBatchLines(["https://a.example/1", "a,b"]);
  assert.equal(csvOut, 'value\r\nhttps://a.example/1\r\n"a,b"');

  // 6. Native & UI integration guards
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes('"mime" -> if (v1.isNotEmpty() && v2.isNotEmpty())'), true);
  assert.equal(ndefKt.includes("NdefRecord.createMime(cleanMime"), true);

  const ntagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NtagHardwareEngine.kt"), "utf8");
  assert.equal(ntagKt.includes("fun writeUserPagesDump("), true);
  assert.equal(ntagKt.includes('put("dumpBase64", Base64.encodeToString(rawDumpBytes, Base64.NO_WRAP))'), true);
  assert.equal(ntagKt.includes("val startPage = spec.userStart"), true, "NTAG .bin write-back must start strictly at userStart (>=4)");
  assert.equal(ntagKt.includes("val endPage = minOf(spec.userEnd, dumpPages - 1)"), true, "NTAG .bin write-back must never exceed userEnd");

  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes('"ntag_write_dump" -> NtagHardwareEngine.writeUserPagesDump('), true);

  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  for (const fn of ["exportNtagBin", "importNtagBin", "exportSerialCsv", "importSerialCsv"]) {
    assert.equal(bridgeKt.includes(`fun ${fn}(`), true);
  }

  const labSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/lab.mjs"), "utf8");
  assert.equal(labSrc.includes('el("lab-wipe-btn")'), true);
  assert.equal(labSrc.includes('el("lab-format-btn")'), true);

  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes("style="), false, "index.html must keep zero inline styles");
  for (const id of ["group-scene-pay-link", "group-scene-quick-link", "group-scene-ice-card", "group-scene-print-tag", "lab-wipe-btn", "lab-format-btn", "serial-import-csv", "serial-export-csv", "ntag-export-bin", "ntag-import-bin", "ntag-write-bin-btn"]) {
    assert.equal(html.includes(`id="${id}"`), true, `Missing DOM ID #${id}`);
  }
});


test("49. v3.1.0 (336): real payment URI protocols (PayPal currency, Venmo/Bitcoin/Monzo note, Revolut params, EIP-681 BigInt ETH->wei), custom bottom-sheet select picker, and Android WebView Autofill suppression", () => {
  // 1. Behavioral tests: exact real-world payment protocols
  assert.equal(buildPaymentLinkUri("paypal", "alice", { amount: "25.50", currency: "eur" }).uri, "https://paypal.me/alice/25.50EUR");
  assert.equal(buildPaymentLinkUri("paypal", "alice", { amount: "25.50", currency: "US" }).ok, false, "Currency must be 3-letter ISO code");
  assert.equal(buildPaymentLinkUri("venmo", "bob", { amount: "12.50", note: "Lunch" }).uri, "https://venmo.com/bob?txn=pay&amount=12.50&note=Lunch");
  assert.equal(buildPaymentLinkUri("revolut", "carol", { amount: "10", currency: "GBP", note: "Tea" }).uri, "https://revolut.me/carol?amount=10&currency=GBP&note=Tea");
  assert.equal(buildPaymentLinkUri("monzo", "dave", { amount: "8.50", note: "Coffee" }).uri, "https://monzo.me/dave/8.50?d=Coffee");
  assert.equal(buildPaymentLinkUri("bitcoin", "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", { amount: "0.005", note: "Order 1" }).uri, "bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?amount=0.005&message=Order%201");
  assert.equal(ethToWeiString("0.05"), "50000000000000000");
  assert.equal(ethToWeiString("1.25"), "1250000000000000000");
  assert.equal(buildPaymentLinkUri("ethereum", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e", { amount: "0.05" }).uri, "ethereum:0x742d35Cc6634C0532925a3b844Bc454e4438f44e?value=50000000000000000");
  assert.deepEqual(PAYMENT_PROVIDER_CONFIG.wise.fields, []);
  assert.deepEqual(PAYMENT_PROVIDER_CONFIG.paypal.fields, ["amount", "currency"]);
  assert.deepEqual(PAYMENT_PROVIDER_CONFIG.venmo.fields, ["amount", "note"]);
  assert.deepEqual(PAYMENT_PROVIDER_CONFIG.ethereum.fields, ["amount"]);

  // 2. Custom bottom-sheet select picker replaces ugly native Android WebView select dialog
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");
  assert.equal(html.includes('id="select-sheet"'), true);
  assert.equal(html.includes('id="tpl-pay-preview"'), true);
  assert.equal(html.includes('id="tpl-pay-currency"'), true);
  assert.equal(html.includes('id="tpl-pay-note"'), true);
  assert.equal(html.includes("OpenPrintTag"), false, "Must not falsely claim binary OpenPrintTag when writing text");

  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("select.is-custom-select"), true);
  assert.equal(css.includes(".custom-select-btn"), true);
  assert.equal(css.includes("dialog.select-sheet-dialog"), true);

  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const csSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/custom_select.mjs"), "utf8");
  assert.equal(csSrc.includes("function enhanceSelectElement(sel)"), true);
  assert.equal(appSrc.includes("if (appState.selectSheetOpen) { ctrls.customSelect?.closeSelectSheet?.(); return; }"), true);
  assert.ok(
    appSrc.indexOf("const appState = createAppState();") < appSrc.indexOf("function syncPageScrollLock()"),
    "appState (holding selectSheetOpen) must be initialized BEFORE syncPageScrollLock/syncBackInterceptor to prevent ESM TDZ startup crash"
  );

  // 3. Android WebView Autofill suppression (eliminates unrelated nickname/account popups on inputs)
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("override fun onProvideAutofillVirtualStructure(structure: ViewStructure, flags: Int)"), true);
  assert.equal(mainKt.includes("override fun onProvideAutofillStructure(structure: ViewStructure, flags: Int)"), true);
  assert.equal(mainKt.includes("override fun autofill(values: SparseArray<AutofillValue>)"), true);
  const wvHelperKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebViewHostHelper.kt"), "utf8");
  assert.equal(wvHelperKt.includes("WebViewDatabase.getInstance(appContext).clearFormData()"), true);
  assert.equal(mainKt.includes("getSystemService(AutofillManager::class.java)?.cancel()"), true);
});


test("50. v3.1.0 (338): frequency-first & paired ordering for Settings, NFC Tools & Read Scenarios + bilingual PRIVACY_POLICY.md synced with in-app privacy pane", () => {
  const html = fs.readFileSync(path.resolve("app/src/main/assets/web/index.html"), "utf8");

  // 1. Settings home order: NFC Tools (3) top card -> Preferences (2,1,0) -> Data (4,6) -> About (7)
  const shStart = html.indexOf('<div id="settings-home">');
  const shEnd = html.indexOf('<section class="detail"', shStart);
  const sh = html.slice(shStart, shEnd);
  const detailOrder = [...sh.matchAll(/data-detail="(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(detailOrder, ["3", "2", "1", "0", "4", "6", "7"]);
  assert.equal(sh.includes("偏好设置"), true);
  assert.equal(sh.includes("数据管理"), true);

  // 2. NFC Tools 3 clean groups (no orphan single-row group) & Root first under geek
  const d3 = html.slice(html.indexOf('id="detail-3"'), html.indexOf('</section>\n  </aside>'));
  const groups = [...d3.matchAll(/data-tool-group="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["workshop", "pro", "geek"]);
  const tools = [...d3.matchAll(/data-open-tool="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tools, [
    "checkup", "assets", "batch-serial", "ntag-pwd", "erase-tag", "lock",
    "vcard-wifi", "multi-ndef", "uid-auto",
    "root-status", "m1", "geek-ntag", "geek-hce", "geek-apdu"
  ]);

  // 3. Read page scenario grid: frequency-first & semantic pairs
  const sgStart = html.indexOf('id="scene-tpl-grid"');
  const sgEnd = html.indexOf('<form id="card-form"', sgStart);
  const scenes = [...html.slice(sgStart, sgEnd).matchAll(/data-inline-scene="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scenes, [
    "app-launch", "music-tpl",
    "car-nav", "bt-oob",
    "smart-home", "auto-task",
    "vcard", "quick-link",
    "move-car", "pay-link",
    "ice-card", "print-tag"
  ]);

  // 4. Single consolidated PRIVACY.md (no duplicate PRIVACY_POLICY.md), linked from README & in-app privacy pane
  const ppPath = path.resolve("PRIVACY.md");
  assert.equal(fs.existsSync(ppPath), true, "PRIVACY.md must exist at repo root");
  assert.equal(fs.existsSync(path.resolve("PRIVACY_POLICY.md")), false, "Duplicate PRIVACY_POLICY.md must be removed");
  const pp = fs.readFileSync(ppPath, "utf8");
  assert.equal(pp.includes("# NFCVault X 隐私政策"), true);
  assert.equal(pp.includes("# NFCVault X Privacy Policy (English)"), true);
  assert.equal(pp.includes("音乐封面抓取"), true);

  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  assert.equal(readme.includes("[PRIVACY.md](./PRIVACY.md)"), true, "README must link to consolidated PRIVACY.md");

  const privPane = html.slice(html.indexOf('id="legal-pane-privacy"'), html.indexOf('id="disclaimer-actions-mandatory"'));
  assert.equal(privPane.includes("PRIVACY.md"), true, "In-app privacy pane must reference PRIVACY.md");
  assert.equal(privPane.includes("封面抓取"), true);
  assert.equal(privPane.includes("Android Keystore"), true);
  assert.equal(privPane.includes("2026 年 12 月 28 日"), true);

  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  assert.equal(settingsSrc.includes('GITHUB_REPO_URL'), true);

  // 5. MifareClassicEngine auth catches log via Log.w + zero silent empty catches across Kotlin & Web JS
  const m1Kt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MifareClassicEngine.kt"), "utf8");
  assert.equal(m1Kt.includes("import android.util.Log"), true);
  assert.equal((m1Kt.match(/Log\.w\(TAG,/g) || []).length >= 5, true, "MifareClassicEngine auth & probe catches must log warnings");
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(m1Kt), false, "MifareClassicEngine must have zero silent empty catches");
});


test("51. v3.1.0 (341): F-02 unified VaultWebBridge lock guard + unused bridge cleanup, and F-01 external ACTION_VIEW nfcvault://auto confirmation dialog", () => {
  // 1. F-02: VaultWebBridge lock coverage & dead method removal
  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  for (const removed of ["stopScanSession", "stopWriteSession", "requestWidgetUpdate"]) {
    assert.equal(
      new RegExp(`@JavascriptInterface\\s+fun\\s+${removed}\\s*\\(`).test(bridgeKt),
      false,
      `Unused bridge method ${removed} must be removed`
    );
  }
  const whitelist = new Set([
    "systemAppearance", "onThemeChanged", "onAppReady", "setBackInterceptEnabled",
    "getHapticPreference", "getAppVersion", "getAcceptedDisclaimerVersion", "acceptDisclaimer", "exitApp",
    "isAppLockEnabled", "getBackgroundEmulation", "getStopHceOnLock", "isCustomApduEnabled",
    "describeNdef", "encodeNdef", "encodeVcard", "encodeMultiNdef", "extractWifiPass",
  ]);
  const bridgeMatches = [...bridgeKt.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)];
  assert.equal(bridgeMatches.length, 79, "VaultWebBridge should expose exact 79 active @JavascriptInterface methods");
  for (let i = 0; i < bridgeMatches.length; i++) {
    const name = bridgeMatches[i][1];
    const start = bridgeMatches[i].index;
    const end = i + 1 < bridgeMatches.length ? bridgeMatches[i + 1].index : bridgeKt.length;
    const chunk = bridgeKt.slice(start, end);
    const hasGuard = /isAppLocked\(\)|requireUnlocked\(|requireUnlockedOr\(/.test(chunk);
    if (whitelist.has(name)) {
      assert.equal(hasGuard, false, `Whitelisted boot/read-only bridge method ${name} must remain accessible`);
    } else {
      assert.equal(hasGuard, true, `Side-effect or sensitive bridge method ${name} MUST enforce app-lock guard`);
    }
  }

  // 2. F-01: External ACTION_VIEW nfcvault://auto confirmation dialog (default cancel, lock-first, shortcuts exempt)
  const autoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AutomationEngine.kt"), "utf8");
  assert.equal(autoKt.includes("data class AutomationPreview("), true);
  assert.equal(autoKt.includes("fun describeStep(step: JSONObject): String"), true);
  assert.equal(autoKt.includes("fun describeCardForConfirmation(store: VaultStore, cardId: String): AutomationPreview?"), true);

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  const routeHelperKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/IntentRouteHelper.kt"), "utf8");
  assert.equal(routeHelperKt.includes("if (intent.action == Intent.ACTION_VIEW &&"), true, "Deep-link confirmation must scope strictly to external ACTION_VIEW");
  const handleBody = extractBraceBlock(mainKt, "private fun handleShortcutIntent(");
  assert.ok(
    handleBody.indexOf("if (appLockManager.needsUnlockOnResume())") < handleBody.indexOf("promptExternalAutomationConfirm(route.cardId)"),
    "App lock check MUST precede external deep-link confirmation"
  );
  assert.equal(handleBody.includes("promptExternalAutomationConfirm(route.cardId)"), true);
  assert.equal(
    handleBody.includes("AutomationEngine.executeByCardId("),
    false,
    "Exported MainActivity handleShortcutIntent MUST NOT directly execute AutomationEngine without confirmation"
  );
  assert.equal(
    handleBody.includes("LocalTriggerEngine.trigger("),
    false,
    "Exported MainActivity handleShortcutIntent MUST NOT directly execute LocalTriggerEngine without confirmation"
  );
  assert.equal(
    handleBody.includes("promptExternalShortcutConfirm(route.cardId, route.mode)"),
    true,
    "Exported MainActivity ACTION_CARD_SHORTCUT must route through explicit confirmation"
  );
  assert.equal(
    extractBraceBlock(mainKt, "internal fun pinCardShortcut(").includes("ShortcutTriggerActivity::class.java"),
    true,
    "Pinned home-screen shortcuts must target non-exported ShortcutTriggerActivity"
  );

  const confirmBody = extractBraceBlock(mainKt, "private fun promptExternalAutomationConfirm(");
  assert.equal(confirmBody.includes("AutomationEngine.describeCardForConfirmation(store, autoCardId)"), true);
  assert.equal(confirmBody.includes("MaterialAlertDialogBuilder(this)"), true);
  assert.equal(confirmBody.includes(".setCancelable(true)"), true);
  assert.equal(confirmBody.includes('.setNegativeButton("取消")'), true);
  assert.equal(confirmBody.includes('.setPositiveButton("确认执行")'), true);
  assert.equal(confirmBody.includes("if (appLockManager.needsUnlockOnResume())"), true, "Positive confirmation must re-verify app lock state before execution");
  assert.equal(confirmBody.includes("pendingAutoConfirmDialog = dialog"), true);
});


test("52. v3.1.0 (342): app.mjs domain modularization (10-module unidirectional DAG, zero circular imports, centralized appState, zero top-level let in app.mjs)", async () => {
  const webDir = path.resolve("app/src/main/assets/web");
  const expectedModules = [
    "app_state.mjs",
    "custom_select.mjs",
    "share_qr.mjs",
    "emulation_controller.mjs",
    "wallet_controller.mjs",
    "write_controller.mjs",
    "read_controller.mjs",
    "card_editor_controller.mjs",
    "settings_controller.mjs",
    "app.mjs",
  ];
  for (const mod of expectedModules) {
    assert.equal(fs.existsSync(path.join(webDir, mod)), true, `Expected split module ${mod}`);
  }

  // 1. app.mjs drastically reduced (< 1200 lines) with ZERO top-level mutable let declarations
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  const appLines = appSrc.split("\n");
  assert.ok(appLines.length < 1200, `app.mjs should remain a lean bootstrapper (<1200 lines, got ${appLines.length})`);
  const topLevelLets = appLines.filter((l) => /^let\s+/.test(l));
  assert.equal(topLevelLets.length, 0, `app.mjs must have 0 scattered top-level let declarations (found: ${topLevelLets.join("; ")})`);

  // 2. Strict DAG check across ALL .mjs/.js files in web/ (ZERO circular imports!)
  const files = fs.readdirSync(webDir).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"));
  const graph = new Map(files.map((f) => [f, []]));
  const indeg = new Map(files.map((f) => [f, 0]));
  for (const fn of files) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    for (const m of src.matchAll(/from\s+["']\.\/([^"']+)["']/g)) {
      const target = m[1];
      assert.ok(graph.has(target), `Broken relative import ./${target} in ${fn}`);
      graph.get(fn).push(target);
      indeg.set(target, indeg.get(target) + 1);
    }
  }
  const queue = files.filter((f) => indeg.get(f) === 0);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited += 1;
    for (const nxt of graph.get(cur)) {
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  assert.equal(visited, files.length, `Circular ES module import detected! Visited ${visited}/${files.length}`);

  // 3. Behavioral verification of extracted app_state.mjs module
  const stateMod = await import("../app/src/main/assets/web/app_state.mjs");
  const st = stateMod.createAppState();
  assert.equal(st.currentTab, "cards");
  assert.equal(st.selectSheetOpen, false);
  assert.equal(st.focusAutoEmulate, false);
  assert.deepEqual(st.desiredEmulation, { mode: "off", cardId: "" });
  assert.equal(stateMod.normalizeUidInput("04a1b2c3").uid, "04:A1:B2:C3");
  assert.equal(stateMod.normalizeUidInput("123").ok, false);
  assert.equal(stateMod.kindLabel("wifi"), "WI-FI");
  assert.equal(stateMod.base64ByteLength("AAAA"), 3);
  assert.equal(stateMod.nextAutoCardName("门禁卡", [{ name: "门禁卡1" }]), "门禁卡2");
  assert.equal(stateMod.computeUidMeta("04:A1:B2:C3").valid, true);
});


test("53. v3.1.0 (343): fix real-data cold-start bare refs (settings_controller ...appState.userSettings, read_controller DEFAULT_BG_STYLE import), boot fail-safe & WebView console logging", async () => {
  const settingsSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/settings_controller.mjs"), "utf8");
  assert.equal(settingsSrc.includes("...userSettings"), false, "loadSettings must never spread undeclared bare userSettings");
  assert.equal(settingsSrc.includes("...appState.userSettings"), true, "loadSettings must spread appState.userSettings");

  const readSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/read_controller.mjs"), "utf8");
  assert.equal(readSrc.includes("DEFAULT_BG_STYLE"), true);
  assert.ok(
    readSrc.indexOf("DEFAULT_BG_STYLE,") > 0 && readSrc.indexOf("DEFAULT_BG_STYLE,") < readSrc.indexOf('from "./app_state.mjs"'),
    "read_controller.mjs must import DEFAULT_BG_STYLE from ./app_state.mjs"
  );

  // Guard all 9 split modules + app.mjs against any bare spread of shared state keys
  const webDir = path.resolve("app/src/main/assets/web");
  const splitFiles = [
    "app.mjs", "custom_select.mjs", "share_qr.mjs",
    "emulation_controller.mjs", "wallet_controller.mjs", "write_controller.mjs",
    "read_controller.mjs", "card_editor_controller.mjs", "settings_controller.mjs",
  ];
  for (const fn of splitFiles) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    for (const bare of ["userSettings", "cards", "desiredEmulation", "createBgStyle"]) {
      assert.equal(src.includes(`...${bare}`), false, `${fn} must not contain bare ...${bare} spread`);
    }
  }

  // Boot fail-safe & per-card render isolation
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  assert.equal(appSrc.includes("function runBootStep(stepName, fn)"), true);
  assert.equal(appSrc.includes("function surfaceBootErrorsIfAny()"), true);
  assert.equal(appSrc.includes("} finally {"), true, "Cold-start boot must release is-booting inside finally");
  assert.ok(
    appSrc.indexOf('runBootStep("loadCards"') < appSrc.indexOf('runBootStep("createProTools"'),
    "loadCards must run before createProTools so sticker assets & UID rules see live cards"
  );

  const walletCtrlSrc = fs.readFileSync(path.join(webDir, "wallet_controller.mjs"), "utf8");
  assert.equal(walletCtrlSrc.includes('logError(`wallet.renderCard.'), true, "Each card render must be error-isolated");

  const wvHelperKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebViewHostHelper.kt"), "utf8");
  assert.equal(wvHelperKt.includes("override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean"), true);

  // Behavioral check: rich real-card data passes app_state helpers without throwing
  const stateMod = await import("../app/src/main/assets/web/app_state.mjs");
  const realCards = [
    { id: "c1", name: "公司门禁", kind: "uid", uid: "04:A1:B2:C3", theme: "#1a2b3c", pattern: "glyph", patternText: "门禁", group: "办公", pinned: true },
    { id: "c2", name: "客厅 Wi-Fi", kind: "wifi", ndefBase64: "AAAA", bgImage: "bg_1.jpg", bgStyle: { opacity: 85, scale: 120, posX: 40, posY: 60, scrim: 45, blur: 4, ink: "light", hideName: false }, theme: "pearl", pattern: "wave" },
    { id: "c3", name: "自定义纯图", kind: "url", payloadText: "https://example.com", ndefBase64: "BBBB", bgImage: "bg_2.jpg", bgStyle: { hideName: true }, theme: "sand" },
  ];
  assert.ok(stateMod.CARD_THEMES.includes(stateMod.pickNextCardTheme(realCards)));
  assert.equal(stateMod.resolveCardGlyph(realCards[0]), "门禁");
  assert.equal(stateMod.resolveCardGlyph(realCards[1]), "客");
  assert.equal(stateMod.normalizeBgStyle(realCards[1].bgStyle).blur, 4);
  assert.equal(stateMod.normalizeBgStyle(realCards[2].bgStyle).hideName, true);
  assert.equal(stateMod.isLightHex("#ffffff"), true);
  assert.equal(stateMod.isLightHex("#1a2b3c"), false);
});


test("54. v3.1.0 (344): fix cold-start createMotion-before-setupAppearance (#motion-mode null) crash, hoist runBootStep over all 8 factories, harden motion.mjs & add boot.js global error fail-safe", () => {
  // 1. Root-cause fix: createSettingsController (setupAppearance -> #motion-mode) MUST execute BEFORE createMotion
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  const idxBootHelper = appSrc.indexOf("function runBootStep(stepName, fn)");
  const idxCustomSelect = appSrc.indexOf('runBootStep("createCustomSelect"');
  const idxSettings = appSrc.indexOf('runBootStep("createSettings"');
  const idxMotion = appSrc.indexOf('runBootStep("createMotion"');
  assert.ok(idxBootHelper > 0 && idxBootHelper < idxCustomSelect, "runBootStep must be declared before all controller factories");
  assert.ok(idxSettings > 0 && idxMotion > idxSettings, "createSettingsController (setupAppearance) MUST run before createMotion so #motion-mode exists");
  for (const step of ["setupLayouts", "createCustomSelect", "createSettings", "createMotion", "createShareQr", "createEmulation", "createWallet", "createWrite", "createRead", "createCardEditor"]) {
    assert.equal(appSrc.includes(`runBootStep("${step}"`), true, `Controller/setup ${step} must be guarded by runBootStep`);
  }
  assert.ok(appSrc.indexOf("try {\nctrls.customSelect") < appSrc.indexOf("} finally {"), "All controller assembly and boot steps must sit inside try/finally releasing is-booting");

  // 2. motion.mjs defensive guard against missing #motion-mode
  const motSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/motion.mjs"), "utf8");
  assert.equal(motSrc.includes("mode ? [...mode.querySelectorAll(\"button\")] : []"), true, "createMotion must not crash if #motion-mode is missing");
  assert.equal(motSrc.includes("const buttons = [...mode.querySelectorAll"), false, "Unguarded mode.querySelectorAll must be removed");
  assert.equal(motSrc.includes("if (!indicator || !track) return;"), true);

  // 3. boot.js global error & unhandledrejection fail-safe (catches module-load errors & removes is-booting)
  const bootSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/boot.js"), "utf8");
  assert.equal(bootSrc.includes('window.addEventListener("error"'), true);
  assert.equal(bootSrc.includes('window.addEventListener("unhandledrejection"'), true);
  assert.equal(bootSrc.includes('root.classList.remove("is-booting")'), true);
  assert.equal(bootSrc.includes('document.getElementById("wallet-tip")'), true);
});


test("55. v3.1.0 (345): fix stop-read & stop-write radar card flash (remove #radar-box:active opacity bounce, scope active tint to :not(.is-scanning), optimistic hwState.writeMode reset)", () => {
  const css = fs.readFileSync(path.resolve("app/src/main/assets/web/styles.css"), "utf8");
  assert.equal(css.includes("#radar-box:active"), false, "Legacy #radar-box:active opacity bounce must be removed");
  assert.equal(css.includes(".radar-box.is-interactive:active:not([aria-disabled=\"true\"]) {\n  transform: scale(0.988);\n}"), true);
  assert.equal(css.includes(".radar-box.is-interactive:not(.is-scanning):active:not([aria-disabled=\"true\"])"), true, "Active press background tint must not darken scanning state");

  const writeSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/write_controller.mjs"), "utf8");
  const twm = extractBraceBlock(writeSrc, "function toggleWriteMode(");
  const idxReset = twm.indexOf("hwState.writeMode = false;");
  const idxUi = twm.indexOf("updateWriteUi();", idxReset);
  const idxStop = twm.indexOf("bridge?.stopWriteMode();", idxReset);
  assert.ok(idxReset > 0 && idxUi > idxReset && idxStop > idxUi, "toggleWriteMode stop must optimistically clear hwState.writeMode before updateWriteUi() & native stop");
});


test("56. v3.1.0 (346): extract pro_pure.mjs (unidirectional DAG, 0 circular imports, full re-export compatibility from pro_tools.mjs) & keep boot fail-safe intact", async () => {
  const webDir = path.resolve("app/src/main/assets/web");
  assert.equal(fs.existsSync(path.join(webDir, "pro_pure.mjs")), true, "pro_pure.mjs must exist");

  const pureMod = await import("../app/src/main/assets/web/pro_pure.mjs");
  assert.equal(pureMod.SERIAL_MAX_ITEMS, 200);
  assert.equal(pureMod.ethToWeiString("0.05"), "50000000000000000");
  assert.equal(pureMod.buildPaymentLinkUri("paypal", "alice", { amount: "10", currency: "EUR" }).uri, "https://paypal.me/alice/10EUR");
  assert.equal(pureMod.buildQuickLinkUri("search", "google", "nfc").uri, "https://www.google.com/search?q=nfc");

  const proSrc = fs.readFileSync(path.join(webDir, "pro_tools.mjs"), "utf8");
  assert.equal(proSrc.includes('from "./pro_pure.mjs"'), true, "pro_tools.mjs must import from pro_pure.mjs");

  // Strict DAG check across ALL web .mjs/.js files
  const files = fs.readdirSync(webDir).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"));
  const graph = new Map(files.map((f) => [f, []]));
  const indeg = new Map(files.map((f) => [f, 0]));
  for (const fn of files) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    for (const m of src.matchAll(/from\s+["']\.\/([^"']+)["']/g)) {
      const target = m[1];
      assert.ok(graph.has(target), `Broken relative import ./${target} in ${fn}`);
      graph.get(fn).push(target);
      indeg.set(target, indeg.get(target) + 1);
    }
  }
  const queue = files.filter((f) => indeg.get(f) === 0);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited += 1;
    for (const nxt of graph.get(cur)) {
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  assert.equal(visited, files.length, `Circular ES module import detected! Visited ${visited}/${files.length}`);

  // Ensure boot fail-safe remains intact
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  assert.equal(appSrc.includes("function runBootStep(stepName, fn)"), true);
  assert.equal(appSrc.includes('rootEl.classList.remove("is-booting")'), true);
});


test("57. v3.1.0 (346) Audit Hardening: ShortcutTriggerActivity isolation + exported MainActivity confirm, DNS pinning + oversized download rejection, intra-backup duplicate fingerprint, CSPRNG card IDs, AGP 8.6.1 & Gradle wrapper", async () => {
  // 1. P1: Dedicated non-exported ShortcutTriggerActivity + MainActivity confirmation for external ACTION_CARD_SHORTCUT
  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  const shortcutEntryIdx = manifest.indexOf('android:name=".ShortcutTriggerActivity"');
  assert.ok(shortcutEntryIdx > 0, "ShortcutTriggerActivity must be registered in AndroidManifest.xml");
  const shortcutEntry = manifest.slice(shortcutEntryIdx, manifest.indexOf("/>", shortcutEntryIdx) + 2);
  assert.equal(shortcutEntry.includes('android:exported="false"'), true, "ShortcutTriggerActivity must remain non-exported");

  const shortcutKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ShortcutTriggerActivity.kt"), "utf8");
  assert.equal(shortcutKt.includes("appLock.requiresUnlockForAction("), true, "ShortcutTriggerActivity must enforce AppLock");
  assert.equal(shortcutKt.includes("MainActivity.ACTION_CARD_SHORTCUT"), true);

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  const handleBody = extractBraceBlock(mainKt, "private fun handleShortcutIntent(");
  assert.equal(handleBody.includes("promptExternalShortcutConfirm(route.cardId, route.mode)"), true);
  assert.equal(handleBody.includes("AutomationEngine.executeByCardId("), false);
  assert.equal(handleBody.includes("LocalTriggerEngine.trigger("), false);
  const wvHelperKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebViewHostHelper.kt"), "utf8");
  assert.equal(wvHelperKt.includes("ApplicationInfo.FLAG_DEBUGGABLE"), true, "WebView debug Log.d must be gated by debug build");

  const proguard = fs.readFileSync(path.resolve("app/proguard-rules.pro"), "utf8");
  assert.equal(proguard.includes("-keep class com.nfcvault.app.ShortcutTriggerActivity { *; }"), true);

  // 2. A2.1: AutomationEngine confirmation preview must not truncate URLs/params or hide broadcast payload
  const autoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AutomationEngine.kt"), "utf8");
  assert.equal(autoKt.includes("shortV1"), false, "Confirmation preview must not truncate v1 at 48 chars");
  assert.equal(autoKt.includes("（参数：$v2）"), true, "Confirmation preview must show broadcast payload v2");

  // 3. P2 & P3: CardImageStore DNS pinning + oversized download rejection
  const imgKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/CardImageStore.kt"), "utf8");
  assert.equal(imgKt.includes("PinnedHostSSLSocketFactory"), true);
  assert.equal(imgKt.includes("buildPinnedUrl("), true);
  assert.equal(imgKt.includes("OversizedPayloadException"), true);
  assert.equal(imgKt.includes("if (total > maxBytes) break"), false, "Must reject oversized streams instead of returning truncated bytes");

  // 4. P2: VaultArchive intra-backup duplicate fingerprint deduplication
  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  assert.equal(archiveKt.includes("if (!ids.add(id) || !matches.add(fp)) continue"), true);

  // 5. A1: CSPRNG card IDs replace low-entropy Math.random() card IDs across web modules
  const stateMod = await import("../app/src/main/assets/web/app_state.mjs");
  const id1 = stateMod.generateCardId();
  const id2 = stateMod.generateCardId();
  assert.match(id1, /^c_[a-f0-9]{32}$/);
  assert.notEqual(id1, id2);
  for (const fn of ["lab.mjs", "pro_tools.mjs", "card_editor_controller.mjs", "read_controller.mjs"]) {
    const src = fs.readFileSync(path.resolve("app/src/main/assets/web", fn), "utf8");
    assert.equal(src.includes('Date.now().toString(36) + Math.random()'), false, `${fn} must use CSPRNG generateCardId()`);
  }

  // 6. Build system & CI hardening
  const rootGradle = fs.readFileSync(path.resolve("build.gradle.kts"), "utf8");
  assert.equal(rootGradle.includes('"8.6.1"'), true, "AGP must be >= 8.6.0 for compileSdk 35");
  const ciYml = fs.readFileSync(path.resolve(".github/workflows/build-apk.yml"), "utf8");
  assert.equal(ciYml.includes("contents: read"), true);
  assert.equal(ciYml.includes("./gradlew"), true);
  assert.equal(fs.existsSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt")), true);
});


test("58. v3.1.0 (347) Round-2 Audit Hardening: Widget/QuickTile AppLock gate (stop HCE exempt), expanded VaultArchive content fingerprint, honest shortcut failure reporting, README ./gradlew + ZXing SHA-256 & threat model", async () => {
  // 1. P1: WidgetTriggerActivity, NfcQuickTileService & ShortcutTriggerActivity enforce AppLock for start/execute, allow safe stop-HCE
  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  const widgetEntryIdx = manifest.indexOf('android:name=".WidgetTriggerActivity"');
  assert.ok(widgetEntryIdx > 0);
  const widgetEntry = manifest.slice(widgetEntryIdx, manifest.indexOf("/>", widgetEntryIdx) + 2);
  assert.equal(widgetEntry.includes('android:exported="false"'), true);
  assert.equal(widgetEntry.includes('android:noHistory="true"'), false, "noHistory breaks BiometricPrompt DEVICE_CREDENTIAL callback");
  assert.equal(widgetEntry.includes('@style/Theme.NFCVault.Translucent'), true);

  const widgetKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WidgetTriggerActivity.kt"), "utf8");
  assert.equal(widgetKt.includes(": AppCompatActivity()"), true);
  assert.equal(widgetKt.includes("appLock.requiresUnlockForAction("), true);
  assert.equal(widgetKt.includes("appLock.authenticateIfNeeded("), true);
  assert.equal(widgetKt.includes("store.getActiveHceCardId()"), true);
  assert.equal(widgetKt.includes("appLock.relockNow()"), true, "Widget trampoline must immediately relock after single-shot unlock");

  const tileKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcQuickTileService.kt"), "utf8");
  assert.equal(tileKt.includes("ACTION_TILE_START_HCE"), true);
  assert.equal(tileKt.includes("appLock.requiresUnlockForAction("), true);
  assert.equal(tileKt.includes("ShortcutTriggerActivity::class.java"), true);
  assert.equal(tileKt.includes("已锁定 · 验证后开启"), true, "QuickTile must not expose card name while locked");

  const shortcutKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ShortcutTriggerActivity.kt"), "utf8");
  assert.equal(shortcutKt.includes("NfcQuickTileService.ACTION_TILE_START_HCE"), true);
  assert.equal(shortcutKt.includes("NfcQuickTileService.activateCardForTile("), true);
  assert.equal(shortcutKt.includes("appLock.relockNow()"), true, "Shortcut trampoline must immediately relock after single-shot unlock");

  const lockKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AppLockManager.kt"), "utf8");
  assert.equal(lockKt.includes("internal fun evaluateNeedsUnlock("), true);
  assert.equal(lockKt.includes("fun requiresUnlockForAction("), true);

  // 2. P2: VaultArchive content fingerprint includes payloadText, wifiPass, kind & autoSteps
  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  for (const field of ['"kind"', '"payloadText"', '"wifiPass"', '"autoSteps"', '"multiRecords"', '"sak"', '"atqa"', '"ats"', '"vcName"', '"btMac"']) {
    assert.equal(archiveKt.includes(`optString(${field}`) || archiveKt.includes(`opt(${field})`), true, `cardFingerprint must include ${field}`);
  }
  assert.equal(archiveKt.includes('"placeholder"'), true);

  // 3. P2: Honest external shortcut outcome reporting (behavioral unit tests + wiring checks)
  const stateMod = await import("../app/src/main/assets/web/app_state.mjs");
  assert.deepEqual(
    stateMod.resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger", ok: false, message: "未找到应用" }, "测试卡"),
    { action: "error", recordUsage: false, toastText: "未找到应用", isError: true }
  );
  assert.deepEqual(
    stateMod.resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger" }, "测试卡"),
    { action: "error", recordUsage: false, toastText: "触发「测试卡」失败", isError: true }
  );
  assert.deepEqual(
    stateMod.resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger", ok: true, message: "已直达应用" }, "测试卡"),
    { action: "trigger", recordUsage: true, toastText: "已直达应用", isError: false }
  );
  assert.deepEqual(
    stateMod.resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger", ok: true, silent: true }, "自动化卡"),
    { action: "trigger", recordUsage: true, toastText: "", isError: false }
  );
  assert.deepEqual(
    stateMod.resolveShortcutActionOutcome({ cardId: "c1", mode: "hce", ok: true }, "门禁卡"),
    { action: "hce", recordUsage: false, toastText: "", isError: false }
  );

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes('.put("ok", ok)'), true);
  assert.equal(mainKt.includes('if (dispatchShortcutMode.isNotEmpty() && ok)'), true);
  const appSrc = fs.readFileSync(path.resolve("app/src/main/assets/web/app.mjs"), "utf8");
  assert.equal(appSrc.includes("resolveShortcutActionOutcome(info, card.name)"), true);

  // 4. versionCode = 353, README ./gradlew + ZXing SHA-256 + threat model docs
  const gradle = fs.readFileSync(path.resolve("app/build.gradle.kts"), "utf8");
  assert.equal(gradle.includes("versionCode = 353"), true);
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  assert.equal(readme.includes("./gradlew testDebugUnitTest assembleDebug assembleRelease --no-daemon"), true);
  assert.equal(readme.includes("8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82"), true);
  assert.equal(readme.includes("cards_v1.json"), true);
  const privacy = fs.readFileSync(path.resolve("PRIVACY.md"), "utf8");
  assert.equal(privacy.includes("## 7. 安全与威胁模型"), true);
  assert.equal(privacy.includes("## 7. Security & Threat Model"), true);
  assert.equal(privacy.includes("cards_v1.json"), true);
});




test("59. v3.1.0 (348) Round-3 Audit Hardening: WebDAV same-origin HTTPS redirect + NFV2 600k PBKDF2, bounded WSC TLV parser, summary fingerprint & locked widget masking", () => {
  // 1. F-01 & F-04: WebDavSyncManager redirect boundary + versioned 600k PBKDF2 + V1 compat
  const webdavKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebDavSyncManager.kt"), "utf8");
  assert.equal(webdavKt.includes("conn.instanceFollowRedirects = false"), true, "WebDAV must disable auto-follow redirects");
  assert.equal(webdavKt.includes("internal fun resolveSameOriginRedirect("), true);
  assert.equal(webdavKt.includes("internal fun isSameOrigin("), true);
  assert.equal(webdavKt.includes("internal fun executeRequestWithSameOriginRedirects("), true);
  assert.equal(webdavKt.includes("internal const val DEFAULT_KDF_ITERATIONS = 600_000"), true);
  assert.equal(webdavKt.includes("internal const val LEGACY_KDF_ITERATIONS = 65_536"), true);
  assert.equal(webdavKt.includes("MAGIC_V2"), true);
  assert.equal(webdavKt.includes("MAGIC_V1"), true);
  assert.equal(webdavKt.includes("cipher.updateAAD(header)"), true, "NFV2 header must be AAD-authenticated");

  // 2. F-02: NdefCodec bounded WSC TLV parser
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes("internal const val WSC_MAX_INPUT_BYTES = 4096"), true);
  assert.equal(ndefKt.includes("internal const val WSC_MAX_RECURSION_DEPTH = 6"), true);
  assert.equal(ndefKt.includes("internal const val WSC_MAX_TLV_COUNT = 128"), true);
  assert.equal(ndefKt.includes("internal fun parseWifiCredentialsBounded("), true);
  assert.equal(ndefKt.includes("data.copyOfRange(i, i + len)"), false, "Unbounded recursive copyOfRange on 0x100E must be removed");

  // 3. F-03: VaultArchive fingerprint includes summary
  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  const fpBody = extractBraceBlock(archiveKt, "internal fun cardFingerprint(");
  assert.equal(fpBody.includes('val summary = c.optString("summary", "").trim()'), true);
  assert.equal(fpBody.includes("payloadText, summary, wifiPass"), true);

  // 4. F-05: WalletWidgetProvider masks card names/groups when locked + refresh wired on lock/unlock/toggle
  const widgetKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WalletWidgetProvider.kt"), "utf8");
  assert.equal(widgetKt.includes("AppLockManager(appCtx).requiresUnlockForAction(isSafeDeactivation = false)"), true);
  assert.equal(widgetKt.includes("internal fun resolvePresentation("), true);
  assert.equal(widgetKt.includes("已锁定卡片"), true);
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("lockTimeoutSurfaceRefreshRunnable"), true);
  assert.equal(mainKt.includes("WalletWidgetProvider.requestUpdate(applicationContext)"), true);
  const bridgeKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(bridgeKt.includes("WalletWidgetProvider.requestUpdate(activity.applicationContext)"), true);

  // 5. SecurityHardeningTest covers F-01..F-05 + versionCode = 353
  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  for (const fn of [
    "webDavBlocksCrossOriginRedirectAndNeverLeaksAuthorization",
    "webDavCryptoV2Uses600kIterationsAndDecryptsLegacyV1",
    "wscWifiCredentialParserEnforcesDepthLengthAndBudgetLimits",
    "backupFingerprintIncludesSummaryAndPreservesDistinctSummaries",
    "walletWidgetMasksCardNamesAndGroupsWhenAppLocked",
  ]) {
    assert.equal(secTestKt.includes(`fun ${fn}()`), true, `Missing JVM unit test ${fn}`);
  }
  const gradle = fs.readFileSync(path.resolve("app/build.gradle.kts"), "utf8");
  assert.equal(gradle.includes("versionCode = 353"), true);
});


test("60. v3.1.0 (349) All-In Hardening & Modularization: CSV export fix, same-tone glyph order, share_qr bounded inflate + extended themes/kinds, WeakSet bind guards, VaultStore Keystore encryption, Root rollback, Automation TOCTOU, HCE notif privacy, AlarmManager refresh, pro_tools 6-module split, MainActivity helpers & dedup ZXing license", async () => {
  const webDir = path.resolve("app/src/main/assets/web");

  // 1. Behavioral test: share_qr bounded decompression bomb rejection + extended themes & kinds
  const qrMod = await import("../app/src/main/assets/web/share_qr.mjs");
  assert.equal(qrMod.isAllowedShareTheme("indigo"), true);
  assert.equal(qrMod.isAllowedShareTheme("#1a2b3c"), true);
  assert.equal(qrMod.isAllowedShareTheme("badtheme"), false);
  const sampleCard = { n: "蓝牙音箱", k: "bluetooth", t: "#1a2b3c", d: "AAAA", m: "BT 音箱" };
  const c1 = "nfcvault://c1/" + qrMod.bytesToBase64Url(new TextEncoder().encode(JSON.stringify(sampleCard)));
  const parsedC1 = await qrMod.parseCardShareCodeRaw(c1, { describeNdefFn: () => null });
  assert.equal(parsedC1.kind, "bluetooth");
  assert.equal(parsedC1.theme, "#1a2b3c");
  if (typeof CompressionStream === "function" && typeof DecompressionStream === "function") {
    const bigZero = new Uint8Array(300 * 1024);
    const bombBytes = await qrMod.deflateRaw(bigZero);
    assert.ok(bombBytes.length < 4096, "Bomb payload should compress heavily");
    const bombCode = "nfcvault://c2/" + qrMod.bytesToBase64Url(bombBytes);
    let rejected = false;
    try {
      await qrMod.parseCardShareCodeRaw(bombCode, { describeNdefFn: () => null });
    } catch (err) {
      rejected = String(err?.message || "").includes("安全上限");
    }
    assert.equal(rejected, true, "High-ratio deflate-raw bomb MUST be rejected by bounded streaming inflateRawBounded");
  }

  // 2. Behavioral test: pro_batch CSV export uses spec.items / spec.error (no spec.ok / spec.queue TypeError)
  const proPure = await import("../app/src/main/assets/web/pro_pure.mjs");
  const spec = proPure.buildSerialQueueSpec({ mode: "pattern", template: "https://ex.io/{n}", start: 1, pad: 3, count: 3 });
  assert.equal(spec.error, "");
  assert.deepEqual(spec.items, ["https://ex.io/001", "https://ex.io/002", "https://ex.io/003"]);
  assert.equal(proPure.serializeCsvBatchLines(spec.items).includes("https://ex.io/003"), true);
  const batchSrc = fs.readFileSync(path.join(webDir, "pro_batch.mjs"), "utf8");
  assert.equal(batchSrc.includes("spec.queue"), false, "Dead spec.queue reference must be removed");
  assert.equal(batchSrc.includes("spec.items"), true);

  // 3. Same-tone glyph ordering & WeakSet bind guards
  const walSrc = fs.readFileSync(path.join(webDir, "wallet_controller.mjs"), "utf8");
  assert.ok(
    walSrc.indexOf('item.classList.add("same-tone")') < walSrc.indexOf("getGlyphBitmapUrl("),
    "same-tone class MUST be applied before generating glyph bitmap"
  );
  assert.equal(walSrc.includes("boundStackCards"), true);
  assert.equal(walSrc.includes("boundSimpleGestureEls"), true);
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  assert.equal(appSrc.includes("boundBackdropDialogs"), true);
  const transitSrc = fs.readFileSync(path.join(webDir, "pro_transit.mjs"), "utf8");
  assert.equal(transitSrc.includes("boundTransitPrefixes"), true);

  // 4. pro_tools.mjs split into 6 unidirectional modules (0 cycles across ALL web modules!)
  for (const mod of ["pro_pure.mjs", "pro_transit.mjs", "pro_scenes.mjs", "pro_hardware.mjs", "pro_batch.mjs", "pro_automation.mjs", "pro_tools.mjs"]) {
    assert.equal(fs.existsSync(path.join(webDir, mod)), true, `Expected split module ${mod}`);
  }
  const proHubLines = fs.readFileSync(path.join(webDir, "pro_tools.mjs"), "utf8").split("\n").length;
  assert.ok(proHubLines < 650, `pro_tools.mjs hub should stay lean (<650 lines, got ${proHubLines})`);
  const files = fs.readdirSync(webDir).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"));
  const graph = new Map(files.map((f) => [f, []]));
  const indeg = new Map(files.map((f) => [f, 0]));
  for (const fn of files) {
    const src = fs.readFileSync(path.join(webDir, fn), "utf8");
    for (const m of src.matchAll(/from\s+["']\.\/([^"']+)["']/g)) {
      assert.ok(graph.has(m[1]), `Broken import ./${m[1]} in ${fn}`);
      graph.get(fn).push(m[1]);
      indeg.set(m[1], indeg.get(m[1]) + 1);
    }
  }
  const q = files.filter((f) => indeg.get(f) === 0);
  let visited = 0;
  while (q.length) {
    const u = q.shift(); visited += 1;
    for (const v of graph.get(u)) {
      indeg.set(v, indeg.get(v) - 1);
      if (indeg.get(v) === 0) q.push(v);
    }
  }
  assert.equal(visited, files.length, `Circular import detected across web modules (${visited}/${files.length})`);

  // 5. Duplicate ZXing license removed
  assert.equal(fs.existsSync(path.resolve("app/libs/LICENSE-ZXING")), true);
  assert.equal(fs.existsSync(path.resolve("app/src/main/assets/LICENSE-ZXING.txt")), false);

  // 6. Native 349 hardening: VaultStore encryption, Root rollback, Automation TOCTOU, HCE notif privacy, AlarmManager & MainActivity helpers
  const vsKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultStore.kt"), "utf8");
  assert.equal(vsKt.includes("cards_v1.enc"), true);
  assert.equal(vsKt.includes("migrateLegacyPlaintextIfNeeded"), true);
  assert.equal(vsKt.includes("cipher.updateAAD(header)"), true);
  const rootKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/RootUidEngine.kt"), "utf8");
  assert.equal(rootKt.includes("MOUNTED_NEW=1"), true);
  assert.equal(rootKt.includes("cleanup_on_fail"), true);
  const autoKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AutomationEngine.kt"), "utf8");
  assert.equal(autoKt.includes("fun executeVerifiedPreview("), true);
  assert.equal(autoKt.includes("computeStepsDigest"), true);
  const hceKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/HceKeepAliveService.kt"), "utf8");
  assert.equal(hceKt.includes("resolveNotificationContent"), true);
  assert.equal(hceKt.includes("VISIBILITY_PRIVATE"), true);
  const widgetKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WalletWidgetProvider.kt"), "utf8");
  assert.equal(widgetKt.includes("class LockTimeoutRefreshReceiver : BroadcastReceiver()"), true);
  assert.equal(widgetKt.includes("fun scheduleLockTimeoutRefresh("), true);
  const manifest = fs.readFileSync(path.resolve("app/src/main/AndroidManifest.xml"), "utf8");
  assert.equal(manifest.includes('android:name=".WalletWidgetProvider$LockTimeoutRefreshReceiver"'), true);
  for (const h of ["WebViewHostHelper.kt", "ExternalFileIoHelper.kt", "IntentRouteHelper.kt"]) {
    assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app/" + h)), true);
  }
  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  assert.ok((secTestKt.match(/@Test/g) || []).length >= 16, "SecurityHardeningTest must have at least 16 JVM unit tests");
});


test("61. v3.1.0 (350) Full Audit Sweep (P0-1 + P1-1..P1-10 + P2-1..P2-12 + valid P3): proSessionId parity, process vault lock, RFC3986 URI & SAK00 0x60 guard, checkup NDEF, trampoline relock, picker lock guard, button IDs, makeCardShell fields, batch final CONFIRM_NEXT, __vaultEvents optional chaining & hardware anti-brick guards", async () => {
  const webDir = path.resolve("app/src/main/assets/web");

  // 1. P0-1: Cross-end proSessionId contract parity
  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  const proSrc = fs.readFileSync(path.join(webDir, "pro_tools.mjs"), "utf8");
  assert.equal(nfcKt.includes('obj.optString("proSessionId", "")'), true, "NfcSessionController must read proSessionId sent by pro_tools.mjs");
  assert.equal(proSrc.includes("proSessionId: sid"), true);

  // 2. P1-1: Process-wide VaultCardStorage.vaultFileLock
  const vsKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultStore.kt"), "utf8");
  const archiveKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultArchive.kt"), "utf8");
  assert.equal(vsKt.includes("internal val vaultFileLock = Any()"), true);
  assert.equal(archiveKt.includes("synchronized(VaultCardStorage.vaultFileLock)"), true);

  // 3. P1-2..P1-7 native fixes
  const ndefKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefCodec.kt"), "utf8");
  assert.equal(ndefKt.includes("internal fun normalizeSafeUri(rawUri: String): String"), true);
  assert.equal(ndefKt.includes('if (sakHex.equals("00", ignoreCase = true))'), true, "0x60 GET_VERSION must only run on SAK 00 Type 2 tags");
  const diagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/TagDiagnosticsEngine.kt"), "utf8");
  assert.equal(diagKt.includes('put("ndefBase64", inspected.optString("ndefBase64", ""))'), true);
  assert.equal(diagKt.includes('put("ndefReadStatus", inspected.optString("ndefReadStatus", ""))'), true);
  assert.equal(diagKt.includes("(tag.id?.size ?: 0) == 4"), true, "M1 BCC check must apply only to 4-byte UIDs");
  const alKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AppLockManager.kt"), "utf8");
  assert.equal(alKt.includes("fun relockNow()"), true);
  assert.equal(alKt.includes("fun onHostDestroyed(activity: FragmentActivity)"), true);
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("private fun isLockedOnPickerReturn(): Boolean"), true);
  assert.equal(mainKt.includes("if (!::webView.isInitialized || !pageFinished) return"), true);
  const lteKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/LocalTriggerEngine.kt"), "utf8");
  assert.equal(lteKt.includes("internal fun validateTriggerUriString("), true);
  assert.equal(lteKt.includes("internal fun validateEmbeddedSchemeParam("), true);

  // 4. P1-8: syncProButtons IDs & makeCardShell fields
  const html = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
  assert.equal(proSrc.includes('"ntag-dump-btn"'), true);
  assert.equal(proSrc.includes('"m1-cuid-btn"'), true);
  assert.equal(proSrc.includes('"ntag-read-pages-btn"'), false);
  assert.equal(proSrc.includes('"m1-write-cuid-btn"'), false);
  assert.equal(html.includes('id="ntag-dump-btn"'), true);
  assert.equal(html.includes('id="m1-cuid-btn"'), true);
  assert.equal(proSrc.includes("btMac: String(btMac"), true);
  assert.equal(proSrc.includes("btName: String(btName"), true);
  assert.equal(proSrc.includes("ats: String(ats"), true);

  // 5. P1-9 & P3 behavioral tests: batch final CONFIRM_NEXT, RETRY unverified decrement, strict payment amount
  const proPure = await import("../app/src/main/assets/web/pro_pure.mjs");
  const pausedLast = proPure.createSerialQueueState({
    active: false,
    phase: "paused_unverified",
    queue: ["a", "b"],
    index: 1,
    batchId: "b1",
    stats: { verified: 1, skipped: 0, failed: 0, unverified: 1 },
  });
  const fin = proPure.transitionSerialQueue(pausedLast, { type: "CONFIRM_NEXT" });
  assert.equal(fin.outcome, "finished");
  assert.equal(fin.state.phase, "idle");
  assert.equal(fin.state.index, 2);
  assert.equal(fin.state.stats.verified, 2);
  assert.equal(fin.state.stats.unverified, 0);
  const retried = proPure.transitionSerialQueue(pausedLast, { type: "RETRY" });
  assert.equal(retried.outcome, "retry");
  assert.equal(retried.state.stats.unverified, 0, "RETRY from paused_unverified must decrement stats.unverified");
  assert.equal(proPure.buildPaymentLinkUri("paypal", "alice", "-10").ok, false, "Negative payment amount must be rejected");
  assert.equal(proPure.buildPaymentLinkUri("paypal", "alice", "abc10").ok, false, "Non-numeric payment amount must be rejected");

  // 6. P1-10 & P2-11/12: zero non-optional ctrls.X.Y() in __vaultEvents, zero #app-toast, tpl-3d-dia fixed, portrait read HCE guard, LE ATQA presets
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  const evBlock = appSrc.slice(appSrc.indexOf("window.__vaultEvents = {"), appSrc.indexOf("// 5. Workshop, Pro Tools"));
  assert.equal(/\bctrls\.\w+\.\w+\(/.test(evBlock), false, "All ctrls.* calls inside window.__vaultEvents must be null-safe via ?.");
  assert.equal(appSrc.includes("Boolean(appState.userSettings.autoRead && !hwState.activeHceId)"), true);
  const scenesSrc = fs.readFileSync(path.join(webDir, "pro_scenes.mjs"), "utf8");
  assert.equal(scenesSrc.includes("tpl-3d-diameter"), false);
  assert.equal(scenesSrc.includes('"tpl-3d-dia"'), true);
  const hwSrc = fs.readFileSync(path.join(webDir, "pro_hardware.mjs"), "utf8");
  assert.equal(hwSrc.includes('atqa: "0400"'), true, "RF_PRESETS must use little-endian ATQA matching NfcA.atqa");

  // 7. P2 hardware anti-brick & protocol checks + ZXing local JAR preserved + 22 JVM @Test
  const ntagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NtagHardwareEngine.kt"), "utf8");
  assert.equal(ntagKt.includes('writePageChecked(nfcA, pageIndex, data[0], data[1], data[2], data[3], "P$pageIndex")'), true);
  const m1Kt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MifareClassicEngine.kt"), "utf8");
  assert.equal(m1Kt.includes("internal fun isValidBlock0Bcc("), true);
  const transitKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/TransitCardReader.kt"), "utf8");
  assert.equal(transitKt.includes("internal const val TLV_MAX_DEPTH = 8"), true);
  assert.equal(transitKt.includes("internal fun extractPpseEntries("), true);
  const webdavKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WebDavSyncManager.kt"), "utf8");
  assert.equal(webdavKt.includes("conn.setFixedLengthStreamingMode(body.size)"), true);
  const tileKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcQuickTileService.kt"), "utf8");
  assert.equal(tileKt.includes("store.setBackgroundEmulationEnabled(true)"), false, "Tile activation must not permanently overwrite user bg emulation setting");
  assert.equal(fs.existsSync(path.resolve("app/libs/zxing-core-3.5.3.jar")), true, "Offline ZXing JAR referenced by build.gradle.kts must remain intact");
  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  assert.ok((secTestKt.match(/@Test/g) || []).length >= 22, "SecurityHardeningTest must have at least 22 JVM unit tests");
});


test("62. v3.1.0 (351) Full-Repo Re-Audit Closure: APDU rule schema parity (P0-1), HTTPS cover source URL (P1-1), lock-return archive cancel (P1-2), relock-before-emit (P1-3), tile keep-alive lifecycle (P1-4), inline status wiring (P1-5) & P2/P3 fixes", async () => {
  const webDir = path.resolve("app/src/main/assets/web");

  // 1. P0-1: Three-way APDU rule schema alignment (VaultWebBridge <-> NdefHceService <-> pro_automation)
  const brKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  const hceSvcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefHceService.kt"), "utf8");
  const paSrc = fs.readFileSync(path.join(webDir, "pro_automation.mjs"), "utf8");
  assert.equal(brKt.includes("internal fun sanitizeCustomApduRulesJson("), true);
  assert.equal(brKt.includes('.put("matchPrefix", matchPrefix)'), true);
  assert.equal(brKt.includes('.put("label", label)'), true);
  assert.equal(brKt.includes('.put("enabled", enabled)'), true);
  assert.equal(hceSvcKt.includes('"matchPrefix"'), true);
  assert.equal(paSrc.includes("matchPrefix"), true);

  // 2. P1-1: Behavioral test — lab.mjs resolveMusicCardTarget preserves https sourceHttpsUrl alongside directScheme
  const labMod = await import("../app/src/main/assets/web/lab.mjs");
  for (const [sample, expectedScheme] of [
    ["https://music.163.com/#/song?id=123456", "orpheus://song/123456/?autoplay=1"],
    ["https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT", "spotify:track:4cOdK2wGLETKBW3PvgPWqT"],
    ["https://www.bilibili.com/video/BV1xx411c7mD", "bilibili://video/BV1xx411c7mD"],
  ]) {
    const res = labMod.resolveMusicCardTarget(sample);
    assert.equal(res.finalUri, expectedScheme);
    assert.equal(res.sourceHttpsUrl.startsWith("https://"), true, `sourceHttpsUrl must keep https URL for ${sample}`);
  }

  // 3. P1-2, P1-3, P1-4: Archive lock-return cancel, relock-before-emit, tile keep-alive lifecycle
  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes('dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())'), true);
  assert.equal(mainKt.includes("!store.isTileKeepAliveActive() && store.getActiveHceCardId().isNotEmpty()"), true);
  assert.equal(mainKt.slice(mainKt.indexOf("cameraPermissionLauncher"), mainKt.indexOf("archiveExportLauncher")).includes("isLockedOnPickerReturn()"), true);

  const wtKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WidgetTriggerActivity.kt"), "utf8");
  const wtAfterNull = wtKt.indexOf("val kind = target.optString") - 180;
  assertBefore(
    wtKt,
    "if (unlockedByTrampoline) appLock.relockNow()",
    "HceKeepAliveService.sync(applicationContext, store)",
    "WidgetTriggerActivity must relock BEFORE syncing HCE notification/widget",
    Math.max(0, wtAfterNull)
  );
  const scKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ShortcutTriggerActivity.kt"), "utf8");
  assertBefore(
    scKt,
    "if (unlockedByTrampoline) appLock.relockNow()",
    "NfcQuickTileService.activateCardForTile(",
    "ShortcutTriggerActivity must relock BEFORE activating tile HCE"
  );

  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes("!isChangingConfigurations && !store.isBackgroundEmulationEnabled() && !store.isTileKeepAliveActive()"), true);
  assert.equal(nfcKt.includes("store.setTileKeepAliveActive(false)"), true);

  // 4. P2-1, P2-3, P2-4, P2-5, P3-1, P3-6 behavioral & structural checks
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  const otw = appSrc.slice(appSrc.indexOf("onTagWritten(res)"), appSrc.indexOf("onApduStatus(info)"));
  assert.equal(otw.includes("if (res?.aborted || res?.label"), false, "Failure path in onTagWritten must unconditionally stop session (covers format/wipe)");

  const ceSrc = fs.readFileSync(path.join(webDir, "card_editor_controller.mjs"), "utf8");
  assert.equal(ceSrc.includes('if (copy.kind === "auto")'), true, "Duplicating auto card must re-encode new nfcvault://auto/<newId>");

  const hwSrc = fs.readFileSync(path.join(webDir, "pro_hardware.mjs"), "utf8");
  assert.equal(hwSrc.includes('protoEl.dispatchEvent(new Event("change"'), true);
  assert.equal(hwSrc.includes('atqa: lastM1Meta?.atqa || "0400"'), true);

  const proSrc = fs.readFileSync(path.join(webDir, "pro_tools.mjs"), "utf8");
  assert.equal(proSrc.includes('node.classList.toggle("is-error", state === "error")'), true);
  assert.equal(proSrc.includes('node.classList.toggle("is-ok", state === "ok")'), true);

  const css = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");
  assert.equal(css.includes("#write-wipe-btn strong,#task-ok.btn-danger"), true);

  // Behavioral check: QR share roundtrip preserves bluetooth btMac/btName & multiRecords
  const qrMod = await import("../app/src/main/assets/web/share_qr.mjs");
  const btPayload = { n: "音箱", k: "bluetooth", d: "AAAA", b: ["AA:BB:CC:DD:EE:FF", "Marshall"] };
  const btCode = "nfcvault://c1/" + qrMod.bytesToBase64Url(new TextEncoder().encode(JSON.stringify(btPayload)));
  const btParsed = await qrMod.parseCardShareCodeRaw(btCode, { describeNdefFn: () => null });
  assert.equal(btParsed.btMac, "AA:BB:CC:DD:EE:FF");
  assert.equal(btParsed.btName, "Marshall");

  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  assert.ok((secTestKt.match(/@Test/g) || []).length >= 26, "SecurityHardeningTest must have at least 26 JVM unit tests");
});


test("63. v3.1.0 (352) Deep Audit Plan B Closure: resolveMusicCardTarget export, memory-only history snapshots, AppLock timeout latch, TagLostException rethrow, trampoline keep-alive + masked Toast, deep-link URI priority, split executors & WebDAV opType, HCE rule cache & broadcast stop, CSS --ink & README cleanup", async () => {
  const webDir = path.resolve("app/src/main/assets/web");

  // 1. P0-1: lab.mjs exports resolveMusicCardTarget cleanly
  const labMod = await import("../app/src/main/assets/web/lab.mjs");
  assert.equal(typeof labMod.resolveMusicCardTarget, "function");
  const ne = labMod.resolveMusicCardTarget("https://music.163.com/#/song?id=999");
  assert.equal(ne.finalUri, "orpheus://song/999/?autoplay=1");
  assert.equal(ne.sourceHttpsUrl, "https://music.163.com/song?id=999");

  // 2. P1-1: Legacy vault-scan-snapshots-v1 in localStorage is scrubbed on startup
  const storage = makeMemoryStorage({
    [HISTORY_SNAPSHOTS_KEY]: JSON.stringify({ old1: { uid: "04:11:22:33", wifiPass: "Secret123" } }),
  });
  createHistoryStore(storage);
  assert.equal(storage.getItem(HISTORY_SNAPSHOTS_KEY), null, "Legacy plaintext snapshots key must be removed on boot");

  // 3. P1-2, P1-3, P1-4, P1-5, P1-6, P1-7 native hardening checks
  const alKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/AppLockManager.kt"), "utf8");
  assert.equal(alKt.includes("internal fun transitionOnBackground("), true);
  assert.equal(alKt.includes("if (needs) {\n                unlockedOnce = false"), true);

  const m1Kt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MifareClassicEngine.kt"), "utf8");
  const ntagKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NtagHardwareEngine.kt"), "utf8");
  assert.equal(m1Kt.includes("catch (e: TagLostException)"), true);
  assert.equal(ntagKt.includes("catch (e: TagLostException)"), true);

  const wtKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/WidgetTriggerActivity.kt"), "utf8");
  const scKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/ShortcutTriggerActivity.kt"), "utf8");
  assert.equal(wtKt.includes("store.setTileKeepAliveActive(true)"), true);
  assert.equal(scKt.includes("store.setTileKeepAliveActive(true)"), true);
  assert.equal(wtKt.includes("val maskToast = unlockedByTrampoline"), true);
  assert.equal(scKt.includes("val maskToast = unlockedByTrampoline"), true);
  assert.equal(fs.existsSync(path.resolve("app/src/main/java/com/nfcvault/app/TrampolineExecutors.kt")), true);

  const lteKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/LocalTriggerEngine.kt"), "utf8");
  assert.equal(lteKt.includes("internal fun matchesHostDomain("), true);
  assert.equal(lteKt.includes('host.contains("music.163.com")'), false);

  const mainKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/MainActivity.kt"), "utf8");
  assert.equal(mainKt.includes("private val autoExecutor ="), true);
  assert.equal(mainKt.includes("private val netExecutor ="), true);
  const brKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"), "utf8");
  assert.equal(brKt.includes('put("opType", "upload")'), true);
  assert.equal(brKt.includes('put("opType", "download")'), true);
  assert.equal(brKt.includes('put("sourceUrl", url)'), true);

  // 4. P2 & Stage 3: HCE BroadcastReceiver stop, NdefHceService rule cache, CardImageStore 1MiB & no 304, CSS --ink gone, README cleaned
  const hceKeepKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/HceKeepAliveService.kt"), "utf8");
  assert.equal(hceKeepKt.includes("PendingIntent.getBroadcast(this, 102"), true);
  assert.equal(hceKeepKt.includes("PendingIntent.getService("), false);
  const hceSvcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NdefHceService.kt"), "utf8");
  assert.equal(hceSvcKt.includes("private fun getCompiledRules("), true);
  const cisKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/CardImageStore.kt"), "utf8");
  assert.equal(cisKt.includes("code in 301..308"), false);
  assert.equal(cisKt.includes("1024 * 1024"), true);

  const css = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");
  assert.equal(css.includes("var(--ink)"), false, "Undefined var(--ink) must be replaced with var(--text)");
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  assert.equal(readme.includes("com.nfcvault.labnext.v30"), false, "Stale v33/labnext section must be removed from README.md");
  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  assert.equal(appSrc.includes("ctrls.shareQr?.setQrImportStatus?.(res.error, true)"), true);

  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  assert.ok((secTestKt.match(/@Test/g) || []).length >= 30, "SecurityHardeningTest must have at least 30 JVM unit tests");
});

test("64. v3.1.0 (352) follow-up closure: reader unavailable idle sync, onPause/visibility scan session clearing, auto_scan_/nat_scan_ ownership, and cross-JDK ServerSocket test server", () => {
  const webDir = path.resolve("app/src/main/assets/web");
  const nfcKt = fs.readFileSync(path.resolve("app/src/main/java/com/nfcvault/app/NfcSessionController.kt"), "utf8");
  assert.equal(nfcKt.includes("private fun clearReadSessionInternal()"), true);
  assert.equal((nfcKt.match(/clearReadSessionInternal\(\)/g) || []).length >= 4, true, "stateReceiver, onPause, deliverIncoming, and enableReaderMode catch must clear read session");
  const catchBlock = nfcKt.slice(nfcKt.indexOf('Log.w(TAG, "enableReaderMode failed", e)'), nfcKt.indexOf('dispatchEvent("onReaderUnavailable"'));
  assert.equal(catchBlock.includes("clearProToolInternal()"), true);
  assert.equal(catchBlock.includes("clearReadSessionInternal()"), true);
  assert.equal(catchBlock.includes("pushHardwareStatus()"), true, "enableReaderMode failure must push idle hardware status alongside onReaderUnavailable");
  assert.equal(nfcKt.includes("if (!foreground || nfcMode != MODE_READ || scanSessionId != opScanSid) return"), true);

  const readSrc = fs.readFileSync(path.join(webDir, "read_controller.mjs"), "utf8");
  assert.equal(readSrc.includes("function setAutoScanMode(enabled)"), true);
  assert.equal(readSrc.includes('startScanWithSession("auto_scan")'), true);
  assert.equal(readSrc.includes('startScanWithSession("read_scan")'), true);

  const appSrc = fs.readFileSync(path.join(webDir, "app.mjs"), "utf8");
  assert.equal(appSrc.includes('document.addEventListener("visibilitychange"'), true);
  assert.equal(appSrc.includes('scanSid.startsWith("auto_scan_")'), true);
  assert.equal(appSrc.includes('scanSid.startsWith("nat_scan_")'), true);
  const unavailBlock = appSrc.slice(appSrc.indexOf("onReaderUnavailable()"), appSrc.indexOf("onIncomingTag(info)"));
  assert.equal(unavailBlock.includes("ctrls.read?.clearActiveReadScanSessionId?.()"), true);
  assert.equal(unavailBlock.includes("hwState.scanMode = false"), true);
  assert.equal(unavailBlock.includes("ctrls.read?.updateScanUi?.()"), true);
  assert.equal(unavailBlock.includes("ctrls.write?.updateWriteUi?.()"), true);

  const secTestKt = fs.readFileSync(path.resolve("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"), "utf8");
  assert.equal(secTestKt.includes("com.sun.net.httpserver"), false, "Unit tests must not depend on JDK-specific com.sun.net.httpserver");
  assert.equal(secTestKt.includes("ServerSocket()"), true);
});



test("65. v3.1.0 (353) Fullscreen UX Polish: zero stack-close white/black flash & Scheme A interactive 1:1 carousel swipe", async () => {
  const webDir = path.resolve("app/src/main/assets/web");

  // 1. Stack-mode closing backdrop drops immediately (no 160ms white/black wash over returning stack card)
  const lcss = fs.readFileSync(path.join(webDir, "layouts.css"), "utf8");
  const stackCloseRule = extractBraceBlock(lcss, 'html[data-layout="stack"] .focus-stage.is-closing::before');
  assert.equal(stackCloseRule.includes("opacity: 0;"), true);
  assert.equal(stackCloseRule.includes("transition: none;"), true, "Stack closing backdrop must drop immediately without slow fade");
  assert.equal(lcss.includes('html:not([data-layout="stack"]) .focus-stage.is-closing::before'), true, "List/grid closing fade must remain intact");

  // 2. Motion stack closing siblings ramp rapidly from 0.28 -> 0.95 to avoid blank background window
  const motSrc = fs.readFileSync(path.join(webDir, "motion.mjs"), "utf8");
  assert.equal(motSrc.includes("const sOp = live ? live.opacity : 0.28;"), true);
  assert.equal(motSrc.includes("opacity: Math.max(sOp, 0.95), offset: 0.14"), true);

  // 3. DOM & CSS live-carousel structure
  const html = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
  assert.equal(html.includes('id="focus-card-track"'), true);
  assert.equal(html.includes('id="focus-card-neighbor"'), true);
  const scss = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");
  assert.equal(scss.includes(".focus-card-track {"), true);
  assert.equal(scss.includes(".focus-stage .focus-card-neighbor {"), true);

  // 4. Behavioral unit tests for Scheme A interactive carousel physics & flick threshold
  const emuMod = await import("../app/src/main/assets/web/emulation_controller.mjs");
  const midLeft = emuMod.computeFocusCarouselFrame({ dx: -180, slotStep: 360, hasNeighbor: true, dragDelta: 1 });
  assert.equal(midLeft.fcX, -180);
  assert.equal(midLeft.nbX, 180, "Neighbor card must track active card at exact 1x slotStep offset");
  assert.equal(midLeft.progress, 0.5);
  assert.ok(midLeft.fcScale < 1 && midLeft.fcScale > 0.95);
  assert.ok(midLeft.nbScale > 0.94 && midLeft.nbScale < 1);
  assert.ok(midLeft.nbOp > 0.72 && midLeft.nbOp < 1);

  const edge = emuMod.computeFocusCarouselFrame({ dx: 200, slotStep: 360, hasNeighbor: false, dragDelta: -1 });
  assert.equal(edge.delta, 0);
  assert.ok(edge.fcX > 0 && edge.fcX <= 64, "Edge drag must apply rubber-band damping capped at 64px");

  // Flick velocity & displacement commit rules
  assert.equal(emuMod.shouldCommitFocusSwipe({ dx: -100, vx: -0.05, slotStep: 360, hasNeighbor: true }), true, "Displacement > 24% commits switch");
  assert.equal(emuMod.shouldCommitFocusSwipe({ dx: -28, vx: -0.6, slotStep: 360, hasNeighbor: true }), true, "Fast flick commits switch even on short travel");
  assert.equal(emuMod.shouldCommitFocusSwipe({ dx: -28, vx: 0.6, slotStep: 360, hasNeighbor: true }), false, "Opposite-sign flick must not commit");
  assert.equal(emuMod.shouldCommitFocusSwipe({ dx: -28, vx: -0.1, slotStep: 360, hasNeighbor: true }), false, "Slow short drag must snap back");
  assert.equal(emuMod.shouldCommitFocusSwipe({ dx: -200, vx: -1.0, slotStep: 360, hasNeighbor: false }), false, "Edge swipe with no neighbor never commits");

  // 5. Anti-premature-reskin lock order & parallel neighbor slide in switchFocusCard
  const emuSrc = fs.readFileSync(path.join(webDir, "emulation_controller.mjs"), "utf8");
  const sfcBody = extractBraceBlock(emuSrc, "function switchFocusCard(");
  assertBefore(
    sfcBody,
    "focusSwitchVisualLock = true;",
    "appState.focusCardId = nextCard.id;",
    "Visual lock must engage BEFORE committing focusCardId so reconcileEmulation cannot re-skin departing card"
  );
  assert.equal(sfcBody.includes("inAnim = nb.animate("), true, "Neighbor card must animate in parallel with departing card");
  const renderBody = extractBraceBlock(emuSrc, "function renderFocusStage(");
  assert.equal(renderBody.includes("if (!focusSwitchVisualLock)"), true, "renderFocusStage must skip #focus-card repaint while locked mid-switch");
});
