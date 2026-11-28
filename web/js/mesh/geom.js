// μεταμόρφωσις :: mesh/geom — plain typed-array geometry. A "geo" is one triangle mesh or point cloud:
//   { pos: Float32Array(3n), idx: Uint32Array(3t) | null (null = point cloud), nrm?: Float32Array(3n), uv?: Float32Array(2n), col?: Float32Array(4n, 0…1) }
// Right-handed, Y up (the glTF convention), counter-clockwise front faces.

export const nv = (g) => g.pos.length / 3;
export const nt = (g) => (g.idx ? g.idx.length / 3 : 0);
export const clone = (g) => ({ pos: g.pos.slice(), idx: g.idx ? g.idx.slice() : null, ...(g.nrm ? { nrm: g.nrm.slice() } : {}), ...(g.uv ? { uv: g.uv.slice() } : {}), ...(g.col ? { col: g.col.slice() } : {}) });
const ATTRS = [['pos', 3], ['nrm', 3], ['uv', 2], ['col', 4]];

export function bbox(g) {
  const p = g.pos, min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { const v = p[i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
  if (!p.length) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], center: [0, 0, 0], diagonal: 0 };
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { min, max, size, center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], diagonal: Math.hypot(...size) };
}

// ───────────────────────────────────────────────────────── matrices ──
// column-major 4×4, like glTF and WebGL
export const m4 = {
  id: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  mul(a, b) { const o = new Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; },
  translate: (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1],
  scale: (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1],
  /** rotation of `deg` degrees about the axis (ax, ay, az) */
  rotate(deg, ax, ay, az) {
    const l = Math.hypot(ax, ay, az) || 1; ax /= l; ay /= l; az /= l;
    const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
    return [t * ax * ax + c, t * ax * ay + s * az, t * ax * az - s * ay, 0, t * ax * ay - s * az, t * ay * ay + c, t * ay * az + s * ax, 0, t * ax * az + s * ay, t * ay * az - s * ax, t * az * az + c, 0, 0, 0, 0, 1];
  },
  fromQuat(q) {
    const [x, y, z, w] = q;
    return [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0, 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0, 2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0, 0, 0, 0, 1];
  },
  fromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) { const m = m4.fromQuat(q); for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) m[c * 4 + r] *= s[c]; m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; return m; },
  det3: (m) => m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]),
  /** inverse-transpose of the upper 3×3 (for normals), as 9 numbers row by row */
  normal(m) {
    const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], i = m[10];
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g) || 1;
    return [(e * i - f * h) / det, (f * g - d * i) / det, (d * h - e * g) / det, (c * h - b * i) / det, (a * i - c * g) / det, (b * g - a * h) / det, (b * f - c * e) / det, (c * d - a * f) / det, (a * e - b * d) / det];
  },
  perspective(fovy, aspect, near, far) { const f = 1 / Math.tan(fovy / 2); return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]; },
  ortho(hw, hh, near, far) { return [1 / hw, 0, 0, 0, 0, 1 / hh, 0, 0, 0, 0, 2 / (near - far), 0, 0, 0, (far + near) / (near - far), 1]; },
  lookAt(eye, at, up) {
    let zx = eye[0] - at[0], zy = eye[1] - at[1], zz = eye[2] - at[2]; let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx; l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return [xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0, -(xx * eye[0] + xy * eye[1] + xz * eye[2]), -(yx * eye[0] + yy * eye[1] + yz * eye[2]), -(zx * eye[0] + zy * eye[1] + zz * eye[2]), 1];
  },
};

/** transform in place: positions by m, normals by its inverse-transpose; a mirroring matrix flips the winding */
export function applyMatrix(g, m) {
  const p = g.pos;
  for (let i = 0; i < p.length; i += 3) { const x = p[i], y = p[i + 1], z = p[i + 2]; p[i] = m[0] * x + m[4] * y + m[8] * z + m[12]; p[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]; p[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]; }
  if (g.nrm) { const n = g.nrm, k = m4.normal(m); for (let i = 0; i < n.length; i += 3) { const x = n[i], y = n[i + 1], z = n[i + 2]; const a = k[0] * x + k[1] * y + k[2] * z, b = k[3] * x + k[4] * y + k[5] * z, c = k[6] * x + k[7] * y + k[8] * z, l = Math.hypot(a, b, c) || 1; n[i] = a / l; n[i + 1] = b / l; n[i + 2] = c / l; } }
  if (g.idx && m4.det3(m) < 0) flip(g);
  return g;
}
export function flip(g) { const x = g.idx; if (x) for (let i = 0; i < x.length; i += 3) { const t = x[i + 1]; x[i + 1] = x[i + 2]; x[i + 2] = t; } if (g.nrm) for (let i = 0; i < g.nrm.length; i++) g.nrm[i] = -g.nrm[i]; return g; }

/** concatenate geos; an attribute survives only when every part has it. Meshes and point clouds do not mix. */
export function merge(list) {
  if (list.length === 1) return clone(list[0]);
  const tri = list.some((g) => g.idx);
  if (tri && list.some((g) => !g.idx)) throw new Error('cannot merge triangle meshes with point clouds');
  const V = list.reduce((s, g) => s + nv(g), 0), T = list.reduce((s, g) => s + (g.idx ? g.idx.length : 0), 0);
  const out = { pos: new Float32Array(V * 3), idx: tri ? new Uint32Array(T) : null };
  for (const [k, n] of ATTRS.slice(1)) if (list.every((g) => g[k])) out[k] = new Float32Array(V * n);
  let vo = 0, io = 0;
  for (const g of list) {
    for (const [k, n] of ATTRS) if (out[k]) out[k].set(g[k], vo * n);
    if (tri) { for (let i = 0; i < g.idx.length; i++) out.idx[io + i] = g.idx[i] + vo; io += g.idx.length; }
    vo += nv(g);
  }
  return out;
}

/** drop vertices no triangle uses and renumber */
export function compact(g) {
  if (!g.idx) return g;
  const n = nv(g), map = new Int32Array(n).fill(-1); let k = 0;
  for (let i = 0; i < g.idx.length; i++) { const v = g.idx[i]; if (map[v] < 0) map[v] = k++; }
  if (k === n) { let ordered = true; for (let i = 0; i < n; i++) if (map[i] !== i) { ordered = false; break; } if (ordered) return g; }
  const out = { idx: new Uint32Array(g.idx.length) };
  for (let i = 0; i < g.idx.length; i++) out.idx[i] = map[g.idx[i]];
  for (const [a, c] of ATTRS) if (g[a]) { const s = g[a], d = new Float32Array(k * c); for (let i = 0; i < n; i++) if (map[i] >= 0) for (let j = 0; j < c; j++) d[map[i] * c + j] = s[i * c + j]; out[a] = d; }
  return out;
}

