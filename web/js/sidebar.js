// Sidebar tabs: Sessions (browse, download, open), Cache (sizes, delete one or
// many), Channels (selection for the 3D view and the traces), Bookmarks.

import { api, supports } from "./api.js";
import { lfpDownloadCard } from "./lfp-download.js";
import { downloadState, fetchPiece } from "./downloads.js";
import { DEFAULT_SELECTION, describeSelection, selectedChannels, store } from "./store.js";
import { partInfo, projectOf, taskInfo } from "./tasks.js";
import { planSummary } from "./download-plan.js";
import { $, $$, fmtBytes, fmtNum, fmtTime, h, toast } from "./util.js";

// a foldable section that remembers whether it was open
const FOLDS = (() => { try { return JSON.parse(localStorage.getItem("brainviz:folds") || "{}"); } catch { return {}; } })();
function fold(key, title, body, { open = false, note = "", cls = "" } = {}) {
  const d = h("details", { class: `fold ${cls}` }, h("summary", {}, title, note ? h("span", { class: "sum-note" }, note) : ""), h("div", { class: "fold-body" }, body));
  d.open = FOLDS[key] ?? open;
  d.addEventListener("toggle", () => { FOLDS[key] = d.open; try { localStorage.setItem("brainviz:folds", JSON.stringify(FOLDS)); } catch { /* ignore */ } });
  return d;
}

// session parts for the list: neighbouring blocks with the same name joined
function sessionParts(epochs) {
  const out = [];
  for (const e of epochs || []) {
    const last = out[out.length - 1];
    if (last && last.name === e.name && e.start - last.stop < 60) { last.stop = Math.max(last.stop, e.stop); last.n++; continue; }
    out.push({ name: e.name, start: e.start, stop: e.stop, n: 1 });
  }
  return out;
}

