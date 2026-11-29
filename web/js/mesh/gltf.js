// μεταμόρφωσις :: mesh/gltf — glTF 2.0 documents: read (GLB or .gltf, Draco / meshopt / quantized / sparse inputs are all
// decoded on load), transform (quantize, re-index, Draco, WebP textures) and write back (GLB or self-contained .gltf, with
// optional EXT_meshopt_compression). A "doc" is { json, acc: [{array, comp, type, norm, count}], images: [{bytes, mime}|null], src }.
// Materials, textures, the node hierarchy, skins and animations pass through untouched.
import { m4 } from './geom.js';
import { dracoEncoder, dracoDecoder, meshoptEncoder, meshoptDecoder, meshoptSimplifier } from './libs.js';

export const CT = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
export const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const compOf = (arr) => +Object.keys(CT).find((k) => arr instanceof CT[k]);
const NORM = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };
const b64decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64encode = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const dirOf = (p) => (p.includes('/') ? p.replace(/[^/]*$/, '') : '');
const dropExt = (json, name) => { for (const k of ['extensionsUsed', 'extensionsRequired']) if (json[k]) { json[k] = json[k].filter((e) => e !== name); if (!json[k].length) delete json[k]; } };
const addExt = (json, name, required) => { (json.extensionsUsed ||= []).includes(name) || json.extensionsUsed.push(name); if (required) (json.extensionsRequired ||= []).includes(name) || json.extensionsRequired.push(name); };
const cleanExt = (o) => { if (o.extensions && !Object.keys(o.extensions).length) delete o.extensions; };

// ───────────────────────────────────────────────────────────── read ──
export function parseContainer(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 12 && dv.getUint32(0, true) === 0x46546c67) {
    const version = dv.getUint32(4, true); if (version !== 2) throw new Error(`GLB version ${version} is not supported (only glTF 2.0)`);
    let o = 12, json = null, bin = null;
    while (o + 8 <= bytes.length) { const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true), body = bytes.subarray(o + 8, o + 8 + len); if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body)); else if (type === 0x004e4942 && !bin) bin = body; o += 8 + len + ((4 - (len % 4)) % 4); }
    if (!json) throw new Error('GLB file has no JSON chunk');
    return { json, bin, container: 'glb' };
  }
  let json; try { json = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { throw new Error(`not a GLB and not valid glTF JSON (${e.message})`); }
  if (!json.asset) throw new Error('JSON file has no "asset" member, so it is not a glTF document');
  return { json, bin: null, container: 'gltf' };
}

/** read(bytes, {path, vfs}) → doc. External .bin / image files are looked up in the VFS next to the document. */
export async function readDoc(bytes, { path = '', vfs } = {}) {
  const { json, bin, container } = parseContainer(bytes), dir = dirOf(path), used = new Set();
  const resource = (uri, what) => {
    if (/^data:/i.test(uri)) { const m = /^data:([^;,]*)?(;base64)?,(.*)$/is.exec(uri); return { bytes: m[2] ? b64decode(m[3]) : new TextEncoder().encode(decodeURIComponent(m[3])), mime: m[1] || '' }; }
    if (/^[a-z][a-z0-9+.-]*:/i.test(uri)) return null; // remote
    const p = dir + decodeURIComponent(uri);
    if (!vfs || !vfs.exists(p)) throw new Error(`the glTF refers to ${what} "${uri}", which is not in the VFS as "${p}" — add it (fs.write / fs.fetch) next to the .gltf, or use a self-contained .glb`);
    return { bytes: vfs.read(p), mime: vfs.stat(p).mime };
  };
  const buffers = (json.buffers || []).map((b, i) => {
    if (b.extensions?.EXT_meshopt_compression?.fallback && !b.uri) return null;
    if (!b.uri) { if (i === 0 && bin) return bin; return null; }
    const r = resource(b.uri, `buffer ${i}`); if (!r) throw new Error(`buffer ${i} is a remote URL (${b.uri.slice(0, 80)}); fetch it into the VFS first`);
    return r.bytes;
  });
  // buffer views, decoding EXT_meshopt_compression
  let mo = null;
  const views = [];
  for (const [i, bv] of (json.bufferViews || []).entries()) {
    const ext = bv.extensions?.EXT_meshopt_compression;
    if (ext) {
      mo ||= await meshoptDecoder(); used.add('meshopt');
      const src = buffers[ext.buffer]; if (!src) throw new Error(`bufferView ${i}: meshopt source buffer ${ext.buffer} is missing`);
      const out = new Uint8Array(ext.count * ext.byteStride);
      mo.decodeGltfBuffer(out, ext.count, ext.byteStride, src.subarray(ext.byteOffset || 0, (ext.byteOffset || 0) + ext.byteLength), ext.mode, ext.filter || 'NONE');
      views.push({ bytes: out, stride: bv.byteStride });
    } else {
      const src = buffers[bv.buffer]; if (!src) { views.push(null); continue; }
      views.push({ bytes: src.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength), stride: bv.byteStride });
    }
  }
  const fromView = (view, byteOffset, comp, nc, count, what) => {
    const T = CT[comp]; if (!T) throw new Error(`${what}: unknown componentType ${comp}`);
    const cs = T.BYTES_PER_ELEMENT, es = cs * nc, out = new T(count * nc);
    if (!view) throw new Error(`${what}: its bufferView has no data`);
    const stride = view.stride || es, src = view.bytes, o8 = new Uint8Array(out.buffer);
    if (byteOffset + (count - 1) * stride + es > src.length && count) throw new Error(`${what}: reads past the end of its bufferView (file is truncated or corrupt)`);
    if (stride === es) o8.set(src.subarray(byteOffset, byteOffset + count * es));
    else for (let i = 0; i < count; i++) o8.set(src.subarray(byteOffset + i * stride, byteOffset + i * stride + es), i * es);
    return out;
  };
  const acc = (json.accessors || []).map((a, i) => {
    const nc = NC[a.type]; if (!nc) throw new Error(`accessor ${i}: unknown type ${a.type}`);
    let array = a.bufferView !== undefined ? fromView(views[a.bufferView], a.byteOffset || 0, a.componentType, nc, a.count, `accessor ${i}`) : new CT[a.componentType](a.count * nc);
    if (a.sparse) {
      array = array.slice(); const s = a.sparse;
      const ix = fromView(views[s.indices.bufferView], s.indices.byteOffset || 0, s.indices.componentType, 1, s.count, `accessor ${i} sparse indices`);
      const vals = fromView(views[s.values.bufferView], s.values.byteOffset || 0, a.componentType, nc, s.count, `accessor ${i} sparse values`);
      for (let k = 0; k < s.count; k++) for (let j = 0; j < nc; j++) array[ix[k] * nc + j] = vals[k * nc + j];
      used.add('sparse');
    }
    return { array, comp: a.componentType, type: a.type, norm: !!a.normalized, count: a.count };
  });
  // Draco primitives
  let quantized = false;
  for (const mesh of json.meshes || []) for (const prim of mesh.primitives) {
    const ext = prim.extensions?.KHR_draco_mesh_compression;
    if (ext) {
      used.add('draco');
      const view = views[ext.bufferView]; if (!view) throw new Error('a Draco primitive points at a missing bufferView');
      const want = Object.entries(ext.attributes).map(([name, id]) => ({ name, id, ctor: CT[acc[prim.attributes[name]].comp], nc: NC[acc[prim.attributes[name]].type] }));
      const d = await dracoDecode(view.bytes, want);
      for (const w of want) { const a = acc[prim.attributes[w.name]]; a.array = d.attributes[w.name]; a.count = d.points; }
      if (d.indices) {
        if (prim.indices === undefined) { prim.indices = acc.length; json.accessors.push({ componentType: 5125, type: 'SCALAR', count: d.indices.length }); acc.push({ array: d.indices, comp: 5125, type: 'SCALAR', norm: false, count: d.indices.length }); }
        else { const a = acc[prim.indices]; a.array = new CT[a.comp](d.indices); a.count = d.indices.length; }
      }
      delete prim.extensions.KHR_draco_mesh_compression; cleanExt(prim);
    }
    for (const [name, ai] of Object.entries(prim.attributes)) if (/^(POSITION|NORMAL|TANGENT|TEXCOORD)/.test(name) && acc[ai].comp !== 5126) quantized = true;
  }
  if (quantized) used.add('quantization');
  const images = (json.images || []).map((im, i) => {
    if (im.bufferView !== undefined) { const v = views[im.bufferView]; return v ? { bytes: v.bytes.slice(), mime: im.mimeType || '' } : null; }
    if (im.uri) { const r = resource(im.uri, `image ${i}`); return r ? { bytes: r.bytes, mime: im.mimeType || r.mime } : null; }
    return null;
  });
  // strip the storage layer: it is rebuilt on write
  for (const [i, a] of (json.accessors || []).entries()) { delete a.bufferView; delete a.byteOffset; delete a.sparse; a.count = acc[i].count; }
  for (const [i, im] of (json.images || []).entries()) if (images[i]) { delete im.bufferView; delete im.uri; if (images[i].mime) im.mimeType = images[i].mime; }
  delete json.bufferViews; delete json.buffers;
  for (const e of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression']) dropExt(json, e);
  return { json, acc, images, src: { container, bytes: bytes.length, compression: [...used] } };
}

