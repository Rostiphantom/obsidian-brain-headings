'use strict';

/*
 * Brain Headings: an Obsidian plugin.
 * Every heading in the vault becomes a glowing node inside a 3D point-cloud brain.
 * Notes are sorted into brain regions by their top-level folder (or a `brain_region`
 * frontmatter key), and each heading is linked to its parent heading.
 * Plain CommonJS, so it needs no build step.
 */

const obsidian = require('obsidian');
const { Plugin, ItemView, PluginSettingTab, Setting, debounce } = obsidian;

const VIEW_TYPE = 'brain-headings-view';

// ---------------------------------------------------------------- regions

const REGIONS = [
  { id: 'frontal', label: 'Frontal lobe', color: '#ffa24c' },
  { id: 'parietal', label: 'Parietal lobe', color: '#4cc9ff' },
  { id: 'temporal', label: 'Temporal lobe', color: '#b98bff' },
  { id: 'occipital', label: 'Occipital lobe', color: '#4dffa6' },
  { id: 'cerebellum', label: 'Cerebellum', color: '#ff6fb1' },
  { id: 'limbic', label: 'Limbic system', color: '#ff7a5c' },
  { id: 'stem', label: 'Brainstem', color: '#ffe15c' },
];
const REGION_BY_ID = Object.fromEntries(REGIONS.map((r) => [r.id, r]));
// Order used for folders that have no region chosen in settings.
const AUTO_ORDER = ['frontal', 'parietal', 'temporal', 'occipital', 'cerebellum', 'limbic'];

const DEFAULT_SETTINGS = {
  folderRegions: {},
  rootRegion: 'stem',
  maxHeadingLevel: 3,
  autoRotate: true,
  showLabels: true,
  showLinks: true,
  frontmatterKey: 'brain_region',
};

function matchRegion(value) {
  const v = String(value).trim().toLowerCase();
  for (const r of REGIONS) {
    const label = r.label.toLowerCase();
    if (v === r.id || v === label || v === label.replace(/ lobe$/, '')) return r.id;
  }
  return null;
}

// ---------------------------------------------------------------- geometry
// Brain-space coordinates: x = front (+) / back (-), y = up (+), z = left / right.

const CEREBRUM = { cx: 0.05, cy: 0.12, cz: 0, rx: 1.0, ry: 0.68, rz: 0.82 };
const CEREBELLUM = { cx: -0.62, cy: -0.5, cz: 0, rx: 0.36, ry: 0.22, rz: 0.62 };
const STEM = { cx: -0.22, cy: -0.72, cz: 0, rx: 0.12, ry: 0.36, rz: 0.12 };
const LIMBIC = { cx: -0.05, cy: 0.0, cz: 0, rx: 0.36, ry: 0.22, rz: 0.3 };
const CENTER = { x: 0.02, y: -0.14, z: 0 };

