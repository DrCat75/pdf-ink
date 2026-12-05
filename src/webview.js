// PDF Ink – webview side. Bundled by build.mjs into media/webview.js.
//
// Coordinates: all ink is stored in PDF.js viewport space at scale 1
// (points, origin top-left of the rotated page). Screen px = pt * zoom,
// canvas px = pt * P.rs (render scale, includes devicePixelRatio).
import * as pdfjsLib from 'pdfjs-dist';
import { getStroke } from 'perfect-freehand';
import { PDFDocument, rgb, BlendMode, StandardFonts, degrees, pushGraphicsState, popGraphicsState, concatTransformationMatrix } from 'pdf-lib';

const vscode = acquireVsCodeApi();
const $ = (s) => document.querySelector(s);
const viewer = $('#viewer');
const pagesEl = $('#pages');
const MAX_PIXELS = 16e6; // per canvas, caps memory at high zoom
const ZOOM_MIN = 0.25, ZOOM_MAX = 6;

const PALETTE = {
  pen: ['#111111', '#1a4fd6', '#d62828', '#2a9d4b', '#8e44ad', '#e67e22'],
  highlighter: ['#ffe14d', '#9be9a8', '#ffb3d9', '#a5d8ff', '#ffc078'],
};
const SIZE_RANGE = { pen: [0.5, 10, 0.1], highlighter: [4, 40, 1], eraser: [2, 40, 1], text: [6, 48, 1], retext: [4, 72, 0.5] };
const TOOLS = ['pen', 'highlighter', 'eraser', 'lasso', 'hand', 'select', 'text', 'retext', 'sign'];
const DEFAULT_PREFS = {
  tool: 'pen',
  pen: { color: '#111111', size: 2.2 },
  highlighter: { color: '#ffe14d', size: 14 },
  eraser: { size: 8, mode: 'stroke' },
  text: { color: '#111111', size: 12 },
  penOnly: false,
  smooth: 0.5, // stroke stabilization 0..1
};

const S = {
  name: '',
  pdf: null,
  bytes: null,
  pages: [],
  orphans: {}, // ink for page indices the PDF no longer has – kept so saving never drops it
  orphanTexts: {},
  zoom: 1,
  prefs: structuredClone(DEFAULT_PREFS),
  undo: [],
  redo: [],
  sel: null, // { P, ids:Set, bb:[x0,y0,x1,y1] }
  status: '',
  statusErr: false,
  curPage: 0,
  signature: null, // { src: data URL, w, h } – the user's signature image, shared by all PDFs
};
let G = null; // active pointer gesture
let spaceHeld = false;

// ---------------------------------------------------------------- utilities
const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const dpr = () => window.devicePixelRatio || 1;

function distPtSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  const t = L ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L, 0, 1) : 0;
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
}
function segsCross(a, b, c, d) {
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return o(c, d, a) * o(c, d, b) < 0 && o(a, b, c) * o(a, b, d) < 0;
}
function segSegDist(a, b, c, d) {
  if (segsCross(a, b, c, d)) return 0;
  return Math.min(distPtSeg(a, c, d), distPtSeg(b, c, d), distPtSeg(c, a, b), distPtSeg(d, a, b));
}
function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const lerpPt = (a, b, t) => [r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t), r3(a[2] + (b[2] - a[2]) * t)];
const bbOverlap = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

// ---------------------------------------------------------------- strokes
// Stroke: { id, c: color, w: size (pt), hl: highlighter, sp: simulate pressure, pts: [[x,y,p],...] }
// Runtime caches: _outline, _path (Path2D in pt), _bb.
// Stabilization (GoodNotes-like): resample the raw input to even spacing, then
// Gaussian-average along arc length. The window shrinks towards both ends, so the
// stroke still starts where the pen went down and the tip stays under the pen.
const RESAMPLE = 0.5; // pt
function smoothPts(pts, k) {
  if (k <= 0 || pts.length < 3) return pts;
  const rs = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let d = RESAMPLE - carry;
    while (d <= len) { rs.push(lerpPt(a, b, d / len)); d += RESAMPLE; }
    carry = len - (d - RESAMPLE);
  }
  const last = pts[pts.length - 1], tail = rs[rs.length - 1];
  if (tail[0] !== last[0] || tail[1] !== last[1]) rs.push(last);
  const n = rs.length;
  const sigma = (0.4 + k * 3.6) / RESAMPLE; // in samples; k=1 → 4pt
  const R = Math.ceil(2 * sigma);
  const w = Array.from({ length: R + 1 }, (_, j) => Math.exp(-(j * j) / (2 * sigma * sigma)));
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const r = Math.min(R, i, n - 1 - i);
    let x = 0, y = 0, p = 0, W = 0;
    for (let j = -r; j <= r; j++) {
      const q = rs[i + j], wj = w[Math.abs(j)];
      x += q[0] * wj; y += q[1] * wj; p += q[2] * wj; W += wj;
    }
    out[i] = [r2(x / W), r2(y / W), r3(p / W)];
  }
  return out;
}

function outline(s, last = true) {
  return getStroke(s.pts, {
    size: s.w,
    thinning: s.hl ? 0 : 0.6,
    smoothing: 0.5,
    streamline: s.hl ? 0.5 : 0.35,
    simulatePressure: !!s.sp,
    last,
  });
}
function toPath(o) {
  const p = new Path2D();
  if (!o.length) return p;
  p.moveTo(o[0][0], o[0][1]);
  for (let i = 0; i < o.length; i++) {
    const [x0, y0] = o[i], [x1, y1] = o[(i + 1) % o.length];
    p.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  p.closePath();
  return p;
}
function prep(s) {
  if (!s._path) {
    s._outline = outline(s);
    s._path = toPath(s._outline);
    const h = s.w / 2;
    const bb = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of s.pts) {
      if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y;
      if (x > bb[2]) bb[2] = x; if (y > bb[3]) bb[3] = y;
    }
    s._bb = [bb[0] - h, bb[1] - h, bb[2] + h, bb[3] + h];
  }
  return s;
}
const clone = (s, patch) => ({ id: uid(), c: s.c, w: s.w, hl: s.hl, sp: s.sp, pts: s.pts, ...patch });
const plain = (s) => {
  const o = { id: s.id, c: s.c, w: s.w, pts: s.pts };
  if (s.hl) o.hl = 1;
  if (s.sp) o.sp = 1;
  return o;
};
function sanitize(s) {
  if (!s || !Array.isArray(s.pts) || !s.pts.length) return null;
  const pts = s.pts.filter((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]))
    .map((p) => [+p[0], +p[1], isFinite(p[2]) ? +p[2] : 0.5]);
  if (!pts.length) return null;
  return { id: String(s.id || uid()), c: typeof s.c === 'string' ? s.c : '#111111', w: +s.w || 2, hl: !!s.hl, sp: !!s.sp, pts };
}

// ---------------------------------------------------------------- pages
function buildPage(i, w, h) {
  const el = document.createElement('div');
  el.className = 'page';
  const mk = (cls, opts) => {
    const c = document.createElement('canvas');
    c.className = cls;
    c.width = c.height = 0;
    el.appendChild(c);
    return [c, c.getContext('2d', opts)];
  };
  const P = { i, w, h, el, pdfC: null, rs: 0, inkRs: 0, task: null, visible: false, strokes: [], texts: [], selEl: null };
  [P.txtC, P.txtX] = mk('txt'); // text boxes and edited PDF text, below the ink
  [P.hlC, P.hlX] = mk('hl');
  [P.inkC, P.inkX] = mk('ink');
  [P.liveC, P.liveX] = mk('live', { desynchronized: true });
  el.addEventListener('pointerdown', (e) => onDown(e, P));
  el.addEventListener('pointermove', (e) => onMove(e, P));
  el.addEventListener('pointerup', (e) => onUp(e, P));
  el.addEventListener('pointercancel', (e) => onUp(e, P, true));
  el.addEventListener('pointerleave', () => { if (!G) { clearLive(P); hideHover(P); } });
  el.addEventListener('contextmenu', onContextMenu);
  el._P = P;
  pagesEl.appendChild(el);
  return P;
}

function sizePages() {
  for (const P of S.pages) {
    P.el.style.width = P.w * S.zoom + 'px';
    P.el.style.height = P.h * S.zoom + 'px';
  }
  pagesEl.style.setProperty('--total-scale-factor', S.zoom); // pdf.js text layer
  positionSel();
  layoutEditor();
}

const targetScale = (P) => Math.min(S.zoom * dpr(), Math.sqrt(MAX_PIXELS / (P.w * P.h)));

function sizeInk(P, rs) {
  const W = Math.ceil(P.w * rs), H = Math.ceil(P.h * rs);
  for (const c of [P.txtC, P.hlC, P.inkC, P.liveC]) { c.width = W; c.height = H; }
  P.inkRs = rs;
  drawTexts(P);
  drawInk(P);
}

async function renderPage(P) {
  const rs = targetScale(P);
  if (P.inkRs !== rs) sizeInk(P, rs);
  if (S.prefs.tool === 'select') ensureTextLayer(P);
  if (P.rs === rs) return; // already rendered or rendering at this scale
  if (P.task) { P.task.cancel(); P.task = null; }
  P.rs = rs;
  const page = await S.pdf.getPage(P.i + 1);
  if (P.rs !== rs || !P.visible) return;
  const vp = page.getViewport({ scale: rs });
  const c = document.createElement('canvas');
  c.className = 'pdf';
  c.width = Math.ceil(vp.width);
  c.height = Math.ceil(vp.height);
  const task = (P.task = page.render({ canvas: c, viewport: vp }));
  try {
    await task.promise;
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    console.error(err);
  }
  if (P.task !== task) return;
  P.task = null;
  if (P.pdfC) P.pdfC.replaceWith(c);
  else P.el.prepend(c);
  P.pdfC = c;
}

function releasePage(P) {
  if (P.task) { P.task.cancel(); P.task = null; }
  if (P.pdfC) { P.pdfC.width = 0; P.pdfC.remove(); P.pdfC = null; }
  for (const c of [P.txtC, P.hlC, P.inkC, P.liveC]) c.width = c.height = 0;
  P.rs = P.inkRs = 0;
  dropTextLayer(P);
  hideHover(P);
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const P = e.target._P;
    P.visible = e.isIntersecting;
    if (P.visible) renderPage(P);
    else releasePage(P);
  }
}, { root: viewer, rootMargin: '800px 0px' });

let rerenderTimer = 0;
function renderVisibleSoon() {
  clearTimeout(rerenderTimer);
  rerenderTimer = setTimeout(() => S.pages.forEach((P) => P.visible && renderPage(P)), 160);
}

// ---------------------------------------------------------------- ink drawing
function setT(ctx, rs) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(rs, 0, 0, rs, 0, 0);
}
function fillStroke(P, s, dx = 0, dy = 0) {
  const ctx = s.hl ? P.hlX : P.inkX;
  prep(s);
  ctx.fillStyle = s.c;
  if (dx || dy) { ctx.save(); ctx.translate(dx, dy); ctx.fill(s._path); ctx.restore(); }
  else ctx.fill(s._path);
}
function drawInk(P, moving) {
  if (!P.inkRs) return;
  setT(P.hlX, P.inkRs);
  setT(P.inkX, P.inkRs);
  for (const s of P.strokes) {
    if (moving && moving.ids.has(s.id)) fillStroke(P, s, moving.dx, moving.dy);
    else fillStroke(P, s);
  }
}
function clearLive(P) {
  if (P.inkRs) setT(P.liveX, P.inkRs);
}
function drawLiveStroke(P, s) {
  clearLive(P);
  if (!s.pts.length) return;
  P.liveC.classList.toggle('hl', s.hl);
  P.liveX.fillStyle = s.c;
  P.liveX.fill(toPath(outline(s, false)));
}
function drawEraserCursor(P, p) {
  clearLive(P);
  P.liveC.classList.remove('hl');
  const x = P.liveX;
  x.beginPath();
  x.arc(p[0], p[1], S.prefs.eraser.size, 0, Math.PI * 2);
  x.lineWidth = 1 / S.zoom;
  x.strokeStyle = 'rgba(80,80,80,.9)';
  x.stroke();
  x.fillStyle = 'rgba(160,160,160,.15)';
  x.fill();
}
function drawLasso(P, poly) {
  clearLive(P);
  const x = P.liveX;
  P.liveC.classList.remove('hl');
  x.beginPath();
  poly.forEach(([px, py], k) => (k ? x.lineTo(px, py) : x.moveTo(px, py)));
  x.lineWidth = 1.5 / S.zoom;
  x.setLineDash([5 / S.zoom, 4 / S.zoom]);
  x.strokeStyle = '#0e639c';
  x.stroke();
  x.setLineDash([]);
  x.fillStyle = 'rgba(14,99,156,.06)';
  x.fill();
}

