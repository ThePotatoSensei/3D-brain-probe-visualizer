// The Python window: a small notebook-like console over the page. Python (Pyodide)
// runs in a worker (python/py-worker.js); the open session's data reaches it through
// api.pyData, and it can move the time cursor, add bookmarks and pick areas.

import { h } from "./util.js";
import { EXAMPLES } from "./python/examples.js";

const HISTORY_KEY = "brainviz:pyhistory", DRAFT_KEY = "brainviz:pydraft", BOX_KEY = "brainviz:pybox";
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

const WELCOME = "Python runs here in the browser, with the open session ready to use:\n"
  + "  session.units, session.channels, session.parts, session.running, session.events …\n"
  + "  await session.spikes(units, t0, t1)   await session.lfp(probe, t0, t1)   await session.trials()\n"
  + "  viewer.time, viewer.goto(t), viewer.bookmark(t, 'note'), viewer.select_area('CA1')\n"
  + "np, pd and plt are imported; other packages (scipy, sklearn, …) load when imported.\n"
  + "Type guide() for more, or pick one of the Examples. Shift+Enter runs.";

export class PythonPanel {
  // api: the page's data API; context(): {key, dataset, id, time, window}; onViewer(msg)
  constructor({ api, context, onViewer, onClose }) {
    this.api = api; this.context = context; this.onViewer = onViewer; this.onClose = onClose;
    this.worker = null; this.ready = false; this.runs = new Map(); this.nextId = 1;
    this.history = load(HISTORY_KEY, []); this.hpos = this.history.length;
    this.figures = [];
    this._build();
  }

  _build() {
    this.status = h("span", { class: "py-status" }, "Python is not started");
    this.exMenu = h("div", { class: "py-menu", hidden: true },
      ...EXAMPLES.map((ex) => h("button", { onclick: () => { this.exMenu.hidden = true; this.runExample(ex); } },
        h("b", {}, ex.title), h("span", {}, ex.note))));
    this.btnEx = h("button", { class: "btn small ghost", title: "Ready-made analyses",
      onclick: (e) => { e.stopPropagation(); this.exMenu.hidden = !this.exMenu.hidden; } }, "Examples ▾");
    this.btnStop = h("button", { class: "btn small ghost", title: "Stop Python and start it again (variables are cleared)", onclick: () => this.restart() }, "Restart");
    const btnClear = h("button", { class: "btn small ghost", title: "Clear the output", onclick: () => { this.log.replaceChildren(); this._freeFigures(); } }, "Clear");
    const btnClose = h("button", { class: "fp-close", title: "Hide (Python keeps its variables)", onclick: () => this.onClose() }, "✕");
    this.head = h("div", { class: "py-head", title: "Drag to move" }, h("b", {}, "Python"), this.status,
      h("span", { class: "py-tools" }, h("span", { class: "py-exwrap" }, this.btnEx, this.exMenu), btnClear, this.btnStop, btnClose));
    this.log = h("div", { class: "py-log", role: "log", "aria-live": "polite" });
    this.input = h("textarea", { class: "py-input", rows: 3, spellcheck: "false", autocomplete: "off", autocapitalize: "off",
      placeholder: "Python code — Shift+Enter to run", "aria-label": "Python code" });
    this.input.value = load(DRAFT_KEY, "");
    this.btnRun = h("button", { class: "btn small primary", title: "Run (Shift+Enter)", onclick: () => this.submit() }, "Run ▶");
    this.el = h("div", { class: "py-panel", id: "py-panel", hidden: true, role: "dialog", "aria-label": "Python" },
      this.head, this.log,
      h("div", { class: "py-edit" }, this.input, h("div", { class: "py-side" }, this.btnRun, h("span", { class: "py-hint" }, "↑↓ history"))));
    document.body.append(this.el);
    document.addEventListener("click", (e) => { if (!this.exMenu.hidden && !e.target.closest(".py-exwrap")) this.exMenu.hidden = true; });
    this.input.addEventListener("keydown", (e) => this._key(e));
    this.input.addEventListener("input", () => { save(DRAFT_KEY, this.input.value); this._grow(); });
    this._drag();
    new ResizeObserver(() => { if (!this.el.hidden) this._saveBox(); }).observe(this.el);
    this._note(WELCOME, "py-note");
  }

  get open() { return !this.el.hidden; }

  show() {
    this.el.hidden = false;
    this._place();
    this._boot();
    this._grow();
    this.input.focus();
  }

  hide() { this.el.hidden = true; }

