// mesh.* — 3D geometry: build solids and surfaces, read/write OBJ · STL · PLY · OFF · XYZ · glTF · GLB · Draco, check and
// repair, measure, simplify, render, and pack for the web (Draco, meshopt, quantization, WebP textures, LOD chains).
// Geometry is plain typed arrays (web/js/mesh/geom.js). Three WASM libraries are fetched on first use only: Draco,
// meshoptimizer and Manifold (web/js/mesh/libs.js). Convention: right-handed, Y up, counter-clockwise front faces (glTF).
import { M, vfs, register } from '../js/core.js';
import { canvasOf, saveCanvas, decode, encode } from '../js/img.js';
import * as G from '../js/mesh/geom.js';
import { readObj, writeObj, readStl, writeStl, readPly, writePly, readOff, writeOff, readXyz, writeXyz, sniffMesh } from '../js/mesh/io.js';
import { readDoc, writeDoc, docToGeo, geoToDoc, docStats, dracoEncode, dracoDecode, reindex, quantize, dequantize, dracoCompress, texturesToWebp } from '../js/mesh/gltf.js';
import { compileExpr, EXPR_HELP, parsePoints, parsePath, parseSvg, textMask, tidyLoops } from '../js/mesh/build.js';
import { manifold, meshoptSimplifier } from '../js/mesh/libs.js';
import { VIEWS, THEMES, styleOf, renderInto, viewer, camera, prepare, GLRenderer } from '../js/mesh/render.js';
import { ps1Render, retroFrame, blitRetro, shrinkTexture, crushImage, sampleTexture, parseColor, ramp, faceColors, quantizeColors, snapPositions } from '../js/mesh/retro.js';

const FORMATS = ['glb', 'gltf', 'obj', 'stl', 'ply', 'off', 'xyz', 'drc'];
const MAX_TRIANGLES = 8e6;
const r = (x, d = 6) => (Number.isFinite(x) ? +x.toPrecision(d) : null);
const r3 = (v, d = 6) => v.map((x) => r(x, d));
const pct = (a, b) => (a > 0 ? r((1 - b / a) * 100, 4) : 0);

const IN = { type: 'string', description: 'VFS path of a 3D file: glb, gltf, obj, stl, ply, off, xyz or drc (the format is taken from the extension, else sniffed from the content). An .ifc building model is read too: its elements are tessellated in metres, Y up, with their IFC colours as vertex colours (write IFC with bim.fromMesh)' };
const OUT = {
  output: { type: 'string', description: 'VFS path to write; its extension selects the format (glb, gltf, obj, stl, ply, off, xyz, drc). Default: derived from the input name' },
  format: { type: 'string', enum: FORMATS, description: 'Output format when the output path has no usable extension. glb = binary glTF (default for new models); gltf = one self-contained JSON file with embedded data; drc = raw Draco stream' },
};
const ASCII = { type: 'boolean', default: false, description: 'stl / ply: write the text variant instead of binary' };

// ───────────────────────────────────────────────────────────── load ──
let cache = { bytes: null, value: null };
M.on('vfs', (d) => { if (cache.value && d?.path === cache.value.path) cache = { bytes: null, value: null }; });

function formatOf(path, bytes) {
  const ext = vfs.extOf(path); if (FORMATS.includes(ext)) return ext;
  if (ext === 'ifc' || (bytes.length > 12 && new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().startsWith('ISO-10303-21'))) return 'ifc';
  const s = sniffMesh(bytes); if (s) return s;
  throw new Error(`"${path}" is not a 3D file this room reads (${vfs.stat(path).mime}). Supported: ${FORMATS.join(', ')}. For an image use mesh.heightmap or mesh.extrude; for text use mesh.text.`);
}
/** parse a file once → {format, doc?, parts: geo[], info} */
async function parse(path) {
  const bytes = vfs.read(path);
  if (cache.bytes === bytes && cache.value) return cache.value;
  if (!bytes.length) throw new Error(`"${path}" is empty`);
  const format = formatOf(path, bytes), text = () => new TextDecoder().decode(bytes);
  let v;
  if (format === 'glb' || format === 'gltf') { const doc = await readDoc(bytes, { path: vfs.stat(path).path, vfs }); const { parts, skipped } = docToGeo(doc); v = { doc, parts, info: { skippedPrimitives: Object.keys(skipped).length ? skipped : undefined } }; }
  else if (format === 'obj') { const o = readObj(text()); v = { parts: [o.geo], info: o.info }; }
  else if (format === 'stl') { const o = readStl(bytes); v = { parts: [o.geo], info: o.info }; }
  else if (format === 'ply') { const o = readPly(bytes); v = { parts: [o.geo], info: o.info }; }
  else if (format === 'off') { const o = readOff(text()); v = { parts: [o.geo], info: o.info }; }
  else if (format === 'xyz') { const o = readXyz(text()); v = { parts: [o.geo], info: o.info }; }
  else if (format === 'ifc') { const { ifcToGeo } = await import('../js/bim/geometry.js'); const o = await ifcToGeo(bytes); v = { parts: o.parts, info: o.info }; }
  else { const d = await dracoDecode(bytes, null); const geo = { pos: d.attributes.POSITION, idx: d.indices }; if (d.attributes.NORMAL) geo.nrm = d.attributes.NORMAL; if (d.attributes.TEXCOORD_0) geo.uv = d.attributes.TEXCOORD_0; if (d.attributes.COLOR_0) { const nc = d.info.COLOR_0.nc, c = d.attributes.COLOR_0, n = d.points, col = new Float32Array(n * 4).fill(1), k = c.some((x) => x > 1) ? 1 / 255 : 1; for (let i = 0; i < n; i++) for (let j = 0; j < Math.min(4, nc); j++) col[i * 4 + j] = c[i * nc + j] * k; geo.col = col; } v = { parts: [geo], info: { encoding: 'draco' } }; }
  v.format = format; v.path = vfs.stat(path).path;
  cache = { bytes, value: v };
  return v;
}
/** one merged geo (a private copy the caller may change) */
async function loadGeo(path, { triangles = false } = {}) {
  const p = await parse(path);
  if (!p.parts.length) throw new Error(`"${path}" contains no drawable geometry (no triangle or point primitives in its scene)`);
  const tri = p.parts.filter((g) => g.idx), pts = p.parts.filter((g) => !g.idx);
  const use = tri.length ? tri : pts;
  if (triangles && !tri.length) throw new Error(`"${path}" is a point cloud (no triangles); this tool needs a surface`);
  const geo = G.merge(use);
  if (geo.idx) { const n = G.nv(geo); for (let i = 0; i < geo.idx.length; i++) if (geo.idx[i] >= n) throw new Error(`"${path}" is corrupt: a triangle refers to vertex ${geo.idx[i]} but there are only ${n}`); if (G.nt(geo) > MAX_TRIANGLES) throw new Error(`"${path}" has ${G.nt(geo)} triangles; the limit here is ${MAX_TRIANGLES} — simplify it elsewhere first`); }
  for (let i = 0; i < geo.pos.length; i++) if (!Number.isFinite(geo.pos[i])) throw new Error(`"${path}" has a vertex coordinate that is not a finite number (vertex ${Math.floor(i / 3)})`);
  return { geo, format: p.format, parsed: p, droppedPoints: tri.length && pts.length ? pts.length : 0 };
}
/** a glTF document for the web-delivery tools (other formats are wrapped into one) */
async function loadDoc(path) {
  const p = await parse(path);
  if (p.doc) return { doc: await readDoc(vfs.read(path), { path: p.path, vfs }), format: p.format }; // fresh copy: the tools mutate it
  const { geo } = await loadGeo(path);
  return { doc: geoToDoc(geo, vfs.stemOf(path)), format: p.format };
}

/**
 * Geometry plus what it looks like. glTF material colours are multiplied into vertex colours; base-colour textures are
 * sampled per vertex too, unless texture=true and one image covers every part — then that image comes back as `tex`
 * (with the uv kept) for the renderers and writers that can use it.
 */
async function loadLook(path, { triangles = false, texture = true } = {}) {
  const p = await parse(path), base = await loadGeo(path, { triangles }), tri = p.parts.filter((g) => g.idx);
  if (!p.doc || !tri.length) return { ...base, tex: null, textures: 0 };
  const J = p.doc.json, mats = J.materials || [], srgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
  const imageOf = (g) => { const t = mats[g.mat]?.pbrMetallicRoughness?.baseColorTexture; if (!t || !g.uv || (t.texCoord ?? 0) !== 0) return -1; const tx = J.textures?.[t.index], s = tx ? tx.source ?? tx.extensions?.EXT_texture_webp?.source : undefined; return s !== undefined && p.doc.images[s] ? s : -1; };
  const factor = (g) => { const f = mats[g.mat]?.pbrMetallicRoughness?.baseColorFactor; return f && f.some((v, i) => i < 3 && v !== 1) ? [srgb(f[0]), srgb(f[1]), srgb(f[2])] : null; };
  const used = tri.map(imageOf), distinct = [...new Set(used.filter((i) => i >= 0))];
  if (!distinct.length && !tri.some(factor)) return { ...base, tex: null, textures: 0 };
  const imgs = new Map();
  for (const i of distinct) { try { imgs.set(i, await decode(p.doc.images[i].bytes, { maxSide: 1024 })); } catch { /* an unreadable texture counts as absent */ } }
  const single = texture && distinct.length === 1 && used.every((i) => i === distinct[0]) && imgs.has(distinct[0]);
  const plain = single && !tri.some((g) => g.col || factor(g)); // nothing to tint: leave the geo without colours
  const parts = plain ? tri : tri.map((g, k) => {
    const n = G.nv(g), f = factor(g) || [1, 1, 1], im = single ? null : imgs.get(used[k]), col = g.col ? g.col.slice() : new Float32Array(n * 4).fill(1);
    for (let i = 0; i < n; i++) { let c = f; if (im) { const t = sampleTexture(im, g.uv[i * 2], g.uv[i * 2 + 1]); c = [f[0] * t[0], f[1] * t[1], f[2] * t[2]]; } col[i * 4] *= c[0]; col[i * 4 + 1] *= c[1]; col[i * 4 + 2] *= c[2]; }
    return { ...g, col };
  });
  return { ...base, geo: G.merge(parts), tex: single ? imgs.get(distinct[0]) : null, textures: distinct.length };
}

// ──────────────────────────────────────────────────────────── write ──
const summary = (g) => { const b = G.bbox(g); return { vertices: G.nv(g), triangles: G.nt(g), bbox: { min: r3(b.min), max: r3(b.max), size: r3(b.size) } }; };
async function encodeGeo(geo, format, args = {}, name = 'mesh') {
  const needTri = ['stl', 'off'].includes(format);
  if (needTri && !geo.idx) throw new Error(`${format} stores triangles only, and this is a point cloud — write ply, xyz, glb or drc instead`);
  if (!G.nv(geo)) throw new Error('nothing to write: the result has no vertices');
  switch (format) {
    case 'obj': return { bytes: writeObj(geo, name), mime: 'model/obj' };
    case 'stl': return { bytes: writeStl(geo, !!args.ascii, name), mime: 'model/stl' };
    case 'ply': return { bytes: writePly(geo, !!args.ascii), mime: 'model/ply' };
    case 'off': return { bytes: writeOff(geo), mime: 'model/off' };
    case 'xyz': return { bytes: writeXyz(geo), mime: 'model/xyz' };
    case 'drc': { const attrs = [{ name: 'POSITION', array: geo.pos, nc: 3 }]; if (geo.nrm) attrs.push({ name: 'NORMAL', array: geo.nrm, nc: 3 }); if (geo.uv) attrs.push({ name: 'TEXCOORD_0', array: geo.uv, nc: 2 }); if (geo.col) attrs.push({ name: 'COLOR_0', array: Uint8Array.from(geo.col, (v) => Math.round(Math.max(0, Math.min(1, v)) * 255)), nc: 4 }); return { bytes: (await dracoEncode(attrs, geo.idx)).bytes, mime: 'model/draco' }; }
    case 'glb': case 'gltf': { const w = await writeDoc(geoToDoc(geo, name), { container: format }); return { bytes: w.bytes, mime: w.mime }; }
    default: throw new Error(`cannot write format "${format}" — one of: ${FORMATS.join(', ')}`);
  }
}
function outFormat(args, input, fallback = 'glb') {
  const oext = args.output ? vfs.extOf(args.output) : '';
  if (args.format) return args.format;
  if (FORMATS.includes(oext)) return oext;
  if (args.output && oext) throw new Error(`cannot write ".${oext}" — the output extension must be one of: ${FORMATS.join(', ')} (or pass format=…)`);
  const iext = input ? vfs.extOf(Array.isArray(input) ? input[0] : input) : '';
  return FORMATS.includes(iext) ? iext : fallback;
}
/** write a geo → stat. tag/input name the default output. */
async function saveGeo(geo, args, input, tag, fallback) {
  const format = outFormat(args, input, fallback), path = vfs.out(args.output, input, tag, format);
  const { bytes, mime } = await encodeGeo(geo, format, args, vfs.stemOf(path));
  return vfs.write(path, bytes, { mime, meta: { vertices: G.nv(geo), triangles: G.nt(geo) } });
}

// ───────────────────────────────────────────────────────── manifold ──
async function toManifold(geo, what) {
  const m = await manifold(), w = G.weld(geo, 0, false).geo;
  const mesh = new m.Mesh({ numProp: 3, vertProperties: w.pos, triVerts: w.idx }); mesh.merge();
  let man; try { man = m.Manifold.ofMesh(mesh); } catch (e) { throw new Error(`${what} is not a closed, consistently oriented solid, which this operation needs (${e?.message || e}). Check it with mesh.validate and fix it with mesh.repair (weld, fixWinding, fillHoles).`); }
  const st = man.status(); if (st !== 'NoError' && st?.value !== 0 && st !== 0) { man.delete(); throw new Error(`${what} is not a valid solid for this operation (${typeof st === 'string' ? st : 'not manifold'}). Check it with mesh.validate and fix it with mesh.repair.`); }
  return man;
}
function fromManifold(man) {
  const me = man.getMesh(), np = me.numProp, vp = me.vertProperties, n = vp.length / np, pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { pos[i * 3] = vp[i * np]; pos[i * 3 + 1] = vp[i * np + 1]; pos[i * 3 + 2] = vp[i * np + 2]; }
  return G.weld({ pos, idx: Uint32Array.from(me.triVerts) }, 0, false).geo;
}
/** loops [[x,y]…] → Manifold CrossSection (even-odd by default: inner loops become holes) */
async function crossSection(loops, fillRule, simplify) {
  const m = await manifold(); let cs = new m.CrossSection(loops, fillRule);
  if (simplify > 0) { const s = cs.simplify(simplify); cs.delete(); cs = s; }
  if (cs.isEmpty()) { cs.delete(); throw new Error('the outline encloses no area (are the points collinear, or is the shape self-cancelling under this fill rule?)'); }
  return cs;
}
const Z_TO_Y = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1], Y_TO_Z = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];

// ════════════════════════════════════════════════════════════ info ══
register({
  name: 'mesh.info', readOnly: true,
  description: 'Describe a 3D file without changing it: format, vertex and triangle counts, bounding box, which attributes it carries (normals, uv, colours), surface area, and for glTF/GLB the scene structure (nodes, meshes, materials, textures, animations, skins), the extensions it uses and which compression it arrived with (draco, meshopt, quantization). Start here to learn what a model is before converting or optimising it. For topology problems (holes, non-manifold edges) use mesh.validate.',
  schema: { properties: { input: IN }, required: ['input'] },
  examples: ['mesh.info input=part.stl', 'mesh.info input=scene.glb'],
  async run(a) {
    const st = vfs.stat(a.input), p = await parse(a.input), tri = p.parts.filter((g) => g.idx), pts = p.parts.filter((g) => !g.idx);
    if (!p.parts.length) return { input: st.path, format: p.format, bytes: st.bytes, empty: true, gltf: p.doc ? docStats(p.doc) : undefined, note: 'no triangle or point primitives in the scene' };
    const geo = G.merge(tri.length ? tri : pts), b = G.bbox(geo), out = { input: st.path, format: p.format, bytes: st.bytes, kind: geo.idx ? 'triangle mesh' : 'point cloud', ...summary(geo) };
    out.bbox.center = r3(b.center); out.diagonal = r(b.diagonal);
    out.attributes = { normals: !!geo.nrm, uv: !!geo.uv, colors: !!geo.col };
    if (geo.idx) { out.area = r(G.measure(geo).area); out.bytesPerTriangle = r(st.bytes / Math.max(1, G.nt(geo)), 4); }
    if (pts.length && tri.length) out.pointPrimitivesIgnored = pts.length;
    if (p.doc) {
      const j = p.doc.json;
      out.gltf = { ...docStats(p.doc), generator: j.asset?.generator, extensionsUsed: j.extensionsUsed, extensionsRequired: j.extensionsRequired, compression: p.doc.src.compression.length ? p.doc.src.compression : 'none',
        meshNames: (j.meshes || []).map((m) => m.name).filter(Boolean).slice(0, 20), materialNames: (j.materials || []).map((m) => m.name).filter(Boolean).slice(0, 20),
        images: p.doc.images.map((im, i) => (im ? { mime: im.mime, bytes: im.bytes.length } : { external: j.images[i]?.uri?.slice(0, 80) })).slice(0, 20) };
      out.note = 'counts above are for the whole scene with node transforms applied';
    } else Object.assign(out, { file: p.info });
    return out;
  },
});

