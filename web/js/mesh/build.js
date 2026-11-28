// μεταμόρφωσις :: mesh/build — inputs for the modelling tools: a safe expression language for implicit surfaces,
// SVG path / point-list parsing for profiles, and outlines traced from text or a bitmap. Nothing here evaluates
// user text as code: expressions are parsed into a tree of closures over a fixed function table.

// ────────────────────────────────────────────────────── expressions ──
const D2R = Math.PI / 180;
const m1 = (fn) => ({ n: [1, 1], make: ([a]) => (x, y, z) => fn(a(x, y, z)) });
const smin = (a, b, k) => { if (!(k > 0)) return Math.min(a, b); const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };
const FN = {
  sin: m1(Math.sin), cos: m1(Math.cos), tan: m1(Math.tan), asin: m1(Math.asin), acos: m1(Math.acos), atan: m1(Math.atan), sinh: m1(Math.sinh), cosh: m1(Math.cosh), tanh: m1(Math.tanh),
  sqrt: m1(Math.sqrt), abs: m1(Math.abs), exp: m1(Math.exp), log: m1(Math.log), log2: m1(Math.log2), floor: m1(Math.floor), ceil: m1(Math.ceil), round: m1(Math.round), sign: m1(Math.sign), fract: m1((v) => v - Math.floor(v)),
  atan2: { n: [2, 2], make: ([a, b]) => (x, y, z) => Math.atan2(a(x, y, z), b(x, y, z)) },
  pow: { n: [2, 2], make: ([a, b]) => (x, y, z) => Math.pow(a(x, y, z), b(x, y, z)) },
  mod: { n: [2, 2], make: ([a, b]) => (x, y, z) => { const m = b(x, y, z), v = a(x, y, z); return v - m * Math.floor(v / m); } },
  min: { n: [1, 32], make: (as) => (x, y, z) => { let v = Infinity; for (const a of as) { const t = a(x, y, z); if (t < v) v = t; } return v; } },
  max: { n: [1, 32], make: (as) => (x, y, z) => { let v = -Infinity; for (const a of as) { const t = a(x, y, z); if (t > v) v = t; } return v; } },
  length: { n: [1, 3], make: (as) => (x, y, z) => Math.hypot(...as.map((a) => a(x, y, z))) },
  clamp: { n: [3, 3], make: ([v, a, b]) => (x, y, z) => Math.max(a(x, y, z), Math.min(b(x, y, z), v(x, y, z))) },
  mix: { n: [3, 3], make: ([a, b, t]) => (x, y, z) => { const k = t(x, y, z); return a(x, y, z) * (1 - k) + b(x, y, z) * k; } },
  step: { n: [2, 2], make: ([e, v]) => (x, y, z) => (v(x, y, z) < e(x, y, z) ? 0 : 1) },
  smoothstep: { n: [3, 3], make: ([a, b, v]) => (x, y, z) => { const lo = a(x, y, z), t = Math.max(0, Math.min(1, (v(x, y, z) - lo) / (b(x, y, z) - lo))); return t * t * (3 - 2 * t); } },
  if: { n: [3, 3], make: ([c, a, b]) => (x, y, z) => (c(x, y, z) ? a(x, y, z) : b(x, y, z)) },
  // signed distance primitives, centred on the origin (negative inside)
  sphere: { n: [1, 1], make: ([r]) => (x, y, z) => Math.hypot(x, y, z) - r(x, y, z) },
  ellipsoid: { n: [3, 3], make: ([a, b, c]) => (x, y, z) => { const rx = a(x, y, z), ry = b(x, y, z), rz = c(x, y, z), k0 = Math.hypot(x / rx, y / ry, z / rz), k1 = Math.hypot(x / (rx * rx), y / (ry * ry), z / (rz * rz)); return k1 > 0 ? k0 * (k0 - 1) / k1 : -Math.min(rx, ry, rz); } },
  box: { n: [1, 3], make: (as) => (x, y, z) => { const sx = as[0](x, y, z) / 2, sy = (as[1] || as[0])(x, y, z) / 2, sz = (as[2] || as[0])(x, y, z) / 2, qx = Math.abs(x) - sx, qy = Math.abs(y) - sy, qz = Math.abs(z) - sz; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0); } },
  roundbox: { n: [4, 4], make: ([a, b, c, rr]) => (x, y, z) => { const r = rr(x, y, z), qx = Math.abs(x) - a(x, y, z) / 2 + r, qy = Math.abs(y) - b(x, y, z) / 2 + r, qz = Math.abs(z) - c(x, y, z) / 2 + r; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - r; } },
  torus: { n: [2, 2], make: ([R, r]) => (x, y, z) => Math.hypot(Math.hypot(x, z) - R(x, y, z), y) - r(x, y, z) },
  cylinder: { n: [2, 2], make: ([r, h]) => (x, y, z) => { const dx = Math.hypot(x, z) - r(x, y, z), dy = Math.abs(y) - h(x, y, z) / 2; return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)); } },
  capsule: { n: [2, 2], make: ([r, h]) => (x, y, z) => { const rr = r(x, y, z), half = Math.max(0, h(x, y, z) / 2 - rr); return Math.hypot(x, y - Math.max(-half, Math.min(half, y)), z) - rr; } },
  cone: { n: [2, 2], make: ([r, h]) => (x, y, z) => { const R = r(x, y, z), H = h(x, y, z), q = Math.hypot(x, z), yy = y + H / 2, side = (q * H + yy * R - R * H) / Math.hypot(R, H); return Math.max(side, -yy, yy - H); } },
  octahedron: { n: [1, 1], make: ([s]) => (x, y, z) => (Math.abs(x) + Math.abs(y) + Math.abs(z) - s(x, y, z)) * 0.57735027 },
  plane: { n: [0, 4], make: (as) => (x, y, z) => { const nx = as[0] ? as[0](x, y, z) : 0, ny = as[1] ? as[1](x, y, z) : 1, nz = as[2] ? as[2](x, y, z) : 0, l = Math.hypot(nx, ny, nz) || 1; return (x * nx + y * ny + z * nz) / l - (as[3] ? as[3](x, y, z) : 0); } },
  gyroid: { n: [1, 2], make: ([s, t]) => (x, y, z) => { const k = 2 * Math.PI / s(x, y, z), v = Math.sin(x * k) * Math.cos(y * k) + Math.sin(y * k) * Math.cos(z * k) + Math.sin(z * k) * Math.cos(x * k); return (Math.abs(v) - (t ? t(x, y, z) : 0.3)) / k; } },
  schwarz: { n: [1, 2], make: ([s, t]) => (x, y, z) => { const k = 2 * Math.PI / s(x, y, z), v = Math.cos(x * k) + Math.cos(y * k) + Math.cos(z * k); return (Math.abs(v) - (t ? t(x, y, z) : 0.3)) / k; } },
  // combinators
  union: { n: [1, 32], make: (as) => FN.min.make(as) },
  intersect: { n: [1, 32], make: (as) => FN.max.make(as) },
  subtract: { n: [2, 32], make: ([a, ...bs]) => (x, y, z) => { let v = a(x, y, z); for (const b of bs) { const t = -b(x, y, z); if (t > v) v = t; } return v; } },
  blend: { n: [3, 3], make: ([a, b, k]) => (x, y, z) => smin(a(x, y, z), b(x, y, z), k(x, y, z)) },
  carve: { n: [3, 3], make: ([a, b, k]) => (x, y, z) => -smin(-a(x, y, z), b(x, y, z), k(x, y, z)) },
  shell: { n: [2, 2], make: ([a, t]) => (x, y, z) => Math.abs(a(x, y, z)) - t(x, y, z) / 2 },
  offset: { n: [2, 2], make: ([a, d]) => (x, y, z) => a(x, y, z) - d(x, y, z) },
  // space transforms: evaluate the first argument somewhere else
  move: { n: [4, 4], make: ([e, a, b, c]) => (x, y, z) => e(x - a(x, y, z), y - b(x, y, z), z - c(x, y, z)) },
  scale: { n: [2, 2], make: ([e, s]) => (x, y, z) => { const k = s(x, y, z); return e(x / k, y / k, z / k) * k; } },
  rotx: { n: [2, 2], make: ([e, d]) => (x, y, z) => { const a = d(x, y, z) * D2R, c = Math.cos(a), s = Math.sin(a); return e(x, c * y + s * z, -s * y + c * z); } },
  roty: { n: [2, 2], make: ([e, d]) => (x, y, z) => { const a = d(x, y, z) * D2R, c = Math.cos(a), s = Math.sin(a); return e(c * x - s * z, y, s * x + c * z); } },
  rotz: { n: [2, 2], make: ([e, d]) => (x, y, z) => { const a = d(x, y, z) * D2R, c = Math.cos(a), s = Math.sin(a); return e(c * x + s * y, -s * x + c * y, z); } },
  twist: { n: [2, 2], make: ([e, d]) => (x, y, z) => { const a = d(x, y, z) * D2R * y, c = Math.cos(a), s = Math.sin(a); return e(c * x - s * z, y, s * x + c * z); } },
  repeat: { n: [2, 4], make: ([e, a, b, c]) => (x, y, z) => { const px = a(x, y, z), py = b ? b(x, y, z) : px, pz = c ? c(x, y, z) : px, w = (v, p) => (p > 0 ? v - p * Math.round(v / p) : v); return e(w(x, px), w(y, py), w(z, pz)); } },
  mirror: { n: [1, 1], make: ([e]) => (x, y, z) => e(Math.abs(x), y, z) },
};
const VARS = { x: (x) => x, y: (x, y) => y, z: (x, y, z) => z, r: (x, y, z) => Math.hypot(x, y, z), pi: () => Math.PI, tau: () => 2 * Math.PI, e: () => Math.E };
export const EXPR_HELP = `variables x y z r; constants pi tau e; operators + - * / % ^ and < > <= >= == != (1 or 0); maths ${Object.keys(FN).slice(0, 29).join(' ')}; solids (signed distance, centred, negative inside) sphere(r) ellipsoid(rx,ry,rz) box(sx[,sy,sz]) roundbox(sx,sy,sz,r) torus(R,r) cylinder(r,h) capsule(r,h) cone(r,h) octahedron(s) plane(nx,ny,nz,d) gyroid(period[,thickness]) schwarz(period[,thickness]); combine union(a,b,…) intersect(a,b,…) subtract(a,b,…) blend(a,b,k) carve(a,b,k) shell(a,thickness) offset(a,d); place move(a,dx,dy,dz) scale(a,s) rotx|roty|rotz(a,degrees) twist(a,degreesPerUnit) repeat(a,px[,py,pz]) mirror(a)`;

