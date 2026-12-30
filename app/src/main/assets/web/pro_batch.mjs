/**
 * pro_batch.mjs — Batch Serialized NFC Tag Writer & CSV Import/Export.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge, hwState } from "./nfc.mjs";
import { escapeHtml, matchesUnavailableScope } from "./storage.mjs";
import {
  SERIAL_MAX_ITEMS,
  buildSerialQueueSpec,
  createSerialQueueState,
  parseCsvBatchLines,
  serializeCsvBatchLines,
  summarizeSerialQueue,
  transitionSerialQueue,
} from "./pro_pure.mjs";

export function createProBatchController(ctx) {
  const {
    el,
    showToast,
    confirmTask,
    emitHaptic,
    setStatus,
    stopProTools,
    stopLabTools,
    stopWriteAndScanBeforeTools,
    setSerialActive,
  } = ctx;

  let serialMode = "pattern"; // pattern | list
  let serialKind = "url";     // url | text
  let serialMachine = createSerialQueueState();
  let serialBatchSeq = 0;
  let serialAttemptSeq = 0;
  let attemptBytes = "";
  let serialNextTimer = 0;
  const serialSeenOps = new Set();

  function applySerialTransition(event) {
    const next = transitionSerialQueue(serialMachine, event);
    serialMachine = next.state;
    setSerialActive(serialMachine.active);
    return next;
  }

  function updateSerialListHint() {
    const hint = el("serial-list-hint");
    if (!hint) return;
    const count = buildSerialQueueSpec({ mode: "list", linesText: el("serial-lines")?.value || "" }).rawLineCount;
    hint.textContent = count > SERIAL_MAX_ITEMS
      ? `有效条目：${count} / ${SERIAL_MAX_ITEMS}（超出单批上限，请拆批后再写入）`
      : `有效条目：${count} / ${SERIAL_MAX_ITEMS}`;
    hint.classList.toggle("is-error", count > SERIAL_MAX_ITEMS);
  }

  function buildSerialQueue() {
    return buildSerialQueueSpec({
      mode: serialMode,
      template: el("serial-template")?.value || "",
      start: el("serial-start")?.value || "1",
      pad: el("serial-pad")?.value || "3",
      count: el("serial-count")?.value || "10",
      linesText: el("serial-lines")?.value || "",
      maxItems: SERIAL_MAX_ITEMS,
    });
  }

  function clearSerialTimer() {
    if (serialNextTimer) {
      clearTimeout(serialNextTimer);
      serialNextTimer = 0;
    }
  }

  function canSkipCurrentSerial() {
    return summarizeSerialQueue(serialMachine).canSkip;
  }

  function syncSerialUi() {
    const view = summarizeSerialQueue(serialMachine);
    const startBtn = el("serial-start-btn");
    const skipBtn = el("serial-skip-btn");
    const recBar = el("serial-recovery-bar");
    const confirmNextBtn = el("serial-confirm-next");
    if (startBtn) startBtn.textContent = view.startLabel;
    if (skipBtn) {
      skipBtn.hidden = !serialMachine.active;
      skipBtn.disabled = !view.canSkip;
    }
    if (recBar) {
      recBar.hidden = !view.showRecovery;
      if (confirmNextBtn) confirmNextBtn.hidden = !view.showConfirmNext;
    }
  }

  function resetSerialQueueState() {
    clearSerialTimer();
    applySerialTransition({ type: "RESET" });
    syncSerialUi();
  }

  function stopBatchSerial(silent = false) {
    clearSerialTimer();
    const wasActive = serialMachine.active;
    applySerialTransition({ type: "STOP" });
    if (wasActive) {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
    }
    syncSerialUi();
    if (!silent && wasActive) {
      setStatus("serial-status", summarizeSerialQueue(serialMachine).stopSummaryText);
    }
  }

  function armCurrentSerialItem(expectedBatchId = serialMachine.batchId) {
    clearSerialTimer();
    if (!serialMachine.active || !expectedBatchId || expectedBatchId !== serialMachine.batchId) return;
    if (serialMachine.index >= serialMachine.queue.length) {
      applySerialTransition({ type: "FINISH" });
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      const view = summarizeSerialQueue(serialMachine);
      if (view.finishedText) {
        setStatus("serial-status", view.finishedText, view.finishedLevel);
        showToast(view.finishedText, view.finishedLevel === "error");
      }
      return;
    }
    const idx = serialMachine.index;
    const val = serialMachine.queue[idx];
    const encodeKind = serialMachine.kind || serialKind;
    const b64 = bridge?.encodeNdef?.(encodeKind, val, "") || "";
    if (!b64) {
      applySerialTransition({ type: "ENCODE_FAIL" });
      setStatus("serial-status", `第 ${idx + 1} 条编码失败（${val}），请修正或点击跳过`, "error");
      syncSerialUi();
      return;
    }
    const attemptSid = `serial_${serialMachine.batchId}_${++serialAttemptSeq}`;
    attemptBytes = b64;
    applySerialTransition({ type: "ARMED", attemptSessionId: attemptSid });
    const started = typeof bridge?.startWriteModeWithGuard === "function"
      ? bridge.startWriteModeWithGuard(b64, "write", attemptSid, "")
      : bridge?.startWriteMode?.(b64, "write");
    if (!started) {
      applySerialTransition({ type: "ARM_FAIL" });
      syncSerialUi();
      setStatus("serial-status", "无法开启写入模式，请检查系统 NFC 是否开启", "error");
      return;
    }
    setStatus("serial-status", `待写入 [${idx + 1}/${serialMachine.queue.length}]：${val}（靠近下一张标签）`);
    syncSerialUi();
  }

  function handleBatchSerialTagWritten(res) {
    const resSid = String(res?.sessionId || "");
    const isSerialSid = resSid.startsWith("serial_");
    if (!serialMachine.active || serialMachine.phase !== "waiting") {
      return isSerialSid;
    }
    // Strictly require non-empty matching sessionId AND label === "write" (never accept sessionless or batch callbacks!)
    if (!resSid || resSid !== serialMachine.attemptSessionId || (res?.label && res.label !== "write")) {
      return isSerialSid;
    }
    if (!serialMachine.attemptSessionId || serialMachine.attemptConsumed) {
      return true;
    }
    const opId = res?.opId;
    if (opId !== undefined && opId !== null && String(opId) !== "") {
      const opKey = `${serialMachine.attemptSessionId}:${opId}`;
      if (serialSeenOps.has(opKey)) return true;
      serialSeenOps.add(opKey);
      if (serialSeenOps.size > 300) {
        const first = serialSeenOps.values().next().value;
        serialSeenOps.delete(first);
      }
    }

    const batchSnap = serialMachine.batchId;
    clearSerialTimer();
    const { outcome, logEntry } = applySerialTransition({ type: "WRITE_RESULT", res });

    if (outcome === "verified" || outcome === "unverified") {
      ctx.recordStickerOutcome?.(res, "write", attemptBytes);
    }
    attemptBytes = "";
    if (logEntry) {
      const logEl = el("serial-log");
      if (logEl) {
        const row = document.createElement("div");
        row.className = "asset-row";
        row.innerHTML = `<div class="asset-meta"><strong>#${logEntry.index + 1} · ${escapeHtml(logEntry.value)}</strong><span class="micro-note">${escapeHtml(logEntry.note)}</span></div><span class="lab-badge${logEntry.isWarn ? " is-warn" : ""}">${escapeHtml(logEntry.badge)}</span>`;
        logEl.prepend(row);
      }
    }

    if (outcome === "verified") {
      syncSerialUi();
      serialNextTimer = setTimeout(() => armCurrentSerialItem(batchSnap), 260);
    } else if (outcome === "unverified") {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      setStatus("serial-status", `第 ${serialMachine.index + 1} 张已写入但回读未通过，已暂停！请核对后选择「确认并继续」或「重试本条」`, "error");
    } else {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      setStatus("serial-status", `第 ${serialMachine.index + 1} 张写入失败（${res?.message || "未写入"}），已暂停，可点击继续重试本条`, "error");
    }
    return true;
  }

  function resumeSerialFromCurrentIndex() {
    if (!hwState.nfcEnabled) {
      setStatus("serial-status", "请先开启系统 NFC", "error");
      return showToast("请先开启系统 NFC", true);
    }
    if (!serialMachine.queue.length) return;
    if (serialMachine.index >= serialMachine.queue.length) {
      applySerialTransition({ type: "FINISH" });
      const view = summarizeSerialQueue(serialMachine);
      setStatus("serial-status", view.finishedText || "批量写入已结束", view.finishedLevel || "ok");
      syncSerialUi();
      return;
    }
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    clearSerialTimer();
    const nextBatchId = `b${++serialBatchSeq}_${Date.now().toString(36)}`;
    applySerialTransition({ type: "RESUME", batchId: nextBatchId });
    armCurrentSerialItem(nextBatchId);
  }

  el("serial-lines")?.addEventListener("input", updateSerialListHint);

  el("serial-import-csv")?.addEventListener("click", () => {
    bridge?.importSerialCsv?.();
  });

  el("serial-export-csv")?.addEventListener("click", () => {
    const spec = buildSerialQueue();
    if (spec.error) {
      setStatus("serial-status", spec.error, "error");
      return;
    }
    const items = spec.items.length
      ? spec.items
      : buildSerialQueueSpec({ mode: "list", linesText: el("serial-lines")?.value || "" }).items;
    if (!items.length) {
      setStatus("serial-status", "当前清单为空，暂无可导出条目", "error");
      return;
    }
    bridge?.exportSerialCsv?.(serializeCsvBatchLines(items), `nfcvault-batch-${items.length}.csv`);
  });

  el("serial-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-serial-mode]");
    if (!btn || serialMachine.active) return;
    serialMode = btn.dataset.serialMode;
    for (const b of el("serial-mode-seg").querySelectorAll("button[data-serial-mode]")) {
      const on = b.dataset.serialMode === serialMode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("serial-pattern-wrap")) el("serial-pattern-wrap").hidden = serialMode !== "pattern";
    if (el("serial-list-wrap")) el("serial-list-wrap").hidden = serialMode !== "list";
    updateSerialListHint();
    emitHaptic?.(false);
  });

  el("serial-kind-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-serial-kind]");
    if (!btn || serialMachine.active) return;
    serialKind = btn.dataset.serialKind;
    for (const b of el("serial-kind-seg").querySelectorAll("button[data-serial-kind]")) {
      const on = b.dataset.serialKind === serialKind;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    emitHaptic?.(false);
  });

  el("serial-start-btn")?.addEventListener("click", () => {
    if (serialMachine.active) return stopBatchSerial(false);
    // Preserve unverified pause: NEVER silently wipe logs or restart from 001!
    if (serialMachine.phase === "paused_unverified") {
      const msg = `第 ${serialMachine.index + 1} 张回读未验证，请先核对后选择「确认并继续」「重试本条」或「从头开始」`;
      setStatus("serial-status", msg, "error");
      showToast(msg, true);
      return;
    }
    if (serialMachine.phase === "paused_error" && serialMachine.queue.length > 0 && serialMachine.index < serialMachine.queue.length) {
      resumeSerialFromCurrentIndex();
      return;
    }
    if (!hwState.nfcEnabled) { setStatus("serial-status", "请先开启系统 NFC", "error"); return showToast("请先开启系统 NFC", true); }
    const built = buildSerialQueue();
    if (built.error) {
      setStatus("serial-status", built.error, "error");
      return showToast(built.error, true);
    }
    if (!built.items.length) { setStatus("serial-status", "请先填写自增模板或多行写入清单", "error"); return showToast("请先填写自增模板或多行写入清单", true); }
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    clearSerialTimer();
    const nextBatchId = `b${++serialBatchSeq}_${Date.now().toString(36)}`;
    applySerialTransition({ type: "START", items: built.items, batchId: nextBatchId, kind: serialKind });
    if (el("serial-log")) el("serial-log").replaceChildren();
    armCurrentSerialItem(nextBatchId);
  });

  el("serial-confirm-next")?.addEventListener("click", () => {
    const { outcome } = applySerialTransition({ type: "CONFIRM_NEXT" });
    if (outcome === "finished") {
      const view = summarizeSerialQueue(serialMachine);
      setStatus("serial-status", view.finishedText || "批量写入已结束", view.finishedLevel || "ok");
      syncSerialUi();
    } else if (outcome === "confirmed_next") {
      resumeSerialFromCurrentIndex();
    }
  });

  el("serial-retry-item")?.addEventListener("click", () => {
    const { outcome } = applySerialTransition({ type: "RETRY" });
    if (outcome === "retry") resumeSerialFromCurrentIndex();
  });

  el("serial-restart-btn")?.addEventListener("click", () => {
    if (serialMachine.active) return;
    confirmTask(
      "从头开始批量写入？",
      "将清空当前批次日志并重置进度至第 1 条。",
      "确认重置",
      () => {
        resetSerialQueueState();
        if (el("serial-log")) el("serial-log").replaceChildren();
        setStatus("serial-status", "已重置批次，可点击「开始连续写入」重新开始");
      },
      true
    );
  });

  el("serial-skip-btn")?.addEventListener("click", () => {
    if (!canSkipCurrentSerial()) return;
    clearSerialTimer();
    try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
    applySerialTransition({ type: "SKIP" });
    syncSerialUi();
    armCurrentSerialItem(serialMachine.batchId);
  });

  function clearBatchInputs() {
    stopBatchSerial(true);
    if (el("serial-template")) el("serial-template").value = "";
    if (el("serial-lines")) el("serial-lines").value = "";
    if (el("serial-log")) el("serial-log").replaceChildren();
    setStatus("serial-status", "");
  }

  function handleSerialCsvFile(res) {
    if (!res || res.cancel) return;
    if (!res.ok) {
      setStatus("serial-status", res.message || "CSV 操作失败", "error");
      return;
    }
    if (res.action === "import") {
      const parsed = parseCsvBatchLines(res.csvText || "", SERIAL_MAX_ITEMS);
      if (!parsed.items.length) {
        setStatus("serial-status", "CSV 文件中未解析到有效条目", "error");
        return;
      }
      if (el("serial-lines")) el("serial-lines").value = parsed.items.join("\n");
      updateSerialListHint();
      const extra = parsed.truncated ? `（原 ${parsed.totalFound} 条，已截取前 ${SERIAL_MAX_ITEMS} 条）` : "";
      setStatus("serial-status", `已从 CSV 导入 ${parsed.items.length} 条清单${extra}`, "ok");
      return;
    }
    setStatus("serial-status", res.message || "已导出 CSV 清单", "ok");
  }

  function handleReaderUnavailable(info) {
    if (!serialMachine.active) return false;
    if (!matchesUnavailableScope(info, {
      modes: ["write"],
      sessionKey: "writeSessionId",
      activeSessionId: serialMachine.attemptSessionId,
    })) {
      return false;
    }
    clearSerialTimer();
    applySerialTransition({ type: "ARM_FAIL" });
    syncSerialUi();
    setStatus("serial-status", "NFC 读卡器启动失败，已暂停批量写入（进度已保留，可继续写入）", "error");
    return true;
  }

  return {
    isSerialActive: () => Boolean(serialMachine.active),
    stopBatchSerial,
    handleBatchSerialTagWritten,
    handleReaderUnavailable,
    clearBatchInputs,
    handleSerialCsvFile,
  };
}