register({
  name: 'mesh.convert',
  description: 'Convert a 3D file between OBJ, STL (binary or ASCII), PLY (binary or ASCII), OFF, XYZ (point list), glTF, GLB and raw Draco (.drc). The output extension picks the format. glTF ⇄ GLB keeps the whole document (materials, textures, hierarchy, animation; Draco/meshopt input is decoded). Every other pair goes through one merged mesh: node transforms are applied, positions / normals / uv / vertex colours survive where the target can store them (STL and OFF: positions only), and materials, textures, skins and animation are dropped. upAxis fixes models authored Z-up (most CAD and 3D-print files) for the Y-up glTF world, or the reverse. To make a file smaller for the web use mesh.compress or mesh.optimize instead.',
  schema: {
    properties: {
      input: IN, ...OUT, ascii: ASCII,
      upAxis: { type: 'string', enum: ['keep', 'z-to-y', 'y-to-z'], default: 'keep', description: 'z-to-y: the file is Z-up, rotate it to Y-up (STL/OBJ from CAD → glTF). y-to-z: the reverse (glTF → 3D printing)' },
      scale: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Uniform scale to apply, e.g. 0.001 for millimetres → metres (glTF is in metres)' },
    },
    required: ['input'],
  },
  examples: ['mesh.convert input=part.stl output=part.glb upAxis=z-to-y scale=0.001', 'mesh.convert input=scan.ply format=obj', 'mesh.convert input=model.gltf output=model.glb'],
  async run(a) {
    const p = await parse(a.input), format = a.format || (FORMATS.includes(vfs.extOf(a.output || '')) ? vfs.extOf(a.output) : null);
    if (!format) throw new Error(`say what to convert to: give an output path ending in one of ${FORMATS.map((f) => '.' + f).join(' ')} or pass format=…`);
    const path = vfs.out(a.output, a.input, p.format === format ? 'copy' : '', format);
    if (p.doc && (format === 'glb' || format === 'gltf') && a.upAxis === 'keep' && a.scale === 1) {
      const { doc } = await loadDoc(a.input), w = await writeDoc(doc, { container: format }), s = docStats(doc);
      return { output: await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: s.vertices, triangles: s.triangles } }), from: p.format, to: format, kept: 'whole glTF document', decoded: doc.src.compression.length ? doc.src.compression : undefined, ...s };
    }
    const { geo, droppedPoints } = await loadGeo(a.input);
    if (a.upAxis !== 'keep') G.applyMatrix(geo, a.upAxis === 'z-to-y' ? Z_TO_Y : Y_TO_Z);
    if (a.scale !== 1) G.applyMatrix(geo, G.m4.scale(a.scale, a.scale, a.scale));
    const { bytes, mime } = await encodeGeo(geo, format, a, vfs.stemOf(path));
    const lost = []; if (p.doc) lost.push('materials', 'textures', 'node hierarchy', 'animation'); if (['stl', 'off'].includes(format)) { if (geo.nrm) lost.push('normals'); if (geo.uv) lost.push('uv'); if (geo.col) lost.push('vertex colours'); } if (format === 'xyz' && geo.idx) lost.push('triangles (xyz stores points only)');
    return { output: await vfs.write(path, bytes, { mime, meta: { vertices: G.nv(geo), triangles: format === 'xyz' ? 0 : G.nt(geo) } }), from: p.format, to: format, ...summary(geo), lost: lost.length ? lost : undefined, pointPrimitivesIgnored: droppedPoints || undefined };
  },
});

// ════════════════════════════════════════════════ validate · repair ══
const TOL = { type: 'number', minimum: 0, default: 0, description: 'Distance under which two vertices count as the same point, in model units. 0 = exact coordinates only' };
register({
  name: 'mesh.validate', readOnly: true,
  description: 'Check the topology of a triangle mesh and say whether it is a proper solid. Reports open (boundary) edges and the number of holes, non-manifold edges (shared by more than two triangles), edges whose two triangles disagree on orientation, degenerate / zero-area / duplicate triangles, unused vertices, connected pieces, Euler characteristic and genus, plus the verdicts closed, manifold, orientable, watertight and outwardFacing. Use it before 3D printing, before mesh.boolean, or when a volume looks wrong. issues lists each problem with the mesh.repair option that fixes it. Vertices at the same position are treated as one, so files that split vertices along seams (glTF, OBJ with normals) are judged fairly.',
  schema: { properties: { input: IN, tolerance: TOL }, required: ['input'] },
  examples: ['mesh.validate input=part.stl', 'mesh.validate input=scan.obj tolerance=0.001'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }), t = G.topology(geo, a.tolerance), m = G.measure(geo), holes = t.boundaryEdges ? G.boundaryLoops(geo).length : 0, issues = [];
    if (t.degenerateTriangles || t.zeroAreaTriangles) issues.push(`${t.degenerateTriangles + t.zeroAreaTriangles} degenerate or zero-area triangles → mesh.repair (removeDegenerate)`);
    if (t.duplicateTriangles) issues.push(`${t.duplicateTriangles} duplicate triangles → mesh.repair (removeDegenerate)`);
    if (t.boundaryEdges) issues.push(`${t.boundaryEdges} open edges forming ${holes} hole(s) or border(s) → mesh.repair fillHoles=true (if they are near-duplicate seams, try a small weld tolerance first)`);
    if (t.nonManifoldEdges) issues.push(`${t.nonManifoldEdges} non-manifold edges (more than two triangles meet) → no automatic fix; remove internal faces or split the model with mesh.split`);
    if (t.inconsistentEdges) issues.push(`${t.inconsistentEdges} edges with inconsistent winding → mesh.repair (fixWinding)`);
    const outward = t.watertight ? m.volume > 0 : null;
    if (outward === false) issues.push('the surface is closed but faces inward (negative volume) → mesh.repair (fixWinding)');
    if (t.unusedVertices) issues.push(`${t.unusedVertices} vertices are not used by any triangle → mesh.repair`);
    return { input: vfs.stat(a.input).path, ...t, holes, outwardFacing: outward, volume: t.watertight ? r(Math.abs(m.volume)) : null, area: r(m.area), solid: t.watertight && outward === true && !t.degenerateTriangles && !t.duplicateTriangles, issues: issues.length ? issues : undefined, tolerance: a.tolerance };
  },
});

register({
  name: 'mesh.repair',
  description: 'Fix the common defects of a triangle mesh, in this order: weld coincident vertices (within tolerance), drop degenerate, zero-area and duplicate triangles, remove small disconnected pieces (minComponentTriangles), make the winding consistent and outward-facing, and optionally close holes with triangle fans. Returns the topology before and after so you can see what changed, and whether the result is watertight. It does not resolve self-intersections or non-manifold edges. Normals are recomputed if the input had them; uv and vertex colours are kept unless weld needs to merge across them (attributes=false).',
  schema: {
    properties: {
      input: IN, ...OUT, ascii: ASCII,
      weld: { type: 'boolean', default: true, description: 'Merge vertices at the same position (STL files always need this)' },
      tolerance: { ...TOL, description: 'Weld distance in model units. 0 = exact match. A small value (e.g. 1e-4 × model size) closes cracks between nearly-touching borders' },
      attributes: { type: 'boolean', default: false, description: 'true: only merge vertices whose uv / colour also match (keeps texture seams and those attributes). false: merge by position alone and drop uv and colours' },
      removeDegenerate: { type: 'boolean', default: true, description: 'Remove degenerate, zero-area and duplicate triangles' },
      minComponentTriangles: { type: 'integer', minimum: 0, default: 0, description: 'Delete disconnected pieces with fewer triangles than this (0 = keep all); removes scan debris' },
      fixWinding: { type: 'boolean', default: true, description: 'Make neighbouring triangles agree, then turn each closed piece outward' },
      fillHoles: { type: 'boolean', default: false, description: 'Close every boundary loop with a fan of triangles around its centre (good for small or flat holes; large curved openings get a flat-ish cap)' },
      maxHoleEdges: { type: 'integer', minimum: 3, default: 100000, description: 'fillHoles: leave loops with more edges than this open' },
    },
    required: ['input'],
  },
  examples: ['mesh.repair input=part.stl', 'mesh.repair input=scan.ply tolerance=0.0005 fillHoles=true minComponentTriangles=50 output=scan.fixed.ply'],
  async run(a) {
    let { geo } = await loadGeo(a.input, { triangles: true }); const before = G.topology(geo, 0), hadN = !!geo.nrm, steps = {};
    if (a.weld) { const w = G.weld(geo, a.tolerance, a.attributes); geo = w.geo; steps.verticesMerged = w.merged; steps.collapsedTriangles = w.degenerate; }
    if (a.removeDegenerate) { const c = G.cleanFaces(geo); geo = c.geo; steps.degenerateRemoved = c.degenerate; steps.duplicatesRemoved = c.duplicate; }
    if (a.minComponentTriangles > 0) { const parts = G.components(geo), keep = parts.filter((p) => G.nt(p) >= a.minComponentTriangles); if (!keep.length) throw new Error(`every piece has fewer than ${a.minComponentTriangles} triangles (largest: ${G.nt(parts[0])}); lower minComponentTriangles`); steps.componentsRemoved = parts.length - keep.length; geo = G.merge(keep); }
    if (a.fixWinding) { const o = G.orient(geo); geo = o.geo; steps.trianglesFlipped = o.flippedTriangles; steps.componentsTurnedOutward = o.invertedComponents; }
    if (a.fillHoles) { const h = G.fillHoles(geo, a.maxHoleEdges); geo = h.geo; steps.holesFilled = h.filled; steps.trianglesAdded = h.added; if (h.filled && a.fixWinding) geo = G.orient(geo).geo; }
    if (!G.nt(geo)) throw new Error('nothing is left after the repair (every triangle was degenerate)');
    if (hadN) geo = G.computeNormals(geo, 'auto');
    const after = G.topology(geo, 0), pick = (t) => ({ vertices: t.vertices, triangles: t.triangles, components: t.components, boundaryEdges: t.boundaryEdges, nonManifoldEdges: t.nonManifoldEdges, inconsistentEdges: t.inconsistentEdges, degenerateTriangles: t.degenerateTriangles + t.zeroAreaTriangles, duplicateTriangles: t.duplicateTriangles, watertight: t.watertight });
    return { output: await saveGeo(geo, a, a.input, 'repaired'), steps, before: pick(before), after: pick(after), watertight: after.watertight, remaining: after.watertight ? undefined : [after.boundaryEdges && `${after.boundaryEdges} open edges (fillHoles=true, or a larger tolerance)`, after.nonManifoldEdges && `${after.nonManifoldEdges} non-manifold edges (not fixable here)`, after.inconsistentEdges && `${after.inconsistentEdges} inconsistent edges`].filter(Boolean) };
  },
});

register({
  name: 'mesh.measure', readOnly: true,
  description: 'Measure a mesh: bounding box and its size, surface area, enclosed volume, centre of mass (uniform density), surface centroid and, with density, the mass. Lengths are in the units of the file (STL has none — commonly millimetres; glTF is metres); set unitScale to convert, e.g. 0.001 to report an mm model in metres. Volume and centre of mass are only meaningful for a watertight mesh: the result says whether it is, and gives the volume anyway with a warning if not.',
  schema: {
    properties: {
      input: IN,
      unitScale: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Multiply all lengths by this before measuring (areas scale by its square, volumes by its cube)' },
      density: { type: 'number', exclusiveMinimum: 0, description: 'Mass per unit volume in the scaled units (e.g. 1240 kg/m³ for PLA with lengths in metres, or 0.00124 g/mm³) → adds mass' },
    },
    required: ['input'],
  },
  examples: ['mesh.measure input=part.stl', 'mesh.measure input=part.stl unitScale=0.001 density=1240'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }); if (a.unitScale !== 1) G.applyMatrix(geo, G.m4.scale(a.unitScale, a.unitScale, a.unitScale));
    const m = G.measure(geo), b = G.bbox(geo), t = G.topology(geo, 0), vol = Math.abs(m.volume);
    return { input: vfs.stat(a.input).path, ...summary(geo), center: r3(b.center), diagonal: r(b.diagonal), area: r(m.area), volume: r(vol), watertight: t.watertight, centerOfMass: m.centerOfMass ? r3(m.centerOfMass) : null, surfaceCentroid: r3(m.surfaceCentroid),
      boundingBoxVolume: r(b.size[0] * b.size[1] * b.size[2]), fillRatio: b.size[0] * b.size[1] * b.size[2] > 0 ? r(vol / (b.size[0] * b.size[1] * b.size[2]), 4) : null, mass: a.density ? r(vol * a.density) : undefined, unitScale: a.unitScale,
      warning: t.watertight ? (m.volume < 0 ? 'the surface faces inward (negative signed volume); run mesh.repair' : undefined) : `not watertight (${t.boundaryEdges} open edges, ${t.nonManifoldEdges} non-manifold): volume, centerOfMass and mass are not reliable — run mesh.repair first` };
  },
});

// ══════════════════════════════════════════════════════════ modelling ══
const NORMALS = { type: 'string', enum: ['auto', 'smooth', 'flat', 'none'], default: 'auto', description: 'Normals to store: auto = smooth, but hard across edges sharper than 40°; smooth; flat (faceted); none (smallest file, viewers shade it faceted)' };
const withNormals = (geo, mode) => (mode === 'none' || !geo.idx ? (delete geo.nrm, geo) : G.computeNormals(geo, mode, 40));

register({
  name: 'mesh.primitive',
  description: `Create a basic solid or surface centred on the origin, Y up: ${G.PRIMITIVES.join(', ')}. Closed shapes are watertight. size (box / plane) is [x, y, z]; radius and height apply to round shapes (cone narrows to radiusTop, default 0; cylinder may taper too); torus and torusknot use radius for the ring and tube for its thickness; torusknot winds p times around the axis and q times through the hole. segments sets how round it is. Building blocks for mesh.boolean, mesh.merge and tests of other tools.`,
  schema: {
    properties: {
      shape: { type: 'string', enum: G.PRIMITIVES, default: 'box', description: 'Which primitive' },
      size: { type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, minItems: 1, maxItems: 3, description: 'box: [x, y, z] edge lengths (one number = cube). plane: [x, z]. Default [1, 1, 1]' },
      radius: { type: 'number', exclusiveMinimum: 0, default: 0.5, description: 'Radius of round shapes; circumscribed radius of the platonic solids' },
      radiusTop: { type: 'number', minimum: 0, description: 'cylinder / cone: radius at the top (cone default 0, cylinder default = radius)' },
      height: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'cylinder, cone: height. capsule: total height including both caps' },
      tube: { type: 'number', exclusiveMinimum: 0, description: 'torus / torusknot: radius of the tube (default 0.35 × radius, torusknot 0.2 × radius)' },
      segments: { type: 'integer', minimum: 3, maximum: 512, default: 48, description: 'Divisions around the axis (roundness)' },
      rings: { type: 'integer', minimum: 2, maximum: 512, description: 'Divisions along the other direction (default segments ÷ 2)' },
      subdivisions: { type: 'integer', minimum: 0, maximum: 64, description: 'icosphere: refinement level 0–7 (default 3 → 1280 triangles). box / plane: cells per side (default 1)' },
      p: { type: 'integer', minimum: 1, maximum: 20, default: 2, description: 'torusknot: turns around the axis' },
      q: { type: 'integer', minimum: 1, maximum: 20, default: 3, description: 'torusknot: turns through the hole' },
      capped: { type: 'boolean', default: true, description: 'cylinder / cone: close the ends' },
      normals: NORMALS, ...OUT, ascii: ASCII,
    },
  },
  examples: ['mesh.primitive shape=box size=2,1,0.5', 'mesh.primitive shape=icosphere radius=1 subdivisions=4 output=ball.glb', 'mesh.primitive shape=torusknot p=3 q=5 output=knot.stl'],
  async run(a) {
    const size = a.size ? (a.size.length === 1 ? [a.size[0], a.size[0], a.size[0]] : a.shape === 'plane' && a.size.length === 2 ? [a.size[0], 0, a.size[1]] : [a.size[0], a.size[1] ?? a.size[0], a.size[2] ?? a.size[0]]) : undefined;
    let geo = G.primitive(a.shape, { ...a, size });
    const m = G.measure(geo), t = G.topology(geo, 0);
    geo = withNormals(geo, a.normals);
    return { output: await saveGeo(geo, a, `${a.shape}.glb`, null, 'glb'), shape: a.shape, ...summary(geo), area: r(m.area), volume: t.watertight ? r(m.volume) : undefined, watertight: t.watertight };
  },
});