  // ------------------------------------------------------------------ worker
  _boot() {
    if (this.worker) return;
    const u = new URL(`./python/py-worker.js${new URL(import.meta.url).search}`, import.meta.url);
    const index = new URLSearchParams(location.search).get("pyodide"); // tests: a local copy
    if (index) u.searchParams.set("index", new URL(index, location.href).href);
    this.worker = new Worker(u, { type: "module" });
    this.ready = false;
    this._setStatus("Starting Python…");
    this.worker.onmessage = ({ data }) => this._message(data);
    this.worker.onerror = (e) => { this._note(`Python stopped: ${e.message || "the worker failed to load"}`, "py-error"); this._setStatus("Stopped"); };
  }

  restart() {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    for (const r of this.runs.values()) r.el?.classList.remove("running");
    this.runs.clear();
    this._busy();
    this._note("Python restarted; earlier variables are gone.", "py-note");
    this._boot();
  }

  _message(m) {
    switch (m.type) {
      case "status": this._setStatus(m.text); break;
      case "ready":
        this.ready = true;
        this._setStatus(`Ready · Python ${m.python}`);
        break;
      case "fatal":
        this._note(`${m.text}\nIt is downloaded from cdn.jsdelivr.net; check the connection (or a blocker) and press Restart.`, "py-error");
        this._setStatus("Not started");
        break;
      case "out": this._stream(m.text, "py-out"); break;
      case "err": this._stream(m.text, "py-warn"); break;
      case "text": this._note(m.text, "py-res"); break;
      case "error": this._note(m.text, "py-error"); break;
      case "figure": this._figure(m.png); break;
      case "viewer": try { this.onViewer(m); } catch (e) { this._note(`viewer: ${e.message}`, "py-error"); } break;
      case "req": this._answer(m); break;
      case "done": {
        const r = this.runs.get(m.id);
        this.runs.delete(m.id);
        r?.el?.classList.remove("running");
        if (m.text != null) this._note(m.text, "py-res");
        this._busy();
        break;
      }
      default: break;
    }
  }

  async _answer({ rid, op, args }) {
    const reply = (msg, transfer = []) => this.worker?.postMessage({ type: "res", rid, ...msg }, transfer);
    try {
      const ctx = this.context();
      if (!ctx.key) throw new Error("No session is open. Pick one in the Sessions tab first.");
      if (args?._key && args._key !== ctx.key) throw new Error("The session changed while this cell was running; run it again.");
      const { _key, ...rest } = args || {};
      const value = await this.api.pyData(ctx.dataset, ctx.id, op, rest);
      // spikes and LFP are new arrays made for this call: hand them over instead of copying
      const transfer = op === "spikes" || op === "lfp" ? Object.values(value).filter(ArrayBuffer.isView).map((a) => a.buffer) : [];
      reply({ ok: true, value }, [...new Set(transfer)]);
    } catch (e) {
      reply({ ok: false, error: e.message || String(e) });
    }
  }

  // ------------------------------------------------------------------ running
  submit() {
    const code = this.input.value;
    if (!code.trim()) return;
    if (this.history[this.history.length - 1] !== code) this.history.push(code);
    this.history = this.history.slice(-60);
    save(HISTORY_KEY, this.history);
    this.hpos = this.history.length;
    this.input.value = "";
    save(DRAFT_KEY, "");
    this._grow();
    this.run(code);
  }

  run(code) {
    if (!this.worker) this._boot();
    const id = this.nextId++;
    const lines = code.replace(/\s+$/, "").split("\n");
    const shown = lines.length > 14 ? [...lines.slice(0, 12), `… (${lines.length - 12} more lines)`] : lines;
    const el = h("pre", { class: "py-in running", title: "Click to put this code back in the editor" }, shown.join("\n"));
    el.addEventListener("click", () => { this.input.value = code; save(DRAFT_KEY, code); this._grow(); this.input.focus(); });
    this._append(el, true);
    this.runs.set(id, { el });
    this._busy();
    this.worker.postMessage({ type: "run", id, code, ctx: this.context() });
  }

  runExample(ex) {
    this.input.value = ex.code;
    this.submit();
  }

  _busy() {
    const n = this.runs.size;
    this.btnStop.textContent = n ? "Stop" : "Restart";
    this.btnStop.title = n ? "Stop the running code (restarts Python, so variables are cleared)" : "Stop Python and start it again (variables are cleared)";
    if (!n && this.ready) this._setStatus("Ready");
  }

  // ------------------------------------------------------------------ output
  _setStatus(text) { this.status.textContent = text; this.status.title = text; }

  _atBottom() { return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40; }

  _append(el, force = false) {
    const stick = force || this._atBottom();
    this.log.append(el);
    // keep the output from growing without end
    while (this.log.childElementCount > 400) {
      const first = this.log.firstElementChild;
      first.querySelector("img")?.dispatchEvent(new Event("py-free"));
      first.remove();
    }
    if (stick) this.log.scrollTop = this.log.scrollHeight;
  }

