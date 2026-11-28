// μεταμόρφωσις :: mesh/io — plain mesh files ⇄ geo. OBJ, STL (ascii + binary), PLY (ascii + binary), OFF, XYZ.
// Polygons are fan-triangulated on read. Colours are kept as RGBA floats 0…1.
import { positionIds, compact } from './geom.js';

const td = new TextDecoder(), te = new TextEncoder();
const num = (s, what, line) => { const v = Number(s); if (!Number.isFinite(v)) throw new Error(`${what}: "${String(s).slice(0, 24)}" is not a number (line ${line})`); return v; };
const f = (v) => { const s = (+v.toPrecision(9)).toString(); return s === '-0' ? '0' : s; };

/** triangle soup (STL) → shared vertices by exact position */
function share(pos, extra = {}) {
  const { ids } = positionIds(pos), n = pos.length / 3, idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = ids[i];
  return compact({ pos, idx, ...extra });
}

// ────────────────────────────────────────────────────────────── OBJ ──
export function readObj(text) {
  const V = [], VT = [], VN = [], VC = [], pos = [], uv = [], nrm = [], col = [], idx = [], map = new Map(), pts = [];
  let hasUv = false, hasN = false, hasC = false, objects = 0, groups = 0, polys = 0, lineNo = 0; const materials = new Set();
  for (const raw of text.split(/\r?\n/)) {
    lineNo++; const line = raw.trim(); if (!line || line[0] === '#') continue;
    const t = line.split(/\s+/), k = t[0];
    if (k === 'v') { V.push(num(t[1], 'OBJ vertex', lineNo), num(t[2], 'OBJ vertex', lineNo), num(t[3], 'OBJ vertex', lineNo)); if (t.length >= 7) { hasC = true; VC.push(+t[4], +t[5], +t[6]); } else VC.push(1, 1, 1); }
    else if (k === 'vt') VT.push(+t[1], +(t[2] ?? 0));
    else if (k === 'vn') VN.push(+t[1], +t[2], +t[3]);
    else if (k === 'f') {
      const corner = [];
      for (let i = 1; i < t.length; i++) {
        let v = map.get(t[i]);
        if (v === undefined) {
          const [a, b, c] = t[i].split('/'), nvv = V.length / 3; let vi = parseInt(a, 10); vi = vi < 0 ? nvv + vi : vi - 1;
          if (!(vi >= 0 && vi < nvv)) throw new Error(`OBJ face refers to vertex ${a}, but there are ${nvv} (line ${lineNo})`);
          v = pos.length / 3; pos.push(V[vi * 3], V[vi * 3 + 1], V[vi * 3 + 2]); col.push(VC[vi * 3], VC[vi * 3 + 1], VC[vi * 3 + 2], 1);
          if (b) { let ti = parseInt(b, 10); ti = ti < 0 ? VT.length / 2 + ti : ti - 1; uv.push(VT[ti * 2] ?? 0, 1 - (VT[ti * 2 + 1] ?? 0)); hasUv = true; } else uv.push(0, 0);
          if (c) { let ni = parseInt(c, 10); ni = ni < 0 ? VN.length / 3 + ni : ni - 1; nrm.push(VN[ni * 3] ?? 0, VN[ni * 3 + 1] ?? 0, VN[ni * 3 + 2] ?? 0); hasN = true; } else nrm.push(0, 0, 0);
          map.set(t[i], v);
        }
        corner.push(v);
      }
      if (corner.length > 3) polys++;
      for (let i = 2; i < corner.length; i++) idx.push(corner[0], corner[i - 1], corner[i]);
    } else if (k === 'p') for (let i = 1; i < t.length; i++) pts.push(parseInt(t[i], 10));
    else if (k === 'o') objects++; else if (k === 'g') groups++; else if (k === 'usemtl') materials.add(t[1]);
  }
  const info = { objects, groups, polygons: polys, materials: [...materials].slice(0, 20) };
  if (!idx.length) { // vertices only: a point cloud
    if (!V.length) throw new Error('OBJ file has no vertices');
    return { geo: { pos: Float32Array.from(V), idx: null, ...(hasC ? { col: Float32Array.from({ length: V.length / 3 * 4 }, (_, i) => (i % 4 === 3 ? 1 : VC[(i >> 2) * 3 + (i % 4)])) } : {}) }, info };
  }
  const geo = { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
  if (hasUv) geo.uv = Float32Array.from(uv); if (hasN) geo.nrm = Float32Array.from(nrm); if (hasC) geo.col = Float32Array.from(col);
  return { geo, info };
}
export function writeObj(g, name = 'mesh') {
  const out = [`# metamorphosis mesh.*`, `o ${name}`], n = g.pos.length / 3;
  for (let i = 0; i < n; i++) out.push(`v ${f(g.pos[i * 3])} ${f(g.pos[i * 3 + 1])} ${f(g.pos[i * 3 + 2])}${g.col ? ` ${f(g.col[i * 4])} ${f(g.col[i * 4 + 1])} ${f(g.col[i * 4 + 2])}` : ''}`);
  if (g.uv) for (let i = 0; i < n; i++) out.push(`vt ${f(g.uv[i * 2])} ${f(1 - g.uv[i * 2 + 1])}`);
  if (g.nrm) for (let i = 0; i < n; i++) out.push(`vn ${f(g.nrm[i * 3])} ${f(g.nrm[i * 3 + 1])} ${f(g.nrm[i * 3 + 2])}`);
  if (g.idx) { const c = (v) => (g.uv && g.nrm ? `${v}/${v}/${v}` : g.uv ? `${v}/${v}` : g.nrm ? `${v}//${v}` : `${v}`); for (let i = 0; i < g.idx.length; i += 3) out.push(`f ${c(g.idx[i] + 1)} ${c(g.idx[i + 1] + 1)} ${c(g.idx[i + 2] + 1)}`); }
  return te.encode(out.join('\n') + '\n');
}

// ────────────────────────────────────────────────────────────── STL ──
export function readStl(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.length >= 84 ? dv.getUint32(80, true) : -1;
  if (n >= 0 && 84 + n * 50 === bytes.length) {
    const pos = new Float32Array(n * 9); let colored = false; const col = new Float32Array(n * 12);
    for (let t = 0; t < n; t++) {
      const o = 84 + t * 50; for (let k = 0; k < 9; k++) pos[t * 9 + k] = dv.getFloat32(o + 12 + k * 4, true);
      const attr = dv.getUint16(o + 48, true); // VisCAM/SolidView colour: bit 15 set, 5 bits each B G R
      if (attr & 0x8000) { colored = true; const r = (attr & 31) / 31, gg = ((attr >> 5) & 31) / 31, b = ((attr >> 10) & 31) / 31; for (let k = 0; k < 3; k++) col.set([r, gg, b, 1], (t * 3 + k) * 4); }
    }
    if (colored) { const idx = Uint32Array.from({ length: n * 3 }, (_, i) => i); return { geo: { pos, idx, col }, info: { encoding: 'binary', facets: n, header: td.decode(bytes.subarray(0, 80)).replace(/\0.*$/s, '').trim().slice(0, 80), colors: 'per-facet' } }; }
    return { geo: share(pos), info: { encoding: 'binary', facets: n, header: td.decode(bytes.subarray(0, 80)).replace(/\0.*$/s, '').trim().slice(0, 80) } };
  }
  const text = td.decode(bytes);
  if (!/^\s*solid\b/.test(text)) throw new Error(`not an STL file: a binary STL of ${bytes.length} bytes would hold ${(bytes.length - 84) / 50} triangles (its header says ${n}), and the text does not start with "solid"`);
  const pos = []; const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g; let m;
  while ((m = re.exec(text))) pos.push(+m[1], +m[2], +m[3]);
  if (!pos.length || pos.length % 9) throw new Error(`ASCII STL has ${pos.length / 3} vertices, which is not a whole number of triangles`);
  if (pos.some((v) => !Number.isFinite(v))) throw new Error('ASCII STL contains a vertex coordinate that is not a number');
  return { geo: share(Float32Array.from(pos)), info: { encoding: 'ascii', facets: pos.length / 9, name: (/^\s*solid[ \t]+([^\r\n]*)/.exec(text)?.[1] || '').trim().slice(0, 80) } };
}
export function writeStl(g, ascii = false, name = 'mesh') {
  const p = g.pos, x = g.idx, T = x.length / 3;
  const face = (t) => { const a = x[t * 3] * 3, b = x[t * 3 + 1] * 3, c = x[t * 3 + 2] * 3; let nx = (p[b + 1] - p[a + 1]) * (p[c + 2] - p[a + 2]) - (p[b + 2] - p[a + 2]) * (p[c + 1] - p[a + 1]), ny = (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]), nz = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]); const l = Math.hypot(nx, ny, nz) || 1; return [nx / l, ny / l, nz / l, a, b, c]; };
  if (ascii) {
    const out = [`solid ${name}`];
    for (let t = 0; t < T; t++) { const [nx, ny, nz, a, b, c] = face(t); out.push(` facet normal ${f(nx)} ${f(ny)} ${f(nz)}`, '  outer loop', `   vertex ${f(p[a])} ${f(p[a + 1])} ${f(p[a + 2])}`, `   vertex ${f(p[b])} ${f(p[b + 1])} ${f(p[b + 2])}`, `   vertex ${f(p[c])} ${f(p[c + 1])} ${f(p[c + 2])}`, '  endloop', ' endfacet'); }
    out.push(`endsolid ${name}`); return te.encode(out.join('\n') + '\n');
  }
  const out = new Uint8Array(84 + T * 50), dv = new DataView(out.buffer); out.set(te.encode('metamorphosis mesh.* binary STL').subarray(0, 80)); dv.setUint32(80, T, true);
  for (let t = 0; t < T; t++) { const [nx, ny, nz, a, b, c] = face(t), o = 84 + t * 50; dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true); [a, b, c].forEach((v, k) => { for (let j = 0; j < 3; j++) dv.setFloat32(o + 12 + k * 12 + j * 4, p[v + j], true); }); }
  return out;
}