/** compile "sphere(1) - 0.2*sin(8*x)" → f(x, y, z). Throws with the position of the first problem. */
export function compileExpr(src) {
  if (typeof src !== 'string' || !src.trim()) throw new Error('the expression is empty');
  if (src.length > 4000) throw new Error('the expression is longer than 4000 characters');
  const toks = []; const re = /\s*(?:(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z_0-9]*)|(<=|>=|==|!=|[-+*/%^(),<>]))/y; let m, at = 0;
  while (at < src.length) {
    if (/^\s*$/.test(src.slice(at))) break;
    re.lastIndex = at; m = re.exec(src);
    if (!m) throw new Error(`cannot read the expression at position ${at + 1}: "${src.slice(at, at + 12)}" — allowed: ${EXPR_HELP}`);
    toks.push(m[1] !== undefined ? { t: 'n', v: parseFloat(m[1]), at } : m[2] !== undefined ? { t: 'id', v: m[2], at } : { t: 'op', v: m[3], at }); at = re.lastIndex;
  }
  let k = 0, nodes = 0;
  const peek = () => toks[k], isOp = (v) => toks[k] && toks[k].t === 'op' && toks[k].v === v;
  const fail = (msg) => { throw new Error(`${msg} (position ${(toks[k]?.at ?? src.length) + 1} of "${src.length > 80 ? src.slice(0, 77) + '…' : src}")`); };
  const node = (f) => { if (++nodes > 2000) fail('the expression is too large'); return f; };
  const bin = (ops, next) => () => { let a = next(); for (;;) { const t = peek(); if (!t || t.t !== 'op' || !ops[t.v]) return a; k++; const b = next(), l = a, fn = ops[t.v]; a = node((x, y, z) => fn(l(x, y, z), b(x, y, z))); } };
  let expr;
  const primary = () => {
    const t = peek(); if (!t) fail('the expression ends where a value is expected');
    k++;
    if (t.t === 'n') { const v = t.v; return node(() => v); }
    if (t.t === 'op' && t.v === '(') { const a = expr(); if (!isOp(')')) fail('missing ")"'); k++; return a; }
    if (t.t === 'id') {
      const name = t.v.toLowerCase();
      if (isOp('(')) {
        const fn = Object.prototype.hasOwnProperty.call(FN, name) ? FN[name] : null; if (!fn) { k--; fail(`unknown function "${t.v}" — available: ${Object.keys(FN).join(' ')}`); }
        k++; const args = []; if (!isOp(')')) for (;;) { args.push(expr()); if (isOp(',')) { k++; continue; } break; }
        if (!isOp(')')) fail(`missing ")" after the arguments of ${name}`); k++;
        if (args.length < fn.n[0] || args.length > fn.n[1]) fail(`${name}() takes ${fn.n[0] === fn.n[1] ? fn.n[0] : `${fn.n[0]} to ${fn.n[1]}`} argument(s), got ${args.length}`);
        return node(fn.make(args));
      }
      if (Object.prototype.hasOwnProperty.call(VARS, name)) return node(VARS[name]);
      k--; fail(`unknown name "${t.v}" — variables are x, y, z, r; constants pi, tau, e; functions need parentheses`);
    }
    k--; return fail(`unexpected "${t.v}"`);
  };
  const unary = () => { if (isOp('-')) { k++; const a = unary(); return node((x, y, z) => -a(x, y, z)); } if (isOp('+')) { k++; return unary(); } const a = primary(); if (isOp('^')) { k++; const b = unary(); return node((x, y, z) => Math.pow(a(x, y, z), b(x, y, z))); } return a; };
  const mul = bin({ '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a - b * Math.floor(a / b) }, unary);
  const add = bin({ '+': (a, b) => a + b, '-': (a, b) => a - b }, mul);
  expr = bin({ '<': (a, b) => +(a < b), '>': (a, b) => +(a > b), '<=': (a, b) => +(a <= b), '>=': (a, b) => +(a >= b), '==': (a, b) => +(a === b), '!=': (a, b) => +(a !== b) }, add);
  const f = expr();
  if (k < toks.length) fail(`unexpected "${toks[k].v}"`);
  return f;
}

// ───────────────────────────────────────────────── 2D outlines (XY) ──
/** "0,0 2,0 2,1; 0.5,0.2 1,0.2 1,0.8" → loops; ";" starts another loop (holes resolve by the even-odd rule) */
export function parsePoints(s) {
  if (Array.isArray(s)) { // [[x,y],…] or [[[x,y],…],…]
    const loops = Array.isArray(s[0]?.[0]) ? s : [s];
    return loops.map((l) => l.map((p) => { if (!Array.isArray(p) || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1])) throw new Error('points must be [x, y] pairs'); return [+p[0], +p[1]]; }));
  }
  return String(s).split(';').map((part) => { const n = part.trim().split(/[\s,]+/).filter(Boolean).map(Number); if (n.some((v) => !Number.isFinite(v)) || n.length % 2) throw new Error(`cannot read points "${part.trim().slice(0, 40)}" — write "x,y x,y x,y" (pairs of numbers; ";" starts another loop)`); const l = []; for (let i = 0; i < n.length; i += 2) l.push([n[i], n[i + 1]]); return l; }).filter((l) => l.length);
}

