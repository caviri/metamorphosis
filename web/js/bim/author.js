// μεταμόρφωσις :: bim/author — a short building description → a complete IFC4 file.
// Plan coordinates are metres, x east, y north, z up, each storey measured from its own floor level.
// Every element gets real solids (extrusions; openings as voids), a material, a type, the standard Pset_*Common
// set and Qto_*BaseQuantities with numbers worked out from the same geometry that is written.
import { StepWriter, Typed, en, int, typed, STAR } from './step.js';
import { guidMaker } from './ifc.js';

// ─────────────────────────────────────────────────────────── 2D ──
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], add = (a, b) => [a[0] + b[0], a[1] + b[1]], mul = (a, k) => [a[0] * k, a[1] * k];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0], dot = (a, b) => a[0] * b[0] + a[1] * b[1], len = (a) => Math.hypot(a[0], a[1]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; }, left = (d) => [-d[1], d[0]];
export const polyArea = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return a / 2; };
export const polyPerimeter = (p) => { let s = 0; for (let i = 0; i < p.length; i++) s += len(sub(p[(i + 1) % p.length], p[i])); return s; };
const inside = (pt, poly) => { let c = false; for (let j = 0, m = poly.length - 1; j < poly.length; m = j++) { const [xi, yi] = poly[j], [xj, yj] = poly[m]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) c = !c; } return c; };
/** where the lines offset by `o` (to the left) of two consecutive directions meet at joint P; null when parallel or too sharp */
function mitre(P, d0, d1, o, limit) {
  const c = cross(d0, d1); if (Math.abs(c) < 1e-6) return null;
  const r = mul(sub(left(d1), left(d0)), o), u = cross(r, d0) / c;
  if (Math.abs(u) > limit) return null;
  return add(add(P, mul(left(d1), o)), mul(d1, u));
}
/** a closed polygon moved sideways by o (positive = to the left of travel), corners mitred */
export function offsetPoly(pts, o) {
  const n = pts.length, out = [];
  for (let i = 0; i < n; i++) { const P = pts[i], d0 = unit(sub(P, pts[(i + n - 1) % n])), d1 = unit(sub(pts[(i + 1) % n], P)); out.push(mitre(P, d0, d1, o, Math.abs(o) * 8 + 1e-9) || add(P, mul(left(d1), o))); }
  return out;
}
const clean = (pts, closed) => { const out = []; for (const p of pts) { if (!out.length || len(sub(p, out[out.length - 1])) > 1e-6) out.push([+p[0], +p[1]]); } if (closed && out.length > 1 && len(sub(out[0], out[out.length - 1])) < 1e-6) out.pop(); return out; };

// ───────────────────────────────────────────────────── the spec ──
const COLORS = {
  wall: '#dcd6c8', partition: '#ece8de', slab: '#a9a9a9', roof: '#9c4b3c', column: '#8c98a6', beam: '#7f8ea3', door: '#8c5c33', frame: '#f2f0ea', glass: '#8fc8ea', stair: '#b9ae99', space: '#66c08c', object: '#b08c61',
};
const MATERIALS = { wall: 'Masonry', slab: 'Concrete', roof: 'Roofing', column: 'Concrete', beam: 'Concrete', door: 'Wood', window: 'Glass', stair: 'Concrete' };
const OBJECT_CLASSES = ['IfcBuildingElementProxy', 'IfcFurniture', 'IfcMember', 'IfcPlate', 'IfcRailing', 'IfcCovering', 'IfcFooting', 'IfcChimney', 'IfcShadingDevice'];
export const ROOF_TYPES = ['flat', 'gable', 'hip', 'shed', 'none'];

export const SPEC_HELP = `spec = { name, building?, site?, author?, organization?, north? (compass bearing of the +y axis, degrees), storeys: [storey…], roof? }
storey = { name, height (floor to floor, m), elevation? (default: stacked on the storey below), walls?, doors?, windows?, slab?, slabs?, columns?, beams?, spaces?, stairs?, objects? }
wall   = { id, path: [[x,y],[x,y],…], closed? (join last point to first), thickness (default 0.2), height? (default: storey height), base? (default 0), align? "center" | "left" | "right" of the path (default center), external? , material?, color?, name? } — one IfcWall per segment, corners mitred; segments are addressed "id.0", "id.1", …
door   = { wall: "id" or "id.2", segment? , at? (distance along the segment from its start to the centre of the door; default: the middle), width (0.9), height (2.1), name? }
window = { wall, segment?, at?, width (1.2), height (1.2), sill (0.9), name? }
slab   = true | { thickness (0.25), type?, holes? } — one slab per closed wall loop (inner loops become holes): on the lowest storey it runs under the walls to their outer face, above it spans between the inner faces; or slabs: [{ outline: [[x,y]…], holes?: [[[x,y]…]], thickness, top? (z of the top face, default 0), type? }]
column = { at: [x,y], size: [sx,sy] or radius, height?, base?, rotation? (degrees), material? }
beam   = { from: [x,y], to: [x,y], size: [width, depth] (default [0.2,0.4]), top? (z of the top face, default: storey height), material? }
space  = { name, outline: [[x,y]…], height?, longName? } — or spaces: "auto" for one space inside each closed wall loop
stair  = { at: [x,y] (middle of the foot of the first step), direction? (degrees, 0 = +x), width (1.0), steps? , run (0.27), height? (default: storey height) }
object = { class? (${OBJECT_CLASSES.join(' | ')}), name, at: [x,y] or [x,y,z], size: [sx,sy,sz], rotation?, color?, material? } — a box, e.g. furniture
roof   = { type: "flat" | "gable" | "hip" | "shed", pitch (degrees, default 30), overhang (0.4), thickness (0.2), ridge? "x" | "y" (default: along the longer side), rect? [x0,y0,x1,y1] (default: around the top storey's walls), gables? (false = no infill walls) }
any element also takes props: { "Pset_Name": { key: value } } for extra property sets.`;

