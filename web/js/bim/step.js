// μεταμόρφωσις :: bim/step — ISO 10303-21 ("STEP physical file"), the text format IFC is stored in.
// The reader makes one pass over the bytes and only records where each instance is (#id, type, argument span);
// arguments are parsed on demand, so a 100 MB file costs a few typed arrays and no object per line.
// The writer serialises plain JS values back; an editor splices single arguments without touching other bytes.

export class Ref { constructor(id) { this.id = id; } }
export class Enum { constructor(v) { this.v = v; } }
export class Typed { constructor(type, value) { this.type = type; this.value = value; } }
export class Int { constructor(v) { this.v = Math.round(v); } }
/** `*` in a file: "derived, not stored here" */
export const STAR = Object.freeze({ star: true });
export const ref = (id) => new Ref(id), en = (v) => new Enum(v), typed = (t, v) => new Typed(t, v), int = (v) => new Int(v);

const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12;
const isDigit = (c) => c >= 48 && c <= 57;
const isNameChar = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || isDigit(c) || c === 95 || c === 45;
const ascii = (b, s, e) => { let out = ''; for (let i = s; i < e; i += 8192) out += String.fromCharCode.apply(null, b.subarray(i, Math.min(e, i + 8192))); return out; };

/** decode the body of a STEP string (between the quotes): '' \\ \S\ \X\ \X2\ \X4\, raw UTF-8 or Latin-1 tolerated */
export function decodeString(b, s, e) {
  let plain = true;
  for (let i = s; i < e; i++) { const c = b[i]; if (c === 39 || c === 92 || c > 126) { plain = false; break; } }
  if (plain) return ascii(b, s, e);
  let raw;
  try { raw = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(s, e)); } catch { raw = new TextDecoder('latin1').decode(b.subarray(s, e)); }
  let out = '', i = 0; const n = raw.length;
  while (i < n) {
    const c = raw[i];
    if (c === "'" && raw[i + 1] === "'") { out += "'"; i += 2; continue; }
    if (c !== '\\') { out += c; i++; continue; }
    const d = raw[i + 1];
    if (d === '\\') { out += '\\'; i += 2; continue; }
    if (d === 'S' && raw[i + 2] === '\\') { out += String.fromCharCode(raw.charCodeAt(i + 3) + 128); i += 4; continue; }
    if (d === 'X' && raw[i + 2] === '\\') { out += String.fromCharCode(parseInt(raw.substr(i + 3, 2), 16)); i += 5; continue; }
    if (d === 'X' && (raw[i + 2] === '2' || raw[i + 2] === '4') && raw[i + 3] === '\\') {
      const w = raw[i + 2] === '2' ? 4 : 8, end = raw.indexOf('\\X0\\', i + 4), stop = end < 0 ? n : end;
      for (let k = i + 4; k + w <= stop; k += w) { const cp = parseInt(raw.substr(k, w), 16); if (Number.isFinite(cp)) out += String.fromCodePoint(cp); }
      i = end < 0 ? n : end + 4; continue;
    }
    if (d === 'P' && raw[i + 3] === '\\') { i += 4; continue; } // code page switch: ignored
    out += c; i++;
  }
  return out;
}
export function encodeString(s) {
  let out = "'", run = '';
  const flush = () => { if (run) { out += `\\X2\\${run}\\X0\\`; run = ''; } };
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 32 && c <= 126) { flush(); out += c === 39 ? "''" : c === 92 ? '\\\\' : s[i]; }
    else run += c.toString(16).toUpperCase().padStart(4, '0'); // UTF-16 code units, surrogates included
  }
  flush(); return `${out}'`;
}
export function real(x) {
  if (!Number.isFinite(x)) return '0.';
  if (Number.isInteger(x) && Math.abs(x) < 1e15) return `${x}.`;
  let s = String(+x.toPrecision(15));
  if (s.includes('e')) { let [m, e] = s.split('e'); if (!m.includes('.')) m += '.'; return `${m}E${+e}`; }
  return s.includes('.') ? s : `${s}.`;
}
/** JS value → STEP text. Plain numbers are REAL; wrap integers in int(). */
export function ser(v) {
  if (v === null || v === undefined) return '$';
  if (v === STAR) return '*';
  if (typeof v === 'number') return real(v);
  if (typeof v === 'string') return encodeString(v);
  if (typeof v === 'boolean') return v ? '.T.' : '.F.';
  if (v instanceof Ref) return `#${v.id}`;
  if (v instanceof Enum) return `.${v.v}.`;
  if (v instanceof Int) return String(v.v);
  if (v instanceof Typed) return `${v.type}(${Array.isArray(v.value) && v.multi ? v.value.map(ser).join(',') : ser(v.value)})`;
  if (Array.isArray(v)) return `(${v.map(ser).join(',')})`;
  if (ArrayBuffer.isView(v)) return `(${Array.from(v, real).join(',')})`;
  throw new Error(`cannot write a ${typeof v} into a STEP file`);
}

