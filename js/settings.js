// Settings drawer: every visual option, bound to store.settings.

import { countingAvailable, countingOff, setCountingOff } from "./analytics.js?v=f7913d66e1";
import { COLORMAP_NAMES } from "./colormaps.js?v=f7913d66e1";
import { DEFAULT_SETTINGS, store } from "./store.js?v=f7913d66e1";
import { $, h } from "./util.js?v=f7913d66e1";

const BANDS = [
  ["none", "No filter"], ["delta", "Delta 1–4 Hz"], ["theta", "Theta 6–10 Hz"], ["beta", "Beta 15–30 Hz"],
  ["gamma", "Gamma 30–80 Hz"], ["ripple", "Ripple 150–250 Hz"],
];

export class SettingsPanel {
  constructor({ getAreas, onPresetSave, onPresetLoad, onDiagnostics }) {
    this.onDiagnostics = onDiagnostics;
    this.getAreas = getAreas;
    this.onPresetSave = onPresetSave;
    this.onPresetLoad = onPresetLoad;
    this.el = $("#settings");
    this.body = $("#settings-body");
    const btn = $("#btn-settings");
    btn.addEventListener("click", () => this.toggle());
    $("#btn-settings-close").addEventListener("click", () => this.toggle(false));
    store.on(["settings"], () => { if (!this.el.hidden && !this._editing) this.render(); });
  }

  toggle(force) {
    const show = force ?? this.el.hidden;
    this.el.hidden = !show;
    $("#btn-settings").setAttribute("aria-expanded", String(show));
    if (show) this.render();
  }

  // --- field builders --------------------------------------------------
  _set(key, value) {
    this._editing = true;
    store.setting(key, value);
    this._editing = false;
  }

  range(key, label, min, max, step, fmt = (v) => v) {
    const s = store.get("settings");
    const out = h("span", {}, fmt(s[key]));
    const input = h("input", { type: "range", min, max, step, value: s[key] });
    input.addEventListener("input", () => { out.textContent = fmt(+input.value); this._set(key, +input.value); });
    return h("label", { class: "field" }, h("span", {}, label, out), input);
  }

  select(key, label, options) {
    const s = store.get("settings");
    const input = h("select", {}, options.map(([v, l]) => h("option", { value: v, selected: String(s[key]) === String(v) }, l)));
    input.addEventListener("change", () => {
      const raw = input.value;
      this._set(key, typeof s[key] === "number" ? +raw : raw);
      this.render();
    });
    return h("label", { class: "field inline" }, h("span", {}, label), input);
  }

  check(key, label) {
    const s = store.get("settings");
    const input = h("input", { type: "checkbox", checked: !!s[key] });
    input.addEventListener("change", () => { this._set(key, input.checked); this.render(); });
    return h("label", { class: "field inline" }, h("span", {}, label), input);
  }