// ────────────────────────────────────────────────────────────── PLY ──
const PLY_T = { char: [1, 'getInt8'], int8: [1, 'getInt8'], uchar: [1, 'getUint8'], uint8: [1, 'getUint8'], short: [2, 'getInt16'], int16: [2, 'getInt16'], ushort: [2, 'getUint16'], uint16: [2, 'getUint16'], int: [4, 'getInt32'], int32: [4, 'getInt32'], uint: [4, 'getUint32'], uint32: [4, 'getUint32'], float: [4, 'getFloat32'], float32: [4, 'getFloat32'], double: [8, 'getFloat64'], float64: [8, 'getFloat64'] };
export function readPly(bytes) {
  let end = -1; for (let i = 0; i < Math.min(bytes.length, 1 << 16); i++) if (bytes[i] === 0x65 && td.decode(bytes.subarray(i, i + 10)) === 'end_header') { end = i + 10; break; }
  if (end < 0 || td.decode(bytes.subarray(0, 3)) !== 'ply') throw new Error('not a PLY file (no "ply … end_header" header)');
  while (end < bytes.length && bytes[end] !== 0x0a) end++; end++;
  const head = td.decode(bytes.subarray(0, end)).split(/\r?\n/), elements = []; let format = '';
  for (const line of head) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'format') format = t[1];
    else if (t[0] === 'element') elements.push({ name: t[1], count: +t[2], props: [] });
    else if (t[0] === 'property') { const el = elements[elements.length - 1]; if (t[1] === 'list') el.props.push({ list: true, countType: t[2], type: t[3], name: t[4] }); else el.props.push({ type: t[1], name: t[2] }); }
  }
  for (const el of elements) for (const p of el.props) for (const ty of [p.type, p.countType]) if (ty && !PLY_T[ty]) throw new Error(`PLY property "${p.name}" has unknown type "${ty}"`);
  const ve = elements.find((e) => e.name === 'vertex'); if (!ve) throw new Error('PLY file has no "vertex" element');
  const nV = ve.count, pos = new Float32Array(nV * 3), names = ve.props.map((p) => p.name), has = (n) => names.includes(n);
  const nrm = has('nx') ? new Float32Array(nV * 3) : null, uvn = has('s') ? ['s', 't'] : has('u') ? ['u', 'v'] : has('texture_u') ? ['texture_u', 'texture_v'] : null, uv = uvn ? new Float32Array(nV * 2) : null;
  const col = has('red') ? new Float32Array(nV * 4).fill(1) : null, colScale = {};
  for (const p of ve.props) if (['red', 'green', 'blue', 'alpha'].includes(p.name)) colScale[p.name] = /float|double/.test(p.type) ? 1 : /short|16/.test(p.type) ? 1 / 65535 : 1 / 255;
  const store = (i, name, v) => {
    switch (name) {
      case 'x': pos[i * 3] = v; break; case 'y': pos[i * 3 + 1] = v; break; case 'z': pos[i * 3 + 2] = v; break;
      case 'nx': nrm[i * 3] = v; break; case 'ny': nrm[i * 3 + 1] = v; break; case 'nz': nrm[i * 3 + 2] = v; break;
      case 'red': col[i * 4] = v * colScale.red; break; case 'green': col[i * 4 + 1] = v * colScale.green; break; case 'blue': col[i * 4 + 2] = v * colScale.blue; break; case 'alpha': col[i * 4 + 3] = v * colScale.alpha; break;
      default: if (uvn) { if (name === uvn[0]) uv[i * 2] = v; else if (name === uvn[1]) uv[i * 2 + 1] = 1 - v; }
    }
  };
  const idx = []; let polys = 0;
  const addFace = (list) => { if (list.length > 3) polys++; for (let i = 2; i < list.length; i++) idx.push(list[0], list[i - 1], list[i]); };
  if (format === 'ascii') {
    const lines = td.decode(bytes.subarray(end)).split(/\r?\n/); let ln = 0;
    for (const el of elements) for (let i = 0; i < el.count; i++) {
      let line = lines[ln++]; while (line !== undefined && !line.trim()) line = lines[ln++];
      if (line === undefined) throw new Error(`PLY body ends early: element "${el.name}" should have ${el.count} entries, found ${i}`);
      const t = line.trim().split(/\s+/); let k = 0;
      for (const p of el.props) {
        if (p.list) { const n = +t[k++], list = t.slice(k, k + n).map(Number); k += n; if (el.name === 'face' && /vertex_ind/.test(p.name)) addFace(list); }
        else { const v = +t[k++]; if (el === ve) store(i, p.name, v); }
      }
    }
  } else if (format === 'binary_little_endian' || format === 'binary_big_endian') {
    const le = format === 'binary_little_endian', dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let o = end;
    const rd = (ty) => { const [sz, fn] = PLY_T[ty]; if (o + sz > bytes.length) throw new Error('PLY body ends early (file truncated)'); const v = dv[fn](o, le); o += sz; return v; };
    for (const el of elements) for (let i = 0; i < el.count; i++) for (const p of el.props) {
      if (p.list) { const n = rd(p.countType), list = new Array(n); for (let j = 0; j < n; j++) list[j] = rd(p.type); if (el.name === 'face' && /vertex_ind/.test(p.name)) addFace(list); }
      else { const v = rd(p.type); if (el === ve) store(i, p.name, v); }
    }
  } else throw new Error(`PLY format "${format}" is not supported (ascii, binary_little_endian, binary_big_endian)`);
  for (const v of idx) if (!(v >= 0 && v < nV)) throw new Error(`PLY face refers to vertex ${v}, but there are ${nV}`);
  const geo = { pos, idx: idx.length ? Uint32Array.from(idx) : null }; if (nrm) geo.nrm = nrm; if (uv) geo.uv = uv; if (col) geo.col = col;
  return { geo, info: { encoding: format, polygons: polys, elements: elements.map((e) => `${e.name}×${e.count}`), properties: names.slice(0, 24) } };
}
export function writePly(g, ascii = false) {
  const n = g.pos.length / 3, T = g.idx ? g.idx.length / 3 : 0;
  const head = ['ply', `format ${ascii ? 'ascii' : 'binary_little_endian'} 1.0`, 'comment metamorphosis mesh.*', `element vertex ${n}`, 'property float x', 'property float y', 'property float z'];
  if (g.nrm) head.push('property float nx', 'property float ny', 'property float nz');
  if (g.uv) head.push('property float s', 'property float t');
  if (g.col) head.push('property uchar red', 'property uchar green', 'property uchar blue', 'property uchar alpha');
  if (T) head.push(`element face ${T}`, 'property list uchar int vertex_indices');
  head.push('end_header');
  const c8 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  if (ascii) {
    const out = head;
    for (let i = 0; i < n; i++) { const r = [f(g.pos[i * 3]), f(g.pos[i * 3 + 1]), f(g.pos[i * 3 + 2])]; if (g.nrm) r.push(f(g.nrm[i * 3]), f(g.nrm[i * 3 + 1]), f(g.nrm[i * 3 + 2])); if (g.uv) r.push(f(g.uv[i * 2]), f(1 - g.uv[i * 2 + 1])); if (g.col) r.push(c8(g.col[i * 4]), c8(g.col[i * 4 + 1]), c8(g.col[i * 4 + 2]), c8(g.col[i * 4 + 3])); out.push(r.join(' ')); }
    for (let t = 0; t < T; t++) out.push(`3 ${g.idx[t * 3]} ${g.idx[t * 3 + 1]} ${g.idx[t * 3 + 2]}`);
    return te.encode(out.join('\n') + '\n');
  }
  const hb = te.encode(head.join('\n') + '\n'), vs = 12 + (g.nrm ? 12 : 0) + (g.uv ? 8 : 0) + (g.col ? 4 : 0), out = new Uint8Array(hb.length + n * vs + T * 13), dv = new DataView(out.buffer); out.set(hb); let o = hb.length;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) { dv.setFloat32(o, g.pos[i * 3 + k], true); o += 4; }
    if (g.nrm) for (let k = 0; k < 3; k++) { dv.setFloat32(o, g.nrm[i * 3 + k], true); o += 4; }
    if (g.uv) { dv.setFloat32(o, g.uv[i * 2], true); dv.setFloat32(o + 4, 1 - g.uv[i * 2 + 1], true); o += 8; }
    if (g.col) for (let k = 0; k < 4; k++) out[o++] = c8(g.col[i * 4 + k]);
  }
  for (let t = 0; t < T; t++) { out[o++] = 3; for (let k = 0; k < 3; k++) { dv.setInt32(o, g.idx[t * 3 + k], true); o += 4; } }
  return out;
}

