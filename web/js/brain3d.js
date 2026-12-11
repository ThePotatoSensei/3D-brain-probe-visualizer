// Translucent 3D brain with probes, channels and units that glow with activity.
//
// Coordinates: CCF µm (AP, DV, LR) -> scene mm with x = right (LR), y = up
// (dorsal), z = posterior (AP). The brain centre sits near the origin.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { lut, PROBE_COLORS } from "./colormaps.js";

const CENTER = { ap: 6600, dv: 4000, lr: 5700 };

export function toScene(ap, dv, lr, out = new THREE.Vector3()) {
  return out.set((lr - CENTER.lr) / 1000, -(dv - CENTER.dv) / 1000, (ap - CENTER.ap) / 1000);
}

// ------------------------------------------------------------------ shaders
const SHELL_VERT = /* glsl */ `
  #include <clipping_planes_pars_vertex>
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mvPosition.xyz);
    gl_Position = projectionMatrix * mvPosition;
    #include <clipping_planes_vertex>
  }`;

const SHELL_FRAG = /* glsl */ `
  #include <clipping_planes_pars_fragment>
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uPower;
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    #include <clipping_planes_fragment>
    float facing = abs(dot(normalize(vNormal), normalize(vView)));
    float rim = pow(1.0 - facing, uPower);
    vec3 col = uColor * (0.45 + 0.75 * rim) + vec3(0.25) * rim * rim;
    float a = clamp(uOpacity * (0.25 + 2.2 * rim), 0.0, 0.95);
    gl_FragColor = vec4(col, a);
  }`;

const DOT_VERT = /* glsl */ `
  attribute vec3 color;
  attribute float size;
  attribute float alpha;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * uScale / max(0.1, -mvPosition.z);
    vColor = color;
    vAlpha = alpha;
    gl_Position = projectionMatrix * mvPosition;
  }`;

const DOT_FRAG = /* glsl */ `
  uniform float uSoft;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float core = smoothstep(1.0, 0.55, d);
    float halo = exp(-d * d * 3.5);
    float a = mix(core, halo, uSoft) * vAlpha;
    if (a < 0.003) discard;
    gl_FragColor = vec4(vColor, a);
  }`;

function shellMaterial(color, opacity, power = 2.2) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uOpacity: { value: opacity },
      uPower: { value: power },
    },
    vertexShader: SHELL_VERT,
    fragmentShader: SHELL_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    clipping: true,
  });
}