// ---------------------------------------------------------------- selection
function setSel(P, ids) {
  clearSel();
  if (!ids.size) return;
  S.sel = { P, ids };
  P.selEl = document.createElement('div');
  P.selEl.className = 'sel';
  const only = ids.size === 1 && P.texts.find((t) => ids.has(t.id));
  if (only && only.k === 'img' && S.prefs.tool === 'sign') P.selEl.classList.add('resizable');
  P.el.appendChild(P.selEl);
  updateSelBox();
}
function updateSelBox(dx = 0, dy = 0) {
  const sel = S.sel;
  if (!sel) return;
  const bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of [...sel.P.strokes, ...sel.P.texts]) {
    if (!sel.ids.has(s.id)) continue;
    const b = s.pts ? prep(s)._bb : prepT(s)._bb;
    bb[0] = Math.min(bb[0], b[0]); bb[1] = Math.min(bb[1], b[1]);
    bb[2] = Math.max(bb[2], b[2]); bb[3] = Math.max(bb[3], b[3]);
  }
  const pad = 4 / S.zoom;
  sel.bb = [bb[0] - pad, bb[1] - pad, bb[2] + pad, bb[3] + pad];
  positionSel(dx, dy);
}
function positionSel(dx = 0, dy = 0) {
  const sel = S.sel;
  if (!sel || !sel.P.selEl) return;
  const z = S.zoom, [x0, y0, x1, y1] = sel.bb, st = sel.P.selEl.style;
  st.left = (x0 + dx) * z + 'px';
  st.top = (y0 + dy) * z + 'px';
  st.width = (x1 - x0) * z + 'px';
  st.height = (y1 - y0) * z + 'px';
}
function clearSel() {
  if (!S.sel) return;
  S.sel.P.selEl?.remove();
  S.sel.P.selEl = null;
  S.sel = null;
}
function selectedStrokes() {
  return S.sel ? S.sel.P.strokes.filter((s) => S.sel.ids.has(s.id)) : [];
}
function selectedTexts() {
  return S.sel ? S.sel.P.texts.filter((t) => S.sel.ids.has(t.id)) : [];
}
// make: new stroke from old one; makeT: new text box from old one
function replaceSelected(make, makeT) {
  const P = S.sel.P, old = selectedStrokes(), oldT = selectedTexts();
  if (!old.length && !oldT.length) return;
  const neu = old.map(make), neuT = oldT.map(makeT);
  const map = new Map([...old.map((s, k) => [s.id, neu[k]]), ...oldT.map((t, k) => [t.id, neuT[k]])]);
  P.strokes = P.strokes.map((s) => map.get(s.id) || s);
  P.texts = P.texts.map((t) => map.get(t.id) || t);
  pushUndo({ p: P.i, del: old, add: neu, tdel: oldT, tadd: neuT });
  drawInk(P);
  drawTexts(P);
  setSel(P, new Set([...neu, ...neuT].map((s) => s.id)));
}
function deleteSelected() {
  if (!S.sel) return;
  const P = S.sel.P, old = selectedStrokes(), oldT = selectedTexts();
  P.strokes = P.strokes.filter((s) => !S.sel.ids.has(s.id));
  P.texts = P.texts.filter((t) => !S.sel.ids.has(t.id));
  clearSel();
  pushUndo({ p: P.i, del: old, add: [], tdel: oldT, tadd: [] });
  drawInk(P);
  drawTexts(P);
}

// ---------------------------------------------------------------- undo / redo
// Action: { p: page, add/del: strokes, tadd/tdel: text items }
function pushUndo(a) {
  if (!a.add.length && !a.del.length && !a.tadd?.length && !a.tdel?.length) return;
  S.undo.push(a);
  if (S.undo.length > 1000) S.undo.shift();
  S.redo.length = 0;
  changed();
}
function applyAction(a, inverse) {
  const P = S.pages[a.p];
  const del = inverse ? a.add : a.del, add = inverse ? a.del : a.add;
  const ids = new Set(del.map((s) => s.id));
  P.strokes = P.strokes.filter((s) => !ids.has(s.id)).concat(add);
  const tdel = (inverse ? a.tadd : a.tdel) || [], tadd = (inverse ? a.tdel : a.tadd) || [];
  if (tdel.length || tadd.length) {
    const tids = new Set(tdel.map((t) => t.id));
    P.texts = P.texts.filter((t) => !tids.has(t.id)).concat(tadd);
    drawTexts(P);
  }
  clearSel();
  drawInk(P);
  if (!P.visible) P.el.scrollIntoView({ block: 'nearest' });
  changed();
}
function undo() {
  if (G) return;
  if (ED) commitEditor();
  const a = S.undo.pop();
  if (a) { applyAction(a, true); S.redo.push(a); updateToolbarState(); }
}
function redo() {
  if (G) return;
  if (ED) commitEditor();
  const a = S.redo.pop();
  if (a) { applyAction(a, false); S.undo.push(a); updateToolbarState(); }
}

// ---------------------------------------------------------------- saving
let saveTimer = 0, saveSeq = 0;
function changed() {
  setStatus('Unsaved');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
  updateToolbarState();
}
function serialize() {
  const pages = { ...S.orphans };
  for (const P of S.pages) if (P.strokes.length) pages[P.i] = P.strokes.map(plain);
  const texts = { ...S.orphanTexts };
  for (const P of S.pages) if (P.texts.length) texts[P.i] = P.texts.map(plainT);
  return { format: 'pdf-ink', version: 2, pdf: S.name, pages, texts };
}
function saveNow() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  vscode.postMessage({ type: 'save', seq: ++saveSeq, ink: serialize() });
  setStatus('Saving…');
}
window.addEventListener('pagehide', () => { commitEditor(); saveNow(); });
document.addEventListener('visibilitychange', () => document.hidden && saveNow());

let prefsTimer = 0;
function savePrefs() {
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => vscode.postMessage({ type: 'prefs', prefs: S.prefs }), 300);
}
let viewTimer = 0;
function saveView() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    const P = S.pages[S.curPage];
    if (!P) return;
    const frac = (viewer.scrollTop - P.el.offsetTop) / P.el.offsetHeight;
    vscode.postMessage({ type: 'view', view: { zoom: S.zoom, page: P.i, frac: r3(frac) } });
  }, 500);
}

// ---------------------------------------------------------------- pointer input
function pagePt(e, rect) {
  return [r2((e.clientX - rect.left) / S.zoom), r2((e.clientY - rect.top) / S.zoom)];
}
function pressure(e) {
  return e.pointerType === 'pen' && e.pressure > 0 ? r3(e.pressure) : 0.5;
}
function events(e) {
  const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  return list.length ? list : [e];
}

function onDown(e, P) {
  if (G) return;
  if (e.target.closest('.txtEdit')) return; // typing in an open text box
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur(); // tool keys work again after drawing
  const isTouch = e.pointerType === 'touch';
  const wantsPan = S.prefs.tool === 'hand' || spaceHeld || e.button === 1 || (isTouch && S.prefs.penOnly);
  if (!wantsPan && S.prefs.tool === 'select') { // the browser's own text selection on the pdf.js text layer
    if (e.button === 0) P.tl?.div.classList.add('selecting');
    return;
  }
  if (!wantsPan && e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  P.el.setPointerCapture(e.pointerId);
  if (wantsPan) {
    G = { tool: 'pan', P, id: e.pointerId, x: e.clientX, y: e.clientY };
    document.body.classList.add('panning');
    return;
  }
  // Pen with eraser end / barrel eraser button erases regardless of tool.
  let tool = S.prefs.tool;
  if (e.pointerType === 'pen' && (e.button === 5 || e.buttons & 32)) tool = 'eraser';
  const rect = P.el.getBoundingClientRect();
  const p = pagePt(e, rect);
  G = { tool, P, id: e.pointerId, rect };
  document.body.dataset.gesture = tool; // keeps the cursor even when the pen leaves the page mid-stroke

  if (tool !== 'lasso' && tool !== 'text' && tool !== 'sign') clearSel();
  if (tool === 'pen' || tool === 'highlighter') {
    const pr = S.prefs[tool];
    G.stroke = { id: uid(), c: pr.color, w: pr.size, hl: tool === 'highlighter', sp: e.pointerType !== 'pen', pts: [] };
    G.smooth = S.prefs.smooth;
    addPoints(e);
  } else if (tool === 'eraser') {
    G.added = new Map();
    G.removed = new Map();
    G.last = p;
    eraseSeg(P, p, p);
    drawEraserCursor(P, p);
  } else if (tool === 'text') {
    G.start = p;
    G.item = hitText(P, p, 'box');
    G.dx = G.dy = 0;
    G.hadSel = !!S.sel;
    G.wasSel = !!(G.item && S.sel && S.sel.P === P && S.sel.ids.has(G.item.id));
    if (S.sel && !G.wasSel) clearSel();
  } else if (tool === 'retext') {
    G.start = p;
  } else if (tool === 'sign') {
    G.start = p;
    G.dx = G.dy = 0;
    const sel = S.sel && S.sel.P === P && S.sel.ids.size === 1 ? selectedTexts()[0] : null;
    if (sel && sel.k === 'img' && Math.hypot(p[0] - sel.x - sel.w, p[1] - sel.y - sel.h) * S.zoom < 14) G.resize = sel; // corner handle
    G.item = G.resize || hitText(P, p, 'img');
    G.hadSel = !!S.sel;
    G.wasSel = !!(G.item && S.sel && S.sel.P === P && S.sel.ids.has(G.item.id));
    if (S.sel && !G.wasSel) clearSel();
  } else if (tool === 'lasso') {
    if (S.sel && S.sel.P === P && pointInBox(p, S.sel.bb)) {
      G.mode = 'move';
      G.start = p;
      G.dx = G.dy = 0;
    } else {
      clearSel();
      G.mode = 'lasso';
      G.poly = [p];
    }
  }
}

const pointInBox = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];

function addPoints(e) {
  const pts = G.stroke.pts;
  for (const ev of events(e)) {
    const [x, y] = pagePt(ev, G.rect);
    const last = pts[pts.length - 1];
    if (last && last[0] === x && last[1] === y) continue;
    pts.push([x, y, pressure(ev)]);
  }
  scheduleLive();
}

let liveRaf = 0;
function scheduleLive() {
  if (liveRaf) return;
  liveRaf = requestAnimationFrame(() => {
    liveRaf = 0;
    if (G && G.stroke) drawLiveStroke(G.P, { ...G.stroke, pts: smoothPts(G.stroke.pts, G.smooth) });
  });
}

function onMove(e, P) {
  if (!G) {
    if (S.prefs.tool === 'eraser' && e.pointerType !== 'touch' && P.inkRs)
      drawEraserCursor(P, pagePt(e, P.el.getBoundingClientRect()));
    else if (S.prefs.tool === 'retext' && e.pointerType !== 'touch' && !(ED && ED.P === P))
      hoverLine(P, pagePt(e, P.el.getBoundingClientRect()));
    return;
  }
  if (e.pointerId !== G.id) return;
  if (G.tool === 'pan') {
    viewer.scrollBy(G.x - e.clientX, G.y - e.clientY);
    G.x = e.clientX;
    G.y = e.clientY;
    return;
  }
  G.rect = P.el.getBoundingClientRect();
  if (G.stroke) return addPoints(e);
  if (G.tool === 'eraser') {
    for (const ev of events(e)) {
      const p = pagePt(ev, G.rect);
      eraseSeg(P, G.last, p);
      G.last = p;
    }
    drawEraserCursor(P, G.last);
  } else if (G.mode === 'lasso') {
    const p = pagePt(e, G.rect), last = G.poly[G.poly.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) * S.zoom >= 2) G.poly.push(p);
    drawLasso(P, G.poly);
  } else if (G.mode === 'move') {
    const p = pagePt(e, G.rect);
    G.dx = p[0] - G.start[0];
    G.dy = p[1] - G.start[1];
    drawInk(P, { ids: S.sel.ids, dx: G.dx, dy: G.dy });
    drawTexts(P, { ids: S.sel.ids, dx: G.dx, dy: G.dy });
    positionSel(G.dx, G.dy);
  } else if (G.tool === 'sign' && G.resize) {
    const p = pagePt(e, G.rect), t = G.resize;
    const w = Math.max(16, t.w + p[0] - G.start[0]);
    G.size = { id: t.id, w, h: (w * t.h) / t.w }; // keep the aspect ratio
    drawTexts(P, { ids: new Set(), size: G.size });
    if (P.selEl) { P.selEl.style.width = (G.size.w + (8 / S.zoom)) * S.zoom + 'px'; P.selEl.style.height = (G.size.h + (8 / S.zoom)) * S.zoom + 'px'; }
  } else if ((G.tool === 'text' || G.tool === 'sign') && G.item) {
    const p = pagePt(e, G.rect);
    G.dx = p[0] - G.start[0];
    G.dy = p[1] - G.start[1];
    if (!G.moving && Math.hypot(G.dx, G.dy) * S.zoom > 4) G.moving = true;
    if (G.moving) {
      drawTexts(P, { ids: new Set([G.item.id]), dx: G.dx, dy: G.dy });
      if (G.wasSel) positionSel(G.dx, G.dy);
    }
  }
}

