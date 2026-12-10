// Sidebar tabs: Sessions (browse, download, open), Cache (sizes, delete one or
// many), Channels (selection for the 3D view and the traces), Bookmarks.

import { api } from "./api.js";
import { DEFAULT_SELECTION, describeSelection, selectedChannels, store } from "./store.js";
import { $, $$, fmtBytes, fmtTime, h, toast } from "./util.js";

export class Sidebar {
  constructor({ openSession, closeSession, seek, addBookmark }) {
    this.openSession = openSession;
    this.closeSession = closeSession;
    this.seek = seek;
    this.addBookmark = addBookmark;
    this.sessions = new Map();   // dataset -> list
    this.selected = null;        // session id highlighted in the list
    this.pieces = null;
    this.jobs = new Map();       // "ds/sid" -> job
    this.filter = "";

    for (const tab of $$(".tab")) {
      tab.addEventListener("click", () => this.showTab(tab.dataset.tab));
    }
    store.on(["dataset", "datasets"], () => { this.selected = null; this.pieces = null; this.renderSessions(true); });
    store.on(["session"], () => { this.renderSessions(); this.renderChannels(); this.renderBookmarks(); });
    store.on(["sel3d", "selTraces", "linkSelection", "editTarget"], () => this.renderChannels());
    store.on(["bookmarks"], () => this.renderBookmarks());
  }

  showTab(name) {
    for (const t of $$(".tab")) t.classList.toggle("active", t.dataset.tab === name);
    for (const b of $$(".tab-body")) b.classList.toggle("active", b.id === `tab-${name}`);
    if (name === "cache") this.renderCache();
  }

  // ================================================================ sessions
  async renderSessions(reload = false) {
    const el = $("#tab-sessions");
    const dsKey = store.get("dataset");
    const ds = store.get("datasets").find((d) => d.key === dsKey);
    if (!ds) { el.replaceChildren(h("div", { class: "muted" }, "Loading…")); return; }

    const head = [h("div", { class: "section-title" }, ds.label), h("p", { class: "muted" }, ds.description)];
    if (!ds.available) {
      el.replaceChildren(...head, h("div", { class: "notice error" }, ds.reason || "This dataset is not available."));
      return;
    }
    if (reload || !this.sessions.has(dsKey)) {
      el.replaceChildren(...head, h("div", { class: "muted" }, "Loading sessions… (the first time this needs internet)"));
      try {
        const r = await api.sessions(dsKey);
        this.sessions.set(dsKey, r.sessions);
      } catch (e) {
        el.replaceChildren(...head, h("div", { class: "notice error" }, `Could not load sessions: ${e.message}`),
          h("button", { class: "btn", onclick: () => this.renderSessions(true) }, "Try again"));
        return;
      }
      if (store.get("dataset") !== dsKey) return;
    }
    const list = this.sessions.get(dsKey);
    const search = h("input", { type: "search", placeholder: "Filter by id, type, area…", value: this.filter });
    search.addEventListener("input", () => { this.filter = search.value; this._renderList(listEl, list); });
    const listEl = h("div", { class: "session-list" });
    const detail = h("div", { id: "session-detail" });
    el.replaceChildren(...head, detail, h("div", { class: "section-title" }, `${list.length} sessions`), search, h("div", { style: { height: "6px" } }), listEl);
    this._renderList(listEl, list);
    this._renderDetail();
  }

  _renderList(listEl, list) {
    const f = this.filter.trim().toLowerCase();
    const open = store.get("session");
    const items = list.filter((s) => !f || `${s.label} ${s.session_type} ${s.genotype} ${(s.areas || []).join(" ")}`.toLowerCase().includes(f));
    listEl.replaceChildren(...items.slice(0, 300).map((s) => {
      const isOpen = open && open.dataset === store.get("dataset") && open.id === s.id;
      return h("button", {
        class: `session-item ${this.selected === s.id ? "active" : ""}`,
        onclick: () => { this.selected = s.id; this._loadPieces(); this._renderList(listEl, list); },
      },
      h("div", { class: "name" }, s.label, s.cached ? h("span", { class: "badge" }, isOpen ? "open" : "cached") : null),
      h("div", { class: "meta" }, [s.genotype, `${s.n_probes} probes`, `${s.n_units} units`].filter(Boolean).join(" · ")),
      h("div", { class: "chips" }, (s.areas || []).slice(0, 14).map((a) => h("span", { class: "chip" }, a))));
    }));
    if (items.length > 300) listEl.append(h("div", { class: "muted" }, `…and ${items.length - 300} more. Use the filter.`));
  }

