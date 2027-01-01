import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  cleanupOrphanBgImages,
  commitCardsTransaction,
  createWriteSessionController,
  deleteImageIfUnused,
  escapeHtml,
  isScopedUnavailableInfo,
  matchesUnavailableScope,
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
} from "../app/src/main/assets/web/motion.mjs";
import {
  computeNearestSlotIndex,
  normalizeLayoutMode,
} from "../app/src/main/assets/web/layouts.mjs";
import {
  SERIAL_MAX_ITEMS,
  PAYMENT_PROVIDER_CONFIG,
  buildSerialQueueSpec,
  buildStickerAssetMetaHtml,
  isUnsafeWebOrActionUrl,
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
import {
  CARD_THEMES,
  DEFAULT_BG_STYLE,
  generateCardId,
  isLightHex,
  normalizeBgStyle,
  pickNextCardTheme,
  resolveCardGlyph,
  resolveShortcutActionOutcome,
  normalizeBluetoothMac, computeUidMeta, normalizeUidInput, ndefChangeWarning, parseVcardFields,
  extractVcardFromNdefBase64, extractAarFromNdefBase64,
  isValidAndroidPackage, validateBluetoothDeviceName, BT_NAME_MAX_BYTES, hasOnlyApplicationRecord,
  reconcileDuplicateCard,
} from "../app/src/main/assets/web/app_state.mjs";
import { parseSharedLinkText, resolveMusicCardTarget } from "../app/src/main/assets/web/lab.mjs";
import { evaluateHardwareDumpCompleteness, parseStrictHexBytes } from "../app/src/main/assets/web/pro_hardware.mjs";
import {
  SHARE_QR_MAX_MULTI_RECORDS,
  bytesToBase64Url,
  deflateRaw,
  isAllowedShareTheme,
  createShareQrController,
  parseCardShareCodeRaw,
} from "../app/src/main/assets/web/share_qr.mjs";
import {
  computeFocusCarouselFrame,
  shouldCommitFocusSwipe,
} from "../app/src/main/assets/web/emulation_controller.mjs";

// =============================================================================
// Shared Test Utilities (cached reads, strict ordering, brace block, DAG check)
// =============================================================================
const WEB_DIR = path.resolve("app/src/main/assets/web");
const KT_DIR = path.resolve("app/src/main/java/com/nfcvault/app");
const fileCache = new Map();

function readCached(relPath) {
  const abs = path.resolve(relPath);
  if (!fileCache.has(abs)) {
    fileCache.set(abs, fs.readFileSync(abs, "utf8"));
  }
  return fileCache.get(abs);
}

function readWeb(name) {
  return readCached(path.join("app/src/main/assets/web", name));
}

function readKt(name) {
  return readCached(path.join("app/src/main/java/com/nfcvault/app", name));
}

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
  assert.fail(`Unclosed brace block for: ${signature}`);
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function assertWebModuleDag(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") || f.endsWith(".js")).sort();
  const exportsMap = new Map();
  for (const fn of files) {
    const src = readWeb(fn);
    const exps = new Set();
    for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+(\w+)/g)) {
      exps.add(m[1]);
    }
    for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
      for (const tok of m[1].split(",")) {
        const clean = tok.trim();
        if (!clean) continue;
        exps.add(clean.includes(" as ") ? clean.split(" as ").pop().trim() : clean);
      }
    }
    exportsMap.set(fn, exps);
  }
  const graph = new Map(files.map((f) => [f, []]));
  const indeg = new Map(files.map((f) => [f, 0]));
  for (const fn of files) {
    const src = readWeb(fn);
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']\.\/([^"']+)["']/g)) {
      const tgt = m[2];
      assert.ok(exportsMap.has(tgt), `Broken import ./${tgt} in ${fn}`);
      for (const rawName of m[1].split(",")) {
        const nm = rawName.trim().split(" as ")[0].trim();
        if (nm) assert.ok(exportsMap.get(tgt).has(nm), `Missing export "${nm}" in ${tgt} imported by ${fn}`);
      }
      graph.get(fn).push(tgt);
      indeg.set(tgt, indeg.get(tgt) + 1);
    }
  }
  const q = files.filter((f) => indeg.get(f) === 0);
  let visited = 0;
  while (q.length) {
    const u = q.shift();
    visited += 1;
    for (const v of graph.get(u)) {
      indeg.set(v, indeg.get(v) - 1);
      if (indeg.get(v) === 0) q.push(v);
    }
  }
  assert.equal(visited, files.length, `Circular import detected across web ES modules (${visited}/${files.length})`);
  return files;
}

// =============================================================================
// SECTION 1: Storage, Persistence, Read-Only Guard & Privacy (Behavioral)
// =============================================================================
test("1. Card vault transactions: rollback on saveCardsJson failure, safe image GC, privacy field normalization & read-only corrupt guard", () => {
  const initial = [
    { id: "c1", name: "门禁卡", bgImage: "bg_old.jpg", hideInfo: false },
    { id: "c2", name: "复制卡", bgImage: "bg_shared.jpg", hideInfo: false },
    { id: "c3", name: "备用卡", bgImage: "bg_shared.jpg", hideInfo: false },
  ];
  const deleted = [];
  const failRes = commitCardsTransaction({
    currentCards: initial,
    mutate: (draft) => { draft[0].bgImage = "bg_new.jpg"; return draft; },
    persistFn: () => false,
    deleteImageFn: (n) => deleted.push(n),
    candidateImagesToClean: ["bg_old.jpg"],
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.cards[0].bgImage, "bg_old.jpg");
  assert.deepEqual(deleted, []);

  const keepShared = commitCardsTransaction({
    currentCards: initial,
    mutate: (draft) => { draft[1].bgImage = "bg_c2_new.jpg"; return draft; },
    persistFn: () => true,
    deleteImageFn: (n) => deleted.push(n),
    candidateImagesToClean: ["bg_shared.jpg"],
  });
  assert.equal(keepShared.ok, true);
  assert.deepEqual(deleted, [], "Image still referenced by another card must NOT be deleted");
  assert.equal(deleteImageIfUnused("bg_orphan.jpg", keepShared.cards, (n) => deleted.push(n)), true);
  assert.deepEqual(deleted, ["bg_orphan.jpg"]);
  assert.deepEqual(cleanupOrphanBgImages({ candidateFiles: ["bg_shared.jpg", "bg_unused.jpg", "bg_unused.jpg"], cards: keepShared.cards, deleteFn: (n) => deleted.push(n) }), ["bg_unused.jpg"]);

  const legacy = { id: "c_leg", name: "旧卡", hideDetails: true };
  normalizeCardPrivacy(legacy);
  assert.equal(legacy.hideInfo, true);
  assert.equal("hideDetails" in legacy, false);

  for (const bad of ["", "   ", "{bad json", '{"a":1}', '["not-obj"]', '[{"name":"no-id"}]', "__NFCVAULT_READ_ERROR__:IO"]) {
    const parsed = parseStoredCardsJson(bad);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.error);
    assert.deepEqual(parsed.cards, []);
  }
  assert.equal(parseStoredCardsJson("[]").ok, true);
  assert.equal(validateCardEncoding({ kind: "url", ndefBase64: "" }).ok, false);
  assert.equal(validateCardEncoding({ kind: "uid", uid: "04:AA:BB:CC", ndefBase64: "" }).ok, true);
});

test("2. Read history: masked summaries only, memory-only refill snapshots, legacy scrub & bank/transit exclusion", () => {
  const storage = makeMemoryStorage({
    [HISTORY_LOG_KEY]: JSON.stringify([
      { time: 1700000000000, uid: "04:11:22:33:44:55:66", kind: "wifi", snapshot: { wifiPass: "leakedPass" } },
    ]),
    [HISTORY_SNAPSHOTS_KEY]: JSON.stringify({ old1: { uid: "04:11:22:33", wifiPass: "Secret123" } }),
  });
  const hs = createHistoryStore(storage);
  assert.equal(storage.getItem(HISTORY_SNAPSHOTS_KEY), null, "Legacy plaintext snapshots must be removed on boot");
  assert.equal(hs.entries[0].uidMasked, "••:••:55:66");
  assert.equal(storage.getItem(HISTORY_LOG_KEY).includes("leakedPass"), false);

  const entry = hs.record({
    uid: "04:AA:BB:CC:DD:EE:FF",
    techs: "NfcA · Ndef",
    chipModel: "NXP NTAG215",
    hasNdef: true,
    ndefSize: 64,
    ndefBase64: "QUFB",
    kind: "wifi",
    summary: "Wi-Fi · MyHomeNet",
    payloadText: "MyHomeNet",
    wifiPass: "SuperSecretWifiPass123!",
  });
  assert.equal(entry.uidMasked, "••:••:EE:FF");
  assert.equal(maskUidTail("04:11:22:33"), "••:••:22:33");
  assert.equal(buildPersistedHistoryEntry({ kind: "wifi" }, "x").summary, "Wi-Fi 配置标签");
  assert.equal(hs.record({ uid: "08:11:22:33", kind: "uid", transitInfo: { ok: true, cardKind: "bank" } }), null);
  assert.equal(hs.record({ uid: "11:22:33:44", kind: "uid", transitInfo: { ok: true, cardKind: "transit" } }), null);

  assert.equal(hs.getSessionSnapshot(entry.id)?.wifiPass, "SuperSecretWifiPass123!");
  assert.equal(storage.getItem(HISTORY_SNAPSHOTS_KEY), null, "Refill snapshots must never persist to plaintext localStorage");
  assert.equal(storage.getItem(HISTORY_LOG_KEY).includes("SuperSecretWifiPass123!"), false);
  const hsAfterRestart = createHistoryStore(storage);
  assert.equal(hsAfterRestart.getSessionSnapshot(entry.id), null, "Memory-only snapshot must clear across restart");
});

test("3. WebDAV auto-upload scheduler: cancel on disable, skip in read-only, fire once when healthy", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let enabled = true;
  let readOnly = false;
  let uploads = 0;
  const sched = createAutoUploadScheduler({
    isEnabled: () => enabled,
    isValidUrl: () => true,
    isReadOnly: () => readOnly,
    onUpload: () => { uploads += 1; },
    delayMs: 1000,
  });
  sched.schedule();
  enabled = false;
  sched.cancel();
  enabled = true;
  t.mock.timers.tick(1000);
  assert.equal(uploads, 0);

  readOnly = true;
  sched.schedule();
  t.mock.timers.tick(1000);
  assert.equal(uploads, 0, "Read-only mode must block auto-upload");

  readOnly = false;
  sched.schedule();
  t.mock.timers.tick(1000);
  assert.equal(uploads, 1);
});

// =============================================================================
// SECTION 2: Write Session FSM, Batch Serial Queue & Pure Domain Logic
// =============================================================================
test("4. Write session controller: locks switching, settling retry guard, stale/duplicate callback rejection & mis-overwrite tag snapshot guard", () => {
  const ctrl = createWriteSessionController();
  const s1 = ctrl.start({ sourceId: "cardA", label: "门禁A", ndefBase64: "QUFB", operation: "write" }, () => true);
  assert.equal(s1.ok, true);
  assert.equal(ctrl.isLocked(), true);
  assert.equal(ctrl.start({ sourceId: "cardB", label: "门禁B", ndefBase64: "QkJC", operation: "write" }, () => true).ok, false);

  ctrl.markHardwareIdle(null, 0);
  assert.equal(ctrl.isSettling(), true);
  assert.equal(ctrl.start({ sourceId: "cardA", label: "门禁A", ndefBase64: "QUFB", operation: "write" }, () => true).reason, "settling");
  assert.equal(ctrl.resolveCallback({ ok: true, opId: 1, label: "write" }).matched, false);
  assert.equal(ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 1, label: "batch" }).matched, false);
  const settled = ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 7, label: "write" });
  assert.equal(settled.matched, true);
  assert.equal(settled.fromSettling, true);
  assert.equal(ctrl.isBusy(), false);
  assert.equal(ctrl.resolveCallback({ ok: true, sessionId: s1.session.sessionId, opId: 7, label: "write" }).matched, false);

  const snap = { uid: "04:AA:BB:CC", maxSize: 137, writable: true };
  assert.equal(validateTargetTagSnapshot({ uid: "04:AA:BB:CC", maxSize: 137, writable: true }, snap), "");
  assert.match(validateTargetTagSnapshot({ uid: "04:11:22:33", maxSize: 137, writable: true }, snap), /不一致/);
  assert.match(validateTargetTagSnapshot({ uid: "04:AA:BB:CC", maxSize: 48, writable: true }, snap), /不一致/);
  assert.match(validateTargetTagSnapshot({ uid: "04:AA:BB:CC", maxSize: 137, writable: false }, snap), /不一致/);
});

