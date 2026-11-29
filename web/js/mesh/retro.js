// μεταμόρφωσις :: mesh/retro — the look of a first-generation 3D console, done the way that hardware did it:
// a small frame, vertices snapped to whole pixels (the wobble), colours and texture coordinates interpolated
// in screen space without perspective correction (the swimming textures), lighting per vertex, unfiltered texels,
// and a 15-bit frame buffer with a 4×4 ordered dither. Plus the colour helpers the low-poly tools share.
import { m4 } from './geom.js';

const LIGHT = (() => { const l = [0.35, 0.55, 0.76], n = Math.hypot(...l); return l.map((v) => v / n); })();
/** the console's 4×4 dither offsets, added to an 8-bit channel before it is cut to 5 bits */
const DITHER = [-4, 0, -3, 1, 2, -2, 3, -1, -3, 1, -4, 0, 3, -1, 2, -2];

/** img → img no larger than `max` on its long side, nearest-neighbour (keeps texels hard) */
export function shrinkTexture(img, max) {
  const k = Math.max(img.width, img.height) / max; if (!(k > 1)) return img;
  const w = Math.max(1, Math.round(img.width / k)), h = Math.max(1, Math.round(img.height / k)), out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) { const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / h)); for (let x = 0; x < w; x++) { const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / w)), s = (sy * img.width + sx) * 4, d = (y * w + x) * 4; out[d] = img.data[s]; out[d + 1] = img.data[s + 1]; out[d + 2] = img.data[s + 2]; out[d + 3] = img.data[s + 3]; } }
  return { width: w, height: h, data: out };
}
/** cut every channel to `bits` bits (5 = the 15-bit colour of the era), optionally with the ordered dither */
export function crushImage(img, bits = 5, dither = false) {
  const sh = 8 - bits, d = img.data, W = img.width, top = (255 >> sh) << sh;
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const o = dither ? DITHER[((Math.floor(p / W) & 3) << 2) | (p % W & 3)] * (sh >= 3 ? 1 : 0.5) : 0;
    for (let c = 0; c < 3; c++) { const v = Math.max(0, Math.min(255, d[i + c] + o)); d[i + c] = Math.round(((v >> sh) << sh) * 255 / top); }
  }
  return img;
}
/** nearest texel of a repeating texture → index into data */
const texel = (tex, u, v) => { const x = Math.floor((u - Math.floor(u)) * tex.width), y = Math.floor((v - Math.floor(v)) * tex.height); return (Math.min(tex.height - 1, y) * tex.width + Math.min(tex.width - 1, x)) * 4; };
/** colour of a texture at uv as [r,g,b,a] in 0..1 (nearest) */
export function sampleTexture(tex, u, v) { const i = texel(tex, u, v), d = tex.data; return [d[i] / 255, d[i + 1] / 255, d[i + 2] / 255, d[i + 3] / 255]; }

/**
 * Render a geo the old way. → {data, width, height} (RGBA).
 * o: color [r,g,b], background [r,g,b]|null, vertexColors, lighting 'gouraud'|'flat'|'none', snap, dither, bits (colour depth per channel),
 *    fog 0..1 (how far distance fades into the background), tex {width,height,data}|null, wireframe, wire [r,g,b], point, pointSize
 */