// ────────────────────────────────────────────────────────────── OFF ──
export function readOff(text) {
  const t = text.replace(/#[^\n]*/g, ' ').trim().split(/\s+/); let k = 0;
  const tag = t[k]; if (!/^(C|N|ST|4|n)*OFF$/.test(tag)) throw new Error('not an OFF file (it must start with "OFF")'); k++;
  const colored = /C/.test(tag.replace('OFF', '')), normals = /N/.test(tag.replace('OFF', ''));
  const nV = +t[k++], nF = +t[k++]; k++;
  if (!Number.isInteger(nV) || !Number.isInteger(nF)) throw new Error('OFF header must give vertex, face and edge counts');
  const pos = new Float32Array(nV * 3), col = colored ? new Float32Array(nV * 4).fill(1) : null, nrm = normals ? new Float32Array(nV * 3) : null;
  for (let i = 0; i < nV; i++) {
    for (let j = 0; j < 3; j++) pos[i * 3 + j] = num(t[k++], 'OFF vertex', i + 2);
    if (nrm) for (let j = 0; j < 3; j++) nrm[i * 3 + j] = +t[k++];
    if (col) { const c = [+t[k++], +t[k++], +t[k++], +t[k++]], s = c.some((v) => v > 1) ? 1 / 255 : 1; for (let j = 0; j < 4; j++) col[i * 4 + j] = c[j] * s; }
  }
  const idx = []; let polys = 0;
  for (let fI = 0; fI < nF; fI++) {
    const n = +t[k++]; if (!(n >= 0) || k + n > t.length) throw new Error(`OFF face ${fI} is malformed or the file ends early`);
    const list = t.slice(k, k + n).map(Number); k += n; if (n > 3) polys++;
    for (const v of list) if (!(v >= 0 && v < nV)) throw new Error(`OFF face ${fI} refers to vertex ${v}, but there are ${nV}`);
    for (let i = 2; i < n; i++) idx.push(list[0], list[i - 1], list[i]);
    // optional per-face colour: skip up to the next plausible face header is ambiguous, so only plain faces are supported
  }
  const geo = { pos, idx: idx.length ? Uint32Array.from(idx) : null }; if (col) geo.col = col; if (nrm) geo.nrm = nrm;
  return { geo, info: { polygons: polys } };
}
export function writeOff(g) {
  const n = g.pos.length / 3, T = g.idx ? g.idx.length / 3 : 0, out = ['OFF', `${n} ${T} 0`];
  for (let i = 0; i < n; i++) out.push(`${f(g.pos[i * 3])} ${f(g.pos[i * 3 + 1])} ${f(g.pos[i * 3 + 2])}`);
  for (let t = 0; t < T; t++) out.push(`3 ${g.idx[t * 3]} ${g.idx[t * 3 + 1]} ${g.idx[t * 3 + 2]}`);
  return te.encode(out.join('\n') + '\n');
}

// ────────────────────────────────────────────────────────────── XYZ ──
/** point cloud text: "x y z", "x y z r g b" (0-255 or 0-1) or "x y z nx ny nz" per line; commas and semicolons also separate */
export function readXyz(text) {
  const pos = [], extra = []; let cols = 0, lineNo = 0, skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    lineNo++; const line = raw.trim(); if (!line || /^[#/]/.test(line)) continue;
    const t = line.split(/[\s,;]+/).map(Number);
    if (t.length < 3 || t.slice(0, 3).some((v) => !Number.isFinite(v))) { if (!pos.length && skipped < 2) { skipped++; continue; } throw new Error(`XYZ line ${lineNo} is not "x y z …": "${line.slice(0, 60)}"`); }
    pos.push(t[0], t[1], t[2]); if (!cols) cols = t.length; if (cols >= 6) extra.push(t[3], t[4], t[5]);
  }
  if (!pos.length) throw new Error('XYZ file has no points');
  const geo = { pos: Float32Array.from(pos), idx: null }, n = pos.length / 3;
  if (cols >= 6 && extra.length === pos.length) {
    let isNormal = true; for (let i = 0; i < Math.min(n, 200); i++) { const l = Math.hypot(extra[i * 3], extra[i * 3 + 1], extra[i * 3 + 2]); if (Math.abs(l - 1) > 0.02) { isNormal = false; break; } }
    if (isNormal) geo.nrm = Float32Array.from(extra);
    else { const s = extra.some((v) => v > 1) ? 1 / 255 : 1, col = new Float32Array(n * 4).fill(1); for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) col[i * 4 + j] = extra[i * 3 + j] * s; geo.col = col; }
  }
  return { geo, info: { columns: cols } };
}
export function writeXyz(g) {
  const n = g.pos.length / 3, out = [];
  for (let i = 0; i < n; i++) { let l = `${f(g.pos[i * 3])} ${f(g.pos[i * 3 + 1])} ${f(g.pos[i * 3 + 2])}`; if (g.col) l += ` ${Math.round(g.col[i * 4] * 255)} ${Math.round(g.col[i * 4 + 1] * 255)} ${Math.round(g.col[i * 4 + 2] * 255)}`; else if (g.nrm) l += ` ${f(g.nrm[i * 3])} ${f(g.nrm[i * 3 + 1])} ${f(g.nrm[i * 3 + 2])}`; out.push(l); }
  return te.encode(out.join('\n') + '\n');
}

/** best guess of the format from the first bytes (used when the extension is missing or wrong) */
export function sniffMesh(bytes) {
  const head = td.decode(bytes.subarray(0, 512));
  if (bytes.length >= 4 && head.startsWith('glTF')) return 'glb';
  if (head.startsWith('DRACO')) return 'drc';
  if (head.startsWith('ply')) return 'ply';
  if (/^\s*(C|N|ST)*OFF\b/.test(head)) return 'off';
  if (/^\s*\{/.test(head) && /"asset"/.test(td.decode(bytes.subarray(0, 4096)) + td.decode(bytes.subarray(Math.max(0, bytes.length - 4096))))) return 'gltf';
  if (/^\s*solid\b/.test(head) && /facet/.test(td.decode(bytes.subarray(0, 2048)))) return 'stl';
  if (bytes.length >= 84 && 84 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true) * 50 === bytes.length) return 'stl';
  if (/^(#[^\n]*\n|\s)*(mtllib|o|g|v|vn|vt)\s/m.test(head)) return 'obj';
  if (/^\s*-?[\d.]+(e[-+]?\d+)?[\s,;]+-?[\d.]+(e[-+]?\d+)?[\s,;]+-?[\d.]+/i.test(head)) return 'xyz';
  return null;
}