register({
  name: 'mesh.implicit',
  description: `Turn a formula into a surface: the mesh is where f(x, y, z) = 0, with f negative inside (a signed distance field works best). This is the modelling tool for organic and lattice shapes that are awkward as polygons: blends, shells, gyroids, twisted or repeated parts. The expression language is fixed and safe (no code is executed): ${EXPR_HELP}. The field is sampled on a grid of resolution cells along the longest side of bounds and meshed with marching tetrahedra, so details smaller than one cell are lost and the triangle count grows with resolution² — follow with mesh.simplify if needed. If the shape is cut by the bounds the result has open borders (reported as openEdges); enlarge bounds.`,
  schema: {
    properties: {
      expression: { type: 'string', description: 'Formula in x, y, z. Examples: "sphere(1)", "blend(sphere(0.6), move(box(1.6, 0.3, 0.3), 0, 0.4, 0), 0.2)", "intersect(box(2), gyroid(0.7, 0.4))", "x^2 + y^2 + z^2 - 1"' },
      bounds: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 6, description: 'Region to sample: one number s = cube from −s/2 to s/2; three = box sizes centred on the origin; six = minX, minY, minZ, maxX, maxY, maxZ. Default 2.5' },
      resolution: { type: 'integer', minimum: 8, maximum: 256, default: 64, description: 'Grid cells along the longest side. 64 is quick; 128–200 for fine detail (time and triangles rise steeply)' },
      level: { type: 'number', default: 0, description: 'Iso-value: mesh f = level instead of f = 0 (positive grows a distance field outward)' },
      normals: { ...NORMALS, default: 'smooth' }, ...OUT, ascii: ASCII,
    },
    required: ['expression'],
  },
  examples: ['mesh.implicit expression="sphere(1)" resolution=48', 'mesh.implicit expression="intersect(sphere(1.2), gyroid(0.8, 0.5))" bounds=2.6 resolution=96 output=lattice.glb', 'mesh.implicit expression="blend(sphere(0.7), move(sphere(0.5), 0.8, 0.3, 0), 0.3)" bounds=4,2.5,2.5'],
  async run(a, ctx) {
    const f = compileExpr(a.expression), b = a.bounds || [2.5];
    if (![1, 3, 6].includes(b.length)) throw new Error('bounds takes 1 number (cube size), 3 (box sizes) or 6 (minX, minY, minZ, maxX, maxY, maxZ)');
    const min = b.length === 6 ? b.slice(0, 3) : (b.length === 3 ? b : [b[0], b[0], b[0]]).map((s) => -s / 2), max = b.length === 6 ? b.slice(3) : (b.length === 3 ? b : [b[0], b[0], b[0]]).map((s) => s / 2);
    const ext = max.map((v, i) => v - min[i]); if (ext.some((v) => !(v > 0))) throw new Error('bounds must have positive size on every axis');
    const cell = Math.max(...ext) / a.resolution, n = ext.map((v) => Math.max(2, Math.ceil(v / cell))), step = ext.map((v, i) => v / n[i]);
    const sx = n[0] + 1, sy = n[1] + 1, sz = n[2] + 1, values = new Float32Array(sx * sy * sz); let lo = Infinity, hi = -Infinity, bad = 0, o = 0, border = false;
    for (let k = 0; k < sz; k++) {
      if (!(k & 7)) { ctx.progress(0.6 * k / sz, 'sampling the field'); await new Promise((res) => setTimeout(res)); }
      const z = min[2] + k * step[2];
      for (let j = 0; j < sy; j++) { const y = min[1] + j * step[1]; for (let i = 0; i < sx; i++) { let v = f(min[0] + i * step[0], y, z) - a.level; if (!Number.isFinite(v)) { bad++; v = v === -Infinity ? -1e30 : 1e30; } if (v === 0) v = 1e-12; if (v < lo) lo = v; if (v > hi) hi = v; if (v < 0 && (i === 0 || j === 0 || k === 0 || i === sx - 1 || j === sy - 1 || k === sz - 1)) border = true; values[o++] = v; } }
    }
    if (!(lo < 0 && hi > 0)) throw new Error(`the surface f = ${a.level} does not pass through the sampled region: f ranges from ${r(lo + a.level, 4)} to ${r(hi + a.level, 4)} there (${lo >= 0 ? 'everything is outside — the shape is smaller than a grid cell, elsewhere, or the sign is flipped (inside must be negative)' : 'everything is inside — enlarge bounds'}).`);
    let geo = G.isosurface(values, n[0], n[1], n[2], min, step, (p) => ctx.progress(0.6 + 0.35 * p, 'meshing'));
    if (!G.nt(geo)) throw new Error('meshing produced no triangles');
    const t = G.topology(geo, 0), m = G.measure(geo);
    geo = withNormals(geo, a.normals);
    return { output: await saveGeo(geo, a, 'implicit.glb', null, 'glb'), ...summary(geo), grid: n, cellSize: r3(step, 4), area: r(m.area), volume: t.watertight ? r(Math.abs(m.volume)) : undefined, watertight: t.watertight, openEdges: t.boundaryEdges || undefined,
      warning: [border && 'the shape reaches the edge of bounds and was cut open there — enlarge bounds for a closed surface', bad && `${bad} samples were not finite numbers (division by zero, sqrt/log of a negative?) and were treated as far outside`].filter(Boolean).join('; ') || undefined };
  },
});

const OUTLINE = {
  points: { type: ['string', 'array'], description: 'Outline as "x,y x,y x,y …" (at least 3 points; it closes itself). ";" starts another loop: a loop inside another is a hole. Also accepts [[x,y],…]' },
  path: { type: 'string', description: 'Outline as SVG path data, e.g. "M0 0 L2 0 L2 1 Q1 2 0 1 Z" (curves are flattened; y points up here, unlike in an SVG file)' },
  curveSegments: { type: 'integer', minimum: 2, maximum: 128, default: 16, description: 'Straight pieces per curve when flattening path / SVG curves' },
};
async function outlineOf(a, allowFile) {
  const given = [a.points !== undefined, a.path !== undefined, allowFile && a.input !== undefined].filter(Boolean).length;
  if (given !== 1) throw new Error(`give exactly one of: points, path${allowFile ? ', input (an .svg file or an image)' : ''}`);
  if (a.points !== undefined) return { loops: tidyLoops(parsePoints(a.points)), source: 'points' };
  if (a.path !== undefined) return { loops: parsePath(a.path, a.curveSegments), source: 'path' };
  const st = vfs.stat(a.input);
  if (/svg/.test(st.mime) || vfs.extOf(a.input) === 'svg') { const s = parseSvg(vfs.text(a.input), a.curveSegments); if (!s.loops.length) throw new Error(`"${a.input}" has no filled shapes this tool reads (path, polygon, rect, circle, ellipse)`); return { loops: s.loops, source: 'svg', svg: s.counts, note: s.transforms ? `${s.transforms} element(s) carry a transform attribute, which is ignored — flatten transforms in the SVG for exact placement` : undefined }; }
  if (/^image\//.test(st.mime)) {
    const img = await decode(a.input, { maxSide: a.maxSide || 512 }), n = img.width * img.height, v = new Float32Array(n); let alpha = false;
    for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] < 250) { alpha = true; break; }
    for (let i = 0; i < n; i++) { const d = img.data, l = alpha ? d[i * 4 + 3] / 255 : 1 - (0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]) / 255; v[i] = a.invert ? 1 - l : l; }
    const loops = G.contours(v, img.width, img.height, a.threshold ?? 0.5).map((l) => l.map(([x, y]) => [x, img.height - y]));
    if (!loops.length) throw new Error(`no outline found in "${a.input}" at threshold ${a.threshold ?? 0.5} (${alpha ? 'using its alpha channel' : 'dark pixels count as the shape'}); try invert=true or another threshold`);
    return { loops, source: alpha ? 'image alpha' : 'image darkness', pixels: [img.width, img.height], traced: true };
  }
  throw new Error(`"${a.input}" (${st.mime}) is neither an SVG nor an image`);
}

register({
  name: 'mesh.extrude',
  description: 'Make a solid by pushing a flat outline through space. The outline lies in the XY plane and is extruded along +Z by height; it can come from a point list, SVG path data, an .svg file (its filled shapes) or an image (its silhouette: the alpha channel, or dark pixels on a light background). Loops inside loops become holes (even-odd rule), so letters, gears, brackets and logos work. twist turns the top relative to the bottom, scaleTop tapers it. width rescales the outline to that size along X (handy for SVG and images, whose units are pixels). The result is always a watertight solid. For lathe shapes use mesh.revolve; for text use mesh.text.',
  schema: {
    properties: {
      ...OUTLINE,
      input: { type: 'string', description: 'VFS path of an .svg file or an image (png, jpg, webp …) to take the outline from' },
      height: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Extrusion length along Z' },
      width: { type: 'number', exclusiveMinimum: 0, description: 'Rescale the outline so it is this wide along X (keeps proportions). Default: use its own units' },
      twist: { type: 'number', default: 0, description: 'Degrees the top is rotated relative to the bottom' },
      scaleTop: { type: 'number', minimum: 0, default: 1, description: 'Scale of the top outline (0 = come to a point, 1 = straight walls)' },
      divisions: { type: 'integer', minimum: 0, maximum: 512, description: 'Extra slices along the height (default: enough for the twist, else 0)' },
      center: { type: 'boolean', default: false, description: 'true: centre the solid on the origin (in X, Y and Z). false: keep the outline where it is, base at z = 0' },
      fillRule: { type: 'string', enum: ['EvenOdd', 'NonZero', 'Positive', 'Negative'], default: 'EvenOdd', description: 'How overlapping loops decide inside vs outside. EvenOdd makes nested loops holes regardless of direction' },
      simplify: { type: 'number', minimum: 0, description: 'Remove outline points closer than this to a straight line, in outline units before width scaling (default: 0.4 for traced images, else 0)' },
      threshold: { type: 'number', minimum: 0, maximum: 1, default: 0.5, description: 'image: coverage level that counts as inside' },
      invert: { type: 'boolean', default: false, description: 'image: extrude the light / transparent part instead' },
      maxSide: { type: 'integer', minimum: 16, maximum: 2048, default: 512, description: 'image: downscale so its longer side is at most this before tracing' },
      normals: NORMALS, ...OUT, ascii: ASCII,
    },
  },
  examples: ['mesh.extrude points="0,0 4,0 4,1 1,1 1,3 0,3" height=0.5', 'mesh.extrude path="M0 0 H3 V2 H0 Z M1 0.5 H2 V1.5 H1 Z" height=1 twist=45 output=frame.glb', 'mesh.extrude input=logo.svg height=4 width=60 center=true output=logo.stl'],
  async run(a) {
    const src = await outlineOf(a, true), simp = a.simplify ?? (src.traced ? 0.4 : 0);
    const cs = await crossSection(src.loops, a.fillRule, simp);
    try {
      const bx = cs.bounds(), w = bx.max[0] - bx.min[0], k = a.width ? a.width / w : 1, div = a.divisions ?? (a.twist ? Math.max(1, Math.ceil(Math.abs(a.twist) / 6)) : 0);
      let cs2 = k !== 1 ? cs.scale(k) : cs;
      if (a.center) { const b2 = cs2.bounds(), t = cs2.translate([-(b2.min[0] + b2.max[0]) / 2, -(b2.min[1] + b2.max[1]) / 2]); if (cs2 !== cs) cs2.delete(); cs2 = t; }
      const man = cs2.extrude(a.height, div, a.twist, [a.scaleTop, a.scaleTop], a.center); if (cs2 !== cs) cs2.delete();
      let geo = fromManifold(man); const volume = man.volume(), area2d = cs.area() * k * k; man.delete();
      if (!G.nt(geo)) throw new Error('the extrusion is empty');
      geo = withNormals(geo, a.normals);
      return { output: await saveGeo(geo, a, a.input || 'extrude.glb', a.input ? 'extruded' : null, 'glb'), ...summary(geo), source: src.source, loops: src.loops.length, outlineArea: r(area2d), volume: r(volume), watertight: true, svg: src.svg, pixels: src.pixels, note: src.note };
    } finally { cs.delete(); }
  },
});

register({
  name: 'mesh.revolve',
  description: 'Make a solid of revolution (lathe): a 2D profile is spun around the vertical Y axis. The profile is drawn in a half-plane where x is the distance from the axis (x ≥ 0) and y is the height — the cross-section of a vase, wheel, knob, bowl or bottle. Points on the axis (x = 0) close the solid there; a profile that stays away from the axis makes a ring. degrees under 360 makes a wedge with flat end caps. The result is watertight.',
  schema: {
    properties: {
      ...OUTLINE,
      segments: { type: 'integer', minimum: 3, maximum: 512, default: 64, description: 'Steps around the full circle' },
      degrees: { type: 'number', exclusiveMinimum: 0, maximum: 360, default: 360, description: 'Sweep angle' },
      normals: NORMALS, ...OUT, ascii: ASCII,
    },
  },
  examples: ['mesh.revolve points="0,0 1,0 1.2,0.4 0.5,1.6 0.7,2 0,2" output=vase.glb', 'mesh.revolve points="1,-0.2 1.4,-0.2 1.4,0.2 1,0.2" degrees=270 segments=96'],
  async run(a) {
    const src = await outlineOf(a, false);
    if (src.loops.some((l) => l.some((p) => p[0] < -1e-9))) throw new Error('the profile must stay on the side x ≥ 0 (x is the distance from the rotation axis); shift it right or mirror it');
    const cs = await crossSection(src.loops, 'EvenOdd', 0);
    try {
      const man = cs.revolve(a.segments, a.degrees); let geo = fromManifold(man); const volume = man.volume(); man.delete();
      if (!G.nt(geo)) throw new Error('the revolution is empty (does the profile enclose any area?)');
      G.applyMatrix(geo, Z_TO_Y); geo = withNormals(geo, a.normals);
      return { output: await saveGeo(geo, a, 'revolve.glb', null, 'glb'), ...summary(geo), profileArea: r(cs.area()), volume: r(volume), watertight: true };
    } finally { cs.delete(); }
  },
});

register({
  name: 'mesh.text',
  description: 'Make solid 3D lettering: the text is drawn with a browser font, traced, and extruded along +Z (letters read left to right along X, upright along Y, counters such as the hole in "o" stay open). size is the font size in model units (roughly the height of a capital plus descender room), depth the thickness. Fonts are whatever the browser has: a generic family (sans-serif, serif, monospace) always works; a named font only if installed. Outlines are traced from a bitmap at detail pixels per em, so curves are polylines — raise detail for large lettering. Use \\n for line breaks.',
  schema: {
    properties: {
      text: { type: 'string', minLength: 1, maxLength: 400, description: 'The text (any script the font covers)' },
      size: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Font size in model units' },
      depth: { type: 'number', exclusiveMinimum: 0, default: 0.2, description: 'Extrusion thickness along Z' },
      font: { type: 'string', default: 'sans-serif', description: 'CSS font family, e.g. sans-serif, serif, monospace, Georgia' },
      bold: { type: 'boolean', default: true, description: 'Bold weight (sturdier for printing)' },
      italic: { type: 'boolean', default: false, description: 'Italic style' },
      detail: { type: 'integer', minimum: 32, maximum: 512, default: 160, description: 'Tracing resolution in pixels per em' },
      center: { type: 'boolean', default: true, description: 'Centre the lettering on the origin' },
      normals: NORMALS, ...OUT, ascii: ASCII,
    },
    required: ['text'],
  },
  examples: ['mesh.text text=μορφή size=2 depth=0.4 output=name.glb', 'mesh.text text="PART 7" font=monospace depth=0.1 output=label.stl'],
  async run(a) {
    const mask = textMask(a.text.replace(/\\n/g, '\n'), { font: a.font, bold: a.bold, italic: a.italic, px: a.detail });
    const loops = G.contours(mask.values, mask.w, mask.h, 0.5).map((l) => l.map(([x, y]) => [x, mask.h - y]));
    if (!loops.length) throw new Error('the text rendered as nothing (only spaces, or the font has no glyphs for it)');
    const cs = await crossSection(loops, 'EvenOdd', 0.35);
    try {
      const k = a.size / mask.px; let c2 = cs.scale(k);
      if (a.center) { const b = c2.bounds(), t = c2.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2]); c2.delete(); c2 = t; }
      const man = c2.extrude(a.depth, 0, 0, [1, 1], a.center); c2.delete(); let geo = fromManifold(man); const volume = man.volume(); man.delete();
      geo = withNormals(geo, a.normals);
      return { output: await saveGeo(geo, a, 'text.glb', null, 'glb'), text: a.text, ...summary(geo), outlines: loops.length, volume: r(volume), watertight: true };
    } finally { cs.delete(); }
  },
});

