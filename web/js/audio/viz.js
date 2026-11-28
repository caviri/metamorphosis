// μεταμόρφωσις :: audio/viz — the moving picture of a sound: spectrum bars over the waveform, drawn for one instant.
// The same renderer feeds the live player in the viewport and audio.visualize (frames → video), so both look alike.
// Everything is computed from the decoded samples (no AnalyserNode): frame t always looks the same.
import { fft } from './dsp.js';
import { theme, FONT } from './plot.js';

export const VIZ_STYLES = ['bars', 'mirror', 'radial', 'scope'];
export const VIZ_THEMES = ['phosphor', 'amber', 'neon', 'dark', 'light'];
function palette(name) {
  if (name === 'neon') return { bg: '#07040f', fg: '#e9e4ff', dim: '#7a6da8', lo: '#ff2e97', hi: '#35e0ff', wave: '#b06bff', ghost: 'rgba(176,107,255,0.28)', cap: '#ffffff' };
  const t = theme(name === 'light' ? 'ink' : name);
  return { bg: t.bg, fg: t.fg, dim: t.dim, lo: t.wave, hi: t.rms, wave: t.wave, ghost: t.grid, cap: t.rms };
}
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/**
 * createViz({sr, ch}, {width, height, style, theme, bands, title, s0, s1}) → {draw(g, t), seekAt(x, y), duration}
 * t is seconds from the start of the selected range. Call draw with increasing t for smooth decay; a jump resets it.
 */