const fail = (msg) => { throw new Error(msg); };
const numOr = (v, d, what, min = -Infinity) => { if (v === undefined || v === null) return d; const n = +v; if (!Number.isFinite(n)) fail(`${what} must be a number (got ${JSON.stringify(v)})`); if (n < min) fail(`${what} must be at least ${min} (got ${n})`); return n; };
const ptOf = (p, what) => { if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1])) fail(`${what} must be a point [x, y] in metres (got ${JSON.stringify(p)})`); return [+p[0], +p[1]]; };
const pathOf = (p, what, min = 2) => { if (!Array.isArray(p) || p.length < min) fail(`${what} must be a list of at least ${min} points [[x,y],…] (got ${JSON.stringify(p)?.slice(0, 80)})`); return p.map((q, i) => ptOf(q, `${what}[${i}]`)); };
const hex = (c, fb) => { const m = /^#?([0-9a-f]{6})$/i.exec(c || '') || /^#?([0-9a-f]{6})$/i.exec(fb); const h = m[1]; return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]; };

/**
 * @returns {{ text: string, summary: object, notes: string[], ids: object }}
 */
export function buildIfc(spec, { seed, time, application = 'metamorphosis bim' } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) fail('the spec must be an object — see the description of bim.create for its shape');
  if (!Array.isArray(spec.storeys) || !spec.storeys.length) fail('the spec needs storeys: [{ name, height, walls: […] }, …] with at least one storey');
  const w = new StepWriter(), guid = guidMaker(seed), notes = [];
  const A = (type, ...args) => w.add(type, args);
  const E = en, Z = [0, 0, 1];

  // shared geometry atoms
  const memo = new Map(), once = (key, make) => { let v = memo.get(key); if (!v) { v = make(); memo.set(key, v); } return v; };
  const f = (x) => (Math.abs(x) < 5e-10 ? 0 : +x.toFixed(9));
  const p3 = (x, y, z) => once(`p3 ${f(x)} ${f(y)} ${f(z)}`, () => A('IFCCARTESIANPOINT', [f(x), f(y), f(z)]));
  const p2 = (x, y) => once(`p2 ${f(x)} ${f(y)}`, () => A('IFCCARTESIANPOINT', [f(x), f(y)]));
  const d3 = (x, y, z) => once(`d3 ${f(x)} ${f(y)} ${f(z)}`, () => A('IFCDIRECTION', [f(x), f(y), f(z)]));
  const d2 = (x, y) => once(`d2 ${f(x)} ${f(y)}`, () => A('IFCDIRECTION', [f(x), f(y)]));
  const ax3 = (o = [0, 0, 0], z = Z, x = [1, 0, 0]) => once(`a3 ${[...o, ...z, ...x].map(f).join(' ')}`, () => A('IFCAXIS2PLACEMENT3D', p3(...o), z[0] === 0 && z[1] === 0 && z[2] === 1 && x[0] === 1 && x[1] === 0 ? null : d3(...z), z[0] === 0 && z[1] === 0 && z[2] === 1 && x[0] === 1 && x[1] === 0 ? null : d3(...x)));
  const ax2 = (x = 0, y = 0) => once(`a2 ${f(x)} ${f(y)}`, () => A('IFCAXIS2PLACEMENT2D', p2(x, y), null));
  const place = (rel, o, z, x) => A('IFCLOCALPLACEMENT', rel, ax3(o, z, x));
  const polyline = (pts, close = true) => A('IFCPOLYLINE', [...pts.map((p) => p2(p[0], p[1])), ...(close ? [p2(pts[0][0], pts[0][1])] : [])]);

  // ── who / units / contexts
  const org = A('IFCORGANIZATION', null, spec.organization || 'unknown', null, null, null);
  const person = A('IFCPERSON', null, spec.author || 'unknown', null, null, null, null, null, null);
  const pao = A('IFCPERSONANDORGANIZATION', person, org, null);
  const appOrg = A('IFCORGANIZATION', null, 'metamorphosis', null, null, null);
  const app = A('IFCAPPLICATION', appOrg, '1', application, 'metamorphosis.bim');
  const stamp = Math.floor((time || new Date()).getTime() / 1000);
  const oh = A('IFCOWNERHISTORY', pao, app, null, E('NOCHANGE'), null, null, null, int(stamp));
  const units = A('IFCUNITASSIGNMENT', [A('IFCSIUNIT', STAR, E('LENGTHUNIT'), null, E('METRE')), A('IFCSIUNIT', STAR, E('AREAUNIT'), null, E('SQUARE_METRE')), A('IFCSIUNIT', STAR, E('VOLUMEUNIT'), null, E('CUBIC_METRE')), A('IFCSIUNIT', STAR, E('PLANEANGLEUNIT'), null, E('RADIAN'))]);
  const bearing = numOr(spec.north, 0, 'north') * Math.PI / 180;
  const ctx = A('IFCGEOMETRICREPRESENTATIONCONTEXT', null, 'Model', int(3), 1e-5, ax3(), d2(-Math.sin(bearing), Math.cos(bearing)));
  const body = A('IFCGEOMETRICREPRESENTATIONSUBCONTEXT', 'Body', 'Model', STAR, STAR, STAR, STAR, ctx, null, E('MODEL_VIEW'), null);
  const axisCtx = A('IFCGEOMETRICREPRESENTATIONSUBCONTEXT', 'Axis', 'Model', STAR, STAR, STAR, STAR, ctx, null, E('GRAPH_VIEW'), null);
  const name = String(spec.name || 'Building');
  const project = A('IFCPROJECT', guid(), oh, name, spec.description || null, null, null, null, [ctx], units);

  // ── styles, materials, types, property sets
  const styleOf = (rgb, alpha = 1) => once(`st ${rgb.map((v) => v.toFixed(3)).join(' ')} ${alpha}`, () => A('IFCSURFACESTYLE', null, E('BOTH'), [A('IFCSURFACESTYLESHADING', A('IFCCOLOURRGB', null, f(rgb[0]), f(rgb[1]), f(rgb[2])), f(1 - alpha))]));
  const paint = (item, rgb, alpha = 1) => { A('IFCSTYLEDITEM', item, [styleOf(rgb, alpha)], null); return item; };
  const matMembers = new Map(), material = (el, nm) => { if (!nm) return; let m = matMembers.get(nm); if (!m) matMembers.set(nm, m = { ref: A('IFCMATERIAL', nm, null, null), members: [] }); m.members.push(el); };
  const types = new Map(), typeOf = (el, cls, nm, tail) => { const key = `${cls}|${nm}`; let t = types.get(key); if (!t) types.set(key, t = { ref: A(`${cls.toUpperCase()}TYPE`, guid(), oh, nm, null, null, null, null, null, null, ...tail), members: [] }); t.members.push(el); return nm; };
  const value = (v) => (typeof v === 'boolean' ? typed('IFCBOOLEAN', v) : typeof v === 'number' ? (Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? typed('IFCINTEGER', int(v)) : typed('IFCREAL', v)) : String(v).length > 255 ? typed('IFCTEXT', String(v)) : typed('IFCLABEL', String(v)));
  const pset = (el, nm, props) => { const list = Object.entries(props).filter(([, v]) => v !== undefined && v !== null && (typeof v !== 'object' || v instanceof Typed)).map(([k, v]) => A('IFCPROPERTYSINGLEVALUE', k, null, v instanceof Typed ? v : value(v), null)); if (!list.length) return; A('IFCRELDEFINESBYPROPERTIES', guid(), oh, null, null, [el], A('IFCPROPERTYSET', guid(), oh, nm, null, list)); };
  const QK = { L: 'IFCQUANTITYLENGTH', A: 'IFCQUANTITYAREA', V: 'IFCQUANTITYVOLUME', C: 'IFCQUANTITYCOUNT' };
  const qto = (el, nm, q) => { const list = Object.entries(q).filter(([, v]) => Number.isFinite(v[1])).map(([k, [kind, v]]) => A(QK[kind], k, null, null, f(v), null)); A('IFCRELDEFINESBYPROPERTIES', guid(), oh, null, null, [el], A('IFCELEMENTQUANTITY', guid(), oh, nm, null, null, list)); };
  const extra = (el, src) => { if (src.props && typeof src.props === 'object') for (const [nm, props] of Object.entries(src.props)) if (props && typeof props === 'object') pset(el, nm, props); };
  const shape = (items, type = 'SweptSolid', more = []) => A('IFCPRODUCTDEFINITIONSHAPE', null, null, [...more, A('IFCSHAPEREPRESENTATION', body, 'Body', type, items)]);
  const extrude = (profile, depth, pos = ax3()) => A('IFCEXTRUDEDAREASOLID', profile, pos, d3(0, 0, 1), f(depth));
  const rectProfile = (sx, sy, cx = 0, cy = 0) => A('IFCRECTANGLEPROFILEDEF', E('AREA'), null, ax2(cx, cy), f(sx), f(sy));
  const box = (cx, cy, z0, sx, sy, h) => extrude(rectProfile(sx, sy, cx, cy), h, ax3([0, 0, z0]));
  const polyProfile = (outer, holes = []) => (holes.length ? A('IFCARBITRARYPROFILEDEFWITHVOIDS', E('AREA'), null, polyline(outer), holes.map((h) => polyline(h))) : A('IFCARBITRARYCLOSEDPROFILEDEF', E('AREA'), null, polyline(outer)));

  // ── spatial structure
  const sitePl = place(null), site = A('IFCSITE', guid(), oh, spec.site || 'Site', null, null, sitePl, null, null, E('ELEMENT'), null, null, null, null, null);
  const bldPl = place(sitePl), building = A('IFCBUILDING', guid(), oh, spec.building || name, null, null, bldPl, null, null, E('ELEMENT'), null, null, null);
  A('IFCRELAGGREGATES', guid(), oh, null, null, project, [site]); A('IFCRELAGGREGATES', guid(), oh, null, null, site, [building]);

  const summary = { storeys: [], counts: {}, grossFloorArea: 0, wallVolume: 0, openingArea: 0 }, ids = {}, count = (c) => { summary.counts[c] = (summary.counts[c] || 0) + 1; };
  const storeyRefs = []; let level = 0, top = null, tag = 0;
  const nextTag = () => String(++tag);

  spec.storeys.forEach((S, si) => {
    if (!S || typeof S !== 'object') fail(`storeys[${si}] must be an object`);
    const sn = S.name || `Level ${si}`, H = numOr(S.height, 3, `storey "${sn}" height`, 0.5), elev = numOr(S.elevation, level, `storey "${sn}" elevation`);
    const spl = place(bldPl, [0, 0, elev]), storey = A('IFCBUILDINGSTOREY', guid(), oh, sn, null, null, spl, null, null, E('ELEMENT'), f(elev));
    storeyRefs.push(storey); const contained = [], spacesHere = []; let floorArea = 0;
    const put = (el, cls) => { contained.push(el); count(cls); return el; };

    // walls ------------------------------------------------------------
    const segs = new Map(), loops = [];
    for (const [wi, W] of (S.walls || []).entries()) {
      const id = String(W.id ?? `w${wi + 1}`), what = `storey "${sn}" wall "${id}"`;
      const closed = !!W.closed, pts = clean(pathOf(W.path, `${what} path`), closed), n = pts.length;
      if (n < 2 || (closed && n < 3)) fail(`${what}: the path needs ${closed ? 'three' : 'two'} distinct points`);
      const t = numOr(W.thickness, 0.2, `${what} thickness`, 0.01), h = numOr(W.height, H, `${what} height`, 0.05), base = numOr(W.base, 0, `${what} base`);
      const align = W.align || 'center'; if (!['center', 'left', 'right'].includes(align)) fail(`${what}: align must be "center", "left" or "right" (got "${align}")`);
      const [o0, o1] = align === 'center' ? [-t / 2, t / 2] : align === 'left' ? [0, t] : [-t, 0];
      const external = W.external ?? closed, mat = W.material || MATERIALS.wall, rgb = hex(W.color, external ? COLORS.wall : COLORS.partition);
      const nseg = closed ? n : n - 1, dirs = Array.from({ length: nseg }, (_, i) => unit(sub(pts[(i + 1) % n], pts[i])));
      if (closed) { const pa = polyArea(pts), a = offsetPoly(pts, o0), b = offsetPoly(pts, o1), [outer, inner] = Math.abs(polyArea(a)) > Math.abs(polyArea(b)) ? [a, b] : [b, a]; loops.push({ id, outer: pa > 0 ? outer : outer.slice().reverse(), inner: pa > 0 ? inner : inner.slice().reverse(), t }); }
      for (let i = 0; i < nseg; i++) {
        const P = pts[i], Q = pts[(i + 1) % n], d = dirs[i], L = len(sub(Q, P)), nrm = left(d);
        const prev = closed || i > 0 ? dirs[(i + nseg - 1) % nseg] : null, next = closed || i < nseg - 1 ? dirs[(i + 1) % nseg] : null;
        const corner = (joint, da, db, o, fallbackX) => { const m = da && db ? mitre(joint, da, db, o, 6 * t + 1e-9) : null; return m ? [dot(sub(m, P), d), dot(sub(m, P), nrm)] : [fallbackX, o]; };
        const fp = [corner(P, prev, d, o0, 0), corner(Q, d, next, o0, L), corner(Q, d, next, o1, L), corner(P, prev, d, o1, 0)];
        const area = Math.abs(polyArea(fp)), pl = place(spl, [P[0], P[1], base], Z, [d[0], d[1], 0]);
        const solid = paint(extrude(polyProfile(fp), h), rgb), axis = A('IFCSHAPEREPRESENTATION', axisCtx, 'Axis', 'Curve2D', [polyline([[0, 0], [L, 0]], false)]);
        const nm = W.name ? (nseg > 1 ? `${W.name} ${i + 1}` : W.name) : `Wall ${id}.${i}`, g = guid();
        const el = put(A('IFCWALL', g, oh, nm, null, null, pl, shape([solid], 'SweptSolid', [axis]), nextTag(), E(external ? 'STANDARD' : 'PARTITIONING')), 'IfcWall');
        material(el, mat); typeOf(el, 'IfcWall', `Wall ${Math.round(t * 1000)} mm ${mat}`, [E(external ? 'STANDARD' : 'PARTITIONING')]);
        const seg = { el, pl, L, t, h, base, o0, o1, area, cuts: [], name: nm, external, mat, src: W, guid: g };
        segs.set(`${id}.${i}`, seg); if (i === 0) segs.set(id, seg); ids[`${sn}/${id}.${i}`] = g;
      }
    }
    // openings ---------------------------------------------------------
    const host = (o, kind, k) => {
      const key = o.segment !== undefined && !String(o.wall).includes('.') ? `${o.wall}.${o.segment}` : String(o.wall), seg = segs.get(key);
      if (!seg) fail(`storey "${sn}" ${kind} ${k + 1}: wall "${key}" does not exist on this storey — walls here: ${[...segs.keys()].filter((x) => x.includes('.')).join(', ') || '(none)'}`);
      const wd = numOr(o.width, kind === 'door' ? 0.9 : 1.2, `${kind} width`, 0.1), ht = numOr(o.height, kind === 'door' ? 2.1 : 1.2, `${kind} height`, 0.1), sill = numOr(o.sill, kind === 'door' ? 0 : 0.9, `${kind} sill`, 0);
      const at = o.at === undefined || o.at === null || o.at === 'center' ? seg.L / 2 : numOr(o.at, 0, `${kind} at`);
      if (at - wd / 2 < -1e-9 || at + wd / 2 > seg.L + 1e-9) fail(`storey "${sn}" ${kind} ${k + 1}: it does not fit in wall "${key}", which is ${+seg.L.toFixed(3)} m long — at=${at} (the centre) with width ${wd} spans ${+(at - wd / 2).toFixed(3)} … ${+(at + wd / 2).toFixed(3)} m`);
      if (sill + ht > seg.h + 1e-9) fail(`storey "${sn}" ${kind} ${k + 1}: sill ${sill} + height ${ht} is taller than wall "${key}" (${seg.h} m)`);
      for (const c of seg.cuts) if (at - wd / 2 < c.at + c.w / 2 - 1e-9 && at + wd / 2 > c.at - c.w / 2 + 1e-9 && sill < c.sill + c.h && sill + ht > c.sill) fail(`storey "${sn}" ${kind} ${k + 1}: it overlaps another opening in wall "${key}" (at ${c.at}, width ${c.w})`);
      seg.cuts.push({ at, w: wd, h: ht, sill });
      const yc = (seg.o0 + seg.o1) / 2, opl = place(seg.pl, [at, yc, sill]);
      const op = A('IFCOPENINGELEMENT', guid(), oh, `Opening for ${kind} ${k + 1}`, null, null, opl, shape([box(0, 0, 0, wd, seg.t + 0.02, ht)]), null, E('OPENING'));
      A('IFCRELVOIDSELEMENT', guid(), oh, null, null, seg.el, op); count('IfcOpeningElement');
      qto(op, 'Qto_OpeningElementBaseQuantities', { Width: ['L', wd], Height: ['L', ht], Depth: ['L', seg.t], Area: ['A', wd * ht], Volume: ['V', wd * ht * seg.t] });
      summary.openingArea += wd * ht;
      return { seg, wd, ht, sill, op, opl, key };
    };
    for (const [k, D] of (S.doors || []).entries()) {
      const { seg, wd, ht, op, opl } = host(D, 'door', k), fr = Math.min(0.05, wd / 6), fd = Math.min(seg.t, 0.12), frame = hex(D.frameColor, COLORS.frame), leaf = hex(D.color, COLORS.door);
      const items = [paint(box(-(wd - fr) / 2, 0, 0, fr, fd, ht), frame), paint(box((wd - fr) / 2, 0, 0, fr, fd, ht), frame), paint(box(0, 0, ht - fr, wd - 2 * fr, fd, fr), frame), paint(box(0, 0, 0, wd - 2 * fr, 0.04, ht - fr), leaf)];
      const g = guid(), nm = D.name || `Door ${k + 1}`, el = put(A('IFCDOOR', g, oh, nm, null, null, place(opl), shape(items), nextTag(), f(ht), f(wd), E('DOOR'), E('SINGLE_SWING_LEFT'), null), 'IfcDoor');
      A('IFCRELFILLSELEMENT', guid(), oh, null, null, op, el); material(el, D.material || MATERIALS.door);
      typeOf(el, 'IfcDoor', `Door ${Math.round(wd * 1000)} x ${Math.round(ht * 1000)}`, [E('DOOR'), E('SINGLE_SWING_LEFT'), null, null]);
      pset(el, 'Pset_DoorCommon', { Reference: `D${Math.round(wd * 1000)}x${Math.round(ht * 1000)}`, IsExternal: !!seg.external });
      qto(el, 'Qto_DoorBaseQuantities', { Width: ['L', wd], Height: ['L', ht], Area: ['A', wd * ht] }); extra(el, D); ids[`${sn}/door${k + 1}`] = g;
    }
    for (const [k, Wn] of (S.windows || []).entries()) {
      const { seg, wd, ht, op, opl } = host(Wn, 'window', k), fr = Math.min(0.05, wd / 6, ht / 6), fd = Math.min(seg.t, 0.07), frame = hex(Wn.frameColor, COLORS.frame), glass = hex(Wn.color, COLORS.glass);
      const items = [paint(box(-(wd - fr) / 2, 0, 0, fr, fd, ht), frame), paint(box((wd - fr) / 2, 0, 0, fr, fd, ht), frame), paint(box(0, 0, 0, wd - 2 * fr, fd, fr), frame), paint(box(0, 0, ht - fr, wd - 2 * fr, fd, fr), frame), paint(box(0, 0, fr, wd - 2 * fr, 0.012, ht - 2 * fr), glass, 0.45)];
      if (wd > 1.6) items.push(paint(box(0, 0, fr, fr, fd, ht - 2 * fr), frame));
      const g = guid(), nm = Wn.name || `Window ${k + 1}`, el = put(A('IFCWINDOW', g, oh, nm, null, null, place(opl), shape(items), nextTag(), f(ht), f(wd), E('WINDOW'), E(wd > 1.6 ? 'DOUBLE_PANEL_VERTICAL' : 'SINGLE_PANEL'), null), 'IfcWindow');
      A('IFCRELFILLSELEMENT', guid(), oh, null, null, op, el); material(el, Wn.material || MATERIALS.window);
      typeOf(el, 'IfcWindow', `Window ${Math.round(wd * 1000)} x ${Math.round(ht * 1000)}`, [E('WINDOW'), E(wd > 1.6 ? 'DOUBLE_PANEL_VERTICAL' : 'SINGLE_PANEL'), null, null]);
      pset(el, 'Pset_WindowCommon', { Reference: `W${Math.round(wd * 1000)}x${Math.round(ht * 1000)}`, IsExternal: !!seg.external });
      qto(el, 'Qto_WindowBaseQuantities', { Width: ['L', wd], Height: ['L', ht], Area: ['A', wd * ht] }); extra(el, Wn); ids[`${sn}/window${k + 1}`] = g;
    }
    // wall property sets, now that the openings are known
    for (const [key, seg] of segs) {
      if (!key.includes('.')) continue;
      const cut = seg.cuts.reduce((s, c) => s + c.w * c.h, 0), gv = seg.area * seg.h, side = seg.L * seg.h;
      pset(seg.el, 'Pset_WallCommon', { Reference: `Wall ${Math.round(seg.t * 1000)} mm`, IsExternal: !!seg.external, LoadBearing: !!(seg.src.loadBearing ?? seg.external) });
      qto(seg.el, 'Qto_WallBaseQuantities', { Length: ['L', seg.L], Width: ['L', seg.t], Height: ['L', seg.h], GrossFootprintArea: ['A', seg.area], NetFootprintArea: ['A', seg.area], GrossSideArea: ['A', side], NetSideArea: ['A', side - cut], GrossVolume: ['V', gv], NetVolume: ['V', gv - cut * seg.t] });
      extra(seg.el, seg.src); summary.wallVolume += gv - cut * seg.t;
    }
    // slabs ------------------------------------------------------------
    const slabs = [...(S.slabs || [])];
    if (S.slab) {
      const o = S.slab === true ? {} : S.slab, big = loops.slice().sort((a, b) => Math.abs(polyArea(b.outer)) - Math.abs(polyArea(a.outer))), used = new Set();
      if (!loops.length) notes.push(`storey "${sn}": slab was asked for but no wall is closed, so there is no outline to put it under — give slabs: [{ outline }] instead`);
      for (const [i, lp] of big.entries()) { if (used.has(i)) continue; const holes = []; big.forEach((other, j) => { if (j > i && !used.has(j) && inside(other.outer[0], lp.outer)) { used.add(j); holes.push(si === 0 ? other.inner : other.outer); } }); slabs.push({ ...o, outline: si === 0 ? lp.outer : lp.inner, holes: [...holes, ...(o.holes || [])] }); } // the lowest slab runs under the walls; upper slabs span between their inner faces, so nothing overlaps
    }
    for (const [k, Sl] of slabs.entries()) {
      const what = `storey "${sn}" slab ${k + 1}`; let outline = clean(pathOf(Sl.outline, `${what} outline`, 3), true); if (polyArea(outline) < 0) outline.reverse();
      const holes = (Sl.holes || []).map((h, i) => { const q = clean(pathOf(h, `${what} hole ${i + 1}`, 3), true); if (polyArea(q) > 0) q.reverse(); return q; });
      const t = numOr(Sl.thickness, 0.25, `${what} thickness`, 0.01), topZ = numOr(Sl.top, 0, `${what} top`), type = String(Sl.type || (si === 0 ? 'BASESLAB' : 'FLOOR')).toUpperCase();
      if (!['FLOOR', 'BASESLAB', 'ROOF', 'LANDING'].includes(type)) fail(`${what}: type must be FLOOR, BASESLAB, ROOF or LANDING (got "${Sl.type}")`);
      const gross = polyArea(outline), net = gross - holes.reduce((s, h) => s + Math.abs(polyArea(h)), 0), mat = Sl.material || MATERIALS.slab;
      const g = guid(), el = put(A('IFCSLAB', g, oh, Sl.name || `${type === 'BASESLAB' ? 'Base slab' : type === 'ROOF' ? 'Roof slab' : 'Floor slab'} ${sn}`, null, null, place(spl, [0, 0, topZ - t]), shape([paint(extrude(polyProfile(outline, holes), t), hex(Sl.color, COLORS.slab))]), nextTag(), E(type)), 'IfcSlab');
      material(el, mat); typeOf(el, 'IfcSlab', `Slab ${Math.round(t * 1000)} mm ${mat}`, [E(type)]);
      pset(el, 'Pset_SlabCommon', { Reference: `Slab ${Math.round(t * 1000)} mm`, IsExternal: type !== 'FLOOR', LoadBearing: true });
      qto(el, 'Qto_SlabBaseQuantities', { Width: ['L', t], Perimeter: ['L', polyPerimeter(outline)], GrossArea: ['A', gross], NetArea: ['A', net], GrossVolume: ['V', gross * t], NetVolume: ['V', net * t] });
      extra(el, Sl); if (type !== 'ROOF') floorArea += net; ids[`${sn}/slab${k + 1}`] = g;
    }
    // columns, beams ---------------------------------------------------
    for (const [k, C] of (S.columns || []).entries()) {
      const what = `storey "${sn}" column ${k + 1}`, at = ptOf(C.at, `${what} at`), h = numOr(C.height, H, `${what} height`, 0.05), base = numOr(C.base, 0, `${what} base`), rot = numOr(C.rotation, 0, `${what} rotation`) * Math.PI / 180, mat = C.material || MATERIALS.column;
      let profile, areaC, label;
      if (C.radius !== undefined) { const r = numOr(C.radius, 0.15, `${what} radius`, 0.01); profile = A('IFCCIRCLEPROFILEDEF', E('AREA'), null, ax2(), f(r)); areaC = Math.PI * r * r; label = `Column D${Math.round(r * 2000)} ${mat}`; }
      else { const sz = Array.isArray(C.size) ? C.size : [C.size ?? 0.3, C.size ?? 0.3], sx = numOr(sz[0], 0.3, `${what} size`, 0.01), sy = numOr(sz[1] ?? sz[0], 0.3, `${what} size`, 0.01); profile = rectProfile(sx, sy); areaC = sx * sy; label = `Column ${Math.round(sx * 1000)} x ${Math.round(sy * 1000)} ${mat}`; }
      const g = guid(), el = put(A('IFCCOLUMN', g, oh, C.name || `Column ${k + 1}`, null, null, place(spl, [at[0], at[1], base], Z, [Math.cos(rot), Math.sin(rot), 0]), shape([paint(extrude(profile, h), hex(C.color, COLORS.column))]), nextTag(), E('COLUMN')), 'IfcColumn');
      material(el, mat); typeOf(el, 'IfcColumn', label, [E('COLUMN')]); pset(el, 'Pset_ColumnCommon', { Reference: label, LoadBearing: true, IsExternal: false });
      qto(el, 'Qto_ColumnBaseQuantities', { Length: ['L', h], CrossSectionArea: ['A', areaC], GrossVolume: ['V', areaC * h], NetVolume: ['V', areaC * h] }); extra(el, C); ids[`${sn}/column${k + 1}`] = g;
    }
    for (const [k, B] of (S.beams || []).entries()) {
      const what = `storey "${sn}" beam ${k + 1}`, a = ptOf(B.from, `${what} from`), b = ptOf(B.to, `${what} to`), L = len(sub(b, a)); if (L < 1e-6) fail(`${what}: from and to are the same point`);
      const sz = Array.isArray(B.size) ? B.size : [0.2, 0.4], bw = numOr(sz[0], 0.2, `${what} size`, 0.01), bd = numOr(sz[1], 0.4, `${what} size`, 0.01), topZ = numOr(B.top, H, `${what} top`), d = unit(sub(b, a)), mat = B.material || MATERIALS.beam, label = `Beam ${Math.round(bw * 1000)} x ${Math.round(bd * 1000)} ${mat}`;
      const solid = paint(extrude(rectProfile(bw, bd), L, ax3([0, 0, 0], [1, 0, 0], [0, 1, 0])), hex(B.color, COLORS.beam));
      const g = guid(), el = put(A('IFCBEAM', g, oh, B.name || `Beam ${k + 1}`, null, null, place(spl, [a[0], a[1], topZ - bd / 2], Z, [d[0], d[1], 0]), shape([solid]), nextTag(), E('BEAM')), 'IfcBeam');
      material(el, mat); typeOf(el, 'IfcBeam', label, [E('BEAM')]); pset(el, 'Pset_BeamCommon', { Reference: label, LoadBearing: true, IsExternal: false, Span: typed('IFCPOSITIVELENGTHMEASURE', L) });
      qto(el, 'Qto_BeamBaseQuantities', { Length: ['L', L], CrossSectionArea: ['A', bw * bd], GrossVolume: ['V', bw * bd * L], NetVolume: ['V', bw * bd * L] }); extra(el, B); ids[`${sn}/beam${k + 1}`] = g;
    }
    // stairs -----------------------------------------------------------
    for (const [k, St] of (S.stairs || []).entries()) {
      const what = `storey "${sn}" stair ${k + 1}`, at = ptOf(St.at, `${what} at`), rise = numOr(St.height, H, `${what} height`, 0.1), n = Math.max(2, Math.round(numOr(St.steps, Math.round(rise / 0.175), `${what} steps`, 2))), run = numOr(St.run, 0.27, `${what} run`, 0.1), wd = numOr(St.width, 1, `${what} width`, 0.3), ang = numOr(St.direction, 0, `${what} direction`) * Math.PI / 180, r = rise / n, rgb = hex(St.color, COLORS.stair);
      const items = Array.from({ length: n }, (_, i) => { const z0 = Math.max(0, i * r - 0.12); return paint(box((i + 0.5) * run, 0, z0, run, wd, (i + 1) * r - z0), rgb); });
      const g = guid(), el = put(A('IFCSTAIR', g, oh, St.name || `Stair ${k + 1}`, null, null, place(spl, [at[0], at[1], 0], Z, [Math.cos(ang), Math.sin(ang), 0]), shape(items), nextTag(), E('STRAIGHT_RUN_STAIR')), 'IfcStair');
      material(el, St.material || MATERIALS.stair); pset(el, 'Pset_StairCommon', { NumberOfRiser: n, NumberOfTreads: n - 1, RiserHeight: typed('IFCPOSITIVELENGTHMEASURE', r), TreadLength: typed('IFCPOSITIVELENGTHMEASURE', run), IsExternal: false }); extra(el, St); ids[`${sn}/stair${k + 1}`] = g;
    }
    // objects ----------------------------------------------------------
    for (const [k, O] of (S.objects || []).entries()) {
      const what = `storey "${sn}" object ${k + 1}`, cls = O.class || 'IfcBuildingElementProxy'; if (!OBJECT_CLASSES.includes(cls)) fail(`${what}: class must be one of ${OBJECT_CLASSES.join(', ')} (got "${cls}")`);
      if (!Array.isArray(O.at)) fail(`${what}: at must be [x, y] or [x, y, z]`); if (!Array.isArray(O.size) || O.size.length < 3) fail(`${what}: size must be [sx, sy, sz] in metres`);
      const at = ptOf(O.at, `${what} at`), z = numOr(O.at[2], 0, `${what} at z`), sz = O.size.map((v, i) => numOr(v, 1, `${what} size[${i}]`, 0.001)), rot = numOr(O.rotation, 0, `${what} rotation`) * Math.PI / 180;
      const g = guid(), el = put(A(cls.toUpperCase(), g, oh, O.name || `${cls.slice(3)} ${k + 1}`, null, null, place(spl, [at[0], at[1], z], Z, [Math.cos(rot), Math.sin(rot), 0]), shape([paint(box(0, 0, 0, sz[0], sz[1], sz[2]), hex(O.color, COLORS.object))]), nextTag(), null), cls);
      if (O.material) material(el, O.material); extra(el, O); ids[`${sn}/object${k + 1}`] = g;
    }
    // spaces -----------------------------------------------------------
    let spaces = Array.isArray(S.spaces) ? S.spaces : [];
    if (S.spaces === 'auto' || S.spaces === true) { // one space inside each wall loop; a loop inside another is a courtyard and becomes a hole
      const tops = loops.filter((c) => !loops.some((o) => o !== c && inside(c.inner[0], o.inner)));
      spaces = tops.map((c, i) => ({ name: tops.length > 1 ? `${sn} ${i + 1}` : sn, outline: c.inner, holes: loops.filter((o) => o !== c && inside(o.inner[0], c.inner)).map((o) => o.outer) }));
    }
    for (const [k, Sp] of spaces.entries()) {
      const what = `storey "${sn}" space ${k + 1}`; let outline = clean(pathOf(Sp.outline, `${what} outline`, 3), true); if (polyArea(outline) < 0) outline.reverse();
      const holes = (Sp.holes || []).map((h) => { const q = clean(h, true); if (polyArea(q) > 0) q.reverse(); return q; });
      const h = numOr(Sp.height, H, `${what} height`, 0.1), area = polyArea(outline) - holes.reduce((s, q) => s + Math.abs(polyArea(q)), 0), g = guid();
      const el = A('IFCSPACE', g, oh, Sp.name || `Space ${k + 1}`, null, null, place(spl), shape([paint(extrude(polyProfile(outline, holes), h), hex(Sp.color, COLORS.space), 0.25)]), Sp.longName || null, E('ELEMENT'), E('INTERNAL'), null);
      spacesHere.push(el); count('IfcSpace'); pset(el, 'Pset_SpaceCommon', { Reference: Sp.name || `Space ${k + 1}`, IsExternal: false });
      qto(el, 'Qto_SpaceBaseQuantities', { Height: ['L', h], GrossPerimeter: ['L', polyPerimeter(outline)], GrossFloorArea: ['A', area], NetFloorArea: ['A', area], GrossVolume: ['V', area * h], NetVolume: ['V', area * h] }); extra(el, Sp); ids[`${sn}/space${k + 1}`] = g;
    }
    qto(storey, 'Qto_BuildingStoreyBaseQuantities', { GrossHeight: ['L', H], GrossFloorArea: ['A', floorArea] });
    summary.storeys.push({ name: sn, elevation: +elev.toFixed(4), height: H, elements: contained.length, floorArea: +floorArea.toFixed(4) }); summary.grossFloorArea += floorArea;
    level = elev + H; top = { spl, contained, loops, H, elev, sn, t: loops[0]?.t ?? 0.2, spacesHere, storey };
    S._out = { contained, spacesHere, storey };
  });

  // ── roof (sits on the top storey)
  const Rf = spec.roof && spec.roof !== 'none' ? (typeof spec.roof === 'string' ? { type: spec.roof } : spec.roof) : null;
  if (Rf && Rf.type !== 'none') {
    const type = Rf.type || 'flat'; if (!ROOF_TYPES.includes(type)) fail(`roof type must be one of ${ROOF_TYPES.join(', ')} (got "${type}")`);
    const pitch = numOr(Rf.pitch, 30, 'roof pitch', 1), over = numOr(Rf.overhang, type === 'flat' ? 0 : 0.4, 'roof overhang', 0), th = numOr(Rf.thickness, 0.2, 'roof thickness', 0.01), rgb = hex(Rf.color, type === 'flat' ? COLORS.slab : COLORS.roof), mat = Rf.material || MATERIALS.roof;
    if (pitch >= 80) fail(`roof pitch must be below 80 degrees (got ${pitch})`);
    const { spl, contained, loops, H } = top, z0 = numOr(Rf.base, H, 'roof base'), put = (el, cls) => { contained.push(el); count(cls); return el; };
    const outers = loops.filter((lp) => !loops.some((o) => o !== lp && inside(lp.outer[0], o.outer)));
    if (type === 'flat') {
      const list = Rf.outline ? [{ outer: clean(pathOf(Rf.outline, 'roof outline', 3), true), holes: [] }] : outers.map((lp) => ({ outer: over ? offsetPoly(lp.outer, -over) : lp.outer, holes: loops.filter((o) => o !== lp && inside(o.outer[0], lp.outer)).map((o) => (Math.abs(polyArea(o.outer)) < Math.abs(polyArea(o.inner)) ? o.outer : o.inner)) }));
      if (!list.length) fail('roof: there is no closed wall loop on the top storey to cover — give roof.outline: [[x,y],…]');
      for (const [k, { outer, holes }] of list.entries()) {
        if (polyArea(outer) < 0) outer.reverse(); const hs = holes.map((h) => (polyArea(h) > 0 ? h.slice().reverse() : h)), gross = polyArea(outer), net = gross - hs.reduce((s, h) => s + Math.abs(polyArea(h)), 0), g = guid();
        const el = put(A('IFCROOF', g, oh, Rf.name || `Roof${list.length > 1 ? ` ${k + 1}` : ''}`, null, null, place(spl, [0, 0, z0]), shape([paint(extrude(polyProfile(outer, hs), th), rgb)]), nextTag(), E('FLAT_ROOF')), 'IfcRoof');
        material(el, mat); pset(el, 'Pset_RoofCommon', { Reference: 'Flat roof', IsExternal: true }); qto(el, 'Qto_RoofBaseQuantities', { GrossArea: ['A', gross], NetArea: ['A', net], ProjectedArea: ['A', net] }); extra(el, Rf); ids[`roof${k + 1}`] = g;
      }
    } else {
      let rect = Rf.rect;
      if (!rect) { if (!outers.length) fail('roof: there is no closed wall loop on the top storey to cover — give roof.rect: [x0, y0, x1, y1]'); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const lp of outers) for (const [x, y] of lp.outer) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } rect = [x0, y0, x1, y1]; const boxArea = (x1 - x0) * (y1 - y0), real = outers.reduce((s, lp) => s + Math.abs(polyArea(lp.outer)), 0); if (real < boxArea * 0.98) notes.push(`the ${type} roof covers the bounding rectangle of the top storey, which is larger than its outline (${+real.toFixed(2)} of ${+boxArea.toFixed(2)} m²) — for an L or U shape use roof.type "flat", or give roof.rect`); }
      if (!Array.isArray(rect) || rect.length !== 4 || rect.some((v) => !Number.isFinite(+v)) || !(rect[2] > rect[0]) || !(rect[3] > rect[1])) fail(`roof.rect must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0 (got ${JSON.stringify(rect)})`);
      const [wx0, wy0, wx1, wy1] = rect.map(Number), ridge = Rf.ridge === 'x' || Rf.ridge === 'y' ? Rf.ridge : (wx1 - wx0 >= wy1 - wy0 ? 'x' : 'y'), tan = Math.tan(pitch * Math.PI / 180), tv = th / Math.cos(pitch * Math.PI / 180);
      // work in (u along the ridge, v across); map back at the end
      const U0 = (ridge === 'x' ? wx0 : wy0) - over, U1 = (ridge === 'x' ? wx1 : wy1) + over, V0 = (ridge === 'x' ? wy0 : wx0) - over, V1 = (ridge === 'x' ? wy1 : wx1) + over, Vm = (V0 + V1) / 2, half = (V1 - V0) / 2;
      const zBot = (dEave) => z0 + tan * (dEave - over), W2 = (u, v) => (ridge === 'x' ? [u, v] : [v, u]);
      let verts, faces, loop;
      if (type === 'gable') { verts = [[U0, V0, 0], [U1, V0, 0], [U1, V1, 0], [U0, V1, 0], [U0, Vm, half], [U1, Vm, half]]; faces = [[0, 1, 5, 4], [4, 5, 2, 3]]; loop = [0, 1, 5, 2, 3, 4]; }
      else if (type === 'hip') { const hh = Math.min(half, (U1 - U0) / 2); verts = [[U0, V0, 0], [U1, V0, 0], [U1, V1, 0], [U0, V1, 0], [U0 + hh, Vm, hh], [U1 - hh, Vm, hh]]; faces = U1 - U0 - 2 * hh < 1e-6 ? [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]] : [[0, 1, 5, 4], [1, 2, 5], [2, 3, 4, 5], [3, 0, 4]]; loop = [0, 1, 2, 3]; }
      else { verts = [[U0, V0, 0], [U1, V0, 0], [U1, V1, V1 - V0], [U0, V1, V1 - V0]]; faces = [[0, 1, 2, 3]]; loop = [0, 1, 2, 3]; }
      const flipW = ridge === 'y', n = verts.length, coords = [], tris = [];
      for (const [u, v, d] of verts) { const [x, y] = W2(u, v); coords.push([x, y, zBot(d) + tv]); }
      for (const [u, v, d] of verts) { const [x, y] = W2(u, v); coords.push([x, y, zBot(d)]); }
      const tri = (a, b, c) => tris.push(flipW ? [a, c, b] : [a, b, c]);
      for (const fc of faces) for (let i = 1; i < fc.length - 1; i++) { tri(fc[0], fc[i], fc[i + 1]); tri(fc[0] + n, fc[i + 1] + n, fc[i] + n); }
      for (let i = 0; i < loop.length; i++) { const a = loop[i], b = loop[(i + 1) % loop.length]; tri(a, a + n, b + n); tri(a, b + n, b); }
      let area = 0; for (const fc of faces) for (let i = 1; i < fc.length - 1; i++) { const [a, b, c] = [coords[fc[0]], coords[fc[i]], coords[fc[i + 1]]], ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]; area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2; }
      const projected = (U1 - U0) * (V1 - V0), fs = paint(A('IFCTRIANGULATEDFACESET', A('IFCCARTESIANPOINTLIST3D', coords.map((c) => c.map(f))), null, true, tris.map((t) => t.map((i) => int(i + 1))), null), rgb), g = guid();
      const el = put(A('IFCROOF', g, oh, Rf.name || 'Roof', null, null, place(spl), shape([fs], 'Tessellation'), nextTag(), E(`${type.toUpperCase()}_ROOF`)), 'IfcRoof');
      material(el, mat); pset(el, 'Pset_RoofCommon', { Reference: `${type} roof ${pitch} deg`, IsExternal: true, PitchAngle: typed('IFCPLANEANGLEMEASURE', pitch * Math.PI / 180) });
      qto(el, 'Qto_RoofBaseQuantities', { GrossArea: ['A', area], NetArea: ['A', area], ProjectedArea: ['A', projected] }); extra(el, Rf); ids.roof1 = g;
      summary.roof = { type, pitch, ridge, area: +area.toFixed(4), projectedArea: +projected.toFixed(4), ridgeHeight: +(zBot(type === 'shed' ? V1 - V0 : half) + tv + top.elev).toFixed(4) };
      // infill walls under the sloping edges
      if (Rf.gables !== false && type !== 'hip' && !Rf.rect) {
        const t = top.t, wu0 = ridge === 'x' ? wx0 : wy0, wu1 = ridge === 'x' ? wx1 : wy1, wv0 = ridge === 'x' ? wy0 : wx0, wv1 = ridge === 'x' ? wy1 : wx1, D = wv1 - wv0;
        const prof = type === 'gable' ? [[0, 0], [D, 0], [D / 2, tan * D / 2]] : [[0, 0], [D, 0], [D, tan * D]];
        // profile x runs along v, profile y is up, the solid is extruded along +u (ridge x) or the matching axis for ridge y
        const mk = (u, nm) => {
          const origin = ridge === 'x' ? [u, wv0, z0] : [wv0, u + t, z0], axis = ridge === 'x' ? [1, 0, 0] : [0, -1, 0], refd = ridge === 'x' ? [0, 1, 0] : [1, 0, 0];
          const g2 = guid(), elw = put(A('IFCWALL', g2, oh, nm, null, null, place(spl), shape([paint(extrude(polyProfile(prof), t, ax3(origin, axis, refd)), hex(null, COLORS.wall))]), nextTag(), E('STANDARD')), 'IfcWall');
          const a2 = Math.abs(polyArea(prof)); material(elw, MATERIALS.wall); pset(elw, 'Pset_WallCommon', { Reference: 'Gable wall', IsExternal: true, LoadBearing: false });
          qto(elw, 'Qto_WallBaseQuantities', { Length: ['L', D], Width: ['L', t], Height: ['L', prof[2][1]], GrossSideArea: ['A', a2], NetSideArea: ['A', a2], GrossVolume: ['V', a2 * t], NetVolume: ['V', a2 * t] }); summary.wallVolume += a2 * t;
        };
        mk(wu0, 'Gable wall 1'); mk(wu1 - t, 'Gable wall 2');
        if (type === 'shed') {
          const hh = tan * D, Lw = wu1 - wu0, origin = ridge === 'x' ? [wu0, wv1 - t, z0] : [wv1 - t, wu0, z0], xd = ridge === 'x' ? [1, 0, 0] : [0, 1, 0];
          const g2 = guid(), elw = put(A('IFCWALL', g2, oh, 'High wall', null, null, place(spl, origin, Z, xd), shape([paint(ridge === 'x' ? box(Lw / 2, t / 2, 0, Lw, t, hh) : box(Lw / 2, -t / 2, 0, Lw, t, hh), hex(null, COLORS.wall))]), nextTag(), E('STANDARD')), 'IfcWall');
          material(elw, MATERIALS.wall); pset(elw, 'Pset_WallCommon', { Reference: 'High wall', IsExternal: true, LoadBearing: false }); qto(elw, 'Qto_WallBaseQuantities', { Length: ['L', Lw], Width: ['L', t], Height: ['L', hh], GrossSideArea: ['A', Lw * hh], NetSideArea: ['A', Lw * hh], GrossVolume: ['V', Lw * hh * t], NetVolume: ['V', Lw * hh * t] }); summary.wallVolume += Lw * hh * t;
        }
      }
    }
  }

  // ── relationships that group
  A('IFCRELAGGREGATES', guid(), oh, null, null, building, storeyRefs);
  for (const S of spec.storeys) { const o = S._out; delete S._out; if (o.contained.length) A('IFCRELCONTAINEDINSPATIALSTRUCTURE', guid(), oh, null, null, o.contained, o.storey); if (o.spacesHere.length) A('IFCRELAGGREGATES', guid(), oh, null, null, o.storey, o.spacesHere); }
  for (const m of matMembers.values()) A('IFCRELASSOCIATESMATERIAL', guid(), oh, null, null, m.members, m.ref);
  for (const t of types.values()) A('IFCRELDEFINESBYTYPE', guid(), oh, null, null, t.members, t.ref);

  for (const k of ['grossFloorArea', 'wallVolume', 'openingArea']) summary[k] = +summary[k].toFixed(4);
  summary.height = +level.toFixed(4); summary.materials = [...matMembers.keys()]; summary.types = types.size; summary.instances = w.lines.length;
  return { text: w.toString({ name: `${name}.ifc`, author: [spec.author || ''], organization: [spec.organization || ''], application, time }), summary, notes, ids };
}

