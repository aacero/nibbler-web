"use strict";

// Web Menu Bar + Keyboard Shortcuts for nibbler-web.
// Drives Nibbler's renderer via NibblerWebIPC.dispatchToRenderer("call" | "set", ...),
// matching main.js menu actions without requiring Electron's native Menu.

(function () {
  const { dispatchToRenderer, onAck, stopAllEngines } = window.NibblerWebIPC;
  const { showFileModal, showPromptModal, showToast, getBootstrap } = window.NibblerWebDialog;
  const boot = getBootstrap();

  function callHub(fn, ...args) {
    if (args.length === 0) {
      dispatchToRenderer("call", fn);
    } else {
      dispatchToRenderer("call", { fn, args });
    }
  }

  function setConfig(obj) {
    dispatchToRenderer("set", obj);
    if (typeof hub !== "undefined" && hub && typeof hub.save_config === "function") {
      setTimeout(() => hub.save_config(), 50);
    }
  }

  function toggleConfig(key) {
    setConfig({ [key]: !config[key] });
  }

  let currentEnginePath = (typeof config !== "undefined" && config.path) || "";
  onAck("ack_engine", (p) => {
    currentEnginePath = p || "";
    updateEngineStatusLabel();
  });

  function shortEngineName(p) {
    if (!p) return "No engine";
    const base = p.split("/").filter(Boolean).pop() || p;
    return base.replace(/-linux-x86-64-universal$/, "");
  }

  async function openPgnDialog() {
    const file = await showFileModal({
      mode: "open",
      title: "Open PGN",
      defaultPath: config.pgn_dialog_folder || boot.dirs.docsDir,
      extensions: ["pgn"],
    });
    if (file) {
      callHub("open", file);
      setConfig({ pgn_dialog_folder: file.slice(0, file.lastIndexOf("/")) });
    }
  }

  async function savePgnDialog() {
    const file = await showFileModal({
      mode: "save",
      title: "Save PGN (on server)",
      defaultPath: config.pgn_dialog_folder || boot.dirs.docsDir,
      defaultName: "game.pgn",
      defaultExt: "pgn",
    });
    if (file) {
      callHub("save", file);
      showToast(`Saved ${file.split("/").pop()}`, "success");
    }
  }

  async function pasteFromClipboardOrPrompt() {
    if (navigator.clipboard && navigator.clipboard.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          callHub("load_fen_or_pgn_from_string", text);
          return;
        }
      } catch {
        // Fall through to manual paste modal (Ctrl+V works directly inside it)
      }
    }
    const text = await showPromptModal({
      title: "Paste FEN or PGN",
      message: "Press Ctrl+V below to paste your FEN or PGN:",
      placeholder: "rnbqkbnr/pppppppp/8/8/... or 1. e4 e5 ...",
    });
    if (text && text.trim()) callHub("load_fen_or_pgn_from_string", text);
  }

  function downloadPgnToDevice() {
    if (typeof hub === "undefined" || !hub || !hub.tree || !hub.tree.node) return;
    if (typeof make_pgn_string !== "function") return;
    const pgn = make_pgn_string(hub.tree.node);
    const blob = new Blob([pgn], { type: "application/x-chess-pgn;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nibbler-game.pgn";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Downloaded nibbler-game.pgn", "success");
  }

  function callHubAndSave(fn, ...args) {
    callHub(fn, ...args);
    if (typeof hub !== "undefined" && hub && typeof hub.save_config === "function") {
      setTimeout(() => hub.save_config(), 80);
    }
  }

  // Post-hook hub.change_background so custom local image paths load via /api/asset
  function patchBackgroundLoader() {
    if (typeof hub === "undefined" || !hub || hub.__webBgPatched) return;
    hub.__webBgPatched = true;
    const orig = hub.change_background.bind(hub);
    const applyWebBg = (file) => {
      if (file && typeof file === "string") {
        const meta = document.querySelector('meta[name="nibbler-web-token"]');
        const tok = meta ? meta.getAttribute("content") || "" : "";
        const url = `/api/asset?path=${encodeURIComponent(file)}${tok ? `&token=${encodeURIComponent(tok)}` : ""}`;
        boardsquares.style["background-image"] = `url("${url}")`;
      }
    };
    hub.change_background = function (file, config_save = true) {
      orig(file, config_save);
      if (file && typeof file === "string") applyWebBg(file);
    };
    if (typeof config !== "undefined" && config.override_board) {
      applyWebBg(config.override_board);
    }
  }
  setTimeout(patchBackgroundLoader, 50);

  const MENUS = [
    {
      label: "File",
      items: () => [
        { label: "New game", kbd: "Ctrl+N", action: () => callHub("new_game") },
        {
          label: "New Chess960 game",
          action: () => callHub("new_960"),
        },
        { sep: true },
        {
          label: "Open PGN…",
          kbd: "Ctrl+O",
          action: openPgnDialog,
        },
        {
          label: "Load FEN / PGN from clipboard",
          kbd: "Ctrl+V",
          action: pasteFromClipboardOrPrompt,
        },
        {
          label: "Save this game…",
          kbd: "Ctrl+S",
          action: savePgnDialog,
        },
        {
          label: "Download PGN to this device",
          action: downloadPgnToDevice,
        },
        {
          label: "Copy PGN to clipboard",
          action: () => callHub("pgn_to_clipboard"),
        },
        { sep: true },
        {
          label: "Stop Active Engines",
          action: () => {
            callHub("set_behaviour", "halt");
            stopAllEngines();
            showToast("Stopped active engines", "success");
          },
        },
      ],
    },
    {
      label: "Tree",
      items: () => [
        { label: "Play 1st engine choice", kbd: "F1", action: () => callHub("play_info_index", 0) },
        { label: "Play 2nd engine choice", kbd: "F2", action: () => callHub("play_info_index", 1) },
        { label: "Play 3rd engine choice", kbd: "F3", action: () => callHub("play_info_index", 2) },
        { sep: true },
        { label: "Root", kbd: "Home", action: () => callHub("goto_root") },
        { label: "End", kbd: "End", action: () => callHub("goto_end") },
        { label: "Backward", kbd: "←", action: () => callHub("prev") },
        { label: "Forward", kbd: "→", action: () => callHub("next") },
        { label: "Previous sibling", kbd: "↑", action: () => callHub("previous_sibling") },
        { label: "Next sibling", kbd: "↓", action: () => callHub("next_sibling") },
        { sep: true },
        { label: "Return to main line", action: () => callHub("return_to_main_line") },
        { label: "Promote line to main line", action: () => callHub("promote_to_main_line") },
        { label: "Promote line by 1 level", action: () => callHub("promote") },
        { sep: true },
        { label: "Delete node", kbd: "Del", action: () => callHub("delete_node") },
        { label: "Delete children", action: () => callHub("delete_children") },
        { label: "Delete other lines", action: () => callHub("delete_other_lines") },
        { sep: true },
        { label: "Show PGN games list", action: () => callHub("show_pgn_chooser") },
      ],
    },
    {
      label: "Analysis",
      items: () => [
        {
          label: "Go (infinite analysis)",
          kbd: "Space",
          checked: config.behaviour === "analysis_free",
          action: () => callHub("set_behaviour", "analysis_free"),
        },
        {
          label: "Go & Lock position",
          checked: config.behaviour === "analysis_locked",
          action: () => callHub("set_behaviour", "analysis_locked"),
        },
        {
          label: "Halt",
          kbd: "Space",
          checked: config.behaviour === "halt",
          action: () => callHub("set_behaviour", "halt"),
        },
        { sep: true },
        {
          label: "Auto-analyse game (forward)",
          checked: config.behaviour === "auto_analysis",
          action: () => callHub("set_behaviour", "auto_analysis"),
        },
        {
          label: "Auto-analyse game (backward)",
          checked: config.behaviour === "back_analysis",
          action: () => callHub("set_behaviour", "back_analysis"),
        },
        { sep: true },
        { label: "Forget analysis", action: () => callHub("forget_analysis") },
        { label: "Clear focus / searchmoves", action: () => callHub("clear_searchmoves") },
      ],
    },
    {
      label: "Display",
      items: () => [
        { label: "Flip board", kbd: "F", checked: Boolean(config.flip), action: () => callHub("toggle", "flip") },
        { label: "Arrows", checked: Boolean(config.arrows_enabled), action: () => toggleConfig("arrows_enabled") },
        { label: "Piece-click spotlight", checked: Boolean(config.click_spotlight), action: () => callHubAndSave("toggle", "click_spotlight") },
        { label: "Next move arrow", checked: Boolean(config.next_move_arrow), action: () => toggleConfig("next_move_arrow") },
        { sep: true },
        { label: "Book frequency arrows", checked: Boolean(config.book_explorer), action: () => callHub("toggle", "book_explorer") },
        { label: "Lichess frequency arrows", kbd: "Ctrl+E", checked: Boolean(config.lichess_explorer), action: () => callHub("toggle", "lichess_explorer") },
        { sep: true },
        { label: "Draw PV on mouseover", kbd: "Ctrl+D", checked: Boolean(config.hover_draw), action: () => toggleConfig("hover_draw") },
        { label: "  Hover mode: Animate PV", checked: config.hover_draw && config.hover_method === 0, action: () => setConfig({ hover_draw: true, hover_method: 0 }) },
        { label: "  Hover mode: Move under cursor", checked: config.hover_draw && config.hover_method === 1, action: () => setConfig({ hover_draw: true, hover_method: 1 }) },
        { label: "  Hover mode: Final position", checked: config.hover_draw && config.hover_method === 2, action: () => setConfig({ hover_draw: true, hover_method: 2 }) },
        { sep: true },
        { heading: "Online API" },
        { label: "None", checked: config.looker_api === null, action: () => setConfig({ looker_api: null }) },
        { label: "ChessDB", checked: config.looker_api === "chessdbcn", action: () => setConfig({ looker_api: "chessdbcn" }) },
        { label: "Lichess Masters", checked: config.looker_api === "lichess_masters", action: () => setConfig({ looker_api: "lichess_masters" }) },
        { label: "Lichess Players", checked: config.looker_api === "lichess_plebs", action: () => setConfig({ looker_api: "lichess_plebs" }) },
        { sep: true },
        { heading: "Stats in Infobox" },
        { label: "Centipawns (CP)", checked: Boolean(config.show_cp), action: () => toggleConfig("show_cp") },
        { label: "Nodes % (N)", checked: Boolean(config.show_n), action: () => toggleConfig("show_n") },
        { label: "Nodes absolute", checked: Boolean(config.show_n_abs), action: () => toggleConfig("show_n_abs") },
        { label: "Depth", checked: Boolean(config.show_depth), action: () => toggleConfig("show_depth") },
        { label: "Policy (P)", checked: Boolean(config.show_p), action: () => toggleConfig("show_p") },
        { label: "Value (V)", checked: Boolean(config.show_v), action: () => toggleConfig("show_v") },
        { label: "Q-value", checked: Boolean(config.show_q), action: () => toggleConfig("show_q") },
        { label: "WDL", checked: Boolean(config.show_wdl), action: () => toggleConfig("show_wdl") },
        { sep: true },
        { heading: "Pieces & Background" },
        {
          label: "Choose pieces folder…",
          action: async () => {
            const folder = await showFileModal({
              mode: "directory",
              title: "Select Custom Pieces Folder",
              defaultPath: config.pieces_dialog_folder || boot.dirs.docsDir,
            });
            if (folder) {
              callHubAndSave("change_piece_set", folder);
              setConfig({ pieces_dialog_folder: folder.slice(0, folder.lastIndexOf("/")) || folder });
            }
          },
        },
        {
          label: "Default pieces",
          checked: !config.override_piece_directory,
          action: () => callHubAndSave("change_piece_set", null),
        },
        {
          label: "Choose background image…",
          action: async () => {
            const file = await showFileModal({
              mode: "open",
              title: "Select Board Background Image",
              defaultPath: config.background_dialog_folder || boot.dirs.docsDir,
              extensions: ["png", "jpg", "jpeg", "webp", "svg"],
            });
            if (file) {
              patchBackgroundLoader();
              callHubAndSave("change_background", file);
              setConfig({ background_dialog_folder: file.slice(0, file.lastIndexOf("/")) || file });
            }
          },
        },
        {
          label: "Default background",
          checked: !config.override_board,
          action: () => callHubAndSave("change_background", null),
        },
      ],
    },
    {
      label: "Sizes",
      items: () => [
        { heading: "Board" },
        ...[416, 480, 512, 576, 640, 800, 960, 1120].map((sz) => ({
          label: `${sz} × ${sz}`,
          checked: config.board_size === sz,
          action: () => callHubAndSave("set_board_size", sz),
        })),
        { sep: true },
        { heading: "Infobox Font" },
        ...[12, 14, 16, 18, 20, 24, 28].map((sz) => ({
          label: `${sz}px`,
          checked: config.info_font_size === sz,
          action: () => callHubAndSave("set_info_font_size", sz),
        })),
        { sep: true },
        { heading: "Move History Font" },
        ...[12, 14, 16, 18, 20, 24].map((sz) => ({
          label: `${sz}px`,
          checked: config.pgn_font_size === sz,
          action: () => callHubAndSave("set_pgn_font_size", sz),
        })),
        { sep: true },
        { heading: "Arrows" },
        { label: "Small", checked: config.arrow_width === 8, action: () => callHubAndSave("set_arrow_size", 8, 12, 18) },
        { label: "Medium", checked: config.arrow_width === 12, action: () => callHubAndSave("set_arrow_size", 12, 18, 24) },
        { label: "Large", checked: config.arrow_width === 16, action: () => callHubAndSave("set_arrow_size", 16, 24, 32) },
        { label: "Giant", checked: config.arrow_width === 24, action: () => callHubAndSave("set_arrow_size", 24, 32, 40) },
        { sep: true },
        { heading: "Winrate Graph Height" },
        ...[
          { label: "Hidden (0)", val: 0 },
          { label: "48px", val: 48 },
          { label: "64px", val: 64 },
          { label: "96px", val: 96 },
          { label: "128px", val: 128 },
          { label: "160px", val: 160 },
        ].map((g) => ({
          label: g.label,
          checked: config.graph_height === g.val,
          action: () => callHubAndSave("set_graph_height", g.val),
        })),
      ],
    },
    {
      label: "Engine",
      items: () => [
        {
          label: "Switch saved engine…",
          action: () => callHub("show_fast_engine_chooser"),
        },
        {
          label: "Choose engine binary…",
          action: async () => {
            const file = await showFileModal({
              mode: "open",
              title: "Select UCI Engine Binary",
              defaultPath:
                (boot.dirs.engineDirs && boot.dirs.engineDirs[0]) ||
                `${boot.dirs.userData}/engines`,
            });
            if (file) callHub("switch_engine", file);
          },
        },
        { label: "Restart engine", action: () => callHub("restart_engine") },
        { sep: true },
        {
          label: "Choose Lc0 WeightsFile…",
          action: async () => {
            const file = await showFileModal({
              mode: "open",
              title: "Select Lc0 Weights File",
              defaultPath:
                config.weights_dialog_folder ||
                (boot.dirs.engineDirs && boot.dirs.engineDirs[0]) ||
                boot.dirs.userData,
            });
            if (file) {
              callHub("set_uci_option_permanent_and_cleartree", "WeightsFile", file);
              setConfig({ weights_dialog_folder: file.slice(0, file.lastIndexOf("/")) });
            }
          },
        },
        {
          label: "Set Threads…",
          action: async () => {
            const cur =
              (engineconfig[currentEnginePath] &&
                engineconfig[currentEnginePath].options &&
                engineconfig[currentEnginePath].options.Threads) ||
              "";
            const raw = await showPromptModal({
              title: "UCI Threads",
              message: "Number of threads (saved for this engine):",
              defaultValue: String(cur),
            });
            if (raw !== null && raw.trim()) {
              callHub("set_uci_option_permanent", "Threads", Number.parseInt(raw, 10) || raw.trim());
            }
          },
        },
        {
          label: "Set Hash (MB)…",
          action: async () => {
            const cur =
              (engineconfig[currentEnginePath] &&
                engineconfig[currentEnginePath].options &&
                engineconfig[currentEnginePath].options.Hash) ||
              "";
            const raw = await showPromptModal({
              title: "UCI Hash (MB)",
              message: "Hash table size in MB (saved for this engine):",
              defaultValue: String(cur),
            });
            if (raw !== null && raw.trim()) {
              callHub("set_uci_option_permanent", "Hash", Number.parseInt(raw, 10) || raw.trim());
            }
          },
        },
        {
          label: "Set MultiPV…",
          action: async () => {
            const cur =
              (engineconfig[currentEnginePath] &&
                engineconfig[currentEnginePath].options &&
                engineconfig[currentEnginePath].options.MultiPV) ||
              3;
            const raw = await showPromptModal({
              title: "UCI MultiPV",
              message: "Number of principal variations (saved for this engine):",
              defaultValue: String(cur),
            });
            if (raw !== null && raw.trim()) {
              callHub("set_uci_option_permanent", "MultiPV", Number.parseInt(raw, 10) || raw.trim());
            }
          },
        },
        {
          label: "Set custom UCI option…",
          action: async () => {
            const name = await showPromptModal({
              title: "Custom UCI Option",
              message: "Option name (e.g. Elo, UCI_Elo, Backend, SyzygyPath):",
            });
            if (!name || !name.trim()) return;
            const val = await showPromptModal({
              title: `Set ${name.trim()}`,
              message: `Value for ${name.trim()}:`,
            });
            if (val !== null) {
              callHub("set_uci_option_permanent", name.trim(), val.trim());
            }
          },
        },
        { sep: true },
        {
          label: "Show sent UCI options",
          action: () => callHub("show_sent_options"),
        },
        {
          label: "Show stderr / engine log",
          action: () => callHub("show_error_log"),
        },
      ],
    },
    {
      label: "Play",
      items: () => [
        {
          label: "Engine plays side to move",
          action: () => callHub("play_this_colour"),
        },
        {
          label: "Engine plays White",
          checked: config.behaviour === "play_white",
          action: () => callHub("set_behaviour", "play_white"),
        },
        {
          label: "Engine plays Black",
          checked: config.behaviour === "play_black",
          action: () => callHub("set_behaviour", "play_black"),
        },
        {
          label: "Self-play (engine vs itself)",
          checked: config.behaviour === "self_play",
          action: () => callHub("set_behaviour", "self_play"),
        },
        {
          label: "Halt",
          checked: config.behaviour === "halt",
          action: () => callHub("set_behaviour", "halt"),
        },
        { sep: true },
        {
          label: "Load opening book (.bin / .pgn)…",
          action: async () => {
            const file = await showFileModal({
              mode: "open",
              title: "Load Opening Book",
              defaultPath: config.book_dialog_folder || boot.dirs.docsDir,
              extensions: ["bin", "pgn"],
            });
            if (file) {
              if (file.toLowerCase().endsWith(".pgn")) {
                callHub("load_pgn_book", file);
              } else {
                callHub("load_polyglot_book", file);
              }
              setConfig({ book_dialog_folder: file.slice(0, file.lastIndexOf("/")) });
            }
          },
        },
        { label: "Unload opening book", action: () => callHub("unload_book") },
        { sep: true },
        {
          label: "Set play move node/time limit…",
          action: async () => {
            const cur =
              (engineconfig[currentEnginePath] && engineconfig[currentEnginePath].search_nodes_special) ||
              10000;
            const raw = await showPromptModal({
              title: "Play Search Limit",
              message: "Nodes (or milliseconds if limit-by-time is enabled) per engine reply:",
              defaultValue: String(cur),
            });
            if (raw !== null) {
              const n = Number.parseInt(raw, 10);
              if (Number.isFinite(n) && n > 0) callHub("set_node_limit_special", n);
            }
          },
        },
        {
          label: "Limit by time (ms) instead of nodes",
          checked: Boolean(
            engineconfig[currentEnginePath] && engineconfig[currentEnginePath].limit_by_time,
          ),
          action: () => callHub("toggle_limit_by_time"),
        },
      ],
    },
  ];

  const bar = document.getElementById("web-menubar");
  const left = document.createElement("div");
  left.className = "web-menu-left";
  const right = document.createElement("div");
  right.className = "web-menu-right";
  bar.append(left, right);

  let openGroup = null;

  function closeMenus() {
    if (openGroup) {
      openGroup.classList.remove("open");
      openGroup = null;
    }
  }

  // Compact ☰ menu button for phones & narrow viewports
  const compactGroup = document.createElement("div");
  compactGroup.className = "web-menu-group web-menu-compact-group";

  const compactTrigger = document.createElement("button");
  compactTrigger.type = "button";
  compactTrigger.className = "web-menu-trigger web-menu-compact-trigger";
  compactTrigger.textContent = "☰ Menu";
  compactTrigger.setAttribute("aria-label", "Open application menu");

  const compactDropdown = document.createElement("div");
  compactDropdown.className = "web-menu-dropdown web-menu-compact-dropdown";

  let activeCompactSection = MENUS[0].label;

  function renderCompactDropdown() {
    compactDropdown.innerHTML = "";
    const navRow = document.createElement("div");
    navRow.className = "web-compact-menu-tabs";
    for (const menuDef of MENUS) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = `web-compact-menu-tab${menuDef.label === activeCompactSection ? " active" : ""}`;
      tab.textContent = menuDef.label;
      tab.onclick = (e) => {
        e.stopPropagation();
        activeCompactSection = menuDef.label;
        renderCompactDropdown();
      };
      navRow.append(tab);
    }
    compactDropdown.append(navRow);

    const activeDef = MENUS.find((m) => m.label === activeCompactSection) || MENUS[0];
    const itemsBox = document.createElement("div");
    itemsBox.className = "web-compact-menu-items";
    for (const item of activeDef.items()) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "web-menu-sep";
        itemsBox.append(sep);
        continue;
      }
      if (item.heading) {
        const h = document.createElement("div");
        h.className = "web-menu-heading";
        h.textContent = item.heading;
        itemsBox.append(h);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "web-menu-item";
      const chk = document.createElement("span");
      chk.className = "web-menu-check";
      chk.textContent = item.checked ? "✓" : "";
      const lbl = document.createElement("span");
      lbl.className = "web-menu-label";
      lbl.textContent = item.label;
      btn.append(chk, lbl);
      if (item.kbd) {
        const kbd = document.createElement("span");
        kbd.className = "web-menu-kbd";
        kbd.textContent = item.kbd;
        btn.append(kbd);
      }
      btn.onclick = (e) => {
        e.stopPropagation();
        closeMenus();
        void item.action();
      };
      itemsBox.append(btn);
    }
    compactDropdown.append(itemsBox);
  }

  compactTrigger.onclick = (e) => {
    e.stopPropagation();
    if (openGroup === compactGroup) {
      closeMenus();
    } else {
      closeMenus();
      renderCompactDropdown();
      compactGroup.classList.add("open");
      openGroup = compactGroup;
    }
  };

  compactGroup.append(compactTrigger, compactDropdown);
  left.append(compactGroup);

  for (const menuDef of MENUS) {
    const group = document.createElement("div");
    group.className = "web-menu-group web-menu-desktop-group";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "web-menu-trigger";
    trigger.textContent = menuDef.label;

    const dropdown = document.createElement("div");
    dropdown.className = "web-menu-dropdown";

    const rebuildDropdown = () => {
      dropdown.innerHTML = "";
      for (const item of menuDef.items()) {
        if (item.sep) {
          const sep = document.createElement("div");
          sep.className = "web-menu-sep";
          dropdown.append(sep);
          continue;
        }
        if (item.heading) {
          const h = document.createElement("div");
          h.className = "web-menu-heading";
          h.textContent = item.heading;
          dropdown.append(h);
          continue;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "web-menu-item";
        const chk = document.createElement("span");
        chk.className = "web-menu-check";
        chk.textContent = item.checked ? "✓" : "";
        const lbl = document.createElement("span");
        lbl.className = "web-menu-label";
        lbl.textContent = item.label;
        btn.append(chk, lbl);
        if (item.kbd) {
          const kbd = document.createElement("span");
          kbd.className = "web-menu-kbd";
          kbd.textContent = item.kbd;
          btn.append(kbd);
        }
        btn.onclick = (e) => {
          e.stopPropagation();
          closeMenus();
          void item.action();
        };
        dropdown.append(btn);
      }
    };

    trigger.onclick = (e) => {
      e.stopPropagation();
      if (openGroup === group) {
        closeMenus();
      } else {
        closeMenus();
        rebuildDropdown();
        group.classList.add("open");
        openGroup = group;
      }
    };

    trigger.onmouseenter = () => {
      if (openGroup && openGroup !== group) {
        closeMenus();
        rebuildDropdown();
        group.classList.add("open");
        openGroup = group;
      }
    };

    group.append(trigger, dropdown);
    left.append(group);
  }

  document.addEventListener("click", closeMenus);

  // Quick-action pills on the right side
  const enginePill = document.createElement("button");
  enginePill.type = "button";
  enginePill.className = "web-pill web-engine-pill";
  enginePill.title = "Switch engine";
  enginePill.onclick = () => callHub("show_fast_engine_chooser");
  right.append(enginePill);

  function updateEngineStatusLabel() {
    enginePill.textContent = `⚙ ${shortEngineName(currentEnginePath)}`;
  }
  updateEngineStatusLabel();

  const goBtn = document.createElement("button");
  goBtn.type = "button";
  goBtn.className = "web-pill web-go-pill";
  goBtn.textContent = "▶ Go";
  goBtn.title = "Toggle analysis (Space)";
  goBtn.onclick = () => callHub("toggle_go");
  right.append(goBtn);

  // Slot for layout.js pill
  const layoutSlot = document.createElement("div");
  layoutSlot.id = "web-layout-slot";
  right.append(layoutSlot);

  // Slot for eboard.js pill
  const eboardSlot = document.createElement("div");
  eboardSlot.id = "web-eboard-slot";
  right.append(eboardSlot);

  // Keyboard shortcuts matching Nibbler's Electron menu accelerators
  window.addEventListener("keydown", (e) => {
    const ae = document.activeElement;
    const typing =
      ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
    if (typing) return;

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      callHub("prev");
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      callHub("next");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      callHub("previous_sibling");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      callHub("next_sibling");
    } else if (e.key === "Home") {
      e.preventDefault();
      callHub("goto_root");
    } else if (e.key === "End") {
      e.preventDefault();
      callHub("goto_end");
    } else if (e.key === "Escape") {
      closeMenus();
      callHub("escape");
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      callHub("toggle", "flip");
    } else if (e.key === "F1") {
      e.preventDefault();
      callHub("play_info_index", 0);
    } else if (e.key === "F2") {
      e.preventDefault();
      callHub("play_info_index", 1);
    } else if (e.key === "F3") {
      e.preventDefault();
      callHub("play_info_index", 2);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
      e.preventDefault();
      callHub("new_game");
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
      e.preventDefault();
      void openPgnDialog();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void savePgnDialog();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
      e.preventDefault();
      void pasteFromClipboardOrPrompt();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      toggleConfig("hover_draw");
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
      e.preventDefault();
      callHub("toggle", "lichess_explorer");
    }
  });

  // Preserve current game & move position across browser reloads (Ctrl+R) via sessionStorage
  const SESSION_GAME_KEY = "nibbler-web:session-game";
  window.addEventListener("beforeunload", () => {
    try {
      if (typeof hub === "undefined" || !hub || !hub.tree || !hub.tree.node) return;
      if (typeof make_pgn_string !== "function") return;
      const root = hub.tree.node.get_root();
      const hasMoves = root.children && root.children.length > 0;
      const startFen = root.board.fen(true);
      const isStandardStart =
        startFen === "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
      if (!hasMoves && isStandardStart) {
        sessionStorage.removeItem(SESSION_GAME_KEY);
        return;
      }
      const payload = {
        pgn: make_pgn_string(hub.tree.node),
        history: hub.tree.node.history(),
      };
      sessionStorage.setItem(SESSION_GAME_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
  });

  // Restore saved game after hub finishes booting
  try {
    const rawSaved = sessionStorage.getItem(SESSION_GAME_KEY);
    if (rawSaved) {
      sessionStorage.removeItem(SESSION_GAME_KEY);
      const saved = JSON.parse(rawSaved);
      if (saved && typeof saved.pgn === "string" && saved.pgn.trim()) {
        const restoreTimer = setInterval(() => {
          if (typeof hub === "undefined" || !hub || !hub.tree || typeof hub.load_fen_or_pgn_from_string !== "function") {
            return;
          }
          clearInterval(restoreTimer);
          hub.load_fen_or_pgn_from_string(saved.pgn);
          if (Array.isArray(saved.history) && saved.history.length > 0) {
            let tries = 0;
            const seekTimer = setInterval(() => {
              tries++;
              const root = hub.tree.node && hub.tree.node.get_root();
              if (root && root.children && root.children.length > 0) {
                clearInterval(seekTimer);
                hub.goto_root();
                for (const mv of saved.history) {
                  const child = (hub.tree.node.children || []).find((c) => c.move === mv);
                  if (!child) break;
                  hub.tree.set_node(child);
                }
                hub.position_changed();
              } else if (tries >= 40) {
                clearInterval(seekTimer);
              }
            }, 50);
          }
        }, 120);
        setTimeout(() => clearInterval(restoreTimer), 5000);
      }
    }
  } catch {
    // ignore
  }
})();