register({
  name: 'mesh.heightmap',
  description: 'Turn an image into terrain or a relief: each pixel becomes a height, bright = high (or use the alpha channel). The surface spans width along X and the matching depth along Z, with heights from 0 to height along Y. base > 0 adds walls and a flat bottom that far below the lowest point, making a watertight solid ready for printing (a lithophane or relief plate); base = 0 leaves an open sheet (terrain for rendering). The image is reduced to at most maxSide pixels on its longer edge — the triangle count is about 2 × width × height in pixels.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the image (png, jpg, webp, …); 16-bit sources are read as 8-bit' },
      width: { type: 'number', exclusiveMinimum: 0, default: 10, description: 'Size along X in model units (Z follows the image aspect ratio)' },
      height: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Height of the brightest pixel above the darkest' },
      base: { type: 'number', minimum: 0, default: 0, description: 'Thickness of solid material under the lowest point. 0 = open surface, no walls' },
      maxSide: { type: 'integer', minimum: 2, maximum: 1024, default: 256, description: 'Longest image side in samples after downscaling' },
      channel: { type: 'string', enum: ['luma', 'alpha', 'red', 'green', 'blue'], default: 'luma', description: 'Which channel is the height' },
      invert: { type: 'boolean', default: false, description: 'Dark = high (lithophanes: thick where the picture is dark)' },
      normals: { ...NORMALS, default: 'smooth' }, ...OUT, ascii: ASCII,
    },
    required: ['input'],
  },
  examples: ['mesh.heightmap input=dem.png width=100 height=12', 'mesh.heightmap input=portrait.jpg width=80 height=2.4 base=0.6 invert=true maxSide=320 output=litho.stl'],
  async run(a) {
    const st = vfs.stat(a.input); if (!/^image\//.test(st.mime)) throw new Error(`"${a.input}" is ${st.mime}, not an image`);
    const img = await decode(a.input, { maxSide: a.maxSide }), w = img.width, h = img.height; if (w < 2 || h < 2) throw new Error('the image must be at least 2 × 2 pixels');
    const v = new Float32Array(w * h), d = img.data, ch = { red: 0, green: 1, blue: 2, alpha: 3 }[a.channel]; let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < w * h; i++) { let x = ch === undefined ? (0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]) / 255 : d[i * 4 + ch] / 255; if (a.invert) x = 1 - x; v[i] = x * a.height; if (v[i] < lo) lo = v[i]; if (v[i] > hi) hi = v[i]; }
    let geo = G.heightfield(v, w, h, a.width, a.width * (h - 1) / (w - 1), a.base > 0 ? lo - a.base : null);
    const t = a.base > 0 ? G.topology(geo, 0) : null, m = G.measure(geo);
    geo = withNormals(geo, a.normals);
    return { output: await saveGeo(geo, a, a.input, 'relief', 'glb'), ...summary(geo), samples: [w, h], heightRange: [r(lo, 4), r(hi, 4)], solid: a.base > 0, watertight: t ? t.watertight : false, volume: t?.watertight ? r(Math.abs(m.volume)) : undefined, note: hi - lo < 1e-9 ? 'the image is a single flat value, so the surface is a plane' : undefined };
  },
});

const V3 = (d) => ({ type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 3, description: d });
register({
  name: 'mesh.transform',
  description: 'Move, rotate, scale, mirror or re-orient a model and bake the result into its vertices. Steps run in this fixed order: upAxis conversion, center / ground, fit, scale, rotate (degrees about X, then Y, then Z), translate, and finally matrix if given. center moves the bounding-box centre to the origin; ground rests the model on the plane y = 0; fit scales uniformly so the longest side equals the given length. Mirroring keeps faces pointing outward. Works on the merged geometry of the file (for glTF, materials and animation are not carried — see mesh.convert).',
  schema: {
    properties: {
      input: IN, ...OUT, ascii: ASCII,
      translate: V3('[x, y, z] offset, applied last'),
      rotate: V3('[x, y, z] rotation in degrees about each axis, applied X then Y then Z'),
      scale: V3('Uniform factor (one number) or [x, y, z] factors'),
      mirror: { type: 'string', enum: ['x', 'y', 'z'], description: 'Mirror across the plane perpendicular to this axis' },
      center: { type: 'boolean', default: false, description: 'Move the centre of the bounding box to the origin' },
      ground: { type: 'boolean', default: false, description: 'Lift or lower the model so its lowest point is at y = 0' },
      fit: { type: 'number', exclusiveMinimum: 0, description: 'Scale uniformly so the longest bounding-box side has this length' },
      upAxis: { type: 'string', enum: ['keep', 'z-to-y', 'y-to-z'], default: 'keep', description: 'z-to-y: the model was authored Z-up, turn it Y-up. y-to-z: the reverse' },
      matrix: { type: 'array', items: { type: 'number' }, minItems: 16, maxItems: 16, description: '4×4 matrix, 16 numbers in column-major order (glTF style), applied after everything else' },
    },
    required: ['input'],
  },
  examples: ['mesh.transform input=part.stl upAxis=z-to-y center=true ground=true', 'mesh.transform input=a.glb rotate=0,90,0 scale=2 translate=0,0,-3', 'mesh.transform input=scan.ply fit=1 center=true output=unit.ply'],
  async run(a) {
    const { geo } = await loadGeo(a.input), before = G.bbox(geo), v3 = (v, name, fill) => { if (v === undefined) return null; if (v.length === 1 && fill) return [v[0], v[0], v[0]]; if (v.length !== 3) throw new Error(`${name} needs 3 numbers [x, y, z]${fill ? ' (or 1 for a uniform value)' : ''}`); return v; };
    const tr = v3(a.translate, 'translate'), ro = v3(a.rotate, 'rotate'), sc = v3(a.scale, 'scale', true);
    if (sc && sc.some((x) => x === 0)) throw new Error('scale factors must not be 0');
    if (a.upAxis !== 'keep') G.applyMatrix(geo, a.upAxis === 'z-to-y' ? Z_TO_Y : Y_TO_Z);
    if (a.center) { const c = G.bbox(geo).center; G.applyMatrix(geo, G.m4.translate(-c[0], -c[1], -c[2])); }
    if (a.ground) G.applyMatrix(geo, G.m4.translate(0, -G.bbox(geo).min[1], 0));
    if (a.fit) { const b = G.bbox(geo), k = a.fit / (Math.max(...b.size) || 1), piv = a.ground ? [b.center[0], 0, b.center[2]] : b.center; G.applyMatrix(geo, G.m4.mul(G.m4.translate(...piv), G.m4.mul(G.m4.scale(k, k, k), G.m4.translate(-piv[0], -piv[1], -piv[2])))); }
    if (sc) G.applyMatrix(geo, G.m4.scale(...sc));
    if (a.mirror) G.applyMatrix(geo, G.m4.scale(a.mirror === 'x' ? -1 : 1, a.mirror === 'y' ? -1 : 1, a.mirror === 'z' ? -1 : 1));
    if (ro) { if (ro[0]) G.applyMatrix(geo, G.m4.rotate(ro[0], 1, 0, 0)); if (ro[1]) G.applyMatrix(geo, G.m4.rotate(ro[1], 0, 1, 0)); if (ro[2]) G.applyMatrix(geo, G.m4.rotate(ro[2], 0, 0, 1)); }
    if (tr) G.applyMatrix(geo, G.m4.translate(...tr));
    if (a.matrix) { if (a.matrix.some((x) => !Number.isFinite(x))) throw new Error('matrix must be 16 finite numbers'); G.applyMatrix(geo, a.matrix); }
    return { output: await saveGeo(geo, a, a.input, 'moved'), ...summary(geo), before: { min: r3(before.min), max: r3(before.max), size: r3(before.size) } };
  },
});

register({
  name: 'mesh.merge',
  description: 'Put several models into one file as they are, without cutting anything: the triangles are simply concatenated (overlapping parts stay overlapping, so the result of two intersecting solids is not a clean solid — use mesh.boolean op=union for that). An attribute (normals, uv, colours) is kept only if every input has it. offset shifts each successive input by that vector, which lines parts up in a row for a quick overview.',
  schema: {
    properties: {
      inputs: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 200, description: 'VFS paths of the models, in order' },
      offset: V3('[x, y, z] added once per input (2nd input shifted once, 3rd twice, …). Default: no shift'),
      ...OUT, ascii: ASCII,
    },
    required: ['inputs'],
  },
  examples: ['mesh.merge inputs=body.glb,lid.glb output=box.glb', 'mesh.merge inputs=a.stl,b.stl,c.stl offset=30,0,0 output=row.stl'],
  async run(a) {
    if (a.offset && a.offset.length !== 3) throw new Error('offset needs 3 numbers [x, y, z]');
    const parts = []; for (const [i, p] of a.inputs.entries()) { const { geo } = await loadGeo(p); if (a.offset && i) G.applyMatrix(geo, G.m4.translate(a.offset[0] * i, a.offset[1] * i, a.offset[2] * i)); parts.push(geo); }
    const geo = G.merge(parts), lost = ['nrm', 'uv', 'col'].filter((k) => !geo[k] && parts.some((p) => p[k]));
    return { output: await saveGeo(geo, a, a.inputs, 'merged'), inputs: a.inputs.length, ...summary(geo), dropped: lost.length ? lost.map((k) => ({ nrm: 'normals', uv: 'uv', col: 'vertex colours' })[k]) : undefined };
  },
});

register({
  name: 'mesh.boolean',
  description: 'Combine solids exactly (constructive solid geometry): union joins them into one skin, difference cuts every later input out of the first, intersection keeps only the space they all share. The result is a clean watertight solid with new edges where the surfaces crossed. Every input must itself be a closed, consistently oriented solid — if one is not, the error names it; check with mesh.validate and fix with mesh.repair. Only positions are kept (normals are rebuilt; uv and colours are dropped). Computed by the Manifold library (WASM, fetched on first use).',
  schema: {
    properties: {
      inputs: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 64, description: 'VFS paths of the solids. For difference the order matters: first − second − third …' },
      op: { type: 'string', enum: ['union', 'difference', 'intersection'], default: 'union', description: 'The operation' },
      normals: NORMALS, ...OUT, ascii: ASCII,
    },
    required: ['inputs'],
  },
  examples: ['mesh.boolean inputs=block.glb,hole.glb op=difference output=drilled.glb', 'mesh.boolean inputs=a.stl,b.stl,c.stl op=union'],
  async run(a, ctx) {
    const m = await manifold(), mans = [];
    try {
      for (const [i, p] of a.inputs.entries()) { ctx.progress(0.5 * i / a.inputs.length, `reading ${p}`); const { geo } = await loadGeo(p, { triangles: true }); mans.push(await toManifold(geo, `"${p}"`)); }
      const vols = mans.map((x) => x.volume());
      ctx.progress(0.6, a.op);
      const res = m.Manifold[a.op](mans);
      try {
        if (res.isEmpty()) throw new Error(`the ${a.op} is empty: ${a.op === 'intersection' ? 'the solids do not overlap' : a.op === 'difference' ? 'the first solid lies entirely inside the others' : 'the inputs are empty'}`);
        let geo = fromManifold(res); const volume = res.volume(), genus = res.genus();
        geo = withNormals(geo, a.normals);
        return { output: await saveGeo(geo, a, a.inputs, a.op, 'glb'), op: a.op, ...summary(geo), volume: r(volume), inputVolumes: vols.map((v) => r(v)), genus, watertight: true };
      } finally { res.delete(); }
    } finally { for (const x of mans) x.delete(); }
  },
});

register({
  name: 'mesh.hull',
  description: 'Compute the convex hull: the tightest convex solid containing every vertex of the input(s), like shrink-wrap pulled taut. Useful as a collision proxy, to close a rough scan into a solid, to measure the convex volume, or to bridge several parts. Accepts meshes and point clouds; the result is always a watertight triangle mesh with few faces.',
  schema: {
    properties: { inputs: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'VFS paths; the hull wraps all of them together' }, normals: { ...NORMALS, default: 'flat' }, ...OUT, ascii: ASCII },
    required: ['inputs'],
  },
  examples: ['mesh.hull inputs=scan.ply output=proxy.glb', 'mesh.hull inputs=a.glb,b.glb'],
  async run(a) {
    const m = await manifold(), pts = []; let count = 0;
    for (const p of a.inputs) { const { geo } = await loadGeo(p), { ids } = G.positionIds(geo.pos); for (let i = 0; i < ids.length; i++) if (ids[i] === i) pts.push([geo.pos[i * 3], geo.pos[i * 3 + 1], geo.pos[i * 3 + 2]]); count += G.nv(geo); }
    if (pts.length < 4) throw new Error(`a hull needs at least 4 distinct points; found ${pts.length}`);
    const res = m.Manifold.hull(pts);
    try {
      if (res.isEmpty()) throw new Error('the points are coplanar (or collinear), so they enclose no volume');
      let geo = fromManifold(res); const volume = res.volume(); geo = withNormals(geo, a.normals);
      return { output: await saveGeo(geo, a, a.inputs, 'hull', 'glb'), inputVertices: count, ...summary(geo), volume: r(volume), watertight: true };
    } finally { res.delete(); }
  },
});

register({
  name: 'mesh.subdivide',
  description: 'Add triangles by splitting each one into four, iterations times (so the count multiplies by 4 each pass). mode=midpoint keeps the shape exactly and just adds resolution (do this before displacing, smoothing or bending a coarse model); mode=loop also moves the vertices by Loop\'s subdivision rules, rounding the model toward a smooth limit surface (a cube becomes a pebble) — it welds seams first, so uv and colours are dropped in that mode. Refuses to exceed 8 million triangles.',
  schema: {
    properties: { input: IN, iterations: { type: 'integer', minimum: 1, maximum: 8, default: 1, description: 'Passes; each multiplies the triangle count by 4' }, mode: { type: 'string', enum: ['midpoint', 'loop'], default: 'midpoint', description: 'midpoint = same shape, more triangles; loop = smooth rounding' }, normals: NORMALS, ...OUT, ascii: ASCII },
    required: ['input'],
  },
  examples: ['mesh.subdivide input=box.glb iterations=3 mode=loop', 'mesh.subdivide input=terrain.obj iterations=1'],
  async run(a) {
    let { geo } = await loadGeo(a.input, { triangles: true }); const before = G.nt(geo), final = before * 4 ** a.iterations;
    if (final > MAX_TRIANGLES) throw new Error(`${a.iterations} iteration(s) would make ${final} triangles (from ${before}); the limit is ${MAX_TRIANGLES} — use fewer iterations`);
    const hadN = !!geo.nrm; for (let i = 0; i < a.iterations; i++) geo = G.subdivide(geo, a.mode);
    geo = hadN || a.mode === 'loop' ? withNormals(geo, a.normals) : geo;
    return { output: await saveGeo(geo, a, a.input, 'subdivided'), mode: a.mode, iterations: a.iterations, trianglesBefore: before, ...summary(geo) };
  },
});

register({
  name: 'mesh.smooth',
  description: 'Relax the surface to remove noise and stair-steps (scans, marching-cubes output, heightmaps) without changing the triangle count. method=taubin alternates a shrinking and an inflating pass so the model keeps its size; method=laplacian is stronger but shrinks the model a little every pass. strength (0–1) is how far each vertex moves toward the average of its neighbours per pass. Open borders stay where they are unless pinBoundary=false. Returns how far vertices moved and the volume change.',
  schema: {
    properties: {
      input: IN, iterations: { type: 'integer', minimum: 1, maximum: 500, default: 10, description: 'Passes' }, strength: { type: 'number', exclusiveMinimum: 0, maximum: 1, default: 0.5, description: 'Step per pass (λ)' },
      method: { type: 'string', enum: ['taubin', 'laplacian'], default: 'taubin', description: 'taubin = volume-preserving; laplacian = plain averaging (shrinks)' },
      pinBoundary: { type: 'boolean', default: true, description: 'Keep vertices on open borders fixed' }, normals: NORMALS, ...OUT, ascii: ASCII,
    },
    required: ['input'],
  },
  examples: ['mesh.smooth input=scan.ply iterations=20', 'mesh.smooth input=implicit.glb method=laplacian iterations=3 strength=0.3'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }), v0 = G.measure(geo).volume, hadN = !!geo.nrm;
    let out = G.smooth(geo, a.iterations, a.strength, a.method, a.pinBoundary); let max = 0, sum = 0; const n = G.nv(geo);
    for (let i = 0; i < n; i++) { const d = Math.hypot(out.pos[i * 3] - geo.pos[i * 3], out.pos[i * 3 + 1] - geo.pos[i * 3 + 1], out.pos[i * 3 + 2] - geo.pos[i * 3 + 2]); if (d > max) max = d; sum += d; }
    const v1 = G.measure(out).volume; if (hadN) out = withNormals(out, a.normals === 'none' ? 'smooth' : a.normals);
    return { output: await saveGeo(out, a, a.input, 'smooth'), method: a.method, iterations: a.iterations, ...summary(out), maxDisplacement: r(max, 4), meanDisplacement: r(sum / n, 4), volumeChangePercent: Math.abs(v0) > 0 ? r((v1 / v0 - 1) * 100, 4) : null };
  },
});