/** parse the arguments between byte offsets s and e (the inside of the outer parentheses) → array of values */
export function parseArgs(b, s, e) {
  let p = s;
  const ws = () => { for (;;) { while (p < e && isWs(b[p])) p++; if (b[p] === 47 && b[p + 1] === 42) { p += 2; while (p < e && !(b[p] === 42 && b[p + 1] === 47)) p++; p += 2; } else break; } };
  const list = () => { const out = []; for (;;) { ws(); if (p >= e || b[p] === 41) break; out.push(value()); ws(); if (b[p] === 44) p++; else if (p < e && b[p] !== 41) p++; } return out; };
  const value = () => {
    const c = b[p];
    if (c === 36) { p++; return null; }
    if (c === 42) { p++; return STAR; }
    if (c === 35) { p++; let n = 0; while (p < e && isDigit(b[p])) n = n * 10 + b[p++] - 48; return new Ref(n); }
    if (c === 39) { const st = ++p; for (;;) { if (p >= e) break; if (b[p] === 39) { if (b[p + 1] === 39) p += 2; else break; } else p++; } const str = decodeString(b, st, p); p++; return str; }
    if (c === 46 && !isDigit(b[p + 1])) { const st = ++p; while (p < e && b[p] !== 46) p++; const v = ascii(b, st, p); p++; return new Enum(v); }
    if (c === 40) { p++; const l = list(); p++; return l; }
    if (c === 34) { const st = ++p; while (p < e && b[p] !== 34) p++; const v = ascii(b, st, p); p++; return { binary: v }; }
    if (isDigit(c) || c === 45 || c === 43 || c === 46) { const st = p; let isReal = false; p++; while (p < e) { const d = b[p]; if (isDigit(d)) p++; else if (d === 46 || d === 69 || d === 101 || ((d === 45 || d === 43) && (b[p - 1] === 69 || b[p - 1] === 101))) { isReal = true; p++; } else break; } const v = parseFloat(ascii(b, st, p)); return isReal ? v : v; }
    if (isNameChar(c)) { const st = p; while (p < e && isNameChar(b[p])) p++; const name = ascii(b, st, p).toUpperCase(); ws(); if (b[p] !== 40) return new Enum(name); p++; const l = list(); p++; const t = new Typed(name, l.length === 1 ? l[0] : l); if (l.length !== 1) t.multi = true; return t; }
    p++; return null;
  };
  return list();
}
/** byte spans [start, end) of each top-level argument */
export function argSpans(b, s, e) {
  const out = []; let p = s, depth = 0, st = s;
  while (p < e) {
    const c = b[p];
    if (c === 39) { p++; for (;;) { if (p >= e) break; if (b[p] === 39) { if (b[p + 1] === 39) p += 2; else break; } else p++; } p++; continue; }
    if (c === 40) depth++; else if (c === 41) depth--; else if (c === 44 && depth === 0) { out.push([st, p]); st = p + 1; }
    p++;
  }
  if (e > s) out.push([st, e]);
  return out.map(([a, z]) => { while (a < z && isWs(b[a])) a++; while (z > a && isWs(b[z - 1])) z--; return [a, z]; });
}

