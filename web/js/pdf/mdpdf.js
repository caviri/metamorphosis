// μεταμόρφωσις :: pdf/mdpdf — Markdown → PDF typesetter.
// marked tokens → blocks flowed onto pages (abstract draw ops, laid out twice so the table of contents knows its
// page numbers) → pdf-lib with embedded, subsetted Unicode fonts (fontkit). Highlighting: highlight.js. Maths: MathJax SVG.
import { M, vfs } from '../core.js';
import { canvasOf, canvasBytes } from '../img.js';

const V = (p) => new URL(`../../vendor/${p}`, import.meta.url).href;

// ─────────────────────────────────────────────────────────── themes ──
const GH_ALERT = { note: ['Note', '#0969da', '#eef5fd'], tip: ['Tip', '#1a7f37', '#eef8f0'], important: ['Important', '#8250df', '#f5f0fd'], warning: ['Warning', '#9a6700', '#fdf7e4'], caution: ['Caution', '#cf222e', '#fdeeee'] };
export const THEMES = {
  report: { family: 'sans', size: 10.5, lh: 1.5, margin: 64, align: 'left', text: '#1f2328', muted: '#5b6570', heading: '#0b2f55', accent: '#1f6feb', link: '#0b5cad', rule: '#d0d7de',
    codeBg: '#f4f6f8', codeBorder: '#e3e8ed', inlineBg: '#edf0f3', quoteBar: '#c3ccd6', quoteText: '#4a545e', table: 'lines', thBg: '#e9f0f8', thText: '#0b2f55', zebra: '#f7f9fb',
    hs: [1.9, 1.45, 1.2, 1.06, 1, 0.92], hRule: [2, 0, 0], para: 0.62, titleAlign: 'left' },
  article: { family: 'serif', size: 11, lh: 1.45, margin: 76, align: 'justify', text: '#161616', muted: '#555555', heading: '#111111', accent: '#7a1f1f', link: '#7a1f1f', rule: '#9a9a9a',
    codeBg: '#f6f5f2', codeBorder: null, inlineBg: '#f0eeea', quoteBar: '#b9b4aa', quoteText: '#3d3d3d', table: 'booktabs', thBg: null, thText: '#111111', zebra: null,
    hs: [1.75, 1.38, 1.16, 1.04, 1, 0.92], hRule: [0, 0, 0], para: 0.6, titleAlign: 'center' },
  github: { family: 'sans', size: 11, lh: 1.5, margin: 56, align: 'left', text: '#1f2328', muted: '#59636e', heading: '#1f2328', accent: '#0969da', link: '#0969da', rule: '#d1d9e0',
    codeBg: '#f6f8fa', codeBorder: null, inlineBg: '#eff1f3', quoteBar: '#d1d9e0', quoteText: '#59636e', table: 'grid', thBg: '#f6f8fa', thText: '#1f2328', zebra: '#f6f8fa',
    hs: [2, 1.5, 1.25, 1.08, 1, 0.9], hRule: [0.6, 0.6, 0], para: 0.75, titleAlign: 'left' },
  compact: { family: 'sans', size: 9, lh: 1.35, margin: 40, align: 'left', text: '#1c1c1c', muted: '#5f5f5f', heading: '#000000', accent: '#444444', link: '#0b5cad', rule: '#c8c8c8',
    codeBg: '#f3f3f3', codeBorder: null, inlineBg: '#ececec', quoteBar: '#bdbdbd', quoteText: '#444444', table: 'lines', thBg: '#ebebeb', thText: '#000000', zebra: null,
    hs: [1.6, 1.3, 1.12, 1.02, 1, 0.92], hRule: [0.8, 0, 0], para: 0.45, titleAlign: 'left' },
  terminal: { family: 'mono', size: 9.5, lh: 1.5, margin: 56, align: 'left', text: '#1b1f1b', muted: '#5d665d', heading: '#0a5a2c', accent: '#0a7d3c', link: '#0a7d3c', rule: '#b8c4b8',
    codeBg: '#f1f5f1', codeBorder: '#d5ded5', inlineBg: '#e8eee8', quoteBar: '#0a7d3c', quoteText: '#3c463c', table: 'grid', thBg: '#e8eee8', thText: '#0a5a2c', zebra: null,
    hs: [1.6, 1.3, 1.12, 1, 1, 0.92], hRule: [0.8, 0, 0], para: 0.7, titleAlign: 'left' },
};
const HL = [ // highlight.js scope → [colour, italic, bold]
  [/^(comment|quote)/, '#6a737d', true], [/^(keyword|selector-tag|doctag|template-tag|meta keyword)/, '#cf222e'], [/^(string|regexp|char|meta string)/, '#0a3069'],
  [/^(title|section)/, '#6f42c1'], [/^(number|literal|variable|attr|attribute|symbol|selector-(attr|class|id)|operator|property|params$)/, '#0550ae'],
  [/^(type|built_in|class|selector-pseudo)/, '#953800'], [/^(name|tag|addition)/, '#116329'], [/^(deletion)/, '#b31d28'], [/^(meta|punctuation|subst|bullet|link)/, '#57606a'],
  [/^emphasis/, null, true], [/^strong/, null, false, true],
];

// ──────────────────────────────────────────────────────────── fonts ──
const FILES = {
  sans: { r: 'source-sans/SourceSans3-Regular.ttf', b: 'source-sans/SourceSans3-Bold.ttf', i: 'source-sans/SourceSans3-It.ttf', bi: 'source-sans/SourceSans3-BoldIt.ttf' },
  serif: { r: 'source-serif/SourceSerif4-Regular.ttf', b: 'source-serif/SourceSerif4-Bold.ttf', i: 'source-serif/SourceSerif4-It.ttf', bi: 'source-serif/SourceSerif4-BoldIt.ttf' },
  mono: { r: 'jetbrains-mono/JetBrainsMono-Regular.ttf', b: 'jetbrains-mono/JetBrainsMono-Bold.ttf', i: 'jetbrains-mono/JetBrainsMono-Italic.ttf', bi: 'jetbrains-mono/JetBrainsMono-Bold.ttf' },
  fb: { r: 'dejavu/DejaVuSans.ttf' },
};
const fontCache = new Map(); let fkP = null, hlP = null, mjP = null, yamlP = null, mdP = null;
const fontBytes = (file) => { if (!fontCache.has(file)) fontCache.set(file, fetch(V(`fonts/${file}`)).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); }).then((b) => new Uint8Array(b)).catch((e) => { fontCache.delete(file); throw new Error(`could not load the font ${file}: ${e.message}`); })); return fontCache.get(file); };
const fontkit = () => (fkP ||= (globalThis.fontkit?.create ? Promise.resolve() : M.loadScript(V('fontkit/fontkit.umd.min.js'))).then(() => adaptFontkit(globalThis.fontkit)).catch((e) => { fkP = null; throw new Error(`could not load fontkit: ${e.message}`); }));
// @pdf-lib/fontkit has the stream-era subset API (encode(stream)); this pdf-lib build calls encode() with no argument when
// it exists. Give each subset an encode() that works both ways.
const adaptFontkit = (fk) => ({
  create(bytes, name) {
    const font = fk.create(bytes, name); const make = font.createSubset.bind(font);
    font.createSubset = () => {
      const sub = make(); const enc = sub.encode;
      sub.encode = function encode(stream) {
        if (stream) return enc.call(this, stream);
        return new Promise((res, rej) => { const parts = []; this.encodeStream().on('data', (d) => parts.push(d)).on('end', () => { const n = parts.reduce((a, q) => a + q.length, 0); const out = new Uint8Array(n); let o = 0; for (const q of parts) { out.set(q, o); o += q.length; } res(out); }).on('error', rej); });
      };
      return sub;
    };
    return font;
  },
});
const hljs = () => (hlP ||= import(V('highlightjs/highlight.min.js')).then((m) => m.default).catch(() => { hlP = null; return null; }));
const marked = () => (mdP ||= import(V('marked/marked.js')));
const yaml = () => (yamlP ||= import(V('js-yaml/js-yaml.mjs')));
function mathjax() {
  mjP ||= (async () => {
    if (!globalThis.MathJax?.tex2svg) {
      globalThis.MathJax = { startup: { typeset: false }, options: { enableMenu: false, enableAssistiveMml: false }, svg: { fontCache: 'none' }, tex: { inlineMath: [], displayMath: [] } };
      await M.loadScript(V('mathjax/tex-svg.js'));
    }
    await globalThis.MathJax.startup.promise;
    return globalThis.MathJax;
  })().catch((e) => { mjP = null; throw new Error(`could not load MathJax: ${e.message}`); });
  return mjP;
}

class Face {
  constructor(pf, key) { this.pf = pf; this.key = key; this.set = new Set(pf.getCharacterSet()); this.w = new Map(); }
  has(cp) { return this.set.has(cp); }
  width(text) { let w = this.w.get(text); if (w === undefined) { w = this.pf.widthOfTextAtSize(text, 100) / 100; if (this.w.size < 60000) this.w.set(text, w); } return w; }
}

// ────────────────────────────────────────────────────────── helpers ──
const rgbOf = (hex) => { const h = hex.replace('#', ''); const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join('') : h, 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
let entEl = null;
const unent = (s) => { if (!s || s.indexOf('&') < 0) return s || ''; entEl ||= document.createElement('textarea'); return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m) => { entEl.innerHTML = m; return entEl.value; }); };
const slugOf = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replace(/ /g, '-');
const plain = (tokens) => (tokens || []).map((t) => (t.tokens ? plain(t.tokens) : t.type === 'image' ? '' : t.type === 'html' || t.type === 'footnoteRef' ? '' : t.type === 'math' ? t.tex : unent(t.text ?? t.raw ?? ''))).join('');
const rrect = (w, h, r) => { r = Math.max(0, Math.min(r, w / 2, h / 2)); const k = r * 0.4477; return r ? `M ${r} 0 H ${w - r} C ${w - k} 0 ${w} ${k} ${w} ${r} V ${h - r} C ${w} ${h - k} ${w - k} ${h} ${w - r} ${h} H ${r} C ${k} ${h} 0 ${h - k} 0 ${h - r} V ${r} C 0 ${k} ${k} 0 ${r} 0 Z` : `M 0 0 H ${w} V ${h} H 0 Z`; };
const attrsOf = (tag) => { const o = {}; for (const m of tag.matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) o[m[1].toLowerCase()] = unent(m[2] ?? m[3] ?? m[4]); return o; };
const fmtDate = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));