function onUp(e, P, cancelled = false) {
  if (!G || e.pointerId !== G.id) return;
  const g = G;
  G = null;
  delete document.body.dataset.gesture;
  if (P.el.hasPointerCapture(e.pointerId)) P.el.releasePointerCapture(e.pointerId);
  if (g.tool === 'pan') {
    document.body.classList.remove('panning');
    saveView();
    return;
  }
  if (g.stroke) {
    cancelAnimationFrame(liveRaf);
    liveRaf = 0;
    clearLive(P);
    if (!cancelled && g.stroke.pts.length) {
      if (g.smooth > 0 && g.stroke.pts.length > 2) {
        // keep every 2nd resampled point (1 pt spacing) so the sidecar stays small
        const sm = smoothPts(g.stroke.pts, g.smooth);
        g.stroke.pts = sm.filter((_, i) => i % 2 === 0 || i === sm.length - 1);
      }
      const s = prep(g.stroke);
      P.strokes.push(s);
      fillStroke(P, s);
      pushUndo({ p: P.i, add: [s], del: [] });
    }
  } else if (g.tool === 'eraser') {
    if (e.pointerType === 'touch') clearLive(P);
    pushUndo({ p: P.i, add: [...g.added.values()], del: [...g.removed.values()] });
  } else if (g.mode === 'lasso') {
    clearLive(P);
    if (g.poly.length > 2) selectInPoly(P, g.poly);
  } else if (g.mode === 'move') {
    const { dx, dy } = g;
    if (Math.abs(dx) + Math.abs(dy) > 0.01 && !cancelled) {
      replaceSelected((s) => clone(s, { pts: s.pts.map(([x, y, p]) => [r2(x + dx), r2(y + dy), p]) }),
        (t) => ({ ...plainT(t), id: uid(), x: r2(t.x + dx), y: r2(t.y + dy) }));
    } else {
      drawInk(P);
      drawTexts(P);
      positionSel();
    }
  } else if (g.tool === 'text') {
    // click a box: select it · drag: move it · click the selected box again: edit it
    // click empty space: deselect, or (nothing selected) start a new box
    if (cancelled) { drawTexts(P); positionSel(); return; }
    if (g.moving) {
      const neu = { ...plainT(g.item), id: uid(), x: r2(g.item.x + g.dx), y: r2(g.item.y + g.dy) };
      pushText(P, [neu], [g.item]);
      drawTexts(P);
      setSel(P, new Set([neu.id]));
    } else if (g.item && g.wasSel) {
      clearSel();
      openEditor(P, g.item, g.item);
    } else if (g.item) setSel(P, new Set([g.item.id]));
    else if (g.hadSel) clearSel();
    else openEditor(P, newBox(P, g.start), null);
    renderToolbar();
  } else if (g.tool === 'retext') {
    if (!cancelled) retextAt(P, g.start);
  } else if (g.tool === 'sign') {
    // click a signature: select it · drag: move · drag the corner: resize · empty space: place one
    if (cancelled) { drawTexts(P); updateSelBox(); return; }
    let neu = null;
    if (g.resize && g.size) neu = { ...plainT(g.resize), id: uid(), w: r2(g.size.w), h: r2(g.size.h) };
    else if (g.moving) neu = { ...plainT(g.item), id: uid(), x: r2(g.item.x + g.dx), y: r2(g.item.y + g.dy) };
    if (neu) {
      pushText(P, [neu], [g.item]);
      drawTexts(P);
      setSel(P, new Set([neu.id]));
    } else if (g.item) { if (!g.wasSel) setSel(P, new Set([g.item.id])); }
    else if (g.hadSel) clearSel();
    else if (S.signature) {
      const sig = S.signature, w = Math.min(150, P.w * 0.3), h = (w * sig.h) / sig.w;
      neu = { id: uid(), k: 'img', x: r2(g.start[0] - w / 2), y: r2(g.start[1] - h / 2), w: r2(w), h: r2(h), src: sig.src };
      pushText(P, [neu], []);
      drawTexts(P);
      setSel(P, new Set([neu.id]));
    } else pickSignature();
  }
}

function selectInPoly(P, poly) {
  const ids = new Set();
  for (const s of P.strokes) {
    let inside = 0;
    for (const p of s.pts) if (pointInPoly(p, poly)) inside++;
    if (inside / s.pts.length >= 0.5) ids.add(s.id);
  }
  for (const t of P.texts) {
    if (t.k === 'edit') continue; // edited PDF text stays where the original was
    const b = prepT(t)._bb;
    if (pointInPoly([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], poly)) ids.add(t.id);
  }
  setSel(P, ids);
}

// Erase along segment a→b on page P (eraser radius in pt).
function eraseSeg(P, a, b) {
  const r = S.prefs.eraser.size;
  const partial = S.prefs.eraser.mode === 'partial';
  const ebb = [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r];
  let touched = false;
  const next = [];
  for (const s of P.strokes) {
    if (!bbOverlap(prep(s)._bb, ebb)) { next.push(s); continue; }
    if (partial) {
      const pieces = splitStroke(s, a, b, r);
      if (!pieces) { next.push(s); continue; }
      gRemove(s);
      for (const n of pieces) { G.added.set(n.id, n); next.push(n); }
      touched = true;
    } else if (hitStroke(s, a, b, r)) {
      gRemove(s);
      touched = true;
    } else next.push(s);
  }
  if (touched) {
    P.strokes = next;
    drawInk(P);
  }
}
function gRemove(s) {
  if (G.added.has(s.id)) G.added.delete(s.id);
  else G.removed.set(s.id, s);
}
function hitStroke(s, a, b, r) {
  const thr = r + s.w / 2, pts = s.pts;
  if (pts.length === 1) return distPtSeg(pts[0], a, b) <= thr;
  for (let i = 1; i < pts.length; i++) if (segSegDist(pts[i - 1], pts[i], a, b) <= thr) return true;
  return false;
}
// Cut the parts of s within the eraser's reach. Returns null if untouched,
// else the remaining pieces (possibly none). Only segments near the eraser
// are resampled, so the rest of the stroke keeps its original points.
function splitStroke(s, a, b, r) {
  const thr = r + s.w / 2;
  const pieces = [];
  let run = [], hit = false;
  const visit = (p) => {
    if (distPtSeg(p, a, b) > thr) run.push(p);
    else { hit = true; if (run.length) pieces.push(run); run = []; }
  };
  const pts = s.pts;
  visit(pts[0]);
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1], p1 = pts[i];
    if (segSegDist(p0, p1, a, b) <= thr) {
      const n = Math.ceil(Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / Math.max(0.3, thr / 4));
      for (let k = 1; k < n; k++) visit(lerpPt(p0, p1, k / n));
    }
    visit(p1);
  }
  if (!hit) return null;
  if (run.length) pieces.push(run);
  return pieces.filter((pp) => pp.length >= 2).map((pp) => prep(clone(s, { pts: pp })));
}

// ---------------------------------------------------------------- zoom / scroll
function setZoom(z, ax, ay) {
  z = clamp(z, ZOOM_MIN, ZOOM_MAX);
  if (Math.abs(z - S.zoom) < 1e-4) return;
  if (ax === undefined) { ax = viewer.clientWidth / 2; ay = viewer.clientHeight / 2; }
  const k = z / S.zoom;
  const sx = viewer.scrollLeft + ax, sy = viewer.scrollTop + ay;
  S.zoom = z;
  sizePages();
  viewer.scrollLeft = sx * k - ax;
  viewer.scrollTop = sy * k - ay;
  updateToolbarState();
  renderVisibleSoon();
  saveView();
}
function fitWidth() {
  const maxW = Math.max(...S.pages.map((P) => P.w));
  setZoom((viewer.clientWidth - 48) / maxW);
}
viewer.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return; // trackpad pinch arrives as ctrl+wheel
  e.preventDefault();
  const r = viewer.getBoundingClientRect();
  setZoom(S.zoom * Math.exp(-clamp(e.deltaY, -50, 50) * 0.01), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

let scrollRaf = 0;
viewer.addEventListener('scroll', () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    const mid = viewer.scrollTop + viewer.clientHeight / 2;
    let cur = 0;
    for (const P of S.pages) { if (P.el.offsetTop <= mid) cur = P.i; else break; }
    if (cur !== S.curPage) { S.curPage = cur; updateToolbarState(); }
    saveView();
  });
});

// ---------------------------------------------------------------- keyboard
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'f') { e.preventDefault(); openFind(); return; }
  if ((mod && k === 'g') || e.key === 'F3') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); return; }
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  if (mod && k === 'c') { copySelection(e); return; }
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (mod && k === 's') { e.preventDefault(); if (saveTimer) saveNow(); return; }
  if (mod || e.altKey) return;
  if (e.key === ' ') { e.preventDefault(); if (!spaceHeld) { spaceHeld = true; document.body.dataset.tool = 'hand'; } return; }
  const tools = { p: 'pen', h: 'highlighter', e: 'eraser', l: 'lasso', s: 'lasso', v: 'hand', i: 'select', t: 'text', r: 'retext', g: 'sign' };
  if (tools[k]) return setTool(tools[k]);
  if (e.key === 'Delete' || e.key === 'Backspace') return deleteSelected();
  if (e.key === 'Escape') {
    if (!tocEl.hidden) return closeToc();
    if (S.sel) return clearSel();
    if (!findEl.hidden) return closeFind();
    return;
  }
  if (k === '+' || k === '=') return setZoom(S.zoom * 1.2);
  if (k === '-') return setZoom(S.zoom / 1.2);
  if (k === '0') return fitWidth();
});
window.addEventListener('keyup', (e) => {
  if (e.key === ' ') { spaceHeld = false; document.body.dataset.tool = S.prefs.tool; }
});
window.addEventListener('blur', () => { spaceHeld = false; document.body.dataset.tool = S.prefs.tool; });

// ---------------------------------------------------------------- toolbar
const I = {
  pen: '<svg viewBox="0 0 24 24"><path d="M4 20l4.5-1L19 8.5 15.5 5 5 15.5z"/><path d="M13.5 7l3.5 3.5"/></svg>',
  highlighter: '<svg viewBox="0 0 24 24"><path d="M9 17l-2.5 2.5H3V16l2.5-2.5"/><path d="M5.5 13.5L15 4l5 5-9.5 9.5z"/><path d="M14 21h7"/></svg>',
  eraser: '<svg viewBox="0 0 24 24"><path d="M8.5 20h11"/><path d="M4.5 15.5l10-10 5 5-9 9.5h-3.5z"/><path d="M9.5 10.5l5 5"/></svg>',
  lasso: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="10" rx="8" ry="5.5" stroke-dasharray="3 2.6"/><path d="M8.5 15c-1.5 2.5-.5 5.5 2.5 5.5"/></svg>',
  hand: '<svg viewBox="0 0 24 24"><path d="M8 13V6a1.5 1.5 0 013 0v5M11 11V4.5a1.5 1.5 0 013 0V11M14 11V6a1.5 1.5 0 013 0v7c0 4.5-2.5 7.5-6 7.5-2.6 0-4-1.4-5.4-3.8L3.8 13a1.5 1.5 0 012.6-1.5L8 14"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/></svg>',
  export: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 20.5h14"/></svg>',
  toc: '<svg viewBox="0 0 24 24"><path d="M4 6h.01M4 12h.01M4 18h.01M8.5 6H20M8.5 12H20M8.5 18H20"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" class="small"><path d="M7 10l5 5 5-5"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5.5 5.5"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  select: '<svg viewBox="0 0 24 24"><path d="M9 4.5c1.6 0 3 .8 3 2.5v10c0 1.7 1.4 2.5 3 2.5M15 4.5c-1.6 0-3 .8-3 2.5M9 19.5c1.6 0 3-.8 3-2.5M9.5 12h5"/></svg>',
  text: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2" stroke-dasharray="3 2.4"/><path d="M8.5 9h7M12 9v7"/></svg>',
  move: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>',
  sign: '<svg viewBox="0 0 24 24"><path d="M3 17c2.5-4 4-9 2.5-9S3 15 6 15.5 9.5 10 10.5 11s-1 4 .5 4 2.5-3 3.5-2.5S14.5 15 16 15h1"/><path d="M3 20.5h18"/><path d="M15.5 9.5l4-4 1.5 1.5-4 4-2 .5z"/></svg>',
  retext: '<svg viewBox="0 0 24 24"><path d="M3.5 5.5h10M8.5 5.5V18"/><path d="M13 20l.8-3.3 5.7-5.7 2.5 2.5-5.7 5.7z"/></svg>',
};