const find = (b, text, from = 0, to = b.length) => { const n = text.length, c0 = text.charCodeAt(0); outer: for (let i = from; i <= to - n; i++) { if (b[i] !== c0) continue; for (let k = 1; k < n; k++) if (b[i + k] !== text.charCodeAt(k)) continue outer; return i; } return -1; };

export class StepFile {
  /** @param {Uint8Array} bytes */
  constructor(bytes, onProgress) {
    this.bytes = bytes;
    const b = bytes, n = b.length;
    if (find(b, 'ISO-10303-21', 0, Math.min(n, 4096)) < 0) {
      const head = ascii(b, 0, Math.min(n, 4));
      throw new Error(head.startsWith('PK') ? 'this is a zip archive (probably .ifcZIP) — unpack it first with archive.extract and pass the .ifc inside' : head.startsWith('<?xm') || head.startsWith('<ifc') ? 'this is ifcXML; only the STEP form of IFC (.ifc, "ISO-10303-21") is read here' : 'not a STEP file: it does not start with ISO-10303-21 (is this really an .ifc?)');
    }
    const hs = find(b, 'HEADER;', 0, Math.min(n, 65536)); let ds = find(b, 'DATA;', Math.max(0, hs), n);
    if (ds < 0) throw new Error('the file has no DATA section (truncated or not a STEP physical file)');
    this.header = hs >= 0 ? parseHeader(b, hs + 7, ds) : {};
    this.dataStart = ds + 5;
    let cap = Math.max(1024, Math.ceil(n / 60));
    let ids = new Int32Array(cap), ty = new Uint16Array(cap), a0 = new Uint32Array(cap), a1 = new Uint32Array(cap), s0 = new Uint32Array(cap), s1 = new Uint32Array(cap);
    const names = [], nameIx = new Map(); let count = 0, p = this.dataStart, maxId = 0, lastProg = 0; this.problems = [];
    const intern = (st, e) => { const k = ascii(b, st, e).toUpperCase(); let i = nameIx.get(k); if (i === undefined) { i = names.length; names.push(k); nameIx.set(k, i); } return i; };
    const complexIx = (() => { names.push('(COMPLEX)'); nameIx.set('(COMPLEX)', 0); return 0; })();
    const skipWs = () => { for (;;) { while (p < n && isWs(b[p])) p++; if (b[p] === 47 && b[p + 1] === 42) { p += 2; while (p < n && !(b[p] === 42 && b[p + 1] === 47)) p++; p += 2; } else break; } };
    const toClose = () => { // p just after '(' → returns index of the matching ')'
      let depth = 1;
      while (p < n) { const c = b[p]; if (c === 39) { p++; for (;;) { if (p >= n) return -1; if (b[p] === 39) { if (b[p + 1] === 39) p += 2; else break; } else p++; } } else if (c === 40) depth++; else if (c === 41) { if (--depth === 0) return p; } p++; }
      return -1;
    };
    this.dataEnd = n;
    while (p < n) {
      skipWs(); if (p >= n) break;
      const start = p;
      if (b[p] === 35) {
        p++; let id = 0; while (isDigit(b[p])) id = id * 10 + b[p++] - 48;
        skipWs(); if (b[p] !== 61) { this.problems.push(`instance #${id}: expected "=" at byte ${p}`); while (p < n && b[p] !== 59) p++; p++; continue; } p++; skipWs();
        let t, s, e;
        if (b[p] === 40) { t = complexIx; p++; s = p; e = toClose(); }
        else { const ts = p; while (p < n && isNameChar(b[p])) p++; t = intern(ts, p); skipWs(); if (b[p] !== 40) { this.problems.push(`instance #${id}: no argument list`); while (p < n && b[p] !== 59) p++; p++; continue; } p++; s = p; e = toClose(); }
        if (e < 0) { this.problems.push(`instance #${id} is not terminated — the file is truncated at byte ${n}`); break; }
        p = e + 1; while (p < n && b[p] !== 59) p++; p++;
        if (count === cap) { cap *= 2; const g = (A, T) => { const x = new T(cap); x.set(A); return x; }; ids = g(ids, Int32Array); ty = g(ty, Uint16Array); a0 = g(a0, Uint32Array); a1 = g(a1, Uint32Array); s0 = g(s0, Uint32Array); s1 = g(s1, Uint32Array); }
        ids[count] = id; ty[count] = t; a0[count] = s; a1[count] = e; s0[count] = start; s1[count] = p; count++; if (id > maxId) maxId = id;
        if (onProgress && p - lastProg > 8e6) { lastProg = p; onProgress(p / n); }
      } else if (b[p] === 69 && find(b, 'ENDSEC', p, p + 6) === p) { this.dataEnd = p; break; }
      else { while (p < n && b[p] !== 59) p++; p++; }
    }
    this.count = count; this.maxId = maxId; this.typeNames = names;
    this.ids = ids.subarray(0, count); this.ty = ty.subarray(0, count); this.a0 = a0.subarray(0, count); this.a1 = a1.subarray(0, count); this.s0 = s0.subarray(0, count); this.s1 = s1.subarray(0, count);
    // id → index
    this.duplicateIds = [];
    if (maxId < Math.max(4e6, count * 8)) { const m = new Int32Array(maxId + 1).fill(-1); for (let i = 0; i < count; i++) { if (m[this.ids[i]] >= 0) this.duplicateIds.push(this.ids[i]); m[this.ids[i]] = i; } this.ix = (id) => (id >= 0 && id <= maxId ? m[id] : -1); }
    else { const m = new Map(); for (let i = 0; i < count; i++) { if (m.has(this.ids[i])) this.duplicateIds.push(this.ids[i]); m.set(this.ids[i], i); } this.ix = (id) => m.get(id) ?? -1; }
    this._byType = null;
  }
  get schema() { return (this.header.schemas?.[0] || '').toUpperCase(); }
  /** Map TYPE → Int32Array of instance indexes */
  get byType() {
    if (this._byType) return this._byType;
    const counts = new Int32Array(this.typeNames.length); for (let i = 0; i < this.count; i++) counts[this.ty[i]]++;
    const arrs = Array.from(counts, (c) => new Int32Array(c)), fill = new Int32Array(counts.length);
    for (let i = 0; i < this.count; i++) { const t = this.ty[i]; arrs[t][fill[t]++] = i; }
    this._byType = new Map(this.typeNames.map((nm, i) => [nm, arrs[i]]).filter(([, a]) => a.length));
    return this._byType;
  }
  typeAt(i) { return this.typeNames[this.ty[i]]; }
  argsAt(i) { return parseArgs(this.bytes, this.a0[i], this.a1[i]); }
  /** {id, type, args} or null */
  get(id) { const i = this.ix(id); return i < 0 ? null : { id, i, type: this.typeNames[this.ty[i]], args: this.argsAt(i) }; }
  typeOf(id) { const i = this.ix(id); return i < 0 ? null : this.typeNames[this.ty[i]]; }
  /** indexes of every instance of the given TYPE names */
  indexes(types) { const out = []; for (const t of types) { const a = this.byType.get(t); if (a) for (const i of a) out.push(i); } return out; }
  /** ids of every instance this one refers to (a byte scan: no parsing, strings skipped) */
  refsAt(i) {
    const b = this.bytes, e = this.a1[i], out = [];
    for (let p = this.a0[i]; p < e; p++) { const c = b[p]; if (c === 39) { p++; while (p < e) { if (b[p] === 39) { if (b[p + 1] === 39) p++; else break; } p++; } } else if (c === 35) { let id = 0; p++; while (b[p] >= 48 && b[p] <= 57) id = id * 10 + b[p++] - 48; p--; out.push(id); } }
    return out;
  }
  /** raw text of each top-level argument (Latin-1 view of the bytes: safe to write back unchanged) */
  rawArgs(i) { return argSpans(this.bytes, this.a0[i], this.a1[i]).map(([s, e]) => ascii(this.bytes, s, e)); }