// ──────────────────────────────────────────────────────────── draco ──
const DRACO_BITS = { POSITION: 14, NORMAL: 10, TEX_COORD: 12, COLOR: 8, GENERIC: 12 };
const dracoKind = (name) => (name === 'POSITION' ? 'POSITION' : name === 'NORMAL' ? 'NORMAL' : /^TEXCOORD/.test(name) ? 'TEX_COORD' : /^COLOR/.test(name) ? 'COLOR' : 'GENERIC');
/** attributes: [{name, array, nc}], indices: Uint32Array | null (null = point cloud) → {bytes, ids: {name: id}} */
export async function dracoEncode(attributes, indices, { bits = {}, level = 7, sequential = false } = {}) {
  const m = await dracoEncoder(), enc = new m.Encoder(), tri = !!indices, builder = tri ? new m.MeshBuilder() : new m.PointCloudBuilder(), mesh = tri ? new m.Mesh() : new m.PointCloud(), out = new m.DracoInt8Array();
  try {
    const points = attributes[0].array.length / attributes[0].nc, ids = {};
    if (tri) builder.AddFacesToMesh(mesh, indices.length / 3, indices instanceof Uint32Array ? indices : Uint32Array.from(indices));
    for (const a of attributes) {
      const kind = dracoKind(a.name), fn = { Float32Array: 'AddFloatAttribute', Uint8Array: 'AddUInt8Attribute', Int8Array: 'AddInt8Attribute', Uint16Array: 'AddUInt16Attribute', Int16Array: 'AddInt16Attribute', Uint32Array: 'AddUInt32Attribute' }[a.array.constructor.name];
      if (!fn) throw new Error(`Draco cannot store attribute ${a.name} of type ${a.array.constructor.name}`);
      const id = builder[fn](mesh, m[kind], points, a.nc, a.array);
      if (id < 0) throw new Error(`Draco rejected attribute ${a.name}`);
      ids[a.name] = id;
    }
    for (const k of Object.keys(DRACO_BITS)) enc.SetAttributeQuantization(m[k], bits[k] ?? DRACO_BITS[k]);
    const speed = 10 - Math.max(0, Math.min(10, level)); enc.SetSpeedOptions(speed, speed);
    if (tri) enc.SetEncodingMethod(sequential ? m.MESH_SEQUENTIAL_ENCODING : m.MESH_EDGEBREAKER_ENCODING);
    const len = tri ? enc.EncodeMeshToDracoBuffer(mesh, out) : enc.EncodePointCloudToDracoBuffer(mesh, false, out);
    if (!(len > 0)) throw new Error('the Draco encoder produced no data (degenerate or empty geometry?)');
    const bytes = new Uint8Array(len); for (let i = 0; i < len; i++) bytes[i] = out.GetValue(i);
    return { bytes, ids };
  } finally { m.destroy(out); m.destroy(mesh); m.destroy(builder); m.destroy(enc); }
}
/** want: [{name, id, ctor, nc}] or null = discover POSITION / NORMAL / COLOR / TEX_COORD → {points, indices|null, attributes: {name: typed array}} */
export async function dracoDecode(bytes, want) {
  const m = await dracoDecoder(), dec = new m.Decoder(), buf = new m.DecoderBuffer();
  let geom = null;
  try {
    buf.Init(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes.byteLength);
    const type = dec.GetEncodedGeometryType(buf), tri = type === m.TRIANGULAR_MESH;
    if (!tri && type !== m.POINT_CLOUD) throw new Error('not a Draco stream (neither a mesh nor a point cloud)');
    geom = tri ? new m.Mesh() : new m.PointCloud();
    const st = tri ? dec.DecodeBufferToMesh(buf, geom) : dec.DecodeBufferToPointCloud(buf, geom);
    if (!st.ok() || !geom.ptr) throw new Error(`Draco decoding failed: ${st.error_msg()}`);
    const points = geom.num_points(), DT = { Float32Array: m.DT_FLOAT32, Uint8Array: m.DT_UINT8, Int8Array: m.DT_INT8, Uint16Array: m.DT_UINT16, Int16Array: m.DT_INT16, Uint32Array: m.DT_UINT32 };
    if (!want) {
      want = [];
      for (const [name, kind, ctor] of [['POSITION', m.POSITION, Float32Array], ['NORMAL', m.NORMAL, Float32Array], ['COLOR_0', m.COLOR, Float32Array], ['TEXCOORD_0', m.TEX_COORD, Float32Array]]) { const id = dec.GetAttributeId(geom, kind); if (id >= 0) want.push({ name, attr: dec.GetAttribute(geom, id), ctor }); }
    }
    const attributes = {}, info = {};
    for (const w of want) {
      const att = w.attr || dec.GetAttributeByUniqueId(geom, w.id); if (!att || !att.ptr) throw new Error(`Draco stream has no attribute for ${w.name}`);
      const nc = att.num_components(), n = points * nc, T = w.ctor, len = n * T.BYTES_PER_ELEMENT, ptr = m._malloc(len);
      dec.GetAttributeDataArrayForAllPoints(geom, att, DT[T.name], len, ptr);
      const all = new T(m.HEAPU8.buffer.slice(ptr, ptr + len)); m._free(ptr);
      info[w.name] = { nc, dataType: att.data_type?.() };
      if (w.nc && w.nc !== nc) { const cut = new T(points * w.nc); for (let i = 0; i < points; i++) for (let j = 0; j < Math.min(nc, w.nc); j++) cut[i * w.nc + j] = all[i * nc + j]; attributes[w.name] = cut; } else attributes[w.name] = all;
    }
    let indices = null;
    if (tri) { const n = geom.num_faces() * 3, ptr = m._malloc(n * 4); dec.GetTrianglesUInt32Array(geom, n * 4, ptr); indices = new Uint32Array(m.HEAPU8.buffer.slice(ptr, ptr + n * 4)); m._free(ptr); }
    return { points, indices, attributes, info };
  } finally { if (geom) m.destroy(geom); m.destroy(buf); m.destroy(dec); }
}

