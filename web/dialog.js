"use strict";

(function () {
  function getToken() {
    const meta = document.querySelector('meta[name="nibbler-web-token"]');
    return meta ? meta.content : "";
  }

  function authHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const tok = getToken();
    if (tok) headers["X-Session-Token"] = tok;
    return headers;
  }

  function appendToken(url) {
    const tok = getToken();
    if (!tok) return url;
    return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(tok)}`;
  }

  function getBootstrap() {
    if (window.__NIBBLER_BOOTSTRAP__) return window.__NIBBLER_BOOTSTRAP__;
    const el = document.getElementById("nibbler-bootstrap");
    const parsed = el ? JSON.parse(el.textContent || "{}") : {};
    window.__NIBBLER_BOOTSTRAP__ = parsed;
    return parsed;
  }

  function el(tag, styles, text) {
    const node = document.createElement(tag);
    if (styles) Object.assign(node.style, styles);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function joinPath(dir, name) {
    return `${dir.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`;
  }

  function parentPath(p) {
    const clean = p.replace(/\/+$/, "");
    const idx = clean.lastIndexOf("/");
    return idx <= 0 ? "/" : clean.slice(0, idx);
  }

  function createButton(label, variant) {
    const bg =
      variant === "primary"
        ? "#1c7ed6"
        : variant === "subtle"
          ? "transparent"
          : "#25262b";
    const color = variant === "primary" ? "#ffffff" : "#e9ecef";
    const border =
      variant === "subtle" ? "1px solid transparent" : "1px solid #373a40";
    return el(
      "button",
      {
        backgroundColor: bg,
        color,
        border,
        borderRadius: "6px",
        padding: "6px 12px",
        fontSize: "13px",
        fontWeight: "500",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      label,
    );
  }

  function matchesExtensions(name, extensions) {
    if (!extensions || extensions.length === 0) return true;
    const lower = name.toLowerCase();
    return extensions.some((ext) => ext === "*" || lower.endsWith(`.${ext.toLowerCase()}`));
  }

  function showToast(message, kind) {
    let stack = document.querySelector(".web-toast-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "web-toast-stack";
      document.body.appendChild(stack);
    }
    const toast = document.createElement("div");
    toast.className = `web-toast${kind ? ` ${kind}` : ""}`;
    toast.textContent = message;
    stack.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 4500);
  }

  async function apiReaddir(dir) {
    const res = await fetch(`/api/fs/readdir?path=${encodeURIComponent(dir)}`, {
      headers: authHeaders(),
      credentials: "same-origin",
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.entries || [];
  }

  async function apiWriteFile(filePath, data) {
    const res = await fetch(`/api/fs/write?path=${encodeURIComponent(filePath)}`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/octet-stream" }),
      body: data,
      credentials: "same-origin",
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  async function showFileModal(opts) {
    const boot = getBootstrap();
    const dirs = boot.dirs || {};
    const roots = [];
    if (dirs.docsDir) roots.push({ label: "Documents", path: dirs.docsDir });
    if (dirs.userData) {
      roots.push({ label: "Data", path: dirs.userData });
      roots.push({ label: "Engines", path: joinPath(dirs.userData, "engines") });
    }
    for (const ed of dirs.engineDirs || []) {
      const base = ed.split("/").filter(Boolean).pop() || ed;
      roots.push({ label: `Engine: ${base}`, path: ed });
    }

    const sandboxRoots = [dirs.userData, dirs.docsDir, dirs.appSrcDir, ...(dirs.engineDirs || [])]
      .filter(Boolean)
      .map((p) => p.replace(/\/+$/, ""));

    const canGoUp = (dir) => {
      const clean = dir.replace(/\/+$/, "");
      const parent = parentPath(clean);
      if (parent === clean) return false;
      return sandboxRoots.some((root) => parent === root || parent.startsWith(`${root}/`));
    };

    let currentDir = opts.defaultPath || dirs.docsDir || dirs.userData || "/";
    if (currentDir && !sandboxRoots.some((r) => currentDir === r || currentDir.startsWith(`${r}/`))) {
      currentDir = dirs.docsDir || dirs.userData || "/";
    }

    return new Promise((resolve) => {
      const overlay = el("div", {
        position: "fixed",
        inset: "0",
        zIndex: "99999",
        backgroundColor: "rgba(0,0,0,0.65)",
        backdropFilter: "blur(2px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
        pointerEvents: "auto",
        fontFamily: "system-ui, -apple-system, sans-serif",
        color: "#e9ecef",
      });

      const card = el("div", {
        width: "100%",
        maxWidth: "660px",
        maxHeight: "85vh",
        display: "flex",
        flexDirection: "column",
        backgroundColor: "#1a1b1e",
        border: "1px solid #373a40",
        borderRadius: "8px",
        boxShadow: "0 16px 48px rgba(0,0,0,0.5)",
        overflow: "hidden",
      });

      const header = el("div", {
        padding: "12px 16px",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        borderBottom: "1px solid #373a40",
      });
      header.append(el("span", { fontWeight: "600", fontSize: "15px" }, opts.title || "Select File"));
      const closeX = createButton("✕", "subtle");
      header.append(closeX);

      const rootsBar = el("div", {
        padding: "8px 16px",
        display: "flex",
        flexWrap: "wrap",
        gap: "6px",
        borderBottom: "1px solid #373a40",
      });

      const navBar = el("div", {
        padding: "8px 16px",
        display: "flex",
        alignItems: "center",
        gap: "8px",
        borderBottom: "1px solid #373a40",
      });
      const upBtn = createButton("↑ Up", "default");
      const pathLabel = el("div", {
        flex: "1",
        fontSize: "12px",
        fontFamily: "monospace",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        opacity: "0.85",
      });

      const uploadInput = document.createElement("input");
      uploadInput.type = "file";
      uploadInput.style.display = "none";
      if (opts.extensions && opts.extensions.length > 0) {
        uploadInput.accept = opts.extensions.filter((e) => e !== "*").map((e) => `.${e}`).join(",");
      }
      const uploadBtn = createButton("Upload…", "default");
      if (boot.readOnly || opts.mode === "directory" || opts.mode === "save") {
        uploadBtn.style.display = "none";
      }
      navBar.append(upBtn, pathLabel, uploadBtn, uploadInput);

      const listEl = el("div", {
        flex: "1",
        minHeight: "240px",
        maxHeight: "420px",
        overflowY: "auto",
        padding: "6px 8px",
      });

      let filenameInput = null;
      let saveBar = null;
      if (opts.mode === "save") {
        saveBar = el("div", {
          padding: "8px 16px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          borderTop: "1px solid #373a40",
        });
        saveBar.append(el("span", { fontSize: "13px" }, "Filename:"));
        filenameInput = el("input", {
          flex: "1",
          backgroundColor: "#25262b",
          color: "#e9ecef",
          border: "1px solid #373a40",
          borderRadius: "6px",
          padding: "6px 10px",
          fontSize: "13px",
        });
        filenameInput.value = opts.defaultName || "game.pgn";
        saveBar.append(filenameInput);
      }

      const statusLine = el("div", {
        padding: "4px 16px",
        fontSize: "12px",
        color: "#ff8787",
        minHeight: "18px",
      });

      const footer = el("div", {
        padding: "10px 16px",
        display: "flex",
        justifyContent: "flex-end",
        gap: "8px",
        borderTop: "1px solid #373a40",
      });
      const cancelBtn = createButton("Cancel", "default");
      const confirmBtn = createButton(
        opts.mode === "directory" ? "Select Folder" : opts.mode === "save" ? "Save Here" : "Open",
        "primary",
      );
      footer.append(cancelBtn, confirmBtn);

      let selectedPath = null;

      const finish = (val) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === "Escape") finish(null);
      };
      document.addEventListener("keydown", onKey);
      closeX.onclick = () => finish(null);
      cancelBtn.onclick = () => finish(null);

      const updateUpBtn = () => {
        const allowed = canGoUp(currentDir);
        upBtn.disabled = !allowed;
        upBtn.style.opacity = allowed ? "1" : "0.4";
        upBtn.style.cursor = allowed ? "pointer" : "not-allowed";
        upBtn.title = allowed
          ? "Go to parent folder"
          : "At allowed root — use the quick links above to switch roots";
      };

      const confirm = () => {
        if (opts.mode === "directory") {
          finish(selectedPath || currentDir);
          return;
        }
        if (opts.mode === "save") {
          let name = (filenameInput.value || "").trim();
          if (!name) {
            statusLine.textContent = "Please enter a filename.";
            return;
          }
          if (opts.defaultExt && !name.includes(".")) {
            name = `${name}.${opts.defaultExt}`;
          }
          finish(joinPath(currentDir, name));
          return;
        }
        if (!selectedPath) {
          statusLine.textContent = "Select a file or upload one from your device.";
          return;
        }
        finish(selectedPath);
      };
      confirmBtn.onclick = confirm;
      if (filenameInput) {
        filenameInput.onkeydown = (e) => {
          if (e.key === "Enter") confirm();
        };
      }

      const loadDir = async (dir) => {
        statusLine.textContent = "";
        try {
          const entries = await apiReaddir(dir);
          currentDir = dir;
          pathLabel.textContent = currentDir;
          selectedPath = null;
          updateUpBtn();
          render(entries);
        } catch (err) {
          statusLine.textContent = err.message || String(err);
        }
      };

      const render = (entries) => {
        listEl.innerHTML = "";
        const sorted = [...entries].sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const visible = sorted.filter((entry) => {
          if (entry.isDirectory) return true;
          if (opts.mode === "directory") return false;
          return matchesExtensions(entry.name, opts.extensions);
        });
        if (visible.length === 0) {
          listEl.append(
            el("div", { padding: "24px", textAlign: "center", opacity: "0.6", fontSize: "13px" }, "Empty folder"),
          );
          return;
        }
        for (const entry of visible) {
          const full = joinPath(currentDir, entry.name);
          const row = el("div", {
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "6px 10px",
            borderRadius: "6px",
            cursor: "pointer",
            fontSize: "13px",
            userSelect: "none",
          });
          row.append(
            el(
              "span",
              { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
              `${entry.isDirectory ? "📁 " : "📄 "}${entry.name}`,
            ),
          );
          if (entry.isFile && opts.mode === "open") {
            const dl = el(
              "a",
              { fontSize: "12px", color: "#4dabf7", textDecoration: "none", padding: "2px 6px" },
              "Download",
            );
            dl.href = appendToken(`/api/asset?path=${encodeURIComponent(full)}`);
            dl.download = entry.name;
            dl.onclick = (e) => e.stopPropagation();
            row.append(dl);
          }
          row.onclick = () => {
            if (entry.isDirectory && opts.mode !== "directory") {
              void loadDir(full);
              return;
            }
            const wasSelected = selectedPath === full;
            for (const c of Array.from(listEl.children)) {
              c.style.backgroundColor = "transparent";
            }
            if (wasSelected) {
              selectedPath = null;
            } else {
              selectedPath = full;
              row.style.backgroundColor = "rgba(34, 139, 230, 0.25)";
              if (opts.mode === "save" && filenameInput && entry.isFile) {
                filenameInput.value = entry.name;
              }
            }
          };
          row.ondblclick = () => {
            if (entry.isDirectory) {
              void loadDir(full);
            } else if (opts.mode === "open") {
              finish(full);
            } else if (opts.mode === "save" && filenameInput) {
              filenameInput.value = entry.name;
              confirm();
            }
          };
          listEl.append(row);
        }
      };

      for (const r of roots) {
        const b = createButton(r.label, "default");
        b.style.padding = "4px 10px";
        b.style.fontSize = "12px";
        b.onclick = () => void loadDir(r.path);
        rootsBar.append(b);
      }

      upBtn.onclick = () => {
        if (!canGoUp(currentDir)) return;
        const parent = parentPath(currentDir);
        if (parent !== currentDir) void loadDir(parent);
      };

      uploadBtn.onclick = () => uploadInput.click();
      uploadInput.onchange = async () => {
        const file = uploadInput.files && uploadInput.files[0];
        if (!file) return;
        statusLine.textContent = `Uploading ${file.name}…`;
        try {
          const dest = joinPath(currentDir, file.name);
          const buf = await file.arrayBuffer();
          await apiWriteFile(dest, buf);
          finish(dest);
        } catch (err) {
          statusLine.textContent = err.message || String(err);
        }
      };

      card.append(header, rootsBar, navBar, listEl);
      if (saveBar) card.append(saveBar);
      card.append(statusLine, footer);
      overlay.append(card);
      document.body.append(overlay);

      void loadDir(currentDir);
    });
  }

  async function showPromptModal({ title, message, defaultValue = "", placeholder = "" }) {
    return new Promise((resolve) => {
      const overlay = el("div", {
        position: "fixed",
        inset: "0",
        zIndex: "99999",
        backgroundColor: "rgba(0,0,0,0.65)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
        pointerEvents: "auto",
        fontFamily: "system-ui, -apple-system, sans-serif",
        color: "#e9ecef",
      });
      const card = el("div", {
        width: "100%",
        maxWidth: "440px",
        backgroundColor: "#1a1b1e",
        border: "1px solid #373a40",
        borderRadius: "8px",
        overflow: "hidden",
      });
      card.append(
        el(
          "div",
          { padding: "12px 16px", fontWeight: "600", borderBottom: "1px solid #373a40" },
          title || "Input",
        ),
      );
      const body = el("div", { padding: "14px 16px" });
      if (message) body.append(el("div", { fontSize: "13px", marginBottom: "10px", opacity: "0.85" }, message));
      const input = el("input", {
        width: "100%",
        boxSizing: "border-box",
        backgroundColor: "#25262b",
        color: "#e9ecef",
        border: "1px solid #373a40",
        borderRadius: "6px",
        padding: "7px 10px",
        fontSize: "13px",
      });
      input.value = defaultValue;
      input.placeholder = placeholder;
      body.append(input);
      const footer = el("div", {
        padding: "10px 16px",
        display: "flex",
        justifyContent: "flex-end",
        gap: "8px",
        borderTop: "1px solid #373a40",
      });
      const cancelBtn = createButton("Cancel", "default");
      const okBtn = createButton("OK", "primary");
      const finish = (val) => {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === "Escape") finish(null);
        if (e.key === "Enter") finish(input.value);
      };
      document.addEventListener("keydown", onKey);
      cancelBtn.onclick = () => finish(null);
      okBtn.onclick = () => finish(input.value);
      footer.append(cancelBtn, okBtn);
      card.append(body, footer);
      overlay.append(card);
      document.body.append(overlay);
      input.focus();
      input.select();
    });
  }

  window.NibblerWebDialog = {
    getToken,
    authHeaders,
    appendToken,
    getBootstrap,
    showFileModal,
    showPromptModal,
    showToast,
  };
})();