function setTool(t) {
  if (S.prefs.tool === t) return;
  if (G) return;
  if (ED) commitEditor();
  if (S.prefs.tool === 'select') window.getSelection()?.removeAllRanges();
  S.prefs.tool = t;
  if (t !== 'lasso') clearSel();
  document.body.dataset.tool = t;
  if (t === 'sign' && !S.signature) pickSignature();
  S.pages.forEach((P) => { clearLive(P); hideHover(P); });
  if (t === 'select') S.pages.forEach((P) => P.visible && ensureTextLayer(P));
  renderToolbar();
  savePrefs();
}

function renderToolbar() {
  const t = S.prefs.tool;
  const btn = (a, html, title, on = false) => `<button data-a="${a}" title="${title}" class="${on ? 'on' : ''}">${html}</button>`;
  const sep = '<span class="sep"></span>';
  let h = '';
  h += btn('toc', I.toc + I.chevron, 'Table of contents', !tocEl.hidden);
  h += sep;
  h += btn('tool:pen', I.pen, 'Pen (P)', t === 'pen');
  h += btn('tool:highlighter', I.highlighter, 'Highlighter (H)', t === 'highlighter');
  h += btn('tool:eraser', I.eraser, 'Eraser (E) – pen eraser end also works', t === 'eraser');
  h += btn('tool:lasso', I.lasso, 'Lasso select (L): drag to move, Delete to remove, swatch to recolor', t === 'lasso');
  h += btn('tool:hand', I.hand, 'Pan (V, or hold Space)', t === 'hand');
  h += btn('tool:select', I.select, 'Select text (I): drag over the PDF text, ⌘C or right-click copies', t === 'select');
  h += sep;
  h += btn('tool:text', I.text, 'Text box (T): click empty space to type · click a box to select it, drag to move, click again to edit', t === 'text');
  h += btn('tool:retext', I.retext, 'Edit PDF text (R): click a line to change it', t === 'retext');
  h += btn('tool:sign', I.sign, 'Signature (G): click to place your signature', t === 'sign');
  h += sep;
  const pal = t === 'highlighter' ? 'highlighter' : t === 'pen' || t === 'lasso' || t === 'text' || ED ? 'pen' : null;
  if (pal) {
    const cur = ED ? ED.item.c : t === 'text' ? selBox()?.c ?? S.prefs.text.color : S.prefs[pal].color;
    for (const c of PALETTE[pal])
      h += `<button class="swatch${c === cur ? ' on' : ''}" data-a="color:${c}" style="background:${c}" title="${c}"></button>`;
    h += `<input type="color" id="customColor" value="${cur}" title="Custom color">`;
  }
  if (SIZE_RANGE[t] && (t !== 'retext' || ED)) {
    const [mn, mx, st] = SIZE_RANGE[t];
    h += `${pal ? sep : ''}<input type="range" id="size" min="${mn}" max="${mx}" step="${st}" value="${sizeVal()}" title="${ED || t === 'text' ? 'Font size (pt)' : 'Size (pt)'}"><span class="label" id="sizeLabel"></span>`;
  }
  if (t === 'sign') {
    if (S.signature) h += `<img class="sigThumb" src="${S.signature.src}" alt="">` + btn('sigUpload', 'Change…', 'Use a different signature image');
    else h += btn('sigUpload', 'Upload signature…', 'PNG with a transparent background, or a photo/scan on white paper');
    h += `<span class="hint">${S.signature ? 'Click to place · drag to move · corner to resize · Delete removes' : ''}</span>`;
  }
  if (t === 'select') h += '<span class="hint">Drag over text · ⌘C or right-click to copy</span>';
  if (t === 'retext' && !ED) h += '<span class="hint">Click a line of PDF text to change it</span>';
  if (t === 'pen' || t === 'highlighter')
    h += `<span class="sep"></span><span class="label" title="Stroke smoothing">Smooth</span><input type="range" id="smooth" min="0" max="1" step="0.05" value="${S.prefs.smooth}" title="Stroke smoothing (0 = raw input)">`;
  if (t === 'eraser')
    h += btn('eraserMode', S.prefs.eraser.mode === 'partial' ? 'Partial' : 'Whole stroke', 'Eraser mode: whole stroke ↔ partial (cuts strokes)');
  h += sep;
  h += btn('undo', I.undo, 'Undo (⌘Z)') + btn('redo', I.redo, 'Redo (⇧⌘Z)');
  h += sep;
  h += btn('zoomOut', '−', 'Zoom out (-)') + '<span class="label" id="zoomLabel"></span>' + btn('zoomIn', '+', 'Zoom in (+)') + btn('fit', 'Fit', 'Fit width (0)');
  h += sep;
  h += btn('penOnly', 'Pen only', 'Ignore touch for drawing (touch scrolls). Palm rejection for pen tablets.', S.prefs.penOnly);
  h += btn('settings', I.gear, 'Settings: where the ink files are saved', !setEl.hidden);
  h += btn('export', I.export + 'Export', 'Export a PDF with the ink baked in');
  h += btn('find', I.search, 'Find in PDF (⌘F)', !findEl.hidden);
  h += '<span class="spacer"></span><span class="label" id="pageLabel"></span><span class="sep"></span><span id="status"></span>';
  $('#toolbar').innerHTML = h;
  updateToolbarState();
}

function updateToolbarState() {
  const q = (s) => $('#toolbar ' + s);
  const set = (s, fn) => { const el = q(s); if (el) fn(el); };
  set('[data-a=undo]', (el) => (el.disabled = !S.undo.length));
  set('[data-a=redo]', (el) => (el.disabled = !S.redo.length));
  set('#zoomLabel', (el) => (el.textContent = Math.round(S.zoom * 100) + '%'));
  set('#pageLabel', (el) => (el.textContent = S.pages.length ? `${S.curPage + 1} / ${S.pages.length}` : ''));
  set('#sizeLabel', (el) => (el.textContent = sizeVal()));
  set('#status', (el) => { el.textContent = S.status; el.classList.toggle('err', S.statusErr); });
}
function setStatus(text, err = false) {
  S.status = text;
  S.statusErr = err;
  updateToolbarState();
}

const toolbar = $('#toolbar');
toolbar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); }); // keep keyboard focus off buttons
toolbar.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-a]');
  if (!b) return;
  const [a, arg] = b.dataset.a.split(':');
  if (a === 'tool') setTool(arg);
  else if (a === 'toc') tocEl.hidden ? openToc() : closeToc();
  else if (a === 'find') findEl.hidden ? openFind() : closeFind();
  else if (a === 'color') pickColor(arg);
  else if (a === 'undo') undo();
  else if (a === 'redo') redo();
  else if (a === 'zoomIn') setZoom(S.zoom * 1.2);
  else if (a === 'zoomOut') setZoom(S.zoom / 1.2);
  else if (a === 'fit') fitWidth();
  else if (a === 'eraserMode') {
    S.prefs.eraser.mode = S.prefs.eraser.mode === 'partial' ? 'stroke' : 'partial';
    renderToolbar();
    savePrefs();
  } else if (a === 'penOnly') {
    S.prefs.penOnly = !S.prefs.penOnly;
    renderToolbar();
    savePrefs();
  } else if (a === 'settings') setEl.hidden ? openSettings() : closeSettings();
  else if (a === 'sigUpload') pickSignature();
  else if (a === 'export') exportPdf();
});
toolbar.addEventListener('input', (e) => {
  if (e.target.id === 'size') {
    const v = +e.target.value;
    if (ED) setEditorSize(v);
    if (S.prefs[S.prefs.tool]) S.prefs[S.prefs.tool].size = v;
    updateToolbarState();
    savePrefs();
  } else if (e.target.id === 'smooth') {
    S.prefs.smooth = +e.target.value;
    savePrefs();
  } else if (e.target.id === 'customColor') {
    pickColor(e.target.value, true);
  }
});
toolbar.addEventListener('change', (e) => {
  if (e.target.id === 'size' && !ED && S.prefs.tool === 'text' && S.sel) {
    const fs = +e.target.value;
    replaceSelected((s) => s, (x) => ({ ...plainT(x), id: uid(), fs }));
  }
  if (e.target.id === 'size' || e.target.id === 'smooth') e.target.blur();
  if (ED) ED.ta.focus(); // keep typing after changing size/color
});

function pickColor(c, fromInput = false) {
  const t = S.prefs.tool;
  if (ED) {
    ED.item.c = c;
    layoutEditor();
  }
  if (t === 'text' || t === 'retext') {
    if (!ED && t === 'text' && S.sel) replaceSelected((s) => s, (x) => ({ ...plainT(x), id: uid(), c }));
    if (t === 'text') { S.prefs.text.color = c; savePrefs(); }
    if (!fromInput) renderToolbar();
    return;
  }
  if (t === 'lasso' && S.sel) {
    const hl = selectedStrokes().length > 0 && selectedStrokes().every((s) => s.hl);
    replaceSelected((s) => clone(s, { c }), (x) => ({ ...plainT(x), id: uid(), c }));
    if (hl) return;
  }
  const pal = t === 'highlighter' ? 'highlighter' : 'pen';
  S.prefs[pal].color = c;
  savePrefs();
  if (!fromInput) renderToolbar();
}

// ---------------------------------------------------------------- navigation
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Scroll so that page i is at the top; yPdf (PDF space, origin bottom-left) targets a spot on it.
function goToPage(i, yPdf = null) {
  const P = S.pages[i];
  if (!P) return;
  const y = yPdf != null && isFinite(yPdf) ? clamp(P.vp.convertToViewportPoint(0, yPdf)[1], 0, P.h) : 0;
  viewer.scrollTop = P.el.offsetTop + y * S.zoom - 12;
}

// ---------------------------------------------------------------- table of contents
// The PDF's own outline (bookmarks) as a dropdown. Page numbers shown are PDF page
// indices + 1, i.e. what the toolbar counter shows.
const tocEl = document.createElement('div');
tocEl.id = 'toc';
tocEl.hidden = true;
tocEl.innerHTML = '<input id="tocFilter" placeholder="Filter…" spellcheck="false" autocomplete="off"><div id="tocList"></div>';
document.body.appendChild(tocEl);
const T = { tree: [], flat: [], loading: null };

async function resolveDest(dest) {
  try {
    if (typeof dest === 'string') dest = await S.pdf.getDestination(dest);
    if (!Array.isArray(dest)) return { page: -1, y: null };
    const ref = dest[0];
    const page = ref && typeof ref === 'object' ? await S.pdf.getPageIndex(ref) : Number.isInteger(ref) ? ref : -1;
    const kind = dest[1] && dest[1].name;
    const y = kind === 'XYZ' ? dest[3] : kind === 'FitH' || kind === 'FitBH' ? dest[2] : null;
    return { page, y };
  } catch {
    return { page: -1, y: null };
  }
}
async function loadToc() {
  const ol = (await S.pdf.getOutline().catch(() => null)) || [];
  const flat = [];
  const conv = (list, depth, parent) => list.map((o) => {
    const n = { title: (o.title || '').replace(/\s+/g, ' ').trim() || 'Untitled', depth, parent, dest: o.dest, page: -1, y: null, open: false, idx: flat.length };
    flat.push(n);
    n.kids = conv(o.items || [], depth + 1, n);
    return n;
  });
  T.tree = conv(ol, 0, null);
  await Promise.all(flat.map(async (n) => Object.assign(n, await resolveDest(n.dest))));
  T.flat = flat;
}
function currentTocNode() {
  let cur = null;
  for (const n of T.flat) if (n.page >= 0 && n.page <= S.curPage && (!cur || n.page >= cur.page)) cur = n;
  return cur;
}
function renderToc() {
  const list = $('#tocList');
  if (!T.flat.length) { list.innerHTML = '<div class="empty">This PDF has no table of contents.</div>'; return; }
  const f = $('#tocFilter').value.trim().toLowerCase();
  const cur = currentTocNode();
  const row = (n, depth) => {
    const tw = n.kids.length && !f ? `<span class="tw" data-t="${n.idx}">${n.open ? '▾' : '▸'}</span>` : '<span class="tw"></span>';
    return `<div class="row${n === cur ? ' cur' : ''}${n.page < 0 ? ' dead' : ''}" data-i="${n.idx}" style="padding-left:${4 + depth * 14}px">` +
      `${tw}<span class="tt" title="${esc(n.title)}">${esc(n.title)}</span><span class="pg">${n.page >= 0 ? n.page + 1 : ''}</span></div>`;
  };
  let h = '';
  if (f) { for (const n of T.flat) if (n.title.toLowerCase().includes(f)) h += row(n, 0); }
  else {
    const walk = (l) => l.forEach((n) => { h += row(n, n.depth); if (n.open) walk(n.kids); });
    walk(T.tree);
  }
  list.innerHTML = h || '<div class="empty">No matching entries.</div>';
}
async function openToc() {
  if (!S.pdf) return;
  tocEl.hidden = false;
  renderToolbar();
  const input = $('#tocFilter');
  input.value = '';
  if (!T.loading) { $('#tocList').innerHTML = '<div class="empty">Loading…</div>'; T.loading = loadToc(); }
  await T.loading;
  if (tocEl.hidden) return;
  for (let n = currentTocNode()?.parent; n; n = n.parent) n.open = true; // unfold down to where we are
  renderToc();
  $('#tocList .cur')?.scrollIntoView({ block: 'center' });
  input.focus();
}
function closeToc() {
  if (tocEl.hidden) return;
  tocEl.hidden = true;
  if (document.activeElement === $('#tocFilter')) document.activeElement.blur();
  renderToolbar();
}
function pickToc(n) {
  if (n.page < 0) return;
  goToPage(n.page, n.y);
  closeToc();
}
tocEl.addEventListener('click', (e) => {
  const tw = e.target.closest('.tw[data-t]');
  if (tw) { const n = T.flat[+tw.dataset.t]; n.open = !n.open; renderToc(); return; }
  const r = e.target.closest('.row');
  if (r) pickToc(T.flat[+r.dataset.i]);
});
$('#tocFilter').addEventListener('input', renderToc);
$('#tocFilter').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeToc(); }
  else if (e.key === 'Enter') { const r = $('#tocList .row:not(.dead)'); if (r) pickToc(T.flat[+r.dataset.i]); }
});
// Click outside closes the dropdown, and that click doesn't draw on the page.
window.addEventListener('pointerdown', (e) => {
  if (tocEl.hidden || tocEl.contains(e.target) || e.target.closest('[data-a=toc]')) return;
  closeToc();
  if (e.target.closest('.page')) { e.stopPropagation(); e.preventDefault(); }
}, true);