// ─────────────────────────────────────────────── document utilities ──
/** push a new accessor, return its index */
export function addAccessor(doc, array, type, norm = false) {
  const comp = compOf(array), count = array.length / NC[type];
  doc.json.accessors ||= []; doc.json.accessors.push({ componentType: comp, type, count, ...(norm ? { normalized: true } : {}) });
  doc.acc.push({ array, comp, type, norm, count });
  return doc.acc.length - 1;
}
/** values as Float32 with normalisation applied (what a renderer would see) */
export function floats(a) {
  if (a.comp === 5126) return a.array;
  const out = new Float32Array(a.array.length);
  if (!a.norm) { out.set(a.array); return out; }
  const k = NORM[a.comp], signed = a.comp === 5120 || a.comp === 5122;
  for (let i = 0; i < out.length; i++) { const v = a.array[i] / k; out[i] = signed && v < -1 ? -1 : v; }
  return out;
}
const eachAccessorRef = (json, fn) => {
  for (const mesh of json.meshes || []) for (const p of mesh.primitives) {
    for (const k of Object.keys(p.attributes)) p.attributes[k] = fn(p.attributes[k], 'attribute', k);
    if (p.indices !== undefined) p.indices = fn(p.indices, 'index');
    for (const t of p.targets || []) for (const k of Object.keys(t)) t[k] = fn(t[k], 'attribute', k);
  }
  for (const s of json.skins || []) if (s.inverseBindMatrices !== undefined) s.inverseBindMatrices = fn(s.inverseBindMatrices, 'other');
  for (const a of json.animations || []) for (const s of a.samplers) { s.input = fn(s.input, 'other', 'INPUT'); s.output = fn(s.output, 'other'); }
  for (const n of json.nodes || []) { const inst = n.extensions?.EXT_mesh_gpu_instancing?.attributes; if (inst) for (const k of Object.keys(inst)) inst[k] = fn(inst[k], 'other'); }
};
/** drop accessors nothing refers to */
export function gc(doc) {
  const n = doc.acc.length, used = new Uint8Array(n); eachAccessorRef(doc.json, (i) => { used[i] = 1; return i; });
  const map = new Int32Array(n).fill(-1); let k = 0; for (let i = 0; i < n; i++) if (used[i]) map[i] = k++;
  if (k === n) return 0;
  doc.acc = doc.acc.filter((_, i) => used[i]); doc.json.accessors = doc.json.accessors.filter((_, i) => used[i]);
  eachAccessorRef(doc.json, (i) => map[i]);
  return n - k;
}
/** unique primitives (identical accessor sets are processed once and stay shared) */
function uniquePrims(doc) {
  const seen = new Map(), uniques = [], dupes = [];
  for (const [mi, mesh] of (doc.json.meshes || []).entries()) for (const [pi, prim] of mesh.primitives.entries()) {
    const sig = JSON.stringify([prim.attributes, prim.indices, prim.targets, prim.mode]);
    if (seen.has(sig)) dupes.push({ prim, first: seen.get(sig) }); else { seen.set(sig, prim); uniques.push({ prim, mesh, mi, pi }); }
  }
  const share = () => { for (const { prim, first } of dupes) { prim.attributes = { ...first.attributes }; if (first.indices !== undefined) prim.indices = first.indices; else delete prim.indices; if (first.targets) prim.targets = first.targets.map((t) => ({ ...t })); } };
  return { uniques, dupes, share };
}
const isTriangles = (p) => (p.mode === undefined || p.mode === 4);