test("5. Batch serial queue FSM, CSV roundtrip, payment/quicklink/ICE/3D filament builders & escapeHtml XSS defense", () => {
  const spec = buildSerialQueueSpec({ mode: "pattern", template: "https://ex.io/{n}", start: 1, pad: 3, count: 3 });
  assert.equal(spec.error, "");
  assert.deepEqual(spec.items, ["https://ex.io/001", "https://ex.io/002", "https://ex.io/003"]);
  assert.ok(buildSerialQueueSpec({ mode: "list", linesText: Array.from({ length: SERIAL_MAX_ITEMS + 1 }, (_, i) => `X${i}`).join("\n") }).error);

  const csvText = serializeCsvBatchLines(["https://a.io/1", 'hello, "world"']);
  const parsedCsv = parseCsvBatchLines(csvText, SERIAL_MAX_ITEMS);
  assert.deepEqual(parsedCsv.items, ["https://a.io/1", 'hello, "world"']);
  const formulaInputs = ['=HYPERLINK("https://evil.example")', "+8613800", "-1", "@SUM(A1)"];
  const formulaCsv = serializeCsvBatchLines(formulaInputs);
  assert.ok(formulaCsv.includes(`"'=HYPERLINK(""https://evil.example"")"`));
  assert.ok(formulaCsv.includes("\r\n'+8613800\r\n'-1\r\n'@SUM(A1)"));
  assert.deepEqual(parseCsvBatchLines(formulaCsv, SERIAL_MAX_ITEMS).items, formulaInputs);

  const startedText = transitionSerialQueue(createSerialQueueState(), { type: "START", items: ["t1", "t2"], batchId: "b_txt", kind: "text" }).state;
  assert.equal(startedText.kind, "text", "Batch queue must freeze encoding kind on START");
  const armedText = transitionSerialQueue(startedText, { type: "ARMED", attemptSessionId: "s1" }).state;
  const pausedText = transitionSerialQueue(armedText, { type: "ARM_FAIL" }).state;
  assert.equal(pausedText.kind, "text", "Paused batch queue must preserve frozen encoding kind across retry/resume");

  const pausedLast = createSerialQueueState({
    active: false,
    phase: "paused_unverified",
    queue: ["a", "b"],
    index: 1,
    batchId: "b1",
    stats: { verified: 1, skipped: 0, failed: 0, unverified: 1 },
  });
  const fin = transitionSerialQueue(pausedLast, { type: "CONFIRM_NEXT" });
  assert.equal(fin.outcome, "finished");
  assert.equal(fin.state.index, 2);
  assert.equal(fin.state.stats.verified, 2);
  assert.equal(fin.state.stats.unverified, 0);
  const retried = transitionSerialQueue(pausedLast, { type: "RETRY" });
  assert.equal(retried.outcome, "retry");
  assert.equal(retried.state.stats.unverified, 0);
  assert.ok(summarizeSerialQueue(fin.state).finishedText);

  // Payment, quicklink, ICE & 3D filament protocols
  assert.equal(buildPaymentLinkUri("paypal", "alice", { amount: "25.50", currency: "eur" }).uri, "https://paypal.me/alice/25.50EUR");
  assert.equal(buildPaymentLinkUri("paypal", "alice", "-10").ok, false);
  assert.equal(buildPaymentLinkUri("paypal", "alice", "abc10").ok, false);
  assert.equal(buildPaymentLinkUri("paypal", "alice", { amount: "10", currency: "US" }).ok, false);
  assert.equal(buildPaymentLinkUri("venmo", "bob", { amount: "12.50", note: "Lunch" }).uri, "https://venmo.com/bob?txn=pay&amount=12.50&note=Lunch");
  assert.equal(buildPaymentLinkUri("revolut", "carol", { amount: "10", currency: "GBP", note: "Tea" }).uri, "https://revolut.me/carol?amount=10&currency=GBP&note=Tea");
  assert.equal(buildPaymentLinkUri("monzo", "dave", { amount: "8.50", note: "Coffee" }).uri, "https://monzo.me/dave/8.50?d=Coffee");
  assert.equal(buildPaymentLinkUri("bitcoin", "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", { amount: "0.005", note: "Order 1" }).uri, "bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?amount=0.005&message=Order%201");
  assert.equal(ethToWeiString("0.05"), "50000000000000000");
  assert.equal(buildPaymentLinkUri("ethereum", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e", { amount: "0.05" }).uri, "ethereum:0x742d35Cc6634C0532925a3b844Bc454e4438f44e?value=50000000000000000");
  assert.equal(buildPaymentLinkUri("custom", "javascript:alert(1)").ok, false);
  assert.deepEqual(PAYMENT_PROVIDER_CONFIG.wise.fields, []);
  assert.equal(buildQuickLinkUri("social", "bilibili", "BV1xx411c7mD").uri, "https://www.bilibili.com/video/BV1xx411c7mD");
  assert.equal(buildIceRecords({ name: "张三", medical: "O型", phone: "138-0013-8000" }).records[1].value1, "13800138000");
  assert.equal(buildFilamentTagPayload({ material: "PLA", name: "Matte White", nozzleMin: "200", nozzleMax: "220" }).ok, true);

  // XSS HTML escape defense
  const xss = `<img src=x onerror="NFCVault.exitApp()"> & 'test'`;
  assert.equal(escapeHtml(xss).includes("<img"), false);
  const metaHtml = buildStickerAssetMetaHtml({ cardName: xss, tagUid: "04:AA<script>", timeText: "12:00", outOfSync: false, cardMissing: false });
  assert.equal(/<img\b|<script\b/i.test(metaHtml), false);
});

// =============================================================================
// SECTION 3: Motion, Layouts, Fullscreen Carousel Physics & App State (Behavioral)
// =============================================================================
test("6. Motion geometry, layout grid slot math & Scheme A fullscreen 1:1 carousel swipe physics", () => {
  // Mid-animation focus flight delta & uniform clip-path morph
  const d = computeFlightStart({ left: 20, top: 235, width: 350, height: 214 }, { left: 20, top: 120, width: 350, height: 214 });
  assert.equal(d.dy, 115);
  const frame = computeUniformClipFrame({ left: 16, top: 200, width: 170, height: 112 }, { left: 18, top: 120, width: 356, height: 224 }, 18);
  assert.ok(frame.scale > 0 && frame.scale < 1);
  const childT = computeChildCounterTransform(
    { left: 28, top: 214, width: 90, height: 18 },
    { left: 38, top: 138, width: 120, height: 22 },
    { left: 18, top: 120, width: 356, height: 224 },
    frame
  );
  assert.ok(Number.isFinite(childT.nx) && Number.isFinite(childT.ny));
  const morph = buildSynchronizedMorphKeyframes({
    startRect: { left: 16, top: 200, width: 170, height: 112 },
    endRect: { left: 18, top: 120, width: 356, height: 224 },
    targetRect: { left: 18, top: 120, width: 356, height: 224 },
    startRadius: 18,
    endRadius: 20,
    nameSpec: {
      startRect: { left: 28, top: 214, width: 110, height: 34 },
      endRect: { left: 38, top: 138, width: 260, height: 22 },
      targetRect: { left: 38, top: 138, width: 260, height: 22 },
      startScale: 0.78,
      endScale: 1,
    },
    ghostScaleBase: 0.78,
    steps: 20,
  });
  assert.equal(morph.cardFrames.length, 21);
  assert.equal(morph.nameFrames.length, 21);
  assert.equal(morph.ghostNameFrames.length, 21);

  // Layouts
  assert.equal(normalizeLayoutMode("grid"), "grid");
  assert.equal(normalizeLayoutMode("invalid"), "stack");
  const slots = [
    { left: 0, top: 0, width: 100, height: 80 },
    { left: 110, top: 0, width: 100, height: 80 },
    { left: 0, top: 90, width: 100, height: 80 },
    { left: 110, top: 90, width: 100, height: 80 },
  ];
  assert.equal(computeNearestSlotIndex(slots.map(({ left: x, top: y }) => ({ x, y })), 0, 150, 130), 3);

  // Scheme A live carousel physics & flick threshold
  const midLeft = computeFocusCarouselFrame({ dx: -180, slotStep: 360, hasNeighbor: true, dragDelta: 1 });
  assert.equal(midLeft.fcX, -180);
  assert.equal(midLeft.nbX, 180);
  assert.equal(midLeft.progress, 0.5);
  assert.ok(midLeft.fcScale < 1 && midLeft.nbScale > 0.94 && midLeft.nbScale < 1);
  const edge = computeFocusCarouselFrame({ dx: 200, slotStep: 360, hasNeighbor: false, dragDelta: -1 });
  assert.equal(edge.delta, 0);
  assert.ok(edge.fcX > 0 && edge.fcX <= 64);

  assert.equal(shouldCommitFocusSwipe({ dx: -100, vx: -0.05, slotStep: 360, hasNeighbor: true }), true);
  assert.equal(shouldCommitFocusSwipe({ dx: -28, vx: -0.6, slotStep: 360, hasNeighbor: true }), true);
  assert.equal(shouldCommitFocusSwipe({ dx: -28, vx: 0.6, slotStep: 360, hasNeighbor: true }), false);
  assert.equal(shouldCommitFocusSwipe({ dx: -28, vx: -0.1, slotStep: 360, hasNeighbor: true }), false);
  assert.equal(shouldCommitFocusSwipe({ dx: -200, vx: -1.0, slotStep: 360, hasNeighbor: false }), false);
});

test("7. App state helpers, CSPRNG card IDs, shortcut outcome honesty, music HTTPS source URL & QR share bounded decompression", async () => {
  // CSPRNG card IDs & app_state helpers
  const id1 = generateCardId();
  const id2 = generateCardId();
  assert.match(id1, /^c_[a-f0-9]{32}$/);
  assert.notEqual(id1, id2);
  assert.ok(CARD_THEMES.includes(pickNextCardTheme([{ theme: "copper" }])));
  assert.equal(resolveCardGlyph({ name: "公司门禁", patternText: "门禁" }), "门禁");
  assert.equal(normalizeBgStyle({ blur: 4 }).opacity, DEFAULT_BG_STYLE.opacity);
  assert.equal(isLightHex("#ffffff"), true);
  assert.equal(isLightHex("#1a2b3c"), false);

  // Honest shortcut outcome reporting (fail-closed)
  assert.deepEqual(
    resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger", ok: false, message: "未找到应用" }, "测试卡"),
    { action: "error", recordUsage: false, toastText: "未找到应用", isError: true }
  );
  assert.deepEqual(
    resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger" }, "测试卡"),
    { action: "error", recordUsage: false, toastText: "触发「测试卡」失败", isError: true }
  );
  assert.deepEqual(
    resolveShortcutActionOutcome({ cardId: "c1", mode: "trigger", ok: true, message: "已直达应用" }, "测试卡"),
    { action: "trigger", recordUsage: true, toastText: "已直达应用", isError: false }
  );

  // Music link parser preserves https sourceHttpsUrl alongside directScheme
  for (const [sample, expectedScheme, expectedHttps] of [
    ["https://music.163.com/#/song?id=123456", "orpheus://song/123456/?autoplay=1", "https://music.163.com/song?id=123456"],
    ["https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT", "spotify:track:4cOdK2wGLETKBW3PvgPWqT", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"],
    ["https://www.bilibili.com/video/BV1xx411c7mD", "bilibili://video/BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"],
  ]) {
    const res = resolveMusicCardTarget(sample);
    assert.equal(res.finalUri, expectedScheme);
    assert.equal(res.sourceHttpsUrl, expectedHttps);
  }

  // QR share: extended themes/kinds, bluetooth & multiRecords (value3/value4) roundtrip, decompression bomb rejection
  assert.equal(isAllowedShareTheme("indigo"), true);
  assert.equal(isAllowedShareTheme("#1a2b3c"), true);
  assert.equal(isAllowedShareTheme("badtheme"), false);
  const btMulti = {
    n: "综合卡",
    k: "multi",
    t: "#1a2b3c",
    d: "AAAA",
    b: ["AA:BB:CC:DD:EE:FF", "Marshall"],
    r: [{ type: "vcard", value1: "Alice", value2: "13800", value3: "a@b.com", value4: "https://a.io" }],
  };
  const c1 = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(btMulti)));
  const parsed = await parseCardShareCodeRaw(c1, { describeNdefFn: () => null });
  assert.equal(parsed.kind, "multi");
  assert.equal(parsed.theme, "#1a2b3c");
  assert.equal(parsed.btMac, "AA:BB:CC:DD:EE:FF");
  assert.equal(parsed.multiRecords[0].value3, "a@b.com");
  assert.equal(parsed.multiRecords[0].value4, "https://a.io");

  if (typeof CompressionStream === "function" && typeof DecompressionStream === "function") {
    const bombBytes = await deflateRaw(new Uint8Array(300 * 1024));
    assert.ok(bombBytes.length < 4096);
    const bombCode = "nfcvault://c2/" + bytesToBase64Url(bombBytes);
    await assert.rejects(() => parseCardShareCodeRaw(bombCode, { describeNdefFn: () => null }), /安全上限/);
  }
});

// =============================================================================
// SECTION 4: Architecture, Module DAG, Bridge Parity & UI Guardrails
// =============================================================================
test("8. Web ES module DAG (0 cycles), zero duplicate top-level declarations, 100% Bridge parity & DOM/CSS guardrails", () => {
  const webFiles = assertWebModuleDag(WEB_DIR);
  for (const mod of ["pro_pure.mjs", "pro_transit.mjs", "pro_scenes.mjs", "pro_hardware.mjs", "pro_batch.mjs", "composite_editor.mjs", "pro_automation.mjs", "pro_tools.mjs"]) {
    assert.ok(webFiles.includes(mod), `Expected split pro module ${mod}`);
  }
  assert.ok(readWeb("pro_tools.mjs").split("\n").length < 650, "pro_tools.mjs coordinator must remain lean");

  // Bridge JS <-> Native parity & zero duplicate @JavascriptInterface overloads
  const bridgeKt = readKt("VaultWebBridge.kt");
  const ktMethods = [...bridgeKt.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)].map((m) => m[1]);
  assert.equal(ktMethods.length, new Set(ktMethods).size, "VaultWebBridge must have zero duplicate @JavascriptInterface overloads");
  const ktMethodSet = new Set(ktMethods);

  // DOM ID integrity & zero inline styles & zero #app-toast capsule
  const html = readWeb("index.html");
  assert.equal(html.includes("style="), false, "index.html must contain zero inline style attributes");
  assert.equal(html.includes("app-toast"), false, "#app-toast DOM must remain removed");
  assert.equal(html.includes('id="detail-5"'), false, "Dead empty #detail-5 placeholder must be removed");
  assert.equal(html.includes('id="cmenu-bg"'), false, "Dead hidden #cmenu-bg must be removed");
  assert.equal(html.includes('id="bg-editor-replace"'), false, "Dead #bg-editor-replace must be removed");
  assert.equal(html.includes('id="bg-editor-remove"'), false, "Dead #bg-editor-remove must be removed");
  assert.equal(readWeb("share_qr.mjs").includes("onQrCardScanned"), false, "Unused window.onQrCardScanned must be removed");
  assert.equal(readWeb("app.mjs").includes("onSystemAppearanceChanged: () => window.refreshAppearance?.()"), true, "Foreground system theme toggle must refresh WebView appearance");
  assert.equal(readWeb("webdav_sync_ui.mjs").includes("} else if (!ok && isDownloadOp) {"), true, "Failed WebDAV upload must not dismiss active download preview panel");
  assert.equal(readWeb("webdav_sync_ui.mjs").includes("bridge?.finishWebDavRestore?.(Boolean(commit), boundOpId)"), true, "WebDAV confirm/cancel must pass opId to native");
  assert.equal(readWeb("webdav_sync_ui.mjs").includes("persistedWebDav.autoSync"), true, "Auto-upload scheduler must follow last persisted WebDAV config");
  assert.match(readWeb("styles.css"), /\.focus-card\s+\.card-wave-badge\s+\.nfc-wave-icon\s*\{[^}]*transition:\s*none;/, "Fullscreen wave icon must disable color transition to avoid swipe flash");
  assert.equal(readWeb("styles.css").includes("html::-webkit-scrollbar,"), true, "Main scrollbars must be hidden cleanly");
  assert.equal(readWeb("app.mjs").includes("function syncDocumentTouchGuard()"), false, "Scrolling touchmove listener reverted to stable 356 behavior");
  assert.equal(readWeb("app.mjs").includes("function initSmoothDetailsAccordions()"), true, "All <details> accordions must share unified smooth expand/collapse animation");
  assert.equal(readWeb("app.mjs").includes("onHostResumed: () => recoverResumeSurface()"), true, "Host resume must clear stale focus overlays and force WebView compositor frame commit");
  assert.equal(readWeb("motion_focus.mjs").includes("function spawnLockedTitleGhost("), true, "Multi-line title transition ghost must mount inside #focus-card on synchronized morph track");
  assert.equal(readWeb("motion_focus.mjs").includes("if (!source || !target || !enabled() || document.hidden)"), true, "Focus animations must skip cleanly when document is backgrounded");
  assert.equal(readWeb("app_state.mjs").includes('cardEl.style.background = "#ffffff";'), true, "Translucent custom card backgrounds must blend into clean white backing");
  assert.equal(readWeb("styles.css").includes(".write-fold-collapse {"), true, "Write sources fold must use unified 0fr<->1fr collapse transition");
  assert.equal(readWeb("write_controller.mjs").includes('wrap.classList.toggle("is-collapsed"'), true, "Write sources expand/collapse must animate in-place without rebuilding DOM");
  assert.equal(readWeb("card_editor_controller.mjs").includes("if (sheetEl) sheetEl.scrollTop = 0;"), true, "Edit card sheet must reset scrollTop on every open");
  assert.equal(readWeb("card_editor_controller.mjs").includes("cleanupOrphanBgImages"), false, "Unused cleanupOrphanBgImages import must be removed");
  assert.equal(html.includes('id="edit-more-fields-fold"'), true, "Edit card must fold optional attributes for clean first screen");
  assert.equal(html.includes('id="edit-more-actions-fold"'), true, "Edit card must fold secondary actions for clean first screen");
  assert.equal(html.includes('id="edit-toggle-pin"'), false, "Duplicate pin button should stay only in long-press menu");
  assert.equal(html.includes('id="edit-pin-shortcut"'), false, "Duplicate shortcut button should stay only in long-press menu");
  assert.equal(fs.existsSync(path.join(WEB_DIR, "editor.mjs")), false, "Single-function editor.mjs should be consolidated into storage.mjs");
  assert.equal(readWeb("styles.css").includes("app-toast"), false);
  assert.equal(readWeb("styles.css").includes("var(--ink)"), false, "Undefined var(--ink) must not exist");
  assert.equal(readWeb("layouts.css").includes("app-toast"), false);
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  for (const fn of webFiles) {
    const src = readWeb(fn);
    for (const m of src.matchAll(/(?:bridge|NFCVault)\s*\??\.\s*(\w+)\s*\(/g)) {
      assert.ok(ktMethodSet.has(m[1]), `JS calls missing native bridge method ${m[1]} in ${fn}`);
    }
    for (const m of src.matchAll(/\bel\("([^"]+)"\)/g)) {
      assert.ok(htmlIds.has(m[1]), `Missing DOM id #${m[1]} referenced in ${fn}`);
    }
    // Zero low-entropy card IDs in card builders
    assert.equal(src.includes("Date.now().toString(36) + Math.random()"), false, `${fn} must use CSPRNG generateCardId()`);
  }

  // Zero non-optional ctrls.X.Y() inside window.__vaultEvents
  const appSrc = readWeb("app.mjs");
  const evBlock = extractBraceBlock(appSrc, "window.__vaultEvents = {");
  assert.equal(/\bctrls\.\w+\.\w+\(/.test(evBlock), false, "All ctrls.* calls in window.__vaultEvents must be null-safe");
  assertBefore(appSrc, "const appState = createAppState();", "function syncPageScrollLock()", "appState must initialize before syncPageScrollLock");
  assertBefore(appSrc, 'runBootStep("createSettings"', 'runBootStep("createMotion"', "createSettings must run before createMotion");
  assertBefore(appSrc, 'runBootStep("loadCards"', 'runBootStep("createProTools"', "loadCards must run before createProTools");
  assertBefore(appSrc, "if (task.open) return dismissTask();", "if (ctrls.proTools?.isToolSheetOpen?.())", "Confirm dialog Back handling precedes tool sheet");

  // Same-tone glyph order & WeakSet bind guards
  const walSrc = readWeb("wallet_controller.mjs");
  assertBefore(walSrc, 'item.classList.add("same-tone")', "getGlyphBitmapUrl(", "same-tone class must precede glyph bitmap generation");
  assert.equal(walSrc.includes("boundStackCards"), true);
  assert.equal(appSrc.includes("boundBackdropDialogs"), true);
  assert.equal(readWeb("pro_transit.mjs").includes("boundTransitPrefixes"), true);

  // All 12 syncProButtons IDs exist in index.html & pro_batch uses spec.items
  const syncBtns = extractBraceBlock(readWeb("pro_tools.mjs"), "function syncProButtons()");
  for (const m of syncBtns.matchAll(/\["([a-z0-9-]+)",\s*"[a-z0-9_]+"/g)) {
    assert.ok(htmlIds.has(m[1]), `syncProButtons target #${m[1]} missing from index.html`);
  }
  const batchSrc = readWeb("pro_batch.mjs");
  assert.equal(batchSrc.includes("spec.queue"), false);
  assert.equal(batchSrc.includes("spec.items"), true);

  // Read form reset on scan, Autofill suppression, QR share v3/v4, fullscreen swipe & anti-flash
  const readSrc = readWeb("read_controller.mjs");
  assertBefore(extractBraceBlock(readSrc, "function applyScannedInfoToForm("), "if (!info) return;", "resetCreateFormInputs(true);", "New scan resets previous form");
  assert.equal(readWeb("share_qr.mjs").includes("rec.value3 ="), true);
  assert.equal(readWeb("share_qr.mjs").includes("rec.value4 ="), true);
});

// =============================================================================
// SECTION 5: Fullscreen UX, Emulation Non-Blocking & Scan Ownership Contracts
// =============================================================================
test("9. Fullscreen UX & scan/write session ownership: zero stack-close flash, Scheme A visual lock, non-blocking swipe & nat_scan_ compatibility", () => {
  const lcss = readWeb("layouts.css");
  const stackClose = extractBraceBlock(lcss, 'html[data-layout="stack"] .focus-stage.is-closing::before');
  assert.equal(stackClose.includes("opacity: 0;"), true);
  assert.equal(stackClose.includes("transition: none;"), true);
  assert.equal(lcss.includes('html:not([data-layout="stack"]) .focus-stage.is-closing::before'), true);

  const emuSrc = readWeb("emulation_controller.mjs");
  const sfc = extractBraceBlock(emuSrc, "function switchFocusCard(");
  assertBefore(sfc, "focusSwitchVisualLock = true;", "appState.focusCardId = nextCard.id;", "Visual lock must engage before focusCardId update");
  assertBefore(sfc, "appState.focusCardId = nextCard.id;", "const outAnim = fc.animate(", "switchFocusCard must update focusCardId before animating");
  assert.equal(/if\s*\([^)]*transition[^)]*\)\s*\{?\s*return\b/.test(sfc), false, "switchFocusCard must never block on transition");
  assert.equal(sfc.includes("inAnim = nb.animate("), true);
  assert.equal(sfc.includes("if (!appState.focusAutoEmulate)"), true);
  assert.equal(emuSrc.includes("focusSpringTimer"), false, "Dead focusSpringTimer variable must be removed");
  assert.equal(emuSrc.includes("function applyCustomRootRf("), true, "Manual Root RF override must route through emulation_controller state machine");
  assert.equal(extractBraceBlock(emuSrc, "function getDesiredCard(").includes("hwState.activeRootUid"), true, "Cold restart with active __custom_rf__ must reconstruct desired card from hwState.activeRootUid");
  assert.equal(readWeb("pro_hardware.mjs").includes("applyCustomRootRf?.("), true, "pro_hardware must delegate Root RF override to emulation_controller");
  assert.equal(readWeb("pro_hardware.mjs").includes("applyRootUidFullAsync"), false, "pro_hardware must not bypass emulation_controller directly");
  assert.equal(emuSrc.includes("samples.length > 2 && nowT - samples[0].t > 100"), true);
  assert.equal(extractBraceBlock(emuSrc, "function renderFocusStage(").includes("if (!focusSwitchVisualLock)"), true);

  // Scan session ownership: read_scan_/auto_scan_ owned, nat_scan_ allowed ONLY during active legacy setScanMode(true) fallback, empty scanSessionId (onIncomingTag) allowed
  const appSrc = readWeb("app.mjs");
  const onScanned = extractBraceBlock(appSrc, "onTagScanned(info)");
  assert.equal(onScanned.includes('scanSid.startsWith("read_scan_")'), true);
  assert.equal(onScanned.includes('scanSid.startsWith("auto_scan_")'), true);
  assert.equal(onScanned.includes("isLegacyFallbackScan"), true, "Fallback nat_scan_ must pass only during active legacy setScanMode(true) fallback");
  assert.equal(onScanned.includes('typeof bridge?.startScanSession !== "function"'), true);
  assert.equal(onScanned.includes("Boolean(hwState.scanMode)"), true);
  assert.equal(onScanned.includes("hwState.scanMode = false"), true, "onTagScanned must immediately clear scanMode UI state");
  assert.equal(appSrc.includes("window.__writeFlashTimer"), false, "Timer handles must stay module-scoped");
  assert.equal(appSrc.includes("window.__tapTimer"), false, "Timer handles must stay module-scoped");
  assert.equal(extractBraceBlock(appSrc, "function showToast(").includes("bridge?.showToast?.(text, true)"), true, "Error showToast must surface via native Toast");
  assert.equal(readWeb("webdav_sync_ui.mjs").includes("if (isDownloadOp && resOpId > 0 && !activeRestoreOpId && settledRestoreOpIds.has(resOpId)) return;"), true, "Settled WebDAV cancel/download receipt must not unlock next pending download");
  assert.equal(readWeb("write_controller.mjs").includes("applyCardThemeVisual(swatch, it.theme);"), true, "Write source swatch must render custom hex card themes");
  assert.equal(readWeb("write_controller.mjs").includes("轻点开始写入，将标签靠近设备背面"), true);
  assert.equal(readWeb("index.html").includes("选择卡片后，轻点开始写入"), true);
  assert.equal(readWeb("color_picker.mjs").includes('if (!bare.includes("#") && (bare.length === 3 || bare.length === 6))'), true, "Color picker input must match 3/6-char confirm parser and reject 7-char/internal-#");
  const onUnavail = extractBraceBlock(appSrc, "onReaderUnavailable(info = null)");
  assert.equal(onUnavail.includes("ctrls.lab?.handleReaderUnavailable?.(info)"), true);
  assert.equal(onUnavail.includes("ctrls.proTools?.handleReaderUnavailable?.(info)"), true);
  assert.equal(readWeb("pro_batch.mjs").includes("const encodeKind = serialMachine.kind || serialKind;"), true);
  assert.equal(onUnavail.includes("ctrls.read?.handleReaderUnavailable?.(info)"), true);
  assert.equal(readWeb("read_controller.mjs").includes("handleReaderUnavailable(info)"), true);
  assert.equal(readWeb("pro_tools.mjs").includes('modes: ["pro", "pro_tool"]'), true, "Pro tool unavailable handler must match native MODE_PRO_TOOL = 'pro'");
  assert.equal(extractBraceBlock(appSrc, "onTagWritten(res)").includes("if (res?.aborted || res?.label"), false, "Write failure path must unconditionally stop session");

  // Behavioral tests for shared matchesUnavailableScope helper
  assert.equal(isScopedUnavailableInfo(null), false);
  assert.equal(isScopedUnavailableInfo({}), false);
  assert.equal(isScopedUnavailableInfo({ mode: "pro", proSessionId: "p1" }), true);
  assert.equal(matchesUnavailableScope(null, { modes: ["pro"], sessionKey: "proSessionId", activeSessionId: "" }), true);
  assert.equal(matchesUnavailableScope({ mode: "pro", proSessionId: "p1" }, { modes: ["pro", "pro_tool"], sessionKey: "proSessionId", activeSessionId: "p1" }), true);
  assert.equal(matchesUnavailableScope({ mode: "pro_tool", proSessionId: "p1" }, { modes: ["pro", "pro_tool"], sessionKey: "proSessionId", activeSessionId: "p1" }), true);
  assert.equal(matchesUnavailableScope({ mode: "pro", proSessionId: "p1" }, { modes: ["pro", "pro_tool"], sessionKey: "proSessionId", activeSessionId: "p2" }), false);
  assert.equal(matchesUnavailableScope({ mode: "read", scanSessionId: "read_scan_stale" }, { modes: ["read"], sessionKey: "scanSessionId", activeSessionId: "" }), false, "Stale scoped session must NOT hit idle controller");
  assert.equal(matchesUnavailableScope({ mode: "write", writeSessionId: "w_old" }, { modes: ["write"], sessionKey: "writeSessionId", activeSessionId: "" }), false);
  assert.equal(matchesUnavailableScope({ mode: "read" }, { modes: ["write"], sessionKey: "writeSessionId", activeSessionId: "w1" }), false);

  // Cross-end proSessionId parity & NFC hardware teardown on error
  const nfcKt = readKt("NfcSessionController.kt");
  assert.equal(nfcKt.includes('obj.optString("proSessionId", "")'), true);
  assert.equal(readWeb("pro_tools.mjs").includes("proSessionId: sid"), true);
  assert.equal(nfcKt.includes("private fun clearReadSessionInternal()"), true);
  assert.equal(nfcKt.includes("!isChangingConfigurations && !store.isBackgroundEmulationEnabled() && !store.isTileKeepAliveActive()"), true);
  assert.equal(nfcKt.includes("TileService.requestListeningState("), false, "NfcSessionController must reuse NfcQuickTileService.requestTileRefresh");
  assert.equal(readKt("HceKeepAliveService.kt").includes("TileService.requestListeningState("), false, "HceKeepAliveService must reuse NfcQuickTileService.requestTileRefresh");
  assert.equal(extractBraceBlock(readKt("NfcQuickTileService.kt"), "override fun onClick()").includes("TrampolineExecutors.shared.execute"), true, "Tile onClick must decrypt vault off the main thread");
});

// =============================================================================
// SECTION 6: Native Security, Crypto, Concurrency, Hardware & Build Contracts
// =============================================================================
test("10. AppLock defense-in-depth: VaultWebBridge whitelist matrix, MainActivity deep-link/picker guards, trampoline relock-before-emit & locked privacy surfaces", () => {
  // Every non-whitelisted @JavascriptInterface method MUST enforce AppLock
  const bridgeKt = readKt("VaultWebBridge.kt");
  const whitelist = new Set([
    "systemAppearance", "onThemeChanged", "onAppReady", "setBackInterceptEnabled",
    "getHapticPreference", "getAppVersion", "getAcceptedDisclaimerVersion", "acceptDisclaimer", "exitApp",
    "isAppLockEnabled", "getBackgroundEmulation", "getStopHceOnLock", "isCustomApduEnabled",
    "describeNdef", "encodeNdef", "encodeVcard", "encodeMultiNdef", "extractWifiPass",
  ]);
  const matches = [...bridgeKt.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)];
  assert.ok(matches.length >= 70);
  for (let i = 0; i < matches.length; i++) {
    const name = matches[i][1];
    const chunk = bridgeKt.slice(matches[i].index, i + 1 < matches.length ? matches[i + 1].index : bridgeKt.length);
    const guarded = /isAppLocked\(\)|requireUnlocked\(|requireUnlockedOr\(/.test(chunk);
    assert.equal(guarded, !whitelist.has(name), `AppLock guard mismatch on bridge method ${name}`);
  }

  // MainActivity + extracted MainActivityPickers: FLAG_SECURE, lock-before-confirm, picker lock guard, dedicated executors
  const mainKt = readKt("MainActivity.kt");
  const pickersKt = readKt("MainActivityPickers.kt");
  assert.equal(mainKt.includes("WindowManager.LayoutParams.FLAG_SECURE"), true);
  assert.equal(mainKt.includes("isVerticalScrollBarEnabled = false"), true, "WebView native vertical scrollbar must be disabled");
  assert.equal(mainKt.includes("private fun nudgeWebViewCompositor()"), true, "MainActivity must nudge WebView compositor on foreground resume");
  assert.equal(mainKt.includes("webView.onPause()"), true, "MainActivity must pair webView.onPause() in onStop() so Chromium re-acquires GPU surface on resume");
  assert.equal(mainKt.includes("private val pickers = MainActivityPickers("), true);
  assert.ok(mainKt.split("\n").length < 1150, "MainActivity.kt should stay lean after SAF picker extraction");
  assert.equal(pickersKt.includes("private fun isLockedOnPickerReturn(): Boolean"), true);
  assert.equal(pickersKt.includes('dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())'), true);
  assert.equal(mainKt.includes("private val webDavExecutor = Executors.newSingleThreadExecutor()"), true);
  assert.equal(mainKt.includes("private val coverExecutor = Executors.newFixedThreadPool(2)"), true);
  const handleBody = extractBraceBlock(mainKt, "private fun handleShortcutIntent(");
  assertBefore(handleBody, "if (appLockManager.needsUnlockOnResume())", "promptExternalAutomationConfirm(route.cardId)", "AppLock check must precede external deep-link confirm");
  assert.equal(handleBody.includes("AutomationEngine.executeByCardId("), false);
  assert.equal(handleBody.includes("LocalTriggerEngine.trigger("), false);
  assert.equal(extractBraceBlock(mainKt, "internal fun pinCardShortcut(").includes("ShortcutTriggerActivity::class.java"), true);

  // Non-exported trampolines & receivers + relock-before-emit + masked locked surfaces
  const manifest = readCached("app/src/main/AndroidManifest.xml");
  for (const comp of [".ShortcutTriggerActivity", ".WidgetTriggerActivity", ".WalletWidgetProvider$StopHceReceiver", ".WalletWidgetProvider$LockTimeoutRefreshReceiver"]) {
    const idx = manifest.indexOf(`android:name="${comp}"`);
    assert.ok(idx > 0, `Missing manifest component ${comp}`);
    const tag = manifest.slice(idx, manifest.indexOf("/>", idx) + 2);
    assert.equal(tag.includes('android:exported="false"'), true, `${comp} must remain non-exported`);
  }
  const wtKt = readKt("WidgetTriggerActivity.kt");
  const wtExec = extractBraceBlock(wtKt, "private fun executeProtectedAction(");
  assertBefore(wtExec, "if (unlockedByTrampoline) appLock.relockNow()", "HceKeepAliveService.sync(applicationContext, store)", "Widget trampoline must relock before emitting HCE surfaces", wtExec.indexOf("finishCleanly()") + 10);
  assert.equal(wtExec.includes("unlockedByTrampoline || appLock.requiresUnlockForAction(isSafeDeactivation = false)"), true);
  const scKt = readKt("ShortcutTriggerActivity.kt");
  assertBefore(extractBraceBlock(scKt, "private fun runTileStartOnce("), "if (unlockedByTrampoline) appLock.relockNow()", "NfcQuickTileService.activateCardForTile(", "Shortcut tile start must relock before activating");
  assert.equal(readKt("AppLockManager.kt").includes("internal fun transitionOnBackground("), true);
  assert.equal(readKt("WalletWidgetProvider.kt").includes("internal fun resolvePresentation("), true);
  assert.equal(readKt("WalletWidgetProvider.kt").includes("HceKeepAliveService.onStoppedFromNotification?.invoke()"), true, "Notification/widget StopHceReceiver must notify foreground UI");
  assert.equal(readKt("NfcQuickTileService.kt").includes("TrampolineExecutors.shared.execute"), true, "Quick Settings tile refresh must not decrypt vault on main thread");
  assert.equal(readKt("HceKeepAliveService.kt").includes("PendingIntent.getBroadcast(appCtx, 102"), true);
  assert.equal(readKt("HceKeepAliveService.kt").includes("PendingIntent.getService("), false);
});

test("11. Storage crypto, WebDAV/SSRF/Root/Hardware safety, build config & JVM unit test suite completeness", () => {
  // VaultStore Keystore AES-256-GCM + process lock + VaultArchive sync
  const vsKt = readKt("VaultStore.kt");
  assert.equal(vsKt.includes("cards_v1.enc"), true);
  assert.equal(vsKt.includes("internal val vaultFileLock = Any()"), true);
  assert.equal(vsKt.includes("aadBuilder = { iv -> buildHeader(iv).also { header = it } }"), true);
  assert.equal(readKt("CryptoPrimitives.kt").includes("cipher.updateAAD(resolvedAad)"), true);
  assert.equal(readKt("VaultArchive.kt").includes("synchronized(VaultCardStorage.vaultFileLock)"), true);
  assert.equal(readKt("VaultArchive.kt").includes("private fun embedCardImages("), true, "VaultArchive export & WebDAV snapshot must share unified image embedding");

  // WebDAV: no auto-redirects, NFV2 600k PBKDF2, fixed-length streaming, locked discard
  const wdKt = readKt("WebDavSyncManager.kt");
  assert.equal(wdKt.includes("conn.instanceFollowRedirects = false"), true);
  assert.equal(wdKt.includes("internal const val DEFAULT_KDF_ITERATIONS = 600_000"), true);
  assert.equal(wdKt.includes("conn.setFixedLengthStreamingMode(body.size)"), true);
  const brKt = readKt("VaultWebBridge.kt");
  const wdDelKt = readKt("WebDavBridgeDelegate.kt");
  assert.equal(extractBraceBlock(wdDelKt, "fun finishRestore(").includes("archive.discard(VaultArchive.SOURCE_WEBDAV, opId)"), true);
  assert.equal(wdDelKt.includes("private val webDavRestoreLock = Any()"), true);
  assert.equal(readKt("VaultArchive.kt").includes("internal class PendingRestoreStore"), true);
  assert.equal(brKt.includes("internal fun sanitizeCustomApduRulesJson("), true);
  assert.equal(brKt.includes("NdefCodec.extractWifiPassword(message)"), true);

  // SSRF DNS pinning & dead wrappers removed; Root rollback; Hardware TagLostException + BCC + SAK00 0x60 + bounded WSC/BER-TLV
  const pinnedKt = readKt("PinnedHttpsClient.kt");
  assert.equal(pinnedKt.includes("PinnedHostSSLSocketFactory"), true);
  assert.equal(pinnedKt.includes("private fun isBlockedAddress("), false, "Dead test-only wrapper must be removed");
  assert.equal(pinnedKt.includes("private fun validateSafeHttpsUrl("), false, "Dead test-only wrapper must be removed");
  const rootKt = readKt("RootUidEngine.kt");
  assert.equal(rootKt.includes("MOUNTED_NEW=1"), true);
  assert.equal(rootKt.includes("cleanup_on_fail"), true);
  assert.equal(extractBraceBlock(rootKt, "fun restoreDefaultUid()").includes('res.stdout.contains("RESTORE_OK")'), true);

  const m1Kt = readKt("MifareClassicEngine.kt");
  assert.ok((m1Kt.match(/catch \(e2?: TagLostException\)/g) || []).length >= 8, "All M1 auth/read/write/retry catches must rethrow TagLostException");
  assert.equal(m1Kt.includes("internal fun isValidBlock0Bcc("), true);
  const ntagKt = readKt("NtagHardwareEngine.kt");
  assert.equal(ntagKt.includes("catch (e: TagLostException)"), true);
  assert.equal(ntagKt.includes("internal fun hasOverflowNonZeroData("), true);
  const ndefKt = readKt("NdefCodec.kt");
  assert.equal(ndefKt.includes('if (sakHex.equals("00", ignoreCase = true))'), true);
  assert.equal(ndefKt.includes("fun extractWifiPassword(message: NdefMessage): String"), true);
  assert.equal(readKt("TransitCardReader.kt").includes("internal const val TLV_MAX_DEPTH = 8"), true);
  assertBefore(readKt("TagDiagnosticsEngine.kt"), "val mc = MifareClassic.get(tag)", "var gen1aDetected = false", "Gen1A backdoor probe must run after M1 read");

  // Single authoritative build/version/license/CI & JVM test completeness checks
  const gradle = readCached("app/build.gradle.kts");
  assert.equal(gradle.includes("versionCode = 405"), true);
  assert.equal(gradle.includes('versionName = "3.4.0"'), true);
  assert.equal(readCached("build.gradle.kts").includes('"8.6.1"'), true);
  assert.equal(gradle.includes('implementation("com.google.zxing:core:3.5.3")'), true);
  assert.equal(gradle.includes("libs/zxing-core-3.5.3.jar"), false);
  assert.equal(fs.existsSync(path.resolve("app/libs/LICENSE-ZXING")), true);
  assert.equal(fs.existsSync(path.resolve("app/src/main/assets/LICENSE-ZXING.txt")), false);

  // Unified v360 smooth scrolling & gesture guardrails
  const walletJs = readWeb("wallet_controller.mjs");
  assert.equal(walletJs.includes("pressTimer"), true, "wallet_controller must delay .is-pressing via pressTimer");
  assert.equal(walletJs.includes("setCardTouchGuard"), true, "wallet_controller must attach card touchmove only when armed");
  assert.equal(walletJs.includes('stack.querySelector(".wallet-card.is-armed")'), false, "pull-to-fan must not querySelector is-armed per touchmove frame");
  assert.equal(walletJs.includes("detachPullMove"), true, "pull-to-fan must attach/detach touchmove on demand");
  const stylesCss = readWeb("styles.css");
  const layoutsCss = readWeb("layouts.css");
  const walletCardBase = extractBraceBlock(stylesCss, ".wallet-card {");
  assert.equal(walletCardBase.includes("will-change: transform"), false, ".wallet-card base rule must not hold static will-change: transform");
  assert.equal(stylesCss.includes("dialog.modal-sheet-dialog::-webkit-scrollbar"), true, "modal dialogs must hide scrollbars");
  assert.equal(layoutsCss.includes(".pane-primary > .masthead"), true, "portrait cards masthead must be unified sticky");
  assert.equal(layoutsCss.includes('[data-panel="read"] > .panel-masthead'), true, "portrait read masthead must be unified sticky");
  assert.equal(layoutsCss.includes('[data-panel="write"] > .panel-masthead'), true, "portrait write masthead must be unified sticky");
  const toolsCss = readWeb("tools.css");
  assert.equal(toolsCss.includes(".sheet-head.tool-detail-head::before"), true, "tool detail header must use 7-stop gradient fade");
  assert.equal(layoutsCss.includes("padding: calc(var(--safe-top) + 12px) 2px 8px;"), true, "portrait 4-tab headers must align to cards safe-top + 12px padding");
  assert.equal(readKt("MainActivity.kt").includes("setApplicationNightMode("), true, "MainActivity must persist per-app night mode via UiModeManager");
  assert.equal(readWeb("boot.js").includes('setProperty("--accent", accent)'), true, "boot.js must pre-write --accent before first paint");
  assert.equal(readCached("app/src/main/res/values/colors.xml").includes("#F6F5F7"), true, "Light launch background must match web #F6F5F7 seed");
  assert.equal(layoutsCss.includes("min-height: 44px;"), true, "portrait 4-tab headers must share unified 44px row height");
  assert.match(layoutsCss, /\.pane-primary\s*\{\s*gap:\s*0;/, "portrait cards pane must zero flex gap so collapsed filter bar adds no blank space");
  const ci = readCached(".github/workflows/build-apk.yml");
  assert.equal(ci.includes("node --test tests/stability_refactor.test.mjs"), true);
  assert.equal(ci.includes("./gradlew"), true);
  const readme = readCached("README.md");
  assert.equal(readme.includes("8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82"), true);
  assert.equal(readme.includes("com.nfcvault.labnext.v30"), false);
  const jvmTestsAll = [
    readCached("app/src/test/java/com/nfcvault/app/SecurityHardeningTest.kt"),
    readCached("app/src/test/java/com/nfcvault/app/MediaAndNetworkHardeningTest.kt"),
    readCached("app/src/test/java/com/nfcvault/app/NfcHardwareEngineTest.kt"),
  ].join("\n");
  assert.equal(jvmTestsAll.includes("com.sun.net.httpserver"), false);
  assert.ok((jvmTestsAll.match(/@Test/g) || []).length >= 77, "JVM unit test suite must have at least 77 @Test cases across split test classes");
  // v362 P1/P2 audit closure guardrails
  assert.equal(readWeb("read_controller.mjs").includes("uid: uidRes.uid,"), true, "vCard card builder must preserve visible scanned UID");
  assert.equal(readWeb("app.mjs").includes("setAutoScanMode?.(true, { silentOnReject: true })"), true, "Read surface must re-arm autoRead on resume");
  assert.equal(readWeb("composite_editor.mjs").includes("if (targetId === hwState.activeHceId && built.ndefBase64)"), true, "Composite rename must refresh active HCE card name");
  assert.equal(readWeb("webdav_sync_ui.mjs").includes("cfg.credentialError"), true, "WebDAV UI must surface native credentialError");
  assert.equal(readWeb("appearance.css").includes('#edit-sheet .edit-app-fold input:not([type="checkbox"])'), true, "All inputs inside .edit-app-fold must share unified soft border");
  assert.equal(readKt("NdefCodec.kt").includes("NdefHceService.parseStrictHexBytesString(input)"), true, "NdefCodec.parseHexUid must enforce strict hex validation");
  // v361 P0/P1 structural & security guardrails
  assert.equal(readKt("UriSafetyPolicy.kt").includes("object UriSafetyPolicy"), true);
  assert.equal(readKt("LocalTriggerEngine.kt").includes("DANGEROUS_SCHEMES"), false, "LocalTriggerEngine must use UriSafetyPolicy allowlist");
  assert.equal(readKt("NdefCodec.kt").includes("BLOCKED_URI_SCHEMES"), false, "NdefCodec must use UriSafetyPolicy allowlist");
  assert.equal(readKt("AutomationEngine.kt").includes("ALLOWED_URL_SCHEMES"), false, "AutomationEngine must use UriSafetyPolicy allowlist");
  assert.equal(readKt("MainActivity.kt").includes("verifyShortcutCardSnapshot("), true, "External shortcut confirm must verify TOCTOU snapshot");
  assert.equal(readKt("MainActivity.kt").includes("private val hapticExecutor"), true, "hapticTick must run off nfcExecutor");
  assert.equal(readKt("WalletWidgetProvider.kt").includes("goAsync()"), true, "Widget onUpdate must decrypt off main thread via goAsync");
  assert.equal(readKt("PinnedHttpsClient.kt").includes("sdk == 0"), false, "PinnedHttpsClient must remove sdk == 0 test backdoor");
  assert.equal(readKt("AppLockManager.kt").includes("fun isPromptShowing("), false, "Dead isPromptShowing must be removed");
  assert.equal(readKt("VaultWebBridge.kt").includes("internal val LOCK_EXEMPT_WHITELIST"), true);
  assert.equal(readKt("TrampolineExecutors.kt").includes("val automation: ExecutorService"), true);
});

test("12. Default card color helpers & in-app color picker HSV/RGB/Hex conversion roundtrip", async () => {
  const {
    CARD_THEME_HEX,
    CARD_THEME_META,
    normalizeCardColor,
    getDefaultCardColor,
    getDefaultCardTheme,
  } = await import("../app/src/main/assets/web/app_state.mjs");
  const {
    normalizeHexInput,
    hexToRgb,
    rgbToHex,
    rgbToHsv,
    hsvToRgb,
  } = await import("../app/src/main/assets/web/color_picker.mjs");

  assert.equal(CARD_THEME_META.length, Object.keys(CARD_THEME_HEX).length);
  assert.equal(normalizeCardColor(""), "auto");
  assert.equal(normalizeCardColor("invalid-theme"), "auto");
  assert.equal(normalizeCardColor("teal"), "teal");
  assert.equal(normalizeCardColor("#E11D48"), "#e11d48");
  assert.equal(getDefaultCardColor(), "auto");
  assert.ok(Object.keys(CARD_THEME_HEX).includes(getDefaultCardTheme([{ theme: "copper" }])));

  assert.equal(normalizeHexInput("#abc"), "#aabbcc");
  assert.equal(normalizeHexInput("0EA5E9"), "#0ea5e9");
  assert.equal(normalizeHexInput("12Z"), "");
  for (const hex of ["#1677ff", "#e11d48", "#f5c542", "#24262b", "#e7e6e1", "#07c160"]) {
    const rgb = hexToRgb(hex);
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    const back = hsvToRgb(hsv.h, hsv.s, hsv.v);
    assert.equal(rgbToHex(back.r, back.g, back.b), hex, `HSV roundtrip failed for ${hex}`);
  }
});

test("UID entry and preview reject invalid characters instead of silently removing them", () => {
  for (const uid of ["04:01:02:03Z", "04:01/02:03", "04010203!"]) {
    assert.equal(normalizeUidInput(uid).ok, false);
    assert.equal(computeUidMeta(uid).valid, false);
  }
  for (const length of [4, 7, 10]) {
    const id = Array(length).fill("af");
    assert.equal(normalizeUidInput(id.join("-")).uid, id.join(":").toUpperCase());
    assert.equal(computeUidMeta(id.join(" ")).len, length);
  }
});

test("Only declared NDEF types determine vCard and AAR, including long records with IDs", () => {
  const data = Buffer.from("BEGIN:VCARD\r\nFN:Alice\r\nNOTE:" + "x".repeat(300) + "\r\nEND:VCARD");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const card = Buffer.concat([Buffer.from([0xca, 10]), size, Buffer.from([2]), Buffer.from("text/vcardID"), data]);
  assert.equal(extractVcardFromNdefBase64(card.toString("base64")).name, "Alice");
  assert.equal(extractVcardFromNdefBase64(card.subarray(0, -1).toString("base64")), null);
  const text = Buffer.from("\u0002enBEGIN:VCARD\r\nFN:Not a card\r\nandroid.com:pkgorg.example.demo");
  const raw = Buffer.concat([Buffer.from([0xd1, 1, text.length, 84]), text]).toString("base64");
  assert.equal(extractVcardFromNdefBase64(raw), null);
  assert.equal(extractAarFromNdefBase64(raw), "");
});

test("Unchanged trailing records stay silent, loss of AAR requires a decision", () => {
  const link = (letter, withApp) => Buffer.concat([
    Buffer.from([withApp ? 0x91 : 0xd1, 1, 2, 85, 4, letter]),
    withApp ? Buffer.concat([Buffer.from([0x5c, 15, 16, 2]), Buffer.from("android.com:pkgIDorg.example.demo")]) : Buffer.alloc(0),
  ]).toString("base64");
  const old = link(97, true);
  assert.equal(extractAarFromNdefBase64(old), "org.example.demo");
  assert.equal(ndefChangeWarning(old, link(98, true)), "");
  assert.match(ndefChangeWarning(old, link(98, false)), /应用启动记录/);
});

test("vCard text escapes are decoded once and URLs stay intact", () => {
  assert.deepEqual(parseVcardFields("FN:A\\,B\\;C\\\\D\r\nTEL:1\\;2\r\nEMAIL:a\\,b\r\nURL:https://x.org/a;b"), {
    name: "A,B;C\\D", phone: "1;2", email: "a,b", url: "https://x.org/a;b",
  });
  assert.equal(parseVcardFields("N:;A\\;B;;;").name, "A;B");
});

test("Bluetooth MAC validation never removes unknown characters", () => {
  for (const v of ["ab-cd-01-23-45-67", "AB CD 01 23 45 67", "AB:CD:01:23:45:67", "ABCD01234567"]) {
    assert.equal(normalizeBluetoothMac(v), "ABCD01234567");
  }
  for (const v of ["AB/CD/01/23/45/67", "AB:CD:01:23:45:67Z", "A:BCD01234567", "ABCD01"]) {
    assert.equal(normalizeBluetoothMac(v), "");
  }
});

test("Shared Android package, Bluetooth device name, and pure-AAR validators stay consistent", () => {
  for (const ok of ["com.tencent.mm", "org.example.demo", "a.b", " com.eg.android.AlipayGphone "]) {
    assert.equal(isValidAndroidPackage(ok), true, `expected valid package: ${ok}`);
  }
  for (const bad of ["", "a", "1.2.3", "a..b", ".com.foo", "com.", "com.example-app"]) {
    assert.equal(isValidAndroidPackage(bad), false, `expected invalid package: ${bad}`);
  }

  const ok60 = validateBluetoothDeviceName("a".repeat(BT_NAME_MAX_BYTES));
  assert.equal(ok60.ok, true);
  assert.equal(ok60.bytes, BT_NAME_MAX_BYTES);

  const tooLong = validateBluetoothDeviceName("音".repeat(21)); // 63 UTF-8 bytes
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.bytes, 63);
  assert.match(tooLong.error, /63\/60/);

  const aarType = Buffer.from("android.com:pkg");
  const aarPayload = Buffer.from("org.example.demo");
  const pureAar = Buffer.concat([Buffer.from([0xd4, aarType.length, aarPayload.length]), aarType, aarPayload]).toString("base64");
  assert.equal(hasOnlyApplicationRecord(pureAar, "org.example.demo"), true);
  assert.equal(hasOnlyApplicationRecord(pureAar, " org.example.demo "), true);
  assert.equal(hasOnlyApplicationRecord(pureAar, "org.example.other"), false);
  const urlOnly = Buffer.from([0xd1, 1, 2, 85, 4, 97]).toString("base64");
  assert.equal(hasOnlyApplicationRecord(urlOnly, "org.example.demo"), false);
});

test("QR share import enforces strict UID, AAR, Bluetooth MAC/UTF-8 name, and record type rules", async () => {
  const dirty = {
    n: "分享测试",
    k: "multi",
    u: "04:AA:BB:CCZ",
    p: "1.2.3",
    b: ["AA/BB/CC/DD/EE/FF", "音".repeat(30)], // 90 UTF-8 bytes
    r: [
      { type: "bogus", value1: "x" },
      { type: "TEXT", value1: "Hello" },
    ],
    d: "AAAA",
  };
  const code = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(dirty)));
  const parsed = await parseCardShareCodeRaw(code, { describeNdefFn: () => null });
  assert.equal(parsed.uid, "");
  assert.equal(parsed.aarPkg, "");
  assert.equal(parsed.btMac, "");
  assert.ok(new TextEncoder().encode(parsed.btName).length <= BT_NAME_MAX_BYTES);
  assert.equal(parsed.btName, "音".repeat(20)); // exactly 60 UTF-8 bytes, no broken code point
  assert.deepEqual(parsed.multiRecords, [{ type: "text", value1: "Hello", value2: "", value3: "", value4: "" }]);
});

test("parseStrictHexBytes accepts standard separators and rejects dirty characters", () => {
  assert.equal(parseStrictHexBytes(""), "");
  assert.equal(parseStrictHexBytes("00 a4:04-00"), "00A40400");
  assert.equal(parseStrictHexBytes("aabbccddeeff"), "AABBCCDDEEFF");
  assert.equal(parseStrictHexBytes("08Z"), null);
  assert.equal(parseStrictHexBytes("44/00"), null);
  assert.equal(parseStrictHexBytes("AABBCCDDEEFFZ"), null);
});

test("QR share import rejects invalid-UID-only share code without NDEF", async () => {
  const dirtyUidOnly = { n: "脏卡号", k: "uid", u: "04:AA:BB:CCZ" };
  const code = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(dirtyUidOnly)));
  await assert.rejects(() => parseCardShareCodeRaw(code, { describeNdefFn: () => null }), /卡号格式无效/);
});