register({
  name: 'mesh.weld',
  description: 'Merge vertices that sit at the same place so triangles share them: this is what turns the "triangle soup" of an STL or an unindexed export into a connected surface, shrinks files, and is required before smoothing, subdividing or simplifying properly. tolerance widens "same place" to close hairline cracks. With attributes=true vertices are only merged when their normal, uv and colour also match (texture seams and hard edges survive); with attributes=false they merge by position alone and those attributes are dropped. Triangles that collapse are removed.',
  schema: { properties: { input: IN, tolerance: TOL, attributes: { type: 'boolean', default: true, description: 'true = keep normals/uv/colours and respect seams; false = position only (maximal merging)' }, ...OUT, ascii: ASCII }, required: ['input'] },
  examples: ['mesh.weld input=part.stl', 'mesh.weld input=scan.obj tolerance=0.0001 attributes=false'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }), w = G.weld(geo, a.tolerance, a.attributes);
    if (!G.nt(w.geo)) throw new Error(`with tolerance ${a.tolerance} every triangle collapsed — the tolerance is larger than the model's features (model diagonal: ${r(G.bbox(geo).diagonal, 4)})`);
    return { output: await saveGeo(w.geo, a, a.input, 'welded'), verticesBefore: G.nv(geo), ...summary(w.geo), merged: w.merged, trianglesRemoved: w.degenerate, tolerance: a.tolerance };
  },
});

register({
  name: 'mesh.normals',
  description: 'Compute, replace, flip or remove vertex normals (they control shading, not shape). mode=smooth averages across all triangles meeting at a point (round objects); flat gives every triangle its own normal, i.e. faceted, and unshares vertices; auto is smooth except across edges sharper than creaseAngle, which stay crisp (best default for mechanical parts); remove strips them (smallest file; viewers then shade flat). flip=true reverses the facing of every triangle and its normal — the fix for a model that renders inside-out.',
  schema: {
    properties: { input: IN, mode: { type: 'string', enum: ['auto', 'smooth', 'flat', 'remove', 'keep'], default: 'auto', description: 'How to build normals; keep = leave them (use with flip)' }, creaseAngle: { type: 'number', minimum: 0, maximum: 180, default: 40, description: 'auto: edges whose faces differ by more than this many degrees stay sharp' }, flip: { type: 'boolean', default: false, description: 'Reverse triangle winding and normals (turn the surface inside out)' }, ...OUT, ascii: ASCII },
    required: ['input'],
  },
  examples: ['mesh.normals input=part.obj mode=auto creaseAngle=30', 'mesh.normals input=inside-out.glb mode=keep flip=true'],
  async run(a) {
    let { geo } = await loadGeo(a.input, { triangles: true }); const before = G.nv(geo);
    if (a.flip) G.flip(geo);
    if (a.mode === 'remove') delete geo.nrm; else if (a.mode !== 'keep') geo = G.computeNormals(geo, a.mode, a.creaseAngle);
    const fmt = outFormat(a, a.input);
    return { output: await saveGeo(geo, a, a.input, 'normals'), mode: a.mode, flipped: a.flip, verticesBefore: before, ...summary(geo), hasNormals: !!geo.nrm, note: ['stl', 'off'].includes(fmt) && geo.nrm ? `${fmt} cannot store vertex normals, so they are not in the file — write glb, obj or ply to keep them` : undefined };
  },
});

register({
  name: 'mesh.simplify',
  description: 'Reduce the triangle count while keeping the shape (edge-collapse decimation with a quadric error metric, from meshoptimizer). Give ratio (fraction of triangles to keep) or triangles (target count). error caps how far the surface may drift, as a fraction of the model size (0.01 = 1 %): the simplifier stops early when it cannot go lower within that budget, so the result may have more triangles than asked — raise error to force it. lockBorder keeps open edges untouched (needed when tiles must still fit together). aggressive ignores topology and can merge separate parts (use for distant LODs). Normals, uv and colours are kept. Returns the count achieved and the actual error in model units.',
  schema: {
    properties: {
      input: IN,
      ratio: { type: 'number', exclusiveMinimum: 0, maximum: 1, description: 'Fraction of triangles to keep, e.g. 0.25 (default 0.5 if neither ratio nor triangles is given)' },
      triangles: { type: 'integer', minimum: 1, description: 'Target triangle count (alternative to ratio)' },
      error: { type: 'number', minimum: 0, maximum: 1, default: 0.01, description: 'Largest allowed deviation as a fraction of the model extent. 1 = no limit' },
      lockBorder: { type: 'boolean', default: false, description: 'Do not move or remove vertices on open borders' },
      aggressive: { type: 'boolean', default: false, description: 'Topology-free simplification: reaches very low counts, may close holes and merge parts' },
      ...OUT, ascii: ASCII,
    },
    required: ['input'],
  },
  examples: ['mesh.simplify input=scan.ply ratio=0.1', 'mesh.simplify input=statue.glb triangles=5000 error=0.05 output=statue.low.glb'],
  async run(a) {
    if (a.ratio !== undefined && a.triangles !== undefined) throw new Error('give ratio or triangles, not both');
    const { geo } = await loadGeo(a.input, { triangles: true }), S = await meshoptSimplifier(), before = G.nt(geo);
    const target = Math.max(1, Math.min(before, a.triangles ?? Math.round(before * (a.ratio ?? 0.5)))) * 3;
    const [idx, err] = a.aggressive ? S.simplifySloppy(geo.idx, geo.pos, 3, null, target, a.error) : S.simplify(geo.idx, geo.pos, 3, target, a.error, a.lockBorder ? ['LockBorder'] : []);
    if (!idx.length) throw new Error('simplification removed every triangle — raise ratio/triangles or lower error');
    const out = G.compact({ ...geo, idx: Uint32Array.from(idx) }), scale = S.getScale(geo.pos, 3), after = G.nt(out);
    return { output: await saveGeo(out, a, a.input, 'simplified'), trianglesBefore: before, target: target / 3, ...summary(out), kept: r(after / before, 4), error: r(err, 4), errorInUnits: r(err * scale, 4),
      note: after > target / 3 * 1.05 ? `stopped at ${after} triangles: going lower would exceed error=${a.error} — raise error (up to 1)${a.aggressive ? '' : ' or set aggressive=true'}` : undefined };
  },
});

register({
  name: 'mesh.split',
  description: 'Separate a mesh into its connected pieces and write each as its own file, largest first (pieces are found through shared vertex positions). Use it to pull one part out of an assembly, to drop scan debris, or to inspect what a file is made of. At most `limit` files are written; pieces smaller than minTriangles are counted but skipped. Returns the triangle count and bounding box of every piece written.',
  schema: {
    properties: { input: IN, limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, description: 'Maximum number of files to write (largest pieces first)' }, minTriangles: { type: 'integer', minimum: 1, default: 1, description: 'Skip pieces with fewer triangles' }, format: OUT.format, ascii: ASCII, prefix: { type: 'string', description: 'Output name prefix (default: <input stem>.part) → prefix-1.ext, prefix-2.ext, …' } },
    required: ['input'],
  },
  examples: ['mesh.split input=assembly.stl', 'mesh.split input=scan.ply minTriangles=100 limit=5 format=glb'],
  async run(a) {
    const { geo, format } = await loadGeo(a.input, { triangles: true }), parts = G.components(geo), big = parts.filter((p) => G.nt(p) >= a.minTriangles), fmt = a.format || (FORMATS.includes(format) ? format : 'glb'), prefix = a.prefix || `${vfs.stemOf(a.input)}.part`, outputs = [], pieces = [];
    for (const [i, p] of big.slice(0, a.limit).entries()) { const path = vfs.unique(`${prefix}-${i + 1}`, fmt), e = await encodeGeo(p, fmt, a, vfs.stemOf(path)); outputs.push(await vfs.write(path, e.bytes, { mime: e.mime, meta: { vertices: G.nv(p), triangles: G.nt(p) } })); pieces.push({ path, ...summary(p) }); }
    return { outputs, components: parts.length, written: outputs.length, skippedSmall: parts.length - big.length, notWritten: Math.max(0, big.length - a.limit) || undefined, pieces };
  },
});

register({
  name: 'mesh.sample',
  description: 'Scatter points evenly over the surface of a mesh (probability proportional to triangle area) and write them as a point cloud with the surface normal at each point, plus colour if the mesh has vertex colours. Deterministic for a given seed. Use it to make a point cloud from a model, to feed point-based tools, or to compare two shapes by their samples. Output defaults to PLY; xyz, glb and drc also store points.',
  schema: { properties: { input: IN, count: { type: 'integer', minimum: 1, maximum: 5000000, default: 10000, description: 'Number of points' }, seed: { type: 'integer', default: 1, description: 'Random seed' }, ...OUT, ascii: ASCII }, required: ['input'] },
  examples: ['mesh.sample input=statue.glb count=50000 output=statue.ply', 'mesh.sample input=part.stl count=2000 format=xyz'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }); let s = (a.seed >>> 0) || 0x9e3779b9;
    const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pc = G.sampleSurface(geo, a.count, rnd), fmt = outFormat(a, null, 'ply');
    if (['stl', 'off'].includes(fmt)) throw new Error(`${fmt} cannot store a point cloud — use ply, xyz, glb or drc`);
    return { output: await saveGeo(pc, { ...a, format: fmt }, a.input, 'points', 'ply'), points: a.count, area: r(G.measure(geo).area), density: r(a.count / G.measure(geo).area, 4), seed: a.seed };
  },
});

// ═════════════════════════════════════════════════════ web delivery ══
const BITS = {
  positionBits: { type: 'integer', minimum: 8, maximum: 16, default: 14, description: 'Bits per position coordinate. 14 ≈ 1/16000 of the model size (invisible for most assets); 11–12 for small props; 16 for large scenes' },
  normalBits: { type: 'integer', minimum: 4, maximum: 16, default: 8, description: 'Bits per normal component (draco: default 10)' },
  texcoordBits: { type: 'integer', minimum: 6, maximum: 16, default: 12, description: 'Bits per texture coordinate' },
  colorBits: { type: 'integer', minimum: 4, maximum: 16, default: 8, description: 'Bits per colour channel' },
};
async function plainSize(doc) { return (await writeDoc(doc, { container: 'glb' })).bytes.length; }
function webOut(a, input, tag) { const ext = a.output ? vfs.extOf(a.output) : 'glb'; if (ext !== 'glb' && ext !== 'gltf') throw new Error(`this tool writes glTF only: the output must end in .glb or .gltf (got ".${ext}")`); return { container: ext, path: vfs.out(a.output, input, tag, 'glb') }; }

register({
  name: 'mesh.compress',
  description: 'Shrink the geometry of a model for download, writing a GLB (or .gltf). Three methods: meshopt (EXT_meshopt_compression: fast to decode, streams well, also compresses animation and morph data, and is combined here with quantization — the usual choice for web delivery), draco (KHR_draco_mesh_compression: usually the smallest triangle meshes, slower to decode, needs the Draco decoder in the viewer) and quantize (KHR_mesh_quantization alone: 16-bit positions, 8-bit normals, no decoder needed at all, roughly half the size). Any input format is accepted; a glTF keeps its materials, textures, hierarchy and animation. All three are lossy in the precision of vertex data only (set by the *Bits options); the triangle count does not change — use mesh.simplify or mesh.optimize to remove triangles too. Returns the sizes before and after, the ratio against an uncompressed GLB of the same model, and which extensions a viewer must support.',
  schema: {
    properties: {
      input: IN,
      method: { type: 'string', enum: ['meshopt', 'draco', 'quantize'], default: 'meshopt', description: 'meshopt = quantize + EXT_meshopt_compression; draco = KHR_draco_mesh_compression; quantize = KHR_mesh_quantization only' },
      ...BITS,
      level: { type: 'integer', minimum: 0, maximum: 10, default: 7, description: 'draco: effort 0–10 (higher = smaller, slower to encode and decode)' },
      output: { type: 'string', description: 'VFS path, .glb (default) or .gltf. Default: <input>.<method>.glb' },
    },
    required: ['input'],
  },
  examples: ['mesh.compress input=statue.glb', 'mesh.compress input=scan.obj method=draco positionBits=12 output=scan.draco.glb', 'mesh.compress input=robot.glb method=quantize'],
  async run(a, ctx) {
    const { doc, format } = await loadDoc(a.input), inBytes = vfs.stat(a.input).bytes, { container, path } = webOut(a, a.input, a.method);
    const stats = docStats(doc); if (!stats.primitives) throw new Error(`"${a.input}" has no mesh primitives to compress`);
    ctx.progress(0.1, 'measuring'); const plain = await plainSize(doc); let report;
    if (a.method === 'draco') { dequantize(doc); ctx.progress(0.3, 'draco'); report = await dracoCompress(doc, { position: a.positionBits, normal: a.normalBits === 8 ? 10 : a.normalBits, texcoord: a.texcoordBits, color: a.colorBits, level: a.level }); }
    else { ctx.progress(0.3, 'quantizing'); if (a.method === 'meshopt') await reindex(doc, { weld: false, reorder: true }); report = quantize(doc, { position: a.positionBits, normal: a.normalBits, texcoord: a.texcoordBits, color: a.colorBits }); }
    ctx.progress(0.7, 'writing'); const w = await writeDoc(doc, { container, meshopt: a.method === 'meshopt' });
    const geomBefore = plain - w.layout.imageBytes, geomAfter = w.bytes.length - (container === 'glb' ? w.layout.imageBytes : Math.ceil(w.layout.imageBytes * 4 / 3));
    return { output: await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: stats.vertices, triangles: stats.triangles } }), method: a.method, from: format, triangles: stats.triangles, vertices: stats.vertices,
      inputBytes: inBytes, uncompressedGlbBytes: plain, outputBytes: w.bytes.length, ratio: r(plain / w.bytes.length, 4), savedPercent: pct(plain, w.bytes.length), savedVsInputPercent: pct(inBytes, w.bytes.length),
      geometry: { before: geomBefore, after: geomAfter, ratio: r(geomBefore / Math.max(1, geomAfter), 4) }, textureBytes: w.layout.imageBytes || undefined,
      requires: w.json.extensionsRequired || [], details: report, note: stats.images && w.layout.imageBytes > geomAfter ? 'textures now dominate the file — mesh.optimize textures=webp shrinks them too' : undefined };
  },
});

register({
  name: 'mesh.decompress',
  description: 'Undo transport compression so that any tool or older viewer can read the model: decodes Draco (KHR_draco_mesh_compression) and meshopt (EXT_meshopt_compression) data and writes a plain GLB / .gltf with ordinary buffers. With dequantize=true, quantized attributes (KHR_mesh_quantization) are also stored as floats again so the file needs no extensions at all. Nothing lost during compression comes back: values keep the precision they were quantized to. Materials, textures, hierarchy and animation pass through.',
  schema: { properties: { input: { type: 'string', description: 'VFS path of a .glb or .gltf (compressed or not), or a raw .drc Draco stream' }, dequantize: { type: 'boolean', default: true, description: 'Also convert quantized vertex attributes back to 32-bit floats (removes the KHR_mesh_quantization requirement)' }, output: { type: 'string', description: 'VFS path, .glb (default) or .gltf. Default: <input>.plain.glb' } }, required: ['input'] },
  examples: ['mesh.decompress input=model.draco.glb', 'mesh.decompress input=model.meshopt.glb dequantize=false output=plain.gltf'],
  async run(a) {
    const { doc, format } = await loadDoc(a.input), { container, path } = webOut(a, a.input, 'plain'), found = doc.src.compression || [], n = a.dequantize ? dequantize(doc) : 0;
    const w = await writeDoc(doc, { container }), stats = docStats(doc);
    return { output: await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: stats.vertices, triangles: stats.triangles } }), from: format, decoded: found.length ? found : 'nothing (the input was not compressed)', dequantizedAccessors: n, triangles: stats.triangles, vertices: stats.vertices, inputBytes: vfs.stat(a.input).bytes, outputBytes: w.bytes.length, requires: w.json.extensionsRequired || [] };
  },
});

