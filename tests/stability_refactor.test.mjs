import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  commitCardsTransaction,
  deleteImageIfUnused,
  normalizeCardPrivacy,
} from "../app/src/main/assets/web/storage.mjs";
import {
  buildPersistedHistoryEntry,
  createHistoryStore,
  HISTORY_LOG_KEY,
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

test("4. Read history persists ONLY sanitized summaries and keeps full NDEF/UID/Wi-Fi pass in session memory", () => {
  const storage = makeMemoryStorage();
  const hs = createHistoryStore(storage);

  const sensitiveScan = {
    uid: "04:AA:BB:CC:DD:EE:FF",
    techs: "NfcA · Ndef",
    chipModel: "NXP NTAG215",
    hasNdef: true,
    ndefSize: 64,
    ndefBase64: "0xSECRET_NDEF_BASE64",
    kind: "wifi",
    summary: "Wi-Fi · MyHomeNet",
    payloadText: "MyHomeNet",
    wifiPass: "SuperSecretWifiPass123!",
  };

  const entry = hs.record(sensitiveScan);
  assert.equal(entry.uidMasked, "••:••:EE:FF");
  assert.equal(maskUidTail("04:11:22:33"), "••:••:22:33");

  // Verify localStorage contains ZERO full UID, NDEF, or Wi-Fi password
  const persistedRaw = storage.getItem(HISTORY_LOG_KEY);
  assert.ok(persistedRaw);
  assert.equal(persistedRaw.includes("04:AA:BB:CC"), false);
  assert.equal(persistedRaw.includes("0xSECRET_NDEF_BASE64"), false);
  assert.equal(persistedRaw.includes("SuperSecretWifiPass123!"), false);
  assert.equal(persistedRaw.includes("snapshot"), false);

  // Current session memory still has full snapshot for refill
  const snap = hs.getSessionSnapshot(entry.id);
  assert.equal(snap.uid, "04:AA:BB:CC:DD:EE:FF");
  assert.equal(snap.wifiPass, "SuperSecretWifiPass123!");

  // Fresh session after restart has ONLY masked summary, no full snapshot
  const hsAfterRestart = createHistoryStore(storage);
  assert.equal(hsAfterRestart.entries.length, 1);
  assert.equal(hsAfterRestart.entries[0].uidMasked, "••:••:EE:FF");
  assert.equal(hsAfterRestart.getSessionSnapshot(entry.id), null);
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