test("Hardware dump completeness guard blocks partial NTAG/M1 dumps from export or write-back", () => {
  assert.deepEqual(
    evaluateHardwareDumpCompleteness({ dumpBase64: "AAAA", complete: false, partial: true, unreadPages: 2 }, "unreadPages"),
    { complete: false, unread: 2, dumpBase64: "" }
  );
  assert.deepEqual(
    evaluateHardwareDumpCompleteness({ dumpBase64: "AAAA", unreadBlocks: 4 }, "unreadBlocks"),
    { complete: false, unread: 4, dumpBase64: "" }
  );
  assert.deepEqual(
    evaluateHardwareDumpCompleteness({ dumpBase64: "AAAA", complete: true, partial: false, unreadPages: 0 }, "unreadPages"),
    { complete: true, unread: 0, dumpBase64: "AAAA" }
  );
});

test("Share export and import preserve editable fields, including long third and fourth values", async () => {
  const qr = createShareQrController({ el: () => null });
  const row = { type: "vcard", value1: "A".repeat(320), value2: "B".repeat(300),
    value3: "C".repeat(155), value4: "D".repeat(150) };
  const code = await qr.buildCardShareCode({
    name: "Demo", kind: "multi", ndefBase64: "AAAA", pattern: "glyph", patternText: "通勤",
    multiRecords: Array.from({length: 7}, () => row),
  });
  const card = await parseCardShareCodeRaw(code, {describeNdefFn: () => null});
  assert.equal(card.multiRecords.length, 7);
  assert.deepEqual(card.multiRecords[6], row);
  assert.equal(card.pattern, "glyph");
  assert.equal(card.patternText, "通勤");
});