  /**
   * New file bytes. changes: Map(index → Map(argIndex → text) | whole replacement statement), remove: Set(index),
   * append: string[] (whole statements, placed at the end of the DATA section).
   */
  rewrite({ changes = new Map(), remove = new Set(), append = [] } = {}) {
    const b = this.bytes, enc = new TextEncoder(), chunks = []; let at = 0;
    const touched = [...new Set([...changes.keys(), ...remove])].sort((x, y) => this.s0[x] - this.s0[y]);
    for (const i of touched) {
      chunks.push(b.subarray(at, this.s0[i]));
      if (remove.has(i)) { at = this.s1[i]; if (b[at] === 13) at++; if (b[at] === 10) at++; continue; }
      const ch = changes.get(i); if (typeof ch === 'string' || ch instanceof Uint8Array) { chunks.push(typeof ch === 'string' ? enc.encode(ch) : ch); at = this.s1[i]; continue; }
      const spans = argSpans(b, this.a0[i], this.a1[i]); let q = this.s0[i];
      for (const k of [...ch.keys()].sort((x, y) => x - y)) { if (!spans[k]) throw new Error(`instance #${this.ids[i]} (${this.typeAt(i)}) has no argument ${k + 1}`); chunks.push(b.subarray(q, spans[k][0]), enc.encode(ch.get(k))); q = spans[k][1]; }
      chunks.push(b.subarray(q, this.s1[i])); at = this.s1[i];
    }
    chunks.push(b.subarray(at, this.dataEnd));
    if (append.length) chunks.push(enc.encode(`${append.join('\n')}\n`));
    chunks.push(b.subarray(this.dataEnd));
    let len = 0; for (const c of chunks) len += c.length;
    const out = new Uint8Array(len); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }
}