/** position → id of the first vertex at (nearly) that position. tolerance 0 = exact float match. */
export function positionIds(pos, tolerance = 0) {
  const n = pos.length / 3, ids = new Uint32Array(n), map = new Map(); let unique = 0;
  const q = tolerance > 0 ? 1 / tolerance : 0;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const key = q ? `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}` : `${x + 0},${y + 0},${z + 0}`;
    let id = map.get(key); if (id === undefined) { id = i; map.set(key, id); unique++; }
    ids[i] = id;
  }
  return { ids, unique };
}

/**
 * Merge vertices that coincide. attributes=true keeps normals/uv/colours and only merges vertices whose attributes also
 * match (seams stay split); false merges by position alone and drops the other attributes. Degenerate triangles go.
 */
export function weld(g, tolerance = 0, attributes = false) {
  const n = nv(g), q = tolerance > 0 ? 1 / tolerance : 0, map = new Map(), remap = new Uint32Array(n), keep = [];
  const use = attributes ? ATTRS.filter(([k]) => g[k]) : [['pos', 3]];
  for (let i = 0; i < n; i++) {
    let key = '';
    for (const [k, c] of use) { const a = g[k]; for (let j = 0; j < c; j++) { const v = a[i * c + j]; key += (k === 'pos' ? (q ? Math.round(v * q) : v + 0) : Math.round(v * 4096)) + ','; } }
    let id = map.get(key); if (id === undefined) { id = keep.length; map.set(key, id); keep.push(i); }
    remap[i] = id;
  }
  const out = {};
  for (const [k, c] of use) { const s = g[k], d = new Float32Array(keep.length * c); for (let i = 0; i < keep.length; i++) for (let j = 0; j < c; j++) d[i * c + j] = s[keep[i] * c + j]; out[k] = d; }
  let degenerate = 0;
  if (g.idx) {
    const idx = new Uint32Array(g.idx.length); let o = 0;
    for (let i = 0; i < g.idx.length; i += 3) { const a = remap[g.idx[i]], b = remap[g.idx[i + 1]], c = remap[g.idx[i + 2]]; if (a === b || b === c || a === c) { degenerate++; continue; } idx[o++] = a; idx[o++] = b; idx[o++] = c; }
    out.idx = idx.subarray(0, o).slice();
  } else out.idx = null;
  return { geo: g.idx ? compact(out) : out, merged: n - keep.length, degenerate };
}

/** unshare every vertex: 3 fresh vertices per triangle */
export function unindex(g) {
  const T = g.idx.length, out = { idx: new Uint32Array(T) };
  for (const [k, c] of ATTRS) if (g[k]) { const s = g[k], d = new Float32Array(T * c); for (let i = 0; i < T; i++) for (let j = 0; j < c; j++) d[i * c + j] = s[g.idx[i] * c + j]; out[k] = d; }
  for (let i = 0; i < T; i++) out.idx[i] = i;
  return out;
}

export function faceNormals(g) {
  const p = g.pos, x = g.idx, out = new Float32Array(x.length); // un-normalised: length = 2 × area
  for (let i = 0; i < x.length; i += 3) {
    const a = x[i] * 3, b = x[i + 1] * 3, c = x[i + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    out[i] = uy * vz - uz * vy; out[i + 1] = uz * vx - ux * vz; out[i + 2] = ux * vy - uy * vx;
  }
  return out;
}

/**
 * mode 'smooth': area-weighted vertex normals across every triangle sharing a position (seams shade continuously);
 * 'flat': one normal per face (vertices unshared); 'auto': smooth, except across edges sharper than creaseAngle degrees.
 */
export function computeNormals(g, mode = 'smooth', creaseAngle = 40) {
  if (!g.idx) throw new Error('normals need triangles; this is a point cloud');
  if (mode === 'flat') {
    const u = unindex(g), fn = faceNormals(u), n = new Float32Array(u.pos.length);
    for (let i = 0; i < fn.length; i += 3) { const l = Math.hypot(fn[i], fn[i + 1], fn[i + 2]) || 1; for (let k = 0; k < 3; k++) { n[(i + k) * 3] = fn[i] / l; n[(i + k) * 3 + 1] = fn[i + 1] / l; n[(i + k) * 3 + 2] = fn[i + 2] / l; } }
    u.nrm = n; return u;
  }
  const { ids } = positionIds(g.pos), fn = faceNormals(g), V = nv(g), x = g.idx;
  if (mode === 'smooth') {
    const acc = new Float32Array(V * 3);
    for (let i = 0; i < x.length; i++) { const v = ids[x[i]] * 3, f = i - (i % 3); acc[v] += fn[f]; acc[v + 1] += fn[f + 1]; acc[v + 2] += fn[f + 2]; }
    const n = new Float32Array(V * 3);
    for (let i = 0; i < V; i++) { const s = ids[i] * 3, l = Math.hypot(acc[s], acc[s + 1], acc[s + 2]) || 1; n[i * 3] = acc[s] / l; n[i * 3 + 1] = acc[s + 1] / l; n[i * 3 + 2] = acc[s + 2] / l; }
    return { ...g, nrm: n };
  }
  // crease-aware: per corner, average the faces around the same position whose normals are within the angle
  const cosT = Math.cos(creaseAngle * Math.PI / 180), around = new Map();
  for (let i = 0; i < x.length; i++) { const v = ids[x[i]]; let l = around.get(v); if (!l) around.set(v, (l = [])); l.push(i - (i % 3)); }
  const u = unindex(g), n = new Float32Array(u.pos.length);
  const unit = (f) => { const l = Math.hypot(fn[f], fn[f + 1], fn[f + 2]) || 1; return [fn[f] / l, fn[f + 1] / l, fn[f + 2] / l]; };
  for (let i = 0; i < x.length; i++) {
    const f = i - (i % 3), a = unit(f); let sx = 0, sy = 0, sz = 0;
    for (const o of around.get(ids[x[i]])) { const b = unit(o); if (o === f || a[0] * b[0] + a[1] * b[1] + a[2] * b[2] >= cosT) { sx += fn[o]; sy += fn[o + 1]; sz += fn[o + 2]; } }
    const l = Math.hypot(sx, sy, sz) || 1; n[i * 3] = sx / l; n[i * 3 + 1] = sy / l; n[i * 3 + 2] = sz / l;
  }
  u.nrm = n;
  return weld(u, 0, true).geo;
}

/** surface area, signed volume (positive = outward-facing closed surface), centroids */
export function measure(g) {
  const p = g.pos, x = g.idx; let area = 0, vol = 0, cx = 0, cy = 0, cz = 0, sx = 0, sy = 0, sz = 0;
  const bb = bbox(g), ox = bb.center[0], oy = bb.center[1], oz = bb.center[2]; // integrate about the centre for precision
  for (let i = 0; i < x.length; i += 3) {
    const a = x[i] * 3, b = x[i + 1] * 3, c = x[i + 2] * 3;
    const ax = p[a] - ox, ay = p[a + 1] - oy, az = p[a + 2] - oz, bx = p[b] - ox, by = p[b + 1] - oy, bz = p[b + 2] - oz, qx = p[c] - ox, qy = p[c + 1] - oy, qz = p[c + 2] - oz;
    const nx = (by - ay) * (qz - az) - (bz - az) * (qy - ay), ny = (bz - az) * (qx - ax) - (bx - ax) * (qz - az), nz = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax);
    const ar = Math.hypot(nx, ny, nz) / 2; area += ar; sx += ar * (ax + bx + qx) / 3; sy += ar * (ay + by + qy) / 3; sz += ar * (az + bz + qz) / 3;
    const v = (ax * (by * qz - bz * qy) - ay * (bx * qz - bz * qx) + az * (bx * qy - by * qx)) / 6; vol += v;
    cx += v * (ax + bx + qx) / 4; cy += v * (ay + by + qy) / 4; cz += v * (az + bz + qz) / 4;
  }
  return {
    area, volume: vol,
    surfaceCentroid: area ? [sx / area + ox, sy / area + oy, sz / area + oz] : bb.center,
    centerOfMass: Math.abs(vol) > 1e-30 ? [cx / vol + ox, cy / vol + oy, cz / vol + oz] : null,
  };
}

