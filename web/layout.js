"use strict";

// Responsive Board + Tabs / Stacked layout & touch-friendly UI scaling for nibbler-web.
// Works purely as a web overlay without modifying files/src/.

(function () {
  const LAYOUT_STORAGE_KEY = "nibbler-web-layout-preset";
  const UI_SCALE_STORAGE_KEY = "nibbler-web-ui-scale";
  const ACTIVE_TAB_STORAGE_KEY = "nibbler-web-active-tab";

  const STACKED_MIN_LANDSCAPE_WIDTH = 600;
  const STACKED_MAX_WIDTH = 850;
  const STACKED_PORTRAIT_MAX_WIDTH = 1100;
  const TABBED_MAX_WIDTH = 1260;
  const TABBED_MAX_HEIGHT = 760;

  const LAYOUT_LABELS = {
    split: "Split (Classic)",
    tabbed: "Board + Tabs",
    stacked: "Stacked",
  };

  const UI_SCALE_LABELS = {
    compact: "Compact",
    normal: "Normal",
    tablet: "Tablet",
    large: "Large",
  };

  const LAYOUT_PRESETS = [
    {
      id: "auto",
      label: "Auto",
      description: "Split on wide desktops, Board + Tabs on tablets & laptops, Stacked on portrait/phones",
    },
    {
      id: "tabbed",
      label: "Board + Tabs (iPad / Laptop)",
      description: "2-column: Board left | Full-height tabbed Analysis, Moves & FEN right",
    },
    {
      id: "split",
      label: "Split (Classic Desktop)",
      description: "Nibbler classic: Board left | Analysis right | FEN & Moves bottom",
    },
    {
      id: "stacked",
      label: "Stacked (Portrait / Mobile)",
      description: "1-column: Board top | Full-width tabbed panel bottom",
    },
  ];

  const UI_SCALE_OPTIONS = [
    { id: "auto", label: "Auto" },
    { id: "compact", label: "Compact" },
    { id: "normal", label: "Normal" },
    { id: "tablet", label: "Tablet" },
    { id: "large", label: "Large" },
  ];

  function parseLayoutPreset(v) {
    return v === "auto" || v === "split" || v === "tabbed" || v === "stacked" ? v : "auto";
  }

  function parseUiScalePref(v) {
    return v === "auto" || v === "compact" || v === "normal" || v === "tablet" || v === "large"
      ? v
      : "auto";
  }

  function parseActiveTab(v) {
    return v === "analysis" || v === "moves" || v === "fen" ? v : "analysis";
  }

  function loadStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : raw;
    } catch {
      return fallback;
    }
  }

  function saveStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore storage errors
    }
  }

  function isCoarsePointer() {
    return Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  }

  function resolveLayout(preset, width, height) {
    if (preset !== "auto") return preset;
    if (width > 0) {
      const isLandscape = height > 0 && width > height;
      if (width < STACKED_MIN_LANDSCAPE_WIDTH) return "stacked";
      if (!isLandscape && width < STACKED_MAX_WIDTH) return "stacked";
      if (height > 0 && width < STACKED_PORTRAIT_MAX_WIDTH && height > width * 1.15) {
        return "stacked";
      }
      if (width < TABBED_MAX_WIDTH || (height > 0 && height < TABBED_MAX_HEIGHT)) {
        return "tabbed";
      }
    }
    return "split";
  }

  function resolveUiScale(pref, coarse) {
    if (pref === "auto") return coarse ? "tablet" : "normal";
    return pref;
  }

  function callHub(fn, ...args) {
    if (window.NibblerWebIPC && typeof window.NibblerWebIPC.dispatchToRenderer === "function") {
      if (args.length === 0) {
        window.NibblerWebIPC.dispatchToRenderer("call", fn);
      } else {
        window.NibblerWebIPC.dispatchToRenderer("call", { fn, args });
      }
    }
  }

  let layoutPreset = parseLayoutPreset(loadStorage(LAYOUT_STORAGE_KEY, "auto"));
  let uiScalePref = parseUiScalePref(loadStorage(UI_SCALE_STORAGE_KEY, "auto"));
  let activeTab = parseActiveTab(loadStorage(ACTIVE_TAB_STORAGE_KEY, "analysis"));
  let coarsePointer = isCoarsePointer();
  let desktopBoardSize = null;
  let lastAppliedBoardSize = null;
  let popoverEl = null;

  // Build touch move controls and tab bar inside #gridder (zero mutation of Nibbler files/src)
  const gridder = document.getElementById("gridder");

  const touchControls = document.createElement("div");
  touchControls.id = "web-touch-controls";
  touchControls.setAttribute("role", "toolbar");
  touchControls.setAttribute("aria-label", "Move navigation");

  const controlButtons = [
    { label: "|<", title: "Start of game (Home)", action: () => callHub("goto_root") },
    { label: "<", title: "Previous move (Left)", action: () => callHub("prev") },
    { label: ">", title: "Next move (Right)", action: () => callHub("next") },
    { label: ">|", title: "End of game (End)", action: () => callHub("goto_end") },
    { label: "Flip", title: "Flip board (F)", action: () => callHub("toggle", "flip") },
  ];

  for (const def of controlButtons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "web-touch-btn";
    btn.textContent = def.label;
    btn.title = def.title;
    btn.onclick = def.action;
    touchControls.append(btn);
  }

  const tabbar = document.createElement("div");
  tabbar.id = "web-tabbar";
  tabbar.setAttribute("role", "tablist");
  tabbar.setAttribute("aria-label", "Panel tabs");

  const TABS = [
    { id: "analysis", label: "Analysis" },
    { id: "moves", label: "Moves" },
    { id: "fen", label: "FEN" },
  ];

  const tabButtons = new Map();
  for (const tab of TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "web-tab-btn";
    btn.setAttribute("role", "tab");
    btn.dataset.tab = tab.id;
    btn.textContent = tab.label;
    btn.onclick = () => {
      activeTab = tab.id;
      saveStorage(ACTIVE_TAB_STORAGE_KEY, activeTab);
      syncTabUi();
    };
    tabButtons.set(tab.id, btn);
    tabbar.append(btn);
  }

  if (gridder) {
    gridder.append(touchControls, tabbar);
  }

  function syncTabUi() {
    document.documentElement.dataset.webTab = activeTab;
    for (const [id, btn] of tabButtons.entries()) {
      const selected = id === activeTab;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.classList.toggle("active", selected);
    }
    if (activeTab === "analysis" && typeof hub !== "undefined" && hub && hub.grapher) {
      setTimeout(() => {
        try {
          hub.grapher.invalidate();
          hub.grapher.draw(hub.tree.node);
        } catch {
          // ignore if hub not ready yet
        }
      }, 30);
    }
  }

  function computeFitBoardSize(resolvedLayout, resolvedUiScale) {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw <= 0 || vh <= 0) return null;

    const barH = resolvedUiScale === "large" ? 50 : resolvedUiScale === "tablet" ? 46 : 34;
    const ctrlH = resolvedUiScale === "large" ? 54 : resolvedUiScale === "tablet" ? 48 : 38;
    const tabH = resolvedUiScale === "large" ? 50 : resolvedUiScale === "tablet" ? 46 : 36;

    let maxW;
    let maxH;
    if (resolvedLayout === "stacked") {
      maxW = vw - 16;
      const availH = Math.max(200, vh - barH - ctrlH - tabH - 28);
      maxH = Math.floor(availH * 0.56);
    } else {
      // tabbed (2-column)
      maxW = Math.floor(vw * 0.52) - 24;
      maxH = vh - barH - ctrlH - 24;
    }

    const raw = Math.min(maxW, maxH);
    const clamped = Math.max(200, Math.min(720, raw));
    return Math.floor(clamped / 8) * 8;
  }

  function applyBoardSizeForLayout(resolvedLayout, resolvedUiScale) {
    if (typeof hub === "undefined" || !hub || typeof hub.set_board_size !== "function") return;
    if (typeof config === "undefined" || !config) return;

    if (resolvedLayout === "split") {
      if (desktopBoardSize !== null && config.board_size !== desktopBoardSize) {
        hub.set_board_size(desktopBoardSize);
      }
      desktopBoardSize = null;
      lastAppliedBoardSize = null;
      return;
    }

    if (desktopBoardSize === null) {
      desktopBoardSize = config.board_size || 640;
    }

    const fit = computeFitBoardSize(resolvedLayout, resolvedUiScale);
    if (fit && fit !== lastAppliedBoardSize && fit !== config.board_size) {
      lastAppliedBoardSize = fit;
      hub.set_board_size(fit);
    }
  }

  // Layout pill inside #web-menubar
  let layoutPill = null;
  function ensureLayoutPill() {
    if (layoutPill) return layoutPill;
    const slot = document.getElementById("web-layout-slot");
    if (!slot) return null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "web-layout-pill";
    btn.className = "web-pill";
    btn.title = "Board layout & touch UI size";
    btn.onclick = (e) => {
      e.stopPropagation();
      togglePopover();
    };
    slot.append(btn);
    layoutPill = btn;
    return btn;
  }

  function closePopover() {
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function togglePopover() {
    if (popoverEl) {
      closePopover();
      return;
    }
    renderPopover();
  }

  function renderPopover() {
    closePopover();
    const resolvedLayout = resolveLayout(layoutPreset, window.innerWidth, window.innerHeight);
    const resolvedUiScale = resolveUiScale(uiScalePref, coarsePointer);

    const pop = document.createElement("div");
    pop.id = "web-layout-popover";
    pop.className = "web-eboard-popover web-layout-popover";
    pop.onclick = (e) => e.stopPropagation();

    const header = document.createElement("h3");
    header.innerHTML = `<span>Workbench Layout</span><span class="web-layout-badge">${LAYOUT_LABELS[resolvedLayout]}</span>`;
    pop.append(header);

    // UI Size & Touch Targets section
    const scaleHead = document.createElement("div");
    scaleHead.className = "web-layout-section-head";
    scaleHead.innerHTML = `<span>UI Size &amp; Touch Targets</span><span class="web-layout-status">${
      uiScalePref === "auto" ? `Auto (${UI_SCALE_LABELS[resolvedUiScale]})` : UI_SCALE_LABELS[resolvedUiScale]
    }</span>`;
    pop.append(scaleHead);

    const scaleRow = document.createElement("div");
    scaleRow.className = "web-eboard-seg web-scale-seg";
    scaleRow.setAttribute("role", "radiogroup");
    scaleRow.setAttribute("aria-label", "UI size and touch targets");
    for (const opt of UI_SCALE_OPTIONS) {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "radio");
      const active = uiScalePref === opt.id;
      b.setAttribute("aria-checked", active ? "true" : "false");
      b.className = active ? "active" : "";
      b.textContent = opt.label;
      b.onclick = () => {
        uiScalePref = opt.id;
        saveStorage(UI_SCALE_STORAGE_KEY, uiScalePref);
        applyAll();
        renderPopover();
      };
      scaleRow.append(b);
    }
    pop.append(scaleRow);

    const presetList = document.createElement("div");
    presetList.className = "web-layout-presets";
    for (const opt of LAYOUT_PRESETS) {
      const card = document.createElement("button");
      card.type = "button";
      const active = layoutPreset === opt.id;
      card.className = `web-layout-card${active ? " active" : ""}`;
      const desc =
        opt.id === "auto"
          ? `Adapts to screen size (currently ${LAYOUT_LABELS[resolvedLayout]})`
          : opt.description;
      card.innerHTML = `<div class="web-layout-card-title"><span>${opt.label}</span>${
        active ? '<span class="web-layout-check">✓</span>' : ""
      }</div><div class="web-layout-card-desc">${desc}</div>`;
      card.onclick = () => {
        layoutPreset = opt.id;
        saveStorage(LAYOUT_STORAGE_KEY, layoutPreset);
        applyAll();
        closePopover();
      };
      presetList.append(card);
    }
    pop.append(presetList);

    document.body.append(pop);
    popoverEl = pop;
  }

  document.addEventListener("click", closePopover);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePopover();
  });

  function applyAll() {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const resolvedLayout = resolveLayout(layoutPreset, vw, vh);
    const resolvedUiScale = resolveUiScale(uiScalePref, coarsePointer);

    document.documentElement.dataset.webLayout = resolvedLayout;
    document.documentElement.dataset.uiScale = resolvedUiScale;
    document.documentElement.dataset.webCompactBar = vw > 0 && vw <= 920 ? "true" : "false";

    syncTabUi();
    applyBoardSizeForLayout(resolvedLayout, resolvedUiScale);

    const pill = ensureLayoutPill();
    if (pill) {
      pill.textContent = layoutPreset === "auto" ? "Layout" : LAYOUT_LABELS[resolvedLayout];
      pill.classList.toggle("active", layoutPreset !== "auto");
      pill.title =
        layoutPreset === "auto"
          ? `Layout: Auto (${LAYOUT_LABELS[resolvedLayout]}) · UI: ${
              uiScalePref === "auto" ? `Auto (${UI_SCALE_LABELS[resolvedUiScale]})` : UI_SCALE_LABELS[resolvedUiScale]
            }`
          : `Layout: ${LAYOUT_LABELS[resolvedLayout]}`;
    }
  }

  if (window.matchMedia) {
    const mq = window.matchMedia("(pointer: coarse)");
    const onPointerChange = () => {
      coarsePointer = mq.matches;
      applyAll();
    };
    mq.addEventListener("change", onPointerChange);
  }

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyAll, 60);
  });

  // Apply immediately and once more after Nibbler's 99_start.js finishes building hub
  applyAll();
  const bootPoll = setInterval(() => {
    if (typeof hub !== "undefined" && hub && typeof hub.set_board_size === "function") {
      clearInterval(bootPoll);
      applyAll();
    }
  }, 80);
  setTimeout(() => clearInterval(bootPoll), 6000);

  window.NibblerWebLayout = {
    getState() {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      return {
        layoutPreset,
        resolvedLayout: resolveLayout(layoutPreset, vw, vh),
        uiScalePref,
        resolvedUiScale: resolveUiScale(uiScalePref, coarsePointer),
        activeTab,
      };
    },
    setLayoutPreset(next) {
      layoutPreset = parseLayoutPreset(next);
      saveStorage(LAYOUT_STORAGE_KEY, layoutPreset);
      applyAll();
    },
    setUiScalePref(next) {
      uiScalePref = parseUiScalePref(next);
      saveStorage(UI_SCALE_STORAGE_KEY, uiScalePref);
      applyAll();
    },
    setActiveTab(next) {
      activeTab = parseActiveTab(next);
      saveStorage(ACTIVE_TAB_STORAGE_KEY, activeTab);
      syncTabUi();
    },
  };
})();