// ───────────────────────────────────────────────── marked extensions ──
function extensions(o) {
  const ext = [
    { name: 'footnoteDef', level: 'block', start: (s) => s.match(/^\[\^[^\]\s]+\]:/m)?.index,
      tokenizer(src) { const m = /^\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?:(?: {2,}|\t)[^\n]*|[ \t]*(?=\n(?: {2,}|\t))))*)(?:\n+|$)/.exec(src); if (m) return { type: 'footnoteDef', raw: m[0], id: m[1], text: m[2].replace(/\n(?: {2,4}|\t)/g, '\n') }; } },
    { name: 'footnoteRef', level: 'inline', start: (s) => s.indexOf('[^'),
      tokenizer(src) { const m = /^\[\^([^\]\s]+)\](?!:)/.exec(src); if (m) return { type: 'footnoteRef', raw: m[0], id: m[1] }; } },
    { name: 'pagebreak', level: 'block', start: (s) => s.match(/^(?:\\(?:pagebreak|newpage)|<!--\s*page-?break|<div style="page-break)/mi)?.index,
      tokenizer(src) { const m = /^(?:\\(?:pagebreak|newpage)|<!--\s*page-?break\s*-->|<div style="page-break-(?:after|before):\s*always;?"\s*>\s*<\/div>)[ \t]*(?:\n+|$)/i.exec(src); if (m) return { type: 'pagebreak', raw: m[0] }; } },
    { name: 'toc', level: 'block', start: (s) => s.match(/^\[\[?toc\]?\]/mi)?.index,
      tokenizer(src) { const m = /^\[\[?toc\]?\][ \t]*(?:\n+|$)/i.exec(src); if (m) return { type: 'toc', raw: m[0] }; } },
  ];
  if (o.math) ext.push(
    { name: 'mathBlock', level: 'block', start: (s) => s.match(/^\$\$/m)?.index,
      tokenizer(src) { const m = /^\$\$([\s\S]+?)\$\$[ \t]*(?:\n+|$)/.exec(src); if (m) return { type: 'mathBlock', raw: m[0], tex: m[1].trim() }; } },
    { name: 'math', level: 'inline', start: (s) => s.indexOf('$'),
      tokenizer(src) { const d = /^\$\$([^$]+?)\$\$/.exec(src); if (d) return { type: 'math', raw: d[0], tex: d[1].trim(), display: true }; const m = /^\$(?![\s$])((?:\\[^\n]|[^$\\\n])+?)(?<!\s)\$(?![\d$])/.exec(src); if (m) return { type: 'math', raw: m[0], tex: m[1] }; } },
  );
  return ext;
}
const walk = (tokens, fn) => { for (const t of tokens || []) { fn(t); if (t.tokens) walk(t.tokens, fn); if (t.items) walk(t.items, fn); if (t.header) for (const c of t.header) walk(c.tokens, fn); if (t.rows) for (const r of t.rows) for (const c of r) walk(c.tokens, fn); } };

// ─────────────────────────────────────────────────────────── images ──
async function loadImage(doc, src, o) {
  let bytes;
  if (/^data:/i.test(src)) { const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(src); if (!m) throw new Error('bad data: URI'); bytes = m[2] ? Uint8Array.from(atob(m[3].replace(/\s+/g, '')), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(m[3])); }
  else if (/^https?:/i.test(src)) { if (!o.remoteImages) throw new Error('remote'); const r = await fetch(src); if (!r.ok) throw new Error(`HTTP ${r.status}`); bytes = new Uint8Array(await r.arrayBuffer()); }
  else {
    let raw = src.replace(/[?#].*$/, ''); try { raw = decodeURIComponent(raw); } catch { /* keep */ }
    const join = (base, rel) => { const out = base ? base.split('/') : []; for (const seg of rel.split('/')) { if (seg === '..') out.pop(); else if (seg && seg !== '.') out.push(seg); } return out.join('/'); };
    const p = [o.baseDir && !raw.startsWith('/') ? join(o.baseDir, raw) : null, join('', raw)].find((c) => c && vfs.exists(c));
    if (!p) throw new Error('missing'); bytes = vfs.read(p);
  }
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8, isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const MAXS = 2600;
  if (isJpg || isPng) { try { const img = isJpg ? await doc.embedJpg(bytes) : await doc.embedPng(bytes); if (Math.max(img.width, img.height) <= MAXS) return { img, w: img.width, h: img.height }; } catch { /* re-encode below */ } }
  let bmp, w, h; const head = new TextDecoder().decode(bytes.subarray(0, 600)); const svg = /<svg[\s>]/i.test(head);
  if (svg) { const el = new Image(); const url = URL.createObjectURL(new Blob([bytes], { type: 'image/svg+xml' })); try { el.src = url; await el.decode(); } finally { URL.revokeObjectURL(url); } w = el.naturalWidth || 300; h = el.naturalHeight || 150; bmp = el; }
  else { bmp = await createImageBitmap(new Blob([bytes])); w = bmp.width; h = bmp.height; }
  let k = svg ? Math.min(3, MAXS / Math.max(w, h)) : Math.min(1, MAXS / Math.max(w, h));
  const c = canvasOf(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))); const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
  if (isJpg) { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
  g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  const { bytes: out } = await canvasBytes(c, isJpg ? 'jpeg' : 'png', isJpg ? 0.9 : undefined);
  const img = isJpg ? await doc.embedJpg(out) : await doc.embedPng(out);
  return { img, w: svg ? w : img.width, h: svg ? h : img.height };
}

// ──────────────────────────────────────────────────────────── maths ──
// MathJax SVG → flat list of filled paths with affine transforms (units: 1/1000 em, y down in the viewBox)
const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
function parseTransform(s) {
  let m = [1, 0, 0, 1, 0, 0];
  for (const t of (s || '').matchAll(/(matrix|translate|scale|rotate)\(([^)]*)\)/g)) {
    const v = t[2].split(/[\s,]+/).filter(Boolean).map(Number);
    if (t[1] === 'matrix') m = mul(m, v);
    else if (t[1] === 'translate') m = mul(m, [1, 0, 0, 1, v[0] || 0, v[1] || 0]);
    else if (t[1] === 'scale') m = mul(m, [v[0], 0, 0, v[1] ?? v[0], 0, 0]);
    else { const a = (v[0] || 0) * Math.PI / 180; m = mul(m, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]); }
  }
  return m;
}
function texToBox(MJ, tex, display) {
  const node = MJ.tex2svg(tex, { display }); const svg = node.querySelector('svg');
  const err = svg.querySelector('[data-mjx-error]'); if (err) throw new Error(err.getAttribute('data-mjx-error') || 'TeX error');
  const vb = svg.getAttribute('viewBox').split(/\s+/).map(Number); const paths = []; const defs = {};
  for (const d of svg.querySelectorAll('defs path')) defs[d.id] = d.getAttribute('d');
  const rec = (el, m) => {
    for (const c of el.children) {
      const tag = c.tagName.toLowerCase(); if (tag === 'defs' || tag === 'title') continue;
      let mm = mul(m, parseTransform(c.getAttribute('transform')));
      if (tag === 'g') rec(c, mm);
      else if (tag === 'svg') { const x = +c.getAttribute('x') || 0, y = +c.getAttribute('y') || 0; const b = (c.getAttribute('viewBox') || '').split(/\s+/).map(Number); mm = mul(mm, [1, 0, 0, 1, x, y]); if (b.length === 4 && b[2] && b[3]) { const w = parseFloat(c.getAttribute('width')), h = parseFloat(c.getAttribute('height')); mm = mul(mm, [w / b[2], 0, 0, h / b[3], 0, 0]); mm = mul(mm, [1, 0, 0, 1, -b[0], -b[1]]); } rec(c, mm); }
      else if (tag === 'path') { const d = c.getAttribute('d'); if (d) paths.push({ d, m: mm }); }
      else if (tag === 'use') { const d = defs[(c.getAttribute('xlink:href') || c.getAttribute('href') || '').slice(1)]; if (d) paths.push({ d, m: mm }); }
      else if (tag === 'rect') { const x = +c.getAttribute('x') || 0, y = +c.getAttribute('y') || 0, w = +c.getAttribute('width'), h = +c.getAttribute('height'); paths.push({ d: `M ${x} ${y} H ${x + w} V ${y + h} H ${x} Z`, m: mm }); }
      else if (tag === 'line') { const x1 = +c.getAttribute('x1'), y1 = +c.getAttribute('y1'), x2 = +c.getAttribute('x2'), y2 = +c.getAttribute('y2'); const sw = parseFloat(c.getAttribute('stroke-width') || c.style?.strokeWidth) || 50; paths.push({ d: `M ${x1} ${y1 - sw / 2} H ${x2} V ${y2 + sw / 2} H ${x1} Z`, m: mm }); }
    }
  };
  rec(svg, [1, 0, 0, 1, 0, 0]);
  return { math: paths, vb, w: vb[2] / 1000, asc: -vb[1] / 1000, desc: (vb[1] + vb[3]) / 1000 };
}

// ══════════════════════════════════════════════════════════ convert ══
/**
 * markdownToPdf(L, src, o) → { bytes, pages, report }
 * L = pdf-lib namespace; o = resolved options (see pdf.fromMarkdown).
 */
