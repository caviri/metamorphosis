// μεταμόρφωσις :: mesh/render — pictures of a geo. Two back ends with the same camera and the same lighting:
// WebGL2 (fast, antialiased) and a plain z-buffer rasteriser in JS (works anywhere, also without a GPU).
import { m4, bbox, computeNormals } from './geom.js';
import { ps1Render, shrinkTexture } from './retro.js';

export const VIEWS = { iso: [35, 28], front: [0, 0], back: [180, 0], right: [90, 0], left: [-90, 0], top: [0, 89.9], bottom: [0, -89.9] };
const LIGHT = (() => { const l = [0.35, 0.55, 0.76], n = Math.hypot(...l); return l.map((v) => v / n); })();

/** orbit camera looking at the centre of the bounding box. azimuth/elevation in degrees, zoom 1 = object fills the frame */
export function camera(bb, { azimuth = 35, elevation = 28, zoom = 1, fov = 35, projection = 'perspective', aspect = 1, target = null } = {}) {
  const radius = Math.max(bb.diagonal / 2, 1e-9), t = target || bb.center, a = azimuth * Math.PI / 180, e = Math.max(-89.9, Math.min(89.9, elevation)) * Math.PI / 180;
  const half = fov * Math.PI / 360, fit = aspect >= 1 ? half : Math.atan(Math.tan(half) * aspect);
  const dist = projection === 'orthographic' ? radius * 4 : radius / Math.sin(fit) / zoom * 1.04;
  const eye = [t[0] + dist * Math.sin(a) * Math.cos(e), t[1] + dist * Math.sin(e), t[2] + dist * Math.cos(a) * Math.cos(e)];
  const view = m4.lookAt(eye, t, [0, 1, 0]), near = Math.max(dist - radius * 1.5, radius * 0.005), far = dist + radius * 1.5;
  const hh = radius / zoom * 1.04, proj = projection === 'orthographic' ? m4.ortho(hh * Math.max(1, aspect), hh / Math.min(1, aspect), near, far) : m4.perspective(half * 2, aspect, near, far);
  return { view, proj, eye, radius, dist };
}

const rgb = (c, fallback) => {
  if (Array.isArray(c)) return c;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c || ''); if (!m) return fallback;
  const h = m[1].length === 3 ? [...m[1]].map((x) => x + x).join('') : m[1];
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
};
export const THEMES = {
  phosphor: { color: '#59e08a', background: '#07110b', wire: '#c9ffd9', point: '#8dffb0' },
  clay: { color: '#c9c3b8', background: '#f3f1ec', wire: '#3a3a3a', point: '#444444' },
  dark: { color: '#9fb4c8', background: '#101418', wire: '#e8f0f8', point: '#cfe0f0' },
  blueprint: { color: '#6fa8ff', background: '#0b1d3a', wire: '#e6f0ff', point: '#bcd6ff' },
  retro: { color: '#c9c4b5', background: '#2a2d4e', wire: '#f4e9c1', point: '#e8dfc0' },
};
export function styleOf(o = {}) {
  const th = THEMES[o.theme] || THEMES.phosphor;
  return { color: rgb(o.color, rgb(th.color)), background: o.background === 'transparent' ? null : rgb(o.background, rgb(th.background)), wire: rgb(o.wireColor, rgb(th.wire)), point: rgb(th.point), shading: o.shading || 'auto', wireframe: !!o.wireframe, vertexColors: o.vertexColors !== false, pointSize: o.pointSize || 2 };
}