// ---------------------------------------------------------------- settings panel
// Plain-words front end for the `pdfInk.inkFolder` setting; the extension host writes it
// (this project → .vscode/settings.json, all projects → user settings) and moves the ink file.
const setEl = document.createElement('div');
setEl.id = 'settings';
setEl.hidden = true;
setEl.innerHTML = `
  <div class="h">Where should the ink be saved?</div>
  <div class="sub">Your handwriting and text for a PDF are saved in a small <code>.ink.json</code> file. The PDF itself is never changed.</div>
  <label class="opt"><input type="radio" name="loc" value="next"><span><b>Next to the PDF</b><small>notes/a.pdf → notes/a.pdf.ink.json</small></span></label>
  <label class="opt"><input type="radio" name="loc" value="project"><span><b>In a folder inside the project</b><small>keeps your PDF folders tidy; same sub-folders inside</small></span></label>
  <div class="field" data-loc="project"><input id="setProject" spellcheck="false" autocomplete="off" placeholder=".pdf-ink"></div>
  <label class="opt"><input type="radio" name="loc" value="fixed"><span><b>In one fixed folder</b><small>anywhere on your computer, e.g. outside all projects</small></span></label>
  <div class="field" data-loc="fixed"><input id="setFixed" spellcheck="false" autocomplete="off" placeholder="~/PDF Ink"><button data-s="pick">Choose…</button></div>
  <div class="scope"><span class="lbl">Use this for</span>
    <label><input type="radio" name="scope" value="workspace"><span id="setProj">this project</span></label>
    <label><input type="radio" name="scope" value="global"><span>all projects</span></label></div>
  <div class="cur">This PDF's ink: <code id="setPath">…</code><div id="setNote"></div></div>
  <div class="btns"><button data-s="all" class="link">All settings…</button><span class="spacer"></span>
    <button data-s="close">Close</button><button data-s="apply" class="primary">Apply</button></div>`;
document.body.appendChild(setEl);
const setQ = (s) => setEl.querySelector(s);
const radio = (name) => setEl.querySelector(`input[name=${name}]:checked`)?.value;
const isAbs = (v) => v.startsWith('/') || v.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(v);

function openSettings() {
  closeToc();
  setEl.hidden = false;
  renderToolbar();
  const b = $('#toolbar [data-a=settings]')?.getBoundingClientRect();
  const w = setEl.offsetWidth;
  setEl.style.left = clamp(b ? b.right - w : innerWidth - w - 8, 6, innerWidth - w - 6) + 'px';
  setQ('#setNote').textContent = '';
  vscode.postMessage({ type: 'getSettings' });
}
function closeSettings() {
  if (setEl.hidden) return;
  setEl.hidden = true;
  if (setEl.contains(document.activeElement)) document.activeElement.blur();
  renderToolbar();
}
function syncFields() {
  const loc = radio('loc');
  setEl.querySelectorAll('.field').forEach((f) => f.classList.toggle('off', f.dataset.loc !== loc));
}
function fillSettings(m) {
  const v = String(m.value || '');
  const loc = !v ? 'next' : isAbs(v) ? 'fixed' : 'project';
  setQ(`input[name=loc][value=${loc}]`).checked = true;
  if (loc === 'project') setQ('#setProject').value = v;
  if (loc === 'fixed') setQ('#setFixed').value = v;
  setQ(`input[name=scope][value=${m.project ? m.scope : 'global'}]`).checked = true;
  setQ('.scope').hidden = !m.project; // no project open: user settings only
  setQ('#setProj').textContent = m.project ? `this project (${m.project})` : 'this project';
  setQ('#setPath').textContent = m.path + (m.exists ? '' : '  (created on the first save)');
  setQ('#setNote').textContent = m.note || '';
  syncFields();
}
function applySettings() {
  const loc = radio('loc');
  let value = '';
  if (loc === 'project') {
    value = setQ('#setProject').value.trim() || '.pdf-ink';
    if (isAbs(value)) { setQ('#setNote').textContent = 'That is a full path: choose "In one fixed folder" for it.'; return; }
  } else if (loc === 'fixed') {
    value = setQ('#setFixed').value.trim();
    if (!isAbs(value)) { setQ('#setNote').textContent = 'Choose a folder or type a full path (starting with / or ~).'; setQ('#setFixed').focus(); return; }
  }
  setQ('#setNote').textContent = 'Saving…';
  vscode.postMessage({ type: 'setInkFolder', value, scope: radio('scope') || 'global' });
}
setEl.addEventListener('change', syncFields);
setEl.addEventListener('focusin', (e) => {
  const f = e.target.closest('.field');
  if (f) { setQ(`input[name=loc][value=${f.dataset.loc}]`).checked = true; syncFields(); }
});
setEl.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-s]');
  if (!b) return;
  const a = b.dataset.s;
  if (a === 'apply') applySettings();
  else if (a === 'close') closeSettings();
  else if (a === 'pick') vscode.postMessage({ type: 'pickFolder' });
  else if (a === 'all') vscode.postMessage({ type: 'openSettings' });
});
setEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSettings(); }
  else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type === 'text') { e.preventDefault(); applySettings(); }
});
window.addEventListener('pointerdown', (e) => {
  if (setEl.hidden || setEl.contains(e.target) || e.target.closest('[data-a=settings]')) return;
  closeSettings();
  if (e.target.closest('.page')) { e.stopPropagation(); e.preventDefault(); }
}, true);

// ---------------------------------------------------------------- find (⌘F)
// Searches the PDF's text layer (pdf.js getTextContent), page by page. Whitespace and
// line breaks count as one space, so phrases that wrap across lines are still found.
// Matches are drawn as boxes in % of the page, so they follow zoom without redrawing.
const findEl = document.createElement('div');
findEl.id = 'find';
findEl.hidden = true;
findEl.innerHTML = `<input id="findInput" placeholder="Find in PDF" spellcheck="false" autocomplete="off">` +
  `<button data-f="case" title="Match case">Aa</button><span id="findCount"></span>` +
  `<button data-f="prev" title="Previous (⇧Enter)">${I.up}</button><button data-f="next" title="Next (Enter)">${I.down}</button>` +
  `<button data-f="close" title="Close (Esc)">${I.close}</button>`;
document.body.appendChild(findEl);
const findInput = $('#findInput');
const F = { q: null, cs: false, hits: [], cur: -1, run: 0, busy: false };

const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 160;
async function pageText(P) {
  if (P.txt) return P.txt;
  const tc = await (await S.pdf.getPage(P.i + 1)).getTextContent();
  let raw = '';
  const runs = [];
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    if (it.str) {
      const font = tc.styles[it.fontName]?.fontFamily || 'sans-serif';
      runs.push({ a: raw.length, b: raw.length + it.str.length, str: it.str, font, fontName: it.fontName, m: pdfjsLib.Util.transform(P.vp.transform, it.transform), w: it.width });
      raw += it.str;
    }
    if (it.hasEOL) raw += ' ';
  }
  // collapse whitespace; map[k] = index in raw of normalized char k
  let norm = '';
  const map = [];
  for (let k = 0; k < raw.length; k++) {
    const c = raw.charCodeAt(k);
    if (isSpace(c)) {
      if (!norm.length || norm.endsWith(' ')) continue;
      norm += ' ';
    } else norm += raw[k];
    map.push(k);
  }
  const low = norm.toLowerCase();
  return (P.txt = { norm, low: low.length === norm.length ? low : norm, map, runs });
}
// Boxes (page pt) covering raw chars [a, b). Within one text run, the position of a
// character is estimated by measuring the text in a similar system font (serif /
// sans / mono, as pdf.js reports it) – close enough for proportional fonts.
const measureCtx = document.createElement('canvas').getContext('2d');
function runFrac(r, k) {
  if (k <= 0) return 0;
  if (k >= r.str.length) return 1;
  measureCtx.font = `100px ${r.font}`;
  const full = measureCtx.measureText(r.str).width;
  return full ? measureCtx.measureText(r.str.slice(0, k)).width / full : k / r.str.length;
}
function matchRects(txt, a, b) {
  const rects = [];
  for (const r of txt.runs) {
    if (r.b <= a || r.a >= b) continue;
    const t0 = runFrac(r, a - r.a), t1 = runFrac(r, b - r.a);
    const [m0, m1, ux, uy, ox, oy] = r.m; // (ux, uy): baseline → top of the glyphs
    const n = Math.hypot(m0, m1) || 1, dx = (m0 / n) * r.w, dy = (m1 / n) * r.w;
    const xs = [], ys = [];
    for (const t of [t0, t1]) {
      const bx = ox + dx * t, by = oy + dy * t;
      xs.push(bx - ux * 0.25, bx + ux);
      ys.push(by - uy * 0.25, by + uy);
    }
    rects.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  }
  return rects;
}
function drawHit(hit) {
  const P = hit.P;
  if (!P.hitsEl) { P.hitsEl = document.createElement('div'); P.hitsEl.className = 'hits'; P.el.appendChild(P.hitsEl); }
  for (const [x0, y0, x1, y1] of hit.rects) {
    const d = document.createElement('div');
    d.className = 'hit';
    d.style.cssText = `left:${(x0 / P.w) * 100}%;top:${(y0 / P.h) * 100}%;width:${((x1 - x0) / P.w) * 100}%;height:${((y1 - y0) / P.h) * 100}%`;
    P.hitsEl.appendChild(d);
    hit.els.push(d);
  }
}
function clearHits() {
  for (const P of S.pages) if (P.hitsEl) P.hitsEl.textContent = '';
  F.hits = [];
  F.cur = -1;
}
function updateFindCount() {
  const el = $('#findCount');
  const n = F.hits.length;
  const pos = F.cur >= 0 ? `${F.cur + 1} / ${n}` : `${n} found`;
  el.textContent = !F.q ? '' : n ? pos + (F.busy ? '…' : '') : F.busy ? 'Searching…' : 'No results';
  el.classList.toggle('none', !!F.q && !n && !F.busy);
}
function setCur(i) {
  F.hits[F.cur]?.els.forEach((d) => d.classList.remove('cur'));
  F.cur = i;
  const h = F.hits[i];
  h.els.forEach((d) => d.classList.add('cur'));
  updateFindCount();
  if (!h.rects.length) return goToPage(h.P.i);
  const [x0, y0, x1, y1] = h.rects[0], P = h.P, z = S.zoom;
  const top = P.el.offsetTop + y0 * z, bot = P.el.offsetTop + y1 * z;
  if (top < viewer.scrollTop + 50 || bot > viewer.scrollTop + viewer.clientHeight - 20) viewer.scrollTop = top - viewer.clientHeight / 3;
  const left = P.el.offsetLeft + x0 * z, right = P.el.offsetLeft + x1 * z;
  if (left < viewer.scrollLeft || right > viewer.scrollLeft + viewer.clientWidth) viewer.scrollLeft = left - viewer.clientWidth / 3;
}
async function runFind() {
  const run = ++F.run;
  clearHits();
  F.q = findInput.value.replace(/\s+/g, ' ').trim();
  F.busy = !!F.q;
  updateFindCount();
  if (!F.q || !S.pdf) return;
  const needle = F.cs ? F.q : F.q.toLowerCase();
  const start = S.curPage;
  for (const P of S.pages) {
    const txt = await pageText(P);
    if (run !== F.run) return; // a newer search started
    const hay = F.cs ? txt.norm : txt.low;
    for (let k = hay.indexOf(needle); k !== -1; k = hay.indexOf(needle, k + needle.length)) {
      const hit = { P, rects: matchRects(txt, txt.map[k], txt.map[k + needle.length - 1] + 1), els: [] };
      F.hits.push(hit);
      drawHit(hit);
      if (F.cur < 0 && P.i >= start) setCur(F.hits.length - 1); // first match from the current page on
    }
    if (P.i % 25 === 24) updateFindCount();
  }
  F.busy = false;
  if (F.cur < 0 && F.hits.length) setCur(0);
  updateFindCount();
}
function stepFind(d) {
  if (findEl.hidden) return;
  const q = findInput.value.replace(/\s+/g, ' ').trim();
  if (q !== F.q) { clearTimeout(findTimer); return runFind(); }
  const n = F.hits.length;
  if (n) setCur((F.cur + d + n) % n);
}
function openFind() {
  if (!S.pdf) return;
  closeToc();
  if (findEl.hidden) {
    findEl.hidden = false;
    renderToolbar();
    if (findInput.value.trim()) runFind();
  }
  findInput.focus();
  findInput.select();
}
function closeFind() {
  if (findEl.hidden) return;
  findEl.hidden = true;
  F.run++;
  F.busy = false;
  F.q = null;
  clearHits();
  if (document.activeElement === findInput) findInput.blur();
  renderToolbar();
}
let findTimer = 0;
findInput.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(runFind, 200); });
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
findEl.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); }); // keep focus in the input
findEl.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  const f = b.dataset.f;
  if (f === 'next') stepFind(1);
  else if (f === 'prev') stepFind(-1);
  else if (f === 'close') closeFind();
  else if (f === 'case') { F.cs = !F.cs; b.classList.toggle('on', F.cs); runFind(); }
});