function ellipsoidNorm(p, e) {
  const dx = (p.x - e.cx) / e.rx;
  const dy = (p.y - e.cy) / e.ry;
  const dz = (p.z - e.cz) / e.rz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Which region a point in brain space belongs to, or null if it is outside the brain. */
function classify(p) {
  if (ellipsoidNorm(p, STEM) <= 1) return 'stem';
  if (ellipsoidNorm(p, CEREBELLUM) <= 1) return 'cerebellum';
  const c = ellipsoidNorm(p, CEREBRUM);
  if (c > 1) return null;
  if (ellipsoidNorm(p, LIMBIC) <= 1) return 'limbic';
  if (c < 0.72) return null; // the cortex is a shell
  if (Math.abs(p.z) < 0.05) return null; // the gap between the two hemispheres
  const az = Math.abs(p.z);
  if (p.y < -0.12 && az < 0.32 && p.x < 0.3) return null; // hollow underside
  if (p.y < 0.02 && p.x > -0.5 && p.x < 0.6 && az >= 0.32) return 'temporal';
  if (p.x > 0.22) return 'frontal';
  if (p.x < -0.45) return 'occipital';
  return 'parietal';
}

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let POOLS = null;
/** Deterministic random points inside each region; nodes and background dust are drawn from these. */
function getPools() {
  if (POOLS) return POOLS;
  POOLS = {};
  for (const r of REGIONS) {
    const e = r.id === 'stem' ? STEM : r.id === 'limbic' ? LIMBIC : r.id === 'cerebellum' ? CEREBELLUM : CEREBRUM;
    const rand = mulberry32(hashStr('pool:' + r.id));
    const pts = [];
    let tries = 0;
    while (pts.length < 2600 && tries < 600000) {
      tries++;
      const p = {
        x: e.cx - e.rx + 2 * e.rx * rand(),
        y: e.cy - e.ry + 2 * e.ry * rand(),
        z: e.cz - e.rz + 2 * e.rz * rand(),
      };
      if (classify(p) === r.id) pts.push(p);
    }
    POOLS[r.id] = pts;
  }
  return POOLS;
}

/** Keeps dust points along wavy bands, so the cortex looks folded (gyri) and the cerebellum layered. */
function onFold(p, regionId) {
  if (regionId === 'stem' || regionId === 'limbic') return true;
  if (regionId === 'cerebellum') return Math.abs(Math.sin(30 * p.y + 3 * Math.sin(4 * p.z))) < 0.5;
  const f = Math.sin(11 * p.x + 3 * Math.sin(7 * p.y))
    + Math.sin(9 * p.y + 2.5 * Math.sin(6 * p.z))
    + Math.sin(10 * p.z + 2 * Math.sin(5 * p.x));
  return Math.abs(f) < 0.8;
}

const dist2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;

/**
 * Place a hub node for each note at a stable point in its region, and its headings
 * at the nearest free points around it. Tree edges join each heading to its parent.
 */
function layout(notes) {
  const pools = getPools();
  const nodes = [];
  const edges = [];
  const hubs = new Map();
  const byRegion = new Map();
  for (const n of notes) {
    if (!byRegion.has(n.region)) byRegion.set(n.region, []);
    byRegion.get(n.region).push(n);
  }
  for (const [rid, list] of byRegion) {
    const pool = pools[rid];
    if (!pool || !pool.length) continue;
    const used = new Uint8Array(pool.length);
    list.sort((a, b) => a.path.localeCompare(b.path));
    for (const note of list) {
      let ai = hashStr(note.path) % pool.length;
      for (let k = 0; k < pool.length && used[ai]; k++) ai = (ai + 97) % pool.length;
      used[ai] = 1;
      const anchor = pool[ai];
      const hub = {
        kind: 'note', label: note.basename, title: note.title || note.basename,
        path: note.path, region: rid, level: 0, x: anchor.x, y: anchor.y, z: anchor.z,
      };
      nodes.push(hub);
      hubs.set(note.path, hub);
      if (!note.headings.length) continue;

      const order = [];
      for (let i = 0; i < pool.length; i++) if (!used[i]) order.push(i);
      order.sort((i, j) => dist2(pool[i], anchor) - dist2(pool[j], anchor));
      const lastAtLevel = [];
      let oi = 0;
      for (const h of note.headings) {
        while (oi < order.length && used[order[oi]]) oi++;
        if (oi >= order.length) break;
        const pi = order[oi];
        oi += 2; // skip a point so the clusters stay airy
        used[pi] = 1;
        const p = pool[pi];
        const node = {
          kind: 'heading', label: h.text, title: note.title || note.basename,
          path: note.path, region: rid, level: h.level, x: p.x, y: p.y, z: p.z,
        };
        let parent = hub;
        for (let l = h.level - 1; l >= 1; l--) {
          if (lastAtLevel[l]) { parent = lastAtLevel[l]; break; }
        }
        lastAtLevel[h.level] = node;
        lastAtLevel.length = h.level + 1;
        nodes.push(node);
        edges.push({ a: parent, b: node, kind: 'tree' });
      }
    }
  }
  const seen = new Set();
  for (const note of notes) {
    const a = hubs.get(note.path);
    if (!a) continue;
    for (const dest of note.links) {
      const b = hubs.get(dest);
      if (!b || a === b) continue;
      const key = a.path < b.path ? a.path + '\n' + b.path : b.path + '\n' + a.path;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ a, b, kind: 'link' });
    }
  }
  return { nodes, edges };
}

// ---------------------------------------------------------------- renderer

