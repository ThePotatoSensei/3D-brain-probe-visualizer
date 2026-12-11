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

export function fromScene(v) {
  return { ap: Math.round(v.z * 1000 + CENTER.ap), dv: Math.round(-v.y * 1000 + CENTER.dv), lr: Math.round(v.x * 1000 + CENTER.lr) };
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

// Is a point inside the brain surface? Vertical rays up and down, counting how
// often they cross the surface (odd = inside). Triangles are bucketed on a
// left-right × front-back grid so each test only looks at a few of them.
function insideTester(pos, faces) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    x0 = Math.min(x0, pos[i]); x1 = Math.max(x1, pos[i]);
    z0 = Math.min(z0, pos[i + 2]); z1 = Math.max(z1, pos[i + 2]);
  }
  const G = 128, sx = (x1 - x0) / G || 1, sz = (z1 - z0) / G || 1;
  const cells = Array.from({ length: G * G }, () => []);
  const cl = (v) => Math.max(0, Math.min(G - 1, v));
  for (let t = 0; t < faces.length; t += 3) {
    const a = faces[t] * 3, b = faces[t + 1] * 3, c = faces[t + 2] * 3;
    const ix0 = cl(Math.floor((Math.min(pos[a], pos[b], pos[c]) - x0) / sx)), ix1 = cl(Math.floor((Math.max(pos[a], pos[b], pos[c]) - x0) / sx));
    const iz0 = cl(Math.floor((Math.min(pos[a + 2], pos[b + 2], pos[c + 2]) - z0) / sz)), iz1 = cl(Math.floor((Math.max(pos[a + 2], pos[b + 2], pos[c + 2]) - z0) / sz));
    for (let ix = ix0; ix <= ix1; ix++) for (let iz = iz0; iz <= iz1; iz++) cells[ix * G + iz].push(t);
  }
  return (x, y, z) => {
    if (x < x0 || x > x1 || z < z0 || z > z1) return false;
    const list = cells[cl(Math.floor((x - x0) / sx)) * G + cl(Math.floor((z - z0) / sz))];
    let up = 0, down = 0;
    for (const t of list) {
      const a = faces[t] * 3, b = faces[t + 1] * 3, c = faces[t + 2] * 3;
      const ax = pos[a], az = pos[a + 2], bx = pos[b], bz = pos[b + 2], cx = pos[c], cz = pos[c + 2];
      const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(d) < 1e-12) continue;
      const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
      const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
      const l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      if (l1 * pos[a + 1] + l2 * pos[b + 1] + l3 * pos[c + 1] > y) up++; else down++;
    }
    return (up & 1) === 1 || (down & 1) === 1; // a small hole in the surface: count as inside
  };
}

// shortest distance between segments p1-q1 and p2-q2
function segmentDistance(p1, q1, p2, q2) { return segmentClosest(p1, q1, p2, q2).d; }

// closest points of two segments: {d, a, b}
function segmentClosest(p1, q1, p2, q2) {
  const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2);
  const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
  let s = 0, t = 0;
  if (a < 1e-12 && e < 1e-12) return { d: r.length(), a: p1.clone(), b: p2.clone() };
  if (a < 1e-12) t = Math.min(1, Math.max(0, f / e));
  else {
    const c = d1.dot(r);
    if (e < 1e-12) s = Math.min(1, Math.max(0, -c / a));
    else {
      const b = d1.dot(d2), den = a * e - b * b;
      s = den > 1e-12 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); } else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }
  const ca = p1.clone().addScaledVector(d1, s), cb = p2.clone().addScaledVector(d2, t);
  return { d: ca.clone().sub(cb).length(), a: ca, b: cb };
}