// ---------------------------------------------------------------- text
// Two kinds of text items, stored per page in the sidecar under `texts`:
//   box:  { id, k:'box', x, y, w, t, c, fs, ff, b, i }   typed text box; (x, y) = top-left,
//         w = wrap width (pt)
//   edit: { ..., k:'edit', cover:[x0,y0,x1,y1], bg, orig, sx }   replaces a line of the PDF's
//         own text: the cover rect is painted in the background color, then t is drawn,
//         squeezed horizontally by sx so it is as wide as the original font was.
//   img:  { id, k:'img', x, y, w, h, src }   a placed image (the signature); src = data URL
// fs = font size (pt), ff = sans | serif | mono, b/i = bold/italic. Lines are LH·fs apart.
// Screen and export use the same line breaks; the export draws them with the PDF
// standard fonts (Helvetica/Times/Courier).
const LH = 1.25;
const FAMILY = { sans: 'Helvetica, Arial, sans-serif', serif: '"Times New Roman", Times, serif', mono: '"Courier New", Courier, monospace' };
const cssFont = (t, px) => `${t.i ? 'italic ' : ''}${t.b ? 'bold ' : ''}${px}px ${FAMILY[t.ff] || FAMILY.sans}`;
const T_KEYS = ['id', 'k', 'x', 'y', 'w', 'h', 'src', 't', 'c', 'fs', 'ff', 'b', 'i', 'cover', 'bg', 'orig', 'sx'];
const plainT = (t) => {
  const o = {};
  for (const k of T_KEYS) if (t[k] !== undefined && t[k] !== false) o[k] = t[k];
  return o;
};
function sanitizeT(o) {
  if (o && o.k === 'img') {
    if (![o.x, o.y, o.w, o.h].every((v) => isFinite(v)) || !(+o.w > 0 && +o.h > 0) || !/^data:image\/(png|jpeg);base64,/.test(o.src || '')) return null;
    return { id: String(o.id || uid()), k: 'img', x: +o.x, y: +o.y, w: +o.w, h: +o.h, src: o.src };
  }
  if (!o || typeof o.t !== 'string' || !isFinite(o.x) || !isFinite(o.y)) return null;
  const k = o.k === 'edit' ? 'edit' : 'box';
  const t = { id: String(o.id || uid()), k, x: +o.x, y: +o.y, t: o.t, c: typeof o.c === 'string' ? o.c : '#111111',
    fs: +o.fs > 0 ? +o.fs : 12, ff: FAMILY[o.ff] ? o.ff : 'sans', b: !!o.b, i: !!o.i };
  if (k === 'box') t.w = +o.w > 0 ? +o.w : 200;
  else {
    if (!Array.isArray(o.cover) || o.cover.length !== 4 || !o.cover.every((v) => isFinite(v))) return null;
    t.cover = o.cover.map(Number);
    t.bg = typeof o.bg === 'string' ? o.bg : '#ffffff';
    t.orig = String(o.orig ?? '');
    t.sx = isFinite(o.sx) ? clamp(+o.sx, 0.5, 2) : 1;
  }
  return t;
}

// Baseline below the top of a line box, so canvas, textarea (same CSS line-height) and export agree.
const offCache = new Map();
function baseOff(t) {
  const key = cssFont(t, 100);
  let r = offCache.get(key);
  if (r == null) {
    measureCtx.font = key;
    const m = measureCtx.measureText('Hg');
    const a = (m.fontBoundingBoxAscent ?? 80) / 100, d = (m.fontBoundingBoxDescent ?? 20) / 100;
    r = (LH - (a + d)) / 2 + a;
    offCache.set(key, r);
  }
  return r * t.fs;
}
function textWidth(t, s) {
  measureCtx.font = cssFont(t, 100);
  return (measureCtx.measureText(s).width / 100) * t.fs * (t.sx || 1);
}
// Line breaks: at \n, and for boxes greedily by words at width w (overlong words by characters).
function wrapText(t) {
  const out = [];
  for (const para of t.t.split('\n')) {
    if (t.k !== 'box') { out.push(para); continue; }
    const push = (s) => {
      s = s.trimEnd();
      while (s.length > 1 && textWidth(t, s) > t.w) {
        let k = s.length - 1;
        while (k > 1 && textWidth(t, s.slice(0, k)) > t.w) k--;
        out.push(s.slice(0, k));
        s = s.slice(k);
      }
      out.push(s);
    };
    let line = '';
    for (const word of para.split(/(?<=\s)/)) {
      if (!line || textWidth(t, (line + word).trimEnd()) <= t.w) line += word;
      else { push(line); line = word; }
    }
    push(line);
  }
  return out;
}
function prepT(t) {
  if (t.k === 'img') {
    if (!t._bb) { t._lines = []; t._bb = [t.x, t.y, t.x + t.w, t.y + t.h]; }
    return t;
  }
  if (!t._lines) {
    t._lines = wrapText(t);
    t._off = baseOff(t);
    const w = t.k === 'box' ? t.w : Math.max(0, ...t._lines.map((l) => textWidth(t, l)));
    const bb = [t.x, t.y, t.x + w, t.y + Math.max(1, t._lines.length) * LH * t.fs];
    if (t.cover) { bb[0] = Math.min(bb[0], t.cover[0]); bb[1] = Math.min(bb[1], t.cover[1]); bb[2] = Math.max(bb[2], t.cover[2]); bb[3] = Math.max(bb[3], t.cover[3]); }
    t._bb = bb;
  }
  return t;
}

function drawTexts(P, moving) {
  if (!P.inkRs) return;
  const x = P.txtX;
  setT(x, P.inkRs);
  const editing = ED && ED.P === P ? ED : null;
  const list = editing && !editing.orig ? [...P.texts, editing.item] : P.texts;
  for (const t0 of list) {
    const isEd = editing && (t0 === editing.item || t0.id === editing.orig?.id);
    const t = isEd ? editing.item : prepT(t0);
    const dx = moving && moving.ids.has(t.id) ? moving.dx : 0, dy = moving && moving.ids.has(t.id) ? moving.dy : 0;
    if (t.k === 'img') {
      const im = imgFor(t.src, () => drawTexts(P));
      const sz = moving?.size && moving.size.id === t.id ? moving.size : t;
      if (im.complete && im.naturalWidth) x.drawImage(im, t.x + dx, t.y + dy, sz.w, sz.h);
      continue;
    }
    if (t.k === 'edit') { // keep the original covered, also while typing
      const [a, b, c, d] = t.cover;
      x.fillStyle = t.bg;
      x.fillRect(a, b, c - a, d - b);
    }
    if (isEd) continue; // the textarea shows the text
    x.font = cssFont(t, t.fs);
    x.fillStyle = t.c;
    x.textBaseline = 'alphabetic';
    x.save();
    x.translate(t.x + dx, t.y + dy);
    if (t.sx && t.sx !== 1) x.scale(t.sx, 1);
    t._lines.forEach((ln, k) => ln && x.fillText(ln, 0, t._off + k * LH * t.fs));
    x.restore();
  }
}
const IMG = new Map(); // data URL → decoded <img>
function imgFor(src, onload) {
  let im = IMG.get(src);
  if (!im) { im = new Image(); im.src = src; IMG.set(src, im); }
  if (onload && !im.complete) im.addEventListener('load', onload, { once: true });
  return im;
}
function hitText(P, p, kind) {
  const pad = 3 / S.zoom;
  for (let k = P.texts.length - 1; k >= 0; k--) {
    const t = P.texts[k];
    if (t.k !== kind) continue;
    const b = prepT(t)._bb;
    if (p[0] >= b[0] - pad && p[0] <= b[2] + pad && p[1] >= b[1] - pad && p[1] <= b[3] + pad) return t;
  }
  return null;
}
function pushText(P, add, del) {
  const ids = new Set(del.map((t) => t.id));
  P.texts = P.texts.filter((t) => !ids.has(t.id)).concat(add);
  pushUndo({ p: P.i, add: [], del: [], tadd: add, tdel: del });
}

// ---- text editor (a textarea laid exactly over the text)
let ED = null; // { P, item: working copy, init: item as opened, orig: stored item or null (new), ta }
function newBox(P, p) {
  const pr = S.prefs.text;
  const t = { id: uid(), k: 'box', x: p[0], y: 0, w: 0, t: '', c: pr.color, fs: pr.size, ff: 'sans', b: false, i: false };
  t.y = r2(p[1] - baseOff(t) + 0.35 * t.fs); // click lands on the middle of the first line
  t.w = r2(clamp(P.w - t.x - 12, 40, 260));
  return t;
}
function openEditor(P, item, orig) {
  if (ED) commitEditor();
  const ta = document.createElement('textarea');
  ta.className = 'txtEdit';
  ta.spellcheck = false;
  ta.value = item.t;
  ED = { P, item: plainT(item), init: plainT(item), orig, ta, grip: null, drag: null };
  P.el.appendChild(ta);
  if (item.k === 'box') {
    const grip = (ED.grip = document.createElement('div'));
    grip.className = 'txtGrip';
    grip.title = 'Drag to move';
    grip.innerHTML = I.move;
    P.el.appendChild(grip);
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      ED.drag = { id: e.pointerId, p0: pagePt(e, P.el.getBoundingClientRect()), x0: ED.item.x, y0: ED.item.y };
    });
    grip.addEventListener('pointermove', (e) => {
      const d = ED?.drag;
      if (!d || d.id !== e.pointerId) return;
      const p = pagePt(e, P.el.getBoundingClientRect());
      ED.item.x = r2(d.x0 + p[0] - d.p0[0]);
      ED.item.y = r2(d.y0 + p[1] - d.p0[1]);
      layoutEditor();
    });
    const end = (e) => { if (ED?.drag?.id === e.pointerId) { ED.drag = null; ED.ta.focus(); } };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }
  ta.addEventListener('input', () => { if (ED && ED.ta === ta) { ED.item.t = ta.value; layoutEditor(); } });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); e.stopPropagation(); commitEditor(); }
  });
  hideHover(P);
  layoutEditor();
  drawTexts(P);
  renderToolbar();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