export async function markdownToPdf(L, srcIn, o, ctx) {
  let src = srcIn.replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  // ── front matter ──
  let fm = {}; const fmm = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(src);
  if (fmm && o.frontMatter !== false) { try { const y = await yaml(); const v = (y.load || y.default?.load)(fmm[1]); if (v && typeof v === 'object' && !Array.isArray(v)) { fm = v; src = src.slice(fmm[0].length); } } catch { /* not YAML: leave it in the text */ } }
  const opt = (k, d) => (o[k] !== undefined && o[k] !== null ? o[k] : fm[k] !== undefined && fm[k] !== null ? fm[k] : d);
  const themeName = String(opt('theme', 'report')).toLowerCase(); const TH = THEMES[themeName]; if (!TH) throw new Error(`unknown theme "${themeName}" — use one of: ${Object.keys(THEMES).join(', ')}`);
  const family = { helvetica: 'sans', times: 'serif', courier: 'mono', sans: 'sans', serif: 'serif', mono: 'mono' }[String(opt('font', TH.family)).toLowerCase()];
  if (!family) throw new Error(`unknown font "${opt('font')}" — use sans, serif or mono`);
  const FS = Number(opt('fontSize', TH.size)), LH = Number(opt('lineHeight', TH.lh)), MG = Number(opt('margin', TH.margin));
  const align = opt('align', TH.align), numbered = !!opt('numbered', false), wantToc = !!opt('toc', false), tocDepth = Number(opt('tocDepth', 3)), cover = !!opt('cover', false);
  const [PW, PH] = o.page; if (PW - 2 * MG < 120 || PH - 2 * MG < 120) throw new Error(`margin=${MG} leaves no usable area on a ${Math.round(PW)} x ${Math.round(PH)} pt page`);
  const meta = { title: opt('title'), subtitle: fm.subtitle, author: Array.isArray(opt('author')) ? opt('author').map((a) => (a && typeof a === 'object' ? a.name : a)).filter(Boolean).join(', ') : opt('author'), date: opt('date') !== undefined ? fmtDate(opt('date')) : undefined, subject: fm.subject || fm.description, keywords: fm.keywords || fm.tags, lang: opt('lang') };
  for (const k of ['title', 'subtitle', 'author', 'subject']) if (meta[k] !== undefined) meta[k] = String(meta[k]);

  // ── parse ──
  ctx?.progress?.(0.05, 'parsing');
  const { Marked } = await marked(); const useMath = opt('math', true) !== false;
  const md = new Marked({ gfm: true, breaks: !!opt('breaks', false) }); md.use({ extensions: extensions({ math: useMath }) });
  let tokens = md.lexer(src);
  // footnote definitions live outside the flow
  const fnDefs = new Map(); const liftDefs = (list) => list.filter((t) => { if (t.type === 'footnoteDef') { if (!fnDefs.has(t.id)) fnDefs.set(t.id, md.lexer(t.text)); return false; } return true; });
  tokens = liftDefs(tokens).map((t) => { // <h1 align="center">…</h1> written as HTML is still a heading
    const m = t.type === 'html' && /^\s*<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>\s*$/i.exec(t.raw || '');
    if (!m) return t; const inner = md.lexer(m[3].replace(/<br\s*\/?>/gi, ' ').trim())[0];
    return inner?.tokens ? { type: 'heading', depth: Number(m[1]), tokens: inner.tokens, text: inner.text, raw: t.raw, _center: /align\s*=\s*["']?center/i.test(m[2]) } : t;
  });
  // headings: slugs, numbers
  const heads = []; const slugSeen = new Map(); const allTokens = [tokens, ...fnDefs.values()];
  walk(tokens, (t) => { if (t.type === 'heading') { const text = plain(t.tokens).trim(); let s = slugOf(text) || 'section'; const n = slugSeen.get(s) || 0; slugSeen.set(s, n + 1); if (n) s = `${s}-${n}`; const h = { level: t.depth, text, slug: s }; t._h = h; heads.push(h); } });
  const h1s = heads.filter((h) => h.level === 1); const explicitTitle = meta.title !== undefined && String(meta.title).trim() !== '';
  let titleH1 = h1s.length === 1 && heads[0] === h1s[0] ? h1s[0] : null;
  if (explicitTitle && titleH1) { if (titleH1.text.toLowerCase() === meta.title.trim().toLowerCase()) titleH1.skip = true; else titleH1 = null; }
  if (!meta.title && titleH1) meta.title = titleH1.text; else if (!meta.title && heads[0]) meta.title = heads[0].text;
  const numBase = titleH1 ? 2 : Math.min(6, ...heads.map((h) => h.level));
  if (numbered) { const cnt = [0, 0, 0, 0, 0, 0]; for (const h of heads) { const d = h.level - numBase; if (d < 0 || h.skip) continue; cnt[d]++; cnt.fill(0, d + 1); h.num = cnt.slice(0, d + 1).join('.'); } }
  const tocHeads = () => { const c = heads.filter((h) => !h.skip && h !== titleH1); const base = Math.min(6, ...c.map((h) => h.level)); return c.filter((h) => h.level - base < tocDepth); };

  // ── resources: fonts, images, highlighter, maths ──
  ctx?.progress?.(0.1, 'fonts');
  const doc = await L.PDFDocument.create(); doc.registerFontkit(await fontkit());
  const need = new Set([family, 'mono', 'fb']); const faces = {};
  await Promise.all([...need].flatMap((fam) => Object.entries(FILES[fam]).map(async ([st, file]) => {
    const bytes = await fontBytes(file); const key = `${fam}.${st}`;
    faces[key] = { bytes, file, fam };
  })));
  const made = new Map(); // one PDFFont per file, created in a fixed order so output is deterministic
  for (const key of Object.keys(faces).sort()) { const f = faces[key]; if (!made.has(f.file)) made.set(f.file, new Face(await doc.embedFont(f.bytes, { subset: o.subset !== false, features: f.fam === 'mono' ? { liga: false, calt: false } : undefined }), f.file)); faces[key] = made.get(f.file); }
  const FB = faces['fb.r'];
  const images = new Map(); const imgSrcs = new Set(); const codeLangs = new Set(); const texs = new Map(); let hasCode = false;
  for (const list of allTokens) walk(list, (t) => {
    if (t.type === 'image') imgSrcs.add(t.href);
    else if (t.type === 'html') for (const m of (t.raw || '').matchAll(/<img\b[^>]*>/gi)) { const a = attrsOf(m[0]); if (a.src) imgSrcs.add(a.src); }
    else if (t.type === 'code') { hasCode = true; if (t.lang) codeLangs.add(t.lang.trim().split(/[\s{,]/)[0].toLowerCase()); }
    else if (t.type === 'math' || t.type === 'mathBlock') texs.set(`${t.display || t.type === 'mathBlock' ? 'D' : 'I'}${t.tex}`, null);
  });
  const missingImages = []; let n = 0;
  for (const s of imgSrcs) { ctx?.progress?.(0.12 + 0.2 * (n++ / imgSrcs.size), 'images'); try { images.set(s, await loadImage(doc, s, o)); } catch (e) { images.set(s, null); missingImages.push(s.length > 80 ? `${s.slice(0, 77)}…` : s); void e; } }
  const HJ = hasCode && opt('highlight', true) !== false && [...codeLangs].some((l) => !['text', 'txt', 'plain', 'plaintext', 'mermaid', 'math', ''].includes(l)) ? await hljs() : null;
  const mathErrors = [];
  if (texs.size) { ctx?.progress?.(0.34, 'maths'); const MJ = await mathjax(); for (const k of texs.keys()) { try { texs.set(k, texToBox(MJ, k.slice(1), k[0] === 'D')); } catch (e) { texs.set(k, null); mathErrors.push(`${k.slice(1, 60)}: ${e.message}`); } } }

  // ── text shaping ──
  const missing = new Map(); let replaced = 0;
  const chainOf = (st, fam = family) => { const f = st.code || st.kbd ? 'mono' : fam; const s = st.b && st.i ? 'bi' : st.b ? 'b' : st.i ? 'i' : 'r'; return faces[`${f}.${s}`]; };
  const shapeCache = new Map();
  /** text → [{f: Face, text}] choosing a face per character; uncovered characters become "?" and are counted */
  const shape = (text, face) => {
    const key = face.key + '\u0000' + text; let out = shapeCache.get(key); if (out) return out;
    out = []; let cur = null, buf = '';
    for (const ch of text) {
      const cp = ch.codePointAt(0); if (cp === 0xfe0f || cp === 0x200d || cp === 0x200b || cp === 0xad || cp === 0xfeff) continue;
      let f = face, c = ch;
      if (!face.has(cp)) { if (FB.has(cp)) f = FB; else if (faces['mono.r'].has(cp)) f = faces['mono.r']; else { c = '?'; replaced++; missing.set(ch, (missing.get(ch) || 0) + 1); } }
      if (f !== cur) { if (buf) out.push({ f: cur, text: buf }); cur = f; buf = ''; }
      buf += c;
    }
    if (buf) out.push({ f: cur, text: buf });
    if (shapeCache.size < 80000) shapeCache.set(key, out);
    return out;
  };
  const smart = (s) => (o.smartQuotes ? s.replace(/(^|[\s([{—-])"/g, '$1“').replace(/"/g, '”').replace(/(^|[\s([{—-])'/g, '$1‘').replace(/'/g, '’').replace(/\.\.\./g, '…') : s);

  // ── inline: marked tokens → runs → items (words, spaces, boxes, breaks) ──
  let sid = 0; let fnOrder = new Map();
  const runsOf = (toks, st0, out = []) => {
    const hs = []; const cur = () => (hs.length ? Object.assign({}, st0, ...hs.map((h) => h.st)) : st0);
    for (const t of toks || []) {
      const st = cur();
      switch (t.type) {
        case 'text': if (t.tokens) runsOf(t.tokens, st, out); else out.push({ text: smart(unent(t.text)), st }); break;
        case 'escape': out.push({ text: unent(t.text), st }); break;
        case 'strong': runsOf(t.tokens, { ...st, b: true }, out); break;
        case 'em': runsOf(t.tokens, { ...st, i: true }, out); break;
        case 'del': runsOf(t.tokens, { ...st, strike: true }, out); break;
        case 'codespan': out.push({ text: unent(t.text), st: { ...st, code: true, sid: ++sid } }); break;
        case 'br': out.push({ br: true }); break;
        case 'link': runsOf(t.tokens, { ...st, link: t.href, lid: ++sid }, out); break;
        case 'image': out.push({ img: t.href, alt: t.text, title: t.title, st }); break;
        case 'footnoteRef': { if (!fnDefs.has(t.id)) { out.push({ text: t.raw, st }); break; } if (!fnOrder.has(t.id)) fnOrder.set(t.id, { n: fnOrder.size + 1, refs: 0 }); const f = fnOrder.get(t.id); f.refs++; out.push({ text: String(f.n), st: { ...st, sup: true, link: `#fn-${t.id}`, lid: ++sid, anchor: f.refs === 1 ? `fnref-${t.id}` : undefined, i: false } }); break; }
        case 'math': { const b = texs.get(`${t.display ? 'D' : 'I'}${t.tex}`); if (b) out.push({ mathBox: b, st }); else out.push({ text: t.tex, st: { ...st, code: true, sid: ++sid } }); break; }
        case 'html': {
          const raw = t.raw || t.text || ''; const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>$/.exec(raw.trim());
          if (!m) { if (!/^<!--/.test(raw.trim())) out.push({ text: unent(raw.replace(/<[^>]+>/g, '')), st }); break; }
          const tag = m[2].toLowerCase();
          if (tag === 'br') { out.push({ br: true }); break; }
          if (tag === 'img') { const a = attrsOf(raw); if (a.src) out.push({ img: a.src, alt: a.alt || '', title: a.title, st, width: a.width, height: a.height }); break; }
          if (m[1]) { for (let i = hs.length - 1; i >= 0; i--) if (hs[i].tag === tag) { hs.splice(i, 1); break; } break; }
          const add = { b: { b: true }, strong: { b: true }, i: { i: true }, em: { i: true }, u: { u: true }, ins: { u: true }, s: { strike: true }, del: { strike: true }, strike: { strike: true }, code: { code: true, sid: ++sid }, tt: { code: true, sid: sid }, samp: { code: true, sid: sid }, kbd: { kbd: true, sid: sid }, mark: { mark: true, sid: sid }, sub: { sub: true }, sup: { sup: true }, small: { small: true } }[tag];
          if (tag === 'a') { const a = attrsOf(raw); hs.push({ tag, st: a.href ? { link: a.href, lid: ++sid } : {} }); } else if (add) hs.push({ tag, st: add }); else if (!/\/\s*>$/.test(raw)) hs.push({ tag, st: {} });
          break;
        }
        default: if (t.tokens) runsOf(t.tokens, st, out); else if (t.text || t.raw) out.push({ text: unent(t.text ?? t.raw), st });
      }
    }
    return out;
  };
  /** C = {size, color, fam} */
  const imgBox = (r, C, maxW, maxH) => {
    const im = images.get(r.img); if (!im) return null;
    let w = im.w * 0.75, h = im.h * 0.75; const pc = /^(\d+(?:\.\d+)?)%$/.exec(r.width || '');
    if (pc) { h *= (maxW * pc[1] / 100) / w; w = maxW * pc[1] / 100; } else if (r.width && Number.parseFloat(r.width) > 0) { const ww = Number.parseFloat(r.width) * 0.75; h *= ww / w; w = ww; } else if (r.height && Number.parseFloat(r.height) > 0) { const hh = Number.parseFloat(r.height) * 0.75; w *= hh / h; h = hh; }
    const k = Math.min(1, maxW / w, maxH / h); return { img: im.img, w: w * k, h: h * k };
  };
  const itemsOf = (runs, C, maxW = 400) => {
    const items = []; let glue = false; // glue: the previous item is a word and no space followed it
    const word = (pieces, w, h) => { const last = items[items.length - 1]; if (glue && last?.k === 'w') { last.pieces.push(...pieces); last.w += w; if (h) last.h = Math.max(last.h || 0, h); } else items.push({ k: 'w', pieces, w, h }); glue = true; };
    for (const r of runs) {
      if (r.br) { items.push({ k: 'br' }); glue = false; continue; }
      const st = r.st || {};
      if (r.img !== undefined) {
        const b = imgBox(r, C, maxW, Math.max(C.size * 1.2, o.inlineImageMax ?? 220));
        if (!b) { const txt = `[${r.alt || 'image'}]`; const size = C.size; const f = chainOf({ ...st, i: true }, C.fam); const ps = shape(txt, f).map((p) => ({ text: p.text, f: p.f, size, w: p.f.width(p.text) * size, st: { ...st, color: TH.muted } })); word(ps, ps.reduce((s, p) => s + p.w, 0)); continue; }
        word([{ box: b, w: b.w, st, asc: b.h, desc: 0 }], b.w, b.h + C.size * 0.6); continue;
      }
      if (r.mathBox) { const b = r.mathBox, size = C.size * (st.sup || st.sub ? 0.72 : 1); word([{ box: b, w: b.w * size, size, st, asc: b.asc * size, desc: b.desc * size }], b.w * size, (b.asc + b.desc) * size + 2); continue; }
      const mono = st.code || st.kbd; const size = C.size * (st.sup || st.sub ? 0.7 : st.small ? 0.85 : 1) * (mono && C.fam !== 'mono' ? 0.88 : 1); const face = chainOf({ ...st, b: st.b || C.b, i: st.i || C.i }, C.fam);
      const rise = st.sup ? C.size * 0.36 : st.sub ? -C.size * 0.14 : 0; const pad = mono ? size * 0.22 : st.mark ? size * 0.08 : 0;
      const parts = String(r.text).replace(/\t/g, ' ').split(/([ \n\r\f\v]+)/); let first = true; const lastIdx = parts.reduce((a, p, i) => (p && !/^[ \n\r\f\v]+$/.test(p) ? i : a), -1);
      parts.forEach((p, pi) => {
        if (!p) return;
        if (/^[ \n\r\f\v]+$/.test(p)) { items.push({ k: 's', w: face.width(' ') * size, f: face, size, st, rise }); glue = false; return; }
        const ps = shape(p, face).map((q) => ({ text: q.text, f: q.f, size, w: q.f.width(q.text) * size, st, rise }));
        if (pad && first) { ps[0].pl = pad; ps[0].w += pad; }
        if (pad && pi === lastIdx) ps[ps.length - 1].w += pad, ps[ps.length - 1].pr = pad;
        if (st.anchor && first) ps[0].anchor = st.anchor;
        first = false; word(ps, ps.reduce((s, q) => s + q.w, 0));
      });
    }
    return items;
  };
  const breakLines = (items, maxW) => {
    const lines = []; let cur = { ps: [], w: 0, gaps: 0, h: 0 }; let sp = null;
    const push = (hard) => { cur.hard = hard; lines.push(cur); cur = { ps: [], w: 0, gaps: 0, h: 0 }; sp = null; };
    const addSpace = () => { if (sp && cur.ps.length) { cur.ps.push({ space: true, w: sp.w, st: sp.st, x: cur.w, size: sp.size }); cur.w += sp.w; cur.gaps++; } sp = null; };
    for (const it of items) {
      if (it.k === 'br') { push(true); continue; }
      if (it.k === 's') { if (cur.ps.length) sp = it; continue; }
      const sw = sp && cur.ps.length ? sp.w : 0;
      if (cur.ps.length && cur.w + sw + it.w > maxW + 0.01) push(false);
      if (it.w > maxW + 0.01 && !it.pieces.some((p) => p.box)) { // longer than a line: split by characters
        addSpace();
        for (const p of it.pieces) {
          let chars = [...p.text]; let firstPart = true;
          while (chars.length) {
            const room = maxW - cur.w - (firstPart ? p.pl || 0 : 0); let k = chars.length; let w = p.f.width(chars.join('')) * p.size;
            if (w > room) { let lo = 0, hi = chars.length; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (p.f.width(chars.slice(0, mid).join('')) * p.size <= room) lo = mid; else hi = mid - 1; } k = lo; if (k === 0) { if (cur.ps.length) { push(false); continue; } k = 1; } w = p.f.width(chars.slice(0, k).join('')) * p.size; }
            const pl = firstPart ? p.pl || 0 : 0; const done = k === chars.length; const pr = done ? p.pr || 0 : 0;
            cur.ps.push({ ...p, text: chars.slice(0, k).join(''), w: w + pl + pr, pl, pr, x: cur.w, anchor: firstPart ? p.anchor : undefined }); cur.w += w + pl + pr; chars = chars.slice(k); firstPart = false;
            if (chars.length) push(false);
          }
        }
        continue;
      }
      addSpace();
      for (const p of it.pieces) { cur.ps.push({ ...p, x: cur.w }); cur.w += p.w; }
      if (it.h) cur.h = Math.max(cur.h, it.h);
    }
    if (cur.ps.length || !lines.length) push(true);
    lines[lines.length - 1].hard = true;
    return lines;
  };

  // ── pages and flow ──
  const cTop = MG, cBottom = PH - MG, cW = PW - 2 * MG;
  let S; let anchors; let pass = 0;
  const reset = () => { S = { pages: [], page: null, y: 0, gapWant: 0, noGap: true, fresh: true, frames: [], marker: null }; anchors = new Map(); fnOrder = new Map(); sid = 0; };
  const left = () => MG + S.frames.reduce((s, f) => s + (f.dx || 0), 0);
  const width = () => cW - S.frames.reduce((s, f) => s + (f.dx || 0) + (f.dr || 0), 0);
  const newPage = () => {
    if (S.page) for (const f of S.frames) f.deco?.(S.page, f.y0, S.y + (f.cont || 0), false, true);
    S.page = { bg: [], fg: [], links: [], i: S.pages.length }; S.pages.push(S.page); S.y = cTop; S.noGap = true; S.fresh = true; S.gapWant = 0;
    for (const f of S.frames) { f.y0 = S.y; f.first = false; S.y += f.cont || 0; }
  };
  const gap = (g) => { S.gapWant = Math.max(S.gapWant, g); };
  /** reserve h; returns the top y of the reserved strip on S.page */
  const place = (h) => {
    if (!S.page) newPage();
    let g = S.noGap ? 0 : S.gapWant;
    if (S.y + g + h > cBottom + 0.01 && !S.fresh) { newPage(); g = 0; }
    S.y += g; S.gapWant = 0; S.noGap = false; S.fresh = false;
    const y = S.y; S.y += h;
    if (S.marker) { const m = S.marker; S.marker = null; m(S.page, y, h); }
    return y;
  };
  /** make sure h fits on this page (else start a new one) without consuming it */
  const needRoom = (h) => { if (!S.page) newPage(); const g = S.noGap ? 0 : S.gapWant; if (S.y + g + h > cBottom + 0.01 && !S.fresh) newPage(); };
  const room = () => cBottom - S.y - (S.noGap ? 0 : S.gapWant);
  const open = (f, minH = 0) => { needRoom(minH + (f.padT || 0)); const g = S.noGap ? 0 : S.gapWant; S.y += g; S.gapWant = 0; f.y0 = S.y; f.first = true; S.frames.push(f); S.y += f.padT || 0; S.noGap = true; };
  const close = (after = 0) => { const f = S.frames.pop(); S.y += f.padB || 0; f.deco?.(S.page, f.y0, S.y, f.first, false); S.noGap = false; S.gapWant = 0; gap(after); };
  const baseOf = (y, lh, size) => y + lh / 2 + size * 0.34;

  // ── drawing a laid-out line ──
  const drawLine = (pg, line, x0, y, lh, size, C, al, maxW) => {
    let off = 0, extra = 0;
    if (al === 'center') off = (maxW - line.w) / 2; else if (al === 'right') off = maxW - line.w;
    else if (al === 'justify' && !line.hard && line.gaps > 0) { const e = (maxW - line.w) / line.gaps; if (e > 0 && e <= size * 0.55) extra = e; }
    const by = baseOf(y, lh, size); let shift = 0; const ps = line.ps; const col = (p) => p.st?.color || (p.st?.link ? TH.link : C.color);
    for (const p of ps) { p.dx = x0 + off + p.x + shift; if (p.space) { p.w2 = p.w + extra; shift += extra; } else p.w2 = p.w; }
    // backgrounds and links: contiguous pieces of the same span
    for (let i = 0; i < ps.length;) {
      const p = ps[i]; const st = p.st || {}; const bgk = st.code || st.kbd || st.mark ? st.sid : 0;
      if (!bgk) { i++; continue; }
      let j = i; while (j + 1 < ps.length && (ps[j + 1].st || {}).sid === bgk) j++;
      const xa = p.dx, xb = ps[j].dx + ps[j].w2, sz = p.size || size, h = sz * 1.32, yy = by - sz * 0.98;
      if (st.kbd) pg.bg.push({ t: 'rr', x: xa, y: yy - 0.5, w: xb - xa, h: h + 1, r: 2.5, color: '#fafbfc', stroke: '#b9c0c8', sw: 0.6 });
      else pg.bg.push({ t: 'rr', x: xa, y: yy, w: xb - xa, h, r: st.mark ? 1 : 2.5, color: st.mark ? '#fff3b0' : C.inlineBg || TH.inlineBg });
      i = j + 1;
    }
    for (let i = 0; i < ps.length;) {
      const p = ps[i]; const lid = p.st?.lid; if (!lid) { i++; continue; }
      let j = i; while (j + 1 < ps.length && ps[j + 1].st?.lid === lid) j++;
      const xa = p.dx, xb = ps[j].dx + ps[j].w2; pg.links.push({ x: xa, y: y + 1, w: xb - xa, h: lh - 2, href: p.st.link });
      if (o.underlineLinks) pg.fg.push({ t: 'ln', x1: xa, y1: by + size * 0.12, x2: xb, y2: by + size * 0.12, color: TH.link, w: 0.4 });
      i = j + 1;
    }
    let run = null; const flush = () => { if (run) { pg.fg.push(run); run = null; } };
    for (const p of ps) {
      if (p.anchor) anchors.set(p.anchor, { page: pg.i, y: y - 4 });
      if (p.space) { if (run && !extra) run.sp = true; else flush(); continue; }
      if (p.box) { flush(); const b = p.box; if (b.img) pg.fg.push({ t: 'img', img: b.img, x: p.dx, y: by - b.h, w: b.w, h: b.h }); else pg.fg.push({ t: 'math', math: b.math, vb: b.vb, x: p.dx, y: by, size: p.size, color: col(p) }); continue; }
      const c = col(p), yb = by - (p.rise || 0), x = p.dx + (p.pl || 0);
      const same = run && run.f === p.f && run.size === p.size && run.color === c && run.y === yb && !p.pl;
      if (same && run.sp && p.f.has(32) && Math.abs(run.end + p.f.width(' ') * p.size - x) < 0.02) run.text += ' ' + p.text;
      else if (same && !run.sp && Math.abs(run.end - x) < 0.02) run.text += p.text;
      else { flush(); run = { t: 'tx', x, y: yb, text: p.text, f: p.f, size: p.size, color: c }; }
      run.sp = false; run.end = p.dx + p.w2 - (p.pr || 0);
      if (p.pr) flush();
      if (p.st?.strike) pg.fg.push({ t: 'ln', x1: p.dx, y1: yb - p.size * 0.27, x2: p.dx + p.w2, y2: yb - p.size * 0.27, color: c, w: Math.max(0.5, p.size * 0.055) });
      if (p.st?.u) pg.fg.push({ t: 'ln', x1: p.dx, y1: yb + p.size * 0.14, x2: p.dx + p.w2, y2: yb + p.size * 0.14, color: c, w: Math.max(0.4, p.size * 0.05) });
    }
    flush();
  };
  /** flow inline runs as a paragraph */
  const para = (runs, C, { al = 'left', lead = LH, keep = true, x, w } = {}) => {
    const maxW = w ?? width(); const items = itemsOf(runs, C, maxW); if (!items.length) return 0;
    const lines = breakLines(items, maxW); const lh0 = C.size * lead; const hs = lines.map((l) => Math.max(lh0, l.h || 0)); const nL = lines.length;
    let breakAfter = -1;
    if (keep && nL > 1 && S.page && !S.fresh) { let k = 0, acc = 0; const r = room(); while (k < nL && acc + hs[k] <= r + 0.01) acc += hs[k++]; if (k < nL) { if (nL - k === 1) k--; if (k < 2) newPage(); else breakAfter = k; } }
    lines.forEach((ln, i) => { if (i === breakAfter) newPage(); const y = place(hs[i]); drawLine(S.page, ln, x ?? left(), y + (hs[i] - lh0) , lh0, C.size, C, al, maxW); });
    return nL;
  };

  // ── blocks ──
  const C0 = { size: FS, color: TH.text, fam: family };
  const P = FS * TH.para; // paragraph gap
  const counts = {};
  const hlRuns = (code, lang) => {
    if (!HJ || !lang || !HJ.getLanguage(lang)) return null;
    let html; try { html = HJ.highlight(code, { language: lang, ignoreIllegals: true }).value; } catch { return null; }
    const out = []; const stack = []; const re = /<span class="([^"]*)">|<\/span>|([^<]+)/g; let m;
    while ((m = re.exec(html))) {
      if (m[1] !== undefined) stack.push(m[1].replace(/hljs-/g, '').replace(/_+$/, '').trim());
      else if (m[2] !== undefined) { let color = null, i = false, b = false; for (const sc of stack) for (const [rx, c, it, bo] of HL) if (rx.test(sc)) { if (c) color = c; if (it) i = true; if (bo) b = true; break; } out.push({ text: unent(m[2]), color, i, b }); }
      else stack.pop();
    }
    return out;
  };
  const codeBlock = (text, lang) => {
    const size = FS * (family === 'mono' ? 0.92 : 0.86), lh = size * 1.42, padX = size * 1.0, padY = size * 0.75; const face = faces['mono.r']; const cw = face.width('M') * size;
    const segs = hlRuns(text, lang) || [{ text }];
    // split into lines of styled chunks
    const lines = [[]]; for (const s of segs) { const parts = s.text.replace(/\t/g, '    ').split('\n'); parts.forEach((p, i) => { if (i) lines.push([]); if (p) lines[lines.length - 1].push({ ...s, text: p }); }); }
    while (lines.length > 1 && !lines[lines.length - 1].length) lines.pop();
    const f = { dx: padX, dr: padX, padT: padY, padB: padY, cont: padY * 0.6, deco: (pg, y0, y1) => { if (y1 - y0 > 1) pg.bg.push({ t: 'rr', x: f.x, y: y0, w: f.w, h: y1 - y0, r: 4, color: TH.codeBg, stroke: TH.codeBorder, sw: 0.5 }); } };
    f.x = left(); f.w = width(); open(f, lh * Math.min(lines.length, 2)); const maxC = Math.max(8, Math.floor((width() + 0.5) / cw)); const x0 = left();
    for (const ln of lines) {
      // wrap by character cells
      const rows = [[]]; let col = 0;
      for (const ch of ln) { let chars = [...ch.text]; while (chars.length) { if (col >= maxC) { rows.push([]); col = 0; } const take = chars.slice(0, maxC - col); rows[rows.length - 1].push({ ...ch, text: take.join(''), col }); col += take.length; chars = chars.slice(take.length); } }
      for (const row of rows) {
        const y = place(lh); const by = baseOf(y, lh, size);
        for (const ch of row) { const fc = faces[`mono.${ch.b ? 'b' : ch.i ? 'i' : 'r'}`]; let x = x0 + ch.col * cw; for (const p of shape(ch.text, fc)) { const n = [...p.text].length; if (p.text.trim()) S.page.fg.push({ t: 'tx', x, y: by, text: p.text, f: p.f, size, color: ch.color || TH.text }); x += n * cw; } }
      }
    }
    close(P * 1.15);
  };
  const figure = (r, C) => {
    const maxH = (cBottom - cTop) * 0.82; const b = imgBox(r, C, width(), maxH); const capRuns = r.title ? [{ text: r.title, st: { i: true } }] : null;
    if (!b) { para([{ text: `[image: ${r.alt || r.img}]`, st: { i: true, color: TH.muted } }], C); gap(P); return; }
    const capC = { ...C, size: C.size * 0.9, color: TH.muted }; let capH = 0;
    if (capRuns) capH = breakLines(itemsOf(capRuns, capC, width()), width()).length * capC.size * LH + 4;
    needRoom(Math.min(b.h + capH, cBottom - cTop)); const y = place(b.h); const x = left() + (width() - b.w) / 2;
    S.page.fg.push({ t: 'img', img: b.img, x, y, w: b.w, h: b.h }); if (r.st?.link) S.page.links.push({ x, y, w: b.w, h: b.h, href: r.st.link });
    if (capRuns) { gap(4); para(capRuns, capC, { al: 'center', keep: false }); }
    gap(P * 1.2);
  };
  const table = (t, C) => {
    const nc = t.header.length; if (!nc) return; const size = C.size * 0.94, padX = size * 0.62, padY = size * 0.36, lh = size * 1.36; const Cc = { ...C, size };
    const rows = [t.header, ...t.rows].map((r, ri) => Array.from({ length: nc }, (_, c) => itemsOf(runsOf(r[c]?.tokens || [], ri === 0 ? { b: true } : {}), ri === 0 ? { ...Cc, color: TH.thText || C.color } : Cc, 300)));
    const W = width(); const nat = Array(nc).fill(0), min = Array(nc).fill(0);
    for (const r of rows) r.forEach((items, c) => { let lw = 0, mx = 0, mw = 0; for (const it of items) { if (it.k === 'br') { mx = Math.max(mx, lw); lw = 0; } else { lw += it.w; if (it.k === 'w') mw = Math.max(mw, it.w); } } mx = Math.max(mx, lw); nat[c] = Math.max(nat[c], mx + 2 * padX + 0.5); min[c] = Math.max(min[c], Math.min(mw, W * 0.32) + 2 * padX + 0.5); });
    const sn = nat.reduce((s, x) => s + x, 0), sm = min.reduce((s, x) => s + x, 0); let ws;
    if (sn <= W) ws = sn > W * 0.72 || TH.table === 'booktabs' && sn > W * 0.6 ? nat.map((x) => x * W / sn) : nat;
    else if (sm >= W) ws = min.map((x) => x * W / sm);
    else ws = nat.map((x, c) => min[c] + (x - min[c]) * (W - sm) / (sn - sm));
    const tw = ws.reduce((s, x) => s + x, 0); const x0 = left() + (TH.table === 'booktabs' ? (W - tw) / 2 : 0); const xs = []; ws.reduce((x, w, i) => { xs[i] = x; return x + w; }, x0);
    const laid = rows.map((r) => { const cells = r.map((items, c) => breakLines(items, ws[c] - 2 * padX)); const h = Math.max(...cells.map((ls) => ls.reduce((s, l) => s + Math.max(lh, l.h || 0), 0))) + 2 * padY; return { cells, h }; });
    const st = TH.table; const rule = (pg, y, w = 0.5, color = TH.rule) => pg.bg.push({ t: 'ln', x1: x0, y1: y, x2: x0 + tw, y2: y, color, w });
    const drawRow = (row, ri, zebra) => {
      const y = place(row.h); const pg = S.page; const head = ri === 0;
      if (head && TH.thBg) pg.bg.unshift({ t: 'rr', x: x0, y, w: tw, h: row.h, r: 0, color: TH.thBg });
      else if (!head && TH.zebra && zebra) pg.bg.unshift({ t: 'rr', x: x0, y, w: tw, h: row.h, r: 0, color: TH.zebra });
      row.cells.forEach((ls, c) => { let yy = y + padY; const al = t.align?.[c] || 'left'; for (const l of ls) { const h = Math.max(lh, l.h || 0); drawLine(pg, { ...l, hard: true }, xs[c] + padX, yy + h - lh, lh, size, head ? { ...Cc, color: TH.thText || C.color } : Cc, al, ws[c] - 2 * padX); yy += h; } });
      if (st === 'grid') { for (let c = 0; c <= nc; c++) { const x = c === nc ? x0 + tw : xs[c]; pg.bg.push({ t: 'ln', x1: x, y1: y, x2: x, y2: y + row.h, color: TH.rule, w: 0.5 }); } rule(pg, y); rule(pg, y + row.h); }
      else if (st === 'booktabs') { if (head) { rule(pg, y, 1, TH.text); rule(pg, y + row.h, 0.6, TH.text); } }
      else { if (head) rule(pg, y + row.h, 0.9, TH.thText || TH.rule); else rule(pg, y + row.h, 0.4); }
      return y + row.h;
    };
    needRoom(laid[0].h + (laid[1]?.h || 0)); let pgIdx = -1; let lastY = 0; let lastPg = null;
    laid.forEach((row, ri) => {
      if (ri > 0) { const g = S.noGap ? 0 : S.gapWant; if (S.y + g + row.h > cBottom + 0.01 && !S.fresh) { if (st === 'booktabs' && lastPg) rule(lastPg, lastY, 1, TH.text); newPage(); drawRow(laid[0], 0); } }
      lastY = drawRow(row, ri, ri % 2 === 0); lastPg = S.page; pgIdx = S.page.i;
    });
    if (st === 'booktabs' && lastPg) rule(lastPg, lastY, 1, TH.text);
    void pgIdx; gap(P * 1.3);
  };
  const bulletOp = (pg, depth, x, by, size, color) => {
    const r = size * 0.16, cy = by - size * 0.3;
    if (depth % 3 === 0) pg.fg.push({ t: 'el', x, y: cy, r, color });
    else if (depth % 3 === 1) pg.fg.push({ t: 'el', x, y: cy, r: r * 0.95, stroke: color, sw: 0.7 });
    else pg.fg.push({ t: 'rr', x: x - r, y: cy - r, w: 2 * r, h: 2 * r, r: 0, color });
  };
  const list = (t, C, depth) => {
    const size = C.size; const face = chainOf({}, C.fam); const start = Number(t.start) || 1; const nItems = t.items.length;
    const labels = t.ordered ? t.items.map((_, i) => `${start + i}.`) : null; const lw = labels ? Math.max(...labels.map((s) => face.width(s) * size)) : 0;
    const ind = t.ordered ? Math.max(size * 1.75, lw + size * 0.55) : size * 1.5; const loose = t.loose || t.items.some((it) => it.loose);
    t.items.forEach((it, i) => {
      const f = { dx: ind }; open(f, size * LH);
      const lx = left(); const lh = size * LH;
      S.marker = (pg, y) => {
        const by = baseOf(y, lh, size);
        if (it.task) { const s = size * 0.78, bx = lx - size * 1.28, byy = by - s * 0.92; pg.fg.push({ t: 'rr', x: bx, y: byy, w: s, h: s, r: 1.6, color: it.checked ? TH.accent : null, stroke: it.checked ? TH.accent : TH.muted, sw: 0.8 }); if (it.checked) pg.fg.push({ t: 'pl', pts: [[bx + s * 0.2, byy + s * 0.52], [bx + s * 0.42, byy + s * 0.74], [bx + s * 0.8, byy + s * 0.26]], color: '#ffffff', w: 1.1 }); }
        else if (labels) pg.fg.push({ t: 'tx', x: lx - size * 0.45 - face.width(labels[i]) * size, y: by, text: labels[i], f: face, size, color: C.color });
        else bulletOp(pg, depth, lx - size * 0.82, by, size, C.color);
      };
      blocks(it.tokens.filter((x) => x.type !== 'checkbox'), C, depth + 1, loose ? P : P * 0.3);
      if (S.marker) { place(lh); }
      S.frames.pop(); S.noGap = false; S.gapWant = 0; gap(i === nItems - 1 ? 0 : loose ? P : P * 0.3);
    });
    gap(depth > 0 ? P * 0.3 : P);
  };
  const quote = (t, C) => {
    let toks = t.tokens; let alert = null;
    const first = toks[0]; const am = first?.type === 'paragraph' && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(first.text || '');
    if (am) { alert = GH_ALERT[am[1].toLowerCase()]; const rest = first.text.slice(am[0].length); toks = [...(rest.trim() ? md.lexer(rest) : []), ...toks.slice(1)]; }
    const f = alert
      ? { dx: C.size * 1.15, dr: C.size * 0.8, padT: C.size * 0.6, padB: C.size * 0.6, cont: C.size * 0.4, deco: (pg, y0, y1) => { pg.bg.push({ t: 'rr', x: f.x, y: y0, w: f.w, h: y1 - y0, r: 3, color: alert[2] }, { t: 'rr', x: f.x, y: y0, w: 3, h: y1 - y0, r: 0, color: alert[1] }); } }
      : { dx: C.size * 1.2, deco: (pg, y0, y1) => { if (y1 - y0 > 1) pg.bg.push({ t: 'rr', x: f.x, y: y0 + 1, w: 2.6, h: y1 - y0 - 2, r: 1.3, color: TH.quoteBar }); } };
    f.x = left(); f.w = width(); open(f, C.size * LH * 2);
    if (alert) { para([{ text: alert[0], st: { b: true, color: alert[1] } }], { ...C, size: C.size * 0.95 }, { keep: false }); gap(P * 0.35); }
    blocks(toks, alert ? C : { ...C, color: TH.quoteText, i: family === 'serif' }, 0, P * 0.8);
    close(P * 1.15);
  };
  const heading = (t, C) => {
    const h = t._h; if (h.skip) return; const lv = t.depth; const size = FS * TH.hs[lv - 1]; const lead = 1.22; const hC = { size, color: lv >= 5 ? TH.muted : TH.heading, fam: family, b: true };
    const before = S.fresh ? 0 : size * (lv <= 2 ? 1.05 : 0.9); gap(before);
    const runs = [...(h.num ? [{ text: `${h.num} `, st: { color: lv <= 2 ? TH.accent : undefined } }] : []), ...runsOf(t.tokens, {})];
    const items = itemsOf(runs, hC, width()); const lines = breakLines(items, width()); const hh = lines.length * size * lead; const rw = TH.hRule[lv - 1] || 0;
    needRoom(hh + (rw ? size * 0.5 : 0) + size * 0.4 + FS * LH * 2.2);
    if (lv === 1 && o.h1Break && !S.fresh) newPage();
    lines.forEach((ln, i) => { const y = place(size * lead); if (i === 0) { h.page = S.page.i; h.y = y - 6; anchors.set(h.slug, { page: S.page.i, y: y - 6 }); } drawLine(S.page, ln, left(), y, size * lead, size, hC, t._center || (TH.titleAlign === 'center' && lv === 1 && titleH1 === h) ? 'center' : 'left', width()); });
    if (rw) { const y = place(size * 0.32 + rw) + size * 0.26; S.page.fg.push(themeName === 'report' ? { t: 'rr', x: left(), y, w: Math.min(width(), 46), h: rw, r: 0, color: TH.accent } : { t: 'ln', x1: left(), y1: y, x2: left() + width(), y2: y, color: TH.rule, w: rw }); }
    S.gapWant = 0; gap(size * (lv <= 2 ? 0.48 : 0.38));
  };
  const tocBlock = (C) => {
    if (S.pendingBreak) { S.pendingBreak = false; if (!S.fresh) newPage(); }
    const hs = tocHeads(); if (!hs.length) return; const base = Math.min(...hs.map((h) => h.level));
    const size0 = FS * 1.35; gap(P); needRoom(size0 * 2 + FS * LH * 3); const y0 = place(size0 * 1.3); drawLine(S.page, breakLines(itemsOf([{ text: o.tocTitle || 'Contents', st: {} }], { size: size0, color: TH.heading, fam: family, b: true }, width()), width())[0], left(), y0, size0 * 1.3, size0, { size: size0, color: TH.heading }, 'left', width()); gap(FS * 0.5);
    const face = chainOf({}, family); const pagesShown = S.prev?.heads || null; const numW = face.width('000') * FS;
    hs.forEach((h, i) => {
      const d = h.level - base; const top = d === 0; const size = FS * (top ? 1 : 0.95); const lh = size * (top ? 1.62 : 1.45); const ind = d * FS * 1.4; const hc = { size, color: top ? TH.text : TH.quoteText || TH.muted, fam: family, b: top };
      if (top && i > 0) gap(FS * 0.22);
      const maxW = width() - ind - numW - FS; const items = itemsOf([...(h.num ? [{ text: `${h.num} `, st: {} }] : []), { text: h.text, st: {} }], hc, maxW); const lns = breakLines(items, maxW); const ln = lns[0];
      if (lns.length > 1) { const f = chainOf({ b: top }, family); const w = f.width('…') * size; ln.ps.push({ text: '…', f, size, w, x: ln.w + size * 0.15, st: {} }); ln.w += w + size * 0.15; }
      const y = place(lh); const x = left() + ind; drawLine(S.page, { ...ln, hard: true }, x, y, lh, size, hc, 'left', maxW);
      const pn = pagesShown ? String(pagesShown[heads.indexOf(h)] ?? '') : ''; const by = baseOf(y, lh, size); const pw = face.width(pn) * size; const xr = left() + width();
      if (pn) S.page.fg.push({ t: 'tx', x: xr - pw, y: by, text: pn, f: top ? chainOf({ b: true }, family) : face, size, color: hc.color });
      const dotW = face.width('.') * size * 2.6; const xa = x + ln.w + size * 0.6, xb = xr - numW - size * 0.2; const dots = Math.floor((xb - xa) / dotW);
      for (let k = 0; k < dots; k++) S.page.fg.push({ t: 'el', x: xb - k * dotW, y: by - size * 0.04, r: 0.42, color: TH.rule === '#9a9a9a' ? '#8a8a8a' : '#a9b2bc' });
      S.page.links.push({ x, y, w: xr - x, h: lh, href: `#${h.slug}` });
    });
    if (cover || o.tocBreak) { S.pendingBreak = true; } else gap(P * 2.2);
  };
  const htmlBlock = (t, C) => {
    const raw = t.raw || t.text || ''; if (/^\s*<!--[\s\S]*-->\s*$/.test(raw)) return;
    const center = /align\s*=\s*["']?center/i.test(raw);
    const imgs = [...raw.matchAll(/<img\b[^>]*>/gi)].map((m) => attrsOf(m[0])).filter((a) => a.src);
    const textOnly = raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|li|tr|summary)>/gi, '\n\n').replace(/<img\b[^>]*>/gi, '').replace(/<[^>]+>/g, '').trim();
    if (imgs.length === 1 && !textOnly) { figure({ img: imgs[0].src, alt: imgs[0].alt, title: imgs[0].title, width: imgs[0].width, height: imgs[0].height }, C); return; }
    if (imgs.length) { para(imgs.flatMap((a, i) => [...(i ? [{ text: ' ', st: {} }] : []), { img: a.src, alt: a.alt || '', st: {}, width: a.width, height: a.height }]), C, { al: center ? 'center' : 'left' }); gap(P); }
    if (textOnly) { if (center) { for (const p of textOnly.split(/\n{2,}/)) { para(runsOf(md.lexer(p).flatMap((x) => x.tokens || []), {}), C, { al: 'center' }); gap(P); } } else blocks(md.lexer(unent(textOnly)), C, 0, P); }
  };
  const mathBlock = (t, C) => {
    const b = texs.get(`D${t.tex}`);
    if (!b) { codeBlock(t.tex, 'latex'); return; }
    const size = C.size * 1.05; const maxW = width(); const k = Math.min(1, maxW / (b.w * size)); const s = size * k; const h = (b.asc + b.desc) * s + size * 0.5;
    needRoom(h); const y = place(h); S.page.fg.push({ t: 'math', math: b.math, vb: b.vb, x: left() + (maxW - b.w * s) / 2, y: y + size * 0.25 + b.asc * s, size: s, color: C.color }); gap(P * 1.2);
  };
  function blocks(toks, C, depth = 0, pgap = P) {
    for (let bi = 0; bi < toks.length; bi++) {
      const t = toks[bi]; if (t.type === 'space') continue;
      if (S.pendingBreak) { S.pendingBreak = false; if (!S.fresh) newPage(); }
      counts[t.type] = (counts[t.type] || 0) + 1;
      switch (t.type) {
        case 'heading': heading(t, C); break;
        case 'paragraph': case 'text': {
          const runs = runsOf(t.tokens || [{ type: 'text', text: t.text }], {}); const real = runs.filter((r) => !(r.text !== undefined && !r.text.trim()) && !r.br);
          if (t.type === 'paragraph' && real.length === 1 && real[0].img !== undefined && depth === 0 && !S.frames.length) figure(real[0], C);
          else { const onlyImgs = real.length > 1 && real.every((r) => r.img !== undefined); para(runs, C, { al: onlyImgs ? 'left' : align }); gap(pgap); }
          break;
        }
        case 'list': list(t, C, depth); break;
        case 'blockquote': quote(t, C); break;
        case 'code': if (useMath && /^math$/i.test(t.lang || '') && texs.size) mathBlock({ tex: t.text }, C); else codeBlock(t.text, (t.lang || '').trim().split(/[\s{,]/)[0].toLowerCase()); break;
        case 'table': table(t, C); break;
        case 'hr': { gap(P * 1.6); const y = place(1); if (themeName === 'article') { const w = width() * 0.3; S.page.fg.push({ t: 'ln', x1: left() + (width() - w) / 2, y1: y, x2: left() + (width() + w) / 2, y2: y, color: TH.rule, w: 0.6 }); } else S.page.fg.push({ t: 'ln', x1: left(), y1: y, x2: left() + width(), y2: y, color: TH.rule, w: themeName === 'github' ? 1.6 : 0.7 }); gap(P * 1.6); break; }
        case 'html': htmlBlock(t, C); break;
        case 'pagebreak': if (S.page && !S.fresh) newPage(); break;
        case 'toc': tocBlock(C); S.tocDone = true; break;
        case 'mathBlock': mathBlock(t, C); break;
        default: if (t.tokens) { para(runsOf(t.tokens, {}), C, { al: align }); gap(pgap); } else if (t.raw?.trim()) { para([{ text: t.raw.trim(), st: {} }], C, { al: align }); gap(pgap); }
      }
    }
  }
  const titleBlock = () => {
    if (!meta.title || !(fm.title || o.title)) return;
    const centre = TH.titleAlign === 'center'; const al = centre ? 'center' : 'left';
    if (cover) {
      newPage(); const pg = S.page; S.y = cTop + (cBottom - cTop) * 0.26;
      if (!centre) pg.fg.push({ t: 'rr', x: MG, y: S.y - 26, w: 54, h: 4, r: 0, color: TH.accent });
      S.noGap = true; para([{ text: meta.title, st: {} }], { size: FS * 2.9, color: TH.heading, fam: family, b: true }, { al, lead: 1.15, keep: false });
      if (meta.subtitle) { gap(FS * 0.9); para([{ text: meta.subtitle, st: {} }], { size: FS * 1.45, color: TH.muted, fam: family }, { al, lead: 1.25, keep: false }); }
      if (centre) { gap(FS * 2); const y = place(1); pg.fg.push({ t: 'ln', x1: PW / 2 - 40, y1: y, x2: PW / 2 + 40, y2: y, color: TH.rule, w: 0.8 }); }
      if (meta.author) { gap(FS * 2.6); para([{ text: meta.author, st: {} }], { size: FS * 1.2, color: TH.text, fam: family }, { al, keep: false }); }
      if (meta.date) { gap(FS * 0.5); para([{ text: meta.date, st: {} }], { size: FS * 1.05, color: TH.muted, fam: family }, { al, keep: false }); }
      pg.cover = true; S.pendingBreak = true; S.fresh = false; return;
    }
    para([{ text: meta.title, st: {} }], { size: FS * TH.hs[0] * 1.12, color: TH.heading, fam: family, b: true }, { al, lead: 1.18, keep: false });
    if (meta.subtitle) { gap(FS * 0.35); para([{ text: meta.subtitle, st: {} }], { size: FS * 1.25, color: TH.muted, fam: family }, { al, lead: 1.25, keep: false }); }
    const by = [meta.author, meta.date].filter(Boolean).join('  ·  ');
    if (by) { gap(FS * 0.7); para([{ text: by, st: {} }], { size: FS * 0.98, color: TH.muted, fam: family }, { al, keep: false }); }
    gap(FS * 1.0); const y = place(1); if (themeName === 'report') S.page.fg.push({ t: 'rr', x: MG, y: y - 1, w: cW, h: 1.6, r: 0, color: TH.accent }); else S.page.fg.push({ t: 'ln', x1: centre ? PW / 2 - 50 : MG, y1: y, x2: centre ? PW / 2 + 50 : MG + cW, y2: y, color: TH.rule, w: 0.7 });
    gap(FS * 1.5);
  };
  const footnotes = () => {
    if (!fnOrder.size) return; const C = { ...C0, size: FS * 0.88 }; gap(P * 2.4); needRoom(FS * 4);
    const y = place(1); S.page.fg.push({ t: 'ln', x1: MG, y1: y, x2: MG + cW * 0.28, y2: y, color: TH.rule, w: 0.7 }); gap(P * 1.1);
    const face = chainOf({}, family); const done = new Set();
    for (let guard = 0; guard < 500; guard++) {
      const next = [...fnOrder.entries()].find(([id]) => !done.has(id)); if (!next) break; const [id, f] = next; done.add(id);
      const fr = { dx: C.size * 2 }; open(fr, C.size * LH); const lx = left(); const lh = C.size * LH; const label = `${f.n}.`;
      S.marker = (pg, yy) => { anchors.set(`fn-${id}`, { page: pg.i, y: yy - 4 }); pg.fg.push({ t: 'tx', x: lx - C.size * 0.5 - face.width(label) * C.size, y: baseOf(yy, lh, C.size), text: label, f: face, size: C.size, color: TH.muted }); };
      const toks = fnDefs.get(id).map((t) => ({ ...t })); const lastP = [...toks].reverse().find((t) => t.type === 'paragraph');
      if (lastP) lastP.tokens = [...lastP.tokens, { type: 'text', text: ' ' }, { type: 'link', href: `#fnref-${id}`, tokens: [{ type: 'text', text: '↩' }] }];
      blocks(toks, C, 1, P * 0.5); if (S.marker) place(lh);
      S.frames.pop(); S.gapWant = 0; gap(P * 0.5);
    }
  };
  const layout = () => {
    reset(); S.prev = prev;
    titleBlock();
    if (wantToc && !tokens.some((t) => t.type === 'toc')) {
      // after the leading title heading when the document opens with one, else right at the top
      const lead = tokens.findIndex((t) => t.type !== 'space'); const at = !(fm.title || o.title) && titleH1 && tokens[lead]?._h === titleH1 ? lead + 1 : 0;
      blocks(tokens.slice(0, at), C0); tocBlock(C0); blocks(tokens.slice(at), C0);
    } else blocks(tokens, C0);
    footnotes();
    if (!S.pages.length) newPage();
    for (const f of S.frames) f.deco?.(S.page, f.y0, S.y, f.first, false);
  };
  const coverN = () => (S.pages[0]?.cover ? 1 : 0);
  let prev = null;
  ctx?.progress?.(0.4, 'layout');
  layout(); pass = 1;
  if (counts.toc || wantToc) { for (let i = 0; i < 2; i++) { const shown = heads.map((h) => (h.page === undefined ? '' : h.page + 1 - coverN())); if (prev && prev.heads.join() === shown.join()) break; prev = { heads: shown }; for (const k of Object.keys(counts)) delete counts[k]; layout(); pass++; } }

  // ── render ──
  ctx?.progress?.(0.7, 'writing');
  const N = (s) => L.PDFName.of(s); const colCache = new Map(); const col = (hex) => { if (!hex) return undefined; let c = colCache.get(hex); if (!c) { const [r, g, b] = rgbOf(hex); c = L.rgb(r, g, b); colCache.set(hex, c); } return c; };
  const total = S.pages.length, cN = coverN(); const secLevel = titleH1 ? 2 : Math.min(6, ...heads.map((h) => h.level)); const today = new Date().toISOString().slice(0, 10);
  const pagesPdf = S.pages.map(() => doc.addPage([PW, PH]));
  const pageNumbers = opt('pageNumbers', true) !== false;
  const header = opt('header'), footer = opt('footer', pageNumbers && total - cN > 1 ? '||{page} / {pages}' : '');
  const hfFace = chainOf({}, family); const hfSize = Math.min(9, FS * 0.85);
  const fill = (tpl, i) => { let sec = ''; for (const h of heads) { if (h.page === undefined || h.level !== secLevel || h.skip) continue; if (h.page < i || (h.page === i && !sec)) sec = h.text; else if (h.page > i) break; } return String(tpl).replace(/\{page\}/g, String(i + 1 - cN)).replace(/\{pages\}/g, String(total - cN)).replace(/\{title\}/g, meta.title || '').replace(/\{author\}/g, meta.author || '').replace(/\{date\}/g, meta.date || today).replace(/\{section\}/g, sec); };
  const drawHF = (p, tpl, i, y) => {
    const parts = String(tpl).split('|'); const cells = parts.length === 1 ? ['', parts[0], ''] : parts.length === 2 ? [parts[0], '', parts[1]] : parts;
    cells.slice(0, 3).forEach((c, k) => { const s = fill(c, i).trim(); if (!s) return; const segs = shape(s, hfFace); const w = segs.reduce((a, q) => a + q.f.width(q.text) * hfSize, 0); let x = k === 0 ? MG : k === 1 ? (PW - w) / 2 : PW - MG - w; for (const q of segs) { p.drawText(q.text, { x, y, size: hfSize, font: q.f.pf, color: col(TH.muted) }); x += q.f.width(q.text) * hfSize; } });
  };
  // shape the header/footer text before any drawing so missing characters are counted in the report
  const ops = L;
  S.pages.forEach((pg, i) => {
    const p = pagesPdf[i]; const Y = (y) => PH - y;
    const draw = (op) => {
      switch (op.t) {
        case 'tx': p.drawText(op.text, { x: op.x, y: Y(op.y), size: op.size, font: op.f.pf, color: col(op.color) }); break;
        case 'rr': if (op.w > 0 && op.h > 0) p.drawSvgPath(rrect(op.w, op.h, op.r || 0), { x: op.x, y: Y(op.y), color: col(op.color), borderColor: col(op.stroke), borderWidth: op.stroke ? op.sw || 0.5 : 0 }); break;
        case 'ln': p.drawLine({ start: { x: op.x1, y: Y(op.y1) }, end: { x: op.x2, y: Y(op.y2) }, thickness: op.w, color: col(op.color) }); break;
        case 'pl': p.drawSvgPath(op.pts.map((q, k) => `${k ? 'L' : 'M'} ${q[0]} ${q[1]}`).join(' '), { x: 0, y: PH, borderColor: col(op.color), borderWidth: op.w, borderLineCap: 1 }); break;
        case 'el': p.drawEllipse({ x: op.x, y: Y(op.y), xScale: op.r, yScale: op.r, color: col(op.color), borderColor: col(op.stroke), borderWidth: op.stroke ? op.sw : 0 }); break;
        case 'img': p.drawImage(op.img, { x: op.x, y: Y(op.y + op.h), width: op.w, height: op.h }); break;
        case 'math': { const k = op.size / 1000; for (const q of op.math) { const m = q.m; // svg (x,y down) → pdf: x' = op.x + k·X, y' = Y(op.y) − k·Yv ; drawSvgPath flips y itself, so feed (X, −Yv)
          p.pushOperators(ops.pushGraphicsState(), ops.concatTransformationMatrix(k * m[0], -k * m[1], -k * m[2], k * m[3], op.x + k * m[4], Y(op.y) - k * m[5]));
          p.drawSvgPath(q.d, { x: 0, y: 0, scale: 1, color: col(op.color), borderWidth: 0 }); p.pushOperators(ops.popGraphicsState()); } break; }
        default:
      }
    };
    pg.bg.forEach(draw); pg.fg.forEach(draw);
    if (!pg.cover) { if (header) { drawHF(p, header, i, PH - Math.max(18, MG * 0.52)); if (opt('headerRule', false)) p.drawLine({ start: { x: MG, y: PH - MG * 0.68 }, end: { x: PW - MG, y: PH - MG * 0.68 }, thickness: 0.4, color: col(TH.rule) }); } if (footer) drawHF(p, footer, i, Math.max(16, MG * 0.45)); }
  });
  // links
  let linkCount = 0, deadLinks = 0; const dead = new Set();
  S.pages.forEach((pg, i) => {
    const p = pagesPdf[i]; const refs = [];
    for (const l of pg.links) {
      const d = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [l.x, PH - l.y - l.h, l.x + l.w, PH - l.y], Border: [0, 0, 0] });
      if (l.href.startsWith('#')) { let key = l.href.slice(1); try { key = decodeURIComponent(key); } catch { /* keep */ } const a = anchors.get(key) || anchors.get(key.toLowerCase()); if (!a) { deadLinks++; dead.add(l.href); continue; } d.set(N('Dest'), doc.context.obj([pagesPdf[a.page].ref, N('XYZ'), null, PH - Math.max(0, a.y), null])); }
      else { if (!/^[a-z][a-z0-9+.-]*:/i.test(l.href)) { if (!o.baseUrl) continue; try { l.href = new URL(l.href, o.baseUrl).href; } catch { continue; } } d.set(N('A'), doc.context.obj({ Type: 'Action', S: 'URI', URI: L.PDFString.of(l.href) })); }
      refs.push(doc.context.register(d)); linkCount++;
    }
    if (refs.length) p.node.set(N('Annots'), doc.context.obj(refs));
  });
  // outline
  const oh = heads.filter((h) => h.page !== undefined && !h.skip); let outlineItems = 0;
  if (oh.length && opt('outline', true) !== false) {
    const cx = doc.context; const rootRef = cx.nextRef(); const top = []; const stack = [];
    const nodes = oh.map((h) => ({ h, level: h.level, ref: cx.nextRef(), kids: [] }));
    for (const nd of nodes) { while (stack.length && stack[stack.length - 1].level >= nd.level) stack.pop(); const parent = stack[stack.length - 1]; nd.parent = parent ? parent.ref : rootRef; (parent ? parent.kids : top).push(nd); stack.push(nd); }
    const count = (nd) => nd.kids.reduce((s, k) => s + 1 + count(k), 0);
    const emit = (lst) => lst.forEach((nd, i) => {
      const d = cx.obj({}); d.set(N('Title'), L.PDFHexString.fromText(`${nd.h.num ? `${nd.h.num} ` : ''}${nd.h.text}`)); d.set(N('Parent'), nd.parent);
      d.set(N('Dest'), cx.obj([pagesPdf[nd.h.page].ref, N('XYZ'), null, PH - Math.max(0, nd.h.y), null]));
      if (i > 0) d.set(N('Prev'), lst[i - 1].ref); if (i < lst.length - 1) d.set(N('Next'), lst[i + 1].ref);
      if (nd.kids.length) { d.set(N('First'), nd.kids[0].ref); d.set(N('Last'), nd.kids[nd.kids.length - 1].ref); d.set(N('Count'), L.PDFNumber.of(count(nd))); emit(nd.kids); }
      cx.assign(nd.ref, d);
    });
    emit(top);
    const root = cx.obj({}); root.set(N('Type'), N('Outlines')); root.set(N('First'), top[0].ref); root.set(N('Last'), top[top.length - 1].ref); root.set(N('Count'), L.PDFNumber.of(nodes.length)); cx.assign(rootRef, root);
    doc.catalog.set(N('Outlines'), rootRef); outlineItems = nodes.length;
  }
  // metadata
  if (meta.title) doc.setTitle(meta.title); if (meta.author) doc.setAuthor(meta.author); if (meta.subject) doc.setSubject(meta.subject);
  if (meta.keywords) doc.setKeywords(Array.isArray(meta.keywords) ? meta.keywords.map(String) : String(meta.keywords).split(/\s*,\s*/));
  if (meta.lang) doc.catalog.set(N('Lang'), L.PDFString.of(String(meta.lang)));
  doc.setCreator('metamorphosis pdf.fromMarkdown'); const when = meta.date && !Number.isNaN(Date.parse(meta.date)) ? new Date(meta.date) : new Date(); doc.setCreationDate(when); doc.setModificationDate(new Date());

  const miss = [...missing.entries()].sort((a, b) => b[1] - a[1]);
  return {
    doc, pages: total,
    report: {
      theme: themeName, font: family, fontSize: FS, headings: heads.length, outlineItems, links: linkCount, footnotes: fnOrder.size, images: imgSrcs.size - missingImages.length, formulas: texs.size ? [...texs.values()].filter(Boolean).length : undefined,
      toc: !!(counts.toc || wantToc) && tocHeads().length > 0, cover: !!cN, title: meta.title, blocks: counts,
      missingImages: missingImages.length ? missingImages.slice(0, 20) : undefined,
      brokenAnchors: deadLinks ? [...dead].slice(0, 20) : undefined,
      mathErrors: mathErrors.length ? mathErrors.slice(0, 10) : undefined,
      unencodable: replaced || undefined, unencodableChars: miss.length ? miss.slice(0, 30).map(([c, k]) => `${c} U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} ×${k}`) : undefined,
      warning: [replaced ? `${replaced} character(s) are not in the embedded fonts (emoji, CJK, …) and were written as "?"` : '', missingImages.length ? `${missingImages.length} image(s) could not be loaded${!o.remoteImages && missingImages.some((s) => /^https?:/.test(s)) ? ' (remote images need remoteImages=true and a CORS-enabled host)' : ''}` : '', deadLinks ? `${deadLinks} internal link(s) point to anchors that do not exist` : '', mathErrors.length ? `${mathErrors.length} formula(s) failed to parse and are shown as source` : ''].filter(Boolean).join('; ') || undefined,
    },
  };
}