/** unique undirected edges as a line index */
function edgeIndex(idx, nVerts) {
  const seen = new Set(), out = [];
  for (let i = 0; i < idx.length; i += 3) for (let k = 0; k < 3; k++) { const a = idx[i + k], b = idx[i + (k + 1) % 3], key = a < b ? a * nVerts + b : b * nVerts + a; if (!seen.has(key)) { seen.add(key); out.push(a, b); } }
  return Uint32Array.from(out);
}
/** geo prepared for drawing: smooth normals when shading asks for them */
export function prepare(geo, shading) {
  if (!geo.idx) return { geo, flat: true };
  if (shading === 'flat') return { geo, flat: true };
  if (geo.nrm) return { geo, flat: false };
  if (shading === 'smooth') return { geo: computeNormals(geo, 'smooth'), flat: false };
  return { geo, flat: true }; // auto without normals: faceted, which shows the real triangles
}

// ──────────────────────────────────────────────────────────── WebGL ──
const VS = `#version 300 es
in vec3 aPos; in vec3 aNrm; in vec4 aCol; uniform mat4 uView, uProj; uniform float uPoint; out vec3 vPos; out vec3 vNrm; out vec4 vCol;
void main(){ vec4 p = uView * vec4(aPos, 1.0); vPos = p.xyz; vNrm = mat3(uView) * aNrm; vCol = aCol; gl_Position = uProj * p; gl_PointSize = uPoint; }`;
const FS = `#version 300 es
precision highp float; in vec3 vPos; in vec3 vNrm; in vec4 vCol; uniform vec3 uColor, uLight; uniform int uMode; uniform float uUseCol; out vec4 o;
void main(){
  if (uMode == 2) { o = vec4(mix(uColor, vCol.rgb, uUseCol), 1.0); return; }
  vec3 n = uMode == 1 ? normalize(cross(dFdx(vPos), dFdy(vPos))) : normalize(vNrm);
  float back = 1.0; if (n.z < 0.0) { n = -n; back = 0.62; }
  float d = max(dot(n, uLight), 0.0), rim = pow(1.0 - max(n.z, 0.0), 3.0) * 0.18;
  vec3 base = mix(uColor, vCol.rgb, uUseCol);
  o = vec4(base * (0.2 + 0.8 * d) * back + rim, 1.0);
}`;
export class GLRenderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl; this.canvas = canvas;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(s)}`); return s; };
    const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    for (const [i, n] of ['aPos', 'aNrm', 'aCol'].entries()) gl.bindAttribLocation(p, i, n);
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`program: ${gl.getProgramInfoLog(p)}`);
    this.p = p; this.u = Object.fromEntries(['uView', 'uProj', 'uPoint', 'uColor', 'uLight', 'uMode', 'uUseCol'].map((n) => [n, gl.getUniformLocation(p, n)]));
    this.buffers = [];
  }
  setGeo(geo, shading = 'auto') {
    const gl = this.gl; for (const b of this.buffers) gl.deleteBuffer(b); this.buffers = [];
    const { geo: g, flat } = prepare(geo, shading); this.flat = flat; this.tri = !!g.idx; this.hasCol = !!g.col;
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    const attr = (i, data, n) => { const b = gl.createBuffer(); this.buffers.push(b); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 0, 0); };
    attr(0, g.pos, 3);
    if (g.nrm) attr(1, g.nrm, 3); else gl.vertexAttrib3f(1, 0, 0, 1);
    if (g.col) attr(2, g.col, 4); else gl.vertexAttrib4f(2, 1, 1, 1, 1);
    this.count = g.pos.length / 3;
    if (g.idx) {
      const b = gl.createBuffer(); this.buffers.push(b); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, g.idx, gl.STATIC_DRAW); this.ibo = b; this.nIdx = g.idx.length;
      this.edges = null; this.src = g;
    }
    gl.bindVertexArray(null);
  }
  draw(cam, st) {
    const gl = this.gl, u = this.u; gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (st.background) gl.clearColor(st.background[0], st.background[1], st.background[2], 1); else gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    gl.useProgram(this.p); gl.bindVertexArray(this.vao);
    gl.uniformMatrix4fv(u.uView, false, cam.view); gl.uniformMatrix4fv(u.uProj, false, cam.proj); gl.uniform3fv(u.uLight, LIGHT); gl.uniform1f(u.uPoint, st.pointSize);
    gl.uniform1f(u.uUseCol, this.hasCol && st.vertexColors ? 1 : 0);
    if (!this.tri) { gl.uniform1i(u.uMode, 2); gl.uniform3fv(u.uColor, st.point); gl.drawArrays(gl.POINTS, 0, this.count); gl.bindVertexArray(null); return; }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.uniform1i(u.uMode, this.flat ? 1 : 0); gl.uniform3fv(u.uColor, st.color);
    if (st.wireframe) { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1); }
    gl.drawElements(gl.TRIANGLES, this.nIdx, gl.UNSIGNED_INT, 0);
    if (st.wireframe) {
      gl.disable(gl.POLYGON_OFFSET_FILL);
      if (!this.edges) { this.edges = gl.createBuffer(); this.buffers.push(this.edges); const e = edgeIndex(this.src.idx, this.count); this.nEdges = e.length; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edges); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, e, gl.STATIC_DRAW); }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edges); gl.uniform1i(u.uMode, 2); gl.uniform1f(u.uUseCol, 0); gl.uniform3fv(u.uColor, st.wire); gl.drawElements(gl.LINES, this.nEdges, gl.UNSIGNED_INT, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    }
    gl.bindVertexArray(null);
  }
  dispose() { const gl = this.gl; for (const b of this.buffers) gl.deleteBuffer(b); gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}

// ───────────────────────────────────────────────────────── software ──
/** → ImageData-like {data: Uint8ClampedArray, width, height} */
export function softwareRender(geo, cam, W, H, st) {
  const { geo: g, flat } = prepare(geo, st.shading), n = g.pos.length / 3, V = cam.view, P = cam.proj;
  const sx = new Float32Array(n), sy = new Float32Array(n), sz = new Float32Array(n), vx = new Float32Array(n), vy = new Float32Array(n), vz = new Float32Array(n), ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = g.pos[i * 3], y = g.pos[i * 3 + 1], z = g.pos[i * 3 + 2];
    const ex = V[0] * x + V[4] * y + V[8] * z + V[12], ey = V[1] * x + V[5] * y + V[9] * z + V[13], ez = V[2] * x + V[6] * y + V[10] * z + V[14];
    const cx = P[0] * ex + P[8] * ez + P[12], cy = P[5] * ey + P[9] * ez + P[13], cz = P[10] * ez + P[14], cw = P[11] * ez + P[15];
    vx[i] = ex; vy[i] = ey; vz[i] = ez; ok[i] = cw > 1e-9 ? 1 : 0;
    sx[i] = (cx / cw * 0.5 + 0.5) * W; sy[i] = (0.5 - cy / cw * 0.5) * H; sz[i] = cz / cw;
  }
  const data = new Uint8ClampedArray(W * H * 4), depth = new Float32Array(W * H).fill(Infinity), bg = st.background;
  if (bg) for (let i = 0; i < W * H; i++) { data[i * 4] = bg[0] * 255; data[i * 4 + 1] = bg[1] * 255; data[i * 4 + 2] = bg[2] * 255; data[i * 4 + 3] = 255; }
  const useCol = g.col && st.vertexColors, base = st.color;
  const shade = (nx, ny, nz) => { let back = 1; if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; back = 0.62; } const d = Math.max(nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2], 0), rim = (1 - Math.max(nz, 0)) ** 3 * 0.18; return [(0.2 + 0.8 * d) * back, rim]; };
  if (!g.idx) {
    const s = Math.max(1, Math.round(st.pointSize)), c0 = st.point;
    for (let i = 0; i < n; i++) { if (!ok[i]) continue; const px = Math.floor(sx[i] - s / 2), py = Math.floor(sy[i] - s / 2); for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) { const X = px + dx, Y = py + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const k = Y * W + X; if (sz[i] >= depth[k]) continue; depth[k] = sz[i]; const c = useCol ? [g.col[i * 4], g.col[i * 4 + 1], g.col[i * 4 + 2]] : c0; data[k * 4] = c[0] * 255; data[k * 4 + 1] = c[1] * 255; data[k * 4 + 2] = c[2] * 255; data[k * 4 + 3] = 255; } }
    return { data, width: W, height: H };
  }
  const x = g.idx, K = m4.normal(V);
  const vn = (i) => { const a = g.nrm[i * 3], b = g.nrm[i * 3 + 1], c = g.nrm[i * 3 + 2]; return [K[0] * a + K[1] * b + K[2] * c, K[3] * a + K[4] * b + K[5] * c, K[6] * a + K[7] * b + K[8] * c]; };
  for (let t = 0; t < x.length; t += 3) {
    const a = x[t], b = x[t + 1], c = x[t + 2]; if (!ok[a] || !ok[b] || !ok[c]) continue;
    const x0 = sx[a], y0 = sy[a], x1 = sx[b], y1 = sy[b], x2 = sx[c], y2 = sy[c], area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(area) < 1e-9) continue;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2))), minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;
    let fl = null, na, nb, nc;
    if (flat) { const ux = vx[b] - vx[a], uy = vy[b] - vy[a], uz = vz[b] - vz[a], wx = vx[c] - vx[a], wy = vy[c] - vy[a], wz = vz[c] - vz[a]; let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx; const l = Math.hypot(nx, ny, nz) || 1; fl = shade(nx / l, ny / l, nz / l); } else { na = vn(a); nb = vn(b); nc = vn(c); }
    for (let Y = minY; Y <= maxY; Y++) for (let X = minX; X <= maxX; X++) {
      const px = X + 0.5, py = Y + 0.5, w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area, w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area, w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const z = w0 * sz[a] + w1 * sz[b] + w2 * sz[c], k = Y * W + X; if (z >= depth[k] || z < -1) continue; depth[k] = z;
      let s = fl; if (!s) { const nx = w0 * na[0] + w1 * nb[0] + w2 * nc[0], ny = w0 * na[1] + w1 * nb[1] + w2 * nc[1], nz = w0 * na[2] + w1 * nb[2] + w2 * nc[2], l = Math.hypot(nx, ny, nz) || 1; s = shade(nx / l, ny / l, nz / l); }
      let r = base[0], gg = base[1], bl = base[2]; if (useCol) { r = w0 * g.col[a * 4] + w1 * g.col[b * 4] + w2 * g.col[c * 4]; gg = w0 * g.col[a * 4 + 1] + w1 * g.col[b * 4 + 1] + w2 * g.col[c * 4 + 1]; bl = w0 * g.col[a * 4 + 2] + w1 * g.col[b * 4 + 2] + w2 * g.col[c * 4 + 2]; }
      data[k * 4] = (r * s[0] + s[1]) * 255; data[k * 4 + 1] = (gg * s[0] + s[1]) * 255; data[k * 4 + 2] = (bl * s[0] + s[1]) * 255; data[k * 4 + 3] = 255;
    }
  }
  if (st.wireframe) {
    const e = edgeIndex(x, n), wc = st.wire;
    for (let i = 0; i < e.length; i += 2) {
      const a = e[i], b = e[i + 1]; if (!ok[a] || !ok[b]) continue;
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(sx[b] - sx[a]), Math.abs(sy[b] - sy[a]))));
      if (steps > 8 * (W + H)) continue;
      for (let s = 0; s <= steps; s++) { const t = s / steps, X = Math.round(sx[a] + (sx[b] - sx[a]) * t - 0.5), Y = Math.round(sy[a] + (sy[b] - sy[a]) * t - 0.5); if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const z = sz[a] + (sz[b] - sz[a]) * t - 2e-4, k = Y * W + X; if (z > depth[k]) continue; data[k * 4] = wc[0] * 255; data[k * 4 + 1] = wc[1] * 255; data[k * 4 + 2] = wc[2] * 255; data[k * 4 + 3] = 255; }
    }
  }
  return { data, width: W, height: H };
}

/**
 * Render one view into a 2D canvas context region. backend 'auto' | 'webgl' | 'software'. Returns the backend used.
 * mk(w, h) must return a fresh canvas (OffscreenCanvas or <canvas>).
 */
export function renderInto(ctx2d, rect, geo, camOpts, st, backend, mk) {
  const bb = bbox(geo), cam = camera(bb, { ...camOpts, aspect: rect.w / rect.h });
  if (backend !== 'software') {
    let r = null;
    try { const c = mk(rect.w, rect.h); r = new GLRenderer(c); r.setGeo(geo, st.shading); r.draw(cam, st); ctx2d.drawImage(c, rect.x, rect.y); r.dispose(); return 'webgl'; }
    catch (e) { r?.dispose?.(); if (backend === 'webgl') throw new Error(`WebGL2 rendering failed (${e.message}); use backend=software`); }
  }
  const ss = rect.w * rect.h <= 2.5e6 ? 2 : 1, img = softwareRender(geo, cam, rect.w * ss, rect.h * ss, st);
  const c = mk(img.width, img.height); c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  ctx2d.imageSmoothingEnabled = true; ctx2d.imageSmoothingQuality = 'high'; ctx2d.drawImage(c, 0, 0, img.width, img.height, rect.x, rect.y, rect.w, rect.h);
  return 'software';
}

// ─────────────────────────────────────────────────────────── viewer ──
/** interactive orbit view inside `el`. Returns {dispose}. */
export function viewer(el, geo, { theme = 'phosphor', caption = '', tex = null } = {}) {
  const wrap = document.createElement('div'); wrap.style.cssText = 'position:relative;width:100%;height:100%;min-height:260px;display:flex;flex-direction:column;gap:6px';
  const stage = document.createElement('div'); stage.style.cssText = 'position:relative;flex:1 1 auto;min-height:220px;border:1px solid currentColor;opacity:.98;overflow:hidden;touch-action:none;cursor:grab';
  const canvas = document.createElement('canvas'); canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
  const pc = document.createElement('canvas'); pc.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;image-rendering:pixelated';
  stage.append(canvas, pc);
  const bar = document.createElement('div'); bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;font:12px ui-monospace,Consolas,monospace';
  const st = styleOf({ theme }), state = { azimuth: 35, elevation: 28, zoom: 1, target: null, projection: 'perspective' }, bb = bbox(geo);
  let gl = null, backend = 'software', raf = 0, shading = 'auto', dead = false, c2d = null, retro = false, spin = false, last = 0, small = null;
  const rst = styleOf({ theme: 'retro' });
  try { gl = new GLRenderer(canvas); gl.setGeo(geo, shading); backend = 'webgl'; } catch { gl = null; c2d = canvas.getContext('2d'); }
  const draw = () => {
    raf = 0; if (dead) return;
    if (spin) { const now = performance.now(); state.azimuth += Math.min(100, now - (last || now)) * 0.04; last = now; raf = requestAnimationFrame(draw); }
    if (retro) { // the old-console look: a ~240-line frame, drawn by the software rasteriser and shown with hard pixels
      const k = Math.max(2, Math.round(stage.clientHeight / 200)), W = Math.max(2, Math.ceil(stage.clientWidth / k)), H = Math.max(2, Math.ceil(stage.clientHeight / k));
      if (pc.width !== W || pc.height !== H) { pc.width = W; pc.height = H; }
      small ||= tex ? shrinkTexture(tex, 128) : null;
      const img = ps1Render(geo, camera(bb, { ...state, aspect: W / H }), W, H, { color: rst.color, background: rst.background, wire: rst.wire, point: rst.point, wireframe: st.wireframe, lighting: shading === 'flat' || !geo.nrm ? 'flat' : 'gouraud', tex: small, fog: 0.35, pointSize: 1 });
      pc.getContext('2d').putImageData(new ImageData(img.data, W, H), 0, 0); return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(2, Math.round(stage.clientWidth * dpr)), h = Math.max(2, Math.round(stage.clientHeight * dpr));
    if (gl) { if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; } gl.draw(camera(bb, { ...state, aspect: w / h }), { ...st, shading }); return; }
    const k = Math.min(1, Math.sqrt(160000 / (w * h))), W = Math.max(2, Math.round(w * k)), H = Math.max(2, Math.round(h * k)); // keep it interactive
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const img = softwareRender(geo, camera(bb, { ...state, aspect: W / H }), W, H, { ...st, shading }); c2d.putImageData(new ImageData(img.data, W, H), 0, 0);
  };
  const ask = () => { if (!raf) raf = requestAnimationFrame(draw); };
  const btn = (label, title, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.title = title; b.style.cssText = 'font:inherit;color:inherit;background:transparent;border:1px solid currentColor;padding:2px 8px;cursor:pointer'; b.onclick = () => { fn(b); ask(); }; bar.appendChild(b); return b; };
  btn('wire', 'show triangle edges', (b) => { st.wireframe = !st.wireframe; b.style.fontWeight = st.wireframe ? 'bold' : ''; });
  btn('shade', 'faceted / smooth shading', () => { shading = shading === 'smooth' ? 'flat' : 'smooth'; if (gl) gl.setGeo(geo, shading); });
  btn('ortho', 'perspective / orthographic', (b) => { state.projection = state.projection === 'perspective' ? 'orthographic' : 'perspective'; b.style.fontWeight = state.projection === 'orthographic' ? 'bold' : ''; });
  btn('ps1', 'first-generation console look: low resolution, wobbling vertices, 15-bit colour', (b) => { retro = !retro; pc.style.display = retro ? 'block' : 'none'; canvas.style.visibility = retro ? 'hidden' : ''; b.style.fontWeight = retro ? 'bold' : ''; });
  btn('spin', 'turn the model slowly', (b) => { spin = !spin; last = 0; b.style.fontWeight = spin ? 'bold' : ''; });
  for (const v of ['iso', 'front', 'right', 'top']) btn(v, `${v} view`, () => { [state.azimuth, state.elevation] = VIEWS[v]; state.zoom = 1; state.target = null; });
  const note = document.createElement('span'); note.style.opacity = '.75'; note.textContent = `${caption}${caption ? ' · ' : ''}${backend} · drag = orbit, wheel = zoom, shift-drag = pan`; bar.appendChild(note);
  let drag = null;
  stage.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 || e.button === 1 }; stage.setPointerCapture(e.pointerId); stage.style.cursor = 'grabbing'; e.preventDefault(); });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
    if (drag.pan) {
      const cam = camera(bb, { ...state, aspect: 1 }), V = cam.view, k = cam.dist / Math.max(1, stage.clientHeight) * 0.8, t = state.target || bb.center.slice();
      state.target = [t[0] - (V[0] * dx - V[1] * dy) * k, t[1] - (V[4] * dx - V[5] * dy) * k, t[2] - (V[8] * dx - V[9] * dy) * k];
    } else { state.azimuth -= dx * 0.5; state.elevation = Math.max(-89.9, Math.min(89.9, state.elevation + dy * 0.5)); }
    ask();
  });
  const up = () => { drag = null; stage.style.cursor = 'grab'; };
  stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  stage.addEventListener('wheel', (e) => { e.preventDefault(); state.zoom = Math.max(0.1, Math.min(40, state.zoom * Math.exp(-e.deltaY * 0.0015))); ask(); }, { passive: false });
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(ask) : null; ro?.observe(stage);
  wrap.append(stage, bar); el.appendChild(wrap); ask();
  return { backend, redraw: draw, dispose() { dead = true; ro?.disconnect(); if (raf) cancelAnimationFrame(raf); gl?.dispose(); } };
}