function el(tag, cls, parent) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (parent) parent.appendChild(e);
  return e;
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function makeGlow(color) {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const [r, gg, b] = hexToRgb(color);
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, `rgba(255,255,255,1)`);
  grad.addColorStop(0.18, `rgba(${r},${gg},${b},0.95)`);
  grad.addColorStop(0.45, `rgba(${r},${gg},${b},0.28)`);
  grad.addColorStop(1, `rgba(${r},${gg},${b},0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return c;
}

class BrainRenderer {
  /**
   * @param {HTMLElement} root  container element
   * @param {{settings: object, onOpen: (node, newTab: boolean) => void}} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    this.yaw = -0.55;
    this.pitch = 0.18;
    this.zoom = 1;
    this.nodes = [];
    this.edges = [];
    this.hover = null;
    this.focusRegion = null;
    this.query = '';
    this.lastInteract = 0;
    this.dirty = true;
    this.glows = Object.fromEntries(REGIONS.map((r) => [r.id, makeGlow(r.color)]));
    this.mono = (getComputedStyle(root).getPropertyValue('--font-monospace') || '').trim() || 'ui-monospace, Menlo, Consolas, monospace';

    root.classList.add('brain-headings-root');
    this.canvas = el('canvas', 'bh-canvas', root);
    this.ctx = this.canvas.getContext('2d');
    this.hud = el('div', 'bh-hud', root);
    this.search = el('input', 'bh-search', root);
    this.search.type = 'search';
    this.search.placeholder = 'Search headings…';
    this.legend = el('div', 'bh-legend', root);
    this.tooltip = el('div', 'bh-tooltip', root);
    this.help = el('div', 'bh-help', root);
    this.help.textContent = 'drag · rotate   scroll · zoom   click · open   ctrl-click · new tab   double-click · reset';

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(root);
    this.resize();
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      this.tick();
    };
    this.raf = requestAnimationFrame(loop);
  }

  setData(data) {
    const { nodes, edges } = layout(data.notes);
    this.nodes = nodes;
    this.edges = edges;
    this.regionFolders = data.regionFolders || {};
    this.hover = null;

    const pools = getPools();
    this.dust = [];
    this.centroids = {};
    for (const r of REGIONS) {
      const pts = pools[r.id] || [];
      const n = r.id === 'stem' || r.id === 'limbic' ? 380 : 1100;
      this.dust.push({ id: r.id, pts: pts.filter((p) => onFold(p, r.id)).slice(0, n) });
      // Label position: average of the points on the +z hemisphere, which faces the default camera.
      const side = r.id === 'stem' || r.id === 'limbic' ? pts : pts.filter((p) => p.z > 0);
      const c = { x: 0, y: 0, z: 0 };
      for (const p of side) { c.x += p.x; c.y += p.y; c.z += p.z; }
      const k = side.length || 1;
      this.centroids[r.id] = { x: c.x / k, y: c.y / k, z: c.z / k };
    }

    const noteCount = nodes.filter((n) => n.kind === 'note').length;
    const headingCount = nodes.length - noteCount;
    this.stats = { notes: noteCount, headings: headingCount };
    this.buildLegend();
    this.applyQuery();
    this.dirty = true;
  }

  buildLegend() {
    this.legend.replaceChildren();
    for (const r of REGIONS) {
      const inRegion = this.nodes.filter((n) => n.region === r.id);
      if (!inRegion.length) continue;
      const chip = el('div', 'bh-chip', this.legend);
      if (this.focusRegion === r.id) chip.classList.add('is-active');
      const dot = el('span', 'bh-chip-dot', chip);
      dot.style.background = r.color;
      dot.style.boxShadow = `0 0 8px ${r.color}`;
      const text = el('span', 'bh-chip-text', chip);
      el('span', 'bh-chip-name', text).textContent = r.label;
      const folders = this.regionFolders[r.id] || [];
      el('span', 'bh-chip-sub', text).textContent =
        `${folders.join(', ') || '—'} · ${inRegion.filter((n) => n.kind === 'heading').length}`;
      chip.addEventListener('click', () => {
        this.focusRegion = this.focusRegion === r.id ? null : r.id;
        this.buildLegend();
        this.updateHud();
        this.dirty = true;
      });
    }
  }

  applyQuery() {
    const q = this.query.trim().toLowerCase();
    this.matches = q ? new Set(this.nodes.filter((n) => n.label.toLowerCase().includes(q) || n.title.toLowerCase().includes(q))) : null;
    this.updateHud();
    this.dirty = true;
  }

  updateHud() {
    if (!this.stats) return;
    const parts = ['BRAIN HEADINGS', `${this.stats.notes} NOTES`, `${this.stats.headings} HEADINGS`];
    if (this.matches) parts.push(`${this.matches.size} MATCHES`);
    if (this.focusRegion) parts.push(REGION_BY_ID[this.focusRegion].label.toUpperCase());
    this.hud.textContent = parts.join('  ·  ');
  }

  bindEvents() {
    const c = this.canvas;
    let down = null;
    c.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, moved: 0 };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (down) {
        const dx = e.clientX - down.x;
        const dy = e.clientY - down.y;
        down.moved += Math.abs(dx) + Math.abs(dy);
        down.x = e.clientX;
        down.y = e.clientY;
        this.yaw += dx * 0.006;
        this.pitch = Math.max(-1.25, Math.min(1.25, this.pitch + dy * 0.006));
        this.lastInteract = performance.now();
        this.dirty = true;
        this.setHover(null);
      } else {
        this.setHover(this.pick(e), e);
      }
    });
    const end = (e) => {
      if (down && down.moved < 5) {
        const node = this.pick(e);
        if (node) this.opts.onOpen(node, e.ctrlKey || e.metaKey);
      }
      down = null;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', () => (down = null));
    c.addEventListener('pointerleave', () => { if (!down) this.setHover(null); });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = Math.max(0.45, Math.min(4, this.zoom * Math.exp(-e.deltaY * 0.0012)));
      this.lastInteract = performance.now();
      this.dirty = true;
    }, { passive: false });
    c.addEventListener('dblclick', () => {
      this.yaw = -0.55; this.pitch = 0.18; this.zoom = 1; this.dirty = true;
    });
    this.search.addEventListener('input', () => { this.query = this.search.value; this.applyQuery(); });
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && this.matches && this.matches.size) {
        const first = [...this.matches].find((n) => n.kind === 'heading') || [...this.matches][0];
        this.opts.onOpen(first, e.ctrlKey || e.metaKey);
      }
      if (e.key === 'Escape') { this.search.value = ''; this.query = ''; this.applyQuery(); }
    });
  }

  setHover(node, e) {
    if (node !== this.hover) { this.hover = node; this.dirty = true; }
    if (!node) { this.tooltip.style.display = 'none'; return; }
    const region = REGION_BY_ID[node.region];
    this.tooltip.replaceChildren();
    el('div', 'bh-tip-title', this.tooltip).textContent = node.kind === 'note' ? node.title : node.label;
    const meta = el('div', 'bh-tip-meta', this.tooltip);
    meta.textContent = node.kind === 'note'
      ? `note · ${region.label}`
      : `H${node.level} · ${node.title} · ${region.label}`;
    meta.style.color = region.color;
    this.tooltip.style.display = 'block';
    if (e) {
      const rect = this.root.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      this.tooltip.style.left = Math.min(x + 14, rect.width - 260) + 'px';
      this.tooltip.style.top = Math.min(y + 14, rect.height - 60) + 'px';
    }
  }

  pick(e) {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    let best = null;
    let bestD = Infinity;
    for (const n of this.nodes) {
      if (n.sx === undefined || !this.isVisible(n)) continue;
      const d = (n.sx - x) ** 2 + (n.sy - y) ** 2;
      const r = Math.max(9, n.r || 0);
      if (d < r * r && d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  isVisible(n) {
    return (!this.focusRegion || n.region === this.focusRegion) && (!this.matches || this.matches.has(n));
  }

  resize() {
    const rect = this.root.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = rect.width;
    this.h = rect.height;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
    this.canvas.style.width = rect.width + 'px';
    this.canvas.style.height = rect.height + 'px';
    this.dirty = true;
  }

  tick() {
    const s = this.opts.settings;
    const idle = performance.now() - this.lastInteract > 4000;
    if (s.autoRotate && idle && !this.hover) {
      this.yaw += 0.0022;
      this.dirty = true;
    }
    if (!this.dirty || !this.w || !this.h) return;
    this.dirty = false;
    this.draw();
  }

  project(p, out) {
    const x = p.x - CENTER.x;
    const y = p.y - CENTER.y;
    const z = p.z - CENTER.z;
    const x1 = x * this.cy - z * this.sy;
    const z1 = x * this.sy + z * this.cy;
    const y2 = y * this.cp - z1 * this.sp;
    const z2 = y * this.sp + z1 * this.cp;
    const s = 3.4 / (3.4 - z2);
    out.sx = this.ox + x1 * s * this.R;
    out.sy = this.oy - y2 * s * this.R;
    out.s = s;
    out.depth = Math.max(0, Math.min(1, (z2 + 1.15) / 2.3));
    return out;
  }

  draw() {
    const ctx = this.ctx;
    const { w, h, dpr } = this;
    const s = this.opts.settings;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    const bg = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.7);
    bg.addColorStop(0, '#15131c');
    bg.addColorStop(1, '#09080c');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    this.cy = Math.cos(this.yaw); this.sy = Math.sin(this.yaw);
    this.cp = Math.cos(this.pitch); this.sp = Math.sin(this.pitch);
    this.ox = w / 2;
    this.oy = h / 2 + 10;
    this.R = Math.min(w, h) * 0.36 * this.zoom;
    const tmp = {};
    const focus = this.focusRegion;
    const filtering = !!(focus || this.matches);

    // Background dust: shows the shape of the brain and tints each region.
    ctx.globalCompositeOperation = 'lighter';
    for (const group of this.dust) {
      ctx.fillStyle = REGION_BY_ID[group.id].color;
      const dim = focus && focus !== group.id ? 0.25 : 1;
      for (const p of group.pts) {
        this.project(p, tmp);
        ctx.globalAlpha = (0.08 + 0.32 * tmp.depth) * dim;
        const r = 0.8 + 1.1 * tmp.s * tmp.depth;
        ctx.fillRect(tmp.sx - r / 2, tmp.sy - r / 2, r, r);
      }
    }

    // Project the nodes.
    const scale = this.R / 260;
    const highlightPath = this.hover ? this.hover.path : null;
    for (const n of this.nodes) {
      this.project(n, n);
      const base = n.kind === 'note' ? 9 : n.level <= 1 ? 7 : n.level === 2 ? 5.5 : 4.2;
      let r = base * n.s * Math.max(0.65, scale);
      if (this.matches && this.matches.has(n)) r *= 1.35;
      n.r = r;
    }

    // Edges.
    const strokeBatch = (list, color, alpha, width) => {
      if (!list.length) return;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (const e of list) { ctx.moveTo(e.a.sx, e.a.sy); ctx.lineTo(e.b.sx, e.b.sy); }
      ctx.stroke();
    };
    if (s.showLinks) {
      const bright = [];
      const faint = [];
      for (const e of this.edges) {
        if (e.kind !== 'link') continue;
        const hot = highlightPath && (e.a.path === highlightPath || e.b.path === highlightPath);
        (hot ? bright : faint).push(e);
      }
      strokeBatch(faint, '#dfe7ff', filtering ? 0.025 : 0.07, 0.6);
      strokeBatch(bright, '#ffffff', 0.45, 1);
    }
    const treeByRegion = new Map();
    for (const e of this.edges) {
      if (e.kind !== 'tree') continue;
      const key = e.a.region + (this.isVisible(e.b) ? '' : ':dim') + (highlightPath === e.a.path ? ':hot' : '');
      if (!treeByRegion.has(key)) treeByRegion.set(key, []);
      treeByRegion.get(key).push(e);
    }
    for (const [key, list] of treeByRegion) {
      const [rid, ...flags] = key.split(':');
      const alpha = flags.includes('hot') ? 0.8 : flags.includes('dim') ? 0.05 : 0.3;
      strokeBatch(list, REGION_BY_ID[rid].color, alpha, flags.includes('hot') ? 1.2 : 0.8);
    }

    // Nodes (additive blending, so the draw order does not matter).
    for (const n of this.nodes) {
      const visible = this.isVisible(n);
      let a = 0.35 + 0.65 * n.depth;
      if (!visible) a *= 0.12;
      if (highlightPath && n.path !== highlightPath) a *= 0.55;
      ctx.globalAlpha = a;
      ctx.drawImage(this.glows[n.region], n.sx - n.r * 2, n.sy - n.r * 2, n.r * 4, n.r * 4);
    }

    // Hover ring.
    ctx.globalCompositeOperation = 'source-over';
    if (this.hover) {
      const n = this.hover;
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, n.r * 1.6 + 3, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Region labels.
    if (s.showLabels) {
      ctx.font = `10px ${this.mono}`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = '1.6px';
      ctx.textAlign = 'center';
      for (const r of REGIONS) {
        if (!this.regionFolders[r.id] || !this.regionFolders[r.id].length) continue;
        this.project(this.centroids[r.id], tmp);
        const dim = focus && focus !== r.id ? 0.25 : 1;
        const a = (0.55 + 0.45 * tmp.depth) * dim;
        const sub = this.regionFolders[r.id].join(' + ');
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(9, 8, 12, 0.85)';
        ctx.globalAlpha = a;
        ctx.strokeText(r.label.toUpperCase(), tmp.sx, tmp.sy - 6);
        ctx.fillStyle = r.color;
        ctx.fillText(r.label.toUpperCase(), tmp.sx, tmp.sy - 6);
        ctx.globalAlpha = a * 0.8;
        ctx.strokeText(sub, tmp.sx, tmp.sy + 7);
        ctx.fillStyle = '#d8dcea';
        ctx.fillText(sub, tmp.sx, tmp.sy + 7);
      }
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    }
    ctx.globalAlpha = 1;
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.root.replaceChildren();
  }
}

// ---------------------------------------------------------------- Obsidian view

class BrainHeadingsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Brain headings'; }
  getIcon() { return 'brain'; }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass('brain-headings-view');
    const root = this.contentEl.createDiv();
    this.renderer = new BrainRenderer(root, {
      settings: this.plugin.settings,
      onOpen: (node, newTab) => this.openNode(node, newTab),
    });
    this.refresh();
  }

  refresh() {
    if (!this.renderer) return;
    this.renderer.opts.settings = this.plugin.settings;
    this.renderer.setData(this.plugin.collect());
  }

  async onClose() {
    if (this.renderer) this.renderer.destroy();
    this.renderer = null;
  }

  async openNode(node, newTab) {
    const base = node.path.replace(/\.md$/, '');
    const link = node.kind === 'note' ? base : `${base}#${node.label}`;
    const ws = this.app.workspace;
    if (newTab) {
      await ws.openLinkText(link, '', 'tab');
      return;
    }
    const md = ws.getLeavesOfType('markdown')[0];
    if (md) {
      ws.setActiveLeaf(md, { focus: true });
      await ws.openLinkText(link, '', false);
    } else {
      await ws.openLinkText(link, '', 'tab');
    }
  }
}