/** Topology report on the position-welded surface. */
export function topology(g, tolerance = 0) {
  const { ids, unique } = positionIds(g.pos, tolerance), x = g.idx, T = x.length / 3, N = nv(g);
  const edges = new Map(); // undirected key → [count, sameDirectionSeen(bitmask of directions)]
  let degenerate = 0, duplicate = 0, zeroArea = 0; const faces = new Set(), fn = faceNormals(g);
  const parent = new Int32Array(N); for (let i = 0; i < N; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const used = new Uint8Array(N);
  for (let t = 0; t < T; t++) {
    const a = ids[x[t * 3]], b = ids[x[t * 3 + 1]], c = ids[x[t * 3 + 2]];
    used[a] = used[b] = used[c] = 1;
    if (a === b || b === c || a === c) { degenerate++; continue; }
    if (Math.hypot(fn[t * 3], fn[t * 3 + 1], fn[t * 3 + 2]) < 1e-20) zeroArea++;
    const s = [a, b, c].sort((p, q) => p - q), fk = s[0] * N * N + s[1] * N + s[2], fks = N < 2e5 ? fk : s.join(',');
    if (faces.has(fks)) duplicate++; else faces.add(fks);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const lo = Math.min(u, v), hi = Math.max(u, v), k = lo * N + hi; let e = edges.get(k); if (!e) edges.set(k, (e = [0, 0, 0]));
      e[0]++; if (u < v) e[1]++; else e[2]++;
      parent[find(u)] = find(v);
    }
  }
  let boundary = 0, nonManifold = 0, misoriented = 0;
  for (const e of edges.values()) { if (e[0] === 1) boundary++; else if (e[0] > 2) nonManifold++; else if (e[1] !== 1) misoriented++; }
  const roots = new Set(); let usedCount = 0; for (let i = 0; i < N; i++) if (used[i] && ids[i] === i) { roots.add(find(i)); usedCount++; }
  let unusedVertices = 0; for (let i = 0; i < N; i++) if (!used[ids[i]]) unusedVertices++;
  const E = edges.size, F = T - degenerate, closed = boundary === 0 && nonManifold === 0 && F > 0;
  const euler = usedCount - E + F;
  return {
    vertices: N, uniquePositions: unique, triangles: T, edges: E, components: roots.size,
    boundaryEdges: boundary, nonManifoldEdges: nonManifold, inconsistentEdges: misoriented, degenerateTriangles: degenerate, zeroAreaTriangles: zeroArea, duplicateTriangles: duplicate, unusedVertices,
    closed, manifold: nonManifold === 0, orientable: misoriented === 0, watertight: closed && misoriented === 0,
    eulerCharacteristic: euler, genus: closed && misoriented === 0 ? (2 * roots.size - euler) / 2 : null,
  };
}

/** make winding consistent inside each connected piece, then turn pieces whose signed volume is negative outward */
export function orient(g) {
  const { ids } = positionIds(g.pos), x = g.idx.slice(), T = x.length / 3, N = nv(g);
  const em = new Map();
  for (let t = 0; t < T; t++) for (let k = 0; k < 3; k++) { const u = ids[x[t * 3 + k]], v = ids[x[t * 3 + (k + 1) % 3]], key = Math.min(u, v) * N + Math.max(u, v); let l = em.get(key); if (!l) em.set(key, (l = [])); l.push(t); }
  const seen = new Uint8Array(T), comp = new Int32Array(T); let flipped = 0, nc = 0;
  const dir = (t, u, v) => { for (let k = 0; k < 3; k++) if (ids[x[t * 3 + k]] === u && ids[x[t * 3 + (k + 1) % 3]] === v) return true; return false; };
  for (let s = 0; s < T; s++) {
    if (seen[s]) continue; seen[s] = 1; comp[s] = nc; const stack = [s];
    while (stack.length) {
      const t = stack.pop();
      for (let k = 0; k < 3; k++) {
        const u = ids[x[t * 3 + k]], v = ids[x[t * 3 + (k + 1) % 3]], l = em.get(Math.min(u, v) * N + Math.max(u, v));
        if (l.length !== 2) continue; const o = l[0] === t ? l[1] : l[0];
        if (seen[o]) continue; seen[o] = 1; comp[o] = nc;
        if (dir(o, u, v)) { const a = x[o * 3 + 1]; x[o * 3 + 1] = x[o * 3 + 2]; x[o * 3 + 2] = a; flipped++; }
        stack.push(o);
      }
    }
    nc++;
  }
  // outward: signed volume per component
  const vol = new Float64Array(nc), p = g.pos;
  for (let t = 0; t < T; t++) { const a = x[t * 3] * 3, b = x[t * 3 + 1] * 3, c = x[t * 3 + 2] * 3; vol[comp[t]] += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]); }
  let inverted = 0;
  for (let c = 0; c < nc; c++) if (vol[c] < 0) inverted++;
  if (inverted) for (let t = 0; t < T; t++) if (vol[comp[t]] < 0) { const a = x[t * 3 + 1]; x[t * 3 + 1] = x[t * 3 + 2]; x[t * 3 + 2] = a; }
  const out = { ...g, idx: x }; if (flipped || inverted) delete out.nrm;
  return { geo: out, flippedTriangles: flipped, invertedComponents: inverted, components: nc };
}