register({
  name: 'mesh.optimize',
  description: 'One call to make a model web-ready, the way gltfpack or gltf-transform would: (1) weld identical vertices, (2) optionally simplify to a fraction of the triangles, (3) reorder triangles and vertices for the GPU vertex cache and for compression, (4) quantize vertex data, (5) compress with meshopt (default), draco, or not at all, and (6) re-encode PNG / JPEG textures as WebP and optionally cap their size. Materials, hierarchy and animation are preserved (simplify skips primitives with morph targets; draco skips those too). Writes a GLB. Returns the size and counts at each stage and the glTF extensions a viewer needs. Use mesh.compress when you only want the compression step, mesh.lod for a chain of detail levels.',
  schema: {
    properties: {
      input: IN,
      simplify: { type: 'number', exclusiveMinimum: 0, maximum: 1, default: 1, description: 'Fraction of triangles to keep (1 = keep all). 0.5 halves the count' },
      error: { type: 'number', minimum: 0, maximum: 1, default: 0.01, description: 'simplify: largest allowed deviation as a fraction of each mesh\'s size' },
      lockBorder: { type: 'boolean', default: false, description: 'simplify: keep open borders intact' },
      compression: { type: 'string', enum: ['meshopt', 'draco', 'none'], default: 'meshopt', description: 'Geometry codec. none = quantization only (no decoder needed)' },
      quantize: { type: 'boolean', default: true, description: 'meshopt / none: store positions as 16-bit, normals as 8-bit etc. (KHR_mesh_quantization). Draco always quantizes by itself' },
      ...BITS,
      textures: { type: 'string', enum: ['webp', 'keep'], default: 'webp', description: 'webp = re-encode PNG/JPEG textures as WebP when smaller (EXT_texture_webp; needs a browser that can encode WebP)' },
      textureQuality: { type: 'number', minimum: 0.1, maximum: 1, default: 0.85, description: 'WebP quality' },
      textureMaxSize: { type: 'integer', minimum: 16, maximum: 8192, description: 'Downscale textures whose longer side exceeds this many pixels' },
      output: { type: 'string', description: 'VFS path, .glb (default) or .gltf. Default: <input>.web.glb' },
    },
    required: ['input'],
  },
  examples: ['mesh.optimize input=scan.glb', 'mesh.optimize input=statue.obj simplify=0.2 compression=draco output=statue.web.glb', 'mesh.optimize input=room.glb textureMaxSize=1024 textureQuality=0.8'],
  async run(a, ctx) {
    const { doc, format } = await loadDoc(a.input), inBytes = vfs.stat(a.input).bytes, { container, path } = webOut(a, a.input, 'web'), s0 = docStats(doc);
    if (!s0.primitives) throw new Error(`"${a.input}" has no mesh primitives to optimise`);
    ctx.progress(0.05, 'measuring'); const plain = await plainSize(doc), stages = {};
    dequantize(doc);
    ctx.progress(0.2, 'welding, simplifying, reordering');
    stages.geometry = await reindex(doc, { weld: true, simplify: a.simplify < 1 ? { ratio: a.simplify, error: a.error, lockBorder: a.lockBorder } : null, reorder: true });
    const bits = { position: a.positionBits, normal: a.normalBits, texcoord: a.texcoordBits, color: a.colorBits };
    if (a.compression === 'draco') { ctx.progress(0.5, 'draco'); stages.draco = await dracoCompress(doc, { ...bits, normal: a.normalBits === 8 ? 10 : a.normalBits }); }
    else if (a.quantize) { ctx.progress(0.5, 'quantizing'); stages.quantize = quantize(doc, bits); }
    if (a.textures === 'webp' && doc.images.some(Boolean)) { ctx.progress(0.7, 'textures'); stages.textures = await texturesToWebp(doc, { quality: a.textureQuality, maxSize: a.textureMaxSize || 0 }); }
    ctx.progress(0.9, 'writing'); const w = await writeDoc(doc, { container, meshopt: a.compression === 'meshopt' }), s1 = docStats(doc);
    return { output: await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: s1.vertices, triangles: s1.triangles } }), from: format, compression: a.compression,
      triangles: { before: s0.triangles, after: s1.triangles }, vertices: { before: s0.vertices, after: s1.vertices },
      inputBytes: inBytes, uncompressedGlbBytes: plain, outputBytes: w.bytes.length, ratio: r(plain / w.bytes.length, 4), savedPercent: pct(plain, w.bytes.length), savedVsInputPercent: pct(inBytes, w.bytes.length),
      layout: w.layout, requires: w.json.extensionsRequired || [], stages };
  },
});

register({
  name: 'mesh.lod',
  description: 'Build a chain of levels of detail from one model: the full mesh and progressively simpler versions, each written as its own meshopt-compressed GLB, so a viewer can show a light version first or far away and the full one up close. ratios lists the fraction of triangles per level (first = most detailed). With tileset=true it also writes a 3D Tiles 1.1 tileset.json that references the levels as nested tiles with REPLACE refinement, coarsest at the root and each finer level as its child, with geometric errors taken from the measured simplification error — the streaming layout used by Cesium and other 3D Tiles viewers (the tileset is written to spec but has not been checked in a 3D Tiles viewer here). The levels come from the merged geometry: materials and textures are not carried.',
  schema: {
    properties: {
      input: IN,
      ratios: { type: 'array', items: { type: 'number', exclusiveMinimum: 0, maximum: 1 }, minItems: 2, maxItems: 8, description: 'Fraction of triangles kept at each level, most detailed first. Default 1, 0.5, 0.25, 0.1' },
      error: { type: 'number', minimum: 0, maximum: 1, default: 0.05, description: 'Largest deviation allowed when simplifying, as a fraction of the model size' },
      compress: { type: 'boolean', default: true, description: 'meshopt-compress and quantize each level (false = plain GLB)' },
      tileset: { type: 'boolean', default: false, description: 'Also write <prefix>.tileset.json (3D Tiles 1.1)' },
      prefix: { type: 'string', description: 'Output name prefix (default: <input stem>) → <prefix>.lod0.glb, <prefix>.lod1.glb, …' },
    },
    required: ['input'],
  },
  examples: ['mesh.lod input=statue.glb', 'mesh.lod input=terrain.obj ratios=1,0.3,0.1,0.03 tileset=true prefix=terrain'],
  async run(a, ctx) {
    const ratios = a.ratios || [1, 0.5, 0.25, 0.1]; for (let i = 1; i < ratios.length; i++) if (!(ratios[i] < ratios[i - 1])) throw new Error('ratios must strictly decrease (most detailed first), e.g. 1,0.5,0.25,0.1');
    let { geo } = await loadGeo(a.input, { triangles: true }); const S = await meshoptSimplifier(), full = G.nt(geo), scale = S.getScale(geo.pos, 3), prefix = a.prefix || vfs.stemOf(a.input), bb = G.bbox(geo), levels = [], outputs = [];
    for (const [i, ratio] of ratios.entries()) {
      ctx.progress(i / ratios.length, `level ${i}`);
      let g = geo, err = 0;
      if (ratio < 1) { const target = Math.max(1, Math.round(full * ratio)) * 3, [idx, e] = S.simplify(geo.idx, geo.pos, 3, target, a.error, []); if (!idx.length) throw new Error(`level ${i} (ratio ${ratio}) would have no triangles; use a larger ratio`); g = G.compact({ ...geo, idx: Uint32Array.from(idx) }); err = e * scale; }
      const doc = geoToDoc(g, `${prefix}.lod${i}`); if (a.compress) { await reindex(doc, { weld: false, reorder: true }); quantize(doc, {}); }
      const w = await writeDoc(doc, { container: 'glb', meshopt: a.compress }), path = vfs.unique(`${prefix}.lod${i}`, 'glb');
      outputs.push(await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: G.nv(g), triangles: G.nt(g) } }));
      levels.push({ level: i, path, ratio, triangles: G.nt(g), vertices: G.nv(g), bytes: w.bytes.length, error: r(err, 4) });
    }
    let tileset;
    if (a.tileset) {
      // glTF is Y-up; 3D Tiles is Z-up and rotates glTF content itself: the box is given in the tileset's Z-up frame (x, −z, y)
      const c = bb.center, h = bb.size.map((s) => Math.max(s / 2, 1e-6)), box = [c[0], -c[2], c[1], h[0], 0, 0, 0, h[2], 0, 0, 0, h[1]];
      let node = null;
      for (let i = 0; i < levels.length; i++) { const L = levels[i]; node = { boundingVolume: { box }, geometricError: L.error || 0, refine: 'REPLACE', content: { uri: L.path.replace(/^.*\//, '') }, ...(node ? { children: [node] } : {}) }; }
      const top = Math.max(levels[levels.length - 1].error * 2, bb.diagonal * 0.1);
      const ts = { asset: { version: '1.1', generator: 'metamorphosis mesh.lod' }, geometricError: r(top, 6), root: node };
      const tp = vfs.unique(`${prefix}.tileset`, 'json'); outputs.push(await vfs.write(tp, JSON.stringify(ts, null, 1), { mime: 'application/json' })); tileset = tp;
    }
    return { outputs, levels, tileset, fullTriangles: full, note: levels.some((L, i) => i && L.triangles > full * ratios[i] * 1.1) ? `some levels kept more triangles than asked because error=${a.error} was reached — raise error for lighter levels` : undefined };
  },
});

// ═══════════════════════════════════════════════════ low poly · retro ══
const seeded = (seed) => { let s = (seed >>> 0) || 0x9e3779b9; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const colorList = (v, what) => { const list = (Array.isArray(v) ? v : String(v).split(/[\s,;]+/)).filter((s) => s !== ''); const out = list.map((s) => { const c = parseColor(s); if (!c) throw new Error(`${what}: "${s}" is not a colour — write #rrggbb, e.g. "#2b6cb0,#e8d9a0,#ffffff"`); return c; }); if (!out.length) throw new Error(`${what} is empty`); return out; };
const needsColour = (fmt) => { if (['stl', 'off', 'xyz'].includes(fmt)) throw new Error(`${fmt} cannot store colours — write glb, gltf, ply, obj or drc instead (output=name.glb)`); };

register({
  name: 'mesh.paint',
  description: `Give a model vertex colours, which every tool here keeps and mesh.render shows. mode=ramp (default) colours by a number computed at each vertex and mapped through the colour stops in colors: \`by\` is "y" (height, the default), "x", "z", "r" (distance from the origin), "slope" (0 on level ground … 1 on vertical faces) or any formula of x y z r (${'e.g. "sin(4*x)*cos(4*z)"'}); the value is stretched from its lowest to its highest over the model unless range fixes the two ends, and steps > 0 cuts the ramp into that many flat bands (terrain layers, toon looks). mode=solid paints one colour; normal maps the surface direction to RGB; parts gives each connected piece its own colour; random gives each triangle a random colour from colors. jitter adds a random light/dark variation per triangle and faces=true makes every triangle a single flat colour — together they are the hand-painted low-poly look. blend=multiply tints the colours the model already has instead of replacing them. Typical chain: mesh.heightmap → mesh.paint by=y steps=5 → mesh.lowpoly → mesh.render style=ps1.`,
  schema: {
    properties: {
      input: IN,
      mode: { type: 'string', enum: ['ramp', 'solid', 'normal', 'parts', 'random'], default: 'ramp', description: 'How colours are chosen (see the description)' },
      by: { type: 'string', default: 'y', description: 'ramp: the quantity mapped to colour — y, x, z, r, slope, or a formula of x y z r' },
      colors: { type: ['string', 'array'], default: '#1f3a6e,#3b8f5a,#d9c98a,#8a6f5a,#f4f4f4', description: 'Colour stops, low to high, as a comma-separated list or array of #rrggbb. ramp: the gradient; parts / random: the palette to pick from' },
      color: { type: 'string', default: '#c9c4b5', description: 'solid: the colour' },
      range: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'ramp: values mapped to the first and last stop (default: the lowest and highest value found on the model)' },
      steps: { type: 'integer', minimum: 0, maximum: 64, default: 0, description: 'ramp: number of flat colour bands; 0 = smooth gradient' },
      jitter: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'Random lightness variation per triangle, 0 = none, 0.15 = subtle hand-painted look' },
      faces: { type: 'boolean', default: false, description: 'One flat colour per triangle (unshares the vertices); implied by jitter > 0 and by mode=random' },
      blend: { type: 'string', enum: ['replace', 'multiply'], default: 'replace', description: 'replace the existing colours, or multiply with them (tint)' },
      seed: { type: 'integer', default: 1, description: 'Seed for jitter / parts / random' },
      ...OUT, ascii: ASCII,
    },
    required: ['input'],
  },
  examples: ['mesh.paint input=terrain.glb by=y steps=5 jitter=0.1', 'mesh.paint input=rock.obj mode=solid color=#7d7468 jitter=0.2 output=rock.glb', 'mesh.paint input=terrain.glb by=slope colors=#4f9a46,#6b5a48 range=[0.2,0.7]', 'mesh.paint input=assembly.stl mode=parts output=assembly.glb'],
  async run(a) {
    let { geo } = await loadGeo(a.input); const fmt = outFormat(a, a.input, 'glb'); needsColour(fmt);
    const rnd = seeded(a.seed), old = a.blend === 'multiply' && geo.col ? geo.col : null; let n = G.nv(geo), info = {};
    const perFace = (a.faces || a.jitter > 0 || a.mode === 'random') && geo.idx;
    if ((a.mode === 'parts' || a.mode === 'random' || a.mode === 'normal' || a.by === 'slope') && !geo.idx && !(a.mode === 'normal' && geo.nrm)) throw new Error(`mode=${a.mode}${a.mode === 'ramp' ? ' by=slope' : ''} needs a triangle mesh; this is a point cloud — use mode=ramp by=y or mode=solid`);
    const col = new Float32Array(n * 4).fill(1), set = (i, c) => { col[i * 4] = c[0]; col[i * 4 + 1] = c[1]; col[i * 4 + 2] = c[2]; };
    if (a.mode === 'solid') { const c = parseColor(a.color); if (!c) throw new Error(`color "${a.color}" is not a colour — write #rrggbb`); for (let i = 0; i < n; i++) set(i, c); }
    else if (a.mode === 'normal') { const g2 = geo.nrm ? geo : G.computeNormals(geo, 'smooth'); for (let i = 0; i < n; i++) set(i, [g2.nrm[i * 3] * 0.5 + 0.5, g2.nrm[i * 3 + 1] * 0.5 + 0.5, g2.nrm[i * 3 + 2] * 0.5 + 0.5]); }
    else if (a.mode === 'parts') {
      const stops = colorList(a.colors, 'colors'), { ids } = G.positionIds(geo.pos), parent = Int32Array.from({ length: n }, (_, i) => i), find = (v) => { while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v]; } return v; };
      for (let i = 0; i < geo.idx.length; i += 3) { const r0 = find(ids[geo.idx[i]]); parent[find(ids[geo.idx[i + 1]])] = r0; parent[find(ids[geo.idx[i + 2]])] = r0; }
      const of = new Map(); for (let i = 0; i < n; i++) { const r0 = find(ids[i]); if (!of.has(r0)) of.set(r0, of.size < stops.length ? stops[of.size] : ramp(stops, rnd())); set(i, of.get(r0)); }
      info.parts = of.size;
    } else if (a.mode === 'ramp') {
      const stops = colorList(a.colors, 'colors'), val = new Float32Array(n);
      if (a.by === 'slope') { const g2 = G.computeNormals(geo, 'smooth'); for (let i = 0; i < n; i++) val[i] = 1 - Math.abs(g2.nrm[i * 3 + 1]); }
      else { let f; try { f = compileExpr(a.by); } catch (e) { throw new Error(`by: ${e.message}. Use y, x, z, r, slope or a formula — ${EXPR_HELP.split(';').slice(0, 4).join(';')}`); } for (let i = 0; i < n; i++) val[i] = f(geo.pos[i * 3], geo.pos[i * 3 + 1], geo.pos[i * 3 + 2]); }
      let lo = Infinity, hi = -Infinity; for (let i = 0; i < n; i++) { const v = val[i]; if (!Number.isFinite(v)) throw new Error(`by="${a.by}" is not a finite number at vertex ${i}`); if (v < lo) lo = v; if (v > hi) hi = v; }
      info.valueRange = [r(lo), r(hi)]; if (a.range) [lo, hi] = a.range;
      const span = hi - lo || 1, S = a.steps;
      for (let i = 0; i < n; i++) { let t = Math.max(0, Math.min(1, (val[i] - lo) / span)); if (S > 0) t = S === 1 ? 0.5 : Math.min(S - 1, Math.floor(t * S)) / (S - 1); set(i, ramp(stops, t)); }
    }
    if (old) for (let i = 0; i < col.length; i++) col[i] *= old[i];
    geo.col = col;
    if (perFace) {
      const stops = a.mode === 'random' ? colorList(a.colors, 'colors') : null, hadN = !!geo.nrm;
      const f = faceColors(geo, null), T = G.nt(f);
      for (let t = 0; t < T; t++) {
        const c = stops ? stops[Math.floor(rnd() * stops.length) % stops.length] : null, k = a.jitter > 0 ? 1 + (rnd() * 2 - 1) * a.jitter : 1;
        for (let v = 0; v < 3; v++) { const o = (t * 3 + v) * 4; for (let j = 0; j < 3; j++) f.col[o + j] = Math.max(0, Math.min(1, (c ? c[j] * (old ? f.col[o + j] : 1) : f.col[o + j]) * k)); }
      }
      geo = hadN ? G.computeNormals(f, 'flat') : f; n = G.nv(geo);
    }
    let used = new Set(); for (let i = 0; i < n && used.size < 4097; i++) used.add((Math.round(geo.col[i * 4] * 255) << 16) | (Math.round(geo.col[i * 4 + 1] * 255) << 8) | Math.round(geo.col[i * 4 + 2] * 255));
    return { output: await saveGeo(geo, { ...a, format: fmt }, a.input, 'painted', 'glb'), mode: a.mode, ...info, colors: used.size > 4096 ? 'more than 4096' : used.size, perFace: !!perFace, ...summary(geo) };
  },
});

