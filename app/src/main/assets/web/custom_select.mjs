/**
 * custom_select.mjs — Unified custom bottom-sheet <select> picker.
 * Unidirectional DAG Level 0: zero local imports.
 */
export function createCustomSelectController(ctx) {
  const {
    el,
    appState,
    emitHaptic,
    syncBackInterceptor,
  } = ctx;

  let activeCustomSelect = null;
  const customSelectMap = new WeakMap();

  function syncCustomSelectButton(sel) {
    const rec = customSelectMap.get(sel);
    if (!rec) return;
    const { btn, labelEl } = rec;
    const chosen = sel.options[sel.selectedIndex] || sel.options[0];
    labelEl.textContent = chosen ? chosen.textContent.trim() : "请选择";
    btn.disabled = Boolean(sel.disabled);
    btn.hidden = Boolean(sel.hidden);
  }

  function closeSelectSheet() {
    const dlg = el("select-sheet");
    if (!appState.selectSheetOpen && !dlg?.open) return;
    appState.selectSheetOpen = false;
    if (activeCustomSelect) {
      const rec = customSelectMap.get(activeCustomSelect);
      rec?.btn?.setAttribute("aria-expanded", "false");
      activeCustomSelect = null;
    }
    if (dlg?.open) {
      try { dlg.close(); } catch (err) { console.warn("[NFCVault:select.close]", err); }
    }
    syncBackInterceptor();
  }

  function openSelectSheetFor(sel) {
    const dlg = el("select-sheet");
    const titleEl = el("select-sheet-title");
    const listEl = el("select-sheet-list");
    if (!dlg || !listEl || !sel || sel.disabled) return;

    // Blur any focused input first so IME hides cleanly behind the sheet
    if (document.activeElement && typeof document.activeElement.blur === "function") {
      document.activeElement.blur();
    }

    activeCustomSelect = sel;
    const rec = customSelectMap.get(sel);
    rec?.btn?.setAttribute("aria-expanded", "true");

    const labelText = sel.closest("label")?.querySelector("span")?.textContent?.trim()
      || sel.getAttribute("aria-label")
      || "请选择";
    if (titleEl) titleEl.textContent = labelText;

    listEl.replaceChildren();
    const opts = [...sel.options];
    let selectedRow = null;
    opts.forEach((opt, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "select-opt-btn";
      row.setAttribute("role", "option");
      const isSel = idx === sel.selectedIndex;
      row.classList.toggle("is-selected", isSel);
      row.setAttribute("aria-selected", String(isSel));
      row.disabled = Boolean(opt.disabled);

      const txt = document.createElement("span");
      txt.className = "select-opt-text";
      txt.textContent = opt.textContent.trim();

      const ico = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      ico.setAttribute("class", "select-opt-check");
      ico.setAttribute("viewBox", "0 0 24 24");
      ico.setAttribute("fill", "none");
      ico.setAttribute("stroke", "currentColor");
      ico.setAttribute("stroke-width", "2.4");
      ico.setAttribute("stroke-linecap", "round");
      ico.setAttribute("stroke-linejoin", "round");
      ico.setAttribute("aria-hidden", "true");
      const p = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
      p.setAttribute("points", "20 6 9 17 4 12");
      ico.append(p);

      row.append(txt, ico);
      row.addEventListener("click", () => {
        if (sel.selectedIndex !== idx) {
          sel.selectedIndex = idx;
          sel.value = opt.value;
          syncCustomSelectButton(sel);
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          syncCustomSelectButton(sel);
        }
        emitHaptic(false);
        closeSelectSheet();
      });
      if (isSel) selectedRow = row;
      listEl.append(row);
    });

    appState.selectSheetOpen = true;
    if (!dlg.open) {
      try { dlg.showModal(); } catch (err) { console.warn("[NFCVault:select.open]", err); }
    }
    syncBackInterceptor();
    emitHaptic(false);
    if (selectedRow) {
      requestAnimationFrame(() => selectedRow.scrollIntoView({ block: "nearest" }));
    }
  }

  function enhanceSelectElement(sel) {
    if (!sel || sel.tagName !== "SELECT" || customSelectMap.has(sel)) return;
    sel.classList.add("is-custom-select");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "custom-select-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");

    const labelEl = document.createElement("span");
    labelEl.className = "custom-select-label";

    const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chev.setAttribute("class", "custom-select-chev");
    chev.setAttribute("viewBox", "0 0 24 24");
    chev.setAttribute("fill", "none");
    chev.setAttribute("stroke", "currentColor");
    chev.setAttribute("stroke-width", "2");
    chev.setAttribute("stroke-linecap", "round");
    chev.setAttribute("stroke-linejoin", "round");
    chev.setAttribute("aria-hidden", "true");
    const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    poly.setAttribute("points", "6 9 12 15 18 9");
    chev.append(poly);

    btn.append(labelEl, chev);
    sel.insertAdjacentElement("afterend", btn);

    const rec = { btn, labelEl };
    customSelectMap.set(sel, rec);
    syncCustomSelectButton(sel);

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSelectSheetFor(sel);
    });
    sel.addEventListener("change", () => syncCustomSelectButton(sel));

    const optObserver = new MutationObserver(() => syncCustomSelectButton(sel));
    optObserver.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden", "selected"] });
  }

  function upgradeAllSelects(rootNode = document) {
    if (!rootNode) return;
    if (rootNode.tagName === "SELECT") {
      enhanceSelectElement(rootNode);
      return;
    }
    if (typeof rootNode.querySelectorAll === "function") {
      rootNode.querySelectorAll("select").forEach(enhanceSelectElement);
    }
  }

  (() => {
    const dlg = el("select-sheet");
    el("select-sheet-close")?.addEventListener("click", closeSelectSheet);
    dlg?.addEventListener("click", (e) => {
      if (e.target === dlg) closeSelectSheet();
    });
    dlg?.addEventListener("cancel", (e) => {
      e.preventDefault();
      closeSelectSheet();
    });
    upgradeAllSelects(document);
    const domSelObserver = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === "SELECT" || (typeof n.getElementsByTagName === "function" && n.getElementsByTagName("select").length > 0)) {
            upgradeAllSelects(n);
          }
        }
      }
    });
    domSelObserver.observe(document.body, { childList: true, subtree: true });
  })();

  return {
    syncCustomSelectButton,
    closeSelectSheet,
    openSelectSheetFor,
    enhanceSelectElement,
    upgradeAllSelects,
    isOpen: () => Boolean(appState.selectSheetOpen),
  };
}