export function docStats(doc) {
  const j = doc.json; let prims = 0, tris = 0, verts = 0, points = 0; const counted = new Set(), modes = {};
  for (const mesh of j.meshes || []) for (const p of mesh.primitives) {
    prims++; const mode = p.mode ?? 4; modes[mode] = (modes[mode] || 0) + 1;
    const pa = p.attributes.POSITION, vc = pa !== undefined ? doc.acc[pa].count : 0, ic = p.indices !== undefined ? doc.acc[p.indices].count : vc;
    if (mode === 4) tris += Math.floor(ic / 3); else if (mode === 5 || mode === 6) tris += Math.max(0, ic - 2); else if (mode === 0) points += ic;
    if (pa !== undefined && !counted.has(pa)) { counted.add(pa); verts += vc; }
  }
  return { scenes: (j.scenes || []).length, nodes: (j.nodes || []).length, meshes: (j.meshes || []).length, primitives: prims, triangles: tris, vertices: verts, points: points || undefined,
    materials: (j.materials || []).length, textures: (j.textures || []).length, images: (j.images || []).length, animations: (j.animations || []).length, skins: (j.skins || []).length, cameras: (j.cameras || []).length };
}

// ──────────────────────────────────────────────────────── transforms ──
/**
 * Rebuild every triangle primitive's vertex and index buffers: weld identical vertices, simplify, and reorder for the
 * vertex cache and for sequential fetch (which is also what makes meshopt compression effective).
 * o: {weld, simplify: {ratio, error, lockBorder} | null, reorder}
 */
export async function reindex(doc, o = {}) {
  const enc = o.reorder !== false ? await meshoptEncoder() : null, simp = o.simplify ? await meshoptSimplifier() : null;
  const report = { primitives: 0, verticesBefore: 0, verticesAfter: 0, trianglesBefore: 0, trianglesAfter: 0, skipped: 0, simplifyError: 0 };
  // primitives that draw from the same vertex streams are handled together, so the streams stay shared
  const groups = new Map();
  for (const mesh of doc.json.meshes || []) for (const prim of mesh.primitives) {
    if (!isTriangles(prim) || prim.attributes.POSITION === undefined) { report.skipped++; continue; }
    const key = JSON.stringify([prim.attributes, prim.targets]); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(prim);
  }
  for (const prims of groups.values()) {
    const first = prims[0], streams = Object.entries(first.attributes).map(([name, ai]) => ({ t: -1, name, a: doc.acc[ai] }));
    (first.targets || []).forEach((t, ti) => { for (const [name, ai] of Object.entries(t)) streams.push({ t: ti, name, a: doc.acc[ai] }); });
    let count = streams[0].a.count;
    if (streams.some((s) => s.a.count !== count)) { report.skipped += prims.length; continue; }
    // distinct index buffers in this group (primitives with the same one stay identical)
    const lists = new Map();
    for (const p of prims) { const k = p.indices === undefined ? 'none' : p.indices; if (!lists.has(k)) { let idx = p.indices !== undefined ? Uint32Array.from(doc.acc[p.indices].array) : Uint32Array.from({ length: count }, (_, i) => i); idx = idx.subarray(0, idx.length - (idx.length % 3)); lists.set(k, { idx, prims: [] }); report.trianglesBefore += idx.length / 3; } lists.get(k).prims.push(p); }
    report.primitives += prims.length; report.verticesBefore += count;
    let arrays = streams.map((s) => s.a.array);
    const remapAll = (remap, n) => { arrays = arrays.map((arr, k) => { const nc = NC[streams[k].a.type], out = new arr.constructor(n * nc); for (let i = 0; i < remap.length; i++) { const t = remap[i]; if (t === 0xffffffff) continue; for (let j = 0; j < nc; j++) out[t * nc + j] = arr[i * nc + j]; } return out; }); for (const l of lists.values()) for (let i = 0; i < l.idx.length; i++) l.idx[i] = remap[l.idx[i]]; count = n; };
    if (o.weld !== false) {
      const map = new Map(), remap = new Uint32Array(count), bytes = arrays.map((arr, k) => ({ b: new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), es: arr.BYTES_PER_ELEMENT * NC[streams[k].a.type] })); let n = 0;
      for (let i = 0; i < count; i++) { let key = ''; for (const s of bytes) key += String.fromCharCode.apply(null, s.b.subarray(i * s.es, (i + 1) * s.es)); let id = map.get(key); if (id === undefined) { id = n++; map.set(key, id); } remap[i] = id; }
      if (n < count) remapAll(remap, n);
    }
    if (simp && !first.targets) {
      const pk = streams.findIndex((s) => s.t < 0 && s.name === 'POSITION'), nk = streams.findIndex((s) => s.t < 0 && s.name === 'NORMAL');
      const pos = Float32Array.from(floats({ ...streams[pk].a, array: arrays[pk] })), nrm = nk >= 0 ? Float32Array.from(floats({ ...streams[nk].a, array: arrays[nk] })) : null, flags = o.simplify.lockBorder ? ['LockBorder'] : [];
      for (const l of lists.values()) {
        if (l.idx.length < 12) continue; const target = Math.max(3, Math.floor(l.idx.length / 3 * o.simplify.ratio) * 3);
        const res = nrm ? simp.simplifyWithAttributes(l.idx, pos, 3, nrm, 3, [0.5, 0.5, 0.5], null, target, o.simplify.error ?? 0.01, flags) : simp.simplify(l.idx, pos, 3, target, o.simplify.error ?? 0.01, flags);
        l.idx = Uint32Array.from(res[0]); report.simplifyError = Math.max(report.simplifyError, res[1]);
      }
    }
    if (enc) for (const l of lists.values()) { // triangle order for the vertex cache, expressed in the shared numbering
      if (!l.idx.length) continue; const copy = l.idx.slice(), [remap] = enc.reorderMesh(copy, true, false), inv = new Uint32Array(count);
      for (let i = 0; i < remap.length; i++) if (remap[i] !== 0xffffffff) inv[remap[i]] = i;
      for (let i = 0; i < copy.length; i++) l.idx[i] = inv[copy[i]];
    }
    { // vertex order = order of first use; unused vertices go
      const remap = new Uint32Array(count).fill(0xffffffff); let n = 0;
      for (const l of lists.values()) for (let i = 0; i < l.idx.length; i++) if (remap[l.idx[i]] === 0xffffffff) remap[l.idx[i]] = n++;
      let same = n === count; if (same) for (let i = 0; i < count; i++) if (remap[i] !== i) { same = false; break; }
      if (!same) remapAll(remap, n);
    }
    const accs = streams.map((s, k) => addAccessor(doc, arrays[k], s.a.type, s.a.norm));
    for (const l of lists.values()) {
      const ia = addAccessor(doc, count <= 65535 ? Uint16Array.from(l.idx) : l.idx, 'SCALAR'); report.trianglesAfter += l.idx.length / 3;
      for (const p of l.prims) { streams.forEach((s, k) => { if (s.t < 0) p.attributes[s.name] = accs[k]; else p.targets[s.t][s.name] = accs[k]; }); p.indices = ia; }
    }
    report.verticesAfter += count;
  }
  gc(doc);
  return report;
}