// straight line through a probe's channels: position = a + b·v (least squares per axis)
function fitLine(vs, pts) {
  const n = vs.length;
  let mv = 0; for (const v of vs) mv += v; mv /= n;
  const m = [0, 0, 0];
  for (const p of pts) { m[0] += p[0]; m[1] += p[1]; m[2] += p[2]; }
  m[0] /= n; m[1] /= n; m[2] /= n;
  let svv = 0; const sv = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const dv = vs[i] - mv;
    svv += dv * dv;
    for (let k = 0; k < 3; k++) sv[k] += dv * (pts[i][k] - m[k]);
  }
  const b = sv.map((x) => (svv > 0 ? x / svv : 0));
  return (v) => [m[0] + b[0] * (v - mv), m[1] + b[1] * (v - mv), m[2] + b[2] * (v - mv)];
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
    this.hidden = { probes: new Set(), channels: new Set(), units: new Set() };
    this.isInside = null;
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
      if (isRoot) { g.computeBoundingBox(); box.copy(g.boundingBox); this.isInside = insideTester(pos, f); }
    }
    if (!box.isEmpty()) this.brainBox.copy(box);
    this.focusMesh = this.meshFor(this.focusArea);
    if (this.meta) this._build();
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
    this._build();
    if (meta) this.setView("iso", false);
    this.applySettings(this.settings);
  }

  // positions, dots and shafts for the current session (rebuilt when the probe
  // shape setting changes or the brain surface arrives)
  _build() {
    const meta = this.meta;
    this._built = this.settings ? `${this.settings.probeShape}` : "";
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
    this.chOutside = new Uint8Array(n);
    const v = new THREE.Vector3();
    const ok = (x) => x != null && Number.isFinite(x) && x >= 0;
    // position along the shank in µm (0 = tip)
    const along = (i) => (Number.isFinite(ch.vertical?.[i]) ? ch.vertical[i] : ch.depth_index[i] * 10);
    const straight = (this.settings?.probeShape || "straight") === "straight";
    this.probeLines = new Map();
    this.probeFit = new Map();
    // A position used by channels of several probes is a placeholder, not a real
    // place (two shanks cannot share a spot): leave those out of the fit.
    const posKey = (i) => `${Math.round(ch.ap[i])},${Math.round(ch.dv[i])},${Math.round(ch.lr[i])}`;
    const probesAt = new Map();
    for (let i = 0; i < n; i++) {
      if (!(ok(ch.ap[i]) && ok(ch.dv[i]) && ok(ch.lr[i]))) continue;
      const k = posKey(i);
      if (!probesAt.has(k)) probesAt.set(k, new Set());
      probesAt.get(k).add(ch.probe_ids[i]);
    }
    for (const p of meta.probes) {
      const idx = [];
      for (let i = 0; i < n; i++) if (ch.probe_ids[i] === p.id) idx.push(i);
      const all = idx.filter((i) => ok(ch.ap[i]) && ok(ch.dv[i]) && ok(ch.lr[i]));
      const shared = all.filter((i) => probesAt.get(posKey(i)).size > 1);
      let reg = all.length - shared.length >= 2 ? all.filter((i) => probesAt.get(posKey(i)).size === 1) : all;
      if (!reg.length) continue;
      const scene = (i) => { toScene(ch.ap[i], ch.dv[i], ch.lr[i], v); return [v.x, v.y, v.z]; };
      // real shanks are straight: fit one line through the registered positions
      // (histology registration is noisy, which made the tracks look bent), then
      // refit without channels far off the line
      let line = reg.length >= 2 ? fitLine(reg.map(along), reg.map(scene)) : null;
      let dropped = 0, medRes = 0;
      for (let pass = 0; pass < 2 && line && reg.length > 8; pass++) {
        const res = reg.map((i) => { const q = line(along(i)), r = scene(i); return Math.hypot(q[0] - r[0], q[1] - r[1], q[2] - r[2]); });
        medRes = [...res].sort((a, b) => a - b)[res.length >> 1];
        const lim = Math.max(0.15, 4 * medRes);
        const keep = reg.filter((_, j) => res[j] <= lim);
        if (keep.length === reg.length || keep.length < 2) break;
        dropped += reg.length - keep.length;
        reg = keep;
        line = fitLine(reg.map(along), reg.map(scene));
      }
      this.probeFit.set(p.id, { channels: idx.length, registered: all.length, placeholder: shared.length, used: reg.length, dropped, medianOffMm: +medRes.toFixed(3) });
      this.probeLines.set(p.id, { line, vmin: Math.min(...idx.map(along)), vmax: Math.max(...idx.map(along)) });
      for (const i of idx) {
        let q = null;
        if (straight && line) q = line(along(i));
        else if (ok(ch.ap[i]) && ok(ch.dv[i]) && ok(ch.lr[i])) q = scene(i);
        else if (line) q = line(along(i));
        if (!q) continue;
        this.chPos.set(q, i * 3);
        this.chValid[i] = 1;
      }
    }
    // channels above the brain surface (Allen probes stick out of the brain).
    // Decided by the brain shape only: area labels for those channels differ
    // between datasets. Walk each probe from the top down and mark channels until
    // the shank is inside the brain; a channel counts as inside when it, or a point
    // 50 µm further down the shank, is inside (registration is not exact).
    if (this.isInside) {
      for (const p of meta.probes) {
        const idx = [];
        for (let i = 0; i < n; i++) if (ch.probe_ids[i] === p.id && this.chValid[i]) idx.push(i);
        if (idx.length < 2) continue;
        idx.sort((a, b) => along(b) - along(a)); // top first
        const top = idx[0], tip = idx[idx.length - 1];
        const d = [0, 1, 2].map((k) => this.chPos[tip * 3 + k] - this.chPos[top * 3 + k]);
        const len = Math.hypot(...d) || 1;
        const down = d.map((x) => (x / len) * 0.05);
        const inside = (i) => {
          const x = this.chPos[i * 3], y = this.chPos[i * 3 + 1], z = this.chPos[i * 3 + 2];
          return this.isInside(x, y, z) || this.isInside(x + down[0], y + down[1], z + down[2]);
        };
        let run = 0;
        const mark = [];
        for (const i of idx) {
          if (inside(i)) { if (++run >= 3) break; } else { run = 0; }
          mark.push(i);
        }
        // the last few channels before the shank went in are inside: keep them
        for (const i of mark.slice(0, Math.max(0, mark.length - (run - 1)))) this.chOutside[i] = 1;
        if (mark.length === idx.length) for (const i of idx) this.chOutside[i] = 0; // probe never enters: show it all
      }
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

    // probe shafts + labels: solid inside the brain, faint where the shank sticks out
    this.probeAxes = new Map();
    this.probeObjects = new Map();
    for (const p of meta.probes) {
      const idx = [];
      for (let i = 0; i < n; i++) if (ch.probe_ids[i] === p.id && this.chValid[i]) idx.push(i);
      if (idx.length < 2) continue;
      idx.sort((a, b) => (ch.depth_index[a] - ch.depth_index[b]) || (this.chPos[a * 3 + 1] - this.chPos[b * 3 + 1]));
      const at = (i) => new THREE.Vector3().fromArray(this.chPos, i * 3);
      const first = at(idx[0]), last = at(idx[idx.length - 1]);
      const dir = last.clone().sub(first).normalize();
      const tip = first.clone().addScaledVector(dir, -0.06);
      const color = this.probeColor.get(p.id);
      const objs = [];
      const seg = (pts, opacity) => {
        const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
          new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
        objs.push(l);
      };
      const inside = idx.filter((i) => !this.chOutside[i]);
      const entry = inside.length ? at(inside[inside.length - 1]) : first;
      const top = (inside.length < idx.length ? last : entry).clone().addScaledVector(dir, 0.6);
      if (straight) {
        seg([tip, entry], 0.8);
        seg([entry, top], 0.22);
      } else {
        seg([tip, ...inside.map(at)], 0.8);
        seg([entry, ...idx.filter((i) => this.chOutside[i]).map(at), top], 0.22);
      }
      const label = textSprite(p.name, color);
      label.position.copy(top).addScaledVector(dir, 0.18);
      objs.push(label);
      this.probeGroup.add(...objs);
      this.probeObjects.set(p.id, objs);
      this.probeAxes.set(p.id, { tip, top, dir, entry: entry.clone() });
    }
  }

  isOutside(i) { return !!this.chOutside?.[i]; }

  // pairs of probes whose shanks (inside the brain) come closer than `limit` mm
  // (a shank is 70 µm wide: two centre lines closer than that would mean the probes touch)
  probeClashes(limit = 0.07) {
    const out = [];
    const axes = [...(this.probeAxes || new Map()).entries()];
    for (let a = 0; a < axes.length; a++) {
      for (let b = a + 1; b < axes.length; b++) {
        const c = segmentClosest(axes[a][1].tip, axes[a][1].entry, axes[b][1].tip, axes[b][1].entry);
        if (c.d < limit) out.push({ a: axes[a][0], b: axes[b][0], dist: c.d, at: fromScene(c.a.clone().add(c.b).multiplyScalar(0.5)) });
      }
    }
    return out;
  }

  // {probes, channels, units}: ids not drawn in 3D
  setHidden(h) {
    this.hidden = {
      probes: new Set(h?.probes || []), channels: new Set(h?.channels || []), units: new Set(h?.units || []),
    };
    for (const [pid, objs] of this.probeObjects || []) for (const o of objs) o.visible = !this.hidden.probes.has(pid);
    this.dirty = true;
  }

  // drawn in 3D? (not hidden by the user, not above the brain unless asked)
  channelShown(i) {
    const ch = this.meta.channels;
    if (!this.chValid[i]) return false;
    if (this.chOutside[i] && !this.settings?.showOutside) return false;
    return !this.hidden.probes.has(ch.probe_ids[i]) && !this.hidden.channels.has(ch.ids[i]);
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
      const focus = this.focusMesh;
      m.visible = isRoot ? s.brainOpacity > 0.001 : (s.showAreas && !hidden.has(acr)) || acr === focus;
      // a chosen area stands out, the other areas fade
      m.material.uniforms.uOpacity.value = isRoot ? s.brainOpacity
        : !focus ? s.areaOpacity : acr === focus ? Math.max(0.3, s.areaOpacity * 2.5) : s.areaOpacity * 0.25;
      if (!isRoot) m.material.uniforms.uColor.value.set(s.areaColors?.[acr] || m.userData.defaultColor);
      m.material.clippingPlanes = s.clipAxis === "none" ? [] : [this.clipPlane];
    }
    this._updateClip();
    this.probeGroup.visible = s.showProbes;
    if (this.meta && this._built !== `${s.probeShape}`) { this._build(); this.setHidden(this.hidden); }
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
  // flip = the opposite side (left instead of right, back instead of front, bottom instead of top)
  setView(kind, animate = true, flip = false) {
    this.view = { kind, flip };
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
    const sg = flip ? -1 : 1;
    if (kind === "top") { pos = target.clone().add(new THREE.Vector3(0, sg * d, 0.001)); up = new THREE.Vector3(0, 0, -1); }
    else if (kind === "side") pos = target.clone().add(new THREE.Vector3(sg * d, 0, 0));
    else if (kind === "front") pos = target.clone().add(new THREE.Vector3(0, 0, -sg * d));
    else if (kind === "probe" && this.probeAxes?.size) {
      const sel = this.selected && this.meta ? this.meta.channels.probe_ids[this.chIndex.get([...this.selected][0])] : null;
      const a = this.probeAxes.get(sel) || this.probeAxes.values().next().value;
      target.copy(a.tip).lerp(a.top, 0.4);
      pos = a.top.clone().addScaledVector(a.dir, 3.5).add(new THREE.Vector3(0.6, 0, 0.6));
    } else pos = target.clone().add(new THREE.Vector3(0.55, 0.45, 0.7).normalize().multiplyScalar(d * 0.6));
    this.view.pos = pos.clone();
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

  // the outline to light up for an area: its own, or its parent's for a layer or
  // sub-part the atlas has no outline for (DG-mo -> DG, VISp2/3 -> VISp, LGd-co -> LGd)
  meshFor(area) {
    if (!area) return null;
    const have = new Set(this.meshGroup.children.map((m) => m.userData.acronym));
    const tries = [area, area.replace(/\d.*$/, ""), area.replace(/-[^-]*$/, ""), area.replace(/[-\d].*$/, "")];
    return tries.find((a) => a && a !== "root" && have.has(a)) || null;
  }

  setFocusArea(area) {
    this.focusArea = area || null;
    this.focusMesh = this.meshFor(area);
    this.applySettings(this.settings);
    return this.focusMesh;
  }

  // turn the camera to a set of channels, keeping the direction it looks from
  focusChannels(ids) {
    if (!ids?.length || !this.chPos || !this.meta) return;
    const c = new THREE.Vector3(), p = new THREE.Vector3();
    const box = new THREE.Box3();
    let n = 0;
    for (const id of ids) {
      const i = this.chIndex.get(id);
      if (i === undefined || !this.channelShown(i)) continue;
      p.set(this.chPos[i * 3], this.chPos[i * 3 + 1], this.chPos[i * 3 + 2]);
      if (!Number.isFinite(p.x)) continue;
      c.add(p); box.expandByPoint(p); n++;
    }
    if (!n) return;
    c.multiplyScalar(1 / n);
    const size = Math.max(0.8, box.getSize(new THREE.Vector3()).length());
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    // centre on the area but keep the brain around it in view: zoom in only a little
    const cur = this.camera.position.distanceTo(this.controls.target);
    const brain = this.brainBox.getSize(new THREE.Vector3()).length() || 12;
    const fit = (size / 2) / Math.tan((this.camera.fov * Math.PI) / 360) * 1.6;
    const dist = Math.min(cur, Math.max(fit, brain * 0.6));
    this._tween = {
      t0: performance.now(), dur: 650,
      fromPos: this.camera.position.clone(), toPos: c.clone().addScaledVector(dir, dist),
      fromTarget: this.controls.target.clone(), toTarget: c,
      fromUp: this.camera.up.clone(), toUp: this.camera.up.clone(),
    };
  }

  // still looking from where the last view button put the camera?
  atView(kind) {
    const v = this.view;
    return !!v && v.kind === kind && !!v.pos && (this._tween || this.camera.position.distanceTo(v.pos) < 0.3);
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
      const valid = this.channelShown(i);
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
      const ci = this.chIndex.get(u.channel_ids[k]);
      const hidden = !this.uValid[k] || (s.goodOnly && !u.good[k]) || ci === undefined || !this.channelShown(ci) || this.hidden.units.has(u.ids[k]);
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
      .filter((h) => h.object.geometry.attributes.alpha.array[h.index] > 0);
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