  async _loadPieces() {
    const dsKey = store.get("dataset"), sid = this.selected;
    this.pieces = null;
    this._renderDetail();
    try {
      const r = await api.pieces(dsKey, sid);
      if (this.selected === sid) { this.pieces = r.pieces; this._renderDetail(); }
    } catch (e) {
      toast(`Could not load session files: ${e.message}`, "error");
    }
  }

  _renderDetail() {
    const el = $("#session-detail");
    if (!el) return;
    if (!this.selected) { el.replaceChildren(); return; }
    const dsKey = store.get("dataset"), sid = this.selected;
    const s = (this.sessions.get(dsKey) || []).find((x) => x.id === sid);
    const card = h("div", { class: "card" }, h("div", { class: "row between" }, h("b", {}, s?.label ?? sid)));
    if (!this.pieces) { card.append(h("div", { class: "muted" }, "Loading files…")); el.replaceChildren(card); return; }

    const checks = new Map();
    const pieceRows = this.pieces.map((p) => {
      const cb = h("input", { type: "checkbox", id: `pc-${p.key}`, checked: !p.cached });
      if (p.cached) cb.disabled = true;
      checks.set(p.key, cb);
      return h("div", { class: "piece" }, cb,
        h("label", { for: `pc-${p.key}` }, p.label, p.note ? h("div", { class: "muted", style: { fontSize: "11px" } }, p.note) : null),
        p.cached ? h("span", { class: "badge" }, "cached") : h("span", { class: "size" }, p.est_bytes ? `~${fmtBytes(p.est_bytes)}` : "size shown after download"));
    });
    const job = this.jobs.get(`${dsKey}/${sid}`);
    const sessionCached = this.pieces.find((p) => p.key === "session")?.cached;
    const allCached = this.pieces.every((p) => p.cached);
    const dl = h("button", { class: "btn primary", disabled: allCached || (job && job.status !== "done" && job.status !== "error") }, "Download selected");
    dl.addEventListener("click", async () => {
      const keys = [...checks].filter(([, cb]) => cb.checked && !cb.disabled).map(([k]) => k);
      if (!keys.length) { toast("Nothing selected to download"); return; }
      try {
        const { job_id } = await api.download(dsKey, sid, keys);
        this._watchJob(dsKey, sid, job_id);
      } catch (e) { toast(`Download failed: ${e.message}`, "error"); }
    });
    const open = h("button", { class: "btn", disabled: !sessionCached }, "Open");
    open.addEventListener("click", () => this.openSession(dsKey, sid));
    const sel = h("div", { class: "row" },
      h("button", { class: "btn small ghost", onclick: () => checks.forEach((cb) => { if (!cb.disabled) cb.checked = true; }) }, "All"),
      h("button", { class: "btn small ghost", onclick: () => checks.forEach((cb) => { if (!cb.disabled) cb.checked = false; }) }, "None"),
      h("button", { class: "btn small ghost", onclick: () => checks.forEach((cb, k) => { if (!cb.disabled) cb.checked = k === "session"; }) }, "Session file only"));
    card.append(
      h("div", { class: "section-title" }, "Files"),
      ...pieceRows, sel,
      h("p", { class: "muted", style: { fontSize: "11px", margin: "8px 0" } },
        "The session file holds spikes, running, pupil and stimuli. LFP comes per probe, so you only download the probes you want. Downloading just a time range or a few channels is planned next."),
      h("div", { class: "row" }, dl, open));
    if (job) {
      const running = job.status === "running" || job.status === "queued";
      const prog = h("div", { class: `progress ${running && !job.total_bytes ? "indeterminate" : ""}` }, h("div", { style: { width: job.status === "done" ? "100%" : "" } }));
      card.append(h("div", { class: "stack", style: { marginTop: "8px" } },
        h("div", { class: "muted" }, job.status === "error" ? `Error: ${job.error}` : job.status === "done" ? "Download finished" :
          `Downloading ${job.step || ""} · ${fmtBytes(job.bytes || 0)}`),
        job.status === "error" ? null : prog));
    }
    el.replaceChildren(card);
  }