/** KHR_mesh_quantization: positions → uint16 (dequantised by the node transform), normals/tangents → int8, uv ∈ [0,1] → uint16, colours → uint8 */
export function quantize(doc, o = {}) {
  const json = doc.json, bits = { position: 14, normal: 8, texcoord: 12, color: 8, ...o };
  const report = { positions: 0, normals: 0, tangents: 0, texcoords: 0, colors: 0, keptFloat: [] };
  const posUse = new Map(); // POSITION accessor → set of meshes
  (json.meshes || []).forEach((mesh, mi) => mesh.primitives.forEach((p) => { const a = p.attributes.POSITION; if (a !== undefined) { if (!posUse.has(a)) posUse.set(a, new Set()); posUse.get(a).add(mi); } }));
  const skinned = new Set(), instanced = new Set(), nodesOf = new Map();
  (json.nodes || []).forEach((n, ni) => { if (n.mesh === undefined) return; if (n.skin !== undefined) skinned.add(n.mesh); if (n.extensions?.EXT_mesh_gpu_instancing) instanced.add(n.mesh); if (!nodesOf.has(n.mesh)) nodesOf.set(n.mesh, []); nodesOf.get(n.mesh).push(ni); });
  const animated = new Set(); for (const a of json.animations || []) for (const c of a.channels) if (c.target?.node !== undefined) animated.add(c.target.node);
  const cache = new Map(), conv = (ai, kind, fn) => { const k = `${ai}:${kind}`; if (!cache.has(k)) cache.set(k, fn(doc.acc[ai])); return cache.get(k); };
  const toNorm = (a, nbits, signed) => {
    const wide = nbits > 8, T = signed ? (wide ? Int16Array : Int8Array) : (wide ? Uint16Array : Uint8Array), full = signed ? (wide ? 32767 : 127) : (wide ? 65535 : 255);
    const levels = signed ? 2 ** (nbits - 1) - 1 : 2 ** nbits - 1, out = new T(a.array.length), src = a.array;
    for (let i = 0; i < src.length; i++) { const v = Math.max(signed ? -1 : 0, Math.min(1, src[i])); out[i] = Math.round(Math.round(v * levels) / levels * full); }
    return addAccessor(doc, out, a.type, true);
  };
  (json.meshes || []).forEach((mesh, mi) => {
    const prims = mesh.primitives, pAcc = [...new Set(prims.map((p) => p.attributes.POSITION).filter((a) => a !== undefined))];
    const why = skinned.has(mi) ? 'skinned' : instanced.has(mi) ? 'instanced' : prims.some((p) => p.targets) ? 'morph targets' : pAcc.some((a) => posUse.get(a).size > 1) ? 'shares vertex data with another mesh' : pAcc.some((a) => doc.acc[a].comp !== 5126 || doc.acc[a].type !== 'VEC3') ? 'already quantized' : !nodesOf.has(mi) ? 'not placed by any node' : null;
    if (bits.position && pAcc.length && !why) {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (const a of pAcc) { const p = doc.acc[a].array; for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { if (p[i + k] < min[k]) min[k] = p[i + k]; if (p[i + k] > max[k]) max[k] = p[i + k]; } }
      const ext = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1, levels = 2 ** Math.min(16, bits.position) - 1, s = ext / levels;
      const map = new Map();
      for (const a of pAcc) { const p = doc.acc[a].array, q = new Uint16Array(p.length); for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) q[i + k] = Math.round((p[i + k] - min[k]) / s); map.set(a, addAccessor(doc, q, 'VEC3')); report.positions++; }
      for (const p of prims) if (p.attributes.POSITION !== undefined) p.attributes.POSITION = map.get(p.attributes.POSITION);
      const D = m4.mul(m4.translate(...min), m4.scale(s, s, s));
      for (const ni of nodesOf.get(mi)) {
        const n = json.nodes[ni];
        if (n.children?.length || animated.has(ni)) { json.nodes.push({ mesh: mi, translation: min.slice(), scale: [s, s, s], ...(n.weights ? { weights: n.weights } : {}) }); delete n.mesh; (n.children ||= []).push(json.nodes.length - 1); }
        else if (n.matrix) n.matrix = m4.mul(n.matrix, D);
        else { const M = m4.fromTRS(n.translation, n.rotation, n.scale); n.translation = [M[0] * min[0] + M[4] * min[1] + M[8] * min[2] + M[12], M[1] * min[0] + M[5] * min[1] + M[9] * min[2] + M[13], M[2] * min[0] + M[6] * min[1] + M[10] * min[2] + M[14]]; n.scale = (n.scale || [1, 1, 1]).map((v) => v * s); }
      }
    } else if (bits.position && pAcc.length && why !== 'already quantized') report.keptFloat.push(`${mesh.name || `mesh ${mi}`}: positions (${why})`);
    for (const p of prims) for (const [name, ai] of Object.entries(p.attributes)) {
      const a = doc.acc[ai]; if (a.comp !== 5126) continue;
      if (name === 'NORMAL' && bits.normal) { p.attributes[name] = conv(ai, 'n', (x) => toNorm(x, Math.min(16, bits.normal), true)); report.normals++; }
      else if (name === 'TANGENT' && bits.normal) { p.attributes[name] = conv(ai, 't', (x) => toNorm(x, Math.min(16, bits.normal), true)); report.tangents++; }
      else if (/^TEXCOORD_/.test(name) && bits.texcoord) {
        let ok = true; for (let i = 0; i < a.array.length; i++) if (!(a.array[i] >= 0 && a.array[i] <= 1)) { ok = false; break; }
        if (ok) { p.attributes[name] = conv(ai, 'u', (x) => toNorm(x, Math.min(16, bits.texcoord), false)); report.texcoords++; } else if (!report.keptFloat.includes(`${name} outside 0…1 (tiling)`)) report.keptFloat.push(`${name} outside 0…1 (tiling)`);
      } else if (/^COLOR_/.test(name) && bits.color) { p.attributes[name] = conv(ai, 'c', (x) => toNorm(x, Math.min(16, bits.color), false)); report.colors++; }
    }
  });
  gc(doc);
  if (!report.keptFloat.length) delete report.keptFloat;
  return report;
}