test("Share code generation respects importer size limits and address validity", async () => {
  const qr = createShareQrController({ el: () => null });
  await assert.rejects(qr.buildCardShareCode({kind:"text", ndefBase64:"A".repeat(270000)}), /容量/);
  await assert.rejects(qr.buildCardShareCode({kind:"uid", uid:"04:01:02:03Z"}), /卡号/);
  await assert.rejects(qr.buildCardShareCode({kind:"bluetooth", btMac:"AB/CD/01/23/45/67", ndefBase64:"AAAA"}), /蓝牙/);
  const uid = "01:02:03:04:05:06:07:08";
  const code = await qr.buildCardShareCode({kind:"text", uid, ndefBase64:"AAAA"});
  assert.equal((await parseCardShareCodeRaw(code, {describeNdefFn: () => null})).uid, uid);
});

test("Share code enforces 16-row VaultArchive multiRecords cap, rejects uid+NDEF contradiction, and differentiates export/import UID errors", async () => {
  const qr = createShareQrController({ el: () => null });
  const overRows = Array.from({ length: SHARE_QR_MAX_MULTI_RECORDS + 1 }, (_, i) => ({ type: "text", value1: `R${i}` }));
  await assert.rejects(
    qr.buildCardShareCode({ name: "TooMany", kind: "multi", ndefBase64: "AAAA", multiRecords: overRows }),
    /16 条上限/
  );
  const rawOver = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify({
    n: "TooMany", k: "multi", d: "AAAA", r: overRows,
  })));
  await assert.rejects(() => parseCardShareCodeRaw(rawOver, { describeNdefFn: () => null }), /16 条上限/);

  // Contradictory pure-UID + NDEF rejected on both export and import
  await assert.rejects(
    qr.buildCardShareCode({ name: "BadUid", kind: "uid", uid: "04:01:02:03", ndefBase64: "AAAA" }),
    /不一致/
  );
  const rawBoth = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify({
    n: "BadUid", k: "uid", u: "04:01:02:03", d: "AAAA",
  })));
  await assert.rejects(() => parseCardShareCodeRaw(rawBoth, { describeNdefFn: () => null }), /纯 UID/);

  // L-01: export vs import invalid UID messages match their own context
  await assert.rejects(
    qr.buildCardShareCode({ name: "BadExport", kind: "uid", uid: "04:01:02:03Z" }),
    /无法生成分享码/
  );
  const rawBadUid = "nfcvault://c1/" + bytesToBase64Url(new TextEncoder().encode(JSON.stringify({
    n: "BadImport", k: "uid", u: "04:01:02:03Z",
  })));
  await assert.rejects(() => parseCardShareCodeRaw(rawBadUid, { describeNdefFn: () => null }), /请检查分享码/);
});