function layoutEditor() {
  if (!ED) return;
  const { item: t, ta } = ED, z = S.zoom, st = ta.style;
  st.left = t.x * z + 'px';
  st.top = t.y * z + 'px';
  st.font = cssFont(t, t.fs * z);
  st.lineHeight = String(LH); // after `font`, which resets it
  st.color = t.c;
  if (t.k === 'box') {
    st.width = t.w * z + 'px';
    st.whiteSpace = 'pre-wrap';
    st.background = 'transparent';
    st.transform = '';
  } else {
    // the textarea is laid out unscaled, then squeezed by sx like the drawn text
    const sx = t.sx || 1;
    const w = Math.max(t.cover[2] - t.x, ...ta.value.split('\n').map((l) => textWidth(t, l))) / sx;
    st.width = (w + 0.6 * t.fs) * z + 'px';
    st.whiteSpace = 'pre';
    st.background = t.bg;
    st.transformOrigin = '0 0';
    st.transform = sx !== 1 ? `scaleX(${sx})` : '';
  }
  st.height = '0px';
  st.height = ta.scrollHeight + 'px';
  if (ED.grip) { ED.grip.style.left = t.x * z - 22 + 'px'; ED.grip.style.top = t.y * z - 22 + 'px'; }
}
function setEditorSize(fs) {
  const t = ED.item;
  if (t.k === 'edit') { const base = t.y + baseOff(t); t.fs = fs; t.y = r2(base - baseOff(t)); } // keep the baseline
  else t.fs = fs;
  layoutEditor();
}
const selBox = () => (S.prefs.tool === 'text' ? selectedTexts()[0] : null);
const sizeVal = () => (ED ? ED.item.fs : selBox()?.fs ?? S.prefs[S.prefs.tool]?.size ?? '');
function commitEditor() {
  if (!ED) return;
  const { P, item, init, orig, ta, grip } = ED;
  ED = null;
  ta.remove();
  grip?.remove();
  const t = ta.value.replace(/\s+$/, '');
  const neu = { ...plainT(item), t, id: uid() };
  // an empty box, or PDF text set back to the original (style untouched) → no item
  const removes = item.k === 'box' ? !t.trim() : t === item.orig && item.c === init.c && item.fs === init.fs;
  if (removes) { if (orig) pushText(P, [], [orig]); }
  else if (!orig) pushText(P, [neu], []);
  else if (orig.t !== t || orig.c !== neu.c || orig.fs !== neu.fs || orig.x !== neu.x || orig.y !== neu.y) pushText(P, [neu], [orig]);
  drawTexts(P);
  renderToolbar();
}
// A click on the page while typing only ends the typing (doesn't start a new box or stroke).
window.addEventListener('pointerdown', (e) => {
  if (!ED || ED.ta.contains(e.target) || e.target.closest('#toolbar, .txtGrip')) return;
  const onPage = e.target.closest('.page');
  commitEditor();
  if (onPage) { e.stopPropagation(); e.preventDefault(); }
}, true);

// ---- edit PDF text: lines from the text content, hover box, cover & replace
async function pageLines(P) {
  if (P.lines) return P.lines;
  const txt = await pageText(P);
  const items = [];
  for (const r of txt.runs) {
    const [a, b, c, d, e, f] = r.m;
    const fs = Math.hypot(c, d);
    if (!r.str.trim() || !fs || a <= 0 || d >= 0 || Math.abs(b) > 0.02 * a || Math.abs(c) > 0.02 * fs) continue; // upright, horizontal text only
    items.push({ x0: e, x1: e + r.w * (a / Math.hypot(a, b)), base: f, fs, str: r.str, font: r.font, fontName: r.fontName });
  }
  // rows: same baseline and size; split a row where the gap is wider than ~1 em (columns, table cells)
  const rows = [];
  for (const it of items) {
    let row = rows.find((R) => Math.abs(R.base - it.base) < 0.3 * Math.min(R.fs, it.fs) && Math.max(R.fs, it.fs) / Math.min(R.fs, it.fs) < 1.3);
    if (!row) rows.push((row = { base: it.base, fs: it.fs, items: [] }));
    row.items.push(it);
  }
  const lines = [];
  for (const R of rows) {
    R.items.sort((p, q) => p.x0 - q.x0);
    let L = null;
    for (const it of R.items) {
      const gap = L ? it.x0 - L.x1 : Infinity;
      if (!L || gap > 1.2 * R.fs || gap < -0.5 * R.fs) {
        L = { x0: it.x0, x1: it.x1, base: it.base, fs: it.fs, str: it.str, font: it.font, fontName: it.fontName };
        lines.push(L);
      } else {
        if (gap > 0.15 * R.fs && !/\s$/.test(L.str) && !/^\s/.test(it.str)) L.str += ' ';
        L.str += it.str;
        L.x1 = Math.max(L.x1, it.x1);
      }
    }
  }
  for (const L of lines) {
    L.str = L.str.replace(/\s+/g, ' ').trim();
    L.bb = [L.x0 - 1, L.base - 1.0 * L.fs, L.x1 + 1, L.base + 0.3 * L.fs];
  }
  return (P.lines = lines);
}
function showHover(P, bb) {
  if (!P.hoverEl) { P.hoverEl = document.createElement('div'); P.hoverEl.className = 'lineHover'; P.el.appendChild(P.hoverEl); }
  const [x0, y0, x1, y1] = bb;
  P.hoverEl.style.cssText = `left:${(x0 / P.w) * 100}%;top:${(y0 / P.h) * 100}%;width:${((x1 - x0) / P.w) * 100}%;height:${((y1 - y0) / P.h) * 100}%`;
}
function hideHover(P) {
  if (P.hoverEl) { P.hoverEl.remove(); P.hoverEl = null; }
}
function hoverLine(P, p) {
  const hit = hitText(P, p, 'edit');
  if (hit) return showHover(P, prepT(hit)._bb);
  if (!P.lines) { pageLines(P).catch(() => {}); return hideHover(P); }
  const L = P.lines.find((L) => pointInBox(p, L.bb));
  if (L) showHover(P, L.bb);
  else hideHover(P);
}
async function fontStyle(P, fontName) {
  try {
    const page = await S.pdf.getPage(P.i + 1);
    if (fontName && page.commonObjs.has(fontName)) {
      const f = page.commonObjs.get(fontName), n = String(f.name || '');
      return { b: !!(f.bold || f.black) || /bold|black|heavy|semibold/i.test(n), i: !!f.italic || /italic|oblique/i.test(n) };
    }
  } catch {}
  return { b: false, i: false };
}
// Background = most common color on a ring around the line, text = the pixel farthest from it.
function sampleColors(P, bb) {
  const def = { bg: '#ffffff', fg: '#111111' };
  const c = P.pdfC;
  if (!c || !c.width) return def;
  const k = c.width / P.w;
  const x0 = Math.max(0, Math.floor((bb[0] - 2) * k)), y0 = Math.max(0, Math.floor((bb[1] - 2) * k));
  const x1 = Math.min(c.width, Math.ceil((bb[2] + 2) * k)), y1 = Math.min(c.height, Math.ceil((bb[3] + 2) * k));
  const W = x1 - x0, H = y1 - y0;
  if (W < 3 || H < 3) return def;
  let d;
  try { d = c.getContext('2d').getImageData(x0, y0, W, H).data; } catch { return def; }
  const px = (x, y) => { const o = (y * W + x) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  const counts = new Map();
  let bg = [255, 255, 255], best = 0;
  const vote = (p) => {
    const key = ((p[0] >> 3) << 10) | ((p[1] >> 3) << 5) | (p[2] >> 3), n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if (n > best) { best = n; bg = p; }
  };
  for (let x = 0; x < W; x++) { vote(px(x, 0)); vote(px(x, H - 1)); }
  for (let y = 1; y < H - 1; y++) { vote(px(0, y)); vote(px(W - 1, y)); }
  let fg = null, far = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = px(x, y), dd = (p[0] - bg[0]) ** 2 + (p[1] - bg[1]) ** 2 + (p[2] - bg[2]) ** 2;
    if (dd > far) { far = dd; fg = p; }
  }
  const hex = (p) => '#' + p.map((v) => v.toString(16).padStart(2, '0')).join('');
  const light = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128;
  return { bg: hex(bg), fg: far > 900 ? hex(fg) : light ? '#111111' : '#ffffff' };
}
async function retextAt(P, p) {
  const hit = hitText(P, p, 'edit');
  if (hit) return openEditor(P, hit, hit);
  const L = (await pageLines(P)).find((L) => pointInBox(p, L.bb));
  if (!L) return;
  const st = await fontStyle(P, L.fontName);
  const col = sampleColors(P, L.bb);
  const f = String(L.font).toLowerCase();
  const ff = f.includes('mono') || f.includes('courier') ? 'mono' : f.includes('serif') && !f.includes('sans') ? 'serif' : 'sans';
  const t = { id: uid(), k: 'edit', x: r2(L.x0), y: 0, t: L.str, orig: L.str, c: col.fg, bg: col.bg, fs: r2(L.fs), ff, b: st.b, i: st.i, cover: L.bb.map(r2), sx: 1 };
  t.y = r2(L.base - baseOff(t));
  const w = textWidth(t, L.str); // our font vs the PDF's: match the original line width
  if (w > 0) t.sx = r3(clamp((L.x1 - L.x0) / w, 0.7, 1.15));
  openEditor(P, t, null);
}

// ---- select text: pdf.js text layer (invisible spans over the glyphs) for native selection
async function ensureTextLayer(P) {
  if (P.tl || !P.visible || !S.pdf) return;
  const div = document.createElement('div');
  div.className = 'textLayer';
  P.tl = { div, layer: null };
  P.el.appendChild(div);
  const page = await S.pdf.getPage(P.i + 1);
  if (!P.tl || P.tl.div !== div) return;
  const layer = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }), container: div, viewport: P.vp });
  P.tl.layer = layer;
  try { await layer.render(); } catch { return; }
  const end = document.createElement('div');
  end.className = 'endOfContent';
  div.appendChild(end);
}
function dropTextLayer(P) {
  if (!P.tl) return;
  P.tl.layer?.cancel();
  P.tl.div.remove();
  P.tl = null;
}
// While dragging a selection the endOfContent block covers the page, so the selection
// doesn't jump to the end of the page when the pointer is between lines.
window.addEventListener('pointerup', () => S.pages.forEach((P) => P.tl?.div.classList.remove('selecting')));
function copySelection(e) {
  const text = String(window.getSelection() || '');
  if (!text) return;
  e.preventDefault();
  copyText(text);
}
function copyText(text) {
  vscode.postMessage({ type: 'copy', text });
  setStatus('Copied');
  setTimeout(() => S.status === 'Copied' && setStatus(saveTimer ? 'Unsaved' : 'Saved'), 1200);
}

// Right-click: own small menu (Copy) on selected PDF text. Inside a text box the
// normal Cut/Copy/Paste menu stays; elsewhere on the page right-click does nothing.
const ctxEl = document.createElement('div');
ctxEl.id = 'ctx';
ctxEl.hidden = true;
document.body.appendChild(ctxEl);
let ctxItems = [];
function onContextMenu(e) {
  if (e.target.closest('.txtEdit')) return;
  e.preventDefault();
  const text = String(window.getSelection() || '');
  if (!text.trim()) return;
  ctxItems = [{ label: 'Copy', kbd: '⌘C', run: () => copyText(text) }];
  ctxEl.innerHTML = ctxItems.map((it, k) => `<div class="item" data-k="${k}"><span>${it.label}</span><span class="kbd">${it.kbd}</span></div>`).join('');
  ctxEl.hidden = false;
  const r = ctxEl.getBoundingClientRect();
  ctxEl.style.left = Math.min(e.clientX, innerWidth - r.width - 4) + 'px';
  ctxEl.style.top = Math.min(e.clientY, innerHeight - r.height - 4) + 'px';
}
const closeCtx = () => { ctxEl.hidden = true; };
ctxEl.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the text selection
ctxEl.addEventListener('click', (e) => {
  const it = ctxItems[+e.target.closest('.item')?.dataset.k];
  closeCtx();
  it?.run();
});
window.addEventListener('pointerdown', (e) => { if (!ctxEl.hidden && !ctxEl.contains(e.target)) closeCtx(); }, true);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtx(); }, true);
window.addEventListener('blur', closeCtx);
viewer.addEventListener('scroll', closeCtx);

// ---- signature image
function pickSignature() {
  vscode.postMessage({ type: 'pickSignature' });
}
async function loadSignature(dataUrl) {
  const im = new Image();
  im.src = dataUrl;
  await im.decode();
  const k = Math.min(1, 1000 / Math.max(im.naturalWidth, im.naturalHeight)); // keeps sidecars small
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(im.naturalWidth * k));
  c.height = Math.max(1, Math.round(im.naturalHeight * k));
  const x = c.getContext('2d');
  x.drawImage(im, 0, 0, c.width, c.height);
  const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
  let opaque = true;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) { opaque = false; break; }
  if (opaque) { // a scan/photo on white paper: paper → transparent, ink keeps its color
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
      d[i + 3] = Math.round(clamp((235 - lum) / 70, 0, 1) * 255);
    }
    x.putImageData(img, 0, 0);
  }
  // crop to the visible part, so the box hugs the signature
  let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
  for (let y = 0; y < c.height; y++) for (let xx = 0; xx < c.width; xx++) {
    if (d[(y * c.width + xx) * 4 + 3] > 20) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  let out = c;
  if (x1 >= x0 && y1 >= y0) {
    const pad = 4;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(c.width - 1, x1 + pad); y1 = Math.min(c.height - 1, y1 + pad);
    out = document.createElement('canvas');
    out.width = x1 - x0 + 1;
    out.height = y1 - y0 + 1;
    out.getContext('2d').drawImage(c, -x0, -y0);
  }
  S.signature = { src: out.toDataURL('image/png'), w: out.width, h: out.height };
  vscode.postMessage({ type: 'saveSignature', signature: S.signature });
  if (S.prefs.tool !== 'sign') setTool('sign');
  else renderToolbar();
  setStatus('Signature ready: click to place');
}