export function ps1Render(geo, cam, W, H, o = {}) {
  const g = geo, n = g.pos.length / 3, V = cam.view, P = cam.proj, snap = o.snap !== false, bits = o.bits ?? 5, sh = 8 - bits, top = (255 >> sh) << sh;
  const sx = new Float32Array(n), sy = new Float32Array(n), sz = new Float32Array(n), ok = new Uint8Array(n), vz = new Float32Array(n);
  const ex = new Float32Array(n), ey = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = g.pos[i * 3], y = g.pos[i * 3 + 1], z = g.pos[i * 3 + 2];
    const X = V[0] * x + V[4] * y + V[8] * z + V[12], Y = V[1] * x + V[5] * y + V[9] * z + V[13], Z = V[2] * x + V[6] * y + V[10] * z + V[14];
    const cx = P[0] * X + P[8] * Z + P[12], cy = P[5] * Y + P[9] * Z + P[13], cz = P[10] * Z + P[14], cw = P[11] * Z + P[15];
    ex[i] = X; ey[i] = Y; vz[i] = Z; ok[i] = cw > 1e-9 ? 1 : 0;
    const px = (cx / cw * 0.5 + 0.5) * W, py = (0.5 - cy / cw * 0.5) * H;
    sx[i] = snap ? Math.round(px) : px; sy[i] = snap ? Math.round(py) : py; sz[i] = cz / cw;
  }
  const data = new Uint8ClampedArray(W * H * 4), depth = new Float32Array(W * H).fill(Infinity), bg = o.background || null;
  if (bg) for (let i = 0; i < W * H; i++) { data[i * 4] = bg[0] * 255; data[i * 4 + 1] = bg[1] * 255; data[i * 4 + 2] = bg[2] * 255; data[i * 4 + 3] = 255; }
  const base = o.color || [0.8, 0.8, 0.8], useCol = !!g.col && o.vertexColors !== false, tex = g.uv && o.tex ? o.tex : null, lighting = o.lighting || 'gouraud';
  // distance cue: 0 at the front of the model, 1 at the back
  const fog = Math.max(0, Math.min(1, o.fog || 0)), fogC = bg || [0, 0, 0], zNear = -(cam.dist - cam.radius), zSpan = 2 * cam.radius || 1;
  const fogAt = (i) => (fog ? fog * Math.max(0, Math.min(1, (zNear - vz[i]) / zSpan)) : 0);
  const put = (k, r, gg, b, X, Y) => {
    const d = o.dither !== false && sh > 0 ? DITHER[((Y & 3) << 2) | (X & 3)] * (sh >= 3 ? 1 : 0.5) : 0;
    let R = r * 255 + d, G2 = gg * 255 + d, B = b * 255 + d;
    R = R < 0 ? 0 : R > 255 ? 255 : R; G2 = G2 < 0 ? 0 : G2 > 255 ? 255 : G2; B = B < 0 ? 0 : B > 255 ? 255 : B;
    data[k * 4] = ((R >> sh) << sh) * 255 / top; data[k * 4 + 1] = ((G2 >> sh) << sh) * 255 / top; data[k * 4 + 2] = ((B >> sh) << sh) * 255 / top; data[k * 4 + 3] = 255;
  };
  if (!g.idx) {
    const s = Math.max(1, Math.round(o.pointSize || 1)), c0 = o.point || base;
    for (let i = 0; i < n; i++) { if (!ok[i]) continue; const f = fogAt(i), c = useCol ? [g.col[i * 4], g.col[i * 4 + 1], g.col[i * 4 + 2]] : c0; const px = Math.floor(sx[i] - s / 2), py = Math.floor(sy[i] - s / 2); for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) { const X = px + dx, Y = py + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const k = Y * W + X; if (sz[i] >= depth[k]) continue; depth[k] = sz[i]; put(k, c[0] + (fogC[0] - c[0]) * f, c[1] + (fogC[1] - c[1]) * f, c[2] + (fogC[2] - c[2]) * f, X, Y); } }
    return { data, width: W, height: H };
  }
  const x = g.idx, K = m4.normal(V);
  const lit = (nx, ny, nz) => { if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; } return 0.3 + 0.8 * Math.max(nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2], 0); };
  // light per vertex, once
  let vl = null;
  if (lighting === 'gouraud' && g.nrm) { vl = new Float32Array(n); for (let i = 0; i < n; i++) { const a = g.nrm[i * 3], b = g.nrm[i * 3 + 1], c = g.nrm[i * 3 + 2]; vl[i] = lit(K[0] * a + K[1] * b + K[2] * c, K[3] * a + K[4] * b + K[5] * c, K[6] * a + K[7] * b + K[8] * c); } }
  const cr = new Float32Array(3), cg = new Float32Array(3), cb = new Float32Array(3);
  for (let t = 0; t < x.length; t += 3) {
    const a = x[t], b = x[t + 1], c = x[t + 2]; if (!ok[a] || !ok[b] || !ok[c]) continue;
    const x0 = sx[a], y0 = sy[a], x1 = sx[b], y1 = sy[b], x2 = sx[c], y2 = sy[c], area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(area) < 1e-9) continue;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2))), minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;
    let fl = 1;
    if (lighting !== 'none' && !vl) { const ux = ex[b] - ex[a], uy = ey[b] - ey[a], uz = vz[b] - vz[a], wx = ex[c] - ex[a], wy = ey[c] - ey[a], wz = vz[c] - vz[a]; const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, l = Math.hypot(nx, ny, nz) || 1; fl = lit(nx / l, ny / l, nz / l); }
    const tri = [a, b, c];
    for (let k = 0; k < 3; k++) { // colour at each corner: (vertex colour or base) × light, then the distance cue
      const i = tri[k], l = lighting === 'none' ? 1 : vl ? vl[i] : fl, f = tex ? 0 : fogAt(i);
      let r = tex ? 1 : base[0], gg = tex ? 1 : base[1], bl = tex ? 1 : base[2]; if (useCol) { r = g.col[i * 4]; gg = g.col[i * 4 + 1]; bl = g.col[i * 4 + 2]; }
      r *= l; gg *= l; bl *= l; cr[k] = r + (fogC[0] - r) * f; cg[k] = gg + (fogC[1] - gg) * f; cb[k] = bl + (fogC[2] - bl) * f;
    }
    const fa = tex ? fogAt(a) : 0, fb = tex ? fogAt(b) : 0, fc = tex ? fogAt(c) : 0;
    const u0 = tex ? g.uv[a * 2] : 0, v0 = tex ? g.uv[a * 2 + 1] : 0, u1 = tex ? g.uv[b * 2] : 0, v1 = tex ? g.uv[b * 2 + 1] : 0, u2 = tex ? g.uv[c * 2] : 0, v2 = tex ? g.uv[c * 2 + 1] : 0;
    for (let Y = minY; Y <= maxY; Y++) for (let X = minX; X <= maxX; X++) {
      const px = X + 0.5, py = Y + 0.5, w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area, w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area, w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const z = w0 * sz[a] + w1 * sz[b] + w2 * sz[c], k = Y * W + X; if (z >= depth[k] || z < -1) continue;
      let r = w0 * cr[0] + w1 * cr[1] + w2 * cr[2], gg = w0 * cg[0] + w1 * cg[1] + w2 * cg[2], bl = w0 * cb[0] + w1 * cb[1] + w2 * cb[2];
      if (tex) {
        const i = texel(tex, w0 * u0 + w1 * u1 + w2 * u2, w0 * v0 + w1 * v1 + w2 * v2), d = tex.data; if (d[i + 3] < 128) continue; // cut-out transparency
        const f = w0 * fa + w1 * fb + w2 * fc; r *= d[i] / 255; gg *= d[i + 1] / 255; bl *= d[i + 2] / 255;
        r += (fogC[0] - r) * f; gg += (fogC[1] - gg) * f; bl += (fogC[2] - bl) * f;
      }
      depth[k] = z; put(k, r, gg, bl, X, Y);
    }
  }
  if (o.wireframe) {
    const seen = new Set(), wc = o.wire || [1, 1, 1];
    for (let i = 0; i < x.length; i += 3) for (let e = 0; e < 3; e++) {
      const a = x[i + e], b = x[i + (e + 1) % 3], key = a < b ? a * n + b : b * n + a; if (seen.has(key) || !ok[a] || !ok[b]) continue; seen.add(key);
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(sx[b] - sx[a]), Math.abs(sy[b] - sy[a])))); if (steps > 8 * (W + H)) continue;
      for (let s = 0; s <= steps; s++) { const q = s / steps, X = Math.round(sx[a] + (sx[b] - sx[a]) * q - 0.5), Y = Math.round(sy[a] + (sy[b] - sy[a]) * q - 0.5); if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const z = sz[a] + (sz[b] - sz[a]) * q - 2e-4, k = Y * W + X; if (z > depth[k]) continue; put(k, wc[0], wc[1], wc[2], X, Y); }
    }
  }
  return { data, width: W, height: H };
}

