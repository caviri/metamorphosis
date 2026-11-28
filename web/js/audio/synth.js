// μεταμόρφωσις :: audio/synth — instruments, drums, textures and effects. Plain typed-array DSP, deterministic
// (every random choice comes from a seeded PRNG), no Web Audio.
import { prng } from './dsp.js';

const TAU = 2 * Math.PI;
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
function blep(t, dt) { if (t < dt) { t /= dt; return t + t - t * t - 1; } if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; } return 0; }
/** one band-limited oscillator sample; ph ∈ [0,1), dt = phase increment */
function oscS(wave, ph, dt, duty) {
  switch (wave) {
    case 'saw': return 2 * ph - 1 - blep(ph, dt);
    case 'square': case 'pulse': { const d = duty ?? 0.5; let q = ph + 1 - d; if (q >= 1) q -= 1; return (ph < d ? 1 : -1) + blep(ph, dt) - blep(q, dt) + (1 - 2 * d); }
    case 'triangle': return 1 - 4 * Math.abs(((ph + 0.25) % 1) - 0.5);
    case 'chip': return ph < (duty ?? 0.5) ? 1 : -1;
    default: return Math.sin(TAU * ph);
  }
}

/** ADSR gain curve: `hold` seconds of key-down followed by the release. [attack s, decay s, sustain 0…1, release s] */
export function envelope(sr, hold, [a, d, s, rel]) {
  const nA = Math.max(1, Math.round(a * sr)), nH = Math.max(1, Math.round(hold * sr)), nR = Math.max(8, Math.round(rel * sr));
  const e = new Float32Array(nH + nR), kd = Math.exp(-4.6 / (Math.max(d, 1e-4) * sr));
  let v = 0;
  for (let i = 0; i < nH; i++) { if (i < nA) v = (i + 1) / nA; else v = s + (v - s) * kd; e[i] = v; }
  for (let i = 0; i < nR; i++) { const x = 1 - (i + 1) / nR; e[nH + i] = v * x * x; }
  return e;
}

/** Zavalishin (TPT) state-variable filter over a buffer, in place. type: lowpass | highpass | bandpass */
export function svf(x, sr, type, fc, q = 0.707) {
  const g = Math.tan(Math.PI * clamp(fc, 10, sr * 0.49) / sr), k = 1 / q, a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
  let c1 = 0, c2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v3 = x[i] - c2, v1 = a1 * c1 + a2 * v3, v2 = c2 + a2 * c1 + a3 * v3; c1 = 2 * v1 - c1; c2 = 2 * v2 - c2;
    x[i] = type === 'lowpass' ? v2 : type === 'bandpass' ? v1 : x[i] - k * v1 - v2;
  }
  return x;
}

// ───────────────────────────────────────────────────── instruments ──
// sub: oscillators → filter (cutoff in Hz, or × the note frequency when track) → amp envelope
// fm: phase modulation, carrier × ratio, modulators with decaying index.  ks: Karplus–Strong string.  add: partials.
export const INSTRUMENTS = {
  sine:     { about: 'pure sine', kind: 'sub', osc: [{ wave: 'sine' }], adsr: [0.005, 0.05, 1, 0.05] },
  triangle: { about: 'triangle wave', kind: 'sub', osc: [{ wave: 'triangle' }], adsr: [0.005, 0.05, 1, 0.05] },
  square:   { about: 'square wave', kind: 'sub', osc: [{ wave: 'square' }], adsr: [0.005, 0.05, 1, 0.05], gain: 0.6 },
  saw:      { about: 'sawtooth wave', kind: 'sub', osc: [{ wave: 'saw' }], adsr: [0.005, 0.05, 1, 0.05], gain: 0.6 },
  chip:     { about: '8-bit console pulse (25 % duty, aliased on purpose)', kind: 'sub', osc: [{ wave: 'chip', duty: 0.25 }], adsr: [0.001, 0.08, 0.6, 0.03], gain: 0.5 },
  piano:    { about: 'electric piano (FM tine)', kind: 'fm', ratio: 1, mods: [{ ratio: 1, index: 1.6, decay: 0.9, floor: 0.15 }, { ratio: 14, index: 0.55, decay: 0.12, floor: 0 }], adsr: [0.002, 1.8, 0.12, 0.25] },
  bell:     { about: 'FM bell, long ring', kind: 'fm', ratio: 1, mods: [{ ratio: 3.5, index: 4.2, decay: 2.2, floor: 0.05 }], adsr: [0.001, 3.2, 0, 1.2], ring: 2.5 },
  glass:    { about: 'glassy FM chime', kind: 'fm', ratio: 1, mods: [{ ratio: 5.07, index: 2.2, decay: 0.7, floor: 0.02 }], adsr: [0.001, 1.6, 0, 0.8], ring: 1.2 },
  marimba:  { about: 'wooden mallet (FM)', kind: 'fm', ratio: 1, mods: [{ ratio: 4, index: 2.4, decay: 0.05, floor: 0 }], adsr: [0.001, 0.38, 0, 0.2], ring: 0.3 },
  organ:    { about: 'drawbar organ (additive)', kind: 'add', partials: [[0.5, 0.5], [1, 1], [1.5, 0.45], [2, 0.6], [3, 0.3], [4, 0.25], [6, 0.12], [8, 0.1]], adsr: [0.008, 0.01, 1, 0.06], gain: 0.45 },
  pluck:    { about: 'plucked string (Karplus–Strong)', kind: 'ks', bright: 0.75, sustain: 0.996, adsr: [0.001, 0, 1, 0.25] },
  guitar:   { about: 'nylon guitar (darker Karplus–Strong)', kind: 'ks', bright: 0.45, sustain: 0.997, adsr: [0.001, 0, 1, 0.35] },
  harp:     { about: 'bright harp, long decay', kind: 'ks', bright: 0.95, sustain: 0.9985, adsr: [0.001, 0, 1, 0.9], ring: 1.5 },
  bass:     { about: 'round synth bass', kind: 'sub', osc: [{ wave: 'saw' }, { wave: 'sine', semi: -12, gain: 0.9 }], filter: { type: 'lowpass', cutoff: 5, track: true, q: 1.1, env: 2.2, adsr: [0.002, 0.18, 0.15, 0.1] }, adsr: [0.003, 0.25, 0.75, 0.08], gain: 0.7 },
  acid:     { about: 'squelchy resonant saw bass', kind: 'sub', osc: [{ wave: 'saw' }], filter: { type: 'lowpass', cutoff: 2.2, track: true, q: 7, env: 3.4, adsr: [0.002, 0.16, 0.05, 0.08] }, adsr: [0.002, 0.2, 0.7, 0.05], gain: 0.5 },
  pad:      { about: 'slow detuned saw pad', kind: 'sub', osc: [{ wave: 'saw', cents: -9 }, { wave: 'saw', cents: 8 }, { wave: 'saw', semi: 12, cents: 3, gain: 0.35 }], free: true, filter: { type: 'lowpass', cutoff: 3.5, track: true, q: 0.8, env: 1.2, adsr: [0.6, 0.8, 0.7, 0.9] }, adsr: [0.45, 0.4, 0.85, 0.9], gain: 0.35 },
  strings:  { about: 'string section with vibrato', kind: 'sub', osc: [{ wave: 'saw', cents: -6 }, { wave: 'saw', cents: 7 }], free: true, vibrato: { rate: 5.2, cents: 9, delay: 0.25 }, filter: { type: 'lowpass', cutoff: 6, track: true, q: 0.7, env: 0.6, adsr: [0.2, 0.5, 0.8, 0.4] }, adsr: [0.16, 0.3, 0.9, 0.35], gain: 0.4 },
  brass:    { about: 'synth brass', kind: 'sub', osc: [{ wave: 'saw' }, { wave: 'saw', cents: 5, gain: 0.6 }], filter: { type: 'lowpass', cutoff: 1.6, track: true, q: 1.0, env: 2.6, adsr: [0.06, 0.25, 0.55, 0.15] }, adsr: [0.04, 0.15, 0.85, 0.14], gain: 0.5 },
  lead:     { about: 'mono lead (pulse + saw, vibrato)', kind: 'sub', osc: [{ wave: 'pulse', duty: 0.35 }, { wave: 'saw', cents: 6, gain: 0.5 }], vibrato: { rate: 5.8, cents: 14, delay: 0.18 }, filter: { type: 'lowpass', cutoff: 7, track: true, q: 1.4, env: 1, adsr: [0.005, 0.3, 0.5, 0.1] }, adsr: [0.006, 0.12, 0.8, 0.1], gain: 0.45 },
  flute:    { about: 'breathy flute', kind: 'sub', osc: [{ wave: 'sine' }, { wave: 'triangle', semi: 12, gain: 0.12 }], noise: 0.05, vibrato: { rate: 4.8, cents: 10, delay: 0.3 }, filter: { type: 'lowpass', cutoff: 4, track: true, q: 0.7, env: 0, adsr: [0.05, 0.1, 1, 0.1] }, adsr: [0.07, 0.1, 0.9, 0.12] },
  kalimba:  { about: 'thumb piano', kind: 'add', partials: [[1, 1, 2.2], [2.76, 0.18, 9], [5.4, 0.1, 16], [8.93, 0.05, 28]], adsr: [0.001, 0.01, 1, 0.3], ring: 1.2 },
};
export const INSTRUMENT_NAMES = Object.keys(INSTRUMENTS);