  render() {
    const s = store.get("settings");
    const parts = [];

    parts.push(h("div", { class: "section-title" }, "Data"));
    parts.push(this.check("autoLfp", "Download LFP automatically when needed"));
    parts.push(h("p", { class: "muted", style: { fontSize: "11px", marginTop: "-2px" } },
      "A probe's LFP is fetched the first time its traces or LFP glow are shown. Allen LFP files are large."));

    parts.push(h("div", { class: "section-title" }, "3D brain"));
    parts.push(this.range("brainOpacity", "Brain opacity", 0, 0.6, 0.01, (v) => v.toFixed(2)));
    parts.push(this.check("showAreas", "Show brain areas"));
    if (s.showAreas) parts.push(this.range("areaOpacity", "Area opacity", 0, 0.8, 0.01, (v) => v.toFixed(2)));
    const areas = this.getAreas();
    if (s.showAreas && areas.length) {
      const grid = h("div", { class: "area-colors" });
      const hidden = new Set(s.hiddenAreas);
      for (const a of areas) {
        const vis = h("input", { type: "checkbox", checked: !hidden.has(a.acronym), title: "Show" });
        vis.addEventListener("change", () => {
          const set = new Set(store.get("settings").hiddenAreas);
          vis.checked ? set.delete(a.acronym) : set.add(a.acronym);
          this._set("hiddenAreas", [...set]);
        });
        const color = h("input", { type: "color", value: s.areaColors[a.acronym] || a.color, title: "Colour" });
        color.addEventListener("input", () => this._set("areaColors", { ...store.get("settings").areaColors, [a.acronym]: color.value }));
        grid.append(h("span", { title: a.name }, a.acronym), vis, color);
      }
      parts.push(h("div", { class: "field" }, h("span", {}, "Areas: show / colour"), grid));
    }
    parts.push(this.select("show", "Dots", [["both", "Channels and neurons"], ["channels", "Channels only"], ["units", "Neurons (units) only"]]));
    parts.push(this.range("dotSize", "Channel dot size", 0.3, 3, 0.05, (v) => `${v.toFixed(2)}×`));
    parts.push(this.range("unitSize", "Neuron dot size", 0.3, 3, 0.05, (v) => `${v.toFixed(2)}×`));
    parts.push(this.check("showProbes", "Show probe shafts and names"));
    parts.push(this.select("probeShape", "Probe shape", [["straight", "Straight (fitted line)"], ["registered", "As registered (can bend)"]]));
    parts.push(this.check("showOutside", "Show channels above the brain"));
    parts.push(this.check("showStimulus", "Show what was on the mouse's screen"));
    parts.push(this.check("showBehaviour", "Show the behaviour window (pupil, running, licks)"));
    parts.push(this.check("dimUnselected", "Dim channels outside the selection"));
    parts.push(this.select("clipAxis", "Cut the brain", [["none", "No cut"], ["lr", "Left / right (sagittal)"], ["ap", "Front / back (coronal)"], ["dv", "Top / bottom (horizontal)"]]));
    if (s.clipAxis !== "none") parts.push(this.range("clipPos", "Cut position", 0, 1, 0.005, (v) => `${Math.round(v * 100)}%`));

    parts.push(h("div", { class: "section-title" }, "Glow (activity in 3D)"));
    parts.push(this.select("glowMode", "Lights up by", [["spikes", "Spike rate (neurons firing)"], ["lfp", "LFP band power"]]));
    if (s.glowMode === "lfp") parts.push(this.select("glowBand", "LFP band", BANDS.filter(([v]) => v !== "none")));
    if (s.glowMode === "spikes") parts.push(this.range("glowSpread", "Spread around each neuron", 20, 200, 5, (v) => `${v} µm`));
    parts.push(this.check("glowBaseline", "Glow only above each channel's baseline"));
    parts.push(this.select("colormap", "Colour map", COLORMAP_NAMES.map((n) => [n, n])));
    parts.push(this.range("gain", "Brightness", 0.2, 5, 0.05, (v) => `${v.toFixed(2)}×`));
    parts.push(this.select("glowBin", "Time resolution", [[0.01, "10 ms"], [0.02, "20 ms"], [0.05, "50 ms"], [0.1, "100 ms"], [0.25, "250 ms"]]));
    parts.push(this.check("goodOnly", "Hide low-quality neurons"));
    parts.push(h("p", { class: "muted", style: { fontSize: "11px", marginTop: "-2px" } },
      "Allen quality thresholds: ISI violations < 0.5, presence ratio > 0.9, amplitude cutoff < 0.1."));

    parts.push(h("div", { class: "section-title" }, "Traces"));
    parts.push(this.range("traceWindow", "Window length", 0.25, 60, 0.25, (v) => `${v} s`));
    parts.push(this.select("traceBand", "LFP filter", BANDS));
    parts.push(this.range("maxLfpRows", "Max LFP rows", 1, 64, 1));
    parts.push(this.range("maxPopRows", "Max firing-rate rows", 0, 10, 1));
    parts.push(this.range("traceHeight", "Row height", 40, 160, 5, (v) => `${v} px`));
    const rows = h("div", { class: "field" }, h("span", {}, "Rows"));
    for (const [k, label] of [["lfp", "LFP"], ["channelSpikes", "Spikes under each LFP row"], ["spectro", "Spectrogram under each LFP row (first 6)"], ["ripples", "Mark ripples (150–250 Hz events)"], ["pop", "Population firing rate"], ["running", "Running speed"], ["pupil", "Pupil diameter"], ["stimulus", "Visual stimulation"], ["events", "Licks, rewards, image changes"]]) {
      const cb = h("input", { type: "checkbox", checked: s.rows[k] });
      cb.addEventListener("change", () => this._set("rows", { ...store.get("settings").rows, [k]: cb.checked }));
      rows.append(h("label", { class: "row" }, cb, label));
    }
    parts.push(rows);
    parts.push(this.select("scaleMode", "Y scale", [["auto", "Fit visible window"], ["locked", "Keep current"]]));
    parts.push(this.range("runThreshold", "Running threshold line", 0, 30, 0.5, (v) => `${v} cm/s`));

    parts.push(h("div", { class: "section-title" }, "Presets"));
    parts.push(h("div", { class: "row" },
      h("button", { class: "btn", onclick: () => this.onPresetSave() }, "Save preset"),
      h("button", { class: "btn", onclick: () => this.onPresetLoad() }, "Load preset"),
      h("button", { class: "btn ghost", onclick: () => { store.set({ settings: structuredClone(DEFAULT_SETTINGS) }); this.render(); } }, "Reset")));

    if (countingAvailable()) {
      parts.push(h("div", { class: "section-title" }, "Usage counting"));
      const box = h("input", { type: "checkbox", checked: countingOff() });
      box.addEventListener("change", () => setCountingOff(box.checked));
      parts.push(h("label", { class: "field inline" }, h("span", {}, "Don't count my visits on this device"), box));
      parts.push(h("p", { class: "muted", style: { fontSize: "11px", marginTop: "-2px" } },
        "The website counts visits anonymously (no cookies). Tick this on each browser or phone you use yourself."));
    }

    parts.push(h("div", { class: "section-title" }, "Something looks wrong?"));
    parts.push(h("p", { class: "muted", style: { fontSize: "11px", marginTop: "-2px" } },
      "Copies a short technical summary of the open session (probe positions, what data loaded, errors) that you can paste to whoever helps you. No personal data."));
    parts.push(h("button", { class: "btn", onclick: () => this.onDiagnostics?.() }, "Copy diagnostics"));

    this.body.replaceChildren(...parts);
  }
}