/** drop triangles that are degenerate, zero-area or repeat another triangle's three corners */
export function cleanFaces(g) {
  const { ids } = positionIds(g.pos), x = g.idx, out = new Uint32Array(x.length), seen = new Set(), fn = faceNormals(g); let o = 0, degenerate = 0, duplicate = 0;
  for (let i = 0; i < x.length; i += 3) {
    const a = ids[x[i]], b = ids[x[i + 1]], c = ids[x[i + 2]];
    if (a === b || b === c || a === c || Math.hypot(fn[i], fn[i + 1], fn[i + 2]) < 1e-20) { degenerate++; continue; }
    const k = [a, b, c].sort((p, q) => p - q).join(','); if (seen.has(k)) { duplicate++; continue; } seen.add(k);
    out[o++] = x[i]; out[o++] = x[i + 1]; out[o++] = x[i + 2];
  }
  return { geo: compact({ ...g, idx: out.subarray(0, o).slice() }), degenerate, duplicate };
}

/** boundary loops as arrays of vertex indices (following the open side of each boundary edge) */
export function boundaryLoops(g) {
  const { ids } = positionIds(g.pos), x = g.idx, N = nv(g), count = new Map();
  for (let i = 0; i < x.length; i += 3) for (let k = 0; k < 3; k++) { const u = ids[x[i + k]], v = ids[x[i + (k + 1) % 3]], key = Math.min(u, v) * N + Math.max(u, v); count.set(key, (count.get(key) || 0) + 1); }
  const next = new Map();
  for (let i = 0; i < x.length; i += 3) for (let k = 0; k < 3; k++) { const u = ids[x[i + k]], v = ids[x[i + (k + 1) % 3]]; if (count.get(Math.min(u, v) * N + Math.max(u, v)) === 1) next.set(v, u); } // walk against the face direction
  const loops = [], done = new Set();
  for (const start of next.keys()) {
    if (done.has(start)) continue; const loop = []; let v = start, ok = false;
    for (let guard = 0; guard <= next.size; guard++) { if (done.has(v)) { ok = v === start; break; } done.add(v); loop.push(v); v = next.get(v); if (v === undefined) break; }
    if (ok && loop.length >= 3) loops.push(loop);
  }
  return loops;
}

/** close each boundary loop of at most maxEdges edges with a fan around its centroid */
export function fillHoles(g, maxEdges = Infinity) {
  const loops = boundaryLoops(g).filter((l) => l.length <= maxEdges);
  if (!loops.length) return { geo: g, filled: 0, added: 0 };
  const V = nv(g), extra = loops.length, T = loops.reduce((s, l) => s + l.length, 0);
  const out = { idx: new Uint32Array(g.idx.length + T * 3) }; out.idx.set(g.idx);
  for (const [k, c] of ATTRS) if (g[k] && k !== 'nrm') { out[k] = new Float32Array((V + extra) * c); out[k].set(g[k]); }
  let o = g.idx.length;
  loops.forEach((loop, li) => {
    const c = V + li;
    for (const [k, n] of ATTRS) if (out[k]) for (let j = 0; j < n; j++) { let s = 0; for (const v of loop) s += g[k][v * n + j]; out[k][c * n + j] = s / loop.length; }
    for (let i = 0; i < loop.length; i++) { out.idx[o++] = loop[i]; out.idx[o++] = loop[(i + 1) % loop.length]; out.idx[o++] = c; }
  });
  return { geo: out, filled: loops.length, added: T };
}

/** split every triangle in four. mode 'loop' also moves vertices by Loop's rules (smooth limit surface) */
export function subdivide(g, mode = 'midpoint') {
  const src = mode === 'loop' ? weld(g, 0, false).geo : g;
  const x = src.idx, V = nv(src), T = x.length / 3, mid = new Map(), pairs = [];
  const edge = (a, b) => { const k = Math.min(a, b) * V + Math.max(a, b); let m = mid.get(k); if (m === undefined) { m = V + pairs.length / 2; mid.set(k, m); pairs.push(a, b); } return m; };
  const idx = new Uint32Array(T * 12);
  for (let t = 0; t < T; t++) { const a = x[t * 3], b = x[t * 3 + 1], c = x[t * 3 + 2], ab = edge(a, b), bc = edge(b, c), ca = edge(c, a); idx.set([a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca], t * 12); }
  const E = pairs.length / 2, out = { idx };
  for (const [k, c] of ATTRS) if (src[k] && k !== 'nrm') { const s = src[k], d = new Float32Array((V + E) * c); d.set(s); for (let e = 0; e < E; e++) for (let j = 0; j < c; j++) d[(V + e) * c + j] = (s[pairs[e * 2] * c + j] + s[pairs[e * 2 + 1] * c + j]) / 2; out[k] = d; }
  if (mode === 'loop') {
    const p = src.pos, d = out.pos, opp = new Map(), nb = Array.from({ length: V }, () => new Set()), ecount = new Map();
    for (let t = 0; t < T; t++) for (let k = 0; k < 3; k++) { const a = x[t * 3 + k], b = x[t * 3 + (k + 1) % 3], c = x[t * 3 + (k + 2) % 3], key = Math.min(a, b) * V + Math.max(a, b); let l = opp.get(key); if (!l) opp.set(key, (l = [])); l.push(c); nb[a].add(b); nb[b].add(a); ecount.set(key, (ecount.get(key) || 0) + 1); }
    for (let e = 0; e < E; e++) { const a = pairs[e * 2], b = pairs[e * 2 + 1], l = opp.get(Math.min(a, b) * V + Math.max(a, b)); if (l.length === 2) for (let j = 0; j < 3; j++) d[(V + e) * 3 + j] = 0.375 * (p[a * 3 + j] + p[b * 3 + j]) + 0.125 * (p[l[0] * 3 + j] + p[l[1] * 3 + j]); }
    for (let v = 0; v < V; v++) {
      const ns = [...nb[v]], bn = ns.filter((o) => ecount.get(Math.min(v, o) * V + Math.max(v, o)) === 1);
      if (bn.length === 2) { for (let j = 0; j < 3; j++) d[v * 3 + j] = 0.75 * p[v * 3 + j] + 0.125 * (p[bn[0] * 3 + j] + p[bn[1] * 3 + j]); continue; }
      if (bn.length || !ns.length) continue;
      const n = ns.length, beta = n === 3 ? 3 / 16 : 3 / (8 * n);
      for (let j = 0; j < 3; j++) { let s = 0; for (const o of ns) s += p[o * 3 + j]; d[v * 3 + j] = (1 - n * beta) * p[v * 3 + j] + beta * s; }
    }
  }
  return out;
}