function parseHeader(b, s, e) {
  const h = {}; let p = s;
  while (p < e) {
    while (p < e && !isNameChar(b[p])) p++;
    const ts = p; while (p < e && isNameChar(b[p])) p++; const name = ascii(b, ts, p).toUpperCase();
    while (p < e && b[p] !== 40 && b[p] !== 59) p++; if (b[p] !== 40) { p++; continue; }
    const as = ++p; let depth = 1;
    while (p < e && depth) { const c = b[p]; if (c === 39) { p++; for (;;) { if (p >= e) break; if (b[p] === 39) { if (b[p + 1] === 39) p += 2; else break; } else p++; } } else if (c === 40) depth++; else if (c === 41) depth--; p++; }
    let a = []; try { a = parseArgs(b, as, p - 1); } catch { /* keep going */ }
    const str = (v) => (typeof v === 'string' ? v : undefined), strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
    if (name === 'FILE_DESCRIPTION') { h.description = strs(a[0]); h.implementationLevel = str(a[1]); }
    else if (name === 'FILE_NAME') Object.assign(h, { name: str(a[0]), timeStamp: str(a[1]), author: strs(a[2]), organization: strs(a[3]), preprocessor: str(a[4]), originatingSystem: str(a[5]), authorization: str(a[6]) });
    else if (name === 'FILE_SCHEMA') h.schemas = strs(a[0]);
  }
  return h;
}

/** collects instances and writes a whole file */
export class StepWriter {
  constructor(firstId = 1) { this.lines = []; this.next = firstId; }
  add(type, args) { const id = this.next++; this.lines.push(`#${id}=${type}(${args.map(ser).join(',')});`); return new Ref(id); }
  toString({ schema = 'IFC4', description = ['ViewDefinition [DesignTransferView_V1.0]'], name = '', author = [''], organization = [''], application = 'metamorphosis', time = new Date() } = {}) {
    const ts = time.toISOString().slice(0, 19);
    return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(${ser(description)},'2;1');\nFILE_NAME(${ser(name)},${ser(ts)},${ser(author)},${ser(organization)},${ser(application)},${ser(application)},'');\nFILE_SCHEMA((${ser(schema)}));\nENDSEC;\nDATA;\n${this.lines.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`;
  }
}
