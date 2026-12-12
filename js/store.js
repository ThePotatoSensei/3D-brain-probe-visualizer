// Shared state for every view. Views subscribe to keys and redraw when they change.
// The time cursor, channel selections, bookmarks and all settings live here, so the
// 3D brain, the traces and the timeline always agree.

export const DEFAULT_SETTINGS = {
  // 3D brain
  brainOpacity: 0.10,
  showAreas: true,
  areaOpacity: 0.22,
  areaColors: {},        // acronym -> "#rrggbb" overrides
  hiddenAreas: [],       // acronyms not drawn as shells
  show: "both",          // "channels" | "units" | "both"
  dotSize: 1.0,
  unitSize: 0.8,
  showProbes: true,
  probeShape: "straight", // "straight" | "registered"
  showOutside: false,    // channels above the brain surface
  showStimulus: true,    // small screen with what the mouse saw
  showBehaviour: true,   // eye with pupil size, running, licks
  dimUnselected: true,
  clipAxis: "none",      // "none" | "lr" | "ap" | "dv"
  clipPos: 0.5,
  // glow
  glowMode: "spikes",    // "spikes" | "lfp"
  glowBand: "ripple",
  colormap: "inferno",
  gain: 1.0,
  glowBin: 0.02,
  glowSpread: 60,
  glowBaseline: true,    // show change from each channel's own resting level
  goodOnly: true,
  // data
  autoLfp: true,         // download a probe's LFP the first time it is needed
  // traces
  traceWindow: 2.0,
  traceBand: "none",
  maxLfpRows: 6,
  maxPopRows: 3,
  rows: { lfp: true, channelSpikes: true, spectro: false, ripples: true, pop: true, running: true, pupil: true, stimulus: true, events: true },
  scaleMode: "auto",     // "auto" (fit visible window) | "locked"
  runThreshold: 5,
  traceHeight: 70,
};

export const DEFAULT_SELECTION = { mode: "all", probe: null, area: null, channel: null, custom: [] };

class Store {
  constructor() {
    this.state = {
      datasets: [],
      dataset: "demo",
      session: null,          // {dataset, id, meta, overview}
      time: 0,
      playing: false,
      speed: 1,
      jumpKind: "stimulus_onsets",
      sel3d: { ...DEFAULT_SELECTION },
      selTraces: { ...DEFAULT_SELECTION },
      linkSelection: true,
      hidden3d: { probes: [], channels: [], units: [] }, // not drawn in 3D (per session)
      editTarget: "both",     // which selection clicks in 3D edit: "both" | "3d" | "traces"
      bookmarks: [],
      settings: structuredClone(DEFAULT_SETTINGS),
      glowRange: null,        // {max, label}
      downloads: {},          // "ds/session/piece" -> {status, bytes, error}
    };
    this.listeners = new Map();
  }

  get(key) { return this.state[key]; }

  set(patch) {
    const changed = [];
    for (const [k, v] of Object.entries(patch)) {
      if (this.state[k] !== v) {
        this.state[k] = v;
        changed.push(k);
      }
    }
    if (changed.length) this.emit(changed);
  }

  setting(key, value) {
    this.set({ settings: { ...this.state.settings, [key]: value } });
  }

  emit(keys) {
    const fired = new Set();
    for (const k of keys) {
      for (const fn of this.listeners.get(k) || []) {
        if (!fired.has(fn)) { fired.add(fn); fn(this.state, keys); }
      }
    }
  }

  on(keys, fn) {
    for (const k of [].concat(keys)) {
      if (!this.listeners.has(k)) this.listeners.set(k, new Set());
      this.listeners.get(k).add(fn);
    }
    return () => { for (const k of [].concat(keys)) this.listeners.get(k)?.delete(fn); };
  }
}

export const store = new Store();

// ---------------------------------------------------------------- persistence
// Browser storage can be unavailable (private mode, sandboxed previews), so every
// access is guarded and the page works without it.
export const storage = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(`brainviz:${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`brainviz:${key}`, JSON.stringify(value)); } catch { /* ignore */ }
  },
};

// ---------------------------------------------------------------- selections
// Resolve a selection to the list of channel ids it covers.
export function selectedChannels(sel, meta) {
  if (!meta) return [];
  const ch = meta.channels;
  const ids = ch.ids;
  switch (sel.mode) {
    case "probe": return ids.filter((_, i) => ch.probe_ids[i] === sel.probe);
    case "area": return ids.filter((_, i) => ch.areas[i] === sel.area);
    case "channel": return sel.channel != null ? [sel.channel] : [];
    case "custom": return sel.custom.slice();
    default: return ids.slice();
  }
}

export function describeSelection(sel, meta) {
  if (!meta) return "";
  const n = selectedChannels(sel, meta).length;
  switch (sel.mode) {
    case "probe": return `${meta.probes.find((p) => p.id === sel.probe)?.name ?? "probe"} · ${n} channels`;
    case "area": return `${sel.area} · ${n} channels`;
    case "channel": return `channel ${sel.channel}`;
    case "custom": return `custom · ${n} channels`;
    default: return `all · ${n} channels`;
  }
}