// ─────────────────────────────────────────────────── parametric ──
export const FOOTPRINTS = ['rect', 'L', 'U', 'courtyard'];
/** parameters → a spec for buildIfc */
export function generateSpec(a) {
  const W = a.width, D = a.depth, t = a.wallThickness, H = a.storeyHeight, fp = a.footprint, notes = [];
  let loops;
  if (fp === 'rect') loops = [[[0, 0], [W, 0], [W, D], [0, D]]];
  else if (fp === 'L') { const k = a.wing; loops = [[[0, 0], [W, 0], [W, D * k], [W * k, D * k], [W * k, D], [0, D]]]; }
  else if (fp === 'U') { const k = Math.min(0.45, a.wing * 0.66), b = 0.5; loops = [[[0, 0], [W, 0], [W, D], [W * (1 - k), D], [W * (1 - k), D * b], [W * k, D * b], [W * k, D], [0, D]]]; }
  else { const m = Math.min(W, D) * Math.min(0.4, a.wing * 0.6); if (W - 2 * m < 1 || D - 2 * m < 1) throw new Error(`a courtyard needs a larger building: with width ${W} and depth ${D} the wings would be ${+m.toFixed(2)} m deep and leave no yard`); loops = [[[0, 0], [W, 0], [W, D], [0, D]], [[m, m], [m, D - m], [W - m, D - m], [W - m, m]]]; }
  let roof = a.roof; if (roof !== 'flat' && roof !== 'none' && fp !== 'rect') { notes.push(`a ${roof} roof needs a rectangular footprint; the ${fp} footprint got a flat roof instead`); roof = 'flat'; }
  const storeys = [];
  for (let s = 0; s < a.storeys; s++) {
    const walls = loops.map((path, i) => ({ id: i ? `yard${i}` : 'ext', path, closed: true, thickness: t, align: 'left', external: true })), windows = [], doors = [];
    loops.forEach((path, li) => path.forEach((P, i) => {
      const Q = path[(i + 1) % path.length], L = Math.hypot(Q[0] - P[0], Q[1] - P[1]), id = `${li ? `yard${li}` : 'ext'}.${i}`, margin = t + 0.5;
      const door = a.door && s === 0 && li === 0 && i === 0 && L >= a.doorWidth + 2 * margin;
      if (door) doors.push({ wall: id, at: +(L / 2).toFixed(4), width: a.doorWidth, height: Math.min(a.doorHeight, H - 0.3), name: 'Entrance' });
      if (a.windowSpacing > 0 && a.windowHeight + a.sill <= H - 0.1) {
        const usable = L - 2 * margin, n = Math.floor((usable - a.windowWidth) / a.windowSpacing) + 1;
        for (let k = 0; k < n && usable >= a.windowWidth; k++) { const at = L / 2 + (k - (n - 1) / 2) * a.windowSpacing; if (door && Math.abs(at - L / 2) < (a.doorWidth + a.windowWidth) / 2 + 0.3) continue; windows.push({ wall: id, at: +at.toFixed(4), width: a.windowWidth, height: a.windowHeight, sill: a.sill }); }
      }
    }));
    const st = { name: s === 0 ? 'Ground floor' : `Floor ${s}`, height: H, walls, doors, windows, slab: { thickness: a.slabThickness }, spaces: 'auto' };
    if (!doors.length) delete st.doors; if (!windows.length) delete st.windows;
    if (a.stairs && a.storeys > 1) {
      const run = 0.27, n = Math.round(H / 0.175), len2 = n * run, x0 = t + 0.1, y = (fp === 'courtyard' ? t + 0.1 + 0.5 : D - t - 0.1 - 0.5);
      if (x0 + len2 + 0.2 < (fp === 'rect' ? W - t : W * 0.45)) { if (s < a.storeys - 1) st.stairs = [{ at: [x0, y], direction: 0, width: 1, steps: n, run }]; if (s > 0) st.slab.holes = [[[x0, y - 0.55], [x0 + len2 + 0.05, y - 0.55], [x0 + len2 + 0.05, y + 0.55], [x0, y + 0.55]]]; }
      else if (s === 0) notes.push('the building is too short for a straight stair along its back wall; no stairs were added');
    }
    storeys.push(st);
  }
  const spec = { name: a.name, storeys };
  if (roof !== 'none') spec.roof = roof === 'flat' ? { type: 'flat', thickness: a.slabThickness } : { type: roof, pitch: a.pitch, overhang: a.overhang, thickness: 0.2 };
  return { spec, notes };
}