  _watchJob(dsKey, sid, jobId) {
    const key = `${dsKey}/${sid}`;
    const tick = async () => {
      let j;
      try { j = await api.job(jobId); } catch { return; }
      this.jobs.set(key, j);
      if (this.selected === sid && store.get("dataset") === dsKey) this._renderDetail();
      if (j.status === "done" || j.status === "error") {
        if (j.status === "done") toast(`Download finished: ${dsKey === "demo" ? "demo session" : `session ${sid}`}`, "ok");
        else toast(`Download failed: ${j.error}`, "error");
        this.sessions.delete(dsKey);
        if (store.get("dataset") === dsKey) { await this.renderSessions(true); if (this.selected === sid) this._loadPieces(); }
        this.renderCache();
        const open = store.get("session");
        if (open && open.dataset === dsKey && open.id === sid) this.openSession(dsKey, sid, { keepView: true });
        return;
      }
      setTimeout(tick, 700);
    };
    tick();
  }

  // =================================================================== cache
  async renderCache() {
    const el = $("#tab-cache");
    let r;
    try { r = await api.cache(); } catch (e) { el.replaceChildren(h("div", { class: "notice error" }, e.message)); return; }
    const checks = new Map();
    const groups = new Map();
    for (const e of r.entries) {
      const g = `${e.dataset}/${e.session_id}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(e);
    }
    const body = [];
    for (const [g, entries] of groups) {
      const total = entries.reduce((s, e) => s + e.bytes, 0);
      const [dsKey, sid] = g.split("/");
      body.push(h("div", { class: "card" },
        h("div", { class: "row between" },
          h("b", {}, dsKey === "atlas" ? "Brain meshes (atlas)" : `${dsKey.replace("_", " ")} · ${sid}`),
          h("span", { class: "size mono" }, fmtBytes(total))),
        h("div", { class: "list" }, entries.map((e) => {
          const cb = h("input", { type: "checkbox" });
          checks.set(e.key, cb);
          return h("label", { class: "list-item" }, cb,
            h("span", { class: "grow", title: e.label }, e.label.split(" · ").slice(-1)[0] || e.piece, e.present ? null : h("span", { class: "muted" }, " (files missing)")),
            h("span", { class: "size mono muted" }, fmtBytes(e.bytes)));
        })),
        dsKey !== "atlas" && entries.some((e) => e.piece === "session")
          ? h("div", { class: "row", style: { marginTop: "6px" } },
            h("button", { class: "btn small", onclick: () => { store.set({ dataset: dsKey }); this.openSession(dsKey, sid); } }, "Open"),
            h("button", { class: "btn small danger", onclick: () => this._delete([g]) }, "Delete session"))
          : null));
    }
    const del = h("button", { class: "btn danger" }, "Delete selected");
    del.addEventListener("click", () => {
      const keys = [...checks].filter(([, cb]) => cb.checked).map(([k]) => k);
      if (!keys.length) { toast("Select something to delete"); return; }
      this._delete(keys);
    });
    el.replaceChildren(
      h("div", { class: "section-title" }, "Local cache"),
      h("div", { class: "row between" }, h("b", {}, fmtBytes(r.total_bytes)), h("span", { class: "muted mono", title: r.cache_dir, style: { overflow: "hidden", textOverflow: "ellipsis", maxWidth: "190px", whiteSpace: "nowrap" } }, r.cache_dir)),
      h("div", { class: "row", style: { margin: "8px 0" } },
        h("button", { class: "btn small ghost", onclick: () => checks.forEach((cb) => { cb.checked = true; }) }, "Select all"),
        h("button", { class: "btn small ghost", onclick: () => checks.forEach((cb) => { cb.checked = false; }) }, "Select none"),
        del),
      body.length ? h("div", {}, body) : h("p", { class: "muted" }, "Nothing downloaded yet."));
  }

  async _delete(keys) {
    const open = store.get("session");
    const hitsOpen = open && keys.some((k) => k === `${open.dataset}/${open.id}` || k === `${open.dataset}/${open.id}/session`);
    if (!confirmDelete(keys.length)) return;
    try {
      const r = await api.deleteCache(keys);
      toast(`Deleted ${r.removed.length} item${r.removed.length === 1 ? "" : "s"}`, "ok");
    } catch (e) { toast(`Delete failed: ${e.message}`, "error"); }
    if (hitsOpen) this.closeSession();
    else if (open) this.openSession(open.dataset, open.id, { keepView: true });
    this.sessions.clear();
    this.renderCache();
    this.renderSessions(true);
    if (this.selected) this._loadPieces();
  }

  // ================================================================ channels
  renderChannels() {
    const el = $("#tab-channels");
    const session = store.get("session");
    if (!session) { el.replaceChildren(h("p", { class: "muted" }, "Open a session to choose channels.")); return; }
    const meta = session.meta;
    const linked = store.get("linkSelection");
    const link = h("input", { type: "checkbox", checked: linked });
    link.addEventListener("change", () => {
      const patch = { linkSelection: link.checked };
      if (link.checked) patch.selTraces = { ...store.get("sel3d") };
      store.set(patch);
    });
    const target = h("select", {},
      ...[["traces", "the traces"], ["3d", "the 3D view"], ["both", "both views"]].map(([v, l]) =>
        h("option", { value: v, selected: store.get("editTarget") === v }, l)));
    target.addEventListener("change", () => store.set({ editTarget: target.value }));
    const parts = [
      h("div", { class: "section-title" }, "Selection"),
      h("label", { class: "row" }, link, "Same selection for 3D view and traces"),
      linked ? null : h("label", { class: "row", style: { marginTop: "6px" } }, "Clicks in 3D edit", target),
    ];
    if (linked) parts.push(this._selEditor("Both views", "sel3d", meta, true));
    else {
      parts.push(this._selEditor("3D view", "sel3d", meta));
      parts.push(this._selEditor("Traces", "selTraces", meta));
    }
    el.replaceChildren(...parts);
  }

  _selEditor(title, key, meta, linked = false) {
    const sel = store.get(key);
    const update = (patch) => {
      const next = { ...store.get(key), ...patch };
      store.set(linked ? { sel3d: next, selTraces: { ...next } } : { [key]: next });
    };
    const name = `mode-${key}`;
    const radio = (mode, label, extra) => {
      const r = h("input", { type: "radio", name, value: mode, checked: sel.mode === mode });
      r.addEventListener("change", () => update({ mode }));
      return h("label", {}, r, label, extra || null);
    };
    const probeSel = h("select", {}, meta.probes.map((p) => h("option", { value: p.id, selected: sel.probe === p.id }, p.name)));
    probeSel.addEventListener("change", () => update({ mode: "probe", probe: +probeSel.value }));
    const areas = Object.keys(meta.areas).sort();
    const areaSel = h("select", {}, areas.map((a) => h("option", { value: a, selected: sel.area === a }, `${a} (${meta.areas[a]})`)));
    areaSel.addEventListener("change", () => update({ mode: "area", area: areaSel.value }));
    const chSel = h("select", { style: { maxWidth: "150px" } });
    const ch = meta.channels;
    for (const p of meta.probes) {
      const g = h("optgroup", { label: p.name });
      ch.ids.forEach((id, i) => {
        if (ch.probe_ids[i] !== p.id) return;
        g.append(h("option", { value: id, selected: sel.channel === id }, `#${ch.depth_index[i]} · ${ch.areas[i] || "–"}`));
      });
      chSel.append(g);
    }
    chSel.addEventListener("change", () => update({ mode: "channel", channel: +chSel.value }));
    // make the pickers usable before their mode is chosen
    if (sel.probe == null && meta.probes.length) sel.probe = meta.probes[0].id;
    if (sel.area == null && areas.length) sel.area = areas[0];

    const box = h("div", { class: "card" },
      h("div", { class: "row between" }, h("b", {}, title), h("span", { class: "muted" }, describeSelection(sel, meta))),
      h("div", { class: "radio-group", style: { marginTop: "8px" } },
        radio("all", "All channels"),
        radio("probe", "One probe ", probeSel),
        radio("area", "One brain area ", areaSel),
        radio("channel", "One channel ", chSel),
        radio("custom", "Custom set (click dots in 3D or tick below)")));
    if (sel.mode === "custom") box.append(this._customList(sel, meta, update));
    box.append(h("div", { class: "row", style: { marginTop: "8px" } },
      h("button", { class: "btn small ghost", onclick: () => update({ ...DEFAULT_SELECTION, probe: sel.probe, area: sel.area }) }, "Reset"),
      h("button", { class: "btn small ghost", onclick: () => update({ mode: "custom", custom: selectedChannels(sel, meta) }) }, "Copy to custom")));
    return box;
  }

  _customList(sel, meta, update) {
    const set = new Set(sel.custom);
    const ch = meta.channels;
    const filter = h("input", { type: "search", placeholder: "Filter by area (e.g. CA1)", style: { marginTop: "6px" } });
    const list = h("div", { class: "channel-list" });
    const render = () => {
      const f = filter.value.trim().toLowerCase();
      list.replaceChildren();
      for (const p of meta.probes) {
        const idx = ch.ids.map((_, i) => i).filter((i) => ch.probe_ids[i] === p.id && (!f || (ch.areas[i] || "").toLowerCase().includes(f)))
          .sort((a, b) => ch.depth_index[b] - ch.depth_index[a]);
        if (!idx.length) continue;
        const all = h("button", { class: "btn small ghost" }, "all");
        all.addEventListener("click", () => { idx.forEach((i) => set.add(ch.ids[i])); update({ custom: [...set] }); });
        const none = h("button", { class: "btn small ghost" }, "none");
        none.addEventListener("click", () => { idx.forEach((i) => set.delete(ch.ids[i])); update({ custom: [...set] }); });
        list.append(h("div", { class: "probe-head" }, p.name, h("span", {}, all, none)));
        for (const i of idx) {
          const cb = h("input", { type: "checkbox", checked: set.has(ch.ids[i]) });
          cb.addEventListener("change", () => { cb.checked ? set.add(ch.ids[i]) : set.delete(ch.ids[i]); update({ custom: [...set] }); });
          list.append(h("label", {}, cb, `#${ch.depth_index[i]}`, h("span", { class: "muted" }, ch.areas[i] || "–")));
        }
      }
    };
    filter.addEventListener("input", render);
    render();
    return h("div", {}, filter, list);
  }

  // =============================================================== bookmarks
  renderBookmarks() {
    const el = $("#tab-bookmarks");
    if (!store.get("session")) { el.replaceChildren(h("p", { class: "muted" }, "Open a session to add bookmarks.")); return; }
    const label = h("input", { type: "text", placeholder: "Label (optional)" });
    const add = h("button", { class: "btn primary" }, "Add at cursor");
    const doAdd = () => { this.addBookmark(label.value.trim()); label.value = ""; };
    add.addEventListener("click", doAdd);
    label.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });
    const bms = [...store.get("bookmarks")].sort((a, b) => a.t - b.t);
    el.replaceChildren(
      h("div", { class: "section-title" }, "Bookmarks"),
      h("div", { class: "row" }, label, add),
      h("p", { class: "muted", style: { fontSize: "11px" } }, "Press B to bookmark the current moment. Bookmarks show on the timeline and are saved in presets."),
      h("div", { class: "list" }, bms.length ? bms.map((b) => {
        const input = h("input", { type: "text", value: b.label || "", placeholder: "no label", style: { padding: "2px 6px" } });
        input.addEventListener("change", () => store.set({ bookmarks: store.get("bookmarks").map((x) => (x.id === b.id ? { ...x, label: input.value } : x)) }));
        return h("div", { class: "list-item" },
          h("button", { class: "btn small", title: "Jump here", onclick: () => this.seek(b.t) }, fmtTime(b.t)),
          input,
          h("button", { class: "btn small ghost", title: "Delete", onclick: () => store.set({ bookmarks: store.get("bookmarks").filter((x) => x.id !== b.id) }) }, "✕"));
      }) : h("p", { class: "muted" }, "No bookmarks yet.")));
  }
}

function confirmDelete(n) {
  try { return window.confirm(`Delete ${n} item${n === 1 ? "" : "s"} from the local cache?`); } catch { return true; }
}