// ---------------------------------------------------------------- settings

class BrainHeadingsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl).setName('Regions').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: `Choose which part of the brain each top-level folder's headings go into. A note can override this with a "${s.frontmatterKey}" property (e.g. ${s.frontmatterKey}: frontal).`,
    });
    for (const folder of this.plugin.topFolders()) {
      new Setting(containerEl)
        .setName(folder)
        .addDropdown((d) => {
          d.addOption('', `Automatic (${REGION_BY_ID[this.plugin.autoRegion(folder)].label})`);
          for (const r of REGIONS) d.addOption(r.id, r.label);
          d.setValue(s.folderRegions[folder] || '');
          d.onChange(async (v) => {
            if (v) s.folderRegions[folder] = v;
            else delete s.folderRegions[folder];
            await this.plugin.saveSettings();
          });
        });
    }
    new Setting(containerEl)
      .setName('Notes in the vault root')
      .setDesc('Subject and index notes that are not in a folder.')
      .addDropdown((d) => {
        for (const r of REGIONS) d.addOption(r.id, r.label);
        d.setValue(s.rootRegion);
        d.onChange(async (v) => { s.rootRegion = v; await this.plugin.saveSettings(); });
      });

    new Setting(containerEl).setName('Display').setHeading();
    new Setting(containerEl)
      .setName('Deepest heading level')
      .setDesc('Headings deeper than this are left out. Each note itself is always shown as a hub.')
      .addDropdown((d) => {
        for (let i = 1; i <= 6; i++) d.addOption(String(i), `H${i}`);
        d.setValue(String(s.maxHeadingLevel));
        d.onChange(async (v) => { s.maxHeadingLevel = Number(v); await this.plugin.saveSettings(); });
      });
    new Setting(containerEl).setName('Auto-rotate when idle').addToggle((t) =>
      t.setValue(s.autoRotate).onChange(async (v) => { s.autoRotate = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('Show region labels').addToggle((t) =>
      t.setValue(s.showLabels).onChange(async (v) => { s.showLabels = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('Show links between notes').addToggle((t) =>
      t.setValue(s.showLinks).onChange(async (v) => { s.showLinks = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl)
      .setName('Region property name')
      .setDesc('Frontmatter key that puts a single note into a region.')
      .addText((t) => t.setValue(s.frontmatterKey).onChange(async (v) => {
        s.frontmatterKey = v.trim() || DEFAULT_SETTINGS.frontmatterKey;
        await this.plugin.saveSettings();
      }));
  }
}

// ---------------------------------------------------------------- plugin

class BrainHeadingsPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.registerView(VIEW_TYPE, (leaf) => new BrainHeadingsView(leaf, this));
    this.addRibbonIcon('brain', 'Open brain headings', () => this.activateView());
    this.addCommand({ id: 'open-brain-headings', name: 'Open brain map', callback: () => this.activateView() });
    this.addSettingTab(new BrainHeadingsSettingTab(this.app, this));
    const refresh = debounce(() => this.refreshViews(), 800, true);
    this.registerEvent(this.app.metadataCache.on('resolved', refresh));
    this.registerEvent(this.app.vault.on('rename', refresh));
    this.registerEvent(this.app.vault.on('delete', refresh));
  }

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    this.settings.folderRegions = Object.assign({}, saved.folderRegions || {});
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
  }

  async activateView() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    ws.revealLeaf(leaf);
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof BrainHeadingsView) leaf.view.refresh();
    }
  }

  topFolders() {
    const tops = new Set();
    for (const f of this.app.vault.getMarkdownFiles()) {
      const i = f.path.indexOf('/');
      if (i > 0) tops.add(f.path.slice(0, i));
    }
    return [...tops].sort((a, b) => a.localeCompare(b));
  }

  autoRegion(folder) {
    const i = Math.max(0, this.topFolders().indexOf(folder));
    return AUTO_ORDER[i % AUTO_ORDER.length];
  }

  regionFor(file, cache) {
    const s = this.settings;
    const fm = cache && cache.frontmatter ? cache.frontmatter[s.frontmatterKey] : null;
    if (fm) {
      const id = matchRegion(fm);
      if (id) return id;
    }
    const i = file.path.indexOf('/');
    if (i < 0) return REGION_BY_ID[s.rootRegion] ? s.rootRegion : 'stem';
    const folder = file.path.slice(0, i);
    const chosen = s.folderRegions[folder];
    return chosen && REGION_BY_ID[chosen] ? chosen : this.autoRegion(folder);
  }

  /** Gather every note's region, headings and outgoing links. */
  collect() {
    const mc = this.app.metadataCache;
    const s = this.settings;
    const notes = [];
    const regionFolders = {};
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = mc.getFileCache(file) || {};
      const region = this.regionFor(file, cache);
      let headings = (cache.headings || []).map((h) => ({ text: h.heading, level: h.level }));
      let title = file.basename;
      // A leading H1 is the note's title, so it becomes the hub rather than a separate node.
      if (headings.length && headings[0].level === 1) {
        title = headings[0].text;
        headings = headings.slice(1);
      }
      headings = headings.filter((h) => h.level <= s.maxHeadingLevel);
      const links = new Set();
      for (const l of [...(cache.links || []), ...(cache.embeds || [])]) {
        const linkpath = l.link.split('#')[0].split('|')[0];
        if (!linkpath) continue;
        const dest = mc.getFirstLinkpathDest(linkpath, file.path);
        if (dest && dest.extension === 'md' && dest.path !== file.path) links.add(dest.path);
      }
      const i = file.path.indexOf('/');
      const folder = i > 0 ? file.path.slice(0, i) : 'Vault root';
      if (!regionFolders[region]) regionFolders[region] = [];
      if (!regionFolders[region].includes(folder)) regionFolders[region].push(folder);
      notes.push({ path: file.path, basename: file.basename, title, region, headings, links: [...links] });
    }
    return { notes, regionFolders };
  }
}

module.exports = BrainHeadingsPlugin;
module.exports.BrainRenderer = BrainRenderer;
module.exports.REGIONS = REGIONS;
