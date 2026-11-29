// μεταμόρφωσις :: bim/plan — a floor plan drawn from the tessellated model: a horizontal cut through one storey.
// What the plane cuts is filled (poché); doors get a leaf and swing arc, windows a light frame; things standing on
// the floor below the cut (stairs, furniture) are drawn by their edges; spaces are labelled with name and area.
// Paper space: x east, y north up; the SVG is in metres with a physical size for the chosen scale.
import { section } from '../mesh/geom.js';
import { isA } from './ifc.js';

const THEMES = {
  paper: { bg: '#ffffff', cut: '#262626', cutLine: '#000000', slab: '#f4f2ec', slabLine: '#b9b4a8', thin: '#6b6b6b', glass: '#ffffff', door: '#333333', text: '#111111', sub: '#555555', space: '#2f7d54' },
  blueprint: { bg: '#0b2a5b', cut: '#dfeaff', cutLine: '#ffffff', slab: '#103670', slabLine: '#5c86c9', thin: '#a9c4f2', glass: '#0b2a5b', door: '#ffffff', text: '#ffffff', sub: '#c9dbfb', space: '#bfe3ff' },
};
export const PLAN_THEMES = Object.keys(THEMES);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n = (x) => +x.toFixed(4);
const yRange = (g) => { let a = Infinity, b = -Infinity; for (let i = 1; i < g.pos.length; i += 3) { const v = g.pos[i]; if (v < a) a = v; if (v > b) b = v; } return [a, b]; };
const area2 = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return a / 2; };
const inside = (pt, poly) => { let c = false; for (let j = 0, m = poly.length - 1; j < poly.length; m = j++) { const [xi, yi] = poly[j], [xj, yj] = poly[m]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) c = !c; } return c; };
/** cut a geo at height y → [{closed, pts:[[x, z]…]}] in paper coordinates (x, z) */
const cutAt = (geo, y) => section(geo, [0, 1, 0], y).map((l) => ({ closed: l.closed, pts: l.points.map((p) => [p[0], p[2]]) })).filter((l) => l.pts.length > 1);
const pathOf = (loops) => loops.map((l) => `M${l.pts.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}${l.closed ? 'Z' : ''}`).join(' ');
/** smallest rectangle around the footprint of a geo (over the edges of its convex hull): axes a (long) and b, extents, at(u, v) → [x, z] */
export function footprint(geo) {
  const p = geo.pos, cnt = p.length / 3, seen = new Set(), pts = [];
  for (let i = 0; i < cnt; i++) { const x = p[i * 3], z = p[i * 3 + 2], k = `${Math.round(x * 1e4)},${Math.round(z * 1e4)}`; if (!seen.has(k)) { seen.add(k); pts.push([x, z]); } }
  pts.sort((u, v) => u[0] - v[0] || u[1] - v[1]);
  const cr = (o, u, v) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]), hull = [];
  for (const q of pts) { while (hull.length >= 2 && cr(hull[hull.length - 2], hull[hull.length - 1], q) <= 0) hull.pop(); hull.push(q); }
  const lower = hull.length + 1; for (let i = pts.length - 2; i >= 0; i--) { const q = pts[i]; while (hull.length >= lower && cr(hull[hull.length - 2], hull[hull.length - 1], q) <= 0) hull.pop(); hull.push(q); }
  hull.pop();
  let best = null;
  const tryAxis = (ax, az) => { let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity; for (const [x, z] of hull.length ? hull : pts) { const u = x * ax + z * az, v = -x * az + z * ax; if (u < a0) a0 = u; if (u > a1) a1 = u; if (v < b0) b0 = v; if (v > b1) b1 = v; } const area = (a1 - a0) * (b1 - b0); if (!best || area < best.area - 1e-12) best = { area, ax, az, a0, a1, b0, b1 }; };
  tryAxis(1, 0);
  for (let i = 0; i < hull.length; i++) { const u = hull[i], v = hull[(i + 1) % hull.length], l = Math.hypot(v[0] - u[0], v[1] - u[1]); if (l > 1e-7) tryAxis((v[0] - u[0]) / l, (v[1] - u[1]) / l); }
  let { ax, az, a0, a1, b0, b1 } = best;
  if (b1 - b0 > a1 - a0) { [ax, az] = [-az, ax]; [a0, a1, b0, b1] = [b0, b1, -a1, -a0]; } // make a the long axis
  const a = [ax, az], b = [-az, ax], at = (u, v) => [u * a[0] + v * b[0], u * a[1] + v * b[1]];
  return { a, b, a0, a1, b0, b1, at, la: a1 - a0, lb: b1 - b0, hull };
}
/** sharp and boundary edges of a geo, projected: [[x0,z0,x1,z1]…] */
function featureEdges(geo, maxTris = 30000) {
  const p = geo.pos, x = geo.idx; if (!x || x.length / 3 > maxTris) return [];
  const key = (i) => `${Math.round(p[i * 3] * 2000)},${Math.round(p[i * 3 + 1] * 2000)},${Math.round(p[i * 3 + 2] * 2000)}`, ids = new Map(), vid = new Int32Array(p.length / 3);
  for (let i = 0; i < vid.length; i++) { const k = key(i); let v = ids.get(k); if (v === undefined) { v = ids.size; ids.set(k, v); } vid[i] = v; }
  const edges = new Map(), N = ids.size;
  for (let t = 0; t < x.length; t += 3) {
    const a = x[t], b = x[t + 1], c = x[t + 2], ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2], vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz); if (l < 1e-12) continue; nx /= l; ny /= l; nz /= l;
    for (const [i, j] of [[a, b], [b, c], [c, a]]) { const s = vid[i], e = vid[j]; if (s === e) continue; const k = s < e ? s * N + e : e * N + s, rec = edges.get(k); if (!rec) edges.set(k, { i, j, n: [nx, ny, nz], sharp: true, cnt: 1 }); else { rec.cnt++; if (rec.n[0] * nx + rec.n[1] * ny + rec.n[2] * nz > 0.94) rec.sharp = false; } }
  }
  const out = [], seen = new Set();
  for (const e of edges.values()) { if (!e.sharp && e.cnt > 1) continue; const s = [p[e.i * 3], p[e.i * 3 + 2], p[e.j * 3], p[e.j * 3 + 2]]; if (Math.hypot(s[2] - s[0], s[3] - s[1]) < 1e-4) continue; const k = s.map((v) => Math.round(v * 500)).join(','), k2 = [s[2], s[3], s[0], s[1]].map((v) => Math.round(v * 500)).join(','); if (seen.has(k) || seen.has(k2)) continue; seen.add(k); out.push(s); }
  return out;
}
/** a point well inside a polygon with holes */
function labelPoint(outer, holes) {
  let cx = 0, cy = 0, A = 0; for (let i = 0; i < outer.length; i++) { const p = outer[i], q = outer[(i + 1) % outer.length], w = p[0] * q[1] - q[0] * p[1]; A += w; cx += (p[0] + q[0]) * w; cy += (p[1] + q[1]) * w; }
  const ok = (pt) => inside(pt, outer) && !holes.some((h) => inside(pt, h)), dist = (pt) => { let d = Infinity; for (const poly of [outer, ...holes]) for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length], vx = b[0] - a[0], vy = b[1] - a[1], t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / (vx * vx + vy * vy || 1))); d = Math.min(d, Math.hypot(pt[0] - a[0] - t * vx, pt[1] - a[1] - t * vy)); } return d; };
  const c = Math.abs(A) > 1e-12 ? [cx / (3 * A), cy / (3 * A)] : outer[0];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of outer) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  let best = ok(c) ? c : null, bd = best ? dist(best) : -1; const need = Math.min(x1 - x0, y1 - y0) * 0.2;
  if (bd < need) for (let i = 1; i < 24; i++) for (let j = 1; j < 24; j++) { const pt = [x0 + (x1 - x0) * i / 24, y0 + (y1 - y0) * j / 24]; if (!ok(pt)) continue; const d = dist(pt); if (d > bd * 1.15) { bd = d; best = pt; } }
  return best || c;
}