/** Laplacian (shrinks) or Taubin (λ/μ, keeps volume) smoothing of positions; boundary vertices stay unless told otherwise */
export function smooth(g, iterations = 5, lambda = 0.5, mode = 'taubin', pinBoundary = true) {
  const { ids } = positionIds(g.pos), x = g.idx, V = nv(g), nb = new Map(), ec = new Map();
  for (let i = 0; i < x.length; i += 3) for (let k = 0; k < 3; k++) { const a = ids[x[i + k]], b = ids[x[i + (k + 1) % 3]]; if (a === b) continue; let s = nb.get(a); if (!s) nb.set(a, (s = new Set())); s.add(b); s = nb.get(b); if (!s) nb.set(b, (s = new Set())); s.add(a); const key = Math.min(a, b) * V + Math.max(a, b); ec.set(key, (ec.get(key) || 0) + 1); }
  const pinned = new Uint8Array(V);
  if (pinBoundary) for (const [key, c] of ec) if (c === 1) { pinned[Math.floor(key / V)] = 1; pinned[key % V] = 1; }
  const adj = [...nb].map(([v, s]) => [v, [...s]]);
  let p = Float32Array.from(g.pos), q = new Float32Array(p.length);
  const pass = (f) => {
    q.set(p);
    for (const [v, ns] of adj) { if (pinned[v]) continue; let sx = 0, sy = 0, sz = 0; for (const o of ns) { sx += p[o * 3]; sy += p[o * 3 + 1]; sz += p[o * 3 + 2]; } const n = ns.length; q[v * 3] = p[v * 3] + f * (sx / n - p[v * 3]); q[v * 3 + 1] = p[v * 3 + 1] + f * (sy / n - p[v * 3 + 1]); q[v * 3 + 2] = p[v * 3 + 2] + f * (sz / n - p[v * 3 + 2]); }
    [p, q] = [q, p];
  };
  for (let it = 0; it < iterations; it++) { pass(lambda); if (mode === 'taubin') pass(-(lambda + 0.03)); }
  for (let i = 0; i < V; i++) if (ids[i] !== i) { p[i * 3] = p[ids[i] * 3]; p[i * 3 + 1] = p[ids[i] * 3 + 1]; p[i * 3 + 2] = p[ids[i] * 3 + 2]; }
  const out = { ...g, pos: p }; delete out.nrm; return out;
}

// ─────────────────────────────────────────────────────── primitives ──
/** parametric grid: f(u, v) → [x, y, z] for u, v ∈ [0, 1]; triangles face along ∂u × ∂v */
export function grid(nu, nvv, f) {
  const pos = new Float32Array((nu + 1) * (nvv + 1) * 3), uv = new Float32Array((nu + 1) * (nvv + 1) * 2), idx = new Uint32Array(nu * nvv * 6); let o = 0;
  for (let j = 0; j <= nvv; j++) for (let i = 0; i <= nu; i++) { const k = j * (nu + 1) + i, p = f(i / nu, j / nvv); pos[k * 3] = p[0]; pos[k * 3 + 1] = p[1]; pos[k * 3 + 2] = p[2]; uv[k * 2] = i / nu; uv[k * 2 + 1] = j / nvv; }
  for (let j = 0; j < nvv; j++) for (let i = 0; i < nu; i++) { const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1; idx[o++] = a; idx[o++] = b; idx[o++] = d; idx[o++] = a; idx[o++] = d; idx[o++] = c; }
  return { pos, uv, idx };
}
/** flat fan closing a ring of points around a centre; ccw seen from `normalSign` × axis */
function disc(radius, y, segments, up) {
  const pos = new Float32Array((segments + 2) * 3), uv = new Float32Array((segments + 2) * 2), idx = new Uint32Array(segments * 3);
  pos[1] = y; uv[0] = 0.5; uv[1] = 0.5;
  for (let i = 0; i <= segments; i++) { const a = (i % segments) / segments * 2 * Math.PI, k = i + 1; pos[k * 3] = Math.cos(a) * radius; pos[k * 3 + 1] = y; pos[k * 3 + 2] = -Math.sin(a) * radius; uv[k * 2] = 0.5 + Math.cos(a) / 2; uv[k * 2 + 1] = 0.5 + Math.sin(a) / 2; }
  for (let i = 0; i < segments; i++) { idx[i * 3] = 0; if (up) { idx[i * 3 + 1] = i + 1; idx[i * 3 + 2] = i + 2; } else { idx[i * 3 + 1] = i + 2; idx[i * 3 + 2] = i + 1; } }
  return { pos, uv, idx };
}
/** drop zero-area triangles (poles of parametric surfaces) and share coincident vertices that carry the same uv */
const tidy = (g) => cleanFaces(g).geo;

const W = (u) => (u >= 1 ? 0 : u); // closed parameter: the seam lands on exactly the same coordinates
const PHI = (1 + Math.sqrt(5)) / 2;
const SOLIDS = {
  tetrahedron: { v: [1, 1, 1, -1, -1, 1, -1, 1, -1, 1, -1, -1], f: [0, 1, 3, 0, 2, 1, 0, 3, 2, 1, 2, 3] },
  octahedron: { v: [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1], f: [0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0, 4, 2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3, 5] },
  icosahedron: { v: [-1, PHI, 0, 1, PHI, 0, -1, -PHI, 0, 1, -PHI, 0, 0, -1, PHI, 0, 1, PHI, 0, -1, -PHI, 0, 1, -PHI, PHI, 0, -1, PHI, 0, 1, -PHI, 0, -1, -PHI, 0, 1],
    f: [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1] },
};
function solid(name, radius) {
  const s = SOLIDS[name], pos = Float32Array.from(s.v);
  for (let i = 0; i < pos.length; i += 3) { const l = Math.hypot(pos[i], pos[i + 1], pos[i + 2]); pos[i] *= radius / l; pos[i + 1] *= radius / l; pos[i + 2] *= radius / l; }
  return { pos, idx: Uint32Array.from(s.f) };
}
function dodecahedron(radius) {
  // dual of the icosahedron: one vertex per icosahedron face, one pentagon per icosahedron vertex
  const ico = solid('icosahedron', 1), F = ico.idx.length / 3, c = new Float32Array(F * 3);
  for (let f = 0; f < F; f++) { for (let j = 0; j < 3; j++) c[f * 3 + j] = (ico.pos[ico.idx[f * 3] * 3 + j] + ico.pos[ico.idx[f * 3 + 1] * 3 + j] + ico.pos[ico.idx[f * 3 + 2] * 3 + j]) / 3; const l = Math.hypot(c[f * 3], c[f * 3 + 1], c[f * 3 + 2]); for (let j = 0; j < 3; j++) c[f * 3 + j] *= radius / l; }
  const idx = [];
  for (let v = 0; v < 12; v++) {
    const n = [ico.pos[v * 3], ico.pos[v * 3 + 1], ico.pos[v * 3 + 2]], fs = []; for (let f = 0; f < F; f++) if (ico.idx[f * 3] === v || ico.idx[f * 3 + 1] === v || ico.idx[f * 3 + 2] === v) fs.push(f);
    // order the 5 face centres counter-clockwise around n
    const ref = [c[fs[0] * 3] - n[0] * 0, c[fs[0] * 3 + 1], c[fs[0] * 3 + 2]], ux = ref[1] * n[2] - ref[2] * n[1], uy = ref[2] * n[0] - ref[0] * n[2], uz = ref[0] * n[1] - ref[1] * n[0];
    const wx = n[1] * uz - n[2] * uy, wy = n[2] * ux - n[0] * uz, wz = n[0] * uy - n[1] * ux;
    fs.sort((a, b) => Math.atan2(c[a * 3] * ux + c[a * 3 + 1] * uy + c[a * 3 + 2] * uz, c[a * 3] * wx + c[a * 3 + 1] * wy + c[a * 3 + 2] * wz) - Math.atan2(c[b * 3] * ux + c[b * 3 + 1] * uy + c[b * 3 + 2] * uz, c[b * 3] * wx + c[b * 3 + 1] * wy + c[b * 3 + 2] * wz));
    for (let k = 1; k < 4; k++) idx.push(fs[0], fs[k], fs[k + 1]);
  }
  const g = { pos: c, idx: Uint32Array.from(idx) };
  return measure(g).volume < 0 ? flip(g) : g;
}