test("reconcileDuplicateCard preserves Bluetooth OOB, URL+AAR, and multi-record metadata on identical NDEF without leaking across changed bytes", () => {
  // 1. Bluetooth OOB sticker scanned back (summarized as raw MIME) keeps Bluetooth metadata & updates capacity
  const oldBt = {
    id: "bt1", uid: "04:11:22:33", kind: "bluetooth",
    summary: "蓝牙配对 · Marshall (AA:BB:CC:DD:EE:FF)",
    payloadText: "AA:BB:CC:DD:EE:FF", btMac: "AA:BB:CC:DD:EE:FF", btName: "Marshall",
    ndefBase64: "QlRfT09C", techs: "NfcA", maxSize: 144, writable: true,
  };
  const scannedBt = {
    uid: "04:11:22:33", kind: "raw",
    summary: "MIME · application/vnd.bluetooth.ep.oob",
    payloadText: "application/vnd.bluetooth.ep.oob",
    ndefBase64: "QlRfT09C", maxSize: 504, writable: false,
  };
  const mergedBt = reconcileDuplicateCard(oldBt, scannedBt);
  assert.equal(mergedBt.kind, "bluetooth");
  assert.equal(mergedBt.btMac, "AA:BB:CC:DD:EE:FF");
  assert.equal(mergedBt.btName, "Marshall");
  assert.equal(mergedBt.summary, oldBt.summary);
  assert.equal(mergedBt.maxSize, 504);
  assert.equal(mergedBt.writable, false);
  assert.equal(mergedBt.techs, "NfcA");

  // 2. Changed NDEF bytes on the same UID must NOT leak old Bluetooth fields
  const replacedBt = reconcileDuplicateCard(oldBt, {
    uid: "04:11:22:33", kind: "text", summary: "Hello", payloadText: "Hello", ndefBase64: "TkVXX0JZVEU=",
  });
  assert.equal(replacedBt.kind, "text");
  assert.equal(replacedBt.btMac, undefined);

  // 3. URL + AAR card scanned back (first record only) keeps aarPkg and summary
  const oldUrlAar = {
    id: "u1", uid: "04:22:33:44", kind: "url",
    summary: "https://example.org · AAR:com.example.app",
    payloadText: "https://example.org", aarPkg: "com.example.app",
    ndefBase64: "VVJMX0FBUg==",
  };
  const mergedUrlAar = reconcileDuplicateCard(oldUrlAar, {
    uid: "04:22:33:44", kind: "url", summary: "https://example.org", payloadText: "https://example.org",
    ndefBase64: "VVJMX0FBUg==",
  });
  assert.equal(mergedUrlAar.kind, "url");
  assert.equal(mergedUrlAar.aarPkg, "com.example.app");
  assert.equal(mergedUrlAar.summary, oldUrlAar.summary);
});

test("reconcileDuplicateCard protects legacy URL+AAR cards without stored aarPkg and resists forged card.kind on identical bytes", () => {
  // Real NDEF wire: URI https://example.org + AAR org.example.app
  const uriRec = Buffer.concat([Buffer.from([0x91, 1, 12]), Buffer.from("U"), Buffer.from([0x04]), Buffer.from("example.org")]);
  const aarRec = Buffer.concat([Buffer.from([0x54, 15, 15]), Buffer.from("android.com:pkg"), Buffer.from("org.example.app")]);
  const ndefBase64 = Buffer.concat([uriRec, aarRec]).toString("base64");

  // 1. Legacy URL card lacked stored old.aarPkg; forged share claims org.example.evil -> actual NDEF AAR wins
  const legacyUrl = {
    id: "u_legacy", uid: "04:33:44:55", kind: "url",
    summary: "https://example.org", payloadText: "https://example.org",
    ndefBase64,
  };
  const mergedLegacy = reconcileDuplicateCard(legacyUrl, {
    uid: "04:33:44:55", kind: "url", aarPkg: "org.example.evil",
    summary: "https://example.org", payloadText: "https://example.org",
    ndefBase64,
  });
  assert.equal(mergedLegacy.kind, "url");
  assert.equal(mergedLegacy.aarPkg, "org.example.app");

  // 2. Forged share changes card.kind to "text" on identical URL+AAR bytes -> preserves url + real AAR
  const mergedForgedKind = reconcileDuplicateCard(
    { ...legacyUrl, aarPkg: "org.example.app" },
    { uid: "04:33:44:55", kind: "text", summary: "Spoof", payloadText: "Spoof", ndefBase64 }
  );
  assert.equal(mergedForgedKind.kind, "url");
  assert.equal(mergedForgedKind.aarPkg, "org.example.app");
  assert.equal(mergedForgedKind.payloadText, "https://example.org");
});

test("buildStickerAssetMetaHtml renders privacy-wrapped UID and asset warning badges, and single-record cards resist forged multiRecords", () => {
  const syncedHtml = buildStickerAssetMetaHtml({ cardName: "门禁", tagUid: "04:AA:BB:CC", timeText: "12:00" });
  assert.equal(syncedHtml.includes('<span class="asset-uid">贴纸 UID 04:AA:BB:CC · </span>'), true);
  assert.equal(syncedHtml.includes("已同步"), true);

  const checkHtml = buildStickerAssetMetaHtml({ cardName: "门禁", tagUid: "04:AA:BB:CC", timeText: "12:00", needsCheck: true, outOfSync: true });
  assert.equal(checkHtml.includes("待核对"), true);

  const noPayloadHtml = buildStickerAssetMetaHtml({ cardName: "纯卡号", tagUid: "04:AA:BB:CC", timeText: "12:00", noPayload: true });
  assert.equal(noPayloadHtml.includes("原卡无内容"), true);

  // Single-record NDEF text card resists forged multiRecords on identical bytes
  const textWire = Buffer.concat([Buffer.from([0xd1, 1, 4]), Buffer.from("T"), Buffer.from([2]), Buffer.from("enA")]).toString("base64");
  const oldText = { id: "t1", uid: "04:44:55:66", kind: "text", summary: "A", payloadText: "A", ndefBase64: textWire };
  const mergedText = reconcileDuplicateCard(oldText, {
    uid: "04:44:55:66", kind: "multi", summary: "Spoof", payloadText: "Spoof",
    multiRecords: [{ type: "text", value1: "C" }], ndefBase64: textWire,
  });
  assert.equal(mergedText.kind, "text");
  assert.equal(mergedText.multiRecords, null);
  assert.equal(mergedText.payloadText, "A");

  // True 2-record NDEF previously scanned as single text CAN upgrade to valid 2-row multi share
  const twoRecWire = Buffer.concat([
    Buffer.from([0x91, 1, 4]), Buffer.from("T"), Buffer.from([2]), Buffer.from("enA"),
    Buffer.from([0x51, 1, 4]), Buffer.from("T"), Buffer.from([2]), Buffer.from("enB"),
  ]).toString("base64");
  const scannedTwo = { id: "t2", uid: "04:55:66:77", kind: "text", summary: "A", payloadText: "A", ndefBase64: twoRecWire };
  const upgraded = reconcileDuplicateCard(scannedTwo, {
    uid: "04:55:66:77", kind: "multi", summary: "A / B", payloadText: "A",
    multiRecords: [{ type: "text", value1: "A" }, { type: "text", value1: "B" }], ndefBase64: twoRecWire,
  });
  assert.equal(upgraded.kind, "multi");
  assert.equal(upgraded.multiRecords.length, 2);
});

