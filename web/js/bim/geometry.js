// μεταμόρφωσις :: bim/geometry — IFC shapes → triangles. The heavy lifting (extrusions, booleans, openings, BReps,
// mapped items, curves) is web-ifc's C++ compiled to WASM; only its bare Emscripten module is vendored and it is
// called directly. Output follows the mesh room: metres, right-handed, Y up, counter-clockwise front faces.
import { openIfc, className, PARENT } from './ifc.js';

const V = (p) => new URL(`../../vendor/${p}`, import.meta.url).href;
const once = (fn) => { let p = null; return () => (p ||= fn().catch((e) => { p = null; throw e; })); };

export const webIfc = once(async () => {
  const [mod, res] = await Promise.all([import(V('web-ifc/web-ifc.js')), fetch(V('web-ifc/web-ifc.wasm'))]);
  if (!res.ok) throw new Error(`could not fetch the IFC geometry engine (${V('web-ifc/web-ifc.wasm')}): HTTP ${res.status}`);
  const m = await mod.default({ noInitialRun: true, wasmBinary: await res.arrayBuffer(), locateFile: (p) => V(`web-ifc/${p}`), print: () => {}, printErr: () => {} });
  try { m.SetLogLevel(6); } catch { /* older builds */ }
  return m;
});

const SETTINGS = { ALLOW_INCOMPATIBLE_SCHEMA_ALIASES: true, COORDINATE_TO_ORIGIN: false, CIRCLE_SEGMENTS: 12, TAPE_SIZE: 67108864, MEMORY_LIMIT: 2147483648, LINEWRITER_BUFFER: 10000, TOLERANCE_PLANE_INTERSECTION: 1e-4, TOLERANCE_PLANE_DEVIATION: 1e-4, TOLERANCE_BACK_DEVIATION_DISTANCE: 1e-4, TOLERANCE_INSIDE_OUTSIDE_PERIMETER: 1e-10, TOLERANCE_SCALAR_EQUALITY: 1e-4, PLANE_REFIT_ITERATIONS: 1, BOOLEAN_UNION_THRESHOLD: 150 };

// colours for elements whose file gives none, and for colours=class
export const CLASS_COLORS = {
  IFCWALL: [0.86, 0.84, 0.78, 1], IFCSLAB: [0.66, 0.66, 0.66, 1], IFCROOF: [0.62, 0.3, 0.24, 1], IFCCOLUMN: [0.55, 0.6, 0.66, 1], IFCBEAM: [0.5, 0.56, 0.64, 1], IFCMEMBER: [0.5, 0.56, 0.64, 1], IFCPLATE: [0.6, 0.75, 0.85, 0.5],
  IFCDOOR: [0.55, 0.36, 0.2, 1], IFCWINDOW: [0.55, 0.78, 0.92, 0.45], IFCSTAIR: [0.72, 0.68, 0.6, 1], IFCSTAIRFLIGHT: [0.72, 0.68, 0.6, 1], IFCRAMP: [0.72, 0.68, 0.6, 1], IFCRAILING: [0.3, 0.3, 0.32, 1], IFCCOVERING: [0.9, 0.88, 0.82, 1],
  IFCCURTAINWALL: [0.6, 0.78, 0.9, 0.5], IFCFOOTING: [0.5, 0.5, 0.5, 1], IFCPILE: [0.5, 0.5, 0.5, 1], IFCFURNISHINGELEMENT: [0.7, 0.55, 0.38, 1], IFCDISTRIBUTIONELEMENT: [0.3, 0.6, 0.75, 1], IFCSPACE: [0.4, 0.75, 0.55, 0.25], IFCSITE: [0.5, 0.62, 0.4, 1],
  IFCGEOGRAPHICELEMENT: [0.4, 0.62, 0.35, 1], IFCBUILDINGELEMENTPROXY: [0.75, 0.72, 0.8, 1], IFCOPENINGELEMENT: [0.9, 0.3, 0.3, 0.3], IFCPRODUCT: [0.78, 0.78, 0.78, 1],
};
export function classColor(T) { for (let t = T, k = 0; t && k < 16; k++) { if (CLASS_COLORS[t]) return CLASS_COLORS[t]; t = PARENT.get(t); } return CLASS_COLORS.IFCPRODUCT; }

/**
 * Tessellate an IFC file.
 *   only      Set/array of express ids to tessellate (default: everything web-ifc draws — no spaces, no openings)
 *   keep      (TYPE, id) → boolean filter, applied to the default set
 *   colors    'ifc' (the file's surface styles; class palette where the file has none) | 'class'
 *   segments  facets per full circle for curved profiles
 * → { elements: [{id, class, TYPE, geo:{pos,nrm,idx,col}, color:[r,g,b,a], colors:[[r,g,b,a]…], pieces:[{start,count,color}]}], parts: geo[], info, model }
 */