export const PRIMITIVES = ['box', 'sphere', 'icosphere', 'cylinder', 'cone', 'torus', 'plane', 'disc', 'capsule', 'torusknot', 'tetrahedron', 'octahedron', 'icosahedron', 'dodecahedron'];
/** o: {size:[x,y,z], radius, radiusTop, height, tube, segments, rings, subdivisions, p, q, capped} */
export function primitive(shape, o = {}) {
  const R = o.radius ?? 0.5, H = o.height ?? 1, seg = Math.max(3, o.segments ?? 48), rings = Math.max(2, o.rings ?? Math.round(seg / 2)), TAU = 2 * Math.PI;
  switch (shape) {
    case 'box': {
      const [sx, sy, sz] = o.size ?? [1, 1, 1], n = Math.max(1, o.subdivisions ?? 1), hx = sx / 2, hy = sy / 2, hz = sz / 2;
      const face = (f) => grid(n, n, (u, v) => f(u * 2 - 1, v * 2 - 1));
      return tidy(merge([
        face((a, b) => [hx, b * hy, -a * hz]), face((a, b) => [-hx, b * hy, a * hz]), face((a, b) => [a * hx, hy, -b * hz]),
        face((a, b) => [a * hx, -hy, b * hz]), face((a, b) => [a * hx, b * hy, hz]), face((a, b) => [-a * hx, b * hy, -hz]),
      ]));
    }
    case 'sphere': return tidy(grid(seg, rings, (u, v) => { const th = W(u) * TAU, ph = v * Math.PI, sp = v <= 0 || v >= 1 ? 0 : Math.sin(ph); return [R * Math.cos(th) * sp, R * Math.cos(ph), R * Math.sin(th) * sp]; }));
    case 'icosphere': {
      let g = solid('icosahedron', R); const n = Math.min(7, Math.max(0, o.subdivisions ?? 3));
      for (let i = 0; i < n; i++) { g = subdivide(g); for (let k = 0; k < g.pos.length; k += 3) { const l = Math.hypot(g.pos[k], g.pos[k + 1], g.pos[k + 2]); g.pos[k] *= R / l; g.pos[k + 1] *= R / l; g.pos[k + 2] *= R / l; } }
      return g;
    }
    case 'cylinder': case 'cone': {
      const r0 = R, r1 = shape === 'cone' ? (o.radiusTop ?? 0) : (o.radiusTop ?? R), hs = Math.max(1, o.rings && shape !== 'cone' ? o.rings : 1);
      const parts = [grid(seg, hs, (u, v) => { const a = W(u) * TAU, r = r0 + (r1 - r0) * v; return [Math.cos(a) * r, (v - 0.5) * H, -Math.sin(a) * r]; })];
      if (o.capped !== false) { if (r0 > 0) parts.push(disc(r0, -H / 2, seg, false)); if (r1 > 0) parts.push(disc(r1, H / 2, seg, true)); }
      return tidy(merge(parts));
    }
    case 'torus': { const t = o.tube ?? R * 0.35; return grid(seg, rings, (u, v) => { const a = W(u) * TAU, b = W(v) * TAU, r = R + t * Math.cos(b); return [r * Math.cos(a), t * Math.sin(b), -r * Math.sin(a)]; }); }
    case 'plane': { const [sx, , sz] = o.size ?? [1, 0, 1], n = Math.max(1, o.subdivisions ?? 1); return grid(n, n, (u, v) => [(u - 0.5) * sx, 0, (0.5 - v) * sz]); }
    case 'disc': return disc(R, 0, seg, true);
    case 'capsule': {
      const half = Math.max(0, H / 2 - R), hr = Math.max(2, Math.round(rings / 2));
      return tidy(grid(seg, hr * 2 + 1, (u, v) => {
        const j = Math.round(v * (hr * 2 + 1)), top = j <= hr, ph = (top ? j : j - 1) / (hr * 2) * Math.PI, th = W(u) * TAU;
        const sp = j === 0 || j === hr * 2 + 1 ? 0 : Math.sin(ph);
        return [R * Math.cos(th) * sp, R * Math.cos(ph) + (top ? half : -half), R * Math.sin(th) * sp];
      }));
    }
    case 'torusknot': {
      const p = o.p ?? 2, q = o.q ?? 3, t = o.tube ?? R * 0.2, N = Math.max(16, seg * 4), M = Math.max(3, Math.round(rings / 2));
      const c = (u) => { const a = u * TAU * p, r = R * (0.6 + 0.4 * Math.cos(q * a / p)); return [r * Math.cos(a), R * 0.4 * Math.sin(q * a / p), -r * Math.sin(a)]; };
      return grid(N, M, (u, v) => {
        u = W(u); v = W(v);
        const a = c(u), b = c(u + 1e-4), T = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], B0 = [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
        let nx = T[1] * B0[2] - T[2] * B0[1], ny = T[2] * B0[0] - T[0] * B0[2], nz = T[0] * B0[1] - T[1] * B0[0]; let l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
        let bx = ny * T[2] - nz * T[1], by = nz * T[0] - nx * T[2], bz = nx * T[1] - ny * T[0]; l = Math.hypot(bx, by, bz) || 1; bx /= l; by /= l; bz /= l;
        const w = v * TAU, cs = t * Math.cos(w), sn = t * Math.sin(w);
        return [a[0] + cs * nx + sn * bx, a[1] + cs * ny + sn * by, a[2] + cs * nz + sn * bz];
      });
    }
    case 'tetrahedron': case 'octahedron': case 'icosahedron': return solid(shape, R);
    case 'dodecahedron': return dodecahedron(R);
    default: throw new Error(`unknown shape "${shape}" — one of: ${PRIMITIVES.join(', ')}`);
  }
}