/** SVG path data → loops of [x, y] (curves flattened; open subpaths are closed). y is NOT flipped here. */
export function parsePath(d, segments = 16) {
  const toks = String(d).match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || [], loops = []; let cur = null, i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, prev = '';
  const n = () => { if (i >= toks.length || /^[a-zA-Z]$/.test(toks[i])) throw new Error(`SVG path: command "${cmd}" is missing a number near token ${i}`); return parseFloat(toks[i++]); };
  const to = (nx, ny) => { cur.push([nx, ny]); x = nx; y = ny; };
  const cubic = (x1, y1, x2, y2, x3, y3) => { const x0 = x, y0 = y; for (let s = 1; s <= segments; s++) { const t = s / segments, u = 1 - t; cur.push([u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]); } x = x3; y = y3; };
  const arc = (rx, ry, phi, large, sweep, x2, y2) => {
    if (!rx || !ry) return to(x2, y2); rx = Math.abs(rx); ry = Math.abs(ry);
    const c = Math.cos(phi * D2R), s = Math.sin(phi * D2R), dx = (x - x2) / 2, dy = (y - y2) / 2, x1 = c * dx + s * dy, y1 = -s * dx + c * dy;
    const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry); if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    const sq = Math.max(0, (rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1) / (rx * rx * y1 * y1 + ry * ry * x1 * x1)), co = (large !== sweep ? 1 : -1) * Math.sqrt(sq), cx1 = co * rx * y1 / ry, cy1 = -co * ry * x1 / rx;
    const cx = c * cx1 - s * cy1 + (x + x2) / 2, cy = s * cx1 + c * cy1 + (y + y2) / 2, a0 = Math.atan2((y1 - cy1) / ry, (x1 - cx1) / rx); let da = Math.atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - a0;
    if (sweep && da < 0) da += 2 * Math.PI; else if (!sweep && da > 0) da -= 2 * Math.PI;
    const steps = Math.max(2, Math.ceil(Math.abs(da) / (2 * Math.PI) * segments * 4));
    for (let k = 1; k <= steps; k++) { const a = a0 + da * k / steps; cur.push([cx + rx * Math.cos(a) * c - ry * Math.sin(a) * s, cy + rx * Math.cos(a) * s + ry * Math.sin(a) * c]); }
    x = x2; y = y2;
  };
  while (i < toks.length) {
    if (/^[a-zA-Z]$/.test(toks[i])) cmd = toks[i++]; else if (!cmd) throw new Error('SVG path must start with a command such as M');
    else if (cmd === 'M') cmd = 'L'; else if (cmd === 'm') cmd = 'l';
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    if (C !== 'M' && C !== 'Z' && !cur) { cur = [[x, y]]; loops.push(cur); }
    if (C === 'M') { x = n() + ox; y = n() + oy; sx = x; sy = y; cur = [[x, y]]; loops.push(cur); }
    else if (C === 'L') to(n() + ox, n() + oy);
    else if (C === 'H') to(n() + ox, y);
    else if (C === 'V') to(x, n() + oy);
    else if (C === 'C') { const a = n() + ox, b = n() + oy, c2 = n() + ox, d2 = n() + oy, e = n() + ox, f = n() + oy; cubic(a, b, c2, d2, e, f); px = c2; py = d2; }
    else if (C === 'S') { const a = /[CS]/i.test(prev) ? 2 * x - px : x, b = /[CS]/i.test(prev) ? 2 * y - py : y, c2 = n() + ox, d2 = n() + oy, e = n() + ox, f = n() + oy; cubic(a, b, c2, d2, e, f); px = c2; py = d2; }
    else if (C === 'Q') { const a = n() + ox, b = n() + oy, e = n() + ox, f = n() + oy, x0 = x, y0 = y; cubic(x0 + 2 / 3 * (a - x0), y0 + 2 / 3 * (b - y0), e + 2 / 3 * (a - e), f + 2 / 3 * (b - f), e, f); px = a; py = b; }
    else if (C === 'T') { const a = /[QT]/i.test(prev) ? 2 * x - px : x, b = /[QT]/i.test(prev) ? 2 * y - py : y, e = n() + ox, f = n() + oy, x0 = x, y0 = y; cubic(x0 + 2 / 3 * (a - x0), y0 + 2 / 3 * (b - y0), e + 2 / 3 * (a - e), f + 2 / 3 * (b - f), e, f); px = a; py = b; }
    else if (C === 'A') { const rx = n(), ry = n(), phi = n(), large = n(), sweep = n(), e = n() + ox, f = n() + oy; arc(rx, ry, phi, !!large, !!sweep, e, f); }
    else if (C === 'Z') { x = sx; y = sy; cur = null; }
    else throw new Error(`SVG path: unsupported command "${cmd}"`);
    prev = cmd;
  }
  return tidyLoops(loops);
}
export function tidyLoops(loops) {
  return loops.map((l) => { const out = []; for (const p of l) { const q = out[out.length - 1]; if (!q || Math.abs(q[0] - p[0]) > 1e-9 || Math.abs(q[1] - p[1]) > 1e-9) out.push(p); } if (out.length > 1 && Math.abs(out[0][0] - out[out.length - 1][0]) < 1e-9 && Math.abs(out[0][1] - out[out.length - 1][1]) < 1e-9) out.pop(); return out; }).filter((l) => l.length >= 3);
}