/** store every quantized vertex attribute as float again (values unchanged, so node transforms stay valid) */
export function dequantize(doc) {
  let n = 0; const cache = new Map();
  for (const mesh of doc.json.meshes || []) for (const p of mesh.primitives) for (const where of [p.attributes, ...(p.targets || [])]) for (const [name, ai] of Object.entries(where)) {
    const a = doc.acc[ai]; if (a.comp === 5126 || /^JOINTS/.test(name)) continue;
    if (!cache.has(ai)) { cache.set(ai, addAccessor(doc, Float32Array.from(floats(a)), a.type)); n++; }
    where[name] = cache.get(ai);
  }
  gc(doc);
  return n;
}

/** KHR_draco_mesh_compression on every indexed triangle primitive without morph targets. Returns a report; the blobs ride on doc.draco. */
export async function dracoCompress(doc, o = {}) {
  const report = { primitives: 0, skipped: [], bytes: 0 }; doc.draco = new Map();
  const bits = { POSITION: o.position ?? 14, NORMAL: o.normal ?? 10, TEX_COORD: o.texcoord ?? 12, COLOR: o.color ?? 8, GENERIC: o.generic ?? 12 };
  const pending = [], U = uniquePrims(doc);
  for (const { prim, mesh, mi, pi } of U.uniques) {
    if (!isTriangles(prim) || prim.attributes.POSITION === undefined) { report.skipped.push(`${mesh.name || `mesh ${mi}`}/${pi}: not a triangle list`); continue; }
    if (prim.targets) { report.skipped.push(`${mesh.name || `mesh ${mi}`}/${pi}: morph targets`); continue; }
    pending.push({ prim, mi, pi });
  }
  const done = new Map();
  for (const { prim } of pending) {
    const names = Object.keys(prim.attributes), count = doc.acc[prim.attributes.POSITION].count;
    let idx = prim.indices !== undefined ? Uint32Array.from(doc.acc[prim.indices].array) : Uint32Array.from({ length: count }, (_, i) => i);
    idx = idx.subarray(0, idx.length - (idx.length % 3));
    // only the vertices this primitive uses
    const remap = new Uint32Array(count).fill(0xffffffff); let n = 0; for (let i = 0; i < idx.length; i++) { if (remap[idx[i]] === 0xffffffff) remap[idx[i]] = n++; idx[i] = remap[idx[i]]; }
    const attrs = names.map((name) => { const a = doc.acc[prim.attributes[name]], nc = NC[a.type], arr = new a.array.constructor(n * nc); for (let i = 0; i < count; i++) if (remap[i] !== 0xffffffff) for (let j = 0; j < nc; j++) arr[remap[i] * nc + j] = a.array[i * nc + j]; return { name, array: arr, nc, a }; });
    const { bytes, ids } = await dracoEncode(attrs, idx, { bits, level: o.level ?? 7 });
    // decode what we just wrote: the accessors must describe exactly what a loader will get back
    const back = await dracoDecode(bytes, attrs.map((t) => ({ name: t.name, id: ids[t.name], ctor: t.array.constructor, nc: t.nc })));
    for (const t of attrs) { prim.attributes[t.name] = addAccessor(doc, back.attributes[t.name], t.a.type, t.a.norm); doc.acc[prim.attributes[t.name]].noView = true; }
    prim.indices = addAccessor(doc, back.points <= 65535 ? Uint16Array.from(back.indices) : back.indices, 'SCALAR'); doc.acc[prim.indices].noView = true;
    done.set(prim, { bytes, ids }); report.primitives++; report.bytes += bytes.length;
  }
  U.share();
  for (const { prim, first } of U.dupes) if (done.has(first)) done.set(prim, done.get(first));
  doc.draco = done;
  gc(doc);
  if (!report.skipped.length) delete report.skipped;
  return report;
}