register({
  name: 'mesh.lowpoly',
  description: 'Turn any model into a low-poly asset in the style of first-generation 3D consoles (PS1 / N64 era) or of modern faceted "low poly" art. In one pass it: (1) cuts the model down to `triangles` (default 800 — a character of that era; a prop is 50–300, a whole scene a few thousand), switching to topology-free reduction when the careful simplifier cannot get there; (2) with snap > 0 moves every vertex onto a coarse grid of that many steps along the longest side, as limited vertex precision did (try 64–256); (3) handles colour: a model with one texture keeps it, shrunk to textureSize pixels and cut to 15-bit colour, stored with nearest-neighbour sampling so texels stay hard in any viewer (glb / gltf output); otherwise texture and material colours are baked into vertex colours — one flat colour per triangle with faceColors (the classic faceted look) — and colors > 0 reduces them to a small palette; (4) writes flat normals (shading=flat), smooth ones, or none. The result is an ordinary file every other tool reads; look at it with mesh.render style=ps1 or spin it with mesh.turntable style=ps1. Colour an untextured model first with mesh.paint.',
  schema: {
    properties: {
      input: IN,
      triangles: { type: 'integer', minimum: 4, description: 'Target triangle count (default 800, or fewer if the model is already smaller)' },
      ratio: { type: 'number', exclusiveMinimum: 0, maximum: 1, description: 'Alternative to triangles: fraction of the triangles to keep' },
      snap: { type: 'integer', minimum: 0, maximum: 4096, default: 0, description: 'Vertex grid: steps along the longest side of the model. 0 = keep positions; 64–256 = visible old-hardware imprecision' },
      shading: { type: 'string', enum: ['flat', 'smooth', 'none'], default: 'flat', description: 'Normals written: flat = faceted (the look), smooth = rounded, none = smallest file' },
      texture: { type: 'string', enum: ['auto', 'keep', 'bake', 'drop'], default: 'auto', description: 'auto = keep a single texture when writing glb/gltf, else bake it into vertex colours; keep = fail if it cannot be kept; bake = always vertex colours; drop = ignore textures and material colours' },
      textureSize: { type: 'integer', minimum: 8, maximum: 1024, default: 128, description: 'Longest side of the kept texture in pixels (64–256 is period-correct)' },
      colorBits: { type: 'integer', minimum: 2, maximum: 8, default: 5, description: 'Bits per colour channel of the kept texture; 5 = 15-bit colour, 8 = leave as is' },
      dither: { type: 'boolean', default: true, description: 'Ordered 4×4 dither when cutting the texture colour depth' },
      faceColors: { type: 'boolean', default: true, description: 'When colours are baked: one flat colour per triangle instead of blending between vertices' },
      colors: { type: 'integer', minimum: 0, maximum: 256, default: 0, description: 'When colours are baked: reduce them to at most this many (median cut). 0 = no limit; 16 is a typical period palette' },
      ...OUT, ascii: ASCII,
    },
    required: ['input'],
  },
  examples: ['mesh.lowpoly input=statue.glb triangles=600', 'mesh.lowpoly input=character.glb triangles=900 snap=128 textureSize=64', 'mesh.lowpoly input=terrain.painted.glb ratio=0.05 colors=16 output=terrain.low.glb', 'mesh.lowpoly input=scan.ply triangles=300 shading=none output=prop.obj'],
  async run(a, ctx) {
    if (a.ratio !== undefined && a.triangles !== undefined) throw new Error('give triangles or ratio, not both');
    const look = a.texture === 'drop' ? { ...(await loadGeo(a.input, { triangles: true })), tex: null } : await loadLook(a.input, { triangles: true });
    let geo = look.geo; const before = G.nt(geo), bb = G.bbox(geo), fmt = outFormat(a, a.input, 'glb'), gltf = fmt === 'glb' || fmt === 'gltf';
    if (a.texture === 'drop') { delete geo.col; delete geo.uv; }
    const keepTex = !!look.tex && a.texture !== 'bake' && a.texture !== 'drop' && gltf;
    if (a.texture === 'keep' && !keepTex) throw new Error(!gltf ? `texture=keep needs glb or gltf output (got ${fmt})` : look.textures > 1 ? `this model uses ${look.textures} textures; only a model whose every part shares one texture can keep it — use texture=auto to bake them into vertex colours` : 'this model has no base-colour texture to keep');
    delete geo.nrm;
    // vertices that only differ in colour (per-face paint, hard normals) would pin the simplifier: share them by position, averaging the colours.
    // A textured model keeps its uv seams, which the simplifier understands.
    if (!(look.tex && geo.uv)) {
      const { ids } = G.positionIds(geo.pos), n = G.nv(geo), col = geo.col ? new Float32Array(n * 4) : null, cnt = new Uint32Array(n);
      if (col) { for (let i = 0; i < n; i++) { const d = ids[i]; cnt[d]++; for (let j = 0; j < 4; j++) col[d * 4 + j] += geo.col[i * 4 + j]; } for (let i = 0; i < n; i++) if (cnt[i] > 1) for (let j = 0; j < 4; j++) col[i * 4 + j] /= cnt[i]; }
      geo = G.cleanFaces({ pos: geo.pos, idx: geo.idx.map((i) => ids[i]), ...(col ? { col } : {}) }).geo;
      if (!G.nt(geo)) throw new Error('this model has no triangles with area');
    }
    // 1 · fewer triangles
    const target = Math.max(4, Math.min(before, a.triangles ?? (a.ratio !== undefined ? Math.round(before * a.ratio) : 800))); let method = 'none';
    if (target < before) {
      ctx.progress(0.1, 'simplifying'); const S = await meshoptSimplifier();
      let [idx] = S.simplify(geo.idx, geo.pos, 3, target * 3, 1, []); method = 'edge collapse';
      if (idx.length / 3 > target * 1.25 || !idx.length) { const [sl] = S.simplifySloppy(geo.idx, geo.pos, 3, null, target * 3, 1); if (sl.length && (sl.length < idx.length || !idx.length)) { idx = sl; method = 'topology-free'; } }
      if (!idx.length) throw new Error(`could not reduce this model to ${target} triangles without losing it entirely — ask for more triangles`);
      geo = G.compact({ ...geo, idx: Uint32Array.from(idx) });
    }
    // 2 · coarse vertex grid
    let step; if (a.snap > 0) { step = snapPositions(geo, bb, a.snap); const c = G.cleanFaces(geo); geo = G.compact(c.geo || c); if (!G.nt(geo)) throw new Error(`snap=${a.snap} collapsed every triangle — use a finer grid (a larger number)`); }
    // 3 · colour
    let texture = 'none', palette;
    if (keepTex) texture = 'kept';
    else {
      if (look.tex || geo.col) {
        if (a.faceColors) geo = faceColors(geo, look.tex);
        else if (look.tex) { const n = G.nv(geo), col = geo.col || new Float32Array(n * 4).fill(1); for (let i = 0; i < n; i++) { const c = sampleTexture(look.tex, geo.uv[i * 2], geo.uv[i * 2 + 1]); col[i * 4] *= c[0]; col[i * 4 + 1] *= c[1]; col[i * 4 + 2] *= c[2]; } geo.col = col; }
        if (look.tex) texture = 'baked into vertex colours';
        if (a.colors > 0 && geo.col) palette = quantizeColors(geo.col, a.colors);
      }
      delete geo.uv;
    }
    // 4 · normals
    if (a.shading === 'flat') geo = G.computeNormals(geo, 'flat'); else if (a.shading === 'smooth') geo = G.computeNormals(geo, 'smooth');
    ctx.progress(0.8, 'writing');
    let output, tex;
    if (gltf) {
      const path = vfs.out(a.output, a.input, 'lowpoly', fmt), doc = geoToDoc(geo, vfs.stemOf(path)), J = doc.json, mat = { name: 'lowpoly', pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 } };
      if (keepTex) {
        const small = shrinkTexture(look.tex, a.textureSize), img = { width: small.width, height: small.height, data: small.data.slice() }; if (a.colorBits < 8) crushImage(img, a.colorBits, a.dither);
        let cut = false; for (let i = 3; i < img.data.length; i += 4) if (img.data[i] < 128) { cut = true; break; }
        const png = await encode(img, { format: 'png' }); doc.images = [{ bytes: png.bytes, mime: 'image/png' }]; J.images = [{ mimeType: 'image/png', name: 'texture' }];
        J.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }]; J.textures = [{ source: 0, sampler: 0 }]; mat.pbrMetallicRoughness.baseColorTexture = { index: 0 };
        if (cut) { mat.alphaMode = 'MASK'; mat.alphaCutoff = 0.5; }
        tex = { width: img.width, height: img.height, bytes: png.bytes.length, colorBits: a.colorBits };
      }
      J.materials = [mat]; J.meshes[0].primitives[0].material = 0;
      const w = await writeDoc(doc, { container: fmt });
      output = await vfs.write(path, w.bytes, { mime: w.mime, meta: { vertices: G.nv(geo), triangles: G.nt(geo) } });
    } else output = await saveGeo(geo, { ...a, format: fmt }, a.input, 'lowpoly', 'glb');
    return { output, trianglesBefore: before, ...summary(geo), kept: r(G.nt(geo) / before, 4), simplifier: method, gridStep: step ? r(step, 4) : undefined, texture, textureImage: tex, palette, shading: a.shading,
      note: G.nt(geo) > target * 1.25 ? `stopped at ${G.nt(geo)} triangles: this shape cannot be reduced further without falling apart` : !gltf && geo.col && ['stl', 'off', 'xyz'].includes(fmt) ? `${fmt} does not store colours: they were dropped — write glb, ply or obj to keep them` : undefined };
  },
});

/** everything the two render tools share: canvas painter for one view in either style */
const LOOK_ARGS = {
  style: { type: 'string', enum: ['standard', 'ps1'], default: 'standard', description: 'standard = clean antialiased shading. ps1 = first-generation console look: a small frame blown up with hard pixels, vertices snapped to whole pixels (they wobble in motion), no perspective correction on colours and textures, per-vertex lighting, 15-bit colour with ordered dither, and the model\'s texture drawn unfiltered' },
  pixels: { type: 'integer', minimum: 48, maximum: 1080, default: 240, description: 'ps1: vertical resolution of the small frame (240 = period TV, 120 = handheld-coarse, 480 = "hi-res mode")' },
  dither: { type: 'boolean', default: true, description: 'ps1: ordered 4×4 dither' },
  colorBits: { type: 'integer', minimum: 2, maximum: 8, default: 5, description: 'ps1: bits per colour channel (5 = 15-bit colour; 8 = no banding)' },
  fog: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'ps1: fade the far side of the model into the background colour, 0 = none, 0.5 = moody' },
  textureSize: { type: 'integer', minimum: 8, maximum: 1024, default: 128, description: 'ps1: the texture is first shrunk to this many pixels on its long side' },
};
function lookPainter(look, a, st, W, H) {
  if (a.style !== 'ps1') return { scale: 1, paint: (g2d, rect, cam) => renderInto(g2d, rect, look.geo, cam, st, a.backend, canvasOf) };
  const { geo, flat } = prepare(look.geo, a.shading), tex = look.tex ? shrinkTexture(look.tex, a.textureSize) : null, { scale } = retroFrame(W, H, a.pixels), bb = G.bbox(geo);
  const o = { color: st.color, background: st.background, vertexColors: st.vertexColors, lighting: flat || !geo.nrm ? 'flat' : 'gouraud', dither: a.dither, bits: a.colorBits, fog: a.fog, tex, wireframe: st.wireframe, wire: st.wire, point: st.point, pointSize: Math.max(1, Math.round(st.pointSize / scale)) };
  return { scale, frame: [Math.ceil(W / scale), Math.ceil(H / scale)], textured: !!tex, paint: (g2d, rect, cam) => { const w = Math.max(2, Math.ceil(rect.w / scale)), h = Math.max(2, Math.ceil(rect.h / scale)); blitRetro(g2d, rect, ps1Render(geo, camera(bb, { ...cam, aspect: w / h }), w, h, o), scale, canvasOf); return 'software (ps1)'; } };
}