function dotMaterial({ additive, soft }) {
  return new THREE.ShaderMaterial({
    uniforms: { uScale: { value: 300 }, uSoft: { value: soft } },
    vertexShader: DOT_VERT,
    fragmentShader: DOT_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: !additive,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
}

function makeDots(n, material) {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute("size", new THREE.BufferAttribute(new Float32Array(n), 1));
  g.setAttribute("alpha", new THREE.BufferAttribute(new Float32Array(n), 1));
  const p = new THREE.Points(g, material);
  p.frustumCulled = false;
  return p;
}

function hash01(n) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function textSprite(text, color) {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  ctx.font = "600 44px system-ui, sans-serif";
  const w = Math.ceil(ctx.measureText(text).width) + 24;
  c.width = w; c.height = 64;
  ctx.font = "600 44px system-ui, sans-serif";
  ctx.fillStyle = color;
  ctx.shadowColor = "#000"; ctx.shadowBlur = 8;
  ctx.fillText(text, 12, 48);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set(0.32 * (w / 64), 0.32, 1);
  s.renderOrder = 10;
  return s;
}

// ------------------------------------------------------------------ view
export class Brain3D {
  constructor(container, { onPick, onHover } = {}) {
    this.container = container;
    this.onPick = onPick;
    this.onHover = onHover;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.localClippingEnabled = true;
    container.prepend(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.05, 200);
    this.camera.position.set(9, 7, 11);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    this.meshGroup = new THREE.Group();
    this.probeGroup = new THREE.Group();
    this.scene.add(this.meshGroup, this.probeGroup);
    this.clipPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
    this.brainBox = new THREE.Box3(new THREE.Vector3(-5.7, -4, -6.6), new THREE.Vector3(5.7, 4, 6.6));

    this.chBase = this.chGlow = this.uBase = this.uGlow = null;
    this.meta = null;
    this.activity = null;
    this.settings = null;
    this.selected = null; // Set of channel ids selected for the 3D view
    this._raycaster = new THREE.Raycaster();
    this._pointer = new THREE.Vector2();
    this._tween = null;

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this._bindPointer();
    this.renderer.setAnimationLoop(() => this._frame());
  }

  resize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const scale = (h * this.renderer.getPixelRatio()) / (2 * Math.tan((this.camera.fov * Math.PI) / 360));
    for (const p of [this.chBase, this.chGlow, this.uBase, this.uGlow]) {
      if (p) p.material.uniforms.uScale.value = scale;
    }
    this._scale = scale;
  }

  // -------------------------------------------------------------- meshes
  setMeshes(meshes, decode) {
    for (const m of this.meshGroup.children) { m.geometry.dispose(); m.material.dispose(); }
    this.meshGroup.clear();
    const box = new THREE.Box3();
    for (const m of meshes) {
      const v = decode(m.vertices), f = decode(m.faces);
      const pos = new Float32Array(v.length);
      for (let i = 0; i < v.length; i += 3) {
        pos[i] = (v[i + 2] - CENTER.lr) / 1000;
        pos[i + 1] = -(v[i + 1] - CENTER.dv) / 1000;
        pos[i + 2] = (v[i] - CENTER.ap) / 1000;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      g.setIndex(new THREE.BufferAttribute(f, 1));
      g.computeVertexNormals();
      const isRoot = m.acronym === "root";
      const color = isRoot ? "#9fb4cc" : `rgb(${m.color.join(",")})`;
      const mesh = new THREE.Mesh(g, shellMaterial(color, 0.1, isRoot ? 2.0 : 1.6));
      mesh.userData = { acronym: m.acronym, name: m.name, defaultColor: `#${new THREE.Color(color).getHexString()}` };
      mesh.renderOrder = isRoot ? 2 : 1;
      this.meshGroup.add(mesh);
      if (isRoot) { g.computeBoundingBox(); box.copy(g.boundingBox); }
    }
    if (!box.isEmpty()) this.brainBox.copy(box);
    this.applySettings(this.settings);
  }

  areaMeshes() {
    return this.meshGroup.children.filter((m) => m.userData.acronym !== "root")
      .map((m) => ({ acronym: m.userData.acronym, name: m.userData.name, color: m.userData.defaultColor }));
  }

  // -------------------------------------------------------------- session
  setSession(meta) {
    this.meta = meta;
    this.activity = null;
    for (const p of [this.chBase, this.chGlow, this.uBase, this.uGlow]) {
      if (p) { this.scene.remove(p); p.geometry.dispose(); p.material.dispose(); }
    }
    for (const o of this.probeGroup.children) { o.geometry?.dispose(); o.material?.dispose(); }
    this.probeGroup.clear();
    if (!meta) return;

    const ch = meta.channels, n = ch.ids.length;
    this.chIndex = new Map(ch.ids.map((id, i) => [id, i]));
    this.chPos = new Float32Array(n * 3);
    this.chValid = new Uint8Array(n);
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      if (ch.ap[i] == null || ch.dv[i] == null || ch.lr[i] == null) continue;
      toScene(ch.ap[i], ch.dv[i], ch.lr[i], v);
      this.chPos.set([v.x, v.y, v.z], i * 3);
      this.chValid[i] = 1;
    }
    this.probeColor = new Map(meta.probes.map((p, i) => [p.id, PROBE_COLORS[i % PROBE_COLORS.length]]));
    // dense probes (384 sites, ~20 µm apart) get smaller dots so they stay readable
    const perProbe = n / Math.max(1, meta.probes.length);
    this.density = Math.min(1, Math.max(0.45, Math.sqrt(100 / Math.max(1, perProbe))));
    // resting dot colour: grey tinted with the probe colour
    this.chRest = new Float32Array(n * 3);
    const pc = new THREE.Color();
    for (let i = 0; i < n; i++) {
      pc.set(this.probeColor.get(ch.probe_ids[i]) || "#888888");
      this.chRest.set([0.55 + 0.35 * pc.r, 0.55 + 0.35 * pc.g, 0.55 + 0.35 * pc.b], i * 3);
    }

    this.chBase = makeDots(n, dotMaterial({ additive: false, soft: 0.0 }));
    this.chGlow = makeDots(n, dotMaterial({ additive: true, soft: 1.0 }));
    this.chBase.geometry.attributes.position.array.set(this.chPos);
    this.chGlow.geometry.attributes.position.array.set(this.chPos);
    this.chBase.renderOrder = 5; this.chGlow.renderOrder = 6;

    // units sit around their peak channel, spread a little so they do not overlap
    const u = meta.units, nu = u.ids.length;
    this.uPos = new Float32Array(nu * 3);
    this.uValid = new Uint8Array(nu);
    for (let k = 0; k < nu; k++) {
      const i = this.chIndex.get(u.channel_ids[k]);
      if (i === undefined || !this.chValid[i]) continue;
      // a Neuropixels shank is 70 µm wide: keep neurons within ~15–40 µm of their channel
      const ang = hash01(u.ids[k]) * Math.PI * 2, r = 0.015 + 0.025 * hash01(u.ids[k] * 7 + 3);
      this.uPos[k * 3] = this.chPos[i * 3] + Math.cos(ang) * r;
      this.uPos[k * 3 + 1] = this.chPos[i * 3 + 1] + (hash01(u.ids[k] * 13) - 0.5) * 0.015;
      this.uPos[k * 3 + 2] = this.chPos[i * 3 + 2] + Math.sin(ang) * r;
      this.uValid[k] = 1;
    }
    this.uBase = makeDots(nu, dotMaterial({ additive: false, soft: 0.0 }));
    this.uGlow = makeDots(nu, dotMaterial({ additive: true, soft: 1.0 }));
    this.uBase.geometry.attributes.position.array.set(this.uPos);
    this.uGlow.geometry.attributes.position.array.set(this.uPos);
    this.uBase.renderOrder = 5; this.uGlow.renderOrder = 7;
    this.scene.add(this.chBase, this.chGlow, this.uBase, this.uGlow);
    for (const p of [this.chBase, this.chGlow, this.uBase, this.uGlow]) {
      p.geometry.attributes.position.needsUpdate = true;
      p.material.uniforms.uScale.value = this._scale;
    }

    // probe shafts + labels
    this.probeAxes = new Map();
    for (const p of meta.probes) {
      const idx = [];
      for (let i = 0; i < n; i++) if (ch.probe_ids[i] === p.id && this.chValid[i]) idx.push(i);
      if (idx.length < 2) continue;
      // follow the real track: channels from tip to top, averaged in small groups
      // (positions come from histology, so tracks are slightly bent)
      idx.sort((a, b) => (ch.depth_index[a] - ch.depth_index[b]) || (this.chPos[a * 3 + 1] - this.chPos[b * 3 + 1]));
      const group = Math.max(3, Math.round(idx.length / 20));
      const pts = [];
      for (let g = 0; g < idx.length; g += group) {
        const c = new THREE.Vector3();
        const part = idx.slice(g, g + group);
        for (const i of part) c.add(new THREE.Vector3().fromArray(this.chPos, i * 3));
        pts.push(c.multiplyScalar(1 / part.length));
      }
      if (pts.length < 2) pts.push(new THREE.Vector3().fromArray(this.chPos, idx[idx.length - 1] * 3));
      const last = pts[pts.length - 1], first = pts[0];
      const dir = last.clone().sub(pts[Math.max(0, pts.length - 4)]).normalize(); // direction near the top
      const tipDir = pts[Math.min(pts.length - 1, 3)].clone().sub(first).normalize();
      const top = last.clone().addScaledVector(dir, 0.6);
      const tip = first.clone().addScaledVector(tipDir, -0.06);
      const track = pts.length > 2 ? new THREE.CatmullRomCurve3(pts).getPoints(Math.min(200, pts.length * 6)) : pts;
      const color = this.probeColor.get(p.id);
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([tip, ...track, top]),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.7 }),
      );
      const label = textSprite(p.name, color);
      label.position.copy(top).addScaledVector(dir, 0.18);
      this.probeGroup.add(line, label);
      this.probeAxes.set(p.id, { tip, top, dir });
    }
    this.setView("iso", false);
    this.applySettings(this.settings);
  }

  setSelection(channelIds) {
    this.selected = channelIds ? new Set(channelIds) : null;
    this.dirty = true;
  }

  setTraceChannels(ids) {
    this.traceSet = new Set(ids || []);
    this.dirty = true;
  }

  setActivity(act) {
    this.activity = act;
    this.dirty = true;
  }

  setTime(t) {
    if (t !== this.time) { this.time = t; this.dirty = true; }
  }

  // -------------------------------------------------------------- settings
  applySettings(s) {
    if (!s) return;
    this.settings = s;
    const hidden = new Set(s.hiddenAreas || []);
    for (const m of this.meshGroup.children) {
      const acr = m.userData.acronym;
      const isRoot = acr === "root";
      m.visible = isRoot ? s.brainOpacity > 0.001 : s.showAreas && !hidden.has(acr);
      m.material.uniforms.uOpacity.value = isRoot ? s.brainOpacity : s.areaOpacity;
      if (!isRoot) m.material.uniforms.uColor.value.set(s.areaColors?.[acr] || m.userData.defaultColor);
      m.material.clippingPlanes = s.clipAxis === "none" ? [] : [this.clipPlane];
    }
    this._updateClip();
    this.probeGroup.visible = s.showProbes;
    if (this.chBase) {
      const showCh = s.show !== "units", showU = s.show !== "channels";
      this.chBase.visible = this.chGlow.visible = showCh;
      this.uBase.visible = this.uGlow.visible = showU;
    }
    this.dirty = true;
  }

  _updateClip() {
    const s = this.settings;
    if (!s || s.clipAxis === "none") return;
    const b = this.brainBox;
    const axis = { lr: "x", dv: "y", ap: "z" }[s.clipAxis];
    const pos = b.min[axis] + (b.max[axis] - b.min[axis]) * s.clipPos;
    const normal = new THREE.Vector3();
    normal[axis] = -1;
    this.clipPlane.set(normal, pos);
  }

  // -------------------------------------------------------------- camera
  setView(kind, animate = true) {
    const target = new THREE.Vector3();
    if (this.probeAxes && this.probeAxes.size) {
      for (const a of this.probeAxes.values()) target.add(a.tip).add(a.top);
      target.multiplyScalar(1 / (2 * this.probeAxes.size));
      target.lerp(new THREE.Vector3(0, 0, 0), 0.35);
    }
    // distance that fits the whole brain in view
    const size = this.brainBox.getSize(new THREE.Vector3());
    const fit = (Math.max(size.x, size.z, size.y * 1.4) / 2) / Math.tan((this.camera.fov * Math.PI) / 360);
    const d = fit * (this.camera.aspect < 1 ? 1.6 / this.camera.aspect : 1.25);
    if (kind !== "probe" && kind !== "iso") this.brainBox.getCenter(target);
    let pos, up = new THREE.Vector3(0, 1, 0);
    if (kind === "top") { pos = target.clone().add(new THREE.Vector3(0, d, 0.001)); up = new THREE.Vector3(0, 0, -1); }
    else if (kind === "side") pos = target.clone().add(new THREE.Vector3(d, 0, 0));
    else if (kind === "front") pos = target.clone().add(new THREE.Vector3(0, 0, -d));
    else if (kind === "probe" && this.probeAxes?.size) {
      const sel = this.selected && this.meta ? this.meta.channels.probe_ids[this.chIndex.get([...this.selected][0])] : null;
      const a = this.probeAxes.get(sel) || this.probeAxes.values().next().value;
      target.copy(a.tip).lerp(a.top, 0.4);
      pos = a.top.clone().addScaledVector(a.dir, 3.5).add(new THREE.Vector3(0.6, 0, 0.6));
    } else pos = target.clone().add(new THREE.Vector3(0.55, 0.45, 0.7).normalize().multiplyScalar(d * 0.6));
    if (!animate) {
      this.camera.position.copy(pos); this.camera.up.copy(up); this.controls.target.copy(target); this.controls.update();
      return;
    }
    this._tween = {
      t0: performance.now(), dur: 650,
      fromPos: this.camera.position.clone(), toPos: pos,
      fromTarget: this.controls.target.clone(), toTarget: target,
      fromUp: this.camera.up.clone(), toUp: up,
    };
  }

  cameraState() {
    return { position: this.camera.position.toArray(), target: this.controls.target.toArray(), up: this.camera.up.toArray() };
  }

  setCameraState(c) {
    if (!c) return;
    this.camera.position.fromArray(c.position);
    this.controls.target.fromArray(c.target);
    if (c.up) this.camera.up.fromArray(c.up);
    this.controls.update();
  }

  // -------------------------------------------------------------- frame
  _frame() {
    if (this._tween) {
      const tw = this._tween;
      let k = Math.min(1, (performance.now() - tw.t0) / tw.dur);
      k = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
      this.camera.position.lerpVectors(tw.fromPos, tw.toPos, k);
      this.controls.target.lerpVectors(tw.fromTarget, tw.toTarget, k);
      this.camera.up.lerpVectors(tw.fromUp, tw.toUp, k).normalize();
      if (k >= 1) this._tween = null;
    }
    this.controls.update();
    if (this.dirty) { this._updateDots(); this.dirty = false; }
    this.renderer.render(this.scene, this.camera);
  }

  // value of a [rows, bins] activity matrix at the current time
  _column(mat, nRows) {
    const a = this.activity;
    if (!a || !mat) return null;
    const nb = mat.length / nRows;
    const j = Math.floor((this.time - a.t0) / a.bin);
    if (j < 0 || j >= nb) return null;
    return { mat, nb, j };
  }

  _updateDots() {
    const s = this.settings, meta = this.meta;
    if (!s || !meta || !this.chBase) return;
    const L = lut(s.colormap);
    const dot = 0.075 * s.dotSize * (this.density || 1);
    const n = meta.channels.ids.length;
    const sel = this.selected;
    const a = this.activity;
    const ref = a ? Math.max(1e-9, a.ref) : 1;

    // channels
    const cb = this.chBase.geometry.attributes, cg = this.chGlow.geometry.attributes;
    const col = a ? this._column(a.channel, n) : null;
    for (let i = 0; i < n; i++) {
      const valid = this.chValid[i];
      const isSel = !sel || sel.has(meta.channels.ids[i]);
      const dim = s.dimUnselected && !isSel;
      const base = dim ? 0.3 : 0.75;
      cb.color.array[i * 3] = this.chRest[i * 3] * base;
      cb.color.array[i * 3 + 1] = this.chRest[i * 3 + 1] * base;
      cb.color.array[i * 3 + 2] = this.chRest[i * 3 + 2] * base;
      cb.size.array[i] = dot * (dim ? 0.7 : 1);
      cb.alpha.array[i] = valid ? (dim ? 0.25 : 0.85) : 0;
      let x = 0;
      if (col) {
        const val = col.mat[i * col.nb + col.j];
        x = Number.isFinite(val) ? Math.min(1, Math.max(0, (val / ref) * s.gain)) : 0;
      }
      if (dim) x *= 0.12;
      const li = Math.round(x * 255) * 3;
      cg.color.array[i * 3] = L[li]; cg.color.array[i * 3 + 1] = L[li + 1]; cg.color.array[i * 3 + 2] = L[li + 2];
      cg.size.array[i] = dot * (1.2 + 3.2 * x);
      cg.alpha.array[i] = valid && x > 0.02 ? 0.2 + 0.7 * x : 0;
      if (this.traceSet?.has(meta.channels.ids[i]) && valid) {
        // channels shown in the trace panel: white, larger resting dot
        cb.color.array[i * 3] = cb.color.array[i * 3 + 1] = cb.color.array[i * 3 + 2] = 1;
        cb.size.array[i] = dot * 2.1;
        cb.alpha.array[i] = 1;
      }
    }
    for (const k of ["color", "size", "alpha"]) { cb[k].needsUpdate = true; cg[k].needsUpdate = true; }

    // units
    const u = meta.units, nu = u.ids.length;
    const ub = this.uBase.geometry.attributes, ug = this.uGlow.geometry.attributes;
    const ucol = a ? this._column(a.units, nu) : null;
    const uref = a ? Math.max(1e-9, a.unitRef) : 1;
    const usize = 0.06 * s.unitSize;
    for (let k = 0; k < nu; k++) {
      const hidden = !this.uValid[k] || (s.goodOnly && !u.good[k]);
      const isSel = !sel || sel.has(u.channel_ids[k]);
      const dim = s.dimUnselected && !isSel;
      ub.color.array.set(dim ? [0.25, 0.27, 0.3] : [0.62, 0.66, 0.72], k * 3);
      ub.size.array[k] = usize * (dim ? 0.7 : 1);
      ub.alpha.array[k] = hidden ? 0 : dim ? 0.2 : 0.75;
      let x = 0;
      if (ucol) {
        const val = ucol.mat[k * ucol.nb + ucol.j];
        x = Number.isFinite(val) ? Math.min(1, Math.max(0, (val / uref) * s.gain)) : 0;
      }
      if (dim) x *= 0.12;
      const li = Math.round(x * 255) * 3;
      ug.color.array.set([L[li], L[li + 1], L[li + 2]], k * 3);
      ug.size.array[k] = usize * (1.2 + 3 * x);
      ug.alpha.array[k] = !hidden && x > 0.02 ? 0.2 + 0.7 * x : 0;
    }
    for (const k of ["color", "size", "alpha"]) { ub[k].needsUpdate = true; ug[k].needsUpdate = true; }
  }

  // -------------------------------------------------------------- picking
  _bindPointer() {
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    el.addEventListener("pointerup", (e) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]);
      down = null;
      if (moved > 4) return;
      const hit = this._pick(e);
      if (hit && this.onPick) this.onPick(hit, e);
    });
    let pending = false;
    el.addEventListener("pointermove", (e) => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        this.onHover?.(this._pick(e), e);
      });
    });
    el.addEventListener("pointerleave", () => this.onHover?.(null));
  }

  _pick(e) {
    if (!this.meta || !this.chBase) return null;
    const r = this.renderer.domElement.getBoundingClientRect();
    this._pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this._raycaster.setFromCamera(this._pointer, this.camera);
    this._raycaster.params.Points.threshold = 0.035 * this.settings.dotSize;
    const targets = [];
    if (this.chBase.visible) targets.push(this.chBase);
    if (this.uBase.visible) targets.push(this.uBase);
    const hits = this._raycaster.intersectObjects(targets, false)
      .filter((h) => (h.object === this.chBase ? this.chValid[h.index] : this.uBase.geometry.attributes.alpha.array[h.index] > 0));
    if (!hits.length) return null;
    // nearest to the ray, not to the camera: dots are small and packed along the shaft
    hits.sort((a, b) => a.distanceToRay - b.distanceToRay);
    const h = hits[0];
    if (h.object === this.chBase) return { kind: "channel", index: h.index, id: this.meta.channels.ids[h.index] };
    return { kind: "unit", index: h.index, id: this.meta.units.ids[h.index], channelId: this.meta.units.channel_ids[h.index] };
  }

  // value at the cursor, for the tooltip
  valueAt(kind, index) {
    const a = this.activity;
    if (!a) return null;
    const m = kind === "channel" ? a.channel : a.units;
    const nRows = kind === "channel" ? this.meta.channels.ids.length : this.meta.units.ids.length;
    const c = this._column(m, nRows);
    return c ? c.mat[index * c.nb + c.j] : null;
  }
}