// ───────────────────────────────────────────────── implicit surfaces ──
// Marching tetrahedra on a regular grid (6 tetrahedra per cell): no ambiguous cases, closed output where the surface
// stays inside the box. field(i, j, k) values are sampled once; the surface is where they cross zero (negative = inside).
const TETS = [[0, 5, 1, 6], [0, 1, 2, 6], [0, 2, 3, 6], [0, 3, 7, 6], [0, 7, 4, 6], [0, 4, 5, 6]];
const CORNER = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
export function isosurface(values, nx, ny, nz, origin, step, onProgress) {
  const sx = nx + 1, sy = ny + 1, at = (i, j, k) => (k * sy + j) * sx + i;
  const pos = [], idx = [], cache = new Map(), total = values.length;
  const vert = (a, b) => {
    const key = a < b ? a * total + b : b * total + a; let v = cache.get(key); if (v !== undefined) return v;
    const va = values[a], vb = values[b], t = va / (va - vb);
    const ai = a % sx, aj = Math.floor(a / sx) % sy, ak = Math.floor(a / (sx * sy)), bi = b % sx, bj = Math.floor(b / sx) % sy, bk = Math.floor(b / (sx * sy));
    v = pos.length / 3; pos.push(origin[0] + (ai + (bi - ai) * t) * step[0], origin[1] + (aj + (bj - aj) * t) * step[1], origin[2] + (ak + (bk - ak) * t) * step[2]);
    cache.set(key, v); return v;
  };
  const tri = (a, b, c) => { if (a !== b && b !== c && a !== c) idx.push(a, b, c); };
  const id = new Array(8);
  for (let k = 0; k < nz; k++) {
    if (onProgress && !(k & 7)) onProgress(k / nz);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      let any = 0;
      for (let c = 0; c < 8; c++) { id[c] = at(i + CORNER[c][0], j + CORNER[c][1], k + CORNER[c][2]); if (values[id[c]] < 0) any |= 1 << c; }
      if (any === 0 || any === 255) continue;
      for (const tet of TETS) {
        const inside = [], outside = [];
        for (const c of tet) (values[id[c]] < 0 ? inside : outside).push(id[c]);
        if (!inside.length || !outside.length) continue;
        // orientation of the tetra: sign of its volume in grid space decides the winding
        const c0 = CORNER[tet[0]], c1 = CORNER[tet[1]], c2 = CORNER[tet[2]], c3 = CORNER[tet[3]];
        const ax = c1[0] - c0[0], ay = c1[1] - c0[1], az = c1[2] - c0[2], bx = c2[0] - c0[0], by = c2[1] - c0[1], bz = c2[2] - c0[2], dx = c3[0] - c0[0], dy = c3[1] - c0[1], dz = c3[2] - c0[2];
        const positive = ax * (by * dz - bz * dy) - ay * (bx * dz - bz * dx) + az * (bx * dy - by * dx) > 0;
        const order = tet.map((c) => id[c]), parity = (list) => { // permutation parity of [inside…, outside…] relative to the tetra order
          const perm = list.map((v) => order.indexOf(v)); let inv = 0; for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) if (perm[a] > perm[b]) inv++; return inv % 2 === 0;
        };
        const even = parity([...inside, ...outside]) === positive;
        if (inside.length === 1) { const [p] = inside, [q, r, s] = outside, a = vert(p, q), b = vert(p, r), c = vert(p, s); if (even) tri(a, b, c); else tri(a, c, b); }
        else if (inside.length === 3) { const [q, r, s] = inside, [p] = outside, a = vert(p, q), b = vert(p, r), c = vert(p, s); if (even) tri(a, b, c); else tri(a, c, b); }
        else { const [p, q] = inside, [r, s] = outside, a = vert(p, r), b = vert(p, s), c = vert(q, s), d = vert(q, r); if (even) { tri(a, b, c); tri(a, c, d); } else { tri(a, c, b); tri(a, d, c); } }
      }
    }
  }
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

// ───────────────────────────────────────────────────── other builders ──
/** height field (row-major, w × h values) → surface in X/Z with Y = height; solid adds walls and a flat base */
export function heightfield(values, w, h, sizeX, sizeZ, base) {
  const top = grid(w - 1, h - 1, (u, v) => { const i = Math.round(u * (w - 1)), j = Math.round(v * (h - 1)); return [(u - 0.5) * sizeX, values[j * w + i], (v - 0.5) * sizeZ]; });
  // grid() faces along ∂u × ∂v = +X × +Z = −Y: turn it upward
  flip(top);
  if (base === null || base === undefined) return top;
  const parts = [top];
  const wall = (n, f) => grid(n, 1, (u, v) => { const [x, y, z] = f(Math.round(u * n)); return [x, v ? y : base, z]; });
  const X = (i) => (i / (w - 1) - 0.5) * sizeX, Z = (j) => (j / (h - 1) - 0.5) * sizeZ;
  parts.push(flip(wall(w - 1, (i) => [X(i), values[i], Z(0)])));                                   // −Z edge
  parts.push(wall(w - 1, (i) => [X(i), values[(h - 1) * w + i], Z(h - 1)]));                       // +Z edge
  parts.push(wall(h - 1, (j) => [X(0), values[j * w], Z(j)]));                                     // −X edge
  parts.push(flip(wall(h - 1, (j) => [X(w - 1), values[j * w + w - 1], Z(j)])));                   // +X edge
  { // bottom: a fan from the centre to every rim vertex (walking the rim clockwise seen from above = facing down)
    const rim = []; for (let i = 0; i < w - 1; i++) rim.push([X(i), Z(0)]); for (let j = 0; j < h - 1; j++) rim.push([X(w - 1), Z(j)]); for (let i = w - 1; i > 0; i--) rim.push([X(i), Z(h - 1)]); for (let j = h - 1; j > 0; j--) rim.push([X(0), Z(j)]);
    const n = rim.length, pos = new Float32Array((n + 1) * 3), uv = new Float32Array((n + 1) * 2), idx = new Uint32Array(n * 3); pos[1] = base;
    rim.forEach(([x, z], i) => { pos[(i + 1) * 3] = x; pos[(i + 1) * 3 + 1] = base; pos[(i + 1) * 3 + 2] = z; idx[i * 3] = 0; idx[i * 3 + 1] = i + 1; idx[i * 3 + 2] = ((i + 1) % n) + 1; });
    parts.push({ pos, uv, idx });
  }
  const g = merge(parts); delete g.uv;
  return weld(g, 0, false).geo;
}