  _note(text, cls) { this._append(h("pre", { class: cls }, text)); }

  _stream(text, cls) {
    const last = this.log.lastElementChild;
    if (last && last.classList.contains(cls) && last.dataset.stream) {
      const stick = this._atBottom();
      last.append(`\n${text}`);
      if (stick) this.log.scrollTop = this.log.scrollHeight;
      return;
    }
    const el = h("pre", { class: cls, "data-stream": "1" }, text);
    this._append(el);
  }

  _figure(png) {
    const url = URL.createObjectURL(new Blob([png], { type: "image/png" }));
    this.figures.push(url);
    const img = h("img", { src: url, alt: "Figure from Python" });
    img.addEventListener("py-free", () => URL.revokeObjectURL(url));
    const stick = this._atBottom();
    img.addEventListener("load", () => { if (stick) this.log.scrollTop = this.log.scrollHeight; }, { once: true });
    const n = this.figures.length;
    this._append(h("div", { class: "py-fig" }, img,
      h("a", { href: url, download: `brainviz-figure-${n}.png`, class: "py-save", title: "Save this figure as a PNG file" }, "Save PNG")));
  }

  _freeFigures() { this.figures.forEach((u) => URL.revokeObjectURL(u)); this.figures = []; }

  // ------------------------------------------------------------------ editor
  _grow() {
    const lines = this.input.value.split("\n").length;
    this.input.rows = Math.min(14, Math.max(2, lines));
  }

  _key(e) {
    const ta = this.input;
    if (e.key === "Enter" && (e.shiftKey || e.ctrlKey || e.metaKey)) { e.preventDefault(); this.submit(); return; }
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      ta.setRangeText("    ", ta.selectionStart, ta.selectionEnd, "end");
      return;
    }
    if (e.key === "Enter") {
      // keep the indentation of the line, one more level after a colon
      const before = ta.value.slice(0, ta.selectionStart);
      const line = before.slice(before.lastIndexOf("\n") + 1);
      let indent = line.match(/^\s*/)[0];
      if (/:\s*$/.test(line)) indent += "    ";
      if (indent) { e.preventDefault(); ta.setRangeText(`\n${indent}`, ta.selectionStart, ta.selectionEnd, "end"); this._grow(); }
      return;
    }
    const firstLine = !ta.value.slice(0, ta.selectionStart).includes("\n");
    const lastLine = !ta.value.slice(ta.selectionEnd).includes("\n");
    if (e.key === "ArrowUp" && firstLine && this.hpos > 0) {
      e.preventDefault();
      if (this.hpos === this.history.length) this.draft = ta.value;
      this.hpos--; ta.value = this.history[this.hpos]; this._grow();
    } else if (e.key === "ArrowDown" && lastLine && this.hpos < this.history.length) {
      e.preventDefault();
      this.hpos++;
      ta.value = this.hpos === this.history.length ? (this.draft || "") : this.history[this.hpos];
      this._grow();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    }
  }

  // ------------------------------------------------------------------ moving and sizing
  _place() {
    if (window.innerWidth < 700) { this.el.style.cssText = ""; return; } // docked at the bottom on phones
    const b = load(BOX_KEY, null);
    const W = window.innerWidth, H = window.innerHeight;
    const w = Math.min(W - 16, b?.w || Math.min(620, W * 0.5)), hh = Math.min(H - 16, b?.h || Math.min(520, H * 0.65));
    const x = Math.min(W - w - 8, Math.max(8, b?.x ?? W - w - 16)), y = Math.min(H - hh - 8, Math.max(8, b?.y ?? 104));
    Object.assign(this.el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${hh}px` });
  }

  _saveBox() {
    if (window.innerWidth < 700) return;
    const r = this.el.getBoundingClientRect();
    if (r.width && r.height) save(BOX_KEY, { x: r.left, y: r.top, w: r.width, h: r.height });
  }

  _drag() {
    let d = null;
    this.head.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button, .py-menu") || window.innerWidth < 700) return;
      const r = this.el.getBoundingClientRect();
      d = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      this.head.setPointerCapture(e.pointerId);
    });
    this.head.addEventListener("pointermove", (e) => {
      if (!d) return;
      const r = this.el.getBoundingClientRect();
      const x = Math.min(window.innerWidth - 60, Math.max(-r.width + 80, e.clientX - d.dx));
      const y = Math.min(window.innerHeight - 30, Math.max(0, e.clientY - d.dy));
      this.el.style.left = `${x}px`; this.el.style.top = `${y}px`;
    });
    this.head.addEventListener("pointerup", () => { if (d) this._saveBox(); d = null; });
    window.addEventListener("resize", () => { if (this.open) this._place(); });
  }
}