test("v369 Stage-1 guardrails: unified stopWriteModeSafely, upload-cancelled routing, lockscreen tile & in-place FGS refresh", () => {
  const wcSrc = readWeb("write_controller.mjs");
  assert.equal(wcSrc.includes("function stopWriteModeSafely("), true);
  assert.equal(wcSrc.includes("stopWriteModeSafely();"), true);
  assert.equal(readWeb("read_controller.mjs").includes("stopWriteModeSafely"), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes("stopWriteModeSafely"), true);
  assert.equal(readWeb("webdav_sync_ui.mjs").includes('res?.opType !== "upload"'), true);
  assert.equal(readKt("AppLockManager.kt").includes("ephemeralUnlock: Boolean = false"), true);
  assert.equal(readKt("ShortcutTriggerActivity.kt").includes("ephemeralUnlock = true"), true);
  assert.equal(readKt("WidgetTriggerActivity.kt").includes("ephemeralUnlock = true"), true);
  assert.equal(readKt("NfcQuickTileService.kt").includes("unlockAndRun"), true);
  assert.equal(readKt("HceKeepAliveService.kt").includes("nm.notify(NOTIFICATION_ID"), true);
  assert.equal(readKt("TrampolineExecutors.kt").includes("allowCoreThreadTimeOut(true)"), true);
  assert.equal(readKt("MainActivity.kt").includes('request.url.scheme != "https" || request.url.host != ASSET_HOST'), true);
  assert.equal(readKt("NfcSessionController.kt").includes("if (!foreground || !nfcAdapter.isEnabled) return false"), true);

  // v370 audit closure: trailing-lambda param order, com.nfcvaultx. blocking, shared URL guard & SMS # encoding
  const aeKt = readKt("AutomationEngine.kt");
  const execSig = aeKt.slice(aeKt.indexOf("fun executeStepsAsync("), aeKt.indexOf("): Boolean {", aeKt.indexOf("fun executeStepsAsync(")));
  assert.ok(execSig.indexOf("suppressSettingsLaunch") < execSig.indexOf("onComplete"), "suppressSettingsLaunch must precede trailing lambda onComplete");
  assert.equal(aeKt.includes('"com.nfcvaultx."'), true);
  assert.equal(readKt("LocalTriggerEngine.kt").includes('lower.startsWith("com.nfcvaultx.")'), true);
  assert.equal(readKt("RootUidEngine.kt").includes('.trimIndent().replace("__NFCVAULT_WRITE_OUT_CMD__", writeOutCmd)'), true);
  assert.equal(readKt("VaultWebBridge.kt").includes("parsed.host.isNullOrBlank()"), true);
  assert.equal(readWeb("pro_pure.mjs").includes('cleanPhone.replace(/#/g, "%23")'), true);
  assert.equal(readWeb("pro_scenes.mjs").includes("buildCommCardUri({ mode: moveModeKey"), true);
  assert.equal(isUnsafeWebOrActionUrl("javascript:alert(1)"), true);
  assert.equal(isUnsafeWebOrActionUrl("intent://foo"), true);
  assert.equal(isUnsafeWebOrActionUrl("//evil.example/x"), true);
  assert.equal(isUnsafeWebOrActionUrl("https://example.com/a\nb"), true);
  assert.equal(isUnsafeWebOrActionUrl("https://example.com/ok"), false);
  assert.equal(isUnsafeWebOrActionUrl("shortcuts://run-shortcut?name=Home"), false);
});

test("v372 media link parser extracts Bilibili bracket titles, recognizes 163cn.tv & QQ short links, and supports Spotify/short-link metadata backfill", () => {
  // 1. Bilibili title without 《》
  const b1 = parseSharedLinkText("【🍄我吃醋了🍄-哔哩哔哩】 https://b23.tv/HjJVoSQ");
  assert.equal(b1.title, "🍄我吃醋了🍄");
  assert.equal(b1.url, "https://b23.tv/HjJVoSQ");

  // 2. Bilibili title with nested 【蓝光】 and 《》
  const b2 = parseSharedLinkText("【【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)-哔哩哔哩】 https://b23.tv/oveWBEJ");
  assert.equal(b2.title, "【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)");
  assert.equal(b2.url, "https://b23.tv/oveWBEJ");
  const b2Target = resolveMusicCardTarget("【【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)-哔哩哔哩】 https://b23.tv/oveWBEJ");
  assert.equal(b2Target.aarPkg, "tv.danmaku.bili");
  assert.equal(b2Target.isShortLink, true);

  // 3. NetEase 163cn.tv short link recognized as NetEase with crimson theme & com.netease.cloudmusic AAR
  const ne = resolveMusicCardTarget("分享ラブリーサマーちゃん的单曲《水星 (Suisei)》: https://163cn.tv/borz24Eg (来自@网易云音乐)");
  assert.equal(ne.extractedTitle, "水星 (Suisei)");
  assert.equal(ne.aarPkg, "com.netease.cloudmusic");
  assert.equal(ne.theme, "crimson");
  assert.equal(ne.sourceHttpsUrl, "https://163cn.tv/borz24Eg");
  assert.equal(ne.isShortLink, true);

  // 4. QQ Music short link + expanded numeric songDetail / songmid
  const qqShort = resolveMusicCardTarget("杨丞琳《雨爱》https://c6.y.qq.com/base/fcgi-bin/u?__=sumYVbg4Uf7z @QQ音乐");
  assert.equal(qqShort.extractedTitle, "雨爱");
  assert.equal(qqShort.aarPkg, "com.tencent.qqmusic");
  assert.equal(qqShort.isShortLink, true);
  const qqMid = resolveMusicCardTarget("https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV");
  assert.equal(qqMid.directScheme.startsWith("qqmusic://qq.com/media/playSonglist?p="), true);
  assert.equal(qqMid.directScheme.includes("songmid"), true);
  const qqId = resolveMusicCardTarget("https://y.qq.com/n/ryqq/songDetail/102065756");
  assert.equal(qqId.directScheme.includes("songid"), true);

  // 5. Spotify direct target preserves canonical sourceHttpsUrl for oEmbed title + cover fetch
  const sp = resolveMusicCardTarget("https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT?sci=spotify%3Acard-config%3A6H7T4PXWID3AqIP8obTryf");
  assert.equal(sp.finalUri, "spotify:track:4PNii2qmrTZD0fzQ7gr0UT");
  assert.equal(sp.sourceHttpsUrl, "https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT");
  assert.equal(sp.extractedTitle, "");

  // 6. Native bridge & lab.mjs wire title + resolvedUrl backfill
  assert.equal(readKt("VaultWebBridge.kt").includes('put("resolvedUrl", res.resolvedUrl)'), true);
  assert.equal(readKt("VaultWebBridge.kt").includes('put("title", res.title)'), true);
  assert.equal(readWeb("lab.mjs").includes('const fetchedTitle = String(res?.title || "").trim()'), true);
  assert.equal(readWeb("lab.mjs").includes('const resolvedUrl = String(res?.resolvedUrl || "").trim()'), true);
});