/** re-encode PNG / JPEG textures as WebP (EXT_texture_webp) when that is smaller; optional downscale */
export async function texturesToWebp(doc, { quality = 0.85, maxSize = 0 } = {}) {
  const report = { images: (doc.images || []).length, converted: 0, resized: 0, bytesBefore: 0, bytesAfter: 0 };
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') { report.note = 'this browser cannot re-encode images off screen; textures kept as they are'; return report; }
  for (const [i, im] of doc.images.entries()) {
    if (!im) continue; report.bytesBefore += im.bytes.length;
    if (!/png|jpe?g/.test(im.mime) && !(im.mime === 'image/webp' && maxSize)) { report.bytesAfter += im.bytes.length; continue; }
    let bmp; try { bmp = await createImageBitmap(new Blob([im.bytes], { type: im.mime })); } catch { report.bytesAfter += im.bytes.length; continue; }
    const k = maxSize && Math.max(bmp.width, bmp.height) > maxSize ? maxSize / Math.max(bmp.width, bmp.height) : 1, w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const c = new OffscreenCanvas(w, h); c.getContext('2d').drawImage(bmp, 0, 0, w, h); bmp.close?.();
    const blob = await c.convertToBlob({ type: 'image/webp', quality });
    if (blob.type !== 'image/webp') { report.note = 'this browser cannot encode WebP; textures kept as they are'; report.bytesAfter += im.bytes.length; continue; }
    if (blob.size >= im.bytes.length && k === 1) { report.bytesAfter += im.bytes.length; continue; }
    doc.images[i] = { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/webp' }; doc.json.images[i].mimeType = 'image/webp';
    report.converted++; if (k < 1) report.resized++; report.bytesAfter += blob.size;
  }
  let any = false;
  for (const t of doc.json.textures || []) {
    const src = t.source ?? t.extensions?.EXT_texture_webp?.source;
    if (src !== undefined && doc.images[src]?.mime === 'image/webp') { (t.extensions ||= {}).EXT_texture_webp = { source: src }; delete t.source; any = true; }
  }
  if (any) addExt(doc.json, 'EXT_texture_webp', true);
  return report;
}

// ──────────────────────────────────────────────────────────── write ──
/** write(doc, {container: 'glb' | 'gltf', meshopt: bool}) → {bytes, mime, layout} */
export async function writeDoc(doc, { container = 'glb', meshopt = false } = {}) {
  const json = JSON.parse(JSON.stringify(doc.json)), enc = meshopt ? await meshoptEncoder() : null;
  const role = new Array(doc.acc.length).fill('other'), triIndex = new Uint8Array(doc.acc.length), isPos = new Uint8Array(doc.acc.length);
  eachAccessorRef(json, (i, kind, name) => { if (kind !== 'other') role[i] = kind; if (name === 'POSITION' || name === 'INPUT') isPos[i] = 1; return i; });
  for (const mesh of json.meshes || []) for (const p of mesh.primitives) if (p.indices !== undefined && isTriangles(p) && doc.acc[p.indices].count % 3 === 0) triIndex[p.indices] = 1;
  const chunks = [], views = []; let size = 0, fallback = 0, raw = 0, packed = 0;
  const put = (bytes) => { const pad = (4 - (size % 4)) % 4; if (pad) { chunks.push(new Uint8Array(pad)); size += pad; } const at = size; chunks.push(bytes); size += bytes.length; return at; };
  const layout = { vertexBytes: 0, indexBytes: 0, otherBytes: 0, imageBytes: 0, dracoBytes: 0 };
  json.accessors = json.accessors || [];
  doc.acc.forEach((a, i) => {
    const ja = json.accessors[i]; ja.componentType = a.comp; ja.type = a.type; ja.count = a.count; if (a.norm) ja.normalized = true; else delete ja.normalized;
    const nc = NC[a.type];
    if ((ja.min || ja.max || isPos[i]) && a.count) { // POSITION and animation times must declare min/max; others keep theirs, recomputed
      const min = new Array(nc).fill(Infinity), max = new Array(nc).fill(-Infinity);
      for (let k = 0; k < a.array.length; k++) { const v = a.array[k], c = k % nc; if (v < min[c]) min[c] = v; if (v > max[c]) max[c] = v; }
      ja.min = a.comp === 5126 ? min.map(Math.fround) : min; ja.max = a.comp === 5126 ? max.map(Math.fround) : max;
    } else { delete ja.min; delete ja.max; }
    if (a.noView || !a.count) return;
    let arr = a.array;
    if (role[i] === 'index' && meshopt && a.comp === 5121) { arr = Uint16Array.from(arr); ja.componentType = 5123; }
    const es = arr.BYTES_PER_ELEMENT * nc, stride = role[i] === 'attribute' ? (es + 3) & ~3 : es;
    let bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    if (stride !== es) { const padded = new Uint8Array(a.count * stride); for (let k = 0; k < a.count; k++) padded.set(bytes.subarray(k * es, (k + 1) * es), k * stride); bytes = padded; }
    const view = { buffer: 0, byteLength: bytes.length };
    if (role[i] === 'attribute') { view.byteStride = stride; view.target = 34962; layout.vertexBytes += bytes.length; } else if (role[i] === 'index') { view.target = 34963; layout.indexBytes += bytes.length; } else layout.otherBytes += bytes.length;
    const mode = role[i] === 'index' ? (triIndex[i] ? 'TRIANGLES' : 'INDICES') : (stride % 4 === 0 && stride <= 256 ? 'ATTRIBUTES' : null);
    if (enc && mode) {
      const comp = enc.encodeGltfBuffer(bytes, a.count, stride, mode);
      view.buffer = 1; view.byteOffset = fallback; fallback += (bytes.length + 3) & ~3;
      view.extensions = { EXT_meshopt_compression: { buffer: 0, byteOffset: put(comp), byteLength: comp.length, byteStride: stride, count: a.count, mode } };
      raw += bytes.length; packed += comp.length;
    } else view.byteOffset = put(bytes);
    ja.bufferView = views.length; views.push(view);
  });
  // Draco blobs
  if (doc.draco?.size) {
    const src = []; for (const mesh of doc.json.meshes || []) for (const p of mesh.primitives) src.push(p);
    const dst = []; for (const mesh of json.meshes || []) for (const p of mesh.primitives) dst.push(p);
    const placed = new Map();
    src.forEach((p, k) => {
      const d = doc.draco.get(p); if (!d) return;
      if (!placed.has(d)) { placed.set(d, views.length); views.push({ buffer: 0, byteOffset: put(d.bytes), byteLength: d.bytes.length }); layout.dracoBytes += d.bytes.length; }
      (dst[k].extensions ||= {}).KHR_draco_mesh_compression = { bufferView: placed.get(d), attributes: d.ids };
    });
    addExt(json, 'KHR_draco_mesh_compression', true);
  }
  // images
  (doc.images || []).forEach((im, i) => {
    if (!im) return; const ji = json.images[i]; layout.imageBytes += im.bytes.length;
    if (container === 'glb') { ji.bufferView = views.length; ji.mimeType = im.mime || 'image/png'; delete ji.uri; views.push({ buffer: 0, byteOffset: put(im.bytes), byteLength: im.bytes.length }); }
    else { ji.uri = `data:${im.mime || 'application/octet-stream'};base64,${b64encode(im.bytes)}`; delete ji.bufferView; }
  });
  // KHR_mesh_quantization is needed as soon as a vertex attribute leaves the core's allowed types
  let q = false;
  for (const mesh of json.meshes || []) for (const p of mesh.primitives) for (const [name, ai] of Object.entries(p.attributes)) {
    const a = doc.acc[ai];
    if ((/^(POSITION|NORMAL|TANGENT)$/.test(name) && a.comp !== 5126) || (/^TEXCOORD_/.test(name) && (a.comp === 5120 || a.comp === 5122 || (a.comp !== 5126 && !a.norm)))) q = true;
  }
  dropExt(json, 'KHR_mesh_quantization'); if (q) addExt(json, 'KHR_mesh_quantization', true);
  const pad = (4 - (size % 4)) % 4; if (pad) { chunks.push(new Uint8Array(pad)); size += pad; }
  const bin = new Uint8Array(size); { let o = 0; for (const c of chunks) { bin.set(c, o); o += c.length; } }
  json.bufferViews = views; json.buffers = size ? [{ byteLength: size }] : [];
  if (enc && fallback) { json.buffers.push({ byteLength: fallback, extensions: { EXT_meshopt_compression: { fallback: true } } }); addExt(json, 'EXT_meshopt_compression', true); }
  else for (const v of views) if (v.buffer === 1) v.buffer = 0;
  if (!views.length) { delete json.bufferViews; delete json.buffers; }
  json.asset = { ...(json.asset || {}), version: '2.0', generator: 'metamorphosis mesh.*' };
  Object.assign(layout, { binBytes: size, ...(enc ? { meshoptRawBytes: raw, meshoptPackedBytes: packed } : {}) });
  if (container === 'gltf') {
    if (size) json.buffers[0].uri = `data:application/octet-stream;base64,${b64encode(bin)}`;
    return { bytes: new TextEncoder().encode(JSON.stringify(json)), mime: 'model/gltf+json', layout, json };
  }
  let jb = new TextEncoder().encode(JSON.stringify(json)); const jpad = (4 - (jb.length % 4)) % 4;
  if (jpad) { const t = new Uint8Array(jb.length + jpad).fill(0x20); t.set(jb); jb = t; }
  const total = 12 + 8 + jb.length + (size ? 8 + size : 0), out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jb.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(jb, 20);
  if (size) { dv.setUint32(20 + jb.length, size, true); dv.setUint32(24 + jb.length, 0x004e4942, true); out.set(bin, 28 + jb.length); }
  return { bytes: out, mime: 'model/gltf-binary', layout, json };
}

// ──────────────────────────────────────────────────── doc ↔ plain geo ──
/** Flatten the default scene into one geo (world transforms applied; materials, skins and animation are not carried). */
export function docToGeo(doc) {
  const json = doc.json, nodes = json.nodes || [], parts = [], skipped = {};
  const scene = json.scenes?.[json.scene ?? 0], roots = scene?.nodes ?? nodes.map((_, i) => i).filter((i) => !nodes.some((n) => n.children?.includes(i)));
  const visit = (ni, parent, depth) => {
    if (depth > 256) return; const n = nodes[ni]; if (!n) return;
    const M = m4.mul(parent, n.matrix || m4.fromTRS(n.translation, n.rotation, n.scale));
    if (n.mesh !== undefined) for (const p of json.meshes[n.mesh].primitives) {
      const mode = p.mode ?? 4, pa = p.attributes.POSITION;
      if (pa === undefined || ![0, 4, 5, 6].includes(mode)) { skipped[mode] = (skipped[mode] || 0) + 1; continue; }
      const pos = Float32Array.from(floats(doc.acc[pa])), count = pos.length / 3;
      let src = p.indices !== undefined ? doc.acc[p.indices].array : null, idx = null;
      if (mode === 4) idx = src ? Uint32Array.from(src) : Uint32Array.from({ length: count - (count % 3) }, (_, i) => i);
      else if (mode === 5 || mode === 6) { src ||= Uint32Array.from({ length: count }, (_, i) => i); const t = []; for (let i = 2; i < src.length; i++) { if (mode === 6) t.push(src[0], src[i - 1], src[i]); else if (i % 2 === 0) t.push(src[i - 2], src[i - 1], src[i]); else t.push(src[i - 1], src[i - 2], src[i]); } idx = Uint32Array.from(t); }
      if (idx) idx = idx.subarray(0, idx.length - (idx.length % 3));
      const g = { pos, idx }; if (p.material !== undefined) g.mat = p.material; // which material: for callers that bake colours
      const get = (name, nc) => { const ai = p.attributes[name]; if (ai === undefined) return null; const a = doc.acc[ai], f = floats(a), k = NC[a.type]; if (k === nc) return Float32Array.from(f); const out = new Float32Array(count * nc).fill(1); for (let i = 0; i < count; i++) for (let j = 0; j < Math.min(k, nc); j++) out[i * nc + j] = f[i * k + j]; return out; };
      const nr = get('NORMAL', 3), uv = get('TEXCOORD_0', 2), col = get('COLOR_0', 4);
      if (nr) g.nrm = nr; if (uv) g.uv = uv; if (col) g.col = col;
      // inline transform (same maths as geom.applyMatrix, kept local to avoid a cycle)
      for (let i = 0; i < pos.length; i += 3) { const x = pos[i], y = pos[i + 1], z = pos[i + 2]; pos[i] = M[0] * x + M[4] * y + M[8] * z + M[12]; pos[i + 1] = M[1] * x + M[5] * y + M[9] * z + M[13]; pos[i + 2] = M[2] * x + M[6] * y + M[10] * z + M[14]; }
      if (g.nrm) { const k = m4.normal(M), nn = g.nrm; for (let i = 0; i < nn.length; i += 3) { const x = nn[i], y = nn[i + 1], z = nn[i + 2], a = k[0] * x + k[1] * y + k[2] * z, b = k[3] * x + k[4] * y + k[5] * z, c = k[6] * x + k[7] * y + k[8] * z, l = Math.hypot(a, b, c) || 1; nn[i] = a / l; nn[i + 1] = b / l; nn[i + 2] = c / l; } }
      if (idx && m4.det3(M) < 0) for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
      parts.push(g);
    }
    for (const c of n.children || []) visit(c, M, depth + 1);
  };
  for (const r of roots) visit(r, m4.id(), 0);
  return { parts, skipped };
}

export function geoToDoc(g, name = 'mesh') {
  const doc = { json: { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name }], meshes: [{ name, primitives: [{ attributes: {}, mode: g.idx ? 4 : 0 }] }], accessors: [] }, acc: [], images: [], src: {} };
  const p = doc.json.meshes[0].primitives[0];
  p.attributes.POSITION = addAccessor(doc, g.pos, 'VEC3');
  if (g.nrm) p.attributes.NORMAL = addAccessor(doc, g.nrm, 'VEC3');
  if (g.uv) p.attributes.TEXCOORD_0 = addAccessor(doc, g.uv, 'VEC2');
  if (g.col) p.attributes.COLOR_0 = addAccessor(doc, g.col, 'VEC4');
  if (g.idx) p.indices = addAccessor(doc, g.pos.length / 3 <= 65535 ? Uint16Array.from(g.idx) : g.idx, 'SCALAR');
  return doc;
}
