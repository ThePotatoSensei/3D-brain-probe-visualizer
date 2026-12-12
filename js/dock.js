// The windows of the page (3D view, traces, timeline, stimulus, behaviour, Python) in
// a dock (dockview-core): drag a tab next to, above or into another window to put them
// side by side or as tabs; drag the splitters to resize; float a window to move it
// freely; maximise one to fill the page. The arrangement is kept in localStorage.

import { createDockview } from "dockview-core";
import { h } from "./util.js?v=f7913d66e1";

const KEY = "brainviz:layout:v2";
const narrow = () => window.innerWidth < 700;
// in the grid the timeline keeps a sensible height when other windows come and go
const TIMELINE_LIMITS = { minimumHeight: 90, maximumHeight: 360 };

export class Dock {
  // defs: id -> { title, element(): HTMLElement, onShow?(), place?(gridPanel) => addPanel options or null,
  //               float?: (box) => {x, y, width, height} }
  // parking: a hidden element where a closed window's content waits (so it stays in the page)
  constructor(host, defs, { parking = null, onOpen = () => {}, onClose = () => {} } = {}) {
    this.host = host; this.defs = defs; this.onOpen = onOpen; this.onClose = onClose; this.parking = parking;
    this.restoring = false;
    this.api = createDockview(host, {
      theme: { name: "brainviz", className: "dockview-theme-dark", gap: 3 },
      createComponent: (o) => this._content(o.name),
      createRightHeaderActionComponent: (group) => this._actions(group),
      floatingGroupBounds: { minimumWidthWithinViewport: 120, minimumHeightWithinViewport: 60 },
      noPanelsOverlay: "watermark",
      createWatermarkComponent: () => ({
        element: h("div", { class: "dock-empty" }, "All windows are closed. Open them again from Windows ▾ at the top."),
        init() {}, dispose() {},
      }),
    });
    this.api.onDidAddPanel((p) => { if (!this.restoring) this.onOpen(p.id); });
    this.api.onDidRemovePanel((p) => {
      // its content goes back to the page's hidden holder now (dockview lets go of it later)
      this._park(p.id);
      // no empty frames left behind
      queueMicrotask(() => {
        for (const g of this.api.groups) if (!g.panels.length && this.api.groups.length > 0) this.api.removeGroup(g);
      });
      if (!this.restoring) this.onClose(p.id);
    });
    // when a window leaves the grid its space would be shared out, making the timeline
    // tall; keep the timeline at the height it had and give the space to the others
    let tl = null;
    this.api.onWillMutateLayout?.(() => { tl = this._timelineHeight(); });
    this.api.onDidMutateLayout?.((e) => {
      if (!tl || e?.kind === "load") return;
      const before = tl;
      requestAnimationFrame(() => {
        const now = this._timelineHeight();
        if (now && now > before + 16) this.api.getPanel("timeline")?.group.api.setSize({ height: before });
      });
    });
    let timer = null;
    this.api.onDidLayoutChange(() => {
      clearTimeout(timer);
      timer = setTimeout(() => this.save(), 300);
    });
  }

  // the window's own element, moved into whatever frame dockview gives it
  _content(id) {
    const def = this.defs[id];
    const frame = h("div", { class: `dock-content dock-${id}` });
    let sub = null, el = null;
    return {
      element: frame,
      init: (params) => {
        if (!def) return;
        el = def.element();
        frame.append(el);
        requestAnimationFrame(() => def.onShow?.());
        // shown again after being behind another tab: draw it now
        sub = params?.api?.onDidVisibilityChange?.((e) => { if (e.isVisible) requestAnimationFrame(() => def.onShow?.()); });
      },
      dispose: () => {
        sub?.dispose?.();
        if (el && this.parking && frame.contains(el)) this.parking.append(el);
      },
    };
  }

  // buttons at the right of each group's tab bar: float / dock back, maximise
  _actions(group) {
    const el = h("div", { class: "dock-actions" });
    const btnFloat = h("button", { class: "dock-btn" });
    const btnMax = h("button", { class: "dock-btn" });
    const sync = () => {
      const floating = group.api.location.type === "floating";
      btnFloat.textContent = floating ? "⇲" : "⧉";
      btnFloat.title = floating ? "Put back in the page (or drag its tab where you want it)" : "Float: a free window you can move and resize";
      btnMax.hidden = floating;
      const max = !floating && group.api.isMaximized();
      btnMax.textContent = max ? "🗗" : "⛶";
      btnMax.title = max ? "Back to the arrangement" : "Fill the page with this window";
    };
    btnFloat.addEventListener("click", () => {
      if (group.api.location.type === "floating") this._dockBack(group);
      else {
        const r = group.element.getBoundingClientRect(), hr = this.host.getBoundingClientRect();
        this.api.addFloatingGroup(group, {
          x: Math.max(8, r.left - hr.left + 24), y: Math.max(8, r.top - hr.top + 24),
          width: Math.min(r.width, hr.width * 0.6), height: Math.min(r.height, hr.height * 0.6), dragHandle: "tabbar",
        });
      }
    });
    btnMax.addEventListener("click", () => {
      if (group.api.isMaximized()) group.api.exitMaximized(); else group.api.maximize();
      sync();
    });
    el.append(btnFloat, btnMax);
    const subs = [];
    return {
      element: el,
      init: (p) => {
        sync();
        subs.push(p.api.onDidLocationChange(sync));
        subs.push(this.api.onDidMaximizedGroupChange?.(sync));
      },
      dispose: () => subs.forEach((s) => s?.dispose?.()),
    };
  }