/**
 * elements: [{id, TYPE, class, geo}] (Y up, metres); spaces: [{name, longName?, area?, geo}]
 * → { svg, width, height (mm on paper), extent, cut: {class: n}, spaces: [{name, area}] }
 */
export function planSvg({ elements, spaces = [], floor, cutHeight = 1.2, scale = 100, title = '', theme = 'paper', labels = true, dimensions = true, north = null }) {
  const T = THEMES[theme] || THEMES.paper, y = floor + cutHeight, k = scale / 1000; // k: metres of model per mm of paper
  const lw = 0.35 * k, thin = 0.13 * k, fs = 2.6 * k;
  const poche = [], light = [], glass = [], doors = [], outline = [], below = [], slabs = [], cut = {}; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (loops) => { for (const l of loops) for (const [x, z] of l.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < y0) y0 = z; if (z > y1) y1 = z; } };
  for (const e of elements) {
    const [lo, hi] = yRange(e.geo), Tn = e.TYPE;
    if (isA(Tn, 'IFCSLAB') || isA(Tn, 'IFCCOVERING') || isA(Tn, 'IFCFOOTING')) { if (hi > floor - 0.6 && hi < floor + 0.25 && hi - lo < 1.5) { const loops = cutAt(e.geo, (lo + hi) / 2).filter((l) => l.closed); if (loops.length) { slabs.push(...loops); grow(loops); } } if (!(lo < y && hi > y)) continue; }
    if (isA(Tn, 'IFCSITE') || isA(Tn, 'IFCGEOGRAPHICELEMENT') || isA(Tn, 'IFCSPACE') || isA(Tn, 'IFCOPENINGELEMENT')) continue;
    if (lo < y && hi > y) {
      if (isA(Tn, 'IFCDOOR')) { doors.push(footprint(e.geo)); cut[e.class] = (cut[e.class] || 0) + 1; continue; }
      if (isA(Tn, 'IFCWINDOW')) { const f = footprint(e.geo); glass.push(f); cut[e.class] = (cut[e.class] || 0) + 1; continue; }
      const loops = cutAt(e.geo, y); if (!loops.length) continue; cut[e.class] = (cut[e.class] || 0) + 1;
      if (isA(Tn, 'IFCWALL') || isA(Tn, 'IFCCOLUMN') || isA(Tn, 'IFCCURTAINWALL') || isA(Tn, 'IFCMEMBER') || isA(Tn, 'IFCPLATE') || isA(Tn, 'IFCBEAM') || isA(Tn, 'IFCCHIMNEY') || isA(Tn, 'IFCPILE')) { poche.push(...loops); grow(loops); }
      else if (isA(Tn, 'IFCSTAIR') || isA(Tn, 'IFCSTAIRFLIGHT') || isA(Tn, 'IFCRAMP') || isA(Tn, 'IFCRAMPFLIGHT') || isA(Tn, 'IFCFURNISHINGELEMENT') || isA(Tn, 'IFCRAILING')) { below.push(...featureEdges(e.geo)); outline.push(...loops); }
      else if (isA(Tn, 'IFCROOF') || isA(Tn, 'IFCSLAB')) outline.push(...loops);
      else { light.push(...loops); }
    } else if (hi <= y && hi > floor + 0.02 && lo > floor - 0.3 && !isA(Tn, 'IFCROOF')) { const ed = featureEdges(e.geo); if (ed.length < 4) { const h = footprint(e.geo).hull; if (h.length > 2) outline.push({ closed: true, pts: h }); } if (ed.length || true) { below.push(...ed); cut[`${e.class} (below the cut)`] = (cut[`${e.class} (below the cut)`] || 0) + 1; } }
  }
  if (!Number.isFinite(x0)) return null;
  // door swings reach beyond the walls: the frame and the dimension lines must clear them
  let ex0 = x0, ey0 = y0, ex1 = x1, ey1 = y1; for (const d of doors) { const m = (d.b0 + d.b1) / 2; for (const q of [d.at(d.a0, m + d.la), d.at(d.a1, m)]) { ex0 = Math.min(ex0, q[0]); ex1 = Math.max(ex1, q[0]); ey0 = Math.min(ey0, q[1]); ey1 = Math.max(ey1, q[1]); } }
  const W = x1 - x0, H = y1 - y0, pad = Math.max(14 * k, fs * 4), padB = pad + (title ? 10 * k : 6 * k), vx = ex0 - pad, vy = ey0 - pad, vw = ex1 - ex0 + 2 * pad, vh = ey1 - ey0 + pad + padB;
  // glTF z is IFC −y, so drawing (x, z) straight into SVG (y down) already puts north at the top
  const F = (loops) => loops, fz = (z) => z;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(vx)} ${n(vy)} ${n(vw)} ${n(vh)}" width="${n(vw / k)}mm" height="${n(vh / k)}mm" font-family="Helvetica, Arial, sans-serif">`, `<title>${esc(title || 'floor plan')}</title>`, `<rect x="${n(vx)}" y="${n(vy)}" width="${n(vw)}" height="${n(vh)}" fill="${T.bg}"/>`];
  if (slabs.length) out.push(`<path d="${pathOf(F(slabs))}" fill="${T.slab}" fill-rule="evenodd" stroke="${T.slabLine}" stroke-width="${n(thin)}"/>`);
  if (below.length) out.push(`<path d="${below.map((s) => `M${n(s[0])} ${n(fz(s[1]))}L${n(s[2])} ${n(fz(s[3]))}`).join('')}" fill="none" stroke="${T.thin}" stroke-width="${n(thin)}" stroke-linecap="round"/>`);
  if (outline.length) out.push(`<path d="${pathOf(F(outline))}" fill="none" stroke="${T.thin}" stroke-width="${n(thin * 1.6)}"/>`);
  if (light.length) out.push(`<path d="${pathOf(F(light))}" fill="${T.slab}" fill-rule="evenodd" stroke="${T.thin}" stroke-width="${n(thin * 1.6)}"/>`);
  // outline first, fill on top: joints between abutting walls disappear, the outer edge keeps its line
  if (poche.length) { const d = pathOf(F(poche)); out.push(`<path d="${d}" fill="none" stroke="${T.cutLine}" stroke-width="${n(lw * 1.6)}" stroke-linejoin="round"/><path d="${d}" fill="${T.cut}" fill-rule="nonzero"/>`); }
  const P = (pt) => `${n(pt[0])} ${n(fz(pt[1]))}`;
  for (const g of glass) { const c = [g.at(g.a0, g.b0), g.at(g.a1, g.b0), g.at(g.a1, g.b1), g.at(g.a0, g.b1)], m = (g.b0 + g.b1) / 2; out.push(`<path d="M${c.map(P).join('L')}Z" fill="${T.glass}" stroke="${T.cutLine}" stroke-width="${n(thin * 1.6)}"/><path d="M${P(g.at(g.a0, m))}L${P(g.at(g.a1, m))}" stroke="${T.cutLine}" stroke-width="${n(thin)}"/>`); }
  for (const d of doors) { const m = (d.b0 + d.b1) / 2, hinge = d.at(d.a0, m), tip = d.at(d.a0, m + d.la), end = d.at(d.a1, m), cr = d.b[0] * d.a[1] - d.b[1] * d.a[0]; out.push(`<path d="M${P(hinge)}L${P(tip)}" stroke="${T.door}" stroke-width="${n(lw * 0.8)}" fill="none"/><path d="M${P(tip)}A${n(d.la)} ${n(d.la)} 0 0 ${cr > 0 ? 1 : 0} ${P(end)}" stroke="${T.door}" stroke-width="${n(thin)}" fill="none"/>`); }
  const labelled = [];
  for (const s of spaces) {
    const [lo, hi] = yRange(s.geo); if (!(lo < y + 0.5 && hi > floor + 0.05)) continue;
    const loops = cutAt(s.geo, Math.min(Math.max(y, lo + 0.01), hi - 0.01)).filter((l) => l.closed && l.pts.length > 2); if (!loops.length) continue;
    loops.sort((a, b) => Math.abs(area2(b.pts)) - Math.abs(area2(a.pts)));
    const outer = loops[0].pts, holes = loops.slice(1).filter((l) => inside(l.pts[0], outer)).map((l) => l.pts), measured = Math.abs(area2(outer)) - holes.reduce((t, h) => t + Math.abs(area2(h)), 0), area = s.area ?? measured;
    labelled.push({ name: s.longName || s.name, area: +area.toFixed(3), measured: s.area === undefined || s.area === null });
    if (!labels) continue; const c = labelPoint(outer, holes);
    out.push(`<text x="${n(c[0])}" y="${n(fz(c[1]) - fs * 0.2)}" font-size="${n(fs)}" font-weight="bold" text-anchor="middle" fill="${T.text}">${esc(s.longName || s.name || '')}</text><text x="${n(c[0])}" y="${n(fz(c[1]) + fs * 1.0)}" font-size="${n(fs * 0.85)}" text-anchor="middle" fill="${T.space}">${area.toFixed(2)} m²</text>`);
  }
  if (dimensions) {
    const off = 6 * k, tick = 1.2 * k, yb = ey1 + off, xl = ex0 - off, t = (v) => (Math.round(v * 1000) / 1000).toFixed(v >= 100 ? 1 : 2);
    out.push(`<g stroke="${T.sub}" stroke-width="${n(thin)}" fill="none"><path d="M${n(x0)} ${n(yb)}H${n(x1)}M${n(x0)} ${n(yb - tick)}V${n(yb + tick)}M${n(x1)} ${n(yb - tick)}V${n(yb + tick)}M${n(xl)} ${n(y0)}V${n(y1)}M${n(xl - tick)} ${n(y0)}H${n(xl + tick)}M${n(xl - tick)} ${n(y1)}H${n(xl + tick)}"/></g>`);
    out.push(`<text x="${n((x0 + x1) / 2)}" y="${n(yb - fs * 0.35)}" font-size="${n(fs * 0.85)}" text-anchor="middle" fill="${T.sub}">${t(W)}</text><text transform="translate(${n(xl - fs * 0.35)} ${n((y0 + y1) / 2)}) rotate(-90)" font-size="${n(fs * 0.85)}" text-anchor="middle" fill="${T.sub}">${t(H)}</text>`);
  }
  // scale bar and title
  const want = W / 4, unitLen = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].reduce((b, v) => (Math.abs(v - want) < Math.abs(b - want) ? v : b), 1), by = vy + vh - 5 * k, bh = 1.2 * k;
  out.push(`<g stroke="${T.text}" stroke-width="${n(thin)}">${[0, 1].map((i) => `<rect x="${n(x0 + i * unitLen / 2)}" y="${n(by - bh)}" width="${n(unitLen / 2)}" height="${n(bh)}" fill="${i ? T.bg : T.text}"/>`).join('')}</g><text x="${n(x0)}" y="${n(by - bh - fs * 0.3)}" font-size="${n(fs * 0.75)}" fill="${T.sub}">0</text><text x="${n(x0 + unitLen)}" y="${n(by - bh - fs * 0.3)}" font-size="${n(fs * 0.75)}" text-anchor="middle" fill="${T.sub}">${unitLen} m</text>`);
  if (title) out.push(`<text x="${n(x1)}" y="${n(by)}" font-size="${n(fs)}" text-anchor="end" fill="${T.text}">${esc(title)}</text>`);
  if (north) { const r = 4.5 * k, cx = vx + vw - r * 2, cy = vy + r * 2.2, ux = north[0], uy = -north[1], l = Math.hypot(ux, uy) || 1, ax = ux / l, ay = uy / l; out.push(`<g stroke="${T.text}" stroke-width="${n(thin * 1.5)}" fill="none"><circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}"/><path d="M${n(cx - ax * r)} ${n(cy - ay * r)}L${n(cx + ax * r)} ${n(cy + ay * r)}M${n(cx + ax * r)} ${n(cy + ay * r)}L${n(cx + ax * r * 0.3 - ay * r * 0.35)} ${n(cy + ay * r * 0.3 + ax * r * 0.35)}M${n(cx + ax * r)} ${n(cy + ay * r)}L${n(cx + ax * r * 0.3 + ay * r * 0.35)} ${n(cy + ay * r * 0.3 - ax * r * 0.35)}"/></g><text x="${n(cx + ax * r * 1.5)}" y="${n(cy + ay * r * 1.5 + fs * 0.3)}" font-size="${n(fs * 0.8)}" text-anchor="middle" fill="${T.text}">N</text>`); }
  out.push('</svg>\n');
  return { svg: out.join('\n'), widthMm: n(vw / k), heightMm: n(vh / k), extent: { width: n(W), depth: n(H) }, cut, spaces: labelled };
}