export async function ifcToGeo(bytes, { only = null, keep = null, colors = 'ifc', segments = 12, model = null, onProgress = null } = {}) {
  model ||= openIfc(bytes);
  const m = await webIfc();
  const mid = m.OpenModel({ ...SETTINGS, CIRCLE_SEGMENTS: segments }, (dest, offset, size) => { const n = Math.max(0, Math.min(bytes.byteLength - offset, size)); m.HEAPU8.set(bytes.subarray(offset, offset + n), dest); return n; });
  if (mid < 0) throw new Error('the IFC geometry engine could not open this file (unsupported schema or damaged STEP syntax) — bim.validate may say why');
  const elements = [], cache = new Map(); let triangles = 0, failed = 0;
  const geometryOf = (gid) => {
    let g = cache.get(gid); if (g) return g;
    const ig = m.GetGeometry(mid, gid), vp = ig.GetVertexData(), vs = ig.GetVertexDataSize(), ip = ig.GetIndexData(), is = ig.GetIndexDataSize();
    g = { v: m.HEAPF32.slice(vp / 4, vp / 4 + vs), i: m.HEAPU32.slice(ip / 4, ip / 4 + is) };
    ig.delete?.(); if (cache.size < 20000) cache.set(gid, g); return g;
  };
  const onMesh = (mesh) => {
    const id = mesh.expressID, T = model.type(id) || 'IFCPRODUCT';
    if (keep && !keep(T, id)) return;
    const gs = mesh.geometries, n = gs.size(); if (!n) return;
    const pieces = []; let nv = 0, ni = 0;
    for (let k = 0; k < n; k++) { const pg = gs.get(k); let g; try { g = geometryOf(pg.geometryExpressID); } catch { failed++; continue; } if (!g.i.length) continue; pieces.push({ g, t: pg.flatTransformation, c: pg.color }); nv += g.v.length / 6; ni += g.i.length; }
    if (!ni) return;
    const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Float32Array(nv * 4), idx = new Uint32Array(ni), cc = classColor(T), list = [], runs = []; let vo = 0, io = 0;
    for (const { g, t, c } of pieces) {
      const cnt = g.v.length / 6, unstyled = !c || (c.x === 1 && c.y === 1 && c.z === 1 && c.w === 1) || (c.x === 0.8 && c.y === 0.8 && c.z === 0.8), rgba = colors === 'class' || unstyled ? cc : [c.x, c.y, c.z, c.w];
      const det = t[0] * (t[5] * t[10] - t[6] * t[9]) - t[4] * (t[1] * t[10] - t[2] * t[9]) + t[8] * (t[1] * t[6] - t[2] * t[5]);
      for (let j = 0; j < cnt; j++) {
        const x = g.v[j * 6], y = g.v[j * 6 + 1], z = g.v[j * 6 + 2], a = g.v[j * 6 + 3], b = g.v[j * 6 + 4], c2 = g.v[j * 6 + 5], o = (vo + j) * 3;
        pos[o] = t[0] * x + t[4] * y + t[8] * z + t[12]; pos[o + 1] = t[1] * x + t[5] * y + t[9] * z + t[13]; pos[o + 2] = t[2] * x + t[6] * y + t[10] * z + t[14];
        let nx = t[0] * a + t[4] * b + t[8] * c2, ny = t[1] * a + t[5] * b + t[9] * c2, nz = t[2] * a + t[6] * b + t[10] * c2; const l = Math.hypot(nx, ny, nz) || 1; if (det < 0) { nx = -nx; ny = -ny; nz = -nz; }
        nrm[o] = nx / l; nrm[o + 1] = ny / l; nrm[o + 2] = nz / l;
        const q = (vo + j) * 4; col[q] = rgba[0]; col[q + 1] = rgba[1]; col[q + 2] = rgba[2]; col[q + 3] = rgba[3];
      }
      if (det < 0) for (let j = 0; j < g.i.length; j += 3) { idx[io + j] = g.i[j] + vo; idx[io + j + 1] = g.i[j + 2] + vo; idx[io + j + 2] = g.i[j + 1] + vo; }
      else for (let j = 0; j < g.i.length; j++) idx[io + j] = g.i[j] + vo;
      runs.push({ start: io, count: g.i.length, color: rgba }); list.push(rgba);
      vo += cnt; io += g.i.length;
    }
    for (let i = 0; i < pos.length; i++) if (!Number.isFinite(pos[i])) { failed++; return; }
    triangles += ni / 3;
    elements.push({ id, TYPE: T, class: className(T), geo: { pos, nrm, idx, col }, color: list[0], pieces: runs });
    if (onProgress && elements.length % 200 === 0) onProgress(elements.length);
  };
  try {
    if (only) { const idsArr = [...only]; if (idsArr.length) m.StreamMeshes(mid, idsArr, onMesh); }
    else m.StreamAllMeshes(mid, onMesh, true);
  } catch (e) { throw new Error(`the IFC geometry engine failed while tessellating (${e?.message || e}) — the file may use geometry it cannot evaluate, or be too large for this page's memory`); }
  finally { try { m.CloseModel(mid); } catch { /* ignore */ } }
  return { elements, parts: elements.map((e) => e.geo), model, info: { schema: model.schema, elements: elements.length, triangles, unevaluated: failed || undefined, units: `metres (file length unit: ${model.units.length.symbol})` } };
}