export class Sidebar {
  constructor({ openSession, closeSession, seek, addBookmark, isOutside, toggleHidden }) {
    this.isOutside = isOutside || (() => false);
    this.toggleHidden = toggleHidden;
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
    store.on(["session"], () => {
      const o = store.get("session");
      if (o && o.dataset === store.get("dataset") && this.selected !== o.id) { this.selected = o.id; this._loadPieces({ quiet: true }); }
      this.renderSessions(); this.renderChannels(); this.renderBookmarks();
    });
    store.on(["sel3d", "selTraces", "linkSelection", "editTarget"], () => this.renderChannels());
    store.on(["hidden3d"], () => this._refreshEyes());
    store.on(["bookmarks"], () => this.renderBookmarks());
    let pending = false;
    store.on(["time"], () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; this._markPart(); }); } });
    store.on(["downloads"], () => this._onDownloads());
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

    const head = [
      h("div", { class: "ds-head" }, h("b", {}, ds.label)),
      fold("about-ds", "About this dataset", h("p", { class: "task-text" }, ds.description), { cls: "plain" }),
    ];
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
    this._listEl = listEl;
    this._list = list;
    const detail = h("div", { id: "session-detail" });
    el.replaceChildren(...head, detail,
      h("div", { class: "list-head" }, h("div", { class: "section-title" }, `${list.length} sessions`)),
      search, h("div", { style: { height: "6px" } }), listEl);
    this._renderList(listEl, list);
    this._renderDetail();
  }

  _renderList(listEl, list) {
    const f = this.filter.trim().toLowerCase();
    const open = store.get("session");
    const items = list.filter((s) => !f || `${s.label} ${s.session_type} ${s.genotype} ${(s.areas || []).join(" ")}`.toLowerCase().includes(f));
    listEl.replaceChildren(...items.slice(0, 300).map((s) => {
      const isOpen = open && open.dataset === store.get("dataset") && open.id === s.id;
      const busy = downloadState(store.get("dataset"), s.id, "session");
      const badge = isOpen ? h("span", { class: "badge" }, "open")
        : busy && busy.status !== "error" ? h("span", { class: "badge busy" }, "downloading…")
          : s.cached ? h("span", { class: "badge" }, "on this computer") : null;
      return h("button", {
        class: `session-item ${this.selected === s.id ? "active" : ""}`,
        title: s.cached ? "Open" : "Download and open",
        onclick: () => {
          this.selected = s.id;
          this._loadPieces();
          this._renderList(listEl, list);
          this.openSession(store.get("dataset"), s.id);
        },
      },
      h("div", { class: "name" }, s.label, badge),
      h("div", { class: "meta" }, [s.genotype, `${s.n_probes} probes`, `${s.n_units} units`].filter(Boolean).join(" · ")),
      h("div", { class: "chips" }, (s.areas || []).slice(0, 14).map((a) => h("span", { class: "chip" }, a))));
    }));
    if (items.length > 300) listEl.append(h("div", { class: "muted" }, `…and ${items.length - 300} more. Use the filter.`));
  }

  async _loadPieces({ quiet = false } = {}) {
    const dsKey = store.get("dataset"), sid = this.selected;
    if (!quiet) { this.pieces = null; this._renderDetail(); }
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
    const open = store.get("session");
    const isOpen = open && open.dataset === dsKey && open.id === sid;
    const files = this._filesBody(dsKey, sid);
    if (!isOpen) {
      // chosen but not open yet (downloading): just its files
      const card = h("div", { class: "card" }, h("b", {}, s?.label ?? sid), files);
      el.replaceChildren(card);
      return;
    }
    const m = open.meta;
    const nGood = m.units.good ? m.units.good.filter(Boolean).length : null;
    const sub = [`${m.probes.length} probe${m.probes.length === 1 ? "" : "s"}`, `${fmtNum(m.units.ids.length)} neurons${nGood != null ? ` (${fmtNum(nGood)} good)` : ""}`, fmtTime(m.duration)].join(" · ");
    const task = taskInfo(dsKey, projectOf(m.label));
    const parts = sessionParts(m.epochs);
    const said = new Set(); // explain each kind of part once
    const explain = (name) => { const t = partInfo(name); if (!t || said.has(t)) return ""; said.add(t); return t; };
    const partsEl = h("div", { class: "parts" }, ...parts.slice(0, 60).map((p) => h("button", {
      class: "part", "data-start": p.start, "data-stop": p.stop, title: `Go to ${fmtTime(p.start)}`,
      onclick: () => this.seek(p.start + 0.01),
    },
    h("span", { class: "pt" }, `${fmtTime(p.start).replace(/\.\d+$/, "")}`),
    h("span", {}, h("div", { class: "pn" }, p.name.replaceAll("_", " ") + (p.n > 1 ? ` ×${p.n}` : "")), ((t) => (t ? h("div", { class: "pd" }, t) : ""))(explain(p.name))))));
    const planLine = h("span", { class: "plan-line" }, this._plan?.key === `${dsKey}/${sid}` ? this._plan.text : "");
    const planBtn = dsKey === "demo" ? "" : h("div", { class: "plan-row" },
      h("button", { class: "btn primary small", onclick: () => window.dispatchEvent(new Event("brainviz:plan")) }, "What to download…"), planLine);
    const card = h("div", { class: "open-card" },
      h("div", { class: "oc-title" }, m.label),
      h("div", { class: "oc-sub" }, sub),
      planBtn,
      m.description && m.description !== m.label && !/^data and metadata for an ecephys session$/i.test(m.description) ? h("div", { class: "oc-sub" }, m.description) : "",
      task ? fold("task", "What the mouse does", [h("div", { class: "task-title" }, task.title), h("p", { class: "task-text" }, task.text)], { open: true, note: task.title.length < 30 ? task.title : "" }) : "",
      parts.length ? fold("parts", "Parts of this session", partsEl, { open: true, note: `${parts.length}` }) : "",
      fold("files", "Files on this device", files, { note: this.pieces ? this._filesNote() : "" }),
    );
    const failed = (this.pieces || []).some((p) => downloadState(dsKey, sid, p.key)?.status === "error");
    if (failed) { const f = card.querySelector("details.fold:last-of-type"); if (f) f.open = true; }
    el.replaceChildren(card);
    this._markPart();
    if (dsKey !== "demo") this._refreshPlan(dsKey, sid);
  }

  // one-line summary of what is downloaded (refreshed at most every 3 s)
  async _refreshPlan(dsKey, sid) {
    const key = `${dsKey}/${sid}`;
    if (this._plan?.key === key && Date.now() - this._plan.at < 3000) return;
    if (this._planBusy) return;
    if (!(await supports("sessionSizes"))) return;
    this._planBusy = true;
    try {
      const sz = await api.sessionSizes(dsKey, sid);
      this._plan = { key, at: Date.now(), text: planSummary(sz) };
      const el = document.querySelector("#session-detail .plan-line");
      if (el) el.textContent = this._plan.text;
    } catch { /* not open */ } finally { this._planBusy = false; }
  }

  _filesNote() {
    const p = this.pieces || [];
    const ready = p.filter((x) => x.cached).length;
    return `${ready} of ${p.length} ready`;
  }

  // highlight the part of the session that is on screen now
  _markPart() {
    const t = store.get("time");
    for (const b of document.querySelectorAll("#session-detail .part")) b.classList.toggle("now", t >= +b.dataset.start && t < +b.dataset.stop);
  }

  _filesBody(dsKey, sid) {
    const body = h("div", { class: "files-body" });
    if (!this.pieces) { body.append(h("div", { class: "muted" }, "Loading files…")); return body; }
    const rows = this.pieces.map((p) => {
      const st = downloadState(dsKey, sid, p.key);
      let right;
      if (p.cached) right = h("span", { class: "badge" }, p.kind === "lfp" && p.note ? "streamed" : "ready");
      else if (p.kind === "spikes") right = h("span", { class: "size" }, p.note || "");
      else if (st && st.status !== "error") right = h("span", { class: "size" }, st.bytes ? fmtBytes(st.bytes) : "starting…");
      else {
        right = h("button", { class: "btn small", title: st?.error || "" }, st?.status === "error" ? "Retry" : "Download");
        right.addEventListener("click", () => this._get(dsKey, sid, [p.key]));
      }
      const failed = st?.status === "error" && st.error ? h("div", { class: "piece-error" }, `Failed: ${st.error}`) : null;
      return h("div", { class: "piece" },
        h("label", {}, p.label, p.note ? h("div", { class: "muted", style: { fontSize: "11px" } }, p.note) : null, failed), right);
    });
    const missingLfp = this.pieces.filter((p) => p.kind === "lfp" && !p.cached && !downloadState(dsKey, sid, p.key));
    body.append(
      ...rows,
      h("p", { class: "muted", style: { fontSize: "11px", margin: "8px 0" } },
        "Clicking a session downloads its session file (spikes, running, pupil, stimuli) and opens it. Each probe's LFP downloads the first time you look at it. You can also get files here ahead of time."),
      ...(missingLfp.length > 1
        ? [h("button", { class: "btn small", onclick: () => this._get(dsKey, sid, missingLfp.map((p) => p.key)) }, `Download LFP for all ${missingLfp.length} probes`)]
        : []));
    return body;
  }

  // choose which LFP (probes, time, channels) to keep on this device; website only
  async _appendLfpCard(el, dsKey, sid) {
    const open = store.get("session");
    const key = `${dsKey}/${sid}`;
    if (dsKey === "demo" || !(await supports("downloadLfp")) || !el.isConnected) return;
    if (open && `${open.dataset}/${open.id}` === key && !open.meta.probes.some((p) => p.lfp)) return; // nothing to keep: no LFP in this recording
    if (!open || `${open.dataset}/${open.id}` !== key) {
      if (!el.querySelector(".lfp-note")) el.append(h("p", { class: "muted small lfp-note" }, "Open this session to choose which LFP to keep on this device."));
      return;
    }
    if (this._lfpCard?.key !== key) {
      this._lfpCard = {
        key,
        el: lfpDownloadCard({
          ds: dsKey, sid, meta: open.meta,
          time: () => store.get("time"),
          isOutside: (i) => this.isOutside(i),
          traceChannels: () => selectedChannels(store.get("selTraces"), open.meta),
          onDone: () => this._loadPieces({ quiet: true }),
        }),
      };
    }
    if (el.isConnected && !el.contains(this._lfpCard.el)) el.append(this._lfpCard.el);
  }

  _get(dsKey, sid, keys) {
    for (const k of keys) {
      fetchPiece(dsKey, sid, k)
        .then(() => {
          const open = store.get("session");
          if (k !== "session" && open && open.dataset === dsKey && open.id === sid) this.openSession(dsKey, sid, { keepView: true });
        })
        .catch((e) => toast(`Download failed: ${e.message}`, "error"));
    }
  }

  // refresh what depends on download progress; reload lists when something finished
  _onDownloads() {
    const snap = store.get("downloads") || {};
    const doneNow = Object.entries(snap).filter(([, v]) => v.status === "done").map(([k]) => k);
    const fresh = doneNow.filter((k) => !this._seenDone?.has(k));
    this._seenDone = new Set(doneNow);
    if (fresh.length) {
      for (const k of fresh) this.sessions.delete(k.split("/")[0]);
      this.renderSessions(true).then(() => { if (this.selected) this._loadPieces(); });
      if ($("#tab-cache").classList.contains("active")) this.renderCache();
      return;
    }
    if (this._listEl && this._list) this._renderList(this._listEl, this._list);
    this._renderDetail();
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
          h("b", {}, dsKey === "atlas" ? "Brain meshes (atlas)"
            : (entries[0].label.includes(" · ") ? entries[0].label.split(" · ").slice(0, -1).join(" · ") : `${dsKey.replace("_", " ")} · ${sid}`)),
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
      linked ? "" : h("label", { class: "row", style: { marginTop: "6px" } }, "Clicks in 3D edit", target),
    ];
    if (linked) parts.push(this._selEditor("Both views", "sel3d", meta, true));
    else {
      parts.push(this._selEditor("3D view", "sel3d", meta));
      parts.push(this._selEditor("Traces", "selTraces", meta));
    }
    // keep the eye list (and which branches are open) when only the selection changes
    if (!this._vis || this._vis.meta !== meta) this._vis = { meta, el: this._visibilityCard(meta) };
    parts.push(this._vis.el);
    el.replaceChildren(...parts);
    this._refreshEyes();
  }

  // ------------------------------------------------ show / hide in 3D
  _visibilityCard(meta) {
    const ch = meta.channels, u = meta.units;
    const unitsOf = new Map();
    u.ids.forEach((id, k) => {
      const c = u.channel_ids[k];
      if (!unitsOf.has(c)) unitsOf.set(c, []);
      unitsOf.get(c).push(k);
    });
    const eye = (kind, ids, title) => {
      const b = h("button", { class: "eye", title, "data-kind": kind, "data-ids": JSON.stringify([].concat(ids)) }, "👁");
      b.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        const list = JSON.parse(b.dataset.ids);
        this.toggleHidden(kind, list, !b.classList.contains("off"));
      });
      return b;
    };
    const list = h("div", { class: "vis-list" });
    for (const p of meta.probes) {
      const idx = ch.ids.map((_, i) => i).filter((i) => ch.probe_ids[i] === p.id).sort((a, b) => ch.depth_index[b] - ch.depth_index[a]);
      const nU = idx.reduce((t, i) => t + (unitsOf.get(ch.ids[i])?.length || 0), 0);
      const det = h("details", {}, h("summary", {}, eye("probes", p.id, "Show / hide this probe"),
        h("span", { class: "name" }, h("b", {}, p.name), h("span", { class: "muted" }, ` · ${idx.length} channels · ${nU} neurons`))));
      det.addEventListener("toggle", () => {
        if (!det.open || det.dataset.built) return;
        det.dataset.built = "1";
        // contiguous runs of the same area, from the top of the probe down
        const groups = [];
        for (const i of idx) {
          const name = this.isOutside(i) ? "above the brain" : ch.areas[i] || "no area";
          const g = groups[groups.length - 1];
          if (g && g.name === name) g.idx.push(i); else groups.push({ name, idx: [i] });
        }
        for (const g of groups) {
          const ids = g.idx.map((i) => ch.ids[i]);
          const gu = ids.reduce((t, id) => t + (unitsOf.get(id)?.length || 0), 0);
          const range = g.idx.length > 1 ? `#${ch.depth_index[g.idx[0]]}–${ch.depth_index[g.idx[g.idx.length - 1]]}` : `#${ch.depth_index[g.idx[0]]}`;
          const gd = h("details", {}, h("summary", {}, eye("channels", ids, "Show / hide these channels"),
            h("span", { class: "name" }, g.name, h("span", { class: "muted" }, ` · ${range} · ${gu} neurons`))));
          gd.addEventListener("toggle", () => {
            if (!gd.open || gd.dataset.built) return;
            gd.dataset.built = "1";
            for (const i of g.idx) {
              const id = ch.ids[i];
              const us = unitsOf.get(id) || [];
              const label = h("span", { class: "name" }, `#${ch.depth_index[i]}`, h("span", { class: "muted" }, us.length ? ` · ${us.length} neuron${us.length === 1 ? "" : "s"}` : ""));
              if (!us.length) { gd.append(h("div", { class: "leaf" }, eye("channels", id, "Show / hide this channel"), label)); continue; }
              const cd = h("details", {}, h("summary", {}, eye("channels", id, "Show / hide this channel and its neurons"), label));
              for (const k of us) {
                cd.append(h("div", { class: "leaf" }, eye("units", u.ids[k], "Show / hide this neuron"),
                  h("span", { class: "name" }, `neuron ${u.ids[k]}`,
                    h("span", { class: "muted" }, ` · ${fmtNum(u.mean_rate[k])} spikes/s${u.good[k] ? "" : " · low quality"}`))));
              }
              gd.append(cd);
            }
            this._refreshEyes();
          });
          det.append(gd);
        }
        this._refreshEyes();
      });
      list.append(det);
    }
    const count = h("span", { class: "muted", "data-hidden-count": "" });
    const showAll = h("button", { class: "btn small ghost" }, "Show all");
    showAll.addEventListener("click", () => store.set({ hidden3d: { probes: [], channels: [], units: [] } }));
    return h("div", { class: "card" },
      h("div", { class: "row between" }, h("b", {}, "Show in 3D"), count),
      h("p", { class: "muted", style: { fontSize: "11px", margin: "4px 0 0" } },
        "Tap 👁 to hide or show a probe, an area, a channel or a single neuron. Channels above the brain are hidden unless you turn them on in Settings."),
      list, h("div", { class: "row", style: { marginTop: "6px" } }, showAll));
  }

  _refreshEyes() {
    const el = this._vis?.el;
    if (!el) return;
    const hd = store.get("hidden3d") || { probes: [], channels: [], units: [] };
    const sets = { probes: new Set(hd.probes), channels: new Set(hd.channels), units: new Set(hd.units) };
    for (const b of el.querySelectorAll(".eye")) {
      const ids = JSON.parse(b.dataset.ids);
      b.classList.toggle("off", ids.every((id) => sets[b.dataset.kind].has(id)));
    }
    const n = hd.probes.length + hd.channels.length + hd.units.length;
    const c = el.querySelector("[data-hidden-count]");
    if (c) c.textContent = n ? `${hd.probes.length ? `${hd.probes.length} probes, ` : ""}${hd.channels.length} channels, ${hd.units.length} neurons hidden` : "everything shown";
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