export function createViz(a, o) {
  const W = o.width, H = o.height, sr = a.sr, s0 = o.s0 ?? 0, s1 = o.s1 ?? a.ch[0].length, n = s1 - s0, dur = n / sr, pal = palette(o.theme || 'phosphor');
  const style = VIZ_STYLES.includes(o.style) ? o.style : 'bars', nb = Math.max(8, Math.min(256, o.bands || 64)), u = Math.max(1, Math.min(W / 640, H / 360));
  const x = new Float32Array(n); { const g = 1 / a.ch.length; for (const c of a.ch) for (let i = 0; i < n; i++) x[i] += c[s0 + i] * g; }
  let peak = 1e-6; for (let i = 0; i < n; i++) { const v = x[i] < 0 ? -x[i] : x[i]; if (v > peak) peak = v; }

  // layout
  const pad = Math.round(14 * u), headH = o.title === '' ? pad : Math.round(30 * u);
  const stripH = Math.round(H * (style === 'mirror' ? 0 : style === 'radial' ? 0.16 : 0.24));
  const strip = style === 'mirror' ? { x: pad, y: headH, w: W - 2 * pad, h: H - headH - pad } : { x: pad, y: H - pad - stripH, w: W - 2 * pad, h: stripH };
  const stage = style === 'mirror' ? strip : { x: pad, y: headH, w: W - 2 * pad, h: strip.y - headH - Math.round(6 * u) };

  // waveform overview, drawn once in two tints (ahead of the playhead / behind it)
  const mk = (w, h) => (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));
  const over = (colour, alpha) => {
    const c = mk(strip.w, strip.h), g = c.getContext('2d'), mid = strip.h / 2, sy = (strip.h / 2 - 1) / peak * (style === 'mirror' ? 0.55 : 1);
    g.globalAlpha = alpha; g.fillStyle = colour;
    for (let px = 0; px < strip.w; px++) {
      const i0 = Math.floor(px * n / strip.w), i1 = Math.max(i0 + 1, Math.floor((px + 1) * n / strip.w)), step = Math.max(1, Math.floor((i1 - i0) / 400)); let mn = 0, mx = 0;
      for (let i = i0; i < i1; i += step) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      g.fillRect(px, mid - mx * sy, 1, Math.max(1, (mx - mn) * sy));
    }
    return c;
  };
  const ahead = over(pal.wave, style === 'mirror' ? 0.22 : 0.38), behind = over(style === 'mirror' ? pal.wave : pal.hi, style === 'mirror' ? 0.6 : 1);

  // spectrum: log-spaced bands, 40 Hz … 16 kHz
  const N = sr >= 32000 ? 4096 : 2048, re = new Float64Array(N), im = new Float64Array(N), win = new Float32Array(N); let wsum = 0;
  for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); wsum += win[i]; }
  const fLo = 40, fHi = Math.min(16000, sr * 0.47), edges = Array.from({ length: nb + 1 }, (_, k) => fLo * (fHi / fLo) ** (k / nb) * N / sr);
  const lvl = new Float32Array(nb), cap = new Float32Array(nb), capAge = new Float32Array(nb), target = new Float32Array(nb), scope = new Float32Array(1024);
  let last = -1, loud = 0;
  function analyse(t) {
    const c = Math.round(t * sr), b = c - (N >> 1); let e = 0;
    for (let i = 0; i < N; i++) { const j = b + i, v = j >= 0 && j < n ? x[j] : 0; re[i] = v * win[i]; im[i] = 0; e += v * v; }
    fft(re, im);
    for (let k = 0; k < nb; k++) {
      const lo = edges[k], hi = edges[k + 1]; let m = 0;
      if (hi - lo < 1) { const i0 = Math.floor((lo + hi) / 2), fr = (lo + hi) / 2 - i0, m0 = Math.hypot(re[i0], im[i0]), m1 = Math.hypot(re[i0 + 1], im[i0 + 1]); m = m0 + (m1 - m0) * fr; }
      else for (let i = Math.ceil(lo); i < hi && i < N / 2; i++) { const v = Math.hypot(re[i], im[i]); if (v > m) m = v; }
      const hz = Math.sqrt(lo * hi) * sr / N, db = 20 * Math.log10(m * 2 / wsum + 1e-9) + 4 * Math.log2(Math.max(hz, 60) / 1000); // tilt so highs are visible
      target[k] = Math.max(0, Math.min(1, (db + 64) / 50));
    }
    // oscilloscope window: start at a rising zero crossing so the trace stands still on steady tones
    let z = Math.max(0, Math.min(n - scope.length - 1, c - 512));
    for (let i = z; i < Math.min(z + 2048, n - scope.length - 1); i++) if (x[i] <= 0 && x[i + 1] > 0) { z = i; break; }
    for (let i = 0; i < scope.length; i++) scope[i] = x[z + i] || 0;
    return Math.sqrt(e / N);
  }
  function step(t) {
    const dt = last < 0 || t < last || t - last > 0.25 ? 0 : t - last, rms = analyse(t); last = t;
    for (let k = 0; k < nb; k++) {
      lvl[k] = dt ? (target[k] > lvl[k] ? lvl[k] + (target[k] - lvl[k]) * Math.min(1, dt * 30) : Math.max(target[k], lvl[k] - dt * 1.5)) : target[k];
      if (lvl[k] >= cap[k]) { cap[k] = lvl[k]; capAge[k] = 0; } else { capAge[k] += dt; if (capAge[k] > 0.35) cap[k] = Math.max(lvl[k], cap[k] - dt * 0.55); if (!dt) cap[k] = lvl[k]; }
    }
    const l = Math.min(1, rms / peak * 2.2); loud = dt ? (l > loud ? l : Math.max(l, loud - dt * 2.5)) : l;
  }

  function header(g, t) {
    if (o.title === '') return;
    g.font = FONT(Math.round(12 * u)); g.textBaseline = 'middle'; const y = headH / 2 + 1;
    g.fillStyle = pal.fg; g.textAlign = 'left'; g.fillText(String(o.title ?? '').slice(0, 80), pad, y);
    g.fillStyle = pal.dim; g.textAlign = 'right'; g.fillText(`${clock(t)} / ${clock(dur)}`, W - pad, y);
  }
  function overview(g, t) {
    const px = Math.round(strip.w * Math.min(1, Math.max(0, t / dur)));
    g.drawImage(ahead, strip.x, strip.y);
    if (px > 0) g.drawImage(behind, 0, 0, px, strip.h, strip.x, strip.y, px, strip.h);
    g.fillStyle = pal.fg; g.fillRect(strip.x + px - Math.max(1, u) / 2, strip.y, Math.max(1, Math.round(u)), strip.h);
    if (style !== 'mirror') { const s = 4 * u; g.beginPath(); g.moveTo(strip.x + px - s, strip.y - s * 0.2); g.lineTo(strip.x + px + s, strip.y - s * 0.2); g.lineTo(strip.x + px, strip.y + s); g.closePath(); g.fill(); }
  }
  const grad = (g, x0, y0, x1, y1) => { const gr = g.createLinearGradient(x0, y0, x1, y1); gr.addColorStop(0, pal.lo); gr.addColorStop(1, pal.hi); return gr; };

  function draw(g, t) {
    t = Math.min(Math.max(0, t), dur); step(t);
    g.globalAlpha = 1; g.fillStyle = pal.bg; g.fillRect(0, 0, W, H);
    const bw = stage.w / nb, gap = Math.max(1, Math.min(4 * u, bw * 0.24)), cw = bw - gap, capH = Math.max(2, Math.round(2 * u));
    if (style === 'bars') {
      const base = stage.y + stage.h; g.fillStyle = grad(g, 0, base, 0, stage.y);
      for (let k = 0; k < nb; k++) { const h = Math.max(capH, lvl[k] * (stage.h - capH * 2)); g.fillRect(stage.x + k * bw + gap / 2, base - h, cw, h); }
      g.fillStyle = pal.cap; for (let k = 0; k < nb; k++) g.fillRect(stage.x + k * bw + gap / 2, base - Math.max(capH, cap[k] * (stage.h - capH * 2)) - capH * 2, cw, capH);
      overview(g, t);
      g.globalAlpha = 0.16; g.fillStyle = pal.lo; for (let k = 0; k < nb; k++) g.fillRect(stage.x + k * bw + gap / 2, strip.y, cw, Math.min(strip.h, lvl[k] * strip.h * 0.9)); g.globalAlpha = 1; // reflection on the wave
    } else if (style === 'mirror') {
      overview(g, t);
      const mid = stage.y + stage.h / 2, half = stage.h / 2 - capH * 3; g.fillStyle = grad(g, 0, mid, 0, stage.y); g.globalAlpha = 0.9;
      for (let k = 0; k < nb; k++) { const h = Math.max(1, lvl[k] * half); g.fillRect(stage.x + k * bw + gap / 2, mid - h, cw, h); }
      g.fillStyle = grad(g, 0, mid, 0, stage.y + stage.h); g.globalAlpha = 0.55;
      for (let k = 0; k < nb; k++) { const h = Math.max(1, lvl[k] * half); g.fillRect(stage.x + k * bw + gap / 2, mid, cw, h); }
      g.globalAlpha = 1; g.fillStyle = pal.cap;
      for (let k = 0; k < nb; k++) { const h = Math.max(1, cap[k] * half); g.fillRect(stage.x + k * bw + gap / 2, mid - h - capH * 2, cw, capH); g.fillRect(stage.x + k * bw + gap / 2, mid + h + capH, cw, capH); }
    } else if (style === 'radial') {
      const cx = stage.x + stage.w / 2, cy = stage.y + stage.h / 2, R = Math.min(stage.w, stage.h) / 2, r0 = R * (0.3 + 0.07 * loud), span = R - r0 - capH * 3;
      g.lineCap = 'butt'; g.lineWidth = Math.max(1.5, 2 * Math.PI * r0 / (nb * 2) * 0.62);
      const gr = g.createRadialGradient(cx, cy, r0, cx, cy, R); gr.addColorStop(0, pal.lo); gr.addColorStop(1, pal.hi); g.strokeStyle = gr; g.beginPath();
      for (let k = 0; k < nb * 2; k++) { const v = lvl[k < nb ? k : 2 * nb - 1 - k], ang = -Math.PI / 2 + (k + 0.5) / (nb * 2) * 2 * Math.PI, c = Math.cos(ang), s = Math.sin(ang), r1 = r0 + Math.max(capH, v * span); g.moveTo(cx + c * r0, cy + s * r0); g.lineTo(cx + c * r1, cy + s * r1); }
      g.stroke();
      g.strokeStyle = pal.cap; g.beginPath();
      for (let k = 0; k < nb * 2; k++) { const v = cap[k < nb ? k : 2 * nb - 1 - k], ang = -Math.PI / 2 + (k + 0.5) / (nb * 2) * 2 * Math.PI, c = Math.cos(ang), s = Math.sin(ang), r1 = r0 + Math.max(capH, v * span) + capH * 1.5; g.moveTo(cx + c * r1, cy + s * r1); g.lineTo(cx + c * (r1 + capH), cy + s * (r1 + capH)); }
      g.stroke();
      g.strokeStyle = pal.wave; g.lineWidth = Math.max(1, 1.5 * u); g.beginPath(); // the wave itself, wrapped inside the ring
      for (let i = 0; i <= 256; i++) { const ang = i / 256 * 2 * Math.PI - Math.PI / 2, rr = r0 * (0.72 + 0.2 * (scope[(i * 4) % scope.length] / peak)); if (i) g.lineTo(cx + Math.cos(ang) * rr, cy + Math.sin(ang) * rr); else g.moveTo(cx + Math.cos(ang) * rr, cy + Math.sin(ang) * rr); }
      g.closePath(); g.stroke();
      overview(g, t);
    } else { // scope: the live trace over a faint spectrum
      const base = stage.y + stage.h; g.globalAlpha = 0.3; g.fillStyle = grad(g, 0, base, 0, stage.y); g.beginPath(); g.moveTo(stage.x, base);
      for (let k = 0; k < nb; k++) g.lineTo(stage.x + (k + 0.5) * bw, base - lvl[k] * stage.h * 0.9);
      g.lineTo(stage.x + stage.w, base); g.closePath(); g.fill(); g.globalAlpha = 1;
      const mid = stage.y + stage.h / 2, sy = stage.h * 0.46 / peak;
      g.strokeStyle = pal.ghost; g.lineWidth = 1; g.beginPath(); g.moveTo(stage.x, mid + 0.5); g.lineTo(stage.x + stage.w, mid + 0.5); g.stroke();
      g.strokeStyle = pal.hi; g.lineWidth = Math.max(1.5, 2 * u); g.lineJoin = 'round'; g.beginPath();
      for (let i = 0; i < scope.length; i++) { const px = stage.x + i / (scope.length - 1) * stage.w, py = mid - scope[i] * sy; if (i) g.lineTo(px, py); else g.moveTo(px, py); }
      g.stroke();
      overview(g, t);
    }
    header(g, t);
  }
  /** canvas pixel → time in seconds when the point lies on the waveform, else null */
  const seekAt = (px, py) => (py >= strip.y - 6 * u && py <= strip.y + strip.h + 6 * u ? Math.min(dur, Math.max(0, (px - strip.x) / strip.w * dur)) : null);
  return { draw, seekAt, duration: dur, width: W, height: H, style };
}