// ---- export of text items
const STD = {
  sans: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
  serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
  mono: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
};
async function exportTexts(doc, pg, P, vp, fonts) {
  if (!P.texts.length) return;
  const conv = (x, y) => vp.convertToPdfPoint(x, y);
  const [ax, ay] = conv(0, 0), [bx, by] = conv(1, 0);
  const rotate = degrees((Math.atan2(by - ay, bx - ax) * 180) / Math.PI);
  for (const t0 of P.texts) {
    const t = prepT(t0);
    if (t.k === 'img') {
      const key = 'img:' + t.src;
      const img = (fonts[key] ||= await (t.src.startsWith('data:image/jpeg') ? doc.embedJpg(t.src) : doc.embedPng(t.src)));
      const [X, Y] = conv(t.x, t.y + t.h);
      pg.drawImage(img, { x: X, y: Y, width: t.w, height: t.h, rotate });
      continue;
    }
    if (t.k === 'edit') {
      const [x0, y0, x1, y1] = t.cover, [X, Y] = conv(x0, y1);
      pg.drawRectangle({ x: X, y: Y, width: x1 - x0, height: y1 - y0, color: hexRgb(t.bg), borderWidth: 0, rotate });
    }
    const name = STD[t.ff][(t.b ? 1 : 0) + (t.i ? 2 : 0)];
    const font = (fonts[name] ||= await doc.embedFont(StandardFonts[name]));
    for (let k = 0; k < t._lines.length; k++) {
      const ln = t._lines[k];
      if (!ln) continue;
      const base = t.y + t._off + k * LH * t.fs;
      let ok = true;
      try { font.encodeText(ln); } catch { ok = false; }
      const sx = t.sx || 1;
      if (ok) {
        const [X, Y] = conv(t.x, base);
        const squeeze = sx !== 1 && rotate.angle === 0; // rotated pages: unsqueezed
        if (squeeze) pg.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, 1, X * (1 - sx), 0));
        pg.drawText(ln, { x: X, y: Y, size: t.fs, font, color: hexRgb(t.c), rotate });
        if (squeeze) pg.pushOperators(popGraphicsState());
      } else {
        // characters the standard fonts can't encode (Greek, arrows, …): embed the line as an image
        const SC = 6, w = textWidth(t, ln) + 0.2 * t.fs, h = LH * t.fs;
        const c = document.createElement('canvas');
        c.width = Math.ceil(w * SC);
        c.height = Math.ceil(h * SC);
        const x = c.getContext('2d');
        x.scale(SC, SC);
        x.scale(sx, 1);
        x.font = cssFont(t, t.fs);
        x.fillStyle = t.c;
        x.fillText(ln, 0, t._off);
        const img = await doc.embedPng(c.toDataURL('image/png'));
        const [X, Y] = conv(t.x, base - t._off + h);
        pg.drawImage(img, { x: X, y: Y, width: c.width / SC, height: c.height / SC, rotate });
      }
    }
  }
}

// ---------------------------------------------------------------- export
function svgPath(o, vp) {
  if (!o.length) return '';
  const q = o.map(([x, y]) => { const [X, Y] = vp.convertToPdfPoint(x, y); return [X, -Y]; }); // pdf-lib flips y
  const f = (v) => v.toFixed(2);
  let d = `M${f(q[0][0])} ${f(q[0][1])}`;
  for (let i = 0; i < q.length; i++) {
    const [x0, y0] = q[i], [x1, y1] = q[(i + 1) % q.length];
    d += `Q${f(x0)} ${f(y0)} ${f((x0 + x1) / 2)} ${f((y0 + y1) / 2)}`;
  }
  return d + 'Z';
}
function hexRgb(c) {
  const m = /^#?([0-9a-f]{6})$/i.exec(c);
  const n = m ? parseInt(m[1], 16) : 0;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}
let exporting = false;
async function exportPdf() {
  if (exporting) return;
  commitEditor();
  exporting = true;
  setStatus('Exporting…');
  try {
    const doc = await PDFDocument.load(S.bytes, { ignoreEncryption: true });
    const out = doc.getPages();
    const fonts = {};
    for (const P of S.pages) {
      if (!P.strokes.length && !P.texts.length) continue;
      const vp = (await S.pdf.getPage(P.i + 1)).getViewport({ scale: 1 });
      await exportTexts(doc, out[P.i], P, vp, fonts); // below the ink, as on screen
      // highlighter first so pen ink stays on top, as on screen
      const ordered = [...P.strokes.filter((s) => s.hl), ...P.strokes.filter((s) => !s.hl)];
      for (const s of ordered) {
        const d = svgPath(prep(s)._outline, vp);
        if (!d) continue;
        out[P.i].drawSvgPath(d, { x: 0, y: 0, color: hexRgb(s.c), borderWidth: 0, ...(s.hl ? { blendMode: BlendMode.Multiply } : {}) });
      }
    }
    const bytes = await doc.save();
    vscode.postMessage({ type: 'export', b64: bytesToB64(bytes) });
  } catch (err) {
    exporting = false;
    setStatus('Export failed', true);
    vscode.postMessage({ type: 'error', message: 'Export failed: ' + (err && err.message) });
  }
}

// ---------------------------------------------------------------- startup
async function setupWorker(assets) {
  try {
    const src = await (await fetch(assets.worker)).text();
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(url, { type: 'module' });
  } catch (err) {
    console.warn('PDF Ink: worker blob failed, falling back', err);
    pdfjsLib.GlobalWorkerOptions.workerSrc = assets.worker;
  }
}

let bytesWaiter = null;
async function loadPdfBytes(url) {
  try {
    const res = await fetch(url);
    if (res.ok) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length) return buf;
    }
    console.warn('PDF Ink: fetch returned', res.status);
  } catch (err) {
    console.warn('PDF Ink: fetch failed, asking extension for bytes', err);
  }
  const b64 = await new Promise((resolve) => { bytesWaiter = resolve; vscode.postMessage({ type: 'needBytes' }); });
  return b64ToBytes(b64);
}
function b64ToBytes(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Cursors as PNG (Chromium is unreliable with SVG cursors), crisp on Retina.
// --dot for writing (pen, highlighter), --cross for the lasso.
function makeCursor(name, n, draw) {
  const png = (scale) => {
    const c = document.createElement('canvas');
    c.width = c.height = n * scale;
    const x = c.getContext('2d');
    x.scale(scale, scale);
    draw(x);
    return c.toDataURL('image/png');
  };
  const one = `url("${png(1)}")`, two = `url("${png(2)}")`, h = n / 2;
  const candidates = [`image-set(${one} 1x, ${two} 2x) ${h} ${h}, crosshair`, `-webkit-image-set(${one} 1x, ${two} 2x) ${h} ${h}, crosshair`, `${one} ${h} ${h}, crosshair`];
  document.documentElement.style.setProperty(name, candidates.find((c) => CSS.supports('cursor', c)) || 'crosshair');
}
makeCursor('--dot', 6, (x) => {
  x.beginPath(); x.arc(3, 3, 2.25, 0, Math.PI * 2);
  x.fillStyle = '#000'; x.fill();
  x.lineWidth = 1; x.strokeStyle = 'rgba(255,255,255,.9)'; x.stroke();
});
makeCursor('--cross', 11, (x) => {
  x.lineCap = 'round';
  const cross = () => { x.beginPath(); x.moveTo(5.5, 1.5); x.lineTo(5.5, 9.5); x.moveTo(1.5, 5.5); x.lineTo(9.5, 5.5); x.stroke(); };
  x.strokeStyle = 'rgba(255,255,255,.95)'; x.lineWidth = 3; cross();
  x.strokeStyle = '#000'; x.lineWidth = 1; cross();
});

async function init(msg) {
  S.name = msg.name;
  const sig = msg.signature;
  if (sig && typeof sig.src === 'string' && /^data:image\/png;base64,/.test(sig.src) && sig.w > 0 && sig.h > 0) S.signature = { src: sig.src, w: +sig.w, h: +sig.h };
  if (msg.prefs) {
    const p = msg.prefs, d = DEFAULT_PREFS;
    S.prefs = {
      tool: TOOLS.includes(p.tool) ? p.tool : d.tool,
      pen: { ...d.pen, ...p.pen },
      highlighter: { ...d.highlighter, ...p.highlighter },
      eraser: { ...d.eraser, ...p.eraser },
      text: { ...d.text, ...p.text },
      penOnly: !!p.penOnly,
      smooth: isFinite(p.smooth) ? clamp(+p.smooth, 0, 1) : d.smooth,
    };
  }
  document.body.dataset.tool = S.prefs.tool;
  renderToolbar();
  setStatus('Loading…');

  await setupWorker(msg.assets);
  const data = await loadPdfBytes(msg.pdfUrl);
  S.bytes = data.slice(); // pdf.js transfers its copy to the worker
  const base = msg.assets.base;
  S.pdf = await pdfjsLib.getDocument({
    data,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise;

  for (let i = 0; i < S.pdf.numPages; i++) {
    const vp = (await S.pdf.getPage(i + 1)).getViewport({ scale: 1 });
    const P = buildPage(i, vp.width, vp.height);
    P.vp = vp; // scale-1 viewport: maps PDF space (outline targets, text) to page pt
    S.pages.push(P);
  }

  const ink = msg.ink && typeof msg.ink.pages === 'object' ? msg.ink.pages : {};
  for (const [k, list] of Object.entries(ink)) {
    if (!Array.isArray(list)) continue;
    const strokes = list.map(sanitize).filter(Boolean);
    const P = S.pages[+k];
    if (P) P.strokes = strokes;
    else if (strokes.length) S.orphans[k] = strokes.map(plain);
  }
  const texts = msg.ink && msg.ink.texts && typeof msg.ink.texts === 'object' ? msg.ink.texts : {};
  for (const [k, list] of Object.entries(texts)) {
    if (!Array.isArray(list)) continue;
    const items = list.map(sanitizeT).filter(Boolean);
    const P = S.pages[+k];
    if (P) P.texts = items;
    else if (items.length) S.orphanTexts[k] = items.map(plainT);
  }
  if (Object.keys(S.orphans).length || Object.keys(S.orphanTexts).length)
    vscode.postMessage({ type: 'error', message: `Ink exists for pages beyond this PDF's ${S.pages.length} pages; it is kept in the sidecar but not shown.` });

  const v = msg.view;
  if (v && isFinite(v.zoom)) {
    S.zoom = clamp(v.zoom, ZOOM_MIN, ZOOM_MAX);
    sizePages();
  } else {
    S.zoom = 1;
    sizePages();
    fitWidth();
  }
  if (v && S.pages[v.page]) {
    const P = S.pages[v.page];
    viewer.scrollTop = P.el.offsetTop + (v.frac || 0) * P.el.offsetHeight;
    S.curPage = P.i;
  }
  for (const P of S.pages) io.observe(P.el);
  setStatus('Saved');
}

window.addEventListener('message', (e) => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      init(msg).catch((err) => {
        setStatus('Failed to load', true);
        pagesEl.innerHTML = `<div id="msg">Could not open PDF: ${String(err && err.message).replace(/</g, '&lt;')}</div>`;
        vscode.postMessage({ type: 'error', message: 'Could not open PDF: ' + (err && err.message) });
      });
      break;
    case 'settings':
      fillSettings(msg);
      break;
    case 'signatureFile':
      loadSignature(msg.dataUrl).catch((err) => vscode.postMessage({ type: 'error', message: 'Could not read that image: ' + (err && err.message) }));
      break;
    case 'pickedFolder':
      setQ('#setFixed').value = msg.path;
      setQ('input[name=loc][value=fixed]').checked = true;
      syncFields();
      break;
    case 'bytes':
      if (bytesWaiter) { bytesWaiter(msg.b64); bytesWaiter = null; }
      break;
    case 'saved':
      if (msg.seq === saveSeq && !saveTimer) setStatus('Saved');
      break;
    case 'saveFailed':
      setStatus('Save failed', true);
      break;
    case 'exported':
      exporting = false;
      setStatus(saveTimer ? 'Unsaved' : 'Saved');
      break;
  }
});

vscode.postMessage({ type: 'ready' });