/**
 * Render one note. hold = seconds the key is down (the release rings after it). → Float32Array (mono, peak ≈ vel).
 * o: per-call overrides {attack, decay, sustain, release, cutoff (Hz), resonance, vibratoCents, vibratoRate}
 */
export function renderNote(inst, hz, hold, vel, sr, rnd, o = {}) {
  const p = typeof inst === 'string' ? INSTRUMENTS[inst] : inst;
  const adsr = [o.attack ?? p.adsr[0], o.decay ?? p.adsr[1], o.sustain ?? p.adsr[2], o.release ?? p.adsr[3]];
  const h = hold;
  const env = envelope(sr, h, adsr), n = env.length, out = new Float32Array(n), g = (p.gain ?? 1) * vel;
  const vib = o.vibratoCents !== undefined || p.vibrato ? { rate: o.vibratoRate ?? p.vibrato?.rate ?? 5.5, cents: o.vibratoCents ?? p.vibrato?.cents ?? 0, delay: p.vibrato?.delay ?? 0.15 } : null;
  const vibAt = (i) => { if (!vib || !vib.cents) return 1; const t = i / sr; if (t < vib.delay) return 1; return 2 ** (vib.cents * Math.min(1, (t - vib.delay) / 0.25) * Math.sin(TAU * vib.rate * t) / 1200); };
  if (p.kind === 'sub') {
    const oscs = p.osc.map((q) => ({ wave: q.wave, dt: hz * 2 ** ((q.semi || 0) / 12 + (q.cents || 0) / 1200) / sr, g: q.gain ?? 1, ph: p.free ? rnd() : 0, duty: q.duty }));
    const norm = 1 / oscs.reduce((s, q) => s + q.g, 0), f = p.filter || (o.cutoff ? { type: 'lowpass', cutoff: o.cutoff, q: 0.707, env: 0 } : null);
    const fenv = f && f.env ? envelope(sr, h, f.adsr || adsr) : null, base = f ? (o.cutoff ?? (f.track ? f.cutoff * hz : f.cutoff)) : 0, k = f ? 1 / (o.resonance ?? f.q) : 0;
    let c1 = 0, c2 = 0, a1 = 0, a2 = 0, a3 = 0, fm = 1;
    for (let i = 0; i < n; i++) {
      if (vib && (i & 15) === 0) fm = vibAt(i);
      let s = 0;
      for (const q of oscs) { const dt = q.dt * fm; if (dt < 0.5) s += q.g * oscS(q.wave, q.ph, dt, q.duty); q.ph += dt; if (q.ph >= 1) q.ph -= 1; }
      s *= norm; if (p.noise) s += p.noise * (rnd() * 2 - 1);
      if (f) {
        if ((i & 15) === 0) { const fc = clamp(base * (fenv ? 2 ** (f.env * fenv[i]) : 1), 20, sr * 0.45), gg = Math.tan(Math.PI * fc / sr); a1 = 1 / (1 + gg * (gg + k)); a2 = gg * a1; a3 = gg * a2; }
        const v3 = s - c2, v1 = a1 * c1 + a2 * v3, v2 = c2 + a2 * c1 + a3 * v3; c1 = 2 * v1 - c1; c2 = 2 * v2 - c2;
        s = f.type === 'bandpass' ? v1 : f.type === 'highpass' ? s - k * v1 - v2 : v2;
      }
      out[i] = s * env[i] * g;
    }
  } else if (p.kind === 'fm') {
    const cdt = hz * p.ratio / sr, mods = p.mods.map((m) => ({ dt: hz * m.ratio / sr, ph: 0, idx: m.index, kd: Math.exp(-1 / (Math.max(m.decay, 1e-3) * sr)), lv: 1, floor: m.floor ?? 0, ok: hz * m.ratio < sr * 0.45 }));
    let cph = 0, fm = 1;
    for (let i = 0; i < n; i++) {
      if (vib && (i & 15) === 0) fm = vibAt(i);
      let pm = 0;
      for (const m of mods) { if (m.ok) pm += m.idx * (m.floor + (1 - m.floor) * m.lv) * Math.sin(TAU * m.ph); m.lv *= m.kd; m.ph += m.dt * fm; if (m.ph >= 1) m.ph -= 1; }
      out[i] = Math.sin(TAU * cph + pm) * env[i] * g; cph += cdt * fm; if (cph >= 1) cph -= 1;
    }
  } else if (p.kind === 'add') {
    const ps = p.partials.filter(([ratio]) => hz * ratio < sr * 0.45).map(([ratio, amp, dec]) => ({ w: TAU * hz * ratio / sr, amp, kd: dec ? Math.exp(-dec / sr) : 1, lv: 1 }));
    const norm = 1 / Math.max(1e-9, ps.reduce((s, q) => s + q.amp, 0));
    let ph = 0, fm = 1;
    for (let i = 0; i < n; i++) {
      if (vib && (i & 15) === 0) fm = vibAt(i);
      let s = 0; for (const q of ps) { s += q.amp * q.lv * Math.sin(q.w * ph); q.lv *= q.kd; }
      out[i] = s * norm * env[i] * g; ph += fm;
    }
  } else { // Karplus–Strong: a noise burst circulating in a damped delay line
    const period = sr / hz - 0.5, N = Math.max(2, Math.floor(period)), frac = period - N, line = new Float32Array(N + 2), bright = clamp(o.cutoff ? o.cutoff / 8000 : p.bright, 0.05, 1);
    let lp = 0; for (let i = 0; i < N + 2; i++) { const w = rnd() * 2 - 1; lp += bright * (w - lp); line[i] = lp; }
    let mean = 0; for (let i = 0; i < N + 2; i++) mean += line[i]; mean /= N + 2; let pk = 0; for (let i = 0; i < N + 2; i++) { line[i] -= mean; pk = Math.max(pk, Math.abs(line[i])); }
    for (let i = 0; i < N + 2; i++) line[i] /= pk || 1;
    const fb = p.sustain ** (440 / Math.max(hz, 55)) ** 0.35, L = N + 1; let w = 0, prev = 0;
    for (let i = 0; i < n; i++) {
      const r0 = line[w], r1 = line[(w + 1) % L], y = r1 + frac * (r0 - r1), f = fb * 0.5 * (y + prev); prev = y;
      line[w] = f; w = (w + 1) % L; out[i] = y * env[i] * g;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────── drums ──
export const DRUM_VOICES = ['kick', 'snare', 'hat', 'openhat', 'clap', 'rim', 'lowtom', 'tom', 'hitom', 'cowbell', 'crash', 'ride', 'shaker'];
export const DRUM_KITS = ['808', 'rock', 'chip'];
const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800];
function noise(n, rnd) { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = rnd() * 2 - 1; return x; }
function metal(n, sr, scale = 1) { const x = new Float32Array(n); for (const f of METAL) { const dt = f * scale / sr; let ph = 0; for (let i = 0; i < n; i++) { x[i] += ph < 0.5 ? 1 / 6 : -1 / 6; ph += dt; if (ph >= 1) ph -= 1; } } return x; }
function decay(x, sr, tau, attack = 0.0005) { const nA = Math.max(1, Math.round(attack * sr)); for (let i = 0; i < x.length; i++) x[i] *= Math.exp(-i / (tau * sr)) * (i < nA ? i / nA : 1); return x; }
function sweep(n, sr, f0, f1, tp, wave = 'sine') { const x = new Float32Array(n); let ph = 0; for (let i = 0; i < n; i++) { const f = f1 + (f0 - f1) * Math.exp(-i / (tp * sr)); x[i] = wave === 'sine' ? Math.sin(TAU * ph) : ph % 1 < 0.5 ? 1 : -1; ph += f / sr; } return x; }
function addTo(a, b, g = 1) { for (let i = 0; i < Math.min(a.length, b.length); i++) a[i] += g * b[i]; return a; }
/** one drum hit → Float32Array (mono, peak ≤ ~1) */
export function drumHit(kit, voice, sr, rnd) {
  const N = (s) => Math.round(s * sr), chip = kit === 'chip', rock = kit === 'rock';
  const crush = (x) => { if (!chip) return x; const hold = Math.max(1, Math.round(sr / 11025)); for (let i = 0; i < x.length; i++) x[i] = Math.round(x[i - (i % hold)] * 7) / 7; return x; };
  switch (voice) {
    case 'kick': {
      if (chip) return crush(decay(sweep(N(0.22), sr, 220, 40, 0.035, 'square'), sr, 0.06));
      const x = decay(sweep(N(rock ? 0.3 : 0.7), sr, rock ? 190 : 165, rock ? 58 : 47, rock ? 0.022 : 0.035), sr, rock ? 0.085 : 0.2);
      addTo(x, decay(svf(noise(N(0.02), rnd), sr, 'lowpass', rock ? 4500 : 2500), sr, 0.004), rock ? 0.5 : 0.25);
      for (let i = 0; i < x.length; i++) x[i] = Math.tanh(1.4 * x[i]) / Math.tanh(1.4);
      return x;
    }
    case 'snare': {
      const x = decay(svf(noise(N(0.35), rnd), sr, 'highpass', rock ? 1100 : 1800, 0.8), sr, chip ? 0.05 : rock ? 0.085 : 0.075);
      if (chip) return crush(x);
      addTo(x, decay(sweep(N(0.2), sr, 330, 185, 0.012), sr, 0.045), 0.75); addTo(x, decay(sweep(N(0.2), sr, 510, 330, 0.01), sr, 0.03), 0.35);
      return scaleTo(x, 0.95);
    }
    case 'hat': case 'openhat': {
      const open = voice === 'openhat', n = N(open ? 0.7 : 0.12), src = kit === '808' ? addTo(metal(n, sr, 1.55), noise(n, rnd), 0.25) : noise(n, rnd);
      return crush(scaleTo(decay(svf(src, sr, 'highpass', chip ? 5000 : 7200, 1.2), sr, open ? 0.14 : 0.022), 0.7));
    }
    case 'clap': {
      const n = N(0.4), x = new Float32Array(n), src = svf(noise(n, rnd), sr, 'bandpass', 1150, 1.6);
      for (const [at, tau, g] of [[0, 0.004, 0.8], [0.011, 0.004, 0.9], [0.022, 0.004, 1], [0.034, 0.07, 0.9]]) { const o = N(at); for (let i = o; i < n; i++) x[i] += g * src[i] * Math.exp(-(i - o) / (tau * sr)); }
      return crush(scaleTo(x, 0.9));
    }
    case 'rim': { const x = decay(sweep(N(0.06), sr, 1750, 1700, 1), sr, 0.006); addTo(x, decay(sweep(N(0.06), sr, 480, 440, 1), sr, 0.008), 0.6); return crush(scaleTo(x, 0.8)); }
    case 'lowtom': case 'tom': case 'hitom': { const f = voice === 'lowtom' ? 95 : voice === 'tom' ? 140 : 200; return crush(decay(sweep(N(0.55), sr, f * 1.7, f, 0.04, chip ? 'square' : 'sine'), sr, rock ? 0.1 : 0.15)); }
    case 'cowbell': { const n = N(0.5), x = new Float32Array(n); for (const f of [540, 800]) { const dt = f / sr; let ph = 0; for (let i = 0; i < n; i++) { x[i] += ph < 0.5 ? 0.5 : -0.5; ph += dt; if (ph >= 1) ph -= 1; } } svf(x, sr, 'bandpass', 2640 / 3, 1.2); for (let i = 0; i < n; i++) x[i] *= 0.7 * Math.exp(-i / (0.012 * sr)) + 0.3 * Math.exp(-i / (0.11 * sr)); return crush(scaleTo(x, 0.8)); }
    case 'crash': case 'ride': { const ride = voice === 'ride', n = N(ride ? 0.9 : 1.8), x = addTo(metal(n, sr, ride ? 2.9 : 2.1), noise(n, rnd), ride ? 0.25 : 0.8); svf(x, sr, 'highpass', ride ? 5200 : 3800, 0.9); return crush(scaleTo(decay(x, sr, ride ? 0.22 : 0.45, 0.001), 0.75)); }
    case 'shaker': return crush(scaleTo(decay(svf(noise(N(0.12), rnd), sr, 'bandpass', 6200, 1.4), sr, 0.03, 0.008), 0.6));
    default: throw new Error(`unknown drum voice "${voice}" — one of ${DRUM_VOICES.join(' | ')}`);
  }
}
function scaleTo(x, peak) { let p = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; } if (p > 0) { const g = peak / p; for (let i = 0; i < x.length; i++) x[i] *= g; } return x; }
export const DRUM_PRESETS = {
  rock:   { kick: 'x...|..x.|x...|....', snare: '....|x...|....|x...', hat: 'x.x.|x.x.|x.x.|x.x.' },
  house:  { kick: 'x...|x...|x...|x...', clap: '....|x...|....|x...', hat: '..x.|..x.|..x.|..x.', openhat: '....|....|....|..x.' },
  hiphop: { kick: 'x...|...x|..x.|....', snare: '....|x...|....|x...', hat: 'x.x.|x.x.|x.xx|x.x.' },
  dnb:    { kick: 'x...|....|..x.|....', snare: '....|x...|....|x...', hat: 'x.x.|x.x.|x.x.|x.x.', shaker: '.x.x|.x.x|.x.x|.x.x' },
  techno: { kick: 'x...|x...|x...|x...', hat: '..x.|..x.|..x.|..x.', rim: '...x|....|.x..|....', clap: '....|x...|....|x...' },
  bossa:  { kick: 'x..x|x..x|x..x|x..x', rim: 'x..x|..x.|..x.|.x..', hat: 'xxxx|xxxx|xxxx|xxxx' },
  funk:   { kick: 'x..x|..x.|.x..|..x.', snare: '....|x..o|.o..|x..o', hat: 'x.x.|x.x.|x.x.|x.xx', openhat: '....|....|....|...x' },
  reggae: { kick: '....|....|x...|....', rim: '....|....|x...|....', hat: 'x.x.|x.x.|x.x.|x.x.' },
  waltz:  { kick: 'x...|....|....', hat: '....|x...|x...', steps: 12 },
};

// ─────────────────────────────────────────────────────────── vowels ──
// formant centre frequencies (Hz), levels (dB) and bandwidths (Hz) — the classic Csound / IRCAM table
const F = (f, a, b) => ({ f, a, b });
export const FORMANTS = {
  bass:    { a: F([600, 1040, 2250, 2450, 2750], [0, -7, -9, -9, -20], [60, 70, 110, 120, 130]), e: F([400, 1620, 2400, 2800, 3100], [0, -12, -9, -12, -18], [40, 80, 100, 120, 120]), i: F([250, 1750, 2600, 3050, 3340], [0, -30, -16, -22, -28], [60, 90, 100, 120, 120]), o: F([400, 750, 2400, 2600, 2900], [0, -11, -21, -20, -40], [40, 80, 100, 120, 120]), u: F([350, 600, 2400, 2675, 2950], [0, -20, -32, -28, -36], [40, 80, 100, 120, 120]) },
  tenor:   { a: F([650, 1080, 2650, 2900, 3250], [0, -6, -7, -8, -22], [80, 90, 120, 130, 140]), e: F([400, 1700, 2600, 3200, 3580], [0, -14, -12, -14, -20], [70, 80, 100, 120, 120]), i: F([290, 1870, 2800, 3250, 3540], [0, -15, -18, -20, -30], [40, 90, 100, 120, 120]), o: F([400, 800, 2600, 2800, 3000], [0, -10, -12, -12, -26], [40, 80, 100, 120, 120]), u: F([350, 600, 2700, 2900, 3300], [0, -20, -17, -14, -26], [40, 60, 100, 120, 120]) },
  alto:    { a: F([800, 1150, 2800, 3500, 4950], [0, -4, -20, -36, -60], [80, 90, 120, 130, 140]), e: F([400, 1600, 2700, 3300, 4950], [0, -24, -30, -35, -60], [60, 80, 120, 150, 200]), i: F([350, 1700, 2700, 3700, 4950], [0, -20, -30, -36, -60], [50, 100, 120, 150, 200]), o: F([450, 800, 2830, 3500, 4950], [0, -9, -16, -28, -55], [70, 80, 100, 130, 135]), u: F([325, 700, 2530, 3500, 4950], [0, -12, -30, -40, -64], [50, 60, 170, 180, 200]) },
  soprano: { a: F([800, 1150, 2900, 3900, 4950], [0, -6, -32, -20, -50], [80, 90, 120, 130, 140]), e: F([350, 2000, 2800, 3600, 4950], [0, -20, -15, -40, -56], [60, 100, 120, 150, 200]), i: F([270, 2140, 2950, 3900, 4950], [0, -12, -26, -26, -44], [60, 90, 100, 120, 120]), o: F([450, 800, 2830, 3800, 4950], [0, -11, -22, -22, -50], [70, 80, 100, 130, 135]), u: F([325, 700, 2700, 3800, 4950], [0, -16, -35, -40, -60], [50, 60, 170, 180, 200]) },
};
/**
 * Sung vowels. segs: [{t, len (seconds), hz, vowel}] (hz null = rest). The glottal source is a band-limited saw
 * with vibrato and a little jitter; five parallel resonators are swept between vowel targets.
 */
export function singVowels(segs, total, voice, sr, rnd, { vibratoCents = 18, vibratoRate = 5.4, glide = 0.06, breath = 0.03 } = {}) {
  const n = Math.round(total * sr), out = new Float32Array(n), tab = FORMANTS[voice], B = 32;
  const cur = { f: [...tab.a.f], a: tab.a.a.map((d) => 10 ** (d / 20)), b: [...tab.a.b] }, st = Array.from({ length: 5 }, () => [0, 0, 0, 0]), co = Array.from({ length: 5 }, () => [0, 0, 0]);
  let ph = 0, hz = 0, amp = 0, seg = 0, drift = 0;
  const kg = 1 - Math.exp(-B / (glide * sr)), ka = 1 - Math.exp(-B / (0.03 * sr));
  for (let i0 = 0; i0 < n; i0 += B) {
    const t = i0 / sr;
    while (seg < segs.length - 1 && t >= segs[seg + 1].t) seg++;
    const s = segs[seg], on = s && s.hz && t >= s.t && t < s.t + s.len;
    if (on) { const tg = tab[s.vowel]; for (let k = 0; k < 5; k++) { cur.f[k] += kg * (tg.f[k] - cur.f[k]); cur.a[k] += kg * (10 ** (tg.a[k] / 20) - cur.a[k]); cur.b[k] += kg * (tg.b[k] - cur.b[k]); } hz = hz ? hz * (s.hz / hz) ** kg : s.hz; }
    amp += ka * ((on ? 1 : 0) - amp);
    drift += 0.2 * ((rnd() - 0.5) * 0.012 - drift);
    for (let k = 0; k < 5; k++) { // RBJ band-pass, 0 dB peak
      const w0 = TAU * Math.min(cur.f[k], sr * 0.45) / sr, alpha = Math.sin(w0) / (2 * (cur.f[k] / cur.b[k])), a0 = 1 + alpha;
      co[k][0] = alpha / a0 * cur.a[k]; co[k][1] = -2 * Math.cos(w0) / a0; co[k][2] = (1 - alpha) / a0;
    }
    const end = Math.min(n, i0 + B);
    for (let i = i0; i < end; i++) {
      const f = hz * 2 ** (vibratoCents * Math.sin(TAU * vibratoRate * i / sr) / 1200) * (1 + drift), dt = f / sr;
      let x = hz ? 2 * ph - 1 - blep(ph, dt) : 0; ph += dt; if (ph >= 1) ph -= 1;
      x += breath * (rnd() * 2 - 1);
      let y = 0;
      for (let k = 0; k < 5; k++) { const c = co[k], z = st[k], v = c[0] * (x - z[1]) - c[1] * z[2] - c[2] * z[3]; z[1] = z[0]; z[0] = x; z[3] = z[2]; z[2] = v; y += v; }
      out[i] = y * amp;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────── effects ──
/** Freeverb (Schroeder–Moorer: 8 damped combs + 4 all-passes per side). in: 1–2 channels → stereo [L, R] wet signal only */
export function freeverb(chs, sr, { room = 0.6, damp = 0.5, width = 1, tail = 0 }) {
  const n = chs[0].length + Math.round(tail * sr), k = sr / 44100, fb = 0.7 + 0.28 * clamp(room, 0, 1), d1 = 0.4 * clamp(damp, 0, 1), d2 = 1 - d1;
  const mk = (len) => ({ buf: new Float32Array(Math.max(2, Math.round(len * k))), i: 0, lp: 0 });
  const sides = [0, 23].map((spread) => ({ combs: [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617].map((l) => mk(l + spread)), aps: [556, 441, 341, 225].map((l) => mk(l + spread)) }));
  const L = new Float32Array(n), R = new Float32Array(n), a = chs[0], b = chs[1] || chs[0], m = a.length;
  for (let i = 0; i < n; i++) {
    const x = i < m ? (a[i] + b[i]) * 0.015 : 0;
    for (let s = 0; s < 2; s++) {
      let y = 0;
      for (const c of sides[s].combs) { const o = c.buf[c.i]; c.lp = o * d2 + c.lp * d1; c.buf[c.i] = x + c.lp * fb; if (++c.i >= c.buf.length) c.i = 0; y += o; }
      for (const c of sides[s].aps) { const o = c.buf[c.i]; c.buf[c.i] = y + o * 0.5; if (++c.i >= c.buf.length) c.i = 0; y = o - y; }
      (s ? R : L)[i] = y;
    }
  }
  const w1 = 3 * (0.5 + width / 2), w2 = 3 * (0.5 - width / 2);
  for (let i = 0; i < n; i++) { const l = L[i], rr = R[i]; L[i] = l * w1 + rr * w2; R[i] = rr * w1 + l * w2; }
  return [L, R];
}
/** feedback delay; pingpong bounces the echoes left/right. → channels (stereo when pingpong) with `tail` extra seconds, wet only */
export function echo(chs, sr, { time = 0.3, feedback = 0.4, pingpong = false, damp = 6000, tail = 0 }) {
  const D = Math.max(1, Math.round(time * sr)), n = chs[0].length + Math.round(tail * sr), kc = 1 - Math.exp(-TAU * clamp(damp, 100, sr * 0.45) / sr);
  if (pingpong) {
    const a = chs[0], b = chs[1] || chs[0], L = new Float32Array(n), R = new Float32Array(n), bl = new Float32Array(D), br = new Float32Array(D); let w = 0, l1 = 0, l2 = 0;
    for (let i = 0; i < n; i++) { const x = i < a.length ? 0.5 * (a[i] + b[i]) : 0, ol = bl[w], or = br[w]; l1 += kc * (or - l1); l2 += kc * (ol - l2); bl[w] = x + l1 * feedback; br[w] = l2; L[i] = ol; R[i] = or; if (++w >= D) w = 0; }
    return [L, R];
  }
  return chs.map((c) => { const y = new Float32Array(n), buf = new Float32Array(D); let w = 0, lp = 0; for (let i = 0; i < n; i++) { const o = buf[w]; lp += kc * (o - lp); buf[w] = (i < c.length ? c[i] : 0) + lp * feedback; y[i] = o; if (++w >= D) w = 0; } return y; });
}
export const MOD_MODES = ['chorus', 'flanger', 'phaser', 'tremolo', 'vibrato', 'autopan', 'ring'];
/** modulation effects → processed channels (already mixed with the dry signal by `mix`) */
export function modulate(chs, sr, { mode, rate, depth, mix, feedback = 0 }) {
  const n = chs[0].length, stereo = mode === 'autopan' || ((mode === 'chorus' || mode === 'flanger' || mode === 'phaser') && chs.length === 2);
  const src = mode === 'autopan' && chs.length === 1 ? [chs[0], chs[0]] : chs;
  return src.map((x, ci) => {
    const y = new Float32Array(n), ph0 = stereo ? ci * 0.25 : 0, lfo = (i, off = 0) => Math.sin(TAU * (rate * i / sr + ph0 + off));
    if (mode === 'tremolo') { for (let i = 0; i < n; i++) y[i] = x[i] * (1 - depth * 0.5 * (1 + lfo(i))); return y; }
    if (mode === 'autopan') { for (let i = 0; i < n; i++) { const p = 0.5 + 0.5 * depth * Math.sin(TAU * rate * i / sr); y[i] = x[i] * Math.SQRT2 * Math.cos((ci ? 1 - p : p) * Math.PI / 2); } return y; }
    if (mode === 'ring') { for (let i = 0; i < n; i++) y[i] = x[i] * ((1 - mix) + mix * Math.sin(TAU * rate * i / sr)); return y; }
    if (mode === 'phaser') {
      const z = new Float32Array(6); let fbk = 0;
      for (let i = 0; i < n; i++) {
        const fc = 300 * 2 ** (depth * 3.4 * (0.5 + 0.5 * lfo(i))), t = Math.tan(Math.PI * Math.min(fc, sr * 0.45) / sr), a = (t - 1) / (t + 1);
        let s = x[i] + fbk * feedback;
        for (let k = 0; k < 6; k++) { const o = a * s + z[k]; z[k] = s - a * o; s = o; }
        fbk = s; y[i] = x[i] * (1 - mix * 0.5) + s * mix * 0.5;
      }
      return y;
    }
    const base = (mode === 'flanger' ? 0.0025 : mode === 'vibrato' ? 0.006 : 0.018) * sr, swing = (mode === 'flanger' ? 0.002 : mode === 'vibrato' ? 0.004 : 0.006) * depth * sr;
    const voices = mode === 'chorus' ? [0, 1 / 3, 2 / 3] : [0], D = Math.ceil(base + swing) + 4, buf = new Float32Array(D), wet = mode === 'vibrato' ? 1 : mix; let w = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (const off of voices) { const d = base + swing * lfo(i, off); let rp = w - d; while (rp < 0) rp += D; const i0 = Math.floor(rp), fr = rp - i0; s += buf[i0 % D] * (1 - fr) + buf[(i0 + 1) % D] * fr; }
      s /= voices.length; buf[w] = x[i] + s * feedback; if (++w >= D) w = 0;
      y[i] = x[i] * (1 - wet) + s * wet;
    }
    return y;
  });
}
export const DRIVE_MODES = ['overdrive', 'tube', 'fuzz', 'fold', 'bitcrush'];
/** waveshaping; drive is linear gain into the shaper. bits / hold apply to bitcrush. */
export function shape(x, { mode, drive, bits = 8, hold = 1 }) {
  const y = new Float32Array(x.length);
  if (mode === 'bitcrush') { const q = 2 ** (bits - 1); let h = 0; for (let i = 0; i < x.length; i++) { if (i % hold === 0) h = Math.round(clamp(x[i] * drive, -1, 1) * q) / q; y[i] = h; } return y; }
  for (let i = 0; i < x.length; i++) {
    const v = x[i] * drive;
    y[i] = mode === 'fuzz' ? clamp(v, -1, 1) : mode === 'fold' ? Math.sin(v * Math.PI / 2) : mode === 'tube' ? (v >= 0 ? Math.tanh(v) : Math.tanh(v * 0.6) / 0.6 * 0.85) : Math.tanh(v);
  }
  return y;
}
/** feed-forward compressor, channels linked. → {chs, maxReduction (dB), meanReduction (dB)} before make-up gain */
export function compress(chs, sr, { threshold, ratio, attack, release, knee, lookahead = 0 }) {
  const n = chs[0].length, ka = Math.exp(-1 / (Math.max(attack, 1e-4) * sr)), kr = Math.exp(-1 / (Math.max(release, 1e-3) * sr)), la = Math.round(lookahead * sr), out = chs.map(() => new Float32Array(n));
  let env = 0, maxR = 0, sumR = 0;
  for (let i = 0; i < n; i++) {
    let pk = 0; const j = Math.min(n - 1, i + la); for (const c of chs) { const v = Math.abs(c[j]); if (v > pk) pk = v; }
    const lv = pk > 1e-9 ? 20 * Math.log10(pk) : -180, over = lv - threshold;
    let gr = 0; // gain reduction wanted, dB (≥ 0)
    if (knee > 0 && Math.abs(over) < knee / 2) gr = (1 - 1 / ratio) * (over + knee / 2) ** 2 / (2 * knee); else if (over > 0) gr = (1 - 1 / ratio) * over;
    env = gr > env ? ka * env + (1 - ka) * gr : kr * env + (1 - kr) * gr;
    if (la && gr > env) env = gr; // with look-ahead the gain is already down when the peak arrives
    if (env > maxR) maxR = env; sumR += env;
    const g = 10 ** (-env / 20); for (let c = 0; c < chs.length; c++) out[c][i] = chs[c][i] * g;
  }
  return { chs: out, maxReduction: maxR, meanReduction: sumR / n };
}

// ───────────────────────────────────────────────────────── textures ──
export const TEXTURES = ['rain', 'wind', 'ocean', 'fire', 'stream', 'crickets', 'vinyl', 'drone'];
/** smooth random walk in [0,1] with roughly `period` seconds between turns */
function wander(n, sr, period, rnd) { const y = new Float32Array(n), step = Math.max(1, Math.round(period * sr)); let a = rnd(), b = rnd(); for (let i = 0; i < n; i++) { const k = i % step; if (k === 0 && i) { a = b; b = rnd(); } const t = k / step; y[i] = a + (b - a) * (t * t * (3 - 2 * t)); } return y; }
function pinkNoise(n, rnd) { const x = new Float32Array(n); let b0 = 0, b1 = 0, b2 = 0; for (let i = 0; i < n; i++) { const w = rnd() * 2 - 1; b0 = 0.99765 * b0 + w * 0.0990460; b1 = 0.96300 * b1 + w * 0.2965164; b2 = 0.57000 * b2 + w * 1.0526913; x[i] = (b0 + b1 + b2 + w * 0.1848) * 0.25; } return x; }
function brownNoise(n, rnd) { const x = new Float32Array(n); let a = 0; for (let i = 0; i < n; i++) { a = 0.998 * a + (rnd() * 2 - 1) * 0.04; x[i] = a; } return x; }
/** time-varying one-pole low-pass in place (cut = Float32Array of Hz) */
function sweepLp(x, sr, cut) { let y = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const k = 1 - Math.exp(-TAU * cut[i] / sr); y += k * (x[i] - y); y2 += k * (y - y2); x[i] = y2; } return x; }
/** one channel of an ambient texture, peak-normalised by the caller. `o.root` (Hz) is used by drone. */
export function texture(type, n, sr, seed, o = {}) {
  const rnd = prng(seed), dens = o.intensity ?? 0.5;
  if (type === 'rain') {
    const x = svf(pinkNoise(n, rnd), sr, 'highpass', 900, 0.7); for (let i = 0; i < n; i++) x[i] *= 0.35 + 0.3 * dens;
    const drops = Math.round(n / sr * (20 + 380 * dens));
    for (let d = 0; d < drops; d++) { const at = Math.floor(rnd() * n), f = 1800 + rnd() * 5500, len = Math.round((0.002 + rnd() * 0.012) * sr), g = 0.15 + rnd() * 0.6; for (let i = 0; i < len && at + i < n; i++) x[at + i] += g * Math.sin(TAU * f * i / sr * (1 + i / len * 0.4)) * Math.exp(-i / (len * 0.3)); }
    return x;
  }
  if (type === 'wind') {
    const x = pinkNoise(n, rnd), gust = wander(n, sr, 2.2, rnd), slow = wander(n, sr, 7, rnd), cut = new Float32Array(n);
    for (let i = 0; i < n; i++) cut[i] = 180 + (300 + 1700 * dens) * gust[i] * (0.4 + 0.6 * slow[i]);
    sweepLp(x, sr, cut); for (let i = 0; i < n; i++) x[i] *= 0.35 + 0.65 * gust[i];
    return x;
  }
  if (type === 'ocean') {
    const x = pinkNoise(n, rnd), cut = new Float32Array(n), period = 9 - 4 * dens, jit = wander(n, sr, period, rnd);
    for (let i = 0; i < n; i++) { const p = (i / sr / period + 0.25 * jit[i]) % 1, swell = p < 0.35 ? (p / 0.35) ** 2 : Math.exp(-(p - 0.35) * 4.2); cut[i] = 250 + 3800 * swell; x[i] *= 0.12 + 0.88 * swell; }
    return sweepLp(x, sr, cut);
  }
  if (type === 'fire') {
    const x = svf(brownNoise(n, rnd), sr, 'lowpass', 500, 0.7), fl = wander(n, sr, 0.35, rnd); for (let i = 0; i < n; i++) x[i] *= 1.4 * (0.5 + 0.5 * fl[i]);
    const pops = Math.round(n / sr * (4 + 40 * dens)), cr = new Float32Array(n);
    for (let d = 0; d < pops; d++) { const at = Math.floor(rnd() * n), len = Math.round((0.0008 + rnd() * rnd() * 0.01) * sr), g = 0.2 + rnd() * 0.8; for (let i = 0; i < len && at + i < n; i++) cr[at + i] += g * (rnd() * 2 - 1) * Math.exp(-i / (len * 0.35)); }
    return addTo(x, svf(cr, sr, 'highpass', 1400, 0.8), 0.8);
  }
  if (type === 'stream') {
    const x = svf(pinkNoise(n, rnd), sr, 'bandpass', 1400, 0.5), blobs = Math.round(n / sr * (60 + 240 * dens));
    for (let i = 0; i < n; i++) x[i] *= 0.5;
    for (let d = 0; d < blobs; d++) { const at = Math.floor(rnd() * n), f = 500 + rnd() * 2600, len = Math.round((0.01 + rnd() * 0.04) * sr), g = 0.05 + rnd() * 0.25, up = 0.3 + rnd() * 0.8; for (let i = 0; i < len && at + i < n; i++) x[at + i] += g * Math.sin(TAU * f * i / sr * (1 + up * i / len)) * Math.sin(Math.PI * i / len) ** 2; }
    return x;
  }
  if (type === 'crickets') {
    const x = new Float32Array(n), count = 2 + Math.round(6 * dens);
    for (let c = 0; c < count; c++) {
      const f = 3900 + rnd() * 1500, pulse = 55 + rnd() * 25, chirp = 0.35 + rnd() * 0.5, rest = 0.3 + rnd() * 1.2, g = 0.25 + rnd() * 0.75; let t = rnd() * (chirp + rest);
      for (let i = 0; i < n; i++) { const p = (i / sr + t) % (chirp + rest); if (p < chirp) { const e = Math.max(0, Math.sin(TAU * pulse * p)) ** 3 * Math.sin(Math.PI * p / chirp); x[i] += g * e * Math.sin(TAU * f * i / sr); } }
    }
    return addTo(x, svf(pinkNoise(n, rnd), sr, 'lowpass', 700), 0.04);
  }
  if (type === 'vinyl') {
    const x = svf(pinkNoise(n, rnd), sr, 'highpass', 2500, 0.7); for (let i = 0; i < n; i++) x[i] = x[i] * 0.12 + 0.05 * Math.sin(TAU * 0.555 * i / sr) * Math.sin(TAU * 31 * i / sr);
    const clicks = Math.round(n / sr * (1 + 14 * dens));
    for (let d = 0; d < clicks; d++) { const at = Math.floor(rnd() * n), g = (rnd() < 0.15 ? 1 : 0.3) * (0.3 + rnd() * 0.7) * (rnd() < 0.5 ? -1 : 1), len = Math.round(0.0012 * sr); for (let i = 0; i < len && at + i < n; i++) x[at + i] += g * Math.exp(-i / (len * 0.2)) * Math.cos(TAU * 3200 * i / sr); }
    return x;
  }
  // drone: root, fifth and octaves, each a pair of slowly beating partial stacks under a breathing low-pass
  const root = o.root || 55, x = new Float32Array(n);
  for (const [ratio, g] of [[1, 1], [1.5, 0.5], [2, 0.6], [3, 0.25], [4, 0.2], [0.5, 0.7]]) {
    for (const det of [-1, 1]) { const f = root * ratio * (1 + det * (0.0009 + rnd() * 0.0016)), ph = rnd() * TAU; for (let h = 1; h <= 6; h++) { if (f * h > sr * 0.4) break; const w = TAU * f * h / sr, a = g / h ** 1.6; for (let i = 0; i < n; i++) x[i] += a * Math.sin(w * i + ph * h); } }
  }
  const br = wander(n, sr, 5, rnd), cut = new Float32Array(n); for (let i = 0; i < n; i++) cut[i] = root * (3 + 14 * dens * br[i]);
  return sweepLp(x, sr, cut);
}

// ────────────────────────────────────────────────────────────── sfx ──
export const SFX_TYPES = ['coin', 'laser', 'explosion', 'jump', 'powerup', 'hit', 'blip', 'alarm', 'random'];
/** sfxr-style parameter set for a named effect, varied by the seeded rnd */
export function sfxParams(type, rnd) {
  const u = (lo, hi) => lo + rnd() * (hi - lo), pick = (...xs) => xs[Math.floor(rnd() * xs.length)];
  switch (type) {
    case 'coin': return { wave: 'square', duty: u(0.3, 0.5), freq: u(900, 1300), jump: pick(1.335, 1.5, 1.26), jumpAt: u(0.05, 0.09), attack: 0, sustain: u(0.05, 0.1), decay: u(0.25, 0.45), punch: 0.4 };
    case 'laser': return { wave: pick('square', 'saw', 'sine'), duty: u(0.2, 0.5), freq: u(900, 2200), slide: u(-9, -4), minFreq: u(120, 300), attack: 0, sustain: u(0.04, 0.12), decay: u(0.08, 0.25), dutySweep: u(0, 0.6) };
    case 'explosion': return { wave: 'noise', freq: u(600, 1800), slide: u(-2.5, -0.5), attack: 0, sustain: u(0.1, 0.3), decay: u(0.4, 0.9), punch: u(0.2, 0.6), lowpass: u(1500, 5000), noiseHold: u(8, 40) };
    case 'jump': return { wave: 'square', duty: u(0.3, 0.5), freq: u(260, 420), slide: u(3, 6), attack: 0, sustain: u(0.08, 0.2), decay: u(0.1, 0.25) };
    case 'powerup': return { wave: pick('square', 'saw'), duty: u(0.3, 0.5), freq: u(330, 600), slide: u(0.8, 2), attack: 0, sustain: u(0.15, 0.3), decay: u(0.3, 0.5), jump: pick(1.26, 1.335, 1.5), jumpAt: u(0.07, 0.11), jumpRepeat: true, vibrato: u(0, 0.04), vibratoRate: u(6, 12) };
    case 'hit': return { wave: pick('noise', 'saw', 'square'), duty: 0.5, freq: u(300, 900), slide: u(-8, -4), attack: 0, sustain: u(0.01, 0.04), decay: u(0.08, 0.2), lowpass: u(2500, 7000), noiseHold: 2 };
    case 'blip': return { wave: pick('square', 'sine', 'triangle'), duty: u(0.2, 0.5), freq: u(500, 1400), attack: 0, sustain: u(0.03, 0.07), decay: u(0.02, 0.08) };
    case 'alarm': return { wave: pick('square', 'saw'), duty: 0.5, freq: u(600, 900), vibrato: u(0.15, 0.3), vibratoRate: u(3, 7), vibratoSquare: rnd() < 0.5, attack: 0.01, sustain: u(0.9, 1.4), decay: 0.1 };
    default: return sfxParams(pick('coin', 'laser', 'explosion', 'jump', 'powerup', 'hit', 'blip'), rnd);
  }
}
/** render a parameter set from sfxParams → Float32Array */
export function sfxRender(p, sr, rnd) {
  const n = Math.round((p.attack + p.sustain + p.decay) * sr), x = new Float32Array(n), nA = Math.round(p.attack * sr), nS = Math.round(p.sustain * sr);
  let ph = 0, f = p.freq, nz = 0, hold = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (p.slide) f = Math.max(p.minFreq || 20, p.freq * 2 ** (p.slide * t));
    let ff = f;
    if (p.jump && t >= p.jumpAt) ff *= p.jumpRepeat ? p.jump ** Math.min(4, Math.floor(t / p.jumpAt)) : p.jump;
    if (p.vibrato) { const l = Math.sin(TAU * p.vibratoRate * t); ff *= 1 + p.vibrato * (p.vibratoSquare ? Math.sign(l) : l); }
    ff = Math.min(ff, sr * 0.45);
    const dt = ff / sr, duty = clamp((p.duty ?? 0.5) - (p.dutySweep || 0) * t, 0.05, 0.95);
    let s;
    if (p.wave === 'noise') { if (hold-- <= 0) { nz = rnd() * 2 - 1; hold = Math.max(0, Math.round((p.noiseHold || 1) * (p.freq / ff) - 1)); } s = nz; }
    else s = oscS(p.wave, ph, dt, duty);
    ph += dt; if (ph >= 1) ph -= 1;
    const e = i < nA ? i / Math.max(1, nA) : i < nA + nS ? 1 + (p.punch || 0) * (1 - (i - nA) / Math.max(1, nS)) : Math.max(0, 1 - (i - nA - nS) / Math.max(1, n - nA - nS)) ** 2;
    x[i] = s * e;
  }
  if (p.lowpass) svf(x, sr, 'lowpass', p.lowpass, 0.9);
  return x;
}