  // a floating group back into the page: next to the 3D view (or the traces), as a new column
  _dockBack(group) {
    const ref = ["traces", "view3d", "timeline"].map((id) => this.api.getPanel(id)).find((p) => p && p.group !== group && p.group.api.location.type === "grid");
    if (ref) group.api.moveTo({ group: ref.group, position: ref.id === "timeline" ? "top" : "right" });
    else group.api.moveTo({ position: "right" });
  }

  _timelineHeight() {
    const p = this.api.getPanel("timeline");
    if (!p || p.group.api.location.type !== "grid" || this.api.hasMaximizedGroup()) return null;
    return p.group.element.getBoundingClientRect().height || null;
  }

  _park(id) {
    const def = this.defs[id];
    if (!def || !this.parking || def.lazy) return;
    const el = def.element();
    if (el && !document.contains(el)) this.parking.append(el);
  }

  has(id) { return !!this.api.getPanel(id); }

  focus(id) { this.api.getPanel(id)?.api.setActive(); }

  toggle(id, on = !this.has(id)) { if (on) this.open(id); else this.close(id); }

  close(id) { const p = this.api.getPanel(id); if (p) p.api.close(); }

  // add a window in its usual place (or show it if it is already there)
  open(id) {
    if (this.has(id)) { this.focus(id); return; }
    const def = this.defs[id];
    const base = { id, component: id, title: def.title };
    const p = (pid) => { const x = this.api.getPanel(pid); return x && x.group.api.location.type === "grid" ? x : null; };
    if (id === "view3d") {
      const t = p("traces") || p("timeline");
      this.api.addPanel({ ...base, position: t ? { referencePanel: t, direction: t.id === "timeline" ? "above" : "left" } : undefined });
    } else if (id === "traces") {
      const v = p("view3d");
      if (v) this.api.addPanel({ ...base, position: { referencePanel: v, direction: narrow() ? "below" : "right" }, initialWidth: Math.round(this.host.clientWidth * 0.42) });
      else this.api.addPanel({ ...base, position: p("timeline") ? { referencePanel: p("timeline"), direction: "above" } : undefined });
    } else if (id === "timeline") {
      this.api.addPanel({ ...base, position: this.api.panels.length ? { direction: "below" } : undefined, initialHeight: narrow() ? 124 : 140, ...TIMELINE_LIMITS });
    } else if (def.place && def.place(p)) {
      this.api.addPanel({ ...base, ...def.place(p) });
    } else {
      // the small windows float over the 3D view by default
      const box = this._viewBox();
      // moved by the empty part of their tab bar; a tab dragged out docks the window elsewhere
      this.api.addPanel({ ...base, floating: { ...(def.float ? def.float(box) : { x: box.x + 12, y: box.y + 12, width: 260, height: 220 }), dragHandle: "tabbar" } });
    }
  }

  // where the 3D view is, inside the dock
  _viewBox() {
    const v = this.api.getPanel("view3d");
    const hr = this.host.getBoundingClientRect();
    if (v && v.group.api.location.type === "grid") {
      const r = v.group.element.getBoundingClientRect();
      return { x: r.left - hr.left, y: r.top - hr.top, w: r.width, h: r.height };
    }
    return { x: 0, y: 0, w: hr.width, h: hr.height };
  }

  // the standard arrangements: "side" (traces right of the 3D view) or "below"
  reset(kind = narrow() ? "below" : "side", keep = []) {
    this.restoring = true;
    const open = new Set(this.api.panels.map((p) => p.id));
    this.api.clear();
    const t0 = this.api.addPanel({ id: "view3d", component: "view3d", title: this.defs.view3d.title });
    this.api.addPanel({ id: "timeline", component: "timeline", title: this.defs.timeline.title, position: { direction: "below" }, initialHeight: narrow() ? 124 : 140, ...TIMELINE_LIMITS });
    this.api.addPanel({
      id: "traces", component: "traces", title: this.defs.traces.title,
      position: { referencePanel: t0, direction: kind === "below" ? "below" : "right" },
      ...(kind === "below" ? { initialHeight: Math.round(this.host.clientHeight * 0.4) } : { initialWidth: Math.round(this.host.clientWidth * 0.42) }),
    });
    this.restoring = false;
    for (const id of Object.keys(this.defs)) {
      if (["view3d", "traces", "timeline"].includes(id)) continue;
      if (open.has(id) || keep.includes(id)) this.open(id);
    }
    this.save();
  }

  // an arrangement saved with a preset; false if it cannot be used (the current one stays)
  load(json) {
    const before = this.api.toJSON();
    this.restoring = true;
    let ok = true;
    try { this.api.fromJSON(json); } catch (e) {
      console.warn("Could not use that window layout", e);
      ok = false;
      try { this.api.fromJSON(before); } catch { this.reset(); }
    }
    this.restoring = false;
    this.save();
    return ok;
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.api.toJSON())); } catch { /* private mode */ }
  }

  // the last arrangement, or the standard one; returns the open windows' ids
  restore(wanted = []) {
    let json = null;
    try { json = JSON.parse(localStorage.getItem(KEY)); } catch { json = null; }
    if (json) {
      this.restoring = true;
      try {
        this.api.fromJSON(json);
      } catch (e) {
        console.warn("Could not restore the window layout", e);
        json = null;
      }
      this.restoring = false;
    }
    if (!json) this.reset(undefined, wanted);
    return this.api.panels.map((p) => p.id);
  }

}