/** outlines of the filled shapes of an SVG document (path, polygon, rect, circle, ellipse; transforms are ignored). y flipped to point up. */
export function parseSvg(text, segments = 16) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml'); if (doc.querySelector('parsererror')) throw new Error('the SVG file is not well-formed XML');
  const loops = [], num = (el, a) => parseFloat(el.getAttribute(a) || '0') || 0, counts = {}; let transforms = 0;
  for (const el of doc.querySelectorAll('path, polygon, rect, circle, ellipse')) {
    const tag = el.tagName.toLowerCase(); counts[tag] = (counts[tag] || 0) + 1;
    for (let p = el; p && p.getAttribute; p = p.parentNode) if (p.getAttribute('transform')) { transforms++; break; }
    if (tag === 'path') loops.push(...parsePath(el.getAttribute('d') || '', segments));
    else if (tag === 'polygon') loops.push(...parsePoints(el.getAttribute('points') || ''));
    else if (tag === 'rect') { const x = num(el, 'x'), y = num(el, 'y'), w = num(el, 'width'), h = num(el, 'height'); if (w > 0 && h > 0) loops.push([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]); }
    else { const cx = num(el, 'cx'), cy = num(el, 'cy'), rx = tag === 'circle' ? num(el, 'r') : num(el, 'rx'), ry = tag === 'circle' ? rx : num(el, 'ry'), n = Math.max(12, segments * 4); if (rx > 0 && ry > 0) loops.push(Array.from({ length: n }, (_, i) => [cx + rx * Math.cos(i / n * 2 * Math.PI), cy + ry * Math.sin(i / n * 2 * Math.PI)])); }
  }
  for (const l of loops) for (const p of l) p[1] = -p[1];
  return { loops: tidyLoops(loops), counts, transforms };
}

/** rasterise text and return its alpha coverage: {values (0…1), w, h, scale: world units per pixel for a cap height of `size`} */
export function textMask(text, { font = 'sans-serif', bold = true, italic = false, px = 160 } = {}) {
  const lines = String(text).split('\n'), spec = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${px}px ${font}`;
  const probe = (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : Object.assign(document.createElement('canvas'), { width: 8, height: 8 })).getContext('2d'); probe.font = spec;
  const lh = Math.round(px * 1.2), pad = Math.round(px * 0.25), w = Math.min(8192, Math.ceil(Math.max(1, ...lines.map((l) => probe.measureText(l).width))) + 2 * pad), h = Math.min(8192, lh * lines.length + 2 * pad);
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d', { willReadFrequently: true });
  g.font = spec; g.textBaseline = 'alphabetic'; g.fillStyle = '#fff';
  lines.forEach((l, i) => g.fillText(l, pad, pad + px + i * lh));
  const d = g.getImageData(0, 0, w, h).data, values = new Float32Array(w * h); for (let i = 0; i < w * h; i++) values[i] = d[i * 4 + 3] / 255;
  return { values, w, h, px };
}