register({
  name: 'mesh.turntable',
  description: 'Spin a model in front of the camera and write the turn as a video (mp4, webm, mov, mkv) or an animated GIF — the standard way to show a 3D asset. The camera orbits `turns` times in `seconds`, so the clip loops seamlessly. style=ps1 gives the first-generation console look, which only really shows in motion: vertices snap to whole pixels and wobble as the model turns, and textures swim because they are not perspective-corrected; pair it with a model from mesh.lowpoly and a small `pixels` value. style=standard is a clean antialiased render. Video is encoded with WebCodecs (hardware when available) and falls back to ffmpeg.wasm; GIF always goes through ffmpeg.wasm (~31 MB download on first use) and is best kept small (≤ 480 px, ≤ 15 fps). Width and height are rounded down to even numbers.',
  schema: {
    properties: {
      input: IN,
      output: { type: 'string', description: 'VFS path to write; the extension selects mp4 (default), webm, mov, mkv or gif. Default: <input>.turntable.mp4' },
      width: { type: 'integer', minimum: 64, maximum: 3840, default: 640, description: 'Frame width in pixels' },
      height: { type: 'integer', minimum: 64, maximum: 2160, default: 480, description: 'Frame height in pixels' },
      seconds: { type: 'number', exclusiveMinimum: 0, maximum: 120, default: 6, description: 'Length of the clip' },
      fps: { type: 'number', minimum: 1, maximum: 60, default: 30, description: 'Frames per second (ps1 feels right at 15–30)' },
      turns: { type: 'number', default: 1, description: 'Full rotations over the clip; negative = the other way; whole numbers loop seamlessly' },
      azimuth: { type: 'number', default: 35, description: 'Starting angle around the vertical axis, degrees' },
      elevation: { type: 'number', minimum: -89, maximum: 89, default: 20, description: 'Camera height above the horizon, degrees' },
      zoom: { type: 'number', exclusiveMinimum: 0, maximum: 50, default: 1, description: '1 = the model fits the frame at every angle' },
      ...LOOK_ARGS,
      shading: { type: 'string', enum: ['auto', 'smooth', 'flat'], default: 'auto', description: 'auto = the file\'s normals if present, else faceted' },
      wireframe: { type: 'boolean', default: false, description: 'Draw triangle edges over the surface' },
      theme: { type: 'string', enum: Object.keys(THEMES), default: 'retro', description: 'Colour scheme' },
      color: { type: 'string', description: 'Surface colour as #rrggbb where the model has no colours of its own (default: from the theme)' },
      background: { type: 'string', description: '#rrggbb (default: from the theme)' },
      vertexColors: { type: 'boolean', default: true, description: 'Use the model\'s own colours (vertex colours, material colours, textures baked per vertex)' },
      quality: { type: 'string', enum: ['very-low', 'low', 'medium', 'high', 'very-high'], default: 'high', description: 'Video quality / bitrate' },
      backend: { type: 'string', enum: ['auto', 'webcodecs', 'ffmpeg'], default: 'auto', description: 'Video encoder; auto = WebCodecs with ffmpeg.wasm as fallback' },
    },
    required: ['input'],
  },
  examples: ['mesh.turntable input=statue.glb', 'mesh.turntable input=character.lowpoly.glb style=ps1 pixels=180 fps=20 fog=0.3', 'mesh.turntable input=part.stl theme=clay wireframe=true seconds=4 output=part.webm', 'mesh.turntable input=prop.lowpoly.glb style=ps1 width=320 height=240 fps=12 seconds=3 output=prop.gif'],
  async run(a, ctx) {
    const W = a.width & ~1, H = a.height & ~1, out = a.output || vfs.out(undefined, a.input, 'turntable', 'mp4'), ext = vfs.extOf(out);
    if (!['mp4', 'webm', 'mov', 'mkv', 'gif'].includes(ext)) throw new Error(`cannot write ".${ext}" — the output must end in .mp4, .webm, .mov, .mkv or .gif`);
    if (a.background === 'transparent') throw new Error('video has no transparency: give a background colour as #rrggbb');
    const frames = Math.max(2, Math.round(a.seconds * a.fps)); if (frames * W * H > 4e9) throw new Error(`${frames} frames of ${W}×${H} is too much for the browser — lower seconds, fps or the size`);
    const look = await loadLook(a.input, { texture: a.style === 'ps1' }), st = styleOf(a), P = lookPainter(look, a, st, W, H);
    const cv = canvasOf(W, H), g = cv.getContext('2d'), rect = { x: 0, y: 0, w: W, h: H }, bgc = `rgb(${st.background.map((v) => Math.round(v * 255)).join(',')})`;
    // standard style: one WebGL renderer for the whole clip (software when there is no GPU)
    let glr = null, glc = null, backend = 'software';
    if (a.style !== 'ps1') { try { glc = canvasOf(W, H); glr = new GLRenderer(glc); glr.setGeo(look.geo, st.shading); backend = 'webgl'; } catch { glr?.dispose?.(); glr = null; } }
    const bb = G.bbox(look.geo);
    const paint = (f) => {
      const cam = { azimuth: a.azimuth + 360 * a.turns * f / frames, elevation: a.elevation, zoom: a.zoom, projection: 'perspective' };
      g.fillStyle = bgc; g.fillRect(0, 0, W, H);
      if (glr) { glr.draw(camera(bb, { ...cam, aspect: W / H }), st); g.drawImage(glc, 0, 0); } else backend = P.paint(g, rect, cam);
    };
    const { encodeCanvas } = await import('./video.js'); let res;
    try {
      if (ext === 'gif') {
        const tmp = vfs.unique(`.mesh-turntable-${Date.now()}`, 'mp4');
        try { await encodeCanvas(cv, { frames, fps: a.fps, format: 'mp4', quality: 'very-high', backend: a.backend, output: tmp, paint }, ctx); const gif = await M.run('video.toGif', { input: tmp, output: out, fps: Math.min(a.fps, 50), width: W, end: frames / a.fps, dither: a.style === 'ps1' ? 'none' : 'sierra2_4a' }, ctx); res = { output: gif.output, backend: 'ffmpeg (gif)' }; } finally { if (vfs.exists(tmp)) vfs.rm(tmp); }
      } else res = await encodeCanvas(cv, { frames, fps: a.fps, format: ext, quality: a.quality, backend: a.backend, output: out, paint }, ctx);
    } finally { glr?.dispose(); }
    return { output: res.output, frames, fps: a.fps, seconds: r(frames / a.fps, 4), width: W, height: H, style: a.style, renderer: backend, retroFrame: P.frame, textured: P.textured, encoder: res.backend, videoCodec: res.videoCodec, ...summary(look.geo) };
  },
});

// ══════════════════════════════════════════════════════════ pictures ══
register({
  name: 'mesh.render',
  description: `Render a picture of a model to PNG so you (or a vision model) can look at it. view picks a standard camera (${Object.keys(VIEWS).join(', ')}) or "sheet" for a 2×2 contact sheet with front, right, top and iso views — the quickest way to understand an unknown shape; azimuth / elevation set a custom orbit angle instead. The camera always frames the whole model. wireframe draws the triangle edges, which shows mesh density and the effect of simplify / subdivide. shading=auto uses the file's normals if it has them and facets otherwise. Rendering uses WebGL2 when available and an equivalent built-in software rasteriser otherwise (backend reports which). The model is shown in its own colours when it has any (vertex colours, glTF material colours, textures sampled per vertex), otherwise in the theme colour. style=ps1 draws it like a first-generation console instead — low resolution, hard pixels, 15-bit dithered colour, snapped vertices, unfiltered textures (see mesh.lowpoly to make the model match, mesh.turntable to see it move).`,
  schema: {
    properties: {
      input: IN,
      output: { type: 'string', description: 'VFS path of the PNG (default: <input>.render.png). jpg and webp also work' },
      width: { type: 'integer', minimum: 64, maximum: 4096, default: 1024, description: 'Image width in pixels' },
      height: { type: 'integer', minimum: 64, maximum: 4096, default: 768, description: 'Image height in pixels' },
      view: { type: 'string', enum: [...Object.keys(VIEWS), 'sheet'], default: 'iso', description: 'Camera preset; sheet = four views in one image' },
      ...LOOK_ARGS,
      azimuth: { type: 'number', description: 'Custom camera: degrees around the vertical axis (0 = from +Z looking at the front, 90 = from +X). Overrides view' },
      elevation: { type: 'number', minimum: -90, maximum: 90, description: 'Custom camera: degrees above the horizon' },
      zoom: { type: 'number', exclusiveMinimum: 0, maximum: 50, default: 1, description: '1 = model fills the frame; 2 = twice as close' },
      projection: { type: 'string', enum: ['perspective', 'orthographic'], default: 'perspective', description: 'orthographic = no foreshortening (technical views)' },
      shading: { type: 'string', enum: ['auto', 'smooth', 'flat'], default: 'auto', description: 'auto = file normals if present, else faceted' },
      wireframe: { type: 'boolean', default: false, description: 'Draw triangle edges over the surface' },
      theme: { type: 'string', enum: Object.keys(THEMES), default: 'phosphor', description: 'Colour scheme' },
      color: { type: 'string', description: 'Surface colour as #rrggbb (default: from the theme)' },
      background: { type: 'string', description: '#rrggbb, or "transparent" (PNG / WebP). Default: from the theme' },
      vertexColors: { type: 'boolean', default: true, description: 'Use the model\'s vertex colours when it has them' },
      pointSize: { type: 'number', minimum: 1, maximum: 32, default: 2, description: 'Point clouds: size of each point in pixels' },
      backend: { type: 'string', enum: ['auto', 'webgl', 'software'], default: 'auto', description: 'auto = WebGL2, falling back to the software rasteriser' },
    },
    required: ['input'],
  },
  examples: ['mesh.render input=part.stl view=sheet', 'mesh.render input=statue.glb azimuth=120 elevation=15 wireframe=true width=1600 height=1200', 'mesh.render input=scan.ply theme=clay background=transparent output=scan.png', 'mesh.render input=character.lowpoly.glb style=ps1 theme=retro pixels=240 fog=0.3'],
  async run(a, ctx) {
    const look = await loadLook(a.input, { texture: a.style === 'ps1' }), geo = look.geo, st = styleOf(a), W = a.width, H = a.height, c = canvasOf(W, H), g = c.getContext('2d'), P = lookPainter(look, a, st, W, H);
    if (st.background) { g.fillStyle = `rgb(${st.background.map((v) => Math.round(v * 255)).join(',')})`; g.fillRect(0, 0, W, H); }
    const custom = a.azimuth !== undefined || a.elevation !== undefined, cam = (v) => ({ azimuth: VIEWS[v][0], elevation: VIEWS[v][1], zoom: a.zoom, projection: a.projection });
    let backend, views;
    if (a.view === 'sheet' && !custom) {
      views = ['front', 'right', 'top', 'iso']; const w2 = W >> 1, h2 = H >> 1;
      views.forEach((v, i) => { ctx.progress(i / 4, v); const rect = { x: (i % 2) * w2, y: (i >> 1) * h2, w: w2, h: h2 }; backend = P.paint(g, rect, { ...cam(v), projection: v === 'iso' ? a.projection : 'orthographic' });
        const lum = st.background ? 0.2126 * st.background[0] + 0.7152 * st.background[1] + 0.0722 * st.background[2] : 0; g.fillStyle = lum > 0.5 ? '#222' : '#ddd'; g.font = `${Math.max(11, Math.round(H / 48))}px ui-monospace, Consolas, monospace`; g.fillText(v, rect.x + 8, rect.y + Math.max(16, Math.round(H / 36))); });
    } else backend = P.paint(g, { x: 0, y: 0, w: W, h: H }, custom ? { azimuth: a.azimuth ?? 35, elevation: a.elevation ?? 28, zoom: a.zoom, projection: a.projection } : cam(a.view === 'sheet' ? 'iso' : a.view));
    const path = a.output || vfs.out(undefined, a.input, 'render', 'png');
    return { output: await saveCanvas(c, path), width: W, height: H, view: custom ? { azimuth: a.azimuth ?? 35, elevation: a.elevation ?? 28 } : a.view, views, backend, style: a.style, retroFrame: P.frame, textured: P.textured, ...summary(geo), kind: geo.idx ? 'triangle mesh' : 'point cloud' };
  },
});

register({
  name: 'mesh.section',
  description: 'Cut a mesh with a plane and return the cross-section as an SVG drawing plus its measurements: number of closed outlines, total perimeter and enclosed area (holes subtracted). The plane is perpendicular to axis and placed at `at` (a coordinate in model units) or at `fraction` of the way through the bounding box; count > 1 writes that many evenly spaced slices as separate SVG files (a slice stack, e.g. for checking wall thickness or making contours). Open outlines mean the mesh is not watertight where the plane crosses it. The SVG is in model units, y up, with a 2D view box fitted to the cut.',
  schema: {
    properties: {
      input: IN, axis: { type: 'string', enum: ['x', 'y', 'z'], default: 'y', description: 'Normal of the cutting plane (y = horizontal slice)' },
      at: { type: 'number', description: 'Position of the plane along the axis, in model units' },
      fraction: { type: 'number', minimum: 0, maximum: 1, description: 'Position as a fraction of the bounding box along the axis (default 0.5 = the middle) when `at` is not given' },
      count: { type: 'integer', minimum: 1, maximum: 200, default: 1, description: 'Number of evenly spaced slices across the model (ignores at / fraction when > 1)' },
      output: { type: 'string', description: 'VFS path of the SVG (default: <input>.section.svg; with count > 1: <stem>.section-1.svg, …)' },
    },
    required: ['input'],
  },
  examples: ['mesh.section input=part.stl axis=y fraction=0.5', 'mesh.section input=vase.glb axis=y count=12', 'mesh.section input=bracket.obj axis=x at=12.5 output=cut.svg'],
  async run(a) {
    const { geo } = await loadGeo(a.input, { triangles: true }), bb = G.bbox(geo), k = { x: 0, y: 1, z: 2 }[a.axis], n = [0, 0, 0]; n[k] = 1;
    const [u, v] = k === 0 ? [2, 1] : k === 1 ? [0, 2] : [0, 1], sign = k === 2 ? 1 : k === 0 ? -1 : 1; // 2D frame: looking against the axis
    const positions = a.count > 1 ? Array.from({ length: a.count }, (_, i) => bb.min[k] + bb.size[k] * (i + 0.5) / a.count) : [a.at ?? bb.min[k] + bb.size[k] * (a.fraction ?? 0.5)];
    const outputs = [], slices = [], stroke = Math.max(bb.diagonal / 600, 1e-9);
    for (const [i, d] of positions.entries()) {
      const lines = G.section(geo, n, d), polys = lines.map((l) => ({ closed: l.closed, pts: l.points.map((p) => [p[u] * sign, k === 1 ? -p[v] : p[v]]) }));
      let per = 0; const areas = [];
      for (const p of polys) { let A = 0; for (let j = 0; j < p.pts.length; j++) { const q = p.pts[(j + 1) % p.pts.length]; if (j < p.pts.length - 1 || p.closed) per += Math.hypot(q[0] - p.pts[j][0], q[1] - p.pts[j][1]); A += p.pts[j][0] * q[1] - q[0] * p.pts[j][1]; } areas.push(p.closed ? Math.abs(A) / 2 : 0); }
      const inside = (pt, poly) => { let c = false; for (let j = 0, m = poly.length - 1; j < poly.length; m = j++) { const [xi, yi] = poly[j], [xj, yj] = poly[m]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) c = !c; } return c; };
      let area = 0; polys.forEach((p, pi) => { if (!p.closed) return; let depth = 0; polys.forEach((o, oi) => { if (oi !== pi && o.closed && inside(p.pts[0], o.pts)) depth++; }); area += depth % 2 ? -areas[pi] : areas[pi]; });
      const closed = polys.filter((p) => p.closed).length, slice = { at: r(d), outlines: polys.length, closed, open: polys.length - closed, perimeter: r(per), area: r(area) };
      if (polys.length) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of polys) for (const [x, y] of p.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (-y < y0) y0 = -y; if (-y > y1) y1 = -y; }
        const pad = Math.max(x1 - x0, y1 - y0) * 0.04 + stroke, f = (x) => +x.toPrecision(7);
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${f(x0 - pad)} ${f(y0 - pad)} ${f(x1 - x0 + 2 * pad)} ${f(y1 - y0 + 2 * pad)}" width="800">\n<title>section of ${vfs.stat(a.input).path} at ${a.axis} = ${f(d)}</title>\n<path fill="#59e08a" fill-opacity="0.18" fill-rule="evenodd" stroke="#1d7a43" stroke-width="${f(stroke)}" stroke-linejoin="round" d="${polys.map((p) => 'M' + p.pts.map(([x, y]) => `${f(x)} ${f(-y)}`).join('L') + (p.closed ? 'Z' : '')).join(' ')}"/>\n</svg>\n`;
        const path = a.count > 1 ? vfs.unique(`${a.output ? a.output.replace(/\.svg$/i, '') : `${vfs.stemOf(a.input)}.section`}-${i + 1}`, 'svg') : (a.output || vfs.out(undefined, a.input, 'section', 'svg'));
        outputs.push(await vfs.write(path, svg, { mime: 'image/svg+xml' })); slice.path = path;
      } else slice.note = 'the plane does not touch the mesh here';
      slices.push(slice);
    }
    if (!outputs.length) throw new Error(`the plane ${a.axis} = ${positions.map((p) => r(p, 5)).join(', ')} does not cut the mesh, which spans ${a.axis} from ${r(bb.min[k], 5)} to ${r(bb.max[k], 5)}`);
    return a.count > 1 ? { outputs, axis: a.axis, slices } : { output: outputs[0], axis: a.axis, ...slices[0], path: undefined, warning: slices[0].open ? `${slices[0].open} outline(s) are open: the mesh has holes where the plane crosses it, so the area is incomplete (mesh.validate)` : undefined };
  },
});

// ══════════════════════════════════════════════════════ previewer ══
// Any model/* file in the viewport: orbit with the pointer, zoom with the wheel.
let live = null, turn = 0;
M.registerPreviewer(
  (stat) => /^model\//.test(stat.mime || '') || FORMATS.includes(vfs.extOf(stat.path)) || vfs.extOf(stat.path) === 'ifc',
  async (stat, el) => {
    const mine = ++turn; live?.dispose(); live = null; el.replaceChildren();
    const show = async () => {
      el.replaceChildren();
      try {
        const { geo, tex } = await loadLook(stat.path), s = summary(geo);
        if (mine !== turn) return; // another file was opened while this one was parsing
        live = viewer(el, geo, { tex, caption: `${s.vertices} vertices · ${geo.idx ? `${s.triangles} triangles` : 'point cloud'} · ${s.bbox.size.map((x) => r(x, 3)).join(' × ')}` });
      } catch (e) { if (mine !== turn) return; const p = document.createElement('p'); p.className = 'void'; p.textContent = `3D preview unavailable: ${e.message}`; el.appendChild(p); }
    };
    // parsing a very large model blocks the page for seconds: let the human ask for it
    if (stat.bytes > 48 * 1024 * 1024 || stat.triangles > 1.5e6) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = `load 3D view (${M.human(stat.bytes)}${stat.triangles ? `, ${stat.triangles} triangles` : ''})`;
      b.style.cssText = 'font:inherit;color:inherit;background:transparent;border:1px solid currentColor;padding:6px 12px;cursor:pointer'; b.onclick = show; el.appendChild(b); return;
    }
    await show();
  },
);