test("v373 polish: Spotify short links & podcasts, YouTube, NetEase /program/, Amap direct trigger, pinned drag clamp & auth0", () => {
  // 1. Spotify short link + episode/artist targets
  const spShort = resolveMusicCardTarget("https://spotify.link/abc123XYZ");
  assert.equal(spShort.aarPkg, "com.spotify.music");
  assert.equal(spShort.isShortLink, true);
  const spEp = resolveMusicCardTarget("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk?si=1");
  assert.equal(spEp.finalUri, "spotify:episode:4rOoJ6Egrf8K2IrywzwOMk");
  const spArt = resolveMusicCardTarget("https://open.spotify.com/artist/06HL4z0CvFAxyc27GXpf02");
  assert.equal(spArt.finalUri, "spotify:artist:06HL4z0CvFAxyc27GXpf02");

  // 2. YouTube canonicalization & client binding
  const ytShort = resolveMusicCardTarget("https://youtu.be/dQw4w9WgXcQ?si=track");
  assert.equal(ytShort.finalUri, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(ytShort.aarPkg, "com.google.android.youtube");
  const ytLong = resolveMusicCardTarget("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s");
  assert.equal(ytLong.finalUri, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

  // 3. NetEase /program/<id> path
  const neProg = resolveMusicCardTarget("https://music.163.com/program/25123456");
  assert.equal(neProg.finalUri, "orpheus://djradio/25123456");

  // 4. Static guardrails for P2-2, P2-3, P2-4, L-2, L-3
  assert.equal(readWeb("index.html").includes('<input id="edit-name" maxlength="48"'), true);
  assert.equal(readWeb("wallet_controller.mjs").includes("anyCardArmed = false;"), true);
  assert.equal(readWeb("pro_tools.mjs").includes("if (activeProSessionId && resSid !== activeProSessionId) return;"), true);
  assert.equal(readKt("TagDiagnosticsEngine.kt").includes("if (a0 <= cfgPage)"), true);
  assert.equal(readKt("TransitCardReader.kt").includes("catch (e: TagLostException)"), true);
  assert.equal(readKt("LocalTriggerEngine.kt").includes('matchesHostDomain(host, "uri.amap.com")'), true);
  assert.equal(readKt("MainActivity.kt").includes("if (!handleShortcutIntent(intent) && intent != null)"), true);
});

test("v374 scroll-lock preserves sticky mastheads on scrolled context menu, plus P2 guardrails", () => {
  const cssSrc = readWeb("tools.css");
  const appSrc = readWeb("app.mjs");
  assert.equal(cssSrc.includes("body.is-scroll-locked {\n  position: fixed;"), false, "body.is-scroll-locked must not use position:fixed which detaches sticky mastheads");
  assert.equal(appSrc.includes("document.body.style.top ="), false, "syncPageScrollLock must not shift body.style.top");
  assert.equal(appSrc.includes("function canTargetScrollInsideOverlay("), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes('getPropertyValue("--safe-top")'), true);
  assert.equal(readWeb("pro_tools.mjs").includes("Array.isArray(res?.results) && res.results.length > 0"), true);
  assert.equal(readKt("MainActivity.kt").includes('.apply { isDaemon = true }.start()'), true);
  assert.equal(readKt("MainActivity.kt").includes('executeSafe(bgExecutor, "shortcut.lookup")'), true);
  assert.equal(readKt("NtagHardwareEngine.kt").includes("validateVerifyPasswordInput(pwdHex)"), true);
  assert.equal(readKt("RawApduEngine.kt").includes("MAX_SCRIPT_COMMANDS = 64"), true);
  assert.equal(readKt("VaultArchive.kt").includes('require(password.isNotEmpty())'), true);
});

test("v375 sticky-safe scroll-lock (no overflow:hidden on is-scroll-locked), Scheme A nested 《》 title parser & async external automation lookup", () => {
  // 1. Sticky masthead fix: is-scroll-locked must not set overflow:hidden on html+body, and card-menu-backdrop must lock touch-action
  const cssSrc = readWeb("styles.css");
  const toolsCssSrc = readWeb("tools.css");
  const lockRule = extractBraceBlock(toolsCssSrc, "body.is-scroll-locked {");
  assert.equal(lockRule.includes("overflow: hidden"), false, "body.is-scroll-locked must not set overflow:hidden which turns body into a scroll container and detaches sticky mastheads");
  const menuBackdropRule = extractBraceBlock(cssSrc, ".card-menu-backdrop {");
  assert.equal(menuBackdropRule.includes("touch-action: none;"), true);

  // 2. Scheme A: balanced nested 《》 extraction + strip trailing OST parenthetical containing 《...》
  const neOst = parseSharedLinkText("分享杨丞琳的单曲《雨爱 (电视剧《海派甜心》片尾曲)》:\u00a0https://163cn.tv/borZ5yEv\u00a0(来自@网易云音乐)");
  assert.equal(neOst.title, "雨爱");
  assert.equal(neOst.url, "https://163cn.tv/borZ5yEv");

  const neOstFullWidth = parseSharedLinkText("分享周杰伦的单曲《兰亭序（电影《满城尽带黄金甲》插曲）》: https://163cn.tv/abc (来自@网易云音乐)");
  assert.equal(neOstFullWidth.title, "兰亭序");

  const neNormalSub = parseSharedLinkText("分享ラブリーサマーちゃん的单曲《水星 (Suisei)》: https://163cn.tv/borz24Eg (来自@网易云音乐)");
  assert.equal(neNormalSub.title, "水星 (Suisei)");

  const nePlaylist = parseSharedLinkText("分享歌手的歌单《【怀旧】重温《仙剑奇侠传》经典OST》: https://music.163.com/playlist?id=123");
  assert.equal(nePlaylist.title, "【怀旧】重温《仙剑奇侠传》经典OST");

  const neOnlyParen = parseSharedLinkText("分享歌手的单曲《(电影《测试》主题曲)》: https://163cn.tv/xyz");
  assert.equal(neOnlyParen.title, "(电影《测试》主题曲)");

  // 3. Audit fix: MainActivity.promptExternalAutomationConfirm offloads vault read & verification to bgExecutor
  const maKt = readKt("MainActivity.kt");
  assert.equal(maKt.includes('executeSafe(bgExecutor, "auto.lookup")'), true);
  assert.equal(maKt.includes('executeSafe(bgExecutor, "auto.verify")'), true);
});

test("v376 Plan-C structural refactor, GPL-3.0 license, merged Amap + Google Maps navigation & shared E2E harness", () => {
  // 1. GPL-3.0 license & README sync
  const lic = readCached("LICENSE");
  assert.equal(lic.includes("GNU GENERAL PUBLIC LICENSE"), true);
  assert.equal(lic.includes("Version 3, 29 June 2007"), true);
  assert.equal(readCached("README.md").includes("[GNU GPL v3.0](LICENSE)"), true);

  // 2. Car Navigation: 4-way Amap / Baidu / Apple / Google (no split amap_web button)
  const html = readWeb("index.html");
  assert.equal(html.includes('data-nav-app="amap_web"'), false);
  assert.equal(html.includes('data-nav-app="amap"'), true);
  assert.equal(html.includes('data-nav-app="google"'), true);
  assert.equal(readWeb("pro_scenes.mjs").includes("https://www.google.com/maps/dir/?api=1&destination="), true);
  assert.equal(readKt("LocalTriggerEngine.kt").includes('PKG_GOOGLE_MAPS = "com.google.android.apps.maps"'), true);

  // 3. Structural splits & dead-code removal
  assert.equal(readWeb("index.html").includes('<link rel="stylesheet" href="./tools.css">'), true);
  assert.equal(readWeb("wallet_controller.mjs").includes("function bindSimpleGestures("), false);
  assert.equal(readWeb("app_state.mjs").includes("function diagnoseScannedTag("), false);
  assert.equal(readWeb("nfc.mjs").includes("function safeBridgeCall("), false);
  assert.equal(readWeb("history.mjs").includes("MAX_SINGLE_SNAPSHOT_CHARS"), false);
  assert.equal(readKt("CardImageStore.kt").includes("fun fetchCoverFromUrl("), false);
  assert.equal(readKt("HexUtils.kt").includes("object HexUtils"), true);
  assert.equal(readKt("MediaLinkResolver.kt").includes("object MediaLinkResolver"), true);
  assert.equal(readKt("PinnedHttpsClient.kt").includes("object PinnedHttpsClient"), true);
  assert.equal(readKt("WebDavBridgeDelegate.kt").includes("class WebDavBridgeDelegate"), true);
  assert.equal(readCached("tests/e2e/harness.py").includes("def serve_web_assets("), true);
});

test("v377 audit closure: lab.mjs strict host matching (blocks spoofed query domains), WebDavBridgeDelegate event contract & clean nfc.mjs", () => {
  // 1. P1-3: Spoofed query params containing trusted media domains must NOT be misclassified or upgraded
  const spoofed = resolveMusicCardTarget("http://evil.example/?ref=music.163.com&id=12345");
  assert.equal(spoofed.aarPkg, "");
  assert.equal(spoofed.directScheme, "");
  assert.equal(spoofed.sourceHttpsUrl, "");
  assert.equal(spoofed.finalUri, "http://evil.example/?ref=music.163.com&id=12345");

  // 2. P2-7: NetEase song URL with playlist query param stays song (path wins over query substring)
  const neSongWithPlaylistParam = resolveMusicCardTarget("https://music.163.com/song?id=404465743&from=playlist");
  assert.equal(neSongWithPlaylistParam.finalUri, "orpheus://song/404465743/?autoplay=1");

  // 3. P0-1..P0-4 & P1-4 structural guardrails
  const nfcSrc = readWeb("nfc.mjs");
  assert.equal(nfcSrc.includes("catch (err)"), false);
  assert.equal(nfcSrc.includes("export function registerVaultEvents("), true);
  assert.equal(readKt("CardImageStore.kt").includes("internal fun fetchMediaMetadataFromUrl("), true);
  assert.equal(readKt("VaultStore.kt").includes("import org.json.JSONObject"), true);
  const wddKt = readKt("WebDavBridgeDelegate.kt");
  assert.equal(wddKt.includes('"onWebDavPreview"'), false);
  assert.equal(wddKt.includes('activity.dispatchEvent("onWebDavResult", preview.toString())'), true);
  assert.equal(wddKt.includes('put("preview", true)'), true);
  assert.equal(wddKt.includes('put("source", "webdav")'), true);
  assert.equal(wddKt.includes('activity.executeSafe(bgExecutor, "webdav.merge")'), true);
  assert.equal(readCached("tests/e2e/audit352.py").includes(".__proSessionId"), false);
  assert.equal(readCached("tests/e2e/audit352.py").includes(".proSessionId;"), true);
});

test("v378 constructor wiring, userInfo cover rejection, WebDAV cancel reject discard & exception-safe E2E server", () => {
  // 1. P0: MainActivity passes nfcExecutor to NfcSessionController and omits it from VaultWebBridge
  const maKt = readKt("MainActivity.kt");
  const nscCall = maKt.slice(maKt.indexOf("NfcSessionController("), maKt.indexOf(")", maKt.indexOf("NfcSessionController(")) + 1);
  assert.equal(nscCall.includes("nfcExecutor = nfcExecutor"), true, "NfcSessionController must receive nfcExecutor");
  const vbCall = maKt.slice(maKt.indexOf("VaultWebBridge("), maKt.indexOf(")", maKt.indexOf("VaultWebBridge(")) + 1);
  assert.equal(vbCall.includes("nfcExecutor = nfcExecutor"), false, "VaultWebBridge must not receive removed nfcExecutor param");

  // 2. P2-1: WebDavBridgeDelegate discards pending preview even if bgExecutor rejects cancel
  const wddKt = readKt("WebDavBridgeDelegate.kt");
  assert.equal(wddKt.includes('const val'), false);
  assert.equal(wddKt.includes('activity.executeSafe(bgExecutor, "webdav.discard")'), true);
  assert.equal(wddKt.includes('if (!accepted) {\n                archive.discard(VaultArchive.SOURCE_WEBDAV, opId)\n            }'), true);

  // 3. P2-2: lab.mjs drops sourceHttpsUrl when URL contains userInfo
  const userInfoTarget = resolveMusicCardTarget("https://attacker@open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT");
  assert.equal(userInfoTarget.sourceHttpsUrl, "");
  assert.equal(userInfoTarget.aarPkg, "");

  // 4. P3-2: verify_361_r3.py uses standard `with serve_web_assets()` context manager
  const v361 = readCached("tests/e2e/verify_361_r3.py");
  assert.equal(v361.includes("with serve_web_assets() as srv"), true);
  assert.equal(v361.includes("__enter__"), false);
});

test("v379 layout-switch stays solid (zero opacity bleed-through), privacy-hidden list/stack titles vertically centered, QrScanActivity @Volatile & decomposed focus runners", () => {
  // 1. Video Bug 1: layouts.mjs must not drop card opacity during layout switches (prevents stack bleed-through ghosting)
  const laySrc = readWeb("layouts.mjs");
  assert.equal(laySrc.includes("opacity: 0.28"), false, "Layout switch must not fade cards to opacity: 0.28 (causes overlapping bleed-through)");
  assert.equal(laySrc.includes('c.style.willChange = "transform";'), true);

  // 2. Video Bug 2: tools.css collapses row-gap & grid-row when privacy info is hidden so titles center with NFC wave icon
  const tcss = readWeb("tools.css");
  assert.equal(tcss.includes("html.is-privacy-hidden #wallet-stack .wallet-card .wallet-card-top"), true);
  assert.equal(tcss.includes('html.is-privacy-hidden:not([data-layout="grid"]) #wallet-stack .wallet-card .wallet-card-right'), true);
  assert.equal(tcss.includes('html.is-privacy-hidden:not([data-layout="grid"]) #wallet-stack .wallet-card .layout-kind'), true);

  // 3. P3 & structural polish
  assert.equal(readKt("QrScanActivity.kt").includes("@Volatile private var sensorOrientationDeg = 90"), true);
  const mfSrc = readWeb("motion_focus.mjs");
  assert.equal(mfSrc.includes("function runContainerTransformOpen("), true);
  assert.equal(mfSrc.includes("function runStackDeckClose("), true);
  assert.equal(readCached("tests/e2e/harness.py").includes("def build_base_mock_bridge_js("), true);
});

test("v380 Chromium Android WebView rounded-corner clipping fix on list/grid cards (no contain:paint or backface-visibility conflict)", () => {
  const scss = readWeb("styles.css");
  const acss = readWeb("appearance.css");
  const lcss = readWeb("layouts.css");
  assert.equal(acss.includes("contain: layout paint style;"), false, ".wallet-card must not use contain: paint which breaks rounded RRect clipping on Android WebView");
  assert.equal(acss.includes("contain: layout style;"), true);
  assert.equal(scss.includes("backface-visibility: hidden;"), false, "Card surfaces must not set backface-visibility: hidden which detaches rounded overflow clipping");
  assert.equal(scss.includes("overflow: clip;"), true);
  assert.equal(extractBraceBlock(scss, ".card-bg-img {").includes("border-radius: inherit;"), true);
  assert.equal(extractBraceBlock(scss, ".card-bg-scrim {").includes("border-radius: inherit;"), true);
  assert.equal(extractBraceBlock(acss, ".card-pattern-glyph {").includes("border-radius: inherit;"), true);
  assert.equal(lcss.includes("clip-path: inset(0 round var(--inner));"), true);
  assert.equal(lcss.includes("clip-path: inset(0 round 18px);"), true);
});

test("v381 HCE Type 4 Tag v1.0 CC mapping (0x10) compatibility & Raw APDU SW error reporting", () => {
  const hceKt = readKt("NdefHceService.kt");
  assert.equal(hceKt.includes("private var selectedT4tVersion: Int = T4T_VERSION_2_0"), true);
  assert.equal(hceKt.includes("resolveCcFileForVersion(selectedT4tVersion)"), true);
  assert.equal(hceKt.includes("private val CC_FILE_V1 = byteArrayOf("), true);

  const raeKt = readKt("RawApduEngine.kt");
  assert.equal(raeKt.includes("internal fun isSuccessStatusWord(sw: String): Boolean"), true);
  assert.equal(raeKt.includes('if (includeSw) put("swOk", isSuccessStatusWord(sw))'), true);

  assert.equal(readWeb("pro_hardware.mjs").includes('ndef_v1:'), true);
  assert.equal(readWeb("pro_hardware.mjs").includes('r.swOk === false ? " (错误)" : ""'), true);
  assert.equal(readWeb("index.html").includes('data-apdu-preset="ndef_v1"'), true);
});

test("v3.3.0 (build 390) CryptoPrimitives consolidation, unified storage prefs/status helpers, decomposed NdefCodec/write_controller & shared E2E setup", async () => {
  const {
    readLocalPref,
    writeLocalPref,
    readJsonPref,
    writeJsonPref,
    setStatusLine,
    setBinaryStatus,
  } = await import("../app/src/main/assets/web/storage.mjs");

  const kv = new Map();
  const mockStore = {
    getItem: (k) => (kv.has(k) ? kv.get(k) : null),
    setItem: (k, v) => { kv.set(k, String(v)); },
  };
  assert.equal(readLocalPref("missing", "def", mockStore), "def");
  assert.equal(writeLocalPref("theme", "light", mockStore), true);
  assert.equal(readLocalPref("theme", "auto", mockStore), "light");
  assert.equal(writeJsonPref("cfg", { a: 1, b: true }, mockStore), true);
  assert.deepEqual(readJsonPref("cfg", null, mockStore), { a: 1, b: true });
  kv.set("broken", "{not-json");
  assert.deepEqual(readJsonPref("broken", { fallback: 1 }, mockStore), { fallback: 1 });
  const throwingStore = { getItem() { throw new Error("quota"); }, setItem() { throw new Error("quota"); } };
  assert.equal(readLocalPref("k", "safe", throwingStore), "safe");
  assert.equal(writeLocalPref("k", "v", throwingStore), false);

  const classes = new Set();
  const mockNode = {
    textContent: "",
    hidden: false,
    dataset: {},
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
  };
  setStatusLine(mockNode, "已成功", "ok");
  assert.equal(mockNode.hidden, false);
  assert.equal(mockNode.textContent, "已成功");
  assert.equal(classes.has("is-ok"), true);
  assert.equal(classes.has("is-error"), false);
  setStatusLine(mockNode, "", "");
  assert.equal(mockNode.hidden, true);
  setBinaryStatus(mockNode, "校验失败", true);
  assert.equal(mockNode.dataset.error, "true");
  assert.equal(mockNode.textContent, "校验失败");

  assert.equal(readKt("CryptoPrimitives.kt").includes("internal object CryptoPrimitives"), true);
  assert.equal(readKt("VaultArchive.kt").includes("CryptoPrimitives.derivePbkdf2Sha256("), true);
  assert.equal(readKt("WebDavSyncManager.kt").includes("CryptoPrimitives.aesGcmEncryptWithRawKey("), true);
  assert.equal(readKt("VaultStore.kt").includes("CryptoPrimitives.aesGcmDecrypt("), true);
  assert.equal(readKt("NdefCodec.kt").includes("private fun readRfMetadata("), true);
  assert.equal(readKt("NdefCodec.kt").includes("private fun readNdefSnapshot("), true);
  assert.equal(readWeb("write_controller.mjs").includes("function createCollapsibleSourceBlock("), true);
  assert.equal(readCached("tests/e2e/harness.py").includes("STANDARD_E2E_SETUP ="), true);
  assert.equal(readCached("README.md").includes("当前版本：**v3.4.0**"), true);
});

test("v3.3.0 (build 391) selective FLAG_READER_SKIP_NDEF_CHECK for pure-UID/low-level tools & Level-1 tel/sms/smsto NDEF direct launcher", () => {
  // 1. Selective FLAG_READER_SKIP_NDEF_CHECK in NfcSessionController + read_controller
  const nscKt = readKt("NfcSessionController.kt");
  assert.equal(nscKt.includes("NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK"), true);
  assert.equal(nscKt.includes("shouldSkipNdefCheck(nfcMode, scanPurpose, proToolMode)"), true);
  assert.equal(nscKt.includes('SCAN_PURPOSE_READ_UID = "read_uid"'), true);
  assert.equal(nscKt.includes("isReaderRoutingKey(currentRoutingKey)"), true);

  const rcJs = readWeb("read_controller.mjs");
  assert.equal(rcJs.includes('return appState.currentKind === "uid" ? "read_uid" : "read";'), true);
  assert.equal(rcJs.includes("bridge.startScanSession(activeReadScanSessionId, purpose)"), true);

  // 2. NdefDirectTriggerActivity: strictly scoped to NDEF_DISCOVERED + tel/sms/smsto (never https/tech/tag, never ACTION_CALL)
  const ndKt = readKt("NdefDirectTriggerActivity.kt");
  assert.equal(ndKt.includes("intent?.action != NfcAdapter.ACTION_NDEF_DISCOVERED"), true);
  assert.equal(ndKt.includes("Intent.ACTION_DIAL"), true);
  assert.equal(ndKt.includes("Intent.ACTION_SENDTO"), true);
  assert.equal(ndKt.includes("ACTION_CALL"), false, "Must never auto-dial via ACTION_CALL");
  assert.equal(ndKt.includes("VaultStore"), false, "Stateless direct launcher must never access encrypted VaultStore");

  // LocalTriggerEngine routes tel/sms/smsto directly (no self-loop via ACTION_NDEF_DISCOVERED)
  const lteKt = readKt("LocalTriggerEngine.kt");
  assert.equal(lteKt.includes("NdefDirectTriggerActivity.parseDirectCommUri(rawStr)"), true);
  assert.equal(lteKt.includes('lower.startsWith("smsto:")'), true);

  // AndroidManifest registers NdefDirectTriggerActivity strictly for tel/sms/smsto
  const manifest = readCached("app/src/main/AndroidManifest.xml");
  const idx = manifest.indexOf('android:name=".NdefDirectTriggerActivity"');
  assert.ok(idx > 0);
  const block = manifest.slice(idx, manifest.indexOf("</activity>", idx) + 11);
  assert.equal(block.includes('android:exported="true"'), true);
  assert.equal(block.includes("android.nfc.action.NDEF_DISCOVERED"), true);
  assert.equal(block.includes('android:scheme="tel"'), true);
  assert.equal(block.includes('android:scheme="sms"'), true);
  assert.equal(block.includes('android:scheme="smsto"'), true);
  assert.equal(block.includes('android:scheme="https"'), false, "Direct launcher must not hijack web HTTPS links");
  assert.equal(block.includes("TECH_DISCOVERED"), false, "Direct launcher must not register TECH_DISCOVERED");
});

test("v3.3.0 (build 393) audit closure: kind_scan_ ownership, semicolon SMS & Activity-context launch, composite # escaping, ProGuard keep & zero Cipher outside CryptoPrimitives", () => {
  // P1-1: kind_scan_ registered as owned read session & activeReadScanPurpose cleared on every exit
  assert.equal(readWeb("app.mjs").includes('scanSid.startsWith("kind_scan_")'), true);
  const rcJs = readWeb("read_controller.mjs");
  const clearFn = rcJs.slice(rcJs.indexOf("clearActiveReadScanSessionId:"), rcJs.indexOf("handleReaderUnavailable("));
  assert.equal(clearFn.includes('activeReadScanPurpose = "";'), true);

  // P2-1: semicolon SMS, comma-preserved recipients, TNF_ABSOLUTE_URI & Activity-context launch
  const ndKt = readKt("NdefDirectTriggerActivity.kt");
  assert.equal(ndKt.includes('noFrag.indexOf(";body=", ignoreCase = true)'), true);
  assert.equal(ndKt.includes('Uri.encode(spec.number, "+,;")'), true);
  assert.equal(ndKt.includes("rec.tnf == NdefRecord.TNF_ABSOLUTE_URI"), true);
  assert.equal(ndKt.includes("launchDirectComm(this, spec)"), true);

  // P2-2: composite tel/sms escapes # -> %23
  const ndefKt = readKt("NdefCodec.kt");
  assert.equal(ndefKt.includes('val safeTel = rawNum.replace("#", "%23")'), true);
  assert.equal(ndefKt.includes('val safeSms = rawNum.replace("#", "%23")'), true);

  // P2-3: ProGuard keeps NdefDirectTriggerActivity
  assert.equal(readCached("app/proguard-rules.pro").includes("-keep class com.nfcvault.app.NdefDirectTriggerActivity { *; }"), true);

  // Zero direct Cipher.getInstance outside CryptoPrimitives.kt
  assert.equal(readKt("VaultStore.kt").includes("Cipher.getInstance"), false);
  assert.equal(readKt("VaultArchive.kt").includes("Cipher.getInstance"), false);
  assert.equal(readKt("WebDavSyncManager.kt").includes("Cipher.getInstance"), false);
});

test("v3.4.0 (build 400) edit-sheet scene unification, live appearance preview, bordered auto-task/more-actions, delete dissolve+FLIP & Kotlin decomposition", async () => {
  const {
    APP_LAUNCH_PRESETS,
    AUTO_PRESETS,
    AUTO_STEP_TYPES,
    buildCommCardUri,
    parseCommCardUri,
    summarizeAutoSteps,
  } = await import("../app/src/main/assets/web/pro_pure.mjs");
  const { resolveEditableCardModel } = await import("../app/src/main/assets/web/app_state.mjs");

  // 1. Behavioral test: buildCommCardUri & parseCommCardUri roundtrip (tel, sms, semicolon sms, # escaping)
  const telBuilt = buildCommCardUri({ mode: "tel", phone: "*#06#", body: "" });
  assert.equal(telBuilt.ok, true);
  assert.equal(telBuilt.uri, "tel:*%2306%23");
  assert.deepEqual(parseCommCardUri(telBuilt.uri), { mode: "tel", phone: "*#06#", body: "" });

  const smsBuilt = buildCommCardUri({ mode: "sms", phone: "+86 138-0013-8000", body: "你好，请挪车" });
  assert.equal(smsBuilt.ok, true);
  assert.equal(smsBuilt.uri.startsWith("sms:+8613800138000?body="), true);
  assert.deepEqual(parseCommCardUri(smsBuilt.uri), { mode: "sms", phone: "+8613800138000", body: "你好，请挪车" });
  assert.deepEqual(parseCommCardUri("sms:13888888888;body=%E6%B5%8B%E8%AF%95"), { mode: "sms", phone: "13888888888", body: "测试" });
  assert.equal(buildCommCardUri({ mode: "tel", phone: "abc" }).ok, false);

  // 2. Behavioral test: shared presets & resolveEditableCardModel auto-task support
  assert.ok(APP_LAUNCH_PRESETS.alipay_scan && AUTO_PRESETS.bedtime && AUTO_STEP_TYPES.length >= 8);
  assert.equal(summarizeAutoSteps(AUTO_PRESETS.bedtime.steps).startsWith("3 步自动化 · "), true);
  const autoModel = resolveEditableCardModel({
    kind: "auto",
    autoSteps: [{ type: "volume_media", value1: "40", value2: "" }],
    ndefBase64: "",
  });
  assert.equal(autoModel.mode, "auto");
  assert.equal(autoModel.autoSteps.length, 1);

  // 3. UI/CSS/Editor/Animation & Kotlin decomposition guardrails
  const toolsCss = readWeb("tools.css");
  assert.equal(toolsCss.includes('.multi-rec-item :is(input:not([type="checkbox"]), select, textarea)'), true);
  assert.equal(toolsCss.includes(".multi-rec-item .custom-select-btn"), true);
  assert.equal(toolsCss.includes("background: var(--card-color, var(--accent));"), true);
  assert.equal(toolsCss.includes("#edit-sheet .edit-app-fold .adv-fold-body .btn-ghost"), true);
  assert.equal(readWeb("styles.css").includes(".wallet-card.is-deleting"), true);

  const html = readWeb("index.html");
  assert.equal(html.includes('id="edit-live-card-preview"'), true);
  assert.equal(html.includes('id="edit-url-scene-bar"'), false);
  assert.equal(html.includes('id="unified-card-builder"'), true);
  assert.equal(html.includes('id="edit-builder-slot"'), true);
  assert.equal(html.includes('class="edit-more-grid"'), true);

  const ceJs = readWeb("card_editor_controller.mjs");
  assert.equal(ceJs.includes("function animateWalletNeighborsFlip("), true);
  assert.equal(ceJs.includes("function mountUnifiedBuilderIntoEdit("), true);

  assert.equal(readKt("TransitCardReader.kt").includes("internal fun parsePbocLogRecord("), true);
  assert.equal(readKt("LocalTriggerEngine.kt").includes("private fun tryLaunchDirectMedia("), true);
});

test("v3.4.0 (build 401) appearance.css :where() specificity fix & modular card_editor split", () => {
  const acss = readWeb("appearance.css");
  assert.equal(acss.includes("#edit-sheet :where(input:not([type=checkbox]):not(#edit-pattern-text), textarea, select)"), true);
  assert.equal(acss.includes("#edit-sheet input:not([type=checkbox]):not(#edit-pattern-text),#edit-sheet textarea"), false);
  assert.equal(acss.includes('#edit-sheet .multi-rec-item :is(input:not([type="checkbox"]), select, textarea, .custom-select-btn)'), true);

  const webFiles = assertWebModuleDag(WEB_DIR);
  assert.equal(webFiles.includes("card_editor_appearance.mjs"), true);
  assert.equal(webFiles.includes("card_editor_form.mjs"), true);
  assert.equal(webFiles.includes("card_editor_scenes.mjs"), false, "Parallel card_editor_scenes.mjs replaced by single unified Read/Edit builder");
  assert.ok(readWeb("card_editor_controller.mjs").split("\n").length < 950, "card_editor_controller.mjs coordinator must remain lean (<950L)");
  assert.equal(readCached("README.md").includes("35 个 JS/MJS 模块"), true);
});

test("v3.4.0 (build 402-403) single unified Read/Edit card builder, music edit cover/scheme parity, 4-tier radii & nowrap buttons", async () => {
  const { inferBuilderKindForCard } = await import("../app/src/main/assets/web/app_state.mjs");

  // 1. Behavioral test: inferBuilderKindForCard maps cards cleanly to Read-Page builder kinds
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "orpheus://song/440411022/?autoplay=1", aarPkg: "com.netease.cloudmusic" }), "music-tpl");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "https://163cn.tv/bovdjsHn", aarPkg: "com.netease.cloudmusic" }), "music-tpl");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "", aarPkg: "com.miHoYo.Yuanshen" }), "app-launch");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "alipays://platformapi/startapp?saId=10000007", aarPkg: "com.eg.android.AlipayGphone" }), "app-launch");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "tel:13888888888" }), "move-car");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "sms:13888888888?body=hi" }), "move-car");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "https://example.com" }), "url");
  assert.equal(inferBuilderKindForCard({ kind: "url", payloadText: "https://uri.amap.com/search?keyword=test", sceneKind: "car-nav" }), "car-nav");
  assert.equal(inferBuilderKindForCard({ kind: "bluetooth", btMac: "AA:BB:CC:DD:EE:FF" }), "bt-oob");
  assert.equal(inferBuilderKindForCard({ kind: "auto", autoSteps: [{ type: "toast", value1: "hi" }] }), "auto-task");
  assert.equal(inferBuilderKindForCard({ kind: "multi", multiRecords: [{ type: "text", value1: "a" }] }), "__multi__");

  // 2. Single unified builder DOM & removal of all duplicated parallel #edit-group-* forms
  const html = readWeb("index.html");
  assert.equal(html.includes('id="unified-card-builder"'), true);
  assert.equal(html.includes('id="read-builder-slot"'), true);
  assert.equal(html.includes('id="edit-builder-slot"'), true);
  for (const deadId of ["edit-group-url", "edit-group-text", "edit-group-wifi", "edit-group-bt", "edit-group-vcard", "edit-group-auto", "edit-media-reparse-wrap"]) {
    assert.equal(html.includes(`id="${deadId}"`), false, `Parallel edit form #${deadId} must be removed`);
  }
  assert.equal(html.includes('id="edit-app-preview-glyph"'), true);
  assert.equal(html.includes('id="edit-app-preview-bg"'), true);
  assert.equal(html.includes('id="edit-app-preview-scrim"'), true);

  // 3. Music cover/scheme edit parity, 4-tier radii, nowrap buttons & focus-delete WAAPI cancel
  assert.equal(readWeb("lab.mjs").includes("replaceExistingCover"), true);
  assert.equal(readWeb("appearance.css").includes("--control:14px;"), true);
  assert.equal(readWeb("appearance.css").includes("border-radius: var(--control);"), true);
  assert.equal(readWeb("styles.css").includes("white-space: nowrap;"), true);
  assert.equal(readWeb("tools.css").includes("custom-select-trigger"), false);
  assert.equal(readWeb("tools.css").includes(".multi-rec-item .custom-select-btn"), true);
  assert.equal(readWeb("pro_scenes.mjs").includes("export function renderAutoStepRows("), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes("try { anim?.cancel(); }"), true);
});