/** the small frame for an output of W×H: whole-number pixel scale so every retro pixel is the same size */
export function retroFrame(W, H, pixels = 240) {
  const scale = Math.max(1, Math.round(H / Math.max(16, pixels)));
  return { scale, w: Math.ceil(W / scale), h: Math.ceil(H / scale) };
}
/** draw a ps1Render result into a 2D context rect, blown up with hard pixels. mk(w,h) → canvas */
export function blitRetro(ctx2d, rect, img, scale, mk) {
  const c = mk(img.width, img.height); c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  ctx2d.save(); ctx2d.beginPath(); ctx2d.rect(rect.x, rect.y, rect.w, rect.h); ctx2d.clip(); ctx2d.imageSmoothingEnabled = false;
  ctx2d.drawImage(c, 0, 0, img.width, img.height, rect.x, rect.y, img.width * scale, img.height * scale); ctx2d.restore();
}

// ───────────────────────────────────────────────────────── colours ──
/** "#rgb" | "#rrggbb" | "r,g,b" (0..255) → [r,g,b] in 0..1, or null */
export function parseColor(s) {
  if (Array.isArray(s)) return s.length >= 3 ? s.slice(0, 3).map((v) => (v > 1 ? v / 255 : v)) : null;
  const t = String(s ?? '').trim(), m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(t);
  if (m) { const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]; return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255); }
  const p = t.split(/[\s,]+/).map(Number); return p.length === 3 && p.every((v) => Number.isFinite(v) && v >= 0 && v <= 255) ? p.map((v) => v / 255) : null;
}
/** colour ramp through evenly spaced stops; t in 0..1 */
export function ramp(stops, t) {
  if (stops.length === 1) return stops[0].slice();
  const u = Math.max(0, Math.min(1, t)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(u)), f = u - i, a = stops[i], b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
/** one colour per triangle: unshare the vertices and give all three the average (or the texture colour at the centre) */
export function faceColors(g, tex) {
  const x = g.idx, T = x.length / 3, pos = new Float32Array(T * 9), col = new Float32Array(T * 12), idx = new Uint32Array(T * 3);
  for (let t = 0; t < T; t++) {
    let r = 0, gg = 0, b = 0, al = 0, u = 0, v = 0;
    for (let k = 0; k < 3; k++) {
      const i = x[t * 3 + k]; pos[t * 9 + k * 3] = g.pos[i * 3]; pos[t * 9 + k * 3 + 1] = g.pos[i * 3 + 1]; pos[t * 9 + k * 3 + 2] = g.pos[i * 3 + 2]; idx[t * 3 + k] = t * 3 + k;
      if (g.col) { r += g.col[i * 4]; gg += g.col[i * 4 + 1]; b += g.col[i * 4 + 2]; al += g.col[i * 4 + 3]; } else { r++; gg++; b++; al++; }
      if (g.uv) { u += g.uv[i * 2]; v += g.uv[i * 2 + 1]; }
    }
    r /= 3; gg /= 3; b /= 3; al /= 3;
    if (tex && g.uv) { const c = sampleTexture(tex, u / 3, v / 3); r *= c[0]; gg *= c[1]; b *= c[2]; }
    for (let k = 0; k < 3; k++) { const o = (t * 3 + k) * 4; col[o] = r; col[o + 1] = gg; col[o + 2] = b; col[o + 3] = al; }
  }
  return { pos, idx, col };
}
/** reduce an RGBA float colour array to at most `count` colours (median cut), in place. → number of colours used */
export function quantizeColors(col, count) {
  const n = col.length / 4, map = new Map();
  for (let i = 0; i < n; i++) { const k = (Math.round(col[i * 4] * 255) << 16) | (Math.round(col[i * 4 + 1] * 255) << 8) | Math.round(col[i * 4 + 2] * 255); map.set(k, (map.get(k) || 0) + 1); }
  if (map.size <= count) return map.size;
  let boxes = [[...map].map(([k, w]) => [k >> 16 & 255, k >> 8 & 255, k & 255, w])];
  while (boxes.length < count) {
    let bi = -1, bs = 0, bc = 0;
    for (const [i, bx] of boxes.entries()) { if (bx.length < 2) continue; for (let c = 0; c < 3; c++) { let lo = 255, hi = 0; for (const e of bx) { if (e[c] < lo) lo = e[c]; if (e[c] > hi) hi = e[c]; } if (hi - lo > bs) { bs = hi - lo; bi = i; bc = c; } } }
    if (bi < 0) break;
    const bx = boxes[bi].sort((p, q) => p[bc] - q[bc]), total = bx.reduce((s, e) => s + e[3], 0); let acc = 0, cut = 1;
    for (let i = 0; i < bx.length - 1; i++) { acc += bx[i][3]; if (acc >= total / 2) { cut = i + 1; break; } cut = i + 1; }
    boxes.splice(bi, 1, bx.slice(0, cut), bx.slice(cut));
  }
  const to = new Map();
  for (const bx of boxes) { let r = 0, g = 0, b = 0, w = 0; for (const e of bx) { r += e[0] * e[3]; g += e[1] * e[3]; b += e[2] * e[3]; w += e[3]; } const c = [r / w / 255, g / w / 255, b / w / 255]; for (const e of bx) to.set((e[0] << 16) | (e[1] << 8) | e[2], c); }
  for (let i = 0; i < n; i++) { const c = to.get((Math.round(col[i * 4] * 255) << 16) | (Math.round(col[i * 4 + 1] * 255) << 8) | Math.round(col[i * 4 + 2] * 255)); col[i * 4] = c[0]; col[i * 4 + 1] = c[1]; col[i * 4 + 2] = c[2]; }
  return boxes.length;
}
/** snap positions to a grid of `cells` steps along the longest side of the box, in place. → the step */
export function snapPositions(g, bb, cells) {
  const step = Math.max(...bb.size) / cells; if (!(step > 0)) return 0;
  for (let i = 0; i < g.pos.length; i++) { const o = bb.min[i % 3]; g.pos[i] = o + Math.round((g.pos[i] - o) / step) * step; }
  return step;
}