/** closed contour loops of a scalar image at `iso` (marching squares, linear interpolation). Returns [[x, y]…] loops in pixel units. */
export function contours(values, w, h, iso) {
  // pad with "outside" so shapes touching the border still close
  const W = w + 2, H = h + 2, f = new Float32Array(W * H).fill(iso - 1); for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) f[(j + 1) * W + i + 1] = values[j * w + i];
  const segs = new Map(); // edge id → next edge id (inside on the left)
  const pt = (e) => { const horiz = e % 2 === 0, c = e >> 1, i = c % W, j = Math.floor(c / W), a = f[c], b = horiz ? f[c + 1] : f[c + W], t = (iso - a) / (b - a); return horiz ? [i + t - 1, j - 1] : [i - 1, j + t - 1]; };
  const E = (i, j, horiz) => ((j * W + i) << 1) | (horiz ? 0 : 1);
  for (let j = 0; j < H - 1; j++) for (let i = 0; i < W - 1; i++) {
    const a = f[j * W + i] >= iso, b = f[j * W + i + 1] >= iso, c = f[(j + 1) * W + i + 1] >= iso, d = f[(j + 1) * W + i] >= iso, code = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
    if (code === 0 || code === 15) continue;
    const T = E(i, j, true), R = E(i + 1, j, false), B = E(i, j + 1, true), L = E(i, j, false);
    const add = (p, q) => segs.set(p, q);
    switch (code) {
      case 1: add(T, L); break; case 2: add(R, T); break; case 3: add(R, L); break; case 4: add(B, R); break;
      case 5: add(T, R); add(B, L); break; case 6: add(B, T); break; case 7: add(B, L); break; case 8: add(L, B); break;
      case 9: add(T, B); break; case 10: add(R, B); add(L, T); break; case 11: add(R, B); break; case 12: add(L, R); break;
      case 13: add(T, R); break; case 14: add(L, T); break; default:
    }
  }
  const loops = [], seen = new Set();
  for (const start of segs.keys()) {
    if (seen.has(start)) continue; const loop = []; let e = start;
    while (e !== undefined && !seen.has(e)) { seen.add(e); loop.push(pt(e)); e = segs.get(e); }
    if (e === start && loop.length >= 3) loops.push(loop);
  }
  return loops;
}

/** cut by the plane n·p = d → closed/open polylines of 3D points */
export function section(g, n, d) {
  const p = g.pos, x = g.idx, segs = [], q = 1e5;
  const cut = (a, b, da, db) => { const t = da / (da - db); return [p[a * 3] + (p[b * 3] - p[a * 3]) * t, p[a * 3 + 1] + (p[b * 3 + 1] - p[a * 3 + 1]) * t, p[a * 3 + 2] + (p[b * 3 + 2] - p[a * 3 + 2]) * t]; };
  for (let i = 0; i < x.length; i += 3) {
    const v = [x[i], x[i + 1], x[i + 2]], ds = v.map((a) => n[0] * p[a * 3] + n[1] * p[a * 3 + 1] + n[2] * p[a * 3 + 2] - d || 1e-12), pts = [];
    for (let k = 0; k < 3; k++) { const a = v[k], b = v[(k + 1) % 3]; if ((ds[k] < 0) !== (ds[(k + 1) % 3] < 0)) pts.push(cut(a, b, ds[k], ds[(k + 1) % 3])); }
    if (pts.length === 2) segs.push(pts);
  }
  // chain segments by rounded endpoints
  const scale = bbox(g).diagonal || 1, key = (pt) => `${Math.round(pt[0] / scale * q)},${Math.round(pt[1] / scale * q)},${Math.round(pt[2] / scale * q)}`;
  for (let i = segs.length - 1; i >= 0; i--) if (key(segs[i][0]) === key(segs[i][1])) segs.splice(i, 1);
  const ends = new Map(); segs.forEach((s, i) => { for (const e of [0, 1]) { const k = key(s[e]); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push([i, e]); } });
  const used = new Uint8Array(segs.length), lines = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue; used[i] = 1; const line = [segs[i][0], segs[i][1]]; let closed = false;
    for (const dirn of [1, 0]) {
      for (;;) {
        const tip = dirn ? line[line.length - 1] : line[0], cand = (ends.get(key(tip)) || []).find(([s]) => !used[s]);
        if (!cand) break; used[cand[0]] = 1; const other = segs[cand[0]][1 - cand[1]]; if (dirn) line.push(other); else line.unshift(other);
      }
    }
    if (line.length > 3 && key(line[0]) === key(line[line.length - 1])) { line.pop(); closed = true; }
    lines.push({ points: line, closed });
  }
  return lines;
}

/** n points spread over the surface in proportion to area, with the face normal of each */
export function sampleSurface(g, n, rnd) {
  const fnm = faceNormals(g), T = fnm.length / 3, cdf = new Float64Array(T); let sum = 0;
  for (let t = 0; t < T; t++) { sum += Math.hypot(fnm[t * 3], fnm[t * 3 + 1], fnm[t * 3 + 2]); cdf[t] = sum; }
  if (!(sum > 0)) throw new Error('the mesh has no surface area to sample');
  const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), col = g.col ? new Float32Array(n * 4) : null, p = g.pos, x = g.idx;
  for (let i = 0; i < n; i++) {
    const r = rnd() * sum; let lo = 0, hi = T - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < r) lo = m + 1; else hi = m; }
    let u = rnd(), v = rnd(); if (u + v > 1) { u = 1 - u; v = 1 - v; } const w = 1 - u - v, a = x[lo * 3], b = x[lo * 3 + 1], c = x[lo * 3 + 2];
    for (let j = 0; j < 3; j++) pos[i * 3 + j] = p[a * 3 + j] * w + p[b * 3 + j] * u + p[c * 3 + j] * v;
    const l = Math.hypot(fnm[lo * 3], fnm[lo * 3 + 1], fnm[lo * 3 + 2]) || 1; nrm[i * 3] = fnm[lo * 3] / l; nrm[i * 3 + 1] = fnm[lo * 3 + 1] / l; nrm[i * 3 + 2] = fnm[lo * 3 + 2] / l;
    if (col) for (let j = 0; j < 4; j++) col[i * 4 + j] = g.col[a * 4 + j] * w + g.col[b * 4 + j] * u + g.col[c * 4 + j] * v;
  }
  return { pos, nrm, idx: null, ...(col ? { col } : {}) };
}

/** connected pieces (by shared positions) as separate geos, largest first */
export function components(g) {
  const { ids } = positionIds(g.pos), x = g.idx, N = nv(g), parent = new Int32Array(N); for (let i = 0; i < N; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  for (let i = 0; i < x.length; i += 3) { const a = find(ids[x[i]]); parent[find(ids[x[i + 1]])] = a; parent[find(ids[x[i + 2]])] = a; }
  const groups = new Map();
  for (let i = 0; i < x.length; i += 3) { const r = find(ids[x[i]]); let l = groups.get(r); if (!l) groups.set(r, (l = [])); l.push(x[i], x[i + 1], x[i + 2]); }
  return [...groups.values()].sort((a, b) => b.length - a.length).map((l) => compact({ ...g, idx: Uint32Array.from(l) }));
}