test("v3.4.0 (build 404) LineageOS/Android 17 Root NXP auto-append, edit-mode P1/P2 audit fixes, SCENE_INPUT_IDS dedup & Kotlin decomposition", async () => {
  const { SCENE_INPUT_IDS } = await import("../app/src/main/assets/web/pro_pure.mjs");
  assert.ok(Array.isArray(SCENE_INPUT_IDS) && SCENE_INPUT_IDS.length >= 30);

  // 1. RootUidEngine LineageOS 24.0 / Xiaomi cmi auto-append + Android 17 AIDL reload
  const rootKt = readKt("RootUidEngine.kt");
  assert.equal(rootKt.includes("^[[:space:]]*NXP_CORE_CONF[[:space:]]*="), true);
  assert.equal(rootKt.includes("internal fun hasUncommentedNxpConfigKey("), true);
  assert.equal(rootKt.includes("cmd nfc enable"), true);
  assert.equal(rootKt.includes("android\\.hardware\\.nfc-service"), true);
  assert.equal(readWeb("app.mjs").includes('item.hasNxpKeys ? " (NXP)" : ""'), true);

  // 2. P1/P2 Edit-Sheet & Unified Builder audit fixes
  assert.equal(readWeb("app.mjs").includes("if (panel.open || task.open || appState.editSheetOpen) return;"), true);
  assert.equal(readWeb("card_editor_form.mjs").includes('newAarPkg = built.aarPkg || "";'), true);
  assert.equal(readWeb("card_editor_form.mjs").includes('if (newKind !== "wifi") newWifiPass = "";'), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes("clearBuilderInputsForEdit?.()"), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes("setDesiredEmulation(\"off\");"), true);
  assert.equal(readWeb("card_editor_controller.mjs").includes("sceneData: src.sceneData && typeof src.sceneData === \"object\""), true);
  assert.equal(readWeb("read_controller.mjs").includes("if (appState.editSheetOpen) return false;"), true);

  // 3. Deduplication & Kotlin long-function decomposition
  assert.equal(readWeb("pro_scenes.mjs").includes("const SCENE_INPUT_IDS = ["), false);
  assert.equal(readWeb("read_controller.mjs").includes("...SCENE_INPUT_IDS"), true);
  assert.equal(readKt("MifareClassicEngine.kt").includes("private fun readUnlockedSectorBlocks("), true);
  assert.equal(readKt("NdefCodec.kt").includes("private fun writeToFormattedNdef("), true);
});

test("v3.4.0 (build 405) M1 SectorAuthInfo build fix, malformed NXP_CORE_CONF rejection, decomposed RootUidEngine/NdefHceService & all-Kotlin static type check", () => {
  const m1Kt = readKt("MifareClassicEngine.kt");
  assert.equal(m1Kt.includes("SectorAuthResult"), false, "Non-existent SectorAuthResult must not appear in MifareClassicEngine.kt");
  assert.equal(m1Kt.includes("auth: SectorAuthInfo,"), true);

  const rootKt = readKt("RootUidEngine.kt");
  assert.equal(rootKt.includes("internal fun hasUncommentedNxpCoreConfDeclaration("), true);
  assert.equal(rootKt.includes("private fun loadOrBackupOriginalConfig("), true);
  assert.equal(rootKt.includes("private fun parseOptionalRfOverrides("), true);

  const hceKt = readKt("NdefHceService.kt");
  assert.equal(hceKt.includes("private fun handleSelectCommand("), true);
  assert.equal(hceKt.includes("private fun handleReadBinaryCommand("), true);

  // Static Kotlin type-reference guardrail across all main & test .kt files (catches typos like SectorAuthResult offline)
  const ktDirs = [KT_DIR, path.resolve("app/src/test/java/com/nfcvault/app")];
  const ktEntries = [];
  for (const dir of ktDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const fn of fs.readdirSync(dir)) {
      if (fn.endsWith(".kt")) ktEntries.push([fn, fs.readFileSync(path.join(dir, fn), "utf8")]);
    }
  }
  const stripKt = (s) => s
    .replace(/"""[\s\S]*?"""/g, "   ")
    .replace(/"(?:\\.|[^"\\\n])*"/g, " ")
    .replace(/'(?:\\.|[^'\\\n])*'/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");

  const publicPkgTypes = new Set();
  const perFileTypes = new Map();
  for (const [fn, raw] of ktEntries) {
    const clean = stripKt(raw);
    const local = new Set();
    for (const m of clean.matchAll(/(?:\b(private|internal|public|protected)\s+)?(?:(?:data|sealed|enum|inner|abstract|open|final|value|annotation)\s+)*(?:class|object|interface|typealias)\s+([A-Z]\w*)/g)) {
      local.add(m[2]);
      if (m[1] !== "private") publicPkgTypes.add(m[2]);
    }
    perFileTypes.set(fn, local);
  }
  const stdTypes = new Set([
    "Any", "Unit", "Nothing", "Boolean", "Byte", "Short", "Int", "Long", "Float", "Double", "Char", "String", "CharSequence",
    "ByteArray", "IntArray", "LongArray", "ShortArray", "FloatArray", "DoubleArray", "BooleanArray", "CharArray", "Array",
    "List", "MutableList", "Set", "MutableSet", "Map", "MutableMap", "Collection", "MutableCollection", "Iterable", "Sequence",
    "Pair", "Triple", "Result", "Regex", "MatchResult", "Exception", "RuntimeException", "Throwable", "Error",
    "StackOverflowError", "OutOfMemoryError", "AutoCloseable", "Closeable",
    "IllegalArgumentException", "IllegalStateException", "SecurityException", "NumberFormatException",
    "UnsupportedOperationException", "IndexOutOfBoundsException", "InterruptedException", "NullPointerException",
    "StringBuilder", "Comparable", "Number", "Enum", "Function", "Lazy", "ArrayDeque", "LinkedHashMap", "LinkedHashSet",
    "HashMap", "HashSet", "ArrayList", "Charsets", "System", "Thread", "Math", "Object", "Class", "T", "K", "V", "R", "E",
  ]);
  const unresolved = [];
  for (const [fn, raw] of ktEntries) {
    const clean = stripKt(raw);
    const imported = new Set();
    for (const m of raw.matchAll(/^import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm)) {
      if (!m[1].endsWith(".*")) imported.add(m[2] || m[1].split(".").pop());
    }
    const known = new Set([...stdTypes, ...imported, ...publicPkgTypes, ...(perFileTypes.get(fn) || [])]);
    for (const m of clean.matchAll(/(?:(?<!:):\s*(?!:)|\bas\??\s+|\bis\s+|<\s*)([A-Z][A-Za-z0-9_]*)\b/g)) {
      const tname = m[1];
      const idx = m.index + m[0].lastIndexOf(tname);
      if (idx > 0 && clean[idx - 1] === ".") continue;
      if (tname === tname.toUpperCase() && tname.length > 1) continue;
      if (!known.has(tname)) unresolved.push(`${fn}:${tname}`);
    }
  }
  assert.deepEqual(unresolved, [], `Unresolved Kotlin type references found: ${unresolved.join(", ")}`);
});
