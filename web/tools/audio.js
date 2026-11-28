// audio.* — decode, edit, measure, draw and synthesise audio. Decoding is Web Audio (decodeAudioData) or a native
// WAV/AIFF PCM reader; all DSP is plain typed-array JS (web/js/audio/dsp.js); WAV is written natively.
// Compressed output (mp3, m4a, aac, ogg, opus, flac, webm) is delegated to video.transcodeAudio.
import { M, vfs, register } from '../js/core.js';
import { canvasOf, saveCanvas, canvasBytes } from '../js/img.js';
import {
  nextPow2, adb, pdb, STFT, WINDOWS, FILTER_TYPES, biquad, applyBiquad, biquadGain, resample, truePeak, loudness,
  wsola, yin, noteOf, noteToHz, goertzel, onsetEnvelope, prng, windowFn,
} from '../js/audio/dsp.js';
import { sniff, wavHeader, decodeWav, decodeAiff, encodeWav, browserDecode } from '../js/audio/io.js';
import { COLORMAPS, lut, theme, linTicks, fmtHz, freqTicks, SCALES, FONT, drawTimeAxis, frame } from '../js/audio/plot.js';
import {
  INSTRUMENTS, INSTRUMENT_NAMES, renderNote, DRUM_VOICES, DRUM_KITS, DRUM_PRESETS, drumHit, FORMANTS, singVowels, freeverb, echo, MOD_MODES, modulate,
  DRIVE_MODES, shape, compress, svf, TEXTURES, texture, SFX_TYPES, sfxParams, sfxRender,
} from '../js/audio/synth.js';
import { VIZ_STYLES, VIZ_THEMES, createViz } from '../js/audio/viz.js';

// Decoded PCM lives in memory as Float32 (4 bytes per sample per channel) and most edits hold a second copy.
const MAX_SAMPLES = 120e6; // samples × channels  (≈ 41 min mono / 20 min stereo at 48 kHz, ≈ 480 MB)
const LIMIT_TEXT = 'in-memory limit of 120 million samples (frames × channels): about 41 min mono or 20 min stereo at 48 kHz';
const COMPRESSED = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'webm'];

const r = (x, d = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const dB = (lin, d = 2) => r(adb(lin), d);         // null = −∞ (digital silence)
const lin = (db) => 10 ** (db / 20);
const chName = (i, n) => (n === 1 ? 'mono' : n === 2 ? ['L', 'R'][i] : `ch${i + 1}`);

// ──────────────────────────────────────────────────────────── load ──
let cache = { bytes: null, audio: null }; // the most recently decoded file, so a chain of analyses decodes once
M.on('vfs', (d) => { if (cache.audio && d?.path === cache.audio.path) cache = { bytes: null, audio: null }; });
function checkSize(frames, nch, what) {
  if (frames * nch > MAX_SAMPLES) throw new Error(`${what} is too long to hold in memory: ${Math.round(frames)} frames × ${nch} ch exceeds the ${LIMIT_TEXT}. Trim, downmix or downsample it first.`);
}
/** load(path) → {sr, ch: Float32Array[] (treat as read-only), n, bitDepth, info, path} */
async function load(path) {
  const bytes = vfs.read(path);
  if (cache.bytes === bytes && cache.audio) return cache.audio;
  if (!bytes.length) throw new Error(`"${path}" is empty`);
  const info = sniff(bytes);
  if (info.duration && info.sampleRate && info.channels) checkSize(info.duration * info.sampleRate, info.channels, `"${path}"`);
  let d = null, decoder = 'native';
  if (info.container === 'wav') d = decodeWav(bytes);
  else if (info.container === 'aiff') d = decodeAiff(bytes);
  if (!d) {
    decoder = 'browser';
    try { d = await browserDecode(bytes, info.sampleRate || 48000); } catch (e) {
      throw new Error(`cannot decode "${path}" as audio (sniffed container: ${info.container}${info.codec ? `, codec: ${info.codec}` : ''}) — ${e?.message || e}. Decodable: WAV/AIFF PCM natively; mp3, aac/m4a, ogg vorbis/opus, flac, webm and the audio track of mp4/webm video through the browser decoder.`);
    }
  }
  if (!d.channels.length || !d.channels[0].length) throw new Error(`"${path}" decoded to zero samples`);
  checkSize(d.channels[0].length, d.channels.length, `"${path}"`);
  const audio = { sr: d.sampleRate, ch: d.channels, n: d.channels[0].length, bitDepth: [16, 24, 32].includes(d.bitDepth) ? d.bitDepth : d.bitDepth === 8 ? 16 : null, info, path: vfs.stat(path).path, decoder };
  if (decoder === 'browser' && info.sampleRate && info.sampleRate !== d.sampleRate) audio.resampledByDecoder = true;
  if (decoder === 'browser' && !info.sampleRate) audio.rateAssumed = true; // header gave no rate: decoded at 48 kHz
  cache = { bytes, audio };
  return audio;
}
/** [s0, s1) sample range from start/end/duration args (seconds) */
function range(a, args) {
  const start = args.start ?? 0; let end = args.end;
  if (args.duration !== undefined && args.duration !== null) { if (end !== undefined && end !== null) throw new Error('give "end" or "duration", not both'); end = start + args.duration; }
  const total = a.n / a.sr;
  if (end === undefined || end === null) end = total;
  if (start < 0 || start >= total) throw new Error(`start=${start}s is outside the audio (0 … ${r(total, 3)} s)`);
  if (end <= start) throw new Error(`end (${end}s) must be greater than start (${start}s)`);
  const s0 = Math.round(start * a.sr), s1 = Math.min(a.n, Math.round(end * a.sr));
  if (s1 <= s0) throw new Error('selected range is empty');
  return [s0, s1];
}
const sub = (a, s0, s1) => a.ch.map((c) => c.subarray(s0, s1));
function monoOf(chs, s0 = 0, s1 = chs[0].length) {
  if (chs.length === 1) return chs[0].subarray(s0, s1);
  const out = new Float32Array(s1 - s0), g = 1 / chs.length;
  for (const c of chs) for (let i = s0; i < s1; i++) out[i - s0] += c[i] * g;
  return out;
}
/** analysis channel: 'mix' (average) or a 0-based index */
function pick(a, channel, s0, s1) {
  if (channel === undefined || channel === 'mix' || channel === 'mono') return monoOf(a.ch, s0, s1);
  const i = Number(channel);
  if (!Number.isInteger(i) || i < 0 || i >= a.ch.length) throw new Error(`channel must be "mix" or an index 0…${a.ch.length - 1} (got "${channel}")`);
  return a.ch[i].subarray(s0, s1);
}
function toChannels(chs, target) {
  const n = chs.length;
  if (n === target) return chs;
  if (target === 1) return [Float32Array.from(monoOf(chs))];
  if (n === 1) return Array.from({ length: target }, () => chs[0]);
  if (n === 6 && target === 2) { // ITU-R BS.775 downmix, LFE dropped
    const len = chs[0].length, L = new Float32Array(len), R = new Float32Array(len), k = Math.SQRT1_2;
    for (let i = 0; i < len; i++) { L[i] = chs[0][i] + k * chs[2][i] + k * chs[4][i]; R[i] = chs[1][i] + k * chs[2][i] + k * chs[5][i]; }
    return [L, R];
  }
  throw new Error(`no built-in mapping from ${n} to ${target} channels — supported: any→1 (average), 1→N (duplicate), 6→2 (ITU downmix). Use audio.channels op=pick/merge to build another layout.`);
}
function peakOf(chs) { let p = 0; for (const c of chs) for (let i = 0; i < c.length; i++) { const v = c[i] < 0 ? -c[i] : c[i]; if (v > p) p = v; } return p; }
function rmsOf(chs) { let s = 0, n = 0; for (const c of chs) { for (let i = 0; i < c.length; i++) s += c[i] * c[i]; n += c.length; } return n ? Math.sqrt(s / n) : 0; }

// ─────────────────────────────────────────────────────────── write ──
const OUT = {
  output: { type: 'string', description: 'VFS path to write (default: derived from the input name). Its extension selects the format when "format" is not given.' },
  format: { type: 'string', enum: ['wav', ...COMPRESSED], description: 'Output format (default: from the output extension, else wav). wav is written natively; mp3/m4a/aac/ogg/opus/flac/webm are delegated to video.transcodeAudio and fail with a clear error if that tool is unavailable.' },
  bitDepth: { type: 'integer', enum: [16, 24, 32], description: 'WAV sample format: 16 or 24 = integer PCM (clips above 0 dBFS), 32 = float (lossless for intermediates, keeps peaks above 0 dBFS). Default: same as a WAV input, else 16.' },
  bitrate: { type: 'number', minimum: 6, description: 'Bitrate in kbit/s for lossy compressed formats, e.g. 128 (passed to video.transcodeAudio; ignored for wav and flac)' },
};
const RANGE = {
  start: { type: 'number', minimum: 0, description: 'Start of the range to use, seconds (default 0)' },
  end: { type: 'number', minimum: 0, description: 'End of the range, seconds (default: end of file)' },
};
let tmpSeq = 0;
/** write PCM → VFS. Returns an object to spread into the tool result: {output, clippedSamples?, warning?}. */
async function writeOut(chs, sr, args, input, tag, srcDepth) {
  const oext = args.output ? vfs.extOf(args.output) : '';
  const format = args.format || (COMPRESSED.includes(oext) ? oext : oext === 'oga' ? 'ogg' : oext === 'weba' ? 'webm' : 'wav');
  const depth = args.bitDepth || srcDepth || 16;
  if (!chs[0].length) throw new Error('nothing to write: the result has zero samples');
  checkSize(chs[0].length, chs.length, 'the result');
  const { bytes, clipped } = encodeWav(chs, sr, depth);
  const meta = { duration: r(chs[0].length / sr, 6), sampleRate: sr, channels: chs.length };
  const extra = clipped ? { clippedSamples: clipped, warning: `${clipped} samples exceeded 0 dBFS and were clipped by ${depth}-bit PCM; lower the gain, normalise, or use bitDepth=32` } : {};
  if (format === 'wav') {
    const path = vfs.out(args.output, input, tag, 'wav');
    return { output: await vfs.write(path, bytes, { mime: 'audio/wav', meta: { ...meta, bitDepth: depth } }), ...extra };
  }
  const unavailable = (why) => new Error(`compressed output (${format}) is unavailable: ${why}. WAV output is available — pass format=wav (or a .wav output path).`);
  if (!M.tools.has('video.transcodeAudio')) await M.summon('video'); // the encoder lives in the video family; fetch it when this room has not
  if (!M.tools.has('video.transcodeAudio')) throw unavailable('the video.transcodeAudio tool could not be loaded in this page');
  const path = vfs.out(args.output, input, tag, format);
  const tmp = vfs.unique(`.audio-tmp-${Date.now()}-${++tmpSeq}`, 'wav');
  await vfs.write(tmp, bytes, { mime: 'audio/wav' });
  let res;
  try {
    res = await M.run('video.transcodeAudio', { input: tmp, output: path, format, ...(format === 'm4a' ? { codec: 'aac' } : {}), ...(args.bitrate ? { bitrate: args.bitrate } : {}) }, true);
  } catch (e) { throw unavailable(`video.transcodeAudio failed — ${e?.message || e}`); } finally { vfs.rm(tmp); }
  const produced = res?.output?.path || (Array.isArray(res?.outputs) && res.outputs[0]?.path) || path;
  if (!vfs.exists(produced)) throw unavailable('video.transcodeAudio returned without writing a file');
  const st = vfs.stat(produced), fill = {};
  for (const k of ['duration', 'sampleRate', 'channels']) if (st[k] === undefined) fill[k] = res?.[k] ?? meta[k]; // the encoder may have snapped the rate (e.g. Opus → 48 kHz)
  if (Object.keys(fill).length) vfs.setMeta(produced, fill);
  return { output: vfs.stat(produced), encodedBy: 'video.transcodeAudio', encoder: { codec: res?.codec, bitrate: res?.bitrate, backend: res?.backend, sampleRate: res?.sampleRate, channels: res?.channels }, ...extra };
}

// ════════════════════════════════════════════════════════════ info ══
register({
  name: 'audio.info', readOnly: true,
  description: 'Identify an audio file: container and codec sniffed from the header bytes (wav, aiff, mp3, flac, ogg vorbis/opus, m4a/mp4, webm/mkv, adts), duration, sample rate, channels, bit depth, average bitrate (file bits ÷ duration) and tags (ID3v2/v1, Vorbis comments, MP4 ilst, RIFF INFO). Reads headers only unless they lack duration/rate/channels, in which case the file is decoded to measure them. Use first on any unknown audio file.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio (or video-with-audio) file' },
      probe: { type: 'string', enum: ['auto', 'header', 'decode'], default: 'auto', description: 'header = never decode; decode = always decode and report the exact decoded length; auto = decode only when the header is not enough' },
    },
    required: ['input'],
  },
  examples: ['audio.info input=song.mp3'],
  async run({ input, probe }) {
    const bytes = vfs.read(input), info = sniff(bytes);
    const out = { path: vfs.stat(input).path, bytes: bytes.length, container: info.container, codec: info.codec };
    let duration = info.duration, sampleRate = info.sampleRate, channels = info.channels;
    const need = probe === 'decode' || (probe === 'auto' && !(duration > 0 && sampleRate && channels));
    if (need) {
      try {
        const a = await load(input);
        out.decoded = { duration: r(a.n / a.sr, 6), sampleRate: a.sr, channels: a.ch.length, frames: a.n, decoder: a.decoder };
        if (a.rateAssumed) out.decoded.note = 'the header gave no sample rate, so the browser decoder resampled to 48000 Hz';
        duration = a.n / a.sr; channels = a.ch.length; sampleRate = sampleRate || a.sr;
      } catch (e) { if (probe === 'decode') throw e; out.decodeError = e.message; }
    }
    Object.assign(out, {
      duration: r(duration, 6), durationSource: need && out.decoded ? 'decoded' : info.durationSource, sampleRate: sampleRate ?? null, channels: channels ?? null,
      bitDepth: info.bitDepth ?? null, bitrate: duration > 0 ? Math.round(bytes.length * 8 / duration) : null, nominalBitrate: info.nominalBitrate ?? undefined,
    });
    for (const k of ['codecDetail', 'vbr', 'brand', 'hasVideo', 'inputSampleRate', 'id3', 'pictures']) if (info[k] !== undefined) out[k] = info[k];
    out.tags = info.tags;
    if (info.notes) out.notes = info.notes;
    return out;
  },
});

// ═════════════════════════════════════════════════════════ editing ══
register({
  name: 'audio.convert',
  description: 'Convert audio to WAV (choose bit depth, sample rate, channel count) or, by delegation to video.transcodeAudio, to mp3/m4a/aac/ogg/opus/flac/webm. Also the way to extract the audio track of a video file as WAV. Returns the written file with duration, sampleRate and channels.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio (any decodable format, or a video with an audio track)' },
      sampleRate: { type: 'integer', minimum: 1000, maximum: 384000, description: 'Resample to this rate in Hz (default: keep)' },
      channels: { type: 'integer', minimum: 1, maximum: 8, description: 'Channel count: 1 = average to mono, 2 from mono = duplicate, 2 from 5.1 = ITU downmix (default: keep)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.convert input=song.mp3 sampleRate=16000 channels=1', 'audio.convert input=take.wav format=mp3 bitrate=192'],
  async run(args, ctx) {
    const a = await load(args.input);
    let chs = a.ch, sr = a.sr;
    if (args.channels) chs = toChannels(chs, args.channels);
    if (args.sampleRate && args.sampleRate !== sr) { ctx.progress(0.3, 'resampling'); chs = chs.map((c) => resample(c, args.sampleRate / sr, 16)); sr = args.sampleRate; }
    return { ...(await writeOut(chs, sr, args, args.input, null, a.bitDepth)), from: { container: a.info.container, codec: a.info.codec, sampleRate: a.sr, channels: a.ch.length } };
  },
});

register({
  name: 'audio.trim',
  description: 'Cut a time range out of an audio file (start/end or start/duration, in seconds) and write it as a new file. Sample-accurate. Returns the new file and its duration.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      ...RANGE,
      duration: { type: 'number', minimum: 0, description: 'Length to keep in seconds (alternative to end)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.trim input=talk.wav start=12.5 duration=30'],
  async run(args) {
    const a = await load(args.input); const [s0, s1] = range(a, args);
    return { ...(await writeOut(sub(a, s0, s1), a.sr, args, args.input, 'trim', a.bitDepth)), start: r(s0 / a.sr, 6), end: r(s1 / a.sr, 6), duration: r((s1 - s0) / a.sr, 6), sourceDuration: r(a.n / a.sr, 6) };
  },
});

register({
  name: 'audio.concat',
  description: 'Join audio files end to end, with an optional silent gap or linear crossfade between them. Files are resampled to the first file\'s sample rate (or sampleRate) and mono files are duplicated to match a multi-channel one. Returns the joined file and each part\'s start time.',
  schema: {
    properties: {
      inputs: { type: 'array', items: { type: 'string' }, description: 'VFS paths in playback order (2 or more; the same path may repeat)' },
      gap: { type: 'number', default: 0, minimum: 0, maximum: 600, description: 'Seconds of silence inserted between files' },
      crossfade: { type: 'number', default: 0, minimum: 0, maximum: 60, description: 'Seconds of overlap with a linear crossfade between consecutive files (shortens the total; cannot be combined with gap)' },
      sampleRate: { type: 'integer', minimum: 1000, maximum: 384000, description: 'Output sample rate (default: that of the first input)' },
      ...OUT,
    },
    required: ['inputs'],
  },
  examples: ['audio.concat inputs=intro.wav,body.wav,outro.wav crossfade=0.5'],
  async run(args, ctx) {
    if (args.inputs.length < 2) throw new Error('inputs needs at least 2 files');
    if (args.gap && args.crossfade) throw new Error('use gap or crossfade, not both');
    const parts = []; let sr = args.sampleRate, nch = 1, depth = null;
    for (const [i, p] of args.inputs.entries()) {
      const a = await load(p); sr ||= a.sr; depth ??= a.bitDepth;
      parts.push({ chs: a.sr === sr ? a.ch : a.ch.map((c) => resample(c, sr / a.sr, 16)), from: a.sr });
      nch = Math.max(nch, a.ch.length); ctx.progress((i + 1) / (args.inputs.length + 1));
    }
    const gapN = Math.round(args.gap * sr), xf = Math.round(args.crossfade * sr);
    for (const p of parts) { p.chs = toChannels(p.chs, nch); p.n = p.chs[0].length; if (xf && p.n < xf) throw new Error(`crossfade (${args.crossfade}s) is longer than one of the inputs (${r(p.n / sr, 3)}s)`); }
    const total = parts.reduce((s, p) => s + p.n, 0) + (parts.length - 1) * (gapN - xf);
    checkSize(total, nch, 'the concatenation');
    const out = Array.from({ length: nch }, () => new Float32Array(total)); const starts = []; let pos = 0;
    parts.forEach((p, k) => {
      starts.push(r(pos / sr, 6));
      for (let c = 0; c < nch; c++) {
        const src = p.chs[c], dst = out[c];
        for (let i = 0; i < p.n; i++) {
          let g = 1;
          if (xf) { if (k > 0 && i < xf) g = (i + 0.5) / xf; if (k < parts.length - 1 && i >= p.n - xf) g *= (p.n - i - 0.5) / xf; }
          dst[pos + i] += src[i] * g;
        }
      }
      pos += p.n + gapN - xf;
    });
    return { ...(await writeOut(out, sr, args, args.inputs[0], 'concat', depth)), duration: r(total / sr, 6), parts: parts.slice(0, 50).map((p, i) => ({ input: args.inputs[i], start: starts[i], duration: r(p.n / sr, 6), resampledFrom: p.from !== sr ? p.from : undefined })), truncated: parts.length > 50 || undefined };
  },
});

register({
  name: 'audio.mix',
  description: 'Sum several audio files into one (overdub / layering), each with its own gain in dB and start offset in seconds. Output length = the latest ending input. Reports the resulting peak; set normalize=true to scale the mix down when it would clip.',
  schema: {
    properties: {
      inputs: { type: 'array', items: { type: 'string' }, description: 'VFS paths to mix (2 or more)' },
      gains: { type: 'array', items: { type: 'number' }, description: 'Gain per input in dB, same order as inputs (default 0 for each)' },
      offsets: { type: 'array', items: { type: 'number' }, description: 'Start time per input in seconds within the mix (default 0 for each; must be ≥ 0)' },
      normalize: { type: 'boolean', default: false, description: 'If the summed peak exceeds −1 dBFS, scale the whole mix down to −1 dBFS' },
      sampleRate: { type: 'integer', minimum: 1000, maximum: 384000, description: 'Output sample rate (default: that of the first input)' },
      ...OUT,
    },
    required: ['inputs'],
  },
  examples: ['audio.mix inputs=voice.wav,music.wav gains=0,-12 offsets=0,1.5'],
  async run(args) {
    const k = args.inputs.length;
    if (k < 2) throw new Error('inputs needs at least 2 files');
    for (const key of ['gains', 'offsets']) if (args[key] && args[key].length !== k) throw new Error(`${key} must list one value per input (${k}), got ${args[key].length}`);
    const parts = []; let sr = args.sampleRate, nch = 1, depth = null;
    for (const [i, p] of args.inputs.entries()) {
      const a = await load(p); sr ||= a.sr; depth ??= a.bitDepth;
      const off = args.offsets?.[i] ?? 0; if (off < 0) throw new Error('offsets must be ≥ 0');
      parts.push({ chs: a.sr === sr ? a.ch : a.ch.map((c) => resample(c, sr / a.sr, 16)), off: Math.round(off * sr), g: lin(args.gains?.[i] ?? 0) });
      nch = Math.max(nch, a.ch.length);
    }
    const total = Math.max(...parts.map((p) => p.off + p.chs[0].length));
    checkSize(total, nch, 'the mix');
    const out = Array.from({ length: nch }, () => new Float32Array(total));
    for (const p of parts) { const chs = toChannels(p.chs, nch); for (let c = 0; c < nch; c++) { const s = chs[c], d = out[c], o = p.off, g = p.g; for (let i = 0; i < s.length; i++) d[o + i] += s[i] * g; } }
    let peak = peakOf(out), scaled;
    if (args.normalize && peak > lin(-1)) { const g = lin(-1) / peak; for (const c of out) for (let i = 0; i < c.length; i++) c[i] *= g; scaled = dB(g); peak = lin(-1); }
    return { ...(await writeOut(out, sr, args, args.inputs[0], 'mix', depth)), duration: r(total / sr, 6), peakDb: dB(peak), normalizedByDb: scaled };
  },
});

register({
  name: 'audio.gain',
  description: 'Change level by a fixed amount: gain in dB (or a linear factor), optional polarity inversion. Reports peak before and after so you can see whether the result clips. For level targets use audio.normalize.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      db: { type: 'number', minimum: -120, maximum: 120, description: 'Gain in decibels (+6.02 doubles the amplitude)' },
      factor: { type: 'number', description: 'Linear amplitude multiplier (alternative to db; negative inverts polarity)' },
      invert: { type: 'boolean', default: false, description: 'Invert polarity (multiply by −1)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.gain input=quiet.wav db=6'],
  async run(args) {
    if ((args.db === undefined) === (args.factor === undefined) && !args.invert) throw new Error('give exactly one of: db, factor (or invert=true)');
    if (args.db !== undefined && args.factor !== undefined) throw new Error('give db or factor, not both');
    const a = await load(args.input);
    let g = args.db !== undefined ? lin(args.db) : args.factor ?? 1; if (args.invert) g = -g;
    const before = peakOf(a.ch);
    const out = a.ch.map((c) => { const o = new Float32Array(c.length); for (let i = 0; i < c.length; i++) o[i] = c[i] * g; return o; });
    return { ...(await writeOut(out, a.sr, args, args.input, 'gain', a.bitDepth)), gainDb: dB(Math.abs(g)), factor: r(g, 6), peakBeforeDb: dB(before), peakAfterDb: dB(before * Math.abs(g)) };
  },
});

register({
  name: 'audio.normalize',
  description: 'Scale a file to a level target with one constant gain (no compression or limiting). mode=peak: sample peak to target dBFS (default −1). mode=loudness: ITU-R BS.1770 integrated loudness to target LUFS (default −16), with the gain reduced if the true peak would pass peakCeiling. mode=rms: plain RMS to target dBFS (default −20). Returns the gain applied and the before/after measurement.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      mode: { type: 'string', enum: ['peak', 'loudness', 'rms'], default: 'peak', description: 'What to measure: peak (dBFS), loudness (LUFS, BS.1770), rms (dBFS)' },
      target: { type: 'number', minimum: -70, maximum: 0, description: 'Target level: dBFS for peak/rms, LUFS for loudness (defaults: peak −1, loudness −16, rms −20)' },
      peakCeiling: { type: 'number', default: -1, minimum: -30, maximum: 0, description: 'For loudness/rms modes: highest allowed true peak in dBTP; the gain is lowered to respect it' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.normalize input=podcast.wav mode=loudness target=-16'],
  async run(args) {
    const a = await load(args.input); const peak = peakOf(a.ch);
    if (!(peak > 0)) throw new Error('the file is digital silence; there is nothing to normalise');
    const target = args.target ?? { peak: -1, loudness: -16, rms: -20 }[args.mode];
    let gainDb, before, limited = false, unit = 'dBFS';
    if (args.mode === 'peak') { before = adb(peak); gainDb = target - before; }
    else {
      if (args.mode === 'loudness') { const l = loudness(a.ch, a.sr); if (l.integrated === null) throw new Error('integrated loudness is undefined for this file (shorter than 0.4 s, or entirely below the −70 LUFS gate); use mode=peak or mode=rms'); before = l.integrated; unit = 'LUFS'; }
      else before = adb(rmsOf(a.ch));
      gainDb = target - before;
      const tp = adb(Math.max(...a.ch.map((c) => truePeak(c, peak))));
      if (tp + gainDb > args.peakCeiling) { gainDb = args.peakCeiling - tp; limited = true; }
    }
    const g = lin(gainDb);
    const out = a.ch.map((c) => { const o = new Float32Array(c.length); for (let i = 0; i < c.length; i++) o[i] = c[i] * g; return o; });
    return { ...(await writeOut(out, a.sr, args, args.input, 'norm', a.bitDepth)), mode: args.mode, unit, target, before: r(before, 2), after: r(before + gainDb, 2), gainDb: r(gainDb, 2), peakAfterDb: dB(peak * g), limitedByPeakCeiling: limited || undefined };
  },
});

const CURVES = { linear: (t) => t, equalPower: (t) => Math.sin(t * Math.PI / 2), scurve: (t) => 0.5 - 0.5 * Math.cos(t * Math.PI), exp: (t) => t * t * t, log: (t) => 1 - (1 - t) ** 3 };
register({
  name: 'audio.fade',
  description: 'Apply a fade-in at the start and/or a fade-out at the end of a file. Curves: linear, equalPower (sine), scurve (raised cosine), exp (slow start), log (fast start).',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      fadeIn: { type: 'number', default: 0, minimum: 0, description: 'Fade-in length in seconds from the start' },
      fadeOut: { type: 'number', default: 0, minimum: 0, description: 'Fade-out length in seconds ending at the end of the file' },
      curve: { type: 'string', enum: Object.keys(CURVES), default: 'scurve', description: 'Gain curve shape' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.fade input=song.wav fadeIn=0.5 fadeOut=3'],
  async run(args) {
    if (!args.fadeIn && !args.fadeOut) throw new Error('give fadeIn and/or fadeOut (seconds)');
    const a = await load(args.input), n = a.n, f = CURVES[args.curve];
    const ni = Math.min(n, Math.round(args.fadeIn * a.sr)), no = Math.min(n, Math.round(args.fadeOut * a.sr));
    const out = a.ch.map((c) => { const o = Float32Array.from(c); for (let i = 0; i < ni; i++) o[i] *= f(i / ni); for (let i = 0; i < no; i++) o[n - 1 - i] *= f(i / no); return o; });
    return { ...(await writeOut(out, a.sr, args, args.input, 'fade', a.bitDepth)), fadeIn: r(ni / a.sr, 6), fadeOut: r(no / a.sr, 6), curve: args.curve, duration: r(n / a.sr, 6) };
  },
});

const QUALITY = { fast: 8, good: 16, best: 32 };
register({
  name: 'audio.resample',
  description: 'Change the sample rate with band-limited (Kaiser-windowed sinc) interpolation; pitch and duration are preserved, content above the new Nyquist frequency is removed. Use before tools or models that need a fixed rate (e.g. 16000 Hz for speech).',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      sampleRate: { type: 'integer', minimum: 1000, maximum: 384000, description: 'Target sample rate in Hz' },
      quality: { type: 'string', enum: Object.keys(QUALITY), default: 'good', description: 'Sinc length: fast (8 zero crossings), good (16), best (32)' },
      ...OUT,
    },
    required: ['input', 'sampleRate'],
  },
  examples: ['audio.resample input=voice.wav sampleRate=16000'],
  async run(args) {
    const a = await load(args.input);
    checkSize(a.n * args.sampleRate / a.sr, a.ch.length, 'the resampled result');
    const out = a.ch.map((c) => resample(c, args.sampleRate / a.sr, QUALITY[args.quality]));
    return { ...(await writeOut(out, args.sampleRate, args, args.input, `${args.sampleRate}hz`, a.bitDepth)), from: a.sr, to: args.sampleRate, duration: r(out[0].length / args.sampleRate, 6) };
  },
});

register({
  name: 'audio.channels',
  description: 'Rearrange channels. op=mono: average all channels into one. split: write each channel as its own mono file. swap: exchange left and right. pick: keep one channel (index). dup: duplicate a mono file to stereo. merge: combine several mono files (inputs) into one multi-channel file. Returns the written file(s).',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio (all ops except merge)' },
      inputs: { type: 'array', items: { type: 'string' }, description: 'For op=merge: mono files in channel order (same sample rate; shorter ones are zero-padded)' },
      op: { type: 'string', enum: ['mono', 'split', 'swap', 'pick', 'dup', 'merge'], default: 'mono', description: 'Operation' },
      index: { type: 'integer', default: 0, minimum: 0, description: 'For op=pick: 0-based channel to keep' },
      ...OUT,
    },
  },
  examples: ['audio.channels input=stereo.wav op=mono', 'audio.channels input=stereo.wav op=split'],
  async run(args) {
    if (args.op === 'merge') {
      if (!args.inputs || args.inputs.length < 2) throw new Error('op=merge needs inputs (2 or more mono files)');
      const chs = []; let sr = 0, depth = null;
      for (const p of args.inputs) { const a = await load(p); sr ||= a.sr; depth ??= a.bitDepth; if (a.sr !== sr) throw new Error(`"${p}" is ${a.sr} Hz but the first input is ${sr} Hz — resample first`); if (a.ch.length !== 1) throw new Error(`"${p}" has ${a.ch.length} channels; merge takes mono files`); chs.push(a.ch[0]); }
      const n = Math.max(...chs.map((c) => c.length));
      const out = chs.map((c) => { if (c.length === n) return c; const o = new Float32Array(n); o.set(c); return o; });
      return { ...(await writeOut(out, sr, args, args.inputs[0], 'merged', depth)), channels: out.length };
    }
    if (!args.input) throw new Error('missing required arg "input"');
    const a = await load(args.input), n = a.ch.length;
    if (args.op === 'split') {
      if (args.format && args.format !== 'wav') throw new Error('op=split writes WAV files only; convert them afterwards');
      const outputs = [];
      for (let c = 0; c < n; c++) { const w = await writeOut([a.ch[c]], a.sr, { bitDepth: args.bitDepth, output: args.output ? args.output.replace(/(\.[A-Za-z0-9]+)?$/, `.${chName(c, n)}.wav`) : undefined }, args.input, chName(c, n), a.bitDepth); outputs.push(w.output); }
      return { outputs, channels: n };
    }
    let out;
    if (args.op === 'mono') out = toChannels(a.ch, 1);
    else if (args.op === 'swap') { if (n !== 2) throw new Error(`op=swap needs a stereo file (this one has ${n} channel${n === 1 ? '' : 's'})`); out = [a.ch[1], a.ch[0]]; }
    else if (args.op === 'pick') { if (args.index >= n) throw new Error(`index ${args.index} is out of range: the file has ${n} channel(s), indices 0…${n - 1}`); out = [a.ch[args.index]]; }
    else { if (n !== 1) throw new Error(`op=dup needs a mono file (this one has ${n} channels)`); out = [a.ch[0], a.ch[0]]; }
    return { ...(await writeOut(out, a.sr, args, args.input, args.op === 'pick' ? chName(args.index, n) : args.op, a.bitDepth)), from: n, to: out.length };
  },
});

register({
  name: 'audio.reverse',
  description: 'Reverse audio in time (play it backwards). Returns the new file.',
  schema: { properties: { input: { type: 'string', description: 'VFS path of the source audio' }, ...OUT }, required: ['input'] },
  examples: ['audio.reverse input=word.wav'],
  async run(args) {
    const a = await load(args.input);
    const out = a.ch.map((c) => Float32Array.from(c).reverse());
    return { ...(await writeOut(out, a.sr, args, args.input, 'rev', a.bitDepth)), duration: r(a.n / a.sr, 6) };
  },
});

register({
  name: 'audio.speed',
  description: 'Change playback speed. mode=resample (default): tape-style — speed 2 halves the duration and raises pitch one octave. mode=stretch: pitch-preserving time-stretch (WSOLA, 40 ms frames) — speed 1.5 is 1.5× faster at the same pitch; good on speech and music between about 0.5× and 2×, increasingly artefact-prone beyond. Returns the new file and durations.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      factor: { type: 'number', minimum: 0.1, maximum: 10, description: 'Speed multiplier: >1 faster/shorter, <1 slower/longer' },
      mode: { type: 'string', enum: ['resample', 'stretch'], default: 'resample', description: 'resample = pitch follows speed; stretch = keep pitch (WSOLA)' },
      ...OUT,
    },
    required: ['input', 'factor'],
  },
  examples: ['audio.speed input=talk.wav factor=1.5 mode=stretch'],
  async run(args, ctx) {
    const a = await load(args.input), f = args.factor;
    checkSize(a.n / f, a.ch.length, 'the result');
    if (args.mode === 'stretch' && (f < 0.25 || f > 4)) throw new Error('mode=stretch accepts factor 0.25 … 4');
    const out = args.mode === 'stretch' ? wsola(a.ch, a.sr, f, (p) => ctx.progress(p, 'stretching')) : a.ch.map((c) => resample(c, 1 / f, 16));
    return { ...(await writeOut(out, a.sr, args, args.input, args.mode === 'stretch' ? 'stretch' : 'speed', a.bitDepth)), factor: f, mode: args.mode, method: args.mode === 'stretch' ? 'WSOLA' : 'sinc resampling', pitchShiftSemitones: args.mode === 'stretch' ? 0 : r(12 * Math.log2(f), 3), sourceDuration: r(a.n / a.sr, 6), duration: r(out[0].length / a.sr, 6) };
  },
});

register({
  name: 'audio.pitchShift',
  description: 'Transpose audio by a number of semitones while keeping its duration (WSOLA time-stretch followed by sinc resampling). +12 = one octave up. Formants move with the pitch, so large shifts of voices sound unnatural.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      semitones: { type: 'number', minimum: -24, maximum: 24, description: 'Shift in semitones (fractions allowed; 1 semitone = 100 cents)' },
      ...OUT,
    },
    required: ['input', 'semitones'],
  },
  examples: ['audio.pitchShift input=voice.wav semitones=-3'],
  async run(args, ctx) {
    const a = await load(args.input), ratio = 2 ** (args.semitones / 12);
    checkSize(a.n * Math.max(1, ratio), a.ch.length, 'the intermediate result');
    const stretched = ratio === 1 ? a.ch : wsola(a.ch, a.sr, 1 / ratio, (p) => ctx.progress(p * 0.8, 'stretching'));
    const out = stretched.map((c) => resample(c, 1 / ratio, 16, a.n));
    return { ...(await writeOut(out, a.sr, args, args.input, 'pitch', a.bitDepth)), semitones: args.semitones, frequencyRatio: r(ratio, 5), duration: r(a.n / a.sr, 6) };
  },
});

register({
  name: 'audio.filter',
  description: 'Biquad (RBJ cookbook) filter: lowpass, highpass, bandpass, notch, peaking EQ, lowshelf, highshelf, allpass. sections cascades identical stages for a steeper slope (12 dB/octave each for low/high-pass); zeroPhase runs it forward and backward (no phase shift, attenuation doubled). Returns the file plus the filter\'s gain in dB at a few probe frequencies.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      type: { type: 'string', enum: FILTER_TYPES, description: 'Filter response' },
      frequency: { type: 'number', minimum: 1, description: 'Cutoff / centre / shelf-midpoint frequency in Hz (must be below half the sample rate)' },
      q: { type: 'number', default: 0.7071, minimum: 0.05, maximum: 100, description: 'Quality factor: 0.707 = Butterworth for low/high-pass; higher = narrower band/notch/peak' },
      gainDb: { type: 'number', default: 0, minimum: -48, maximum: 48, description: 'Boost or cut in dB for peaking, lowshelf and highshelf' },
      sections: { type: 'integer', default: 1, minimum: 1, maximum: 8, description: 'Number of identical cascaded biquad stages' },
      zeroPhase: { type: 'boolean', default: false, description: 'Filter forward then backward for zero phase distortion (squares the magnitude response)' },
      ...OUT,
    },
    required: ['input', 'type', 'frequency'],
  },
  examples: ['audio.filter input=hum.wav type=notch frequency=50 q=30', 'audio.filter input=voice.wav type=highpass frequency=80 sections=2'],
  async run(args) {
    const a = await load(args.input);
    if (args.frequency >= a.sr / 2) throw new Error(`frequency ${args.frequency} Hz must be below the Nyquist frequency (${a.sr / 2} Hz at ${a.sr} Hz sample rate)`);
    const c = biquad(args.type, args.frequency, a.sr, args.q, args.gainDb);
    const out = a.ch.map((x) => {
      let y = x;
      for (let s = 0; s < args.sections; s++) y = applyBiquad(y, c);
      if (args.zeroPhase) { y = Float32Array.from(y).reverse(); for (let s = 0; s < args.sections; s++) y = applyBiquad(y, c); y.reverse(); }
      return y;
    });
    const passes = args.sections * (args.zeroPhase ? 2 : 1), f0 = args.frequency;
    const probes = [...new Set([f0 / 4, f0 / 2, f0, f0 * 2, f0 * 4].filter((f) => f < a.sr / 2).map((f) => Math.round(f * 10) / 10))];
    return { ...(await writeOut(out, a.sr, args, args.input, args.type, a.bitDepth)), type: args.type, frequency: f0, q: args.q, sections: args.sections, zeroPhase: args.zeroPhase,
      response: probes.map((f) => ({ hz: f, db: r(Math.max(-200, passes * adb(biquadGain(c, f, a.sr))), 2) })), peakAfterDb: dB(peakOf(out)) };
  },
});

// ────────────────────────────────────────────────────────── silence ──
/** → {silent: [[s0,s1]…], sound: [[s0,s1]…]} in samples */
function findSilence(a, thresholdDb, minDuration) {
  const win = Math.max(1, Math.round(a.sr * 0.01)), nw = Math.ceil(a.n / win), thr = lin(thresholdDb);
  const loud = new Uint8Array(nw);
  for (const c of a.ch) for (let w = 0; w < nw; w++) { if (loud[w]) continue; const e = Math.min(a.n, (w + 1) * win); for (let i = w * win; i < e; i++) { const v = c[i]; if (v > thr || v < -thr) { loud[w] = 1; break; } } }
  const minW = Math.max(1, Math.round(minDuration * a.sr / win)); const silent = [];
  for (let w = 0; w < nw;) { if (loud[w]) { w++; continue; } let e = w; while (e < nw && !loud[e]) e++; if (e - w >= minW) silent.push([w * win, Math.min(a.n, e * win)]); w = e; }
  const sound = []; let pos = 0;
  for (const [s0, s1] of silent) { if (s0 > pos) sound.push([pos, s0]); pos = s1; }
  if (pos < a.n) sound.push([pos, a.n]);
  return { silent, sound };
}
register({
  name: 'audio.silence',
  description: 'Find silent stretches (every channel below thresholdDb for at least minDuration). mode=detect (default) only reports the silent and non-silent ranges in seconds. mode=strip writes one file with the silences removed. mode=split writes one file per non-silent segment (e.g. to separate words, takes or tracks). Range lists are capped at 100 entries.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      thresholdDb: { type: 'number', default: -50, minimum: -120, maximum: 0, description: 'Sample-peak level in dBFS below which audio counts as silence' },
      minDuration: { type: 'number', default: 0.3, minimum: 0.01, description: 'Shortest silence to report/remove, seconds' },
      mode: { type: 'string', enum: ['detect', 'strip', 'split'], default: 'detect', description: 'detect = report only; strip = remove silences into one file; split = one file per sound segment' },
      padding: { type: 'number', default: 0.05, minimum: 0, maximum: 10, description: 'For strip/split: seconds of the surrounding silence kept on each side of a sound segment' },
      maxParts: { type: 'integer', default: 50, minimum: 1, maximum: 200, description: 'For split: most files to write (extra segments are reported but not written)' },
      output: { type: 'string', description: 'strip: VFS path to write. split: path stem — parts are named <stem>.part-01.wav … (default: derived from input)' },
      bitDepth: OUT.bitDepth,
    },
    required: ['input'],
  },
  examples: ['audio.silence input=dictation.wav', 'audio.silence input=takes.wav mode=split thresholdDb=-40 minDuration=0.8'],
  async run(args) {
    const a = await load(args.input), { silent, sound } = findSilence(a, args.thresholdDb, args.minDuration);
    const sec = (list) => list.slice(0, 100).map(([s0, s1]) => ({ start: r(s0 / a.sr, 3), end: r(s1 / a.sr, 3), duration: r((s1 - s0) / a.sr, 3) }));
    const silentTotal = silent.reduce((s, [x, y]) => s + y - x, 0);
    const res = { duration: r(a.n / a.sr, 6), thresholdDb: args.thresholdDb, minDuration: args.minDuration, silentCount: silent.length, silentSeconds: r(silentTotal / a.sr, 3), silentFraction: r(silentTotal / a.n, 4),
      leadingSilence: silent.length && silent[0][0] === 0 ? r(silent[0][1] / a.sr, 3) : 0, trailingSilence: silent.length && silent.at(-1)[1] === a.n ? r((a.n - silent.at(-1)[0]) / a.sr, 3) : 0,
      silences: sec(silent), segmentCount: sound.length, segments: sec(sound), truncated: silent.length > 100 || sound.length > 100 || undefined };
    if (args.mode === 'detect') return res;
    if (!sound.length) throw new Error(`the whole file is below ${args.thresholdDb} dBFS — nothing would remain. Lower thresholdDb.`);
    const pad = Math.round(args.padding * a.sr), padded = [];
    for (const [s0, s1] of sound) { const x = Math.max(0, s0 - pad), y = Math.min(a.n, s1 + pad); if (padded.length && x <= padded.at(-1)[1]) padded.at(-1)[1] = y; else padded.push([x, y]); }
    if (args.mode === 'strip') {
      const total = padded.reduce((s, [x, y]) => s + y - x, 0);
      const out = a.ch.map((c) => { const o = new Float32Array(total); let p = 0; for (const [x, y] of padded) { o.set(c.subarray(x, y), p); p += y - x; } return o; });
      return { ...(await writeOut(out, a.sr, { output: args.output, bitDepth: args.bitDepth }, args.input, 'nosilence', a.bitDepth)), removedSeconds: r((a.n - total) / a.sr, 3), newDuration: r(total / a.sr, 6), ...res };
    }
    const stem = args.output ? args.output.replace(/\.[A-Za-z0-9]+$/, '') : vfs.stemOf(args.input), outputs = [];
    const digits = Math.max(2, String(Math.min(padded.length, args.maxParts)).length);
    for (const [k, [x, y]] of padded.slice(0, args.maxParts).entries()) {
      const w = await writeOut(sub(a, x, y), a.sr, { output: `${stem}.part-${String(k + 1).padStart(digits, '0')}.wav`, bitDepth: args.bitDepth }, args.input, 'part', a.bitDepth);
      vfs.setMeta(w.output.path, { start: r(x / a.sr, 3) }); outputs.push({ ...w.output, start: r(x / a.sr, 3) });
    }
    return { outputs, written: outputs.length, notWritten: Math.max(0, padded.length - args.maxParts) || undefined, ...res };
  },
});

// ═══════════════════════════════════════════════════════ measuring ══
function percentile(arr, f) { if (!arr.length) return NaN; const s = Float32Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.max(0, Math.round(f * (s.length - 1))))]; }
function channelStats(x, sr) {
  const n = x.length; let peak = 0, sum = 0, sq = 0, clip = 0, runs = 0, run = 0, zc = 0, prev = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i], av = v < 0 ? -v : v;
    if (av > peak) peak = av; sum += v; sq += v * v;
    if (av >= 0.999) { clip++; run++; if (run === 3) runs++; } else run = 0;
    if (v !== 0) { const s = v > 0 ? 1 : -1; if (prev && s !== prev) zc++; prev = s; }
  }
  const rms = Math.sqrt(sq / n), tp = truePeak(x, peak);
  const win = Math.max(1, Math.round(sr * 0.05)), levels = [];
  for (let s = 0; s + win <= n; s += win) { let e = 0; for (let i = s; i < s + win; i++) e += x[i] * x[i]; if (e > 0) levels.push(10 * Math.log10(e / win)); }
  const floor = levels.length >= 4 ? percentile(levels, 0.05) : NaN;
  return { peak, tp, rms, dc: sum / n, clip, runs, zc, floor, n };
}
const statsOut = (s, sr) => ({
  peak: r(s.peak, 5), peakDb: dB(s.peak), truePeakDb: dB(s.tp), rms: r(s.rms, 5), rmsDb: dB(s.rms), crestFactorDb: s.rms > 0 ? r(adb(s.peak / s.rms), 2) : null,
  dcOffset: r(s.dc, 6), clippedSamples: s.clip, clippedRuns: s.runs, zeroCrossingsPerSecond: r(s.zc / (s.n / sr), 1),
  noiseFloorDb: r(s.floor, 2), dynamicRangeDb: Number.isFinite(s.floor) && s.peak > 0 ? r(adb(s.peak) - s.floor, 2) : null,
});
register({
  name: 'audio.stats', readOnly: true,
  description: 'Level statistics of a file or a time range: sample peak and true-peak estimate (4× oversampled), RMS, crest factor, DC offset, clipping (samples ≥ 0.999 full scale and flat-topped runs of ≥3), zero-crossing rate, noise floor (5th percentile of 50 ms RMS windows) and dynamic range (peak − noise floor), per channel and overall; plus integrated loudness in LUFS (ITU-R BS.1770-4: K-weighting, 400 ms blocks, −70 LUFS absolute and −10 LU relative gates), max momentary/short-term loudness and loudness range (EBU Tech 3342). dB values are dBFS with rmsDb = 20·log10(rms), so a full-scale sine reads peak 0, rms −3.01. null means −∞ (digital silence) or undefined for this length.',
  schema: {
    properties: { input: { type: 'string', description: 'VFS path of the audio file' }, ...RANGE },
    required: ['input'],
  },
  examples: ['audio.stats input=master.wav'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args), chs = sub(a, s0, s1);
    const per = chs.map((c) => channelStats(c, a.sr)), n = s1 - s0;
    const all = { peak: Math.max(...per.map((p) => p.peak)), tp: Math.max(...per.map((p) => p.tp)), rms: Math.sqrt(per.reduce((s, p) => s + p.rms * p.rms, 0) / per.length), dc: per.reduce((s, p) => s + p.dc, 0) / per.length,
      clip: per.reduce((s, p) => s + p.clip, 0), runs: per.reduce((s, p) => s + p.runs, 0), zc: per.reduce((s, p) => s + p.zc, 0) / per.length, floor: Math.min(...per.map((p) => p.floor)), n };
    if (per.some((p) => Number.isNaN(p.floor))) all.floor = NaN;
    const l = loudness(chs, a.sr);
    return {
      duration: r(n / a.sr, 6), sampleRate: a.sr, channels: chs.length, frames: n,
      overall: statsOut(all, a.sr),
      loudness: { integratedLufs: r(l.integrated, 2), momentaryMaxLufs: r(l.momentaryMax, 2), shortTermMaxLufs: r(l.shortTermMax, 2), loudnessRangeLu: r(l.range, 2), blocks: l.blocks, gatedBlocks: l.gatedBlocks,
        method: 'ITU-R BS.1770-4 K-weighting + gating' + (a.sr === 48000 ? '' : ` (filter coefficients re-derived for ${a.sr} Hz)`) + (l.integrated === null ? '; null = shorter than one 400 ms block or entirely below the −70 LUFS gate' : '') },
      perChannel: chs.length > 1 ? per.slice(0, 8).map((p, i) => ({ channel: chName(i, chs.length), ...statsOut(p, a.sr) })) : undefined,
      truncated: chs.length > 8 || undefined,
    };
  },
});

/** Welch-averaged power spectrum of x. Returns {p: Float64Array(bins), st, frames, binHz}. p is scaled so a full-scale sine peaks at 1. */
function averageSpectrum(x, sr, fftSize, window) {
  const st = new STFT(fftSize, window), p = new Float64Array(st.bins), tmp = new Float32Array(st.bins);
  let hop = fftSize >> 1, centers = [];
  if (x.length <= fftSize) centers = [x.length / 2];
  else { const count = Math.floor((x.length - fftSize) / hop) + 1; if (count > 4000) hop = Math.floor((x.length - fftSize) / 3999); for (let s = 0; s + fftSize <= x.length; s += hop) centers.push(s + fftSize / 2); }
  for (const c of centers) { st.power(x, c, tmp); for (let k = 0; k < st.bins; k++) p[k] += tmp[k]; }
  for (let k = 0; k < st.bins; k++) p[k] /= centers.length;
  return { p, st, frames: centers.length, binHz: sr / fftSize };
}
function spectralPeaks(p, binHz, count, rangeDb, lo = 1, hann = false) {
  const cand = [];
  for (let k = Math.max(1, lo); k < p.length - 1; k++) {
    if (!(p[k] > p[k - 1] && p[k] >= p[k + 1])) continue;
    let ok = true; for (let j = Math.max(1, k - 3); j <= Math.min(p.length - 1, k + 3); j++) if (p[j] > p[k]) { ok = false; break; }
    if (!ok || p[k] <= 0) continue;
    if (hann) { // Grandke interpolation: exact for a stationary sine under a Hann window
      const up = p[k + 1] >= p[k - 1], al = Math.sqrt((up ? p[k + 1] : p[k - 1]) / p[k]), dl = (2 * al - 1) / (al + 1), d = up ? dl : -dl;
      const corr = Math.abs(dl) > 1e-6 ? (Math.PI * dl / Math.sin(Math.PI * dl)) * (1 - dl * dl) : 1;
      cand.push({ hz: (k + d) * binHz, db: pdb(p[k]) + adb(corr) });
      continue;
    }
    const a = pdb(p[k - 1] || 1e-30), b = pdb(p[k]), c = pdb(p[k + 1] || 1e-30), den = a - 2 * b + c, d = den < 0 ? 0.5 * (a - c) / den : 0;
    cand.push({ hz: (k + d) * binHz, db: b - 0.25 * (a - c) * d });
  }
  cand.sort((x, y) => y.db - x.db);
  const top = cand.length ? cand[0].db : 0;
  return cand.filter((c) => c.db >= top - rangeDb).slice(0, count);
}
register({
  name: 'audio.spectrum', readOnly: true,
  description: 'Averaged FFT magnitude spectrum of a file or time range: the strongest spectral peaks (interpolated Hz, dB, nearest note), spectral centroid, spread, rolloff, flatness (0 = pure tone, 1 = white noise) and energy per octave or third-octave band. Use to find what frequencies are present (tones, hum, harmonics) or to compare tonal balance. Levels are dB re a full-scale sine (a 0 dBFS sine reads 0 dB).',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      channel: { type: 'string', default: 'mix', description: '"mix" (average of all channels) or a 0-based channel index' },
      fftSize: { type: 'integer', default: 8192, enum: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], description: 'FFT length (power of two). Bin spacing = sampleRate ÷ fftSize; larger separates close tones better' },
      window: { type: 'string', enum: WINDOWS, default: 'hann', description: 'Analysis window' },
      peaks: { type: 'integer', default: 10, minimum: 0, maximum: 50, description: 'How many of the strongest peaks to return (max 50)' },
      peakRangeDb: { type: 'number', default: 80, minimum: 1, maximum: 200, description: 'Ignore peaks more than this many dB below the strongest' },
      bands: { type: 'string', enum: ['octave', 'third', 'none'], default: 'octave', description: 'Band-energy table: octave (≈10 bands), third-octave (≈30 bands) or none' },
      rolloffPercent: { type: 'number', default: 85, minimum: 1, maximum: 99.9, description: 'Rolloff = frequency below which this percentage of the energy lies' },
    },
    required: ['input'],
  },
  examples: ['audio.spectrum input=tone.wav peaks=5', 'audio.spectrum input=mix.wav bands=third start=10 end=20'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args), x = pick(a, args.channel, s0, s1);
    const { p, st, frames, binHz } = averageSpectrum(x, a.sr, args.fftSize, args.window);
    let tot = 0, cen = 0; for (let k = 1; k < p.length; k++) { tot += p[k]; cen += p[k] * k * binHz; }
    const res = { duration: r((s1 - s0) / a.sr, 6), sampleRate: a.sr, fftSize: args.fftSize, window: args.window, binHz: r(binHz, 4), framesAveraged: frames };
    if (!(tot > 0)) return { ...res, silent: true, peaks: [], note: 'the selection is digital silence' };
    const centroid = cen / tot; let spread = 0, acc = 0, roll = 0, logSum = 0;
    for (let k = 1; k < p.length; k++) { spread += p[k] * (k * binHz - centroid) ** 2; logSum += Math.log(p[k] + 1e-30); }
    for (let k = 1; k < p.length; k++) { acc += p[k]; if (acc >= tot * args.rolloffPercent / 100) { roll = k * binHz; break; } }
    const peaks = spectralPeaks(p, binHz, args.peaks, args.peakRangeDb, 1, args.window === 'hann').map((pk) => { const nt = noteOf(pk.hz); return { hz: r(pk.hz, 2), db: r(pk.db, 2), note: nt && pk.hz >= 16 ? nt.note : undefined, cents: nt && pk.hz >= 16 ? nt.cents : undefined }; });
    Object.assign(res, {
      peaks, dominantHz: peaks[0]?.hz ?? null,
      centroidHz: r(centroid, 1), spreadHz: r(Math.sqrt(spread / tot), 1), rolloffHz: r(roll, 1), rolloffPercent: args.rolloffPercent,
      flatness: r(Math.exp(logSum / (p.length - 1)) / (tot / (p.length - 1)), 5), totalDb: r(pdb(tot / st.enbw), 2),
    });
    if (args.bands !== 'none') {
      const frac = args.bands === 'third' ? 3 : 1, bands = [], half = 2 ** (1 / (2 * frac));
      for (let i = -6 * frac; i <= 5 * frac; i++) {
        const fc = 1000 * 2 ** (i / frac), lo = fc / half, hi = fc * half; if (lo >= a.sr / 2 || hi < binHz) continue;
        let e = 0; for (let k = Math.max(1, Math.ceil(lo / binHz)); k < p.length && k * binHz < hi; k++) e += p[k];
        bands.push({ hz: r(fc, fc < 100 ? 1 : 0), db: r(pdb(e / st.enbw), 2) });
      }
      res.bands = bands; res.bandsNote = `${args.bands === 'third' ? 'third-octave' : 'octave'} bands by centre frequency; db = energy in the band re a full-scale sine; null = no energy or narrower than one FFT bin`;
    }
    return res;
  },
});

// ═════════════════════════════════════════════════════════ drawing ══
const IMG_ARGS = {
  width: { type: 'integer', default: 1280, minimum: 320, maximum: 8192, description: 'Image width in pixels, axes included' },
  height: { type: 'integer', default: 560, minimum: 160, maximum: 4096, description: 'Image height in pixels, axes included' },
};
function panelsOf(a, channel, s0, s1) {
  if (channel === 'all') { const n = Math.min(4, a.ch.length); return Array.from({ length: n }, (_, i) => ({ label: chName(i, a.ch.length), x: a.ch[i].subarray(s0, s1) })); }
  return [{ label: channel === 'mix' || channel === undefined ? (a.ch.length > 1 ? 'mix' : 'mono') : chName(Number(channel), a.ch.length), x: pick(a, channel, s0, s1) }];
}
function title(g, th, W, left, text, right) {
  g.font = FONT(13, true); g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillStyle = th.fg; g.fillText(text, left, 13, W - left - 20 - (right ? g.measureText(right).width : 0));
  if (right) { g.font = FONT(12); g.textAlign = 'right'; g.fillStyle = th.dim; g.fillText(right, W - 10, 13); }
}

register({
  name: 'audio.spectrogram',
  description: 'Render a spectrogram PNG: time on the x axis (seconds), frequency on the y axis (linear, log or mel-spaced, labelled in Hz), colour = level in dB with a labelled colour bar. This is the main way for a vision model to "hear" a file: speech formants, notes, chirps, hum, clicks and dropouts are all visible. Returns the image plus the exact plot rectangle and axis ranges so pixels can be mapped back to seconds and Hz. Wider image or smaller hop = finer time detail; larger fftSize = finer frequency detail.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      channel: { type: 'string', default: 'mix', description: '"mix" (average), a 0-based channel index, or "all" for one stacked panel per channel (max 4)' },
      scale: { type: 'string', enum: ['linear', 'log', 'mel'], default: 'linear', description: 'Frequency axis: linear (equal Hz), log (equal octaves; best for music), mel (perceptual; best for speech)' },
      fftSize: { type: 'integer', enum: [128, 256, 512, 1024, 2048, 4096, 8192, 16384], description: 'Window length in samples (default ≈ 40 ms: 2048 at 44.1/48 kHz). Smaller = sharper in time, blurrier in frequency' },
      hop: { type: 'integer', minimum: 1, description: 'Samples between columns. Default: chosen so the range fills the image width. If given, the plot becomes exactly one column per hop and width is recomputed (max 8192 columns)' },
      window: { type: 'string', enum: WINDOWS, default: 'hann', description: 'Analysis window' },
      minHz: { type: 'number', minimum: 0, description: 'Lowest frequency shown (default 0 for linear/mel, 20 for log)' },
      maxHz: { type: 'number', minimum: 1, description: 'Highest frequency shown (default: Nyquist = sampleRate ÷ 2)' },
      dbRange: { type: 'number', default: 90, minimum: 10, maximum: 200, description: 'Dynamic range of the colour scale in dB below the top' },
      dbMax: { type: 'number', description: 'Level mapped to the brightest colour, dB re full-scale sine (default: the loudest value in the image)' },
      colormap: { type: 'string', enum: COLORMAPS, default: 'magma', description: 'magma / inferno / viridis (perceptually uniform), phosphor (green CRT), amber, gray (white = loud), ink (black on white, prints well)' },
      grid: { type: 'boolean', default: false, description: 'Draw faint grid lines at the axis ticks' },
      ...IMG_ARGS,
      output: { type: 'string', description: 'VFS path of the PNG (default: <input>.spectrogram.png)' },
    },
    required: ['input'],
  },
  examples: ['audio.spectrogram input=speech.wav scale=mel maxHz=8000', 'audio.spectrogram input=song.wav scale=log colormap=phosphor width=1600'],
  async run(args, ctx) {
    const a = await load(args.input), [s0, s1] = range(a, args), nsel = s1 - s0;
    const panels = panelsOf(a, args.channel, s0, s1), th = theme(args.colormap), table = lut(args.colormap);
    const N = args.fftSize || Math.min(16384, Math.max(128, nextPow2(a.sr * 0.04)));
    const ML = 66, MR = 86, MT = 28, MB = 44, GAP = 12;
    let W = args.width, plotW = W - ML - MR;
    if (args.hop) { plotW = Math.ceil(nsel / args.hop); if (plotW > 8192) throw new Error(`hop=${args.hop} gives ${plotW} columns for this range; the maximum is 8192 — raise hop to ≥ ${Math.ceil(nsel / 8192)} or shorten the range`); plotW = Math.max(16, plotW); W = plotW + ML + MR; }
    const H = args.height, plotH = Math.floor((H - MT - MB - GAP * (panels.length - 1)) / panels.length);
    if (plotH < 40) throw new Error('height is too small for this many channel panels; raise height or pick one channel');
    const nyq = a.sr / 2, fmax = Math.min(args.maxHz ?? nyq, nyq), fmin = args.minHz ?? (args.scale === 'log' ? Math.min(20, fmax / 4) : 0);
    if (args.scale === 'log' && fmin <= 0) throw new Error('minHz must be > 0 for scale=log');
    if (fmin >= fmax) throw new Error(`minHz (${fmin}) must be below maxHz (${fmax})`);
    const S = SCALES[args.scale], u0 = S.f(fmin), u1 = S.f(fmax), binHz = a.sr / N;
    // per-row bin lookup: rows spanning ≥1 bin take the max of those bins, narrower rows interpolate
    const rowLo = new Float32Array(plotH), rowHi = new Float32Array(plotH);
    for (let y = 0; y < plotH; y++) { rowHi[y] = S.inv(u1 - (y / plotH) * (u1 - u0)) / binHz; rowLo[y] = S.inv(u1 - ((y + 1) / plotH) * (u1 - u0)) / binHz; }
    const st = new STFT(N, args.window), col = new Float32Array(st.bins), tmp = new Float32Array(st.bins);
    const hopEff = nsel / plotW, sub2 = Math.min(8, Math.max(1, Math.ceil(hopEff / N)));
    const data = panels.map(() => new Float32Array(plotW * plotH)); let top = -Infinity;
    panels.forEach((pn, pi) => {
      const d = data[pi];
      for (let x = 0; x < plotW; x++) {
        if (sub2 === 1) st.power(pn.x, (x + 0.5) * hopEff, col);
        else { col.fill(0); for (let q = 0; q < sub2; q++) { st.power(pn.x, (x + (q + 0.5) / sub2) * hopEff, tmp); for (let k = 0; k < st.bins; k++) if (tmp[k] > col[k]) col[k] = tmp[k]; } }
        for (let y = 0; y < plotH; y++) {
          const lo = rowLo[y], hi = rowHi[y]; let v;
          const k0 = Math.ceil(lo), k1 = Math.floor(hi);
          if (k1 >= k0) { v = 0; for (let k = Math.max(0, k0); k <= k1 && k < st.bins; k++) if (col[k] > v) v = col[k]; }
          else { const c = (lo + hi) / 2, k = Math.min(st.bins - 2, Math.max(0, Math.floor(c))), f = c - k; v = col[k] + (col[k + 1] - col[k]) * f; }
          const dbv = v > 1e-20 ? 10 * Math.log10(v) : -200;
          d[y * plotW + x] = dbv; if (dbv > top) top = dbv;
        }
        if ((x & 127) === 0) ctx.progress((pi + x / plotW) / panels.length, 'fft');
      }
    });
    const dbTop = args.dbMax ?? (top > -190 ? Math.ceil(top) : 0), dbFloor = dbTop - args.dbRange;
    const cv = canvasOf(W, H), g = cv.getContext('2d');
    g.fillStyle = th.bg; g.fillRect(0, 0, W, H);
    const t0 = s0 / a.sr, t1 = s1 / a.sr, rects = [];
    panels.forEach((pn, pi) => {
      const rect = { x: ML, y: MT + pi * (plotH + GAP), w: plotW, h: plotH }; rects.push(rect);
      const im = g.createImageData(plotW, plotH), px = im.data, d = data[pi];
      for (let i = 0, j = 0; i < d.length; i++, j += 4) { let v = (d[i] - dbFloor) / args.dbRange; v = v < 0 ? 0 : v > 1 ? 1 : v; const k = Math.round(v * 255) * 3; px[j] = table[k]; px[j + 1] = table[k + 1]; px[j + 2] = table[k + 2]; px[j + 3] = 255; }
      g.putImageData(im, rect.x, rect.y);
      // frequency axis
      g.font = FONT(12); g.textAlign = 'right'; g.textBaseline = 'middle'; g.lineWidth = 1;
      for (const f of freqTicks(args.scale, fmin, fmax, plotH)) {
        const y = Math.round(rect.y + (1 - (S.f(Math.max(f, args.scale === 'log' ? fmin : 0)) - u0) / (u1 - u0)) * plotH) + 0.5;
        if (y < rect.y - 1 || y > rect.y + plotH + 1) continue;
        if (args.grid) { g.strokeStyle = th.grid; g.beginPath(); g.moveTo(rect.x, y); g.lineTo(rect.x + plotW, y); g.stroke(); }
        g.strokeStyle = th.fg; g.beginPath(); g.moveTo(rect.x - 5, y); g.lineTo(rect.x, y); g.stroke();
        g.fillStyle = th.fg; g.fillText(fmtHz(f), rect.x - 8, Math.min(rect.y + plotH - 5, Math.max(rect.y + 5, y)));
      }
      drawTimeAxis(g, th, rect, t0, t1, { labels: pi === panels.length - 1, grid: args.grid });
      frame(g, th, rect);
      if (panels.length > 1 || a.ch.length > 1) { g.font = FONT(12, true); const tw = g.measureText(pn.label).width + 10; g.fillStyle = th.bg; g.globalAlpha = 0.75; g.fillRect(rect.x + 4, rect.y + 4, tw, 18); g.globalAlpha = 1; g.fillStyle = th.fg; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(pn.label, rect.x + 9, rect.y + 13); }
    });
    // axis captions
    g.font = FONT(12); g.fillStyle = th.dim; g.textAlign = 'center'; g.textBaseline = 'bottom';
    g.fillText(t1 >= 600 ? 'time (m:ss)' : 'time (s)', ML + plotW / 2, H - 5);
    g.save(); g.translate(13, MT + (H - MT - MB) / 2); g.rotate(-Math.PI / 2); g.textBaseline = 'middle'; g.fillText(`frequency (Hz, ${args.scale})`, 0, 0); g.restore();
    // colour bar
    const barX = ML + plotW + 16, barY = MT, barH = H - MT - MB, bar = g.createImageData(14, barH);
    for (let y = 0; y < barH; y++) { const k = Math.round((1 - y / (barH - 1)) * 255) * 3; for (let x = 0; x < 14; x++) { const j = (y * 14 + x) * 4; bar.data[j] = table[k]; bar.data[j + 1] = table[k + 1]; bar.data[j + 2] = table[k + 2]; bar.data[j + 3] = 255; } }
    g.putImageData(bar, barX, barY); frame(g, th, { x: barX, y: barY, w: 14, h: barH });
    g.font = FONT(12); g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillStyle = th.fg;
    for (const v of linTicks(dbFloor, dbTop, Math.max(2, Math.floor(barH / 50))).ticks) { const y = Math.round(barY + (1 - (v - dbFloor) / args.dbRange) * barH) + 0.5; g.strokeStyle = th.fg; g.beginPath(); g.moveTo(barX + 14, y); g.lineTo(barX + 18, y); g.stroke(); g.fillText(`${v}`, barX + 21, Math.min(barY + barH - 6, Math.max(barY + 6, y))); }
    g.fillStyle = th.dim; g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillText('dB', W - 8, H - 5);
    title(g, th, W, ML, vfs.stat(args.input).path, `${a.sr} Hz · fft ${N} ${args.window} · hop ${r(hopEff, 1)}`);
    const out = await saveCanvas(cv, vfs.out(args.output, args.input, 'spectrogram', 'png'), { meta: { kind: 'spectrogram' } });
    return {
      output: out, plot: { x: ML, y: rects[0].y, width: plotW, height: plotH }, panels: panels.map((pn, i) => ({ channel: pn.label, y: rects[i].y, height: plotH })),
      time: { start: r(t0, 6), end: r(t1, 6), secondsPerPixel: r((t1 - t0) / plotW, 6) }, frequency: { scale: args.scale, minHz: r(fmin, 2), maxHz: r(fmax, 2) },
      db: { top: dbTop, floor: dbFloor, reference: 'full-scale sine = 0 dB' }, fftSize: N, hopSamples: r(hopEff, 2), window: args.window, colormap: args.colormap,
      framesPerColumn: sub2 > 1 ? sub2 : undefined, channelsNotShown: args.channel === 'all' && a.ch.length > 4 ? a.ch.length - 4 : undefined,
      howToRead: 'x pixel → time = start + (px − plot.x) ÷ plot.width × (end − start); top of a panel = maxHz, bottom = minHz on the stated scale; brighter (or darker for ink) = louder',
    };
  },
});

/** Draw waveform panels onto a canvas. Returns {canvas, rects, plotW, plotH, yMax}. */
function renderWaveform(a, s0, s1, o) {
  const panels = panelsOf(a, o.channel, s0, s1), th = theme(o.theme), W = o.width, H = o.height;
  const ML = o.bare ? 0 : 58, MR = o.bare ? 0 : 16, MT = o.bare ? 0 : 28, MB = o.bare ? 0 : 44, GAP = o.bare ? 2 : 12;
  const plotW = W - ML - MR, plotH = Math.floor((H - MT - MB - GAP * (panels.length - 1)) / panels.length), nsel = s1 - s0;
  if (plotH < 24) throw new Error('height is too small for this many channel panels; raise height or pick one channel');
  let peak = 0; for (const p of panels) for (let i = 0; i < p.x.length; i++) { const v = p.x[i] < 0 ? -p.x[i] : p.x[i]; if (v > peak) peak = v; }
  const yMax = o.scale === 'fit' ? (peak > 0 ? peak * 1.05 : 1) : peak > 1 ? peak * 1.02 : 1;
  const cv = canvasOf(W, H), g = cv.getContext('2d'); g.fillStyle = th.bg; g.fillRect(0, 0, W, H);
  const t0 = s0 / a.sr, t1 = s1 / a.sr, rects = [];
  panels.forEach((pn, pi) => {
    const rect = { x: ML, y: MT + pi * (plotH + GAP), w: plotW, h: plotH }; rects.push(rect);
    const mid = rect.y + plotH / 2, sy = (plotH / 2) / yMax, x = pn.x;
    if (!o.bare) {
      g.font = FONT(12); g.textAlign = 'right'; g.textBaseline = 'middle'; g.lineWidth = 1;
      for (const v of linTicks(-yMax, yMax, Math.max(2, Math.floor(plotH / 40))).ticks) {
        const y = Math.round(mid - v * sy) + 0.5; if (y < rect.y - 1 || y > rect.y + plotH + 1) continue;
        g.strokeStyle = v === 0 ? th.zero : th.grid; g.beginPath(); g.moveTo(rect.x, y); g.lineTo(rect.x + plotW, y); g.stroke();
        g.strokeStyle = th.fg; g.beginPath(); g.moveTo(rect.x - 5, y); g.lineTo(rect.x, y); g.stroke();
        g.fillStyle = th.fg; g.fillText(`${+v.toFixed(3)}`, rect.x - 8, Math.min(rect.y + plotH - 5, Math.max(rect.y + 5, y)));
      }
    }
    g.save(); g.beginPath(); g.rect(rect.x, rect.y, plotW, plotH); g.clip();
    if (nsel <= plotW * 2) { // few samples: draw the actual curve
      g.strokeStyle = th.wave; g.lineWidth = 1.5; g.beginPath();
      for (let i = 0; i < nsel; i++) { const px = rect.x + (i + 0.5) / nsel * plotW, py = mid - x[i] * sy; if (i) g.lineTo(px, py); else g.moveTo(px, py); }
      g.stroke();
    } else {
      const rmsTop = new Float32Array(plotW);
      g.fillStyle = th.wave;
      for (let c = 0; c < plotW; c++) {
        const i0 = Math.floor(c * nsel / plotW), i1 = Math.max(i0 + 1, Math.floor((c + 1) * nsel / plotW)); let mn = Infinity, mx = -Infinity, e = 0;
        for (let i = i0; i < i1; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; e += v * v; }
        rmsTop[c] = Math.sqrt(e / (i1 - i0));
        const y0 = mid - mx * sy, y1 = mid - mn * sy; g.fillRect(rect.x + c, Math.floor(y0), 1, Math.max(1, Math.ceil(y1 - y0)));
      }
      if (o.rms) { g.fillStyle = th.rms; g.globalAlpha = 0.85; for (let c = 0; c < plotW; c++) { const hgt = rmsTop[c] * sy; if (hgt >= 0.5) g.fillRect(rect.x + c, Math.floor(mid - hgt), 1, Math.max(1, Math.round(hgt * 2))); } g.globalAlpha = 1; }
    }
    g.restore();
    if (!o.bare) {
      drawTimeAxis(g, th, rect, t0, t1, { labels: pi === panels.length - 1, grid: true }); frame(g, th, rect);
      if (panels.length > 1 || a.ch.length > 1) { g.font = FONT(12, true); g.fillStyle = th.fg; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(pn.label, rect.x + 8, rect.y + 12); }
    }
  });
  if (!o.bare) {
    g.font = FONT(12); g.fillStyle = th.dim; g.textAlign = 'center'; g.textBaseline = 'bottom'; g.fillText(t1 >= 600 ? 'time (m:ss)' : 'time (s)', ML + plotW / 2, H - 5);
    g.save(); g.translate(12, MT + (H - MT - MB) / 2); g.rotate(-Math.PI / 2); g.textBaseline = 'middle'; g.fillText('amplitude', 0, 0); g.restore();
    title(g, th, W, ML, o.title || '', `${a.sr} Hz · ${a.ch.length} ch · peak ${peak > 0 ? adb(peak).toFixed(1) : '−∞'} dBFS${o.rms && nsel > plotW * 2 ? ' · inner band = RMS' : ''}`);
  }
  return { canvas: cv, rects, plotW, plotH, yMax, peak, panels };
}
register({
  name: 'audio.waveform',
  description: 'Render a waveform PNG: amplitude (−1…+1 full scale) against time in seconds, drawn as the min/max envelope per pixel column with an optional RMS band inside it, one panel per channel. Use to see structure at a glance: where sound and silence are, clipping, fades, loudness changes. Zoom with start/end; under two samples per pixel the actual curve is drawn. Returns the image plus the plot rectangle and ranges.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      channel: { type: 'string', default: 'all', description: '"all" = one panel per channel (max 4), "mix" = average of channels, or a 0-based channel index' },
      rms: { type: 'boolean', default: true, description: 'Overlay the RMS level per pixel column as an inner band' },
      scale: { type: 'string', enum: ['full', 'fit'], default: 'full', description: 'full = y axis spans ±1.0 (true level visible); fit = zoom the y axis to the peak (quiet files become readable)' },
      theme: { type: 'string', enum: ['dark', 'light', 'phosphor', 'amber'], default: 'dark', description: 'Colours: dark, light (white background), phosphor (green on black), amber' },
      ...IMG_ARGS, height: { ...IMG_ARGS.height, default: 420 },
      output: { type: 'string', description: 'VFS path of the PNG (default: <input>.waveform.png)' },
    },
    required: ['input'],
  },
  examples: ['audio.waveform input=take.wav', 'audio.waveform input=take.wav start=1.2 end=1.25 scale=fit'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args);
    const w = renderWaveform(a, s0, s1, { ...args, title: vfs.stat(args.input).path });
    const out = await saveCanvas(w.canvas, vfs.out(args.output, args.input, 'waveform', 'png'), { meta: { kind: 'waveform' } });
    return { output: out, plot: { x: w.rects[0].x, y: w.rects[0].y, width: w.plotW, height: w.plotH }, panels: w.panels.map((p, i) => ({ channel: p.label, y: w.rects[i].y, height: w.plotH })),
      time: { start: r(s0 / a.sr, 6), end: r(s1 / a.sr, 6), secondsPerPixel: r((s1 - s0) / a.sr / w.plotW, 6) }, amplitude: { min: r(-w.yMax, 4), max: r(w.yMax, 4) }, peakDb: dB(w.peak),
      drawn: s1 - s0 <= w.plotW * 2 ? 'sample curve' : `min/max envelope${args.rms ? ' + RMS band' : ''}`, channelsNotShown: args.channel === 'all' && a.ch.length > 4 ? a.ch.length - 4 : undefined };
  },
});

// ═════════════════════════════════════════════ pitch, onsets, tempo ══
register({
  name: 'audio.pitch', readOnly: true,
  description: 'Track the fundamental frequency (YIN algorithm) of a monophonic sound — a voice, a single instrument, a tone. Returns the median f0 with its note name and cents offset, the voiced fraction, a list of detected notes (start, end, note, Hz; capped at 100) and a down-sampled f0 track (capped at maxPoints). Give output=<file>.csv to save the full frame-by-frame track. Not meant for chords or full mixes (it reports one pitch at a time).',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      minHz: { type: 'number', default: 60, minimum: 20, maximum: 2000, description: 'Lowest pitch to look for (lower = longer analysis window)' },
      maxHz: { type: 'number', default: 1200, minimum: 50, maximum: 8000, description: 'Highest pitch to look for' },
      hop: { type: 'number', default: 0.01, minimum: 0.001, maximum: 1, description: 'Seconds between pitch estimates' },
      threshold: { type: 'number', default: 0.15, minimum: 0.01, maximum: 0.9, description: 'YIN aperiodicity threshold: lower = stricter (fewer, surer voiced frames)' },
      a4: { type: 'number', default: 440, minimum: 380, maximum: 480, description: 'Reference tuning of A4 in Hz for note names' },
      maxPoints: { type: 'integer', default: 60, minimum: 0, maximum: 500, description: 'Most track points to return inline (evenly thinned)' },
      output: { type: 'string', description: 'Optional VFS path for the full track as CSV (time_s,f0_hz,note,cents,clarity)' },
    },
    required: ['input'],
  },
  examples: ['audio.pitch input=sung.wav', 'audio.pitch input=flute.wav minHz=200 maxHz=2500 output=flute.f0.csv'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args);
    if (args.minHz >= args.maxHz) throw new Error('minHz must be below maxHz');
    let x = monoOf(a.ch, s0, s1), sr = a.sr;
    const D = Math.floor(sr / Math.max(16000, args.maxHz * 8));
    if (D >= 2) { x = resample(x, 1 / D, 8); sr /= D; }
    const { times, f0, clarity, window } = yin(x, sr, { fmin: args.minHz, fmax: args.maxHz, hop: Math.max(1, Math.round(args.hop * sr)), threshold: args.threshold });
    if (!times.length) throw new Error(`the selection (${r((s1 - s0) / a.sr, 3)} s) is shorter than one analysis window (${r(window / sr, 3)} s at minHz=${args.minHz}); raise minHz or use a longer range`);
    const t0 = s0 / a.sr, voiced = []; for (let i = 0; i < f0.length; i++) if (f0[i] > 0) voiced.push(f0[i]);
    // notes: runs of frames on the same semitone (bridging gaps of ≤ 2 frames), at least 3 frames long
    const notes = []; let cur = null; const hopS = times.length > 1 ? times[1] - times[0] : args.hop;
    const close = () => { if (cur && cur.count >= 3) { cur.hz.sort((p, q) => p - q); const hz = cur.hz[cur.hz.length >> 1], nt = noteOf(hz, args.a4); notes.push({ start: r(t0 + cur.start - hopS / 2, 3), end: r(t0 + cur.end + hopS / 2, 3), note: nt.note, hz: r(hz, 2), cents: nt.cents }); } cur = null; };
    for (let i = 0; i < f0.length; i++) {
      if (!(f0[i] > 0)) { if (cur && times[i] - cur.end > hopS * 2.5) close(); continue; }
      const m = noteOf(f0[i], args.a4).midi;
      if (cur && cur.midi === m) { cur.end = times[i]; cur.count++; cur.hz.push(f0[i]); } else { close(); cur = { midi: m, start: times[i], end: times[i], count: 1, hz: [f0[i]] }; }
    }
    close();
    const res = { duration: r((s1 - s0) / a.sr, 6), method: 'YIN', analysisRate: sr, frames: f0.length, hop: r(hopS, 5), voicedFraction: r(voiced.length / f0.length, 3) };
    if (voiced.length) {
      const sorted = Float32Array.from(voiced).sort(), med = sorted[sorted.length >> 1], nt = noteOf(med, args.a4);
      Object.assign(res, { medianHz: r(med, 2), note: nt.note, cents: nt.cents, midi: nt.midi, minHz: r(sorted[0], 2), maxHz: r(sorted.at(-1), 2), meanHz: r(voiced.reduce((s, v) => s + v, 0) / voiced.length, 2) });
    } else Object.assign(res, { medianHz: null, note: null, hint: 'no periodic (voiced) frames found — the sound may be noise, silence, polyphonic, or outside minHz…maxHz' });
    res.notes = notes.slice(0, 100); res.noteCount = notes.length;
    const step = args.maxPoints ? Math.max(1, Math.ceil(f0.length / args.maxPoints)) : 0;
    res.track = []; if (step) for (let i = 0; i < f0.length; i += step) res.track.push({ t: r(t0 + times[i], 3), hz: f0[i] > 0 ? r(f0[i], 1) : null, note: f0[i] > 0 ? noteOf(f0[i], args.a4).note : null });
    res.truncated = notes.length > 100 || step > 1 || undefined;
    if (args.output) {
      const lines = ['time_s,f0_hz,note,cents,clarity'];
      for (let i = 0; i < f0.length; i++) { const nt = f0[i] > 0 ? noteOf(f0[i], args.a4) : null; lines.push(`${(t0 + times[i]).toFixed(4)},${nt ? f0[i].toFixed(2) : ''},${nt ? nt.note : ''},${nt ? nt.cents : ''},${clarity[i].toFixed(3)}`); }
      res.output = await vfs.write(args.output, lines.join('\n') + '\n', { mime: 'text/csv', meta: { rows: f0.length } });
    }
    return res;
  },
});

/** onset envelope with the detection-latency correction applied to times: {env, rate, bias} */
function envelopeOf(x, sr) { const e = onsetEnvelope(x, sr, 200); return { ...e, bias: ONSET_BIAS * e.fftSize / sr - e.lead / e.rate }; }
// A transient first shows in the frame whose Hann window just reaches it; the flux peak leads the true onset by ≈ this fraction of the window.
const ONSET_BIAS = 0.36;
function pickOnsets(env, rate, threshold, minGap) {
  let max = 0; for (const v of env) if (v > max) max = v;
  if (!(max > 0)) return [];
  const pre = Math.round(rate * 0.1), post = Math.round(rate * 0.05), loc = Math.max(1, Math.round(rate * 0.03)), gap = Math.max(1, Math.round(minGap * rate)), out = [];
  for (let i = 0; i < env.length - 1; i++) {
    const v = env[i]; let isMax = v > 0;
    for (let j = Math.max(0, i - loc); j <= Math.min(env.length - 1, i + loc); j++) if (env[j] > v) { isMax = false; break; }
    if (!isMax) continue;
    let m = 0, c = 0; for (let j = Math.max(0, i - pre); j <= Math.min(env.length - 1, i + post); j++) { m += env[j]; c++; }
    if (v / max < m / c / max + threshold) continue;
    if (out.length && i - out.at(-1).i < gap) { if (v > out.at(-1).v) out[out.length - 1] = { i, v }; continue; }
    out.push({ i, v });
  }
  return out.map((o) => ({ frame: o.i, strength: o.v / max }));
}
register({
  name: 'audio.onsets', readOnly: true,
  description: 'Detect note/drum/word onsets (moments where new energy appears) by spectral flux. Returns onset times in seconds with a relative strength 0…1 (capped at max), their count and the median gap between them. Timing is accurate to roughly ±10 ms. Use for counting events, slicing, or checking rhythm; for a tempo figure use audio.tempo.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      threshold: { type: 'number', default: 0.1, minimum: 0.005, maximum: 1, description: 'How far above the local average (as a fraction of the strongest onset) a peak must rise; lower = more onsets' },
      minGap: { type: 'number', default: 0.05, minimum: 0.01, maximum: 5, description: 'Minimum seconds between reported onsets' },
      max: { type: 'integer', default: 200, minimum: 1, maximum: 500, description: 'Most onsets to return' },
    },
    required: ['input'],
  },
  examples: ['audio.onsets input=drums.wav'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args), x = monoOf(a.ch, s0, s1);
    const e = envelopeOf(x, a.sr), found = pickOnsets(e.env, e.rate, args.threshold, args.minGap);
    const times = found.map((o) => Math.max(0, o.frame / e.rate + e.bias) + s0 / a.sr);
    const gaps = []; for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
    return { duration: r((s1 - s0) / a.sr, 6), count: found.length, medianInterval: gaps.length ? r(percentile(gaps, 0.5), 4) : null,
      onsets: found.slice(0, args.max).map((o, i) => ({ t: r(times[i], 3), strength: r(o.strength, 3) })), truncated: found.length > args.max || undefined, method: 'spectral flux, 5 ms frames' };
  },
});

register({
  name: 'audio.tempo', readOnly: true,
  description: 'Estimate tempo in beats per minute from the autocorrelation of the onset-strength envelope, with a preference for tempi near 120 BPM when a rhythm is ambiguous between a tempo and its double/half. Returns bpm, a 0…1 confidence, alternative candidates, the beat period and an estimated beat grid (first 64 beat times). Needs a few seconds of rhythmic material; half/double-time errors are the usual failure, so check the candidates.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      minBpm: { type: 'number', default: 50, minimum: 20, maximum: 300, description: 'Slowest tempo considered' },
      maxBpm: { type: 'number', default: 220, minimum: 30, maximum: 400, description: 'Fastest tempo considered' },
    },
    required: ['input'],
  },
  examples: ['audio.tempo input=loop.wav'],
  async run(args) {
    if (args.minBpm >= args.maxBpm) throw new Error('minBpm must be below maxBpm');
    const a = await load(args.input), [s0, s1] = range(a, args), x = monoOf(a.ch, s0, s1);
    const { env, rate, bias } = envelopeOf(x, a.sr), n = env.length;
    const lagMin = Math.max(2, Math.floor(rate * 60 / args.maxBpm)), lagMax = Math.min(Math.ceil(rate * 60 / args.minBpm), Math.floor(n / 3)); // a tempo needs at least three beat periods of audio
    if (n < lagMin * 3) throw new Error(`the selection (${r((s1 - s0) / a.sr, 2)} s) is too short to estimate a tempo; give at least ${r(3 * 60 / args.maxBpm + 0.2, 1)} s, ideally 5 s or more`);
    // remove the slow trend, keep the positive part
    const e = new Float32Array(n), half = Math.round(rate * 0.5); let acc = 0; const cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) { acc += env[i]; cs[i + 1] = acc; }
    for (let i = 0; i < n; i++) { const lo = Math.max(0, i - half), hi = Math.min(n, i + half + 1); e[i] = Math.max(0, env[i] - (cs[hi] - cs[lo]) / (hi - lo)); }
    const L = Math.min(n - 2, lagMax * 4 + 8), acf = new Float64Array(L + 1);
    for (let l = 0; l <= L; l++) { let s = 0; for (let i = 0; i + l < n; i++) s += e[i] * e[i + l]; acf[l] = s / (n - l); }
    if (!(acf[0] > 0)) return { bpm: null, confidence: 0, note: 'no onsets found (silence or a steady tone)' };
    const interp = (l) => { if (l < 1 || l >= L) return { lag: l, v: acf[l] }; const p = acf[l - 1], q = acf[l], s = acf[l + 1], den = p - 2 * q + s, d = den < 0 ? 0.5 * (p - s) / den : 0; return { lag: l + d, v: q - 0.25 * (p - s) * d }; };
    const cands = [];
    for (let l = lagMin; l <= Math.min(lagMax, L - 1); l++) {
      if (!(acf[l] > acf[l - 1] && acf[l] >= acf[l + 1]) || acf[l] <= 0) continue;
      const bpm = 60 * rate / l, prior = Math.exp(-0.5 * (Math.log2(bpm / 120)) ** 2);
      cands.push({ l, score: acf[l] / acf[0] * prior, strength: acf[l] / acf[0] });
    }
    if (!cands.length) return { bpm: null, confidence: 0, note: `no periodicity found between ${r(60 * rate / lagMax, 1)} and ${args.maxBpm} BPM (slower tempi need a longer excerpt: at least three beats)` };
    cands.sort((p, q) => q.score - p.score);
    if (cands[0].strength < 0.1) return { bpm: null, confidence: r(Math.max(0, cands[0].strength), 3), weakestGuess: r(60 * rate / cands[0].l, 1), note: 'no clear beat: the onset envelope is not periodic enough (autocorrelation peak below 0.1) — a steady tone, noise, speech or free-time music' };
    // near-tie between a tempo and its double (nothing in the signal marks every other beat): take the faster, which is the actual period
    for (const c of cands.slice(1)) { const ratio = cands[0].l / c.l; if (c.score >= 0.9 * cands[0].score && c.strength >= 0.95 * cands[0].strength && Math.abs(ratio - Math.round(ratio)) < 0.06 && Math.round(ratio) >= 2) { cands.splice(cands.indexOf(c), 1); cands.unshift(c); break; } }
    const refine = (l) => { // use the peak at the highest clear multiple of the lag for a finer estimate
      let best = interp(l).lag;
      for (let m = 2; m <= 4; m++) { const c = Math.round(best * m); if (c + m + 1 > L) break; let pk = -1, pv = -Infinity; for (let j = c - m - 1; j <= c + m + 1; j++) if (acf[j] > pv) { pv = acf[j]; pk = j; } if (pk <= 0 || pv < 0.5 * acf[l] || !(acf[pk] >= acf[pk - 1] && acf[pk] >= acf[pk + 1])) break; best = interp(pk).lag / m; }
      return best;
    };
    const lag = refine(cands[0].l), bpm = 60 * rate / lag;
    // beat phase: comb of the period over the envelope
    let bestPhase = 0, bestSum = -1;
    for (let ph = 0; ph < Math.floor(lag); ph++) { let s = 0; for (let t = ph; t < n; t += lag) s += e[Math.round(t)] || 0; if (s > bestSum) { bestSum = s; bestPhase = ph; } }
    const beats = []; for (let t = bestPhase; t < n && beats.length < 64; t += lag) beats.push(r(Math.max(0, t / rate + bias) + s0 / a.sr, 3));
    const total = Math.floor((n - bestPhase) / lag) + 1;
    return { bpm: r(bpm, 2), confidence: r(Math.max(0, Math.min(1, cands[0].strength)), 3), beatPeriod: r(lag / rate, 4),
      candidates: cands.slice(0, 4).map((c) => ({ bpm: r(60 * rate / refine(c.l), 2), strength: r(c.strength, 3) })),
      firstBeat: beats[0], beatCount: total, beats, truncated: total > beats.length || undefined, duration: r((s1 - s0) / a.sr, 6), method: 'onset-envelope autocorrelation, log-normal prior centred on 120 BPM' };
  },
});

// ═══════════════════════════════════════════════════════════ synth ══
const DTMF_ROWS = [697, 770, 852, 941], DTMF_COLS = [1209, 1336, 1477, 1633], DTMF_KEYS = ['123A', '456B', '789C', '*0#D'];
const MORSE = { A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
  0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', "'": '.----.', '!': '-.-.--', '/': '-..-.', '(': '-.--.', ')': '-.--.-', '&': '.-...', ':': '---...', ';': '-.-.-.', '=': '-...-', '+': '.-.-.', '-': '-....-', _: '..--.-', '"': '.-..-.', $: '...-..-', '@': '.--.-.' };
const MORSE_REV = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]));
const SYNTH_TYPES = ['sine', 'square', 'saw', 'triangle', 'sweep', 'white', 'pink', 'brown', 'dtmf', 'morse', 'notes', 'clicks', 'impulse', 'silence'];
function polyblep(t, dt) { if (t < dt) { t /= dt; return t + t - t * t - 1; } if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; } return 0; }
/** one oscillator sample at phase ph ∈ [0,1) with phase increment dt */
function osc(wave, ph, dt, bl) {
  switch (wave) {
    case 'square': return (ph < 0.5 ? 1 : -1) + (bl ? polyblep(ph, dt) - polyblep((ph + 0.5) % 1, dt) : 0);
    case 'saw': return 2 * ph - 1 - (bl ? polyblep(ph, dt) : 0);
    case 'triangle': return 1 - 4 * Math.abs(((ph + 0.25) % 1) - 0.5);
    default: return Math.sin(2 * Math.PI * ph);
  }
}
/** add a gated tone burst (sum of freqs) with raised-cosine ramps into buf */
function burst(buf, sr, at, len, freqs, amp, rampS, wave = 'sine', bl = true) {
  const n0 = Math.round(at * sr), n = Math.round(len * sr), ramp = Math.max(1, Math.min(Math.round(rampS * sr), n >> 1));
  for (const f of freqs) {
    const dt = f / sr; let ph = 0;
    for (let i = 0; i < n && n0 + i < buf.length; i++) {
      let g = 1; if (i < ramp) g = 0.5 - 0.5 * Math.cos(Math.PI * i / ramp); else if (i >= n - ramp) g = 0.5 - 0.5 * Math.cos(Math.PI * (n - i) / ramp);
      buf[n0 + i] += amp * g * osc(wave, ph, dt, bl); ph += dt; if (ph >= 1) ph -= 1;
    }
  }
}
register({
  name: 'audio.synth',
  description: 'Generate a test or signalling sound as WAV, fully deterministic (same args + seed = same samples). type: sine | square | saw | triangle (frequency), sweep (chirp from frequency to endFrequency, linear or log), white | pink | brown noise, dtmf (telephone keypad tones from text such as "0123#"), morse (text → Morse code at wpm), notes (melody/chords from note names, e.g. "C4 E4 G4 C4+E4+G4:2"), clicks (metronome at bpm), impulse (single full-level sample), silence. level sets the peak in dBFS. Use to make known-answer signals for testing other tools, or audible cues.',
  schema: {
    properties: {
      type: { type: 'string', enum: SYNTH_TYPES, default: 'sine', description: 'Signal kind' },
      duration: { type: 'number', minimum: 0.001, maximum: 3600, description: 'Length in seconds (default 1; for dtmf, morse and notes the length follows from the content and this is ignored)' },
      frequency: { type: 'number', minimum: 0.01, description: 'Frequency in Hz: tone pitch, sweep start, morse tone (default 700) or click tone (default 1000). Default 440. A note name is also accepted through "notes"' },
      endFrequency: { type: 'number', minimum: 0.01, description: 'sweep: final frequency in Hz (default: 0.45 × sample rate)' },
      sweep: { type: 'string', enum: ['linear', 'log'], default: 'linear', description: 'sweep: frequency rises linearly (straight line on a linear spectrogram) or exponentially (straight on a log one)' },
      level: { type: 'number', default: -6, minimum: -120, maximum: 0, description: 'Peak level in dBFS (−6 → amplitude 0.501). Noise is scaled so its largest sample hits this level' },
      text: { type: 'string', description: 'dtmf: keys 0-9 A-D * # (space or comma = pause). morse: the message (letters, digits, common punctuation; space = word gap)' },
      notes: { type: 'string', description: 'notes: space-separated tokens. A token is a note (A4, C#3, Bb2) or a frequency in Hz, several joined by + for a chord, R for a rest, with optional :beats length (default 1). Example: "E4 D4 C4:2 R C4+E4+G4:4"' },
      wave: { type: 'string', enum: ['sine', 'square', 'saw', 'triangle'], default: 'sine', description: 'notes: oscillator shape' },
      bpm: { type: 'number', default: 120, minimum: 10, maximum: 600, description: 'notes: beats per minute (one beat per token unless :beats is given). clicks: clicks per minute' },
      toneMs: { type: 'number', default: 100, minimum: 20, maximum: 5000, description: 'dtmf: length of each key tone in milliseconds' },
      gapMs: { type: 'number', default: 100, minimum: 10, maximum: 5000, description: 'dtmf: silence between key tones in milliseconds' },
      wpm: { type: 'number', default: 20, minimum: 3, maximum: 60, description: 'morse: speed in words per minute (dot = 1200 ÷ wpm ms, PARIS timing)' },
      bandlimited: { type: 'boolean', default: true, description: 'square/saw: suppress aliasing with polyBLEP (peaks may overshoot the level by under 1 dB). false = naive, exact ±level steps' },
      fadeMs: { type: 'number', default: 0, minimum: 0, maximum: 60000, description: 'Fade the start and end by this many milliseconds (tones, sweep, noise) to avoid edge clicks' },
      seed: { type: 'integer', default: 1, description: 'Random seed for the noise types' },
      sampleRate: { type: 'integer', default: 48000, minimum: 1000, maximum: 384000, description: 'Sample rate in Hz' },
      channels: { type: 'integer', default: 1, minimum: 1, maximum: 2, description: '1 = mono, 2 = stereo with identical channels' },
      output: { type: 'string', description: 'VFS path to write (default: <type>.wav)' },
      format: OUT.format, bitDepth: { ...OUT.bitDepth, description: 'WAV sample format: 16 (default) or 24-bit PCM, 32 = float' }, bitrate: OUT.bitrate,
    },
  },
  examples: ['audio.synth type=sine frequency=440 duration=2 level=-6', 'audio.synth type=sweep frequency=100 endFrequency=8000 duration=5', 'audio.synth type=dtmf text=555-0199', 'audio.synth type=morse text="CQ CQ DE K1ABC" wpm=18', 'audio.synth type=notes notes="C4 E4 G4 C4+E4+G4:2"'],
  async run(args) {
    const sr = args.sampleRate, amp = lin(args.level), type = args.type, nyq = sr / 2;
    const f0 = args.frequency ?? (type === 'morse' ? 700 : type === 'clicks' ? 1000 : 440);
    if (['sine', 'square', 'saw', 'triangle', 'sweep', 'morse', 'clicks'].includes(type) && f0 >= nyq) throw new Error(`frequency ${f0} Hz must be below the Nyquist frequency ${nyq} Hz (sampleRate ÷ 2)`);
    let x, info = {};
    const dur = args.duration ?? 1, alloc = (seconds) => { checkSize(seconds * sr, args.channels, 'the requested signal'); return new Float32Array(Math.max(1, Math.round(seconds * sr))); };
    if (['sine', 'square', 'saw', 'triangle'].includes(type)) {
      x = alloc(dur); const dt = f0 / sr;
      if (type === 'sine') { const w = 2 * Math.PI * dt; for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin(w * i); }
      else for (let i = 0; i < x.length; i++) { const ph = (i * dt) % 1; x[i] = amp * osc(type, ph, dt, args.bandlimited); }
      info = { frequency: f0 };
    } else if (type === 'sweep') {
      x = alloc(dur); const f1 = args.endFrequency ?? 0.45 * sr, T = x.length / sr;
      if (f1 >= nyq) throw new Error(`endFrequency ${f1} Hz must be below the Nyquist frequency ${nyq} Hz`);
      if (args.sweep === 'log') { const k = f1 / f0, c = 2 * Math.PI * f0 * T / Math.log(k); for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin(k === 1 ? 2 * Math.PI * f0 * i / sr : c * (k ** (i / x.length) - 1)); }
      else for (let i = 0; i < x.length; i++) { const t = i / sr; x[i] = amp * Math.sin(2 * Math.PI * (f0 * t + (f1 - f0) * t * t / (2 * T))); }
      info = { frequency: f0, endFrequency: f1, sweep: args.sweep };
    } else if (['white', 'pink', 'brown'].includes(type)) {
      x = alloc(dur); const rnd = prng(args.seed); let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, acc = 0;
      for (let i = 0; i < x.length; i++) {
        const w = rnd() * 2 - 1;
        if (type === 'white') x[i] = w;
        else if (type === 'pink') { // Paul Kellet's filter: −3 dB/octave within ±0.05 dB above 9 Hz at 44.1 kHz
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
          x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
        } else { acc = 0.999 * acc + w * 0.02; x[i] = acc; } // leaky integrator: −6 dB/octave
      }
      let pk = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > pk) pk = v; }
      const g = pk > 0 ? amp / pk : 0; for (let i = 0; i < x.length; i++) x[i] *= g;
      info = { seed: args.seed };
    } else if (type === 'dtmf') {
      const text = (args.text ?? '').toUpperCase(); if (!text.trim()) throw new Error('type=dtmf needs text, e.g. text="0123456789*#"');
      const tone = args.toneMs / 1000, gap = args.gapMs / 1000, ev = []; let t = gap;
      for (const ch of text) {
        if (ch === ' ' || ch === ',' || ch === '-') { if (ch !== '-') t += tone + gap; continue; }
        const row = DTMF_KEYS.findIndex((k) => k.includes(ch)); if (row < 0) throw new Error(`"${ch}" is not a DTMF key — allowed: 0-9 A-D * # (space or comma = pause, - is ignored)`);
        ev.push({ t, f: [DTMF_ROWS[row], DTMF_COLS[DTMF_KEYS[row].indexOf(ch)]] }); t += tone + gap;
      }
      x = alloc(t); for (const e of ev) burst(x, sr, e.t, tone, e.f, amp / 2, 0.003);
      info = { digits: text.replace(/[^0-9A-D*#]/g, ''), keys: ev.length, toneMs: args.toneMs, gapMs: args.gapMs };
    } else if (type === 'morse') {
      const text = (args.text ?? '').toUpperCase().replace(/\s+/g, ' ').trim(); if (!text) throw new Error('type=morse needs text');
      const dot = 1.2 / args.wpm, ev = []; let t = dot * 3, code = [];
      for (const [i, ch] of [...text].entries()) {
        if (ch === ' ') { t += dot * 4; code.push('/'); continue; } // 3 (letter gap already added) + 4 = 7 dots
        const m = MORSE[ch]; if (!m) throw new Error(`"${ch}" has no Morse code here — allowed: A-Z 0-9 . , ? ' ! / ( ) & : ; = + - _ " $ @ and space`);
        for (const s of m) { const len = s === '.' ? dot : 3 * dot; ev.push({ t, len }); t += len + dot; }
        t += dot * 2; code.push(m); void i;
      }
      x = alloc(t + dot); for (const e of ev) burst(x, sr, e.t, e.len, [f0], amp, Math.min(0.005, dot / 5));
      info = { text, morse: code.join(' ').slice(0, 400), wpm: args.wpm, dotMs: r(dot * 1000, 2), frequency: f0 };
    } else if (type === 'notes') {
      const toks = (args.notes ?? '').split(/[\s,]+/).filter(Boolean); if (!toks.length) throw new Error('type=notes needs notes, e.g. notes="C4 E4 G4 C4+E4+G4:2"');
      if (toks.length > 2000) throw new Error('at most 2000 note tokens');
      const beat = 60 / args.bpm, ev = []; let t = 0;
      for (const tok of toks) {
        const [names, beatsS] = tok.split(':'), beats = beatsS === undefined ? 1 : Number(beatsS);
        if (!(beats > 0)) throw new Error(`bad length in "${tok}" — write NOTE:beats with beats > 0, e.g. C4:2 or G3:0.5`);
        if (!/^(r|-|_)$/i.test(names)) {
          const fr = names.split('+').map((nm) => { const hz = noteToHz(nm) ?? (Number(nm) > 0 ? Number(nm) : null); if (!hz) throw new Error(`cannot read note "${nm}" in "${tok}" — use names like A4, C#3, Bb2, a frequency in Hz, or R for a rest`); if (hz >= nyq) throw new Error(`note "${nm}" (${r(hz, 1)} Hz) is above the Nyquist frequency`); return hz; });
          ev.push({ t, len: beats * beat, fr });
        }
        t += beats * beat;
      }
      x = alloc(t); for (const e of ev) burst(x, sr, e.t, e.len, e.fr, amp / e.fr.length, 0.012, args.wave, args.bandlimited);
      info = { tokens: toks.length, sounding: ev.length, bpm: args.bpm, wave: args.wave };
    } else if (type === 'clicks') {
      x = alloc(dur); const period = 60 / args.bpm, len = Math.min(0.03, period / 2); let count = 0;
      for (let t = 0; t < dur - 1e-9; t += period, count++) { const n0 = Math.round(t * sr), n = Math.round(len * sr); for (let i = 0; i < n && n0 + i < x.length; i++) x[n0 + i] = amp * Math.cos(2 * Math.PI * f0 * i / sr) * Math.exp(-i / (0.005 * sr)); }
      info = { bpm: args.bpm, clicks: count, firstClick: 0, clickHz: f0 };
    } else if (type === 'impulse') { x = alloc(dur); x[0] = amp; }
    else x = alloc(dur);
    if (args.fadeMs && !['dtmf', 'morse', 'notes', 'clicks', 'impulse', 'silence'].includes(type)) { const nf = Math.min(x.length >> 1, Math.round(args.fadeMs / 1000 * sr)); for (let i = 0; i < nf; i++) { const g = 0.5 - 0.5 * Math.cos(Math.PI * i / nf); x[i] *= g; x[x.length - 1 - i] *= g; } }
    const chs = args.channels === 2 ? [x, x] : [x];
    return { ...(await writeOut(chs, sr, args, `${type}.wav`, null, 16)), type, duration: r(x.length / sr, 6), level: args.level, ...info };
  },
});

// ══════════════════════════════════════════════════ dtmf and morse ══
register({
  name: 'audio.dtmf', readOnly: true,
  description: 'Decode DTMF (telephone keypad) tones with Goertzel filters: returns the key string (0-9 A-D * #) and each key\'s start/end time. Tones should last at least ~40 ms with ~30 ms between repeats of the same key. Round-trips with audio.synth type=dtmf.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      minLevelDb: { type: 'number', default: -45, minimum: -90, maximum: 0, description: 'Ignore tone pairs quieter than this (dB re full scale, per tone)' },
      maxTwistDb: { type: 'number', default: 10, minimum: 1, maximum: 30, description: 'Largest allowed level difference between the low and high tone of a key' },
    },
    required: ['input'],
  },
  examples: ['audio.dtmf input=call.wav'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args), x = monoOf(a.ch, s0, s1), sr = a.sr;
    const N = Math.round(sr * 0.03), hop = Math.max(1, Math.round(N / 4)), win = windowFn('hamming', N); let w2 = 0, w1 = 0; for (const v of win) { w2 += v * v; w1 += v; }
    const minP = lin(args.minLevelDb) ** 2, seq = [];
    for (let s = 0; s + N <= x.length; s += hop) {
      let e = 0; for (let i = 0; i < N; i++) { const v = x[s + i] * win[i]; e += v * v; }
      const total = 2 * e / w2; let key = null;
      if (total > minP) {
        const rp = DTMF_ROWS.map((f) => goertzel(x, s, N, f, sr, win)), cp = DTMF_COLS.map((f) => goertzel(x, s, N, f, sr, win));
        const best = (p) => { let bi = 0; for (let i = 1; i < 4; i++) if (p[i] > p[bi]) bi = i; let second = 0; for (let i = 0; i < 4; i++) if (i !== bi && p[i] > second) second = p[i]; return { i: bi, p: p[bi], second }; };
        const R = best(rp), C = best(cp);
        // Goertzel output is amplitude² of a sine; total is the windowed signal power ×2 (so one sine of amplitude A gives A² in both)
        const ok = R.p > minP && C.p > minP && Math.abs(10 * Math.log10(R.p / C.p)) <= args.maxTwistDb && R.second < R.p * 0.2 && C.second < C.p * 0.2 && (R.p + C.p) > 0.6 * total * (w1 * w1 / (N * w2));
        if (ok) key = DTMF_KEYS[R.i][C.i];
      }
      seq.push(key);
    }
    const events = []; let cur = null;
    const flush = () => { if (cur && cur.count >= 2) events.push(cur); cur = null; };
    seq.forEach((k, i) => {
      if (k && cur && cur.key === k && i - cur.last <= 2) { cur.last = i; cur.count++; }
      else if (k) { flush(); cur = { key: k, first: i, last: i, count: 1 }; }
      else if (cur && i - cur.last > 2) flush();
    });
    flush();
    const t0 = s0 / sr, tm = (i) => (i * hop + N / 2) / sr + t0;
    return { digits: events.map((e) => e.key).join(''), count: events.length, events: events.slice(0, 200).map((e) => ({ key: e.key, start: r(tm(e.first) - N / (4 * sr), 3), end: r(tm(e.last) + N / (4 * sr), 3) })),
      truncated: events.length > 200 || undefined, duration: r((s1 - s0) / sr, 6), method: 'Goertzel, 30 ms Hamming blocks, 7.5 ms hop; times ±15 ms' };
  },
});

register({
  name: 'audio.morse', readOnly: true,
  description: 'Decode Morse code (CW: an on/off keyed tone) to text. Finds the tone frequency and keying speed automatically (or take frequency / wpm as hints), then classifies dots, dashes and letter/word gaps. Returns the text, the dot-dash transcription, estimated WPM and tone frequency. Works on clean or moderately noisy machine-timed code; hand-sent code with irregular timing may decode with errors ("?" marks unknown symbols). Round-trips with audio.synth type=morse.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio file' },
      ...RANGE,
      frequency: { type: 'number', minimum: 50, maximum: 20000, description: 'Tone frequency in Hz (default: the strongest spectral peak between 200 and 4000 Hz)' },
      wpm: { type: 'number', minimum: 2, maximum: 80, description: 'Sending speed in words per minute (default: estimated from the mark lengths)' },
    },
    required: ['input'],
  },
  examples: ['audio.morse input=cw.wav'],
  async run(args) {
    const a = await load(args.input), [s0, s1] = range(a, args), x = monoOf(a.ch, s0, s1), sr = a.sr;
    let f = args.frequency;
    if (!f) { const { p, binHz } = averageSpectrum(x, sr, 4096, 'hann'); const lo = Math.ceil(200 / binHz), hi = Math.min(p.length - 2, Math.floor(4000 / binHz)); const pk = spectralPeaks(p.subarray(0, hi + 2), binHz, 1, 200, lo, true)[0]; if (!pk) throw new Error('no tone found between 200 and 4000 Hz; pass frequency=<Hz> if the tone lies elsewhere'); f = pk.hz; }
    if (f >= sr / 2) throw new Error(`frequency ${f} Hz is above the Nyquist frequency of this file`);
    const N = Math.max(8, Math.round(sr * 0.008)), hop = Math.max(1, Math.round(sr * 0.002)), win = windowFn('hann', N), frames = Math.max(0, Math.floor((x.length - N) / hop) + 1);
    if (frames < 5) throw new Error('the selection is too short to hold Morse code');
    const env = new Float32Array(frames); for (let i = 0; i < frames; i++) env[i] = Math.sqrt(goertzel(x, i * hop, N, f, sr, win));
    const top = percentile(env, 0.995);
    if (!(top > 1e-4)) throw new Error(`no keyed tone found at ${r(f, 1)} Hz (level below −80 dB)`);
    const hiT = top * 0.5, loT = top * 0.35, runs = []; let on = false, start = 0;
    for (let i = 0; i < frames; i++) { const v = env[i]; if (!on && v > hiT) { runs.push({ on: false, len: i - start }); on = true; start = i; } else if (on && v < loT) { runs.push({ on: true, len: i - start }); on = false; start = i; } }
    runs.push({ on, len: frames - start });
    const dt = hop / sr, marks = runs.filter((q) => q.on).map((q) => q.len * dt);
    if (!marks.length) throw new Error('no key-down marks found');
    const inner = runs.slice(1, -1).filter((q) => !q.on).map((q) => q.len * dt);
    let unit;
    if (args.wpm) unit = 1.2 / args.wpm;
    else {
      let c1 = Math.min(...marks), c2 = Math.max(...marks);
      for (let it = 0; it < 20; it++) { let s1m = 0, n1 = 0, s2m = 0, n2 = 0; for (const m of marks) { if (Math.abs(Math.log(m / c1)) <= Math.abs(Math.log(m / c2))) { s1m += m; n1++; } else { s2m += m; n2++; } } if (n1) c1 = s1m / n1; if (n2) c2 = s2m / n2; }
      if (c2 / c1 > 1.8) unit = (c1 + c2 / 3) / 2;
      else { const m = marks.reduce((s, v) => s + v, 0) / marks.length, g = inner.length ? Math.min(...inner) : m; unit = m / g > 2 ? m / 3 : m; } // one mark length only: dashes if marks are ≈3× the shortest gap
    }
    if (!args.wpm) { // the threshold shortens marks and lengthens gaps by the same amount: average dots with intra-character gaps
      const dots = marks.filter((m) => m < 2 * unit), gaps1 = inner.filter((g) => g < 2 * unit), mean = (v) => v.reduce((s, q) => s + q, 0) / v.length;
      if (dots.length && gaps1.length) unit = (mean(dots) + mean(gaps1)) / 2;
    }
    const letters = []; let sym = '', text = '', unknown = 0;
    const endLetter = () => { if (!sym) return; const ch = MORSE_REV[sym]; if (!ch) unknown++; text += ch || '?'; letters.push(sym); sym = ''; };
    runs.forEach((q, i) => {
      const d = q.len * dt;
      if (q.on) sym += d >= 2 * unit ? '-' : '.';
      else if (i > 0 && i < runs.length - 1) { if (d >= 5 * unit) { endLetter(); text += ' '; letters.push('/'); } else if (d >= 2 * unit) endLetter(); }
    });
    endLetter();
    return { text: text.slice(0, 2000), morse: letters.join(' ').slice(0, 2000), characters: text.length, unknownSymbols: unknown, wpm: r(1.2 / unit, 1), dotMs: r(unit * 1000, 1), frequency: r(f, 1), marks: marks.length,
      truncated: text.length > 2000 || undefined, duration: r((s1 - s0) / sr, 6), note: unknown ? '"?" = a dot-dash group that is not a known character (timing or noise)' : undefined };
  },
});

// ═════════════════════════════════════════════ instruments · music ══
const SYN = (def, level = -3) => ({
  level: { type: 'number', default: level, minimum: -120, maximum: 0, description: 'Peak level of the result in dBFS (the mix is scaled so its largest sample lands here)' },
  sampleRate: { type: 'integer', default: 48000, minimum: 8000, maximum: 192000, description: 'Sample rate in Hz' },
  seed: { type: 'integer', default: 1, description: 'Random seed (same args + seed = same samples)' },
  output: { type: 'string', description: `VFS path to write (default: ${def})` },
  format: OUT.format, bitDepth: { ...OUT.bitDepth, description: 'WAV sample format: 16 (default) or 24-bit PCM, 32 = float' }, bitrate: OUT.bitrate,
});
const INST_LIST = INSTRUMENT_NAMES.map((k) => `${k} (${INSTRUMENTS[k].about})`).join(', ');
const SCORE_HELP = 'Space-separated tokens: a note (A4, C#3, Bb2) or a frequency in Hz; several joined by + sound together; R is a rest; :beats sets the length (default 1; fractions like 1/3 work); @velocity sets loudness 0…1; | bar lines are ignored. Example: "E4:0.5 D4:0.5 C4:2 R C4+E4+G4:4@0.6"';
const fracOf = (s) => { const m = /^(\d*\.?\d+)(?:\/(\d*\.?\d+))?$/.exec(s); return m ? Number(m[1]) / (m[2] ? Number(m[2]) : 1) : NaN; };
/** score text → {events: [{at, beats, fr: [Hz], vel}], beats} (times in beats) */
function parseScore(text, { a4 = 440, transpose = 0, nyq = 24000, what = 'notes' } = {}) {
  const toks = String(text ?? '').split(/[\s,|]+/).filter(Boolean);
  if (!toks.length) throw new Error(`${what} is empty — ${SCORE_HELP}`);
  if (toks.length > 5000) throw new Error('at most 5000 note tokens per track');
  const events = [], k = 2 ** (transpose / 12); let at = 0;
  for (const tok of toks) {
    const m = /^([^:@]+)(?::([^@]+))?(?:@(.+))?$/.exec(tok), beats = m?.[2] === undefined ? 1 : fracOf(m[2]), vel = m?.[3] === undefined ? 0.8 : Number(m[3]);
    if (!m || !(beats > 0)) throw new Error(`bad length in "${tok}" — write NOTE:beats with beats > 0, e.g. C4:2, G3:0.5 or A4:1/3`);
    if (!(vel > 0 && vel <= 1)) throw new Error(`bad velocity in "${tok}" — write NOTE@v with 0 < v ≤ 1, e.g. C4@0.5`);
    if (!/^(r|-|_)$/i.test(m[1])) {
      const fr = m[1].split('+').map((nm) => {
        const hz = noteToHz(nm, a4) ?? (Number(nm) > 0 ? Number(nm) : null);
        if (!hz) throw new Error(`cannot read note "${nm}" in "${tok}" — use names like A4, C#3, Bb2, a frequency in Hz, or R for a rest`);
        if (hz * k >= nyq) throw new Error(`note "${nm}" is above half the sample rate`);
        return hz * k;
      });
      events.push({ at, beats, fr, vel });
    }
    at += beats;
  }
  return { events, beats: at };
}
/** delay the off-beat of every pair of `unit`-beat steps; sw 0 = straight, 1 = triplet feel */
const swung = (t, sw, unit) => { if (!sw) return t; const p = t / (2 * unit), k = Math.floor(p), f = p - k, s = 0.5 + sw / 6; return (k + (f < 0.5 ? f * 2 * s : s + (f - 0.5) * 2 * (1 - s))) * 2 * unit; };
/** score → placements [{at (s), x, g}] and the length in seconds */
function playScore(score, inst, sr, { bpm, swing = 0, gate = 0.92, rnd, over = {} }) {
  const beat = 60 / bpm, cache = new Map(), parts = []; let end = score.beats * beat;
  for (const e of score.events) {
    const at = swung(e.at, swing, 0.5) * beat, hold = Math.max(0.012, (swung(e.at + e.beats, swing, 0.5) * beat - at) * gate - (e.strum || 0));
    for (const hz of e.fr) {
      const key = `${hz.toFixed(3)}|${hold.toFixed(4)}|${e.vel}`; let x = cache.get(key);
      if (!x) { x = renderNote(inst, hz, hold, e.vel, sr, rnd, over); cache.set(key, x); }
      parts.push({ at: at + (e.strum || 0), x, g: 1 / Math.sqrt(e.fr.length) }); end = Math.max(end, at + (e.strum || 0) + x.length / sr);
    }
  }
  return { parts, seconds: end, song: score.beats * beat };
}
const DRUM_PAN = { kick: 0, snare: 0, clap: 0.1, rim: -0.25, hat: 0.3, openhat: 0.3, shaker: -0.4, lowtom: -0.45, tom: 0, hitom: 0.45, cowbell: 0.35, crash: -0.35, ride: 0.4 };
const STEP_VEL = { x: 0.8, X: 1, o: 0.4, O: 0.4, '.': 0, '-': 0, _: 0 };
function parsePattern(str, voice) {
  const steps = [];
  for (const ch of String(str).replace(/[\s|]/g, '')) { if (!(ch in STEP_VEL)) throw new Error(`bad step "${ch}" in the ${voice} pattern — use x (hit), X (accent), o (ghost note), . (rest); spaces and | are ignored`); steps.push(STEP_VEL[ch]); }
  if (!steps.length) throw new Error(`the ${voice} pattern is empty`);
  if (steps.length > 1024) throw new Error(`the ${voice} pattern has more than 1024 steps`);
  return steps;
}
/** drum patterns → placements. patterns: {voice: 'x...x...'}; shorter patterns repeat under longer ones */
function playDrums(patterns, kit, sr, { bpm, stepsPerBeat = 4, swing = 0, humanize = 0, rnd }) {
  const voices = Object.entries(patterns).filter(([, p]) => p !== undefined && p !== null && p !== '').map(([v, p]) => { if (!DRUM_VOICES.includes(v)) throw new Error(`unknown drum voice "${v}" — one of ${DRUM_VOICES.join(' | ')}`); return [v, parsePattern(p, v)]; });
  if (!voices.length) throw new Error(`no drum patterns given — pass at least one of ${DRUM_VOICES.join(', ')} as a step string such as "x...x...x...x..."`);
  const len = Math.max(...voices.map(([, s]) => s.length)), beat = 60 / bpm, stepS = (i) => swung(i / stepsPerBeat, swing, 1 / stepsPerBeat) * beat, parts = [], hatTimes = []; let hits = 0;
  const sample = new Map();
  for (const [v, steps] of voices) {
    for (let i = 0; i < len; i++) {
      const vel = steps[i % steps.length]; if (!vel) continue;
      if (!sample.has(v)) sample.set(v, drumHit(kit, v, sr, rnd));
      const at = Math.max(0, stepS(i) + (humanize ? (rnd() - 0.5) * 0.024 * humanize : 0)), g = vel * (humanize ? 1 - rnd() * 0.3 * humanize : 1);
      parts.push({ at, x: sample.get(v), g, pan: DRUM_PAN[v] || 0, voice: v }); hits++;
      if (v === 'hat' || v === 'openhat') hatTimes.push(at);
    }
  }
  hatTimes.sort((p, q) => p - q);
  for (const p of parts) if (p.voice === 'openhat') { const nx = hatTimes.find((t) => t > p.at + 1e-6); if (nx !== undefined) p.cut = nx - p.at; } // a hat chokes the ringing open hat
  const song = len / stepsPerBeat * beat;
  return { parts, song, seconds: Math.max(song, ...parts.map((p) => p.at + (p.cut ?? p.x.length / sr))), steps: len, hits, voices: voices.map(([v]) => v) };
}
/** sum placements into `nch` channels of `seconds`; each part: {at, x, g, pan?, cut?} */
function mixParts(parts, seconds, sr, nch, { gain = 1, pan = 0, into = null, offset = 0 } = {}) {
  const n = Math.ceil(seconds * sr) + 1; if (!into) checkSize(n, nch, 'the requested music');
  const chs = into || Array.from({ length: nch }, () => new Float32Array(n));
  for (const p of parts) {
    const o = Math.round((p.at + offset) * sr), pp = Math.max(-1, Math.min(1, (p.pan || 0) + pan)), g = p.g * gain;
    const gl = nch === 2 ? g * Math.SQRT2 * Math.cos((pp + 1) * Math.PI / 4) : g, gr = g * Math.SQRT2 * Math.sin((pp + 1) * Math.PI / 4);
    const fadeAt = p.cut !== undefined ? Math.round(p.cut * sr) : Infinity, len = Math.min(p.x.length, chs[0].length - o, fadeAt + 384);
    for (let i = 0; i < len; i++) { const v = p.x[i] * (i > fadeAt ? 1 - (i - fadeAt) / 384 : 1); chs[0][o + i] += v * gl; if (nch === 2) chs[1][o + i] += v * gr; }
  }
  return chs;
}
function toLevel(chs, level) { const pk = peakOf(chs), g = pk > 0 ? lin(level) / pk : 0; for (const c of chs) for (let i = 0; i < c.length; i++) c[i] *= g; return chs; }
/** blend a Freeverb tail into the mix (amount 0…1); keeps the channel count */
function withReverb(chs, sr, amount) {
  if (!(amount > 0)) return chs;
  const wet = freeverb(chs, sr, { room: 0.5 + 0.4 * amount, damp: 0.45, tail: 0.8 + 2.4 * amount }), n = wet[0].length;
  return chs.map((c, ci) => { const y = new Float32Array(n); y.set(c); const w = chs.length === 1 ? null : wet[ci]; for (let i = 0; i < n; i++) y[i] = y[i] * (1 - 0.35 * amount) + amount * (w ? w[i] : 0.5 * (wet[0][i] + wet[1][i])); return y; });
}
const trimTail = (chs, sr, floorDb = -80) => { const thr = lin(floorDb) * Math.max(1e-9, peakOf(chs)); let e = chs[0].length; while (e > 1 && chs.every((c) => Math.abs(c[e - 1]) < thr)) e--; e = Math.min(chs[0].length, e + Math.round(0.02 * sr)); return chs.map((c) => c.subarray(0, e)); };
const spanOf = (events) => { let lo = Infinity, hi = 0; for (const e of events) for (const f of e.fr) { if (f < lo) lo = f; if (f > hi) hi = f; } return hi ? { lowest: noteOf(lo)?.note, highest: noteOf(hi)?.note } : undefined; };
const VOICE_OVER = {
  attack: { type: 'number', minimum: 0, maximum: 20, description: 'Override the attack time in seconds' },
  decay: { type: 'number', minimum: 0, maximum: 30, description: 'Override the decay time in seconds' },
  sustain: { type: 'number', minimum: 0, maximum: 1, description: 'Override the sustain level 0…1' },
  release: { type: 'number', minimum: 0, maximum: 30, description: 'Override the release time in seconds (how long a note rings after it ends)' },
  cutoff: { type: 'number', minimum: 20, maximum: 20000, description: 'Low-pass cutoff in Hz for the filtered instruments (default: follows the note)' },
  resonance: { type: 'number', minimum: 0.3, maximum: 30, description: 'Filter resonance (Q); above ~5 it whistles' },
  vibrato: { type: 'number', minimum: 0, maximum: 200, description: 'Vibrato depth in cents (0 = none; default: the instrument\'s own)' },
};
const overOf = (a) => ({ attack: a.attack, decay: a.decay, sustain: a.sustain, release: a.release, cutoff: a.cutoff, resonance: a.resonance, vibratoCents: a.vibrato });

register({
  name: 'audio.instrument',
  description: `Play a melody or chords on a synthesised instrument and write it as audio. Instruments: ${INST_LIST}. notes: ${SCORE_HELP}. The envelope and filter of every instrument can be overridden (attack, decay, sustain, release, cutoff, resonance, vibrato); reverb adds a room. Deterministic. For several instruments at once or drums underneath use audio.sequence; for chord symbols use audio.chord.`,
  schema: {
    properties: {
      notes: { type: 'string', description: SCORE_HELP },
      instrument: { type: 'string', enum: INSTRUMENT_NAMES, default: 'piano', description: 'Which instrument plays' },
      bpm: { type: 'number', default: 120, minimum: 10, maximum: 600, description: 'Tempo in beats per minute' },
      swing: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Delay every second eighth note: 0 = straight, 1 = full triplet swing' },
      gate: { type: 'number', default: 0.92, minimum: 0.05, maximum: 1, description: 'Fraction of each note length the key is held (lower = more staccato)' },
      transpose: { type: 'number', default: 0, minimum: -48, maximum: 48, description: 'Shift every note by this many semitones' },
      tuning: { type: 'number', default: 440, minimum: 300, maximum: 600, description: 'Frequency of A4 in Hz' },
      ...VOICE_OVER,
      reverb: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Amount of room reverb to blend in (0 = dry)' },
      channels: { type: 'integer', default: 1, minimum: 1, maximum: 2, description: '1 = mono, 2 = stereo (only the reverb differs between the sides)' },
      ...SYN('<instrument>.wav'),
    },
    required: ['notes'],
  },
  examples: ['audio.instrument notes="E4 D4 C4:2 R C4+E4+G4:4" instrument=piano', 'audio.instrument notes="A2:0.5 A2:0.5 C3:0.5 E3:0.5 A2:0.5 G2:0.5 E2" instrument=acid bpm=128 resonance=9', 'audio.instrument notes="C4+E4+G4+B4:8" instrument=pad reverb=0.6 channels=2'],
  async run(args) {
    const sr = args.sampleRate, score = parseScore(args.notes, { a4: args.tuning, transpose: args.transpose, nyq: sr / 2 });
    const { parts, seconds } = playScore(score, args.instrument, sr, { bpm: args.bpm, swing: args.swing, gate: args.gate, rnd: prng(args.seed), over: overOf(args) });
    let chs = mixParts(parts, seconds, sr, 1); if (args.channels === 2) chs = [chs[0], Float32Array.from(chs[0])];
    chs = toLevel(trimTail(withReverb(chs, sr, args.reverb), sr), args.level);
    return { ...(await writeOut(chs, sr, args, `${args.instrument}.wav`, null, 16)), instrument: args.instrument, notes: parts.length, tokens: score.events.length, beats: r(score.beats, 4), bpm: args.bpm, duration: r(chs[0].length / sr, 4), range: spanOf(score.events) };
  },
});

register({
  name: 'audio.drums',
  description: `Drum machine: write a beat as step patterns, one string per drum, and get audio. Each character is one step (default 4 steps per beat = sixteenth notes): x = hit, X = accent, o = ghost note, . = rest; spaces and | are ignored. Voices: ${DRUM_VOICES.join(', ')}. kit: 808 (long boomy electronic), rock (short acoustic-like), chip (8-bit console). preset starts from a ready-made groove (${Object.keys(DRUM_PRESETS).join(', ')}); any voice you pass replaces that voice in the preset. Patterns of different length repeat under the longest (polymetre). A closed hat cuts a ringing open hat. Deterministic.`,
  schema: {
    properties: {
      preset: { type: 'string', enum: Object.keys(DRUM_PRESETS), description: 'Ready-made one-bar groove to start from (default: rock when no pattern is given)' },
      ...Object.fromEntries(DRUM_VOICES.map((v) => [v, { type: 'string', description: `Step pattern for the ${v}, e.g. "x...x...x...x..."` }])),
      kit: { type: 'string', enum: DRUM_KITS, default: '808', description: 'Drum sound set' },
      bpm: { type: 'number', default: 120, minimum: 20, maximum: 400, description: 'Tempo in beats per minute' },
      steps: { type: 'integer', minimum: 1, maximum: 12, description: 'Steps per beat: 4 = sixteenths (default), 3 = triplets, 2 = eighths' },
      loops: { type: 'integer', default: 2, minimum: 1, maximum: 256, description: 'How many times the pattern repeats' },
      swing: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Delay every second step: 0 = straight, 1 = full triplet shuffle' },
      humanize: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Random timing (up to ±12 ms) and loudness variation, seeded' },
      channels: { type: 'integer', default: 1, minimum: 1, maximum: 2, description: '1 = mono, 2 = stereo with the drums spread across the kit' },
      ...SYN('drums.wav'),
    },
  },
  examples: ['audio.drums preset=house bpm=124 loops=4', 'audio.drums kick="x...x...x.x.x..." snare="....x.......x..." hat="x.x.x.x.x.x.x.xx" kit=rock bpm=96', 'audio.drums preset=hiphop swing=0.6 humanize=0.4 channels=2'],
  async run(args) {
    const given = Object.fromEntries(DRUM_VOICES.filter((v) => args[v]).map((v) => [v, args[v]]));
    const base = args.preset || (Object.keys(given).length ? null : 'rock'), { steps: presetSteps, ...presetVoices } = base ? DRUM_PRESETS[base] : {};
    const patterns = { ...presetVoices, ...given }, spb = args.steps ?? (presetSteps ? presetSteps / 4 : 4), sr = args.sampleRate, rnd = prng(args.seed);
    let chs = null, d = null, total = 0;
    for (let k = 0; k < args.loops; k++) { // each loop is rendered again so humanize differs per bar
      d = playDrums(patterns, args.kit, sr, { bpm: args.bpm, stepsPerBeat: spb, swing: args.swing, humanize: args.humanize, rnd });
      if (!chs) { total = d.song * args.loops + 2.5; checkSize(total * sr, args.channels, 'the drum track'); chs = Array.from({ length: args.channels }, () => new Float32Array(Math.ceil(total * sr) + 1)); }
      mixParts(d.parts, total, sr, args.channels, { into: chs, offset: k * d.song });
    }
    chs = toLevel(trimTail(chs, sr), args.level);
    return { ...(await writeOut(chs, sr, args, 'drums.wav', null, 16)), kit: args.kit, preset: base || undefined, voices: d.voices, patterns, stepsPerLoop: d.steps, stepsPerBeat: spb, loops: args.loops, hits: d.hits * args.loops, bpm: args.bpm, loopSeconds: r(d.song, 4), duration: r(chs[0].length / sr, 4) };
  },
});

const CHORD_SHAPES = { '': [0, 4, 7], maj: [0, 4, 7], M: [0, 4, 7], m: [0, 3, 7], min: [0, 3, 7], '-': [0, 3, 7], 5: [0, 7], 6: [0, 4, 7, 9], m6: [0, 3, 7, 9], 7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], M7: [0, 4, 7, 11], m7: [0, 3, 7, 10], min7: [0, 3, 7, 10], mMaj7: [0, 3, 7, 11], dim: [0, 3, 6], dim7: [0, 3, 6, 9], m7b5: [0, 3, 6, 10], aug: [0, 4, 8], '+': [0, 4, 8], sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7], '7sus4': [0, 5, 7, 10], 9: [0, 4, 7, 10, 14], maj9: [0, 4, 7, 11, 14], m9: [0, 3, 7, 10, 14], add9: [0, 4, 7, 14], madd9: [0, 3, 7, 14], 11: [0, 4, 7, 10, 14, 17], 13: [0, 4, 7, 10, 14, 21] };
const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function parseChord(sym) {
  const m = /^([A-G])([#b♯♭]?)([^/]*)(?:\/([A-Ga-g])([#b♯♭]?))?$/.exec(sym), acc = (s) => (s === '#' || s === '♯' ? 1 : s ? -1 : 0);
  if (!m || !(m[3] in CHORD_SHAPES)) throw new Error(`cannot read chord "${sym}" — write ROOT (capital letter) + quality, e.g. C, Am, F#m7, Bbmaj7, G7, Dsus4, Edim, C/E. Qualities: ${Object.keys(CHORD_SHAPES).filter(Boolean).join(' ')}`);
  return { root: (PC[m[1]] + acc(m[2]) + 12) % 12, shape: CHORD_SHAPES[m[3]], bass: m[4] ? (PC[m[4].toUpperCase()] + acc(m[5]) + 12) % 12 : null };
}
register({
  name: 'audio.chord',
  description: 'Turn a chord progression written as chord symbols into audio: "Am F C G", "Dm7 G7 Cmaj7:8", "C/E". Each chord lasts 4 beats unless :beats is given; R is a rest. style: block (held chords), strum (notes rolled low to high), arpeggio (up and down, rate notes per beat), pulse (the chord repeated rate times per beat). A bass note an octave below is added unless bass=false. Returns the notes of every chord, so it also answers "which notes are in F#m7b5". Deterministic.',
  schema: {
    properties: {
      progression: { type: 'string', description: 'Chord symbols separated by spaces, optional :beats per chord. Example: "Am F C G:8"' },
      style: { type: 'string', enum: ['block', 'strum', 'arpeggio', 'pulse'], default: 'block', description: 'How the chords are played' },
      instrument: { type: 'string', enum: INSTRUMENT_NAMES, default: 'piano', description: 'Which instrument plays' },
      octave: { type: 'integer', default: 3, minimum: 0, maximum: 7, description: 'Octave of the chord root (C3 = 130.8 Hz)' },
      rate: { type: 'number', default: 2, minimum: 0.25, maximum: 16, description: 'arpeggio / pulse: notes per beat' },
      bass: { type: 'boolean', default: true, description: 'Add the root (or the slash-bass note) one octave below' },
      bpm: { type: 'number', default: 100, minimum: 10, maximum: 600, description: 'Tempo in beats per minute' },
      loops: { type: 'integer', default: 1, minimum: 1, maximum: 64, description: 'Repeat the progression this many times' },
      swing: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Swing of the eighth notes, 0…1' },
      reverb: { type: 'number', default: 0.2, minimum: 0, maximum: 1, description: 'Amount of room reverb (0 = dry)' },
      channels: { type: 'integer', default: 2, minimum: 1, maximum: 2, description: '1 = mono, 2 = stereo' },
      ...SYN('chords.wav'),
    },
    required: ['progression'],
  },
  examples: ['audio.chord progression="Am F C G" instrument=guitar style=strum', 'audio.chord progression="Dm7 G7 Cmaj7:8" style=arpeggio rate=4 instrument=harp', 'audio.chord progression="F#m7b5" bass=false'],
  async run(args) {
    const toks = args.progression.split(/[\s,|]+/).filter(Boolean); if (!toks.length) throw new Error('progression is empty — e.g. progression="Am F C G"');
    const sr = args.sampleRate, midiHz = (m) => 440 * 2 ** ((m - 69) / 12), events = [], chords = []; let at = 0;
    for (let lp = 0; lp < args.loops; lp++) for (const tok of toks) {
      const [sym, bs] = tok.split(':'), beats = bs === undefined ? 4 : fracOf(bs); if (!(beats > 0)) throw new Error(`bad length in "${tok}" — write CHORD:beats, e.g. Am:2`);
      if (/^(r|-|_)$/i.test(sym)) { at += beats; continue; }
      const c = parseChord(sym), rootM = 12 * (args.octave + 1) + c.root, ms = c.shape.map((iv) => rootM + iv), bassM = 12 * args.octave + (c.bass ?? c.root);
      if (!lp) chords.push({ symbol: sym, beats, notes: ms.map((m) => noteOf(midiHz(m)).note), bass: noteOf(midiHz(bassM)).note });
      const fr = ms.map(midiHz);
      if (args.bass) events.push({ at, beats, fr: [midiHz(bassM)], vel: 0.8 });
      if (args.style === 'block') events.push({ at, beats, fr, vel: 0.75 });
      else if (args.style === 'strum') fr.forEach((f, i) => events.push({ at, beats, fr: [f], vel: Math.min(1, 0.98 / Math.sqrt(fr.length)), strum: i * 0.022 }));
      else { const stepB = 1 / args.rate, seq = args.style === 'arpeggio' ? [...fr, ...fr.slice(1, -1).reverse()] : null; for (let k = 0; k * stepB < beats - 1e-9; k++) events.push({ at: at + k * stepB, beats: Math.min(stepB * (seq ? 1.6 : 0.9), beats - k * stepB), fr: seq ? [seq[k % seq.length]] : fr, vel: k % args.rate === 0 ? 0.8 : 0.6 }); }
      at += beats;
    }
    const { parts, seconds } = playScore({ events, beats: at }, args.instrument, sr, { bpm: args.bpm, swing: args.swing, gate: 0.97, rnd: prng(args.seed) });
    let chs = mixParts(parts, seconds, sr, 1); if (args.channels === 2) chs = [chs[0], Float32Array.from(chs[0])];
    chs = toLevel(trimTail(withReverb(chs, sr, args.reverb), sr), args.level);
    return { ...(await writeOut(chs, sr, args, 'chords.wav', null, 16)), chords, style: args.style, instrument: args.instrument, beats: r(at, 4), bpm: args.bpm, duration: r(chs[0].length / sr, 4) };
  },
});

register({
  name: 'audio.sequence',
  description: `Arrange a small piece of music from several tracks and render it to one stereo file. tracks is an array; a melodic track is {instrument, notes, volume (dB), pan (−1 left … 1 right), transpose (semitones), gate, loop} and a drum track is {drums: {kick: "x...x...", snare: "....x..."}} or {drums: "house"} (a preset name) with optional kit and volume. notes: ${SCORE_HELP}. Instruments: ${INSTRUMENT_NAMES.join(', ')}. Drum voices: ${DRUM_VOICES.join(', ')}; presets: ${Object.keys(DRUM_PRESETS).join(', ')}. The piece is as long as its longest track; drum tracks (and melodic tracks with loop=true) repeat to fill it. Deterministic.`,
  schema: {
    properties: {
      tracks: { type: 'array', minItems: 1, maxItems: 32, description: 'The tracks, e.g. [{"instrument":"bass","notes":"A1:2 F1:2"},{"instrument":"piano","notes":"A3+C4+E4:2 F3+A3+C4:2","volume":-6},{"drums":"rock"}]',
        items: { type: 'object', properties: {
          instrument: { type: 'string', enum: INSTRUMENT_NAMES, description: 'Instrument of a melodic track' }, notes: { type: 'string', description: 'The score of a melodic track' },
          drums: { description: 'Drum track: a preset name, or an object mapping drum voice → step pattern' }, kit: { type: 'string', enum: DRUM_KITS, description: 'Drum sound set (default 808)' }, steps: { type: 'integer', description: 'Drum steps per beat (default 4)' },
          volume: { type: 'number', description: 'Track gain in dB (default 0)' }, pan: { type: 'number', description: 'Stereo position −1 … 1 (default 0)' }, transpose: { type: 'number', description: 'Semitones' },
          gate: { type: 'number', description: 'Held fraction of each note (default 0.92)' }, loop: { type: 'boolean', description: 'Repeat the track until the piece ends (default: true for drums, false otherwise)' },
          ...VOICE_OVER } } },
      bpm: { type: 'number', default: 120, minimum: 10, maximum: 600, description: 'Tempo in beats per minute' },
      swing: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Swing: delays every second eighth note (melodic tracks) and every second drum step' },
      loops: { type: 'integer', default: 1, minimum: 1, maximum: 64, description: 'Repeat the whole piece this many times' },
      reverb: { type: 'number', default: 0.15, minimum: 0, maximum: 1, description: 'Amount of room reverb on the whole mix (0 = dry)' },
      tuning: { type: 'number', default: 440, minimum: 300, maximum: 600, description: 'Frequency of A4 in Hz' },
      channels: { type: 'integer', default: 2, minimum: 1, maximum: 2, description: '2 = stereo (default), 1 = mono' },
      ...SYN('sequence.wav'),
    },
    required: ['tracks'],
  },
  examples: ['audio.sequence bpm=110 tracks=[{"instrument":"bass","notes":"A1:2 F1:2 C2:2 G1:2"},{"instrument":"piano","notes":"A3+C4+E4:2 F3+A3+C4:2 C4+E4+G4:2 G3+B3+D4:2","volume":-5},{"drums":"rock","volume":-3}]', 'audio.sequence loops=2 swing=0.5 tracks=[{"instrument":"lead","notes":"E5:0.5 G5:0.5 A5 G5:0.5 E5:0.5 D5","pan":0.3},{"drums":{"kick":"x..x..x.","hat":"xxxxxxxx"},"kit":"chip"}]'],
  async run(args, ctx) {
    const sr = args.sampleRate, nch = args.channels, beat = 60 / args.bpm; let tracks = args.tracks;
    if (typeof tracks === 'string') { try { tracks = JSON.parse(tracks); } catch (e) { throw new Error(`tracks must be a JSON array of track objects (${e.message})`); } }
    if (!Array.isArray(tracks) || !tracks.length) throw new Error('tracks must be a non-empty array of track objects');
    const plan = tracks.map((t, i) => {
      if (!t || typeof t !== 'object') throw new Error(`track ${i + 1} must be an object such as {"instrument":"piano","notes":"C4 E4 G4"} or {"drums":"rock"}`);
      if (t.drums !== undefined) {
        const preset = typeof t.drums === 'string' ? DRUM_PRESETS[t.drums] : null;
        if (typeof t.drums === 'string' && !preset) throw new Error(`track ${i + 1}: unknown drum preset "${t.drums}" — one of ${Object.keys(DRUM_PRESETS).join(' | ')}, or give an object of voice → pattern`);
        const { steps: ps, ...voices } = preset || t.drums, spb = t.steps ?? (ps ? ps / 4 : 4);
        if (t.kit && !DRUM_KITS.includes(t.kit)) throw new Error(`track ${i + 1}: unknown kit "${t.kit}" — one of ${DRUM_KITS.join(' | ')}`);
        return { kind: 'drums', t, voices, spb, beats: Math.max(1, ...Object.values(voices).map((p) => String(p).replace(/[\s|]/g, '').length)) / spb, loop: t.loop ?? true };
      }
      const inst = t.instrument || 'piano'; if (!INSTRUMENTS[inst]) throw new Error(`track ${i + 1}: unknown instrument "${inst}" — one of ${INSTRUMENT_NAMES.join(' | ')}`);
      if (!t.notes) throw new Error(`track ${i + 1} has neither notes nor drums`);
      const score = parseScore(t.notes, { a4: args.tuning, transpose: t.transpose || 0, nyq: sr / 2, what: `track ${i + 1} notes` });
      return { kind: 'notes', t, inst, score, beats: score.beats, loop: t.loop ?? false };
    });
    const songBeats = Math.max(...plan.map((p) => p.beats)), song = songBeats * beat, total = song * args.loops + 6;
    checkSize(total * sr, nch, 'the piece'); const chs = Array.from({ length: nch }, () => new Float32Array(Math.ceil(total * sr) + 1)), report = [];
    plan.forEach((p, i) => {
      const rnd = prng(args.seed + i * 7919), gain = lin(p.t.volume || 0), pan = p.t.pan || 0, reps = p.loop ? Math.ceil(songBeats / p.beats - 1e-9) : 1;
      const res = p.kind === 'drums' ? playDrums(p.voices, p.t.kit || '808', sr, { bpm: args.bpm, stepsPerBeat: p.spb, swing: args.swing, rnd }) : playScore(p.score, p.inst, sr, { bpm: args.bpm, swing: args.swing, gate: p.t.gate ?? 0.92, rnd, over: overOf(p.t) });
      for (let lp = 0; lp < args.loops; lp++) for (let k = 0; k < reps; k++) mixParts(res.parts.filter((q) => q.at + k * p.beats * beat < song - 1e-6).map((q) => (q.x.length / sr > 6 ? { ...q, x: q.x.subarray(0, Math.floor(5.9 * sr)) } : q)), total, sr, nch, { into: chs, offset: lp * song + k * p.beats * beat, gain: gain * (p.kind === 'drums' ? 0.9 : 0.6), pan });
      report.push(p.kind === 'drums' ? { track: i + 1, drums: res.voices, kit: p.t.kit || '808', beats: r(p.beats, 4), repeats: reps } : { track: i + 1, instrument: p.inst, notes: res.parts.length, beats: r(p.beats, 4), repeats: reps, range: spanOf(p.score.events) });
      ctx.progress(0.8 * (i + 1) / plan.length, `track ${i + 1}/${plan.length}`);
    });
    const out = toLevel(trimTail(withReverb(trimTail(chs, sr), sr, args.reverb), sr), args.level);
    return { ...(await writeOut(out, sr, args, 'sequence.wav', null, 16)), tracks: report, bpm: args.bpm, beats: r(songBeats, 4), loops: args.loops, duration: r(out[0].length / sr, 4) };
  },
});

// ═══════════════════════════════════════════ sound design · voices ══
register({
  name: 'audio.sfx',
  description: 'Generate a retro game sound effect (in the manner of sfxr): coin (pickup), laser (shot), explosion, jump, powerup, hit (hurt), blip (menu select), alarm, or random. Each seed gives a different variation of the same kind, so try a few seeds and keep the one that fits. Returns the parameter set that was used. Deterministic per seed.',
  schema: {
    properties: {
      type: { type: 'string', enum: SFX_TYPES, default: 'coin', description: 'Kind of effect' },
      seed: { type: 'integer', default: 1, description: 'Variation number: every seed is a different take' },
      pitch: { type: 'number', default: 0, minimum: -36, maximum: 36, description: 'Transpose the effect by this many semitones' },
      crush: { type: 'integer', minimum: 2, maximum: 16, description: 'Quantise to this many bits for a rougher console sound (default: off)' },
      level: { type: 'number', default: -3, minimum: -120, maximum: 0, description: 'Peak level in dBFS' },
      sampleRate: { type: 'integer', default: 44100, minimum: 8000, maximum: 192000, description: 'Sample rate in Hz' },
      output: { type: 'string', description: 'VFS path to write (default: <type>.wav)' }, format: OUT.format, bitDepth: OUT.bitDepth, bitrate: OUT.bitrate,
    },
  },
  examples: ['audio.sfx type=coin', 'audio.sfx type=explosion seed=7', 'audio.sfx type=laser seed=3 pitch=-5 crush=6'],
  async run(args) {
    const rnd = prng(Math.imul(args.seed, 2654435761) ^ 0x5f3759df), p = sfxParams(args.type, rnd), sr = args.sampleRate;
    p.freq *= 2 ** (args.pitch / 12); if (p.minFreq) p.minFreq *= 2 ** (args.pitch / 12);
    let x = sfxRender(p, sr, rnd); if (args.crush) x = shape(x, { mode: 'bitcrush', drive: 1, bits: args.crush, hold: 1 });
    const chs = toLevel([x], args.level);
    return { ...(await writeOut(chs, sr, args, `${args.type}.wav`, null, 16)), type: args.type, seed: args.seed, duration: r(x.length / sr, 4), params: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'number' ? r(v, 4) : v])) };
  },
});

register({
  name: 'audio.texture',
  description: 'Generate an ambient sound bed of any length: rain, wind, ocean (waves breaking), fire (crackling), stream (running water), crickets (night), vinyl (record surface noise), drone (a slowly beating chord on root). intensity 0…1 makes it calmer or busier (drizzle → downpour, breeze → gale). Stereo by default, with independent left and right. Deterministic per seed. Use under a voice track, as a test signal with natural statistics, or as raw material for audio.granular.',
  schema: {
    properties: {
      type: { type: 'string', enum: TEXTURES, default: 'rain', description: 'Kind of ambience' },
      duration: { type: 'number', default: 10, minimum: 0.1, maximum: 1800, description: 'Length in seconds' },
      intensity: { type: 'number', default: 0.5, minimum: 0, maximum: 1, description: 'How busy or strong: 0 = sparse and gentle, 1 = dense and heavy' },
      root: { type: 'string', default: 'A1', description: 'drone: root note (A1, D2, …) or a frequency in Hz' },
      fadeMs: { type: 'number', default: 400, minimum: 0, maximum: 30000, description: 'Fade in and out by this many milliseconds' },
      channels: { type: 'integer', default: 2, minimum: 1, maximum: 2, description: '2 = stereo (default), 1 = mono' },
      ...SYN('<type>.wav', -9),
    },
  },
  examples: ['audio.texture type=rain duration=30 intensity=0.8', 'audio.texture type=drone root=D2 duration=60', 'audio.texture type=ocean duration=45 output=waves.wav'],
  async run(args, ctx) {
    const sr = args.sampleRate, n = Math.round(args.duration * sr); checkSize(n, args.channels, 'the requested texture');
    const root = noteToHz(args.root) ?? Number(args.root); if (args.type === 'drone' && !(root >= 16 && root <= 2000)) throw new Error(`root "${args.root}" is not a note name or a frequency between 16 and 2000 Hz`);
    const chs = []; for (let c = 0; c < args.channels; c++) { chs.push(texture(args.type, n, sr, args.seed + c * 104729, { intensity: args.intensity, root })); ctx.progress(0.9 * (c + 1) / args.channels); }
    const nf = Math.min(n >> 1, Math.round(args.fadeMs / 1000 * sr)); for (const x of chs) for (let i = 0; i < nf; i++) { const g = 0.5 - 0.5 * Math.cos(Math.PI * i / nf); x[i] *= g; x[n - 1 - i] *= g; }
    toLevel(chs, args.level);
    return { ...(await writeOut(chs, sr, args, `${args.type}.wav`, null, 16)), type: args.type, duration: r(n / sr, 4), intensity: args.intensity, seed: args.seed, rmsDb: dB(rmsOf(chs)), ...(args.type === 'drone' ? { rootHz: r(root, 2) } : {}) };
  },
});

const VOICES = Object.keys(FORMANTS), VOICE_PITCH = { bass: 'A2', tenor: 'E3', alto: 'A3', soprano: 'E4' };
register({
  name: 'audio.voice',
  description: 'Sing vowels with a formant synthesiser: a buzzing source shaped by five resonances that move between the vowels a, e, i, o, u, for a bass, tenor, alto or soprano. text is a list of tokens VOWEL@NOTE:beats, e.g. "a@A3 e@C4 i@E4:2 R o@C4"; the note carries over when omitted. This is a singing vowel sound ("aaah–eeeh"), not speech: there are no consonants and it cannot say words. Deterministic.',
  schema: {
    properties: {
      text: { type: 'string', description: 'Tokens VOWEL[@NOTE][:beats]; vowels a e i o u; R = rest. Example: "a@C3:2 o@G3:2 u@E3:4"' },
      voice: { type: 'string', enum: VOICES, default: 'tenor', description: 'Voice type (sets the resonances and the default pitch)' },
      bpm: { type: 'number', default: 80, minimum: 10, maximum: 400, description: 'Tempo in beats per minute' },
      vibrato: { type: 'number', default: 18, minimum: 0, maximum: 100, description: 'Vibrato depth in cents' },
      glideMs: { type: 'number', default: 60, minimum: 5, maximum: 2000, description: 'How quickly the pitch and the vowel slide to the next token, milliseconds' },
      breath: { type: 'number', default: 0.03, minimum: 0, maximum: 1, description: 'Amount of breath noise mixed into the source' },
      reverb: { type: 'number', default: 0.25, minimum: 0, maximum: 1, description: 'Amount of room reverb (0 = dry)' },
      channels: { type: 'integer', default: 1, minimum: 1, maximum: 2, description: '1 = mono, 2 = stereo' },
      ...SYN('voice.wav', -6),
    },
    required: ['text'],
  },
  examples: ['audio.voice text="a@A2:2 e@C3:2 i@E3:2 o@C3:2 u@A2:4" voice=bass', 'audio.voice text="a@E4 a@G4 o@A4:2 R u@E4:4" voice=soprano bpm=60 reverb=0.5'],
  async run(args) {
    const sr = args.sampleRate, beat = 60 / args.bpm, toks = args.text.split(/[\s,|]+/).filter(Boolean), segs = []; let at = 0, hz = noteToHz(VOICE_PITCH[args.voice]);
    if (!toks.length) throw new Error('text is empty — e.g. text="a@A3 e@C4 i@E4:2"');
    for (const tok of toks) {
      const m = /^([^:@]+)(?:@([^:]+))?(?::(.+))?$/.exec(tok), beats = m?.[3] === undefined ? 1 : fracOf(m[3]);
      if (!m || !(beats > 0)) throw new Error(`cannot read "${tok}" — write VOWEL@NOTE:beats, e.g. a@C3:2`);
      if (/^(r|-|_)$/i.test(m[1])) { segs.push({ t: at * beat, len: beats * beat, hz: null }); at += beats; continue; }
      const v = m[1].toLowerCase(); if (v.length !== 1 || !'aeiou'.includes(v)) throw new Error(`"${m[1]}" is not a vowel this tool can sing — use a, e, i, o, u (or R for a rest)`);
      if (m[2]) { const f = noteToHz(m[2]) ?? Number(m[2]); if (!(f >= 40 && f <= 1400)) throw new Error(`cannot sing "${m[2]}" in "${tok}" — give a note between E1 and F6 or a frequency of 40–1400 Hz`); hz = f; }
      segs.push({ t: at * beat, len: beats * beat, hz, vowel: v }); at += beats;
    }
    const total = at * beat + 0.15; checkSize(total * sr, 2, 'the requested voice');
    const x = singVowels(segs, total, args.voice, sr, prng(args.seed), { vibratoCents: args.vibrato, glide: args.glideMs / 1000, breath: args.breath });
    let chs = args.channels === 2 ? [x, Float32Array.from(x)] : [x];
    chs = toLevel(trimTail(withReverb(chs, sr, args.reverb), sr), args.level);
    return { ...(await writeOut(chs, sr, args, 'voice.wav', null, 16)), voice: args.voice, vowels: segs.filter((s) => s.hz).length, beats: r(at, 4), bpm: args.bpm, duration: r(chs[0].length / sr, 4) };
  },
});

register({
  name: 'audio.additive',
  description: 'Build a tone from its harmonics: harmonics[k] is the amplitude of partial k+1 (so [1, 0, 0.33, 0, 0.2] is the start of a square wave). Optional phases (degrees), inharmonicity (stretches the partials as in a stiff string: f_k = k·f·√(1 + B·k²)), decay (seconds; higher partials die faster by decayTilt) for a struck or plucked character. Returns the exact frequency and level of every partial — a known-answer signal for testing audio.spectrum, filters and codecs. Deterministic.',
  schema: {
    properties: {
      harmonics: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 256, default: [1, 0.5, 0.333, 0.25, 0.2, 0.167], description: 'Relative amplitude of partials 1, 2, 3, … (0 = absent)' },
      frequency: { type: ['string', 'number'], default: '220', description: 'Fundamental in Hz, or a note name such as A3' },
      phases: { type: 'array', items: { type: 'number' }, description: 'Starting phase of each partial in degrees (default 0 = sine phase)' },
      inharmonicity: { type: 'number', default: 0, minimum: 0, maximum: 0.01, description: 'B coefficient; 0 = exact harmonics, 0.0004 ≈ piano mid-range' },
      duration: { type: 'number', default: 2, minimum: 0.01, maximum: 600, description: 'Length in seconds' },
      decay: { type: 'number', minimum: 0.01, maximum: 120, description: 'Time in seconds for the fundamental to fall by 60 dB (default: no decay, steady tone)' },
      decayTilt: { type: 'number', default: 1, minimum: 0, maximum: 4, description: 'How much faster higher partials decay: partial k decays k^tilt times faster' },
      fadeMs: { type: 'number', default: 10, minimum: 0, maximum: 60000, description: 'Fade the start and end by this many milliseconds' },
      level: { type: 'number', default: -6, minimum: -120, maximum: 0, description: 'Peak level in dBFS' },
      sampleRate: { type: 'integer', default: 48000, minimum: 8000, maximum: 192000, description: 'Sample rate in Hz' },
      output: { type: 'string', description: 'VFS path to write (default: additive.wav)' }, format: OUT.format, bitDepth: OUT.bitDepth, bitrate: OUT.bitrate,
    },
  },
  examples: ['audio.additive harmonics=[1,0,0.333,0,0.2,0,0.143] frequency=220', 'audio.additive frequency=C3 harmonics=[1,0.6,0.4,0.3,0.2,0.15,0.1] decay=3 inharmonicity=0.0004'],
  async run(args) {
    const sr = args.sampleRate, fa = args.frequency, f0 = typeof fa === 'number' ? fa : noteToHz(fa) ?? Number(fa);
    if (!(f0 > 0 && f0 < sr / 2)) throw new Error(`frequency "${fa}" must be a note name or a number of Hz below ${sr / 2}`);
    const n = Math.round(args.duration * sr); checkSize(n, 1, 'the requested tone'); const x = new Float32Array(n), ps = [];
    args.harmonics.forEach((amp, k) => {
      const h = k + 1, f = h * f0 * Math.sqrt(1 + args.inharmonicity * h * h); if (!amp) return;
      if (f >= sr / 2) { ps.push({ partial: h, hz: r(f, 3), skipped: 'above half the sample rate' }); return; }
      const w = 2 * Math.PI * f / sr, ph = (args.phases?.[k] || 0) * Math.PI / 180, kd = args.decay ? Math.exp(-6.908 * h ** args.decayTilt / (args.decay * sr)) : 1; let g = amp;
      for (let i = 0; i < n; i++) { x[i] += g * Math.sin(w * i + ph); g *= kd; }
      ps.push({ partial: h, hz: r(f, 3), amp });
    });
    if (!ps.some((p) => p.amp)) throw new Error('no audible partial: every harmonic is 0 or above half the sample rate');
    const nf = Math.min(n >> 1, Math.round(args.fadeMs / 1000 * sr)); for (let i = 0; i < nf; i++) { const g = 0.5 - 0.5 * Math.cos(Math.PI * i / nf); x[i] *= g; x[n - 1 - i] *= g; }
    const pk = peakOf([x]), g = lin(args.level) / pk; for (let i = 0; i < n; i++) x[i] *= g;
    return { ...(await writeOut([x], sr, args, 'additive.wav', null, 16)), frequency: r(f0, 3), duration: r(n / sr, 4), level: args.level, partials: ps.map((p) => (p.amp ? { partial: p.partial, hz: p.hz, db: dB(Math.abs(p.amp) * g) } : p)) };
  },
});

register({
  name: 'audio.granular',
  description: 'Granular resynthesis: chop a recording into short overlapping grains and scatter them into a new texture. stretch slows the scan through the source without changing pitch (4 = four times longer; 0 freezes at position), pitch transposes the grains, and the spread / jitter arguments turn a clean time-stretch into a cloud. Good for extreme slow-motion, frozen pads from any sound, and shimmer. Stereo result. Deterministic per seed. For a clean modest speed change use audio.speed instead.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the source audio' },
      stretch: { type: 'number', default: 4, minimum: 0, maximum: 200, description: 'How much longer the result is than the source range (0 = stay at position: a frozen moment)' },
      duration: { type: 'number', minimum: 0.1, maximum: 1800, description: 'Length of the result in seconds (default: source length × stretch, or 10 s when stretch=0)' },
      position: { type: 'number', default: 0, minimum: 0, description: 'Where in the source the scan starts, seconds' },
      grainMs: { type: 'number', default: 90, minimum: 5, maximum: 1000, description: 'Grain length in milliseconds (short = grainy, long = smooth)' },
      density: { type: 'number', default: 4, minimum: 0.5, maximum: 32, description: 'Average number of grains sounding at once' },
      pitch: { type: 'number', default: 0, minimum: -36, maximum: 36, description: 'Transpose the grains by this many semitones' },
      pitchSpread: { type: 'number', default: 0, minimum: 0, maximum: 24, description: 'Random detune per grain, ± semitones' },
      jitterMs: { type: 'number', default: 20, minimum: 0, maximum: 5000, description: 'Random offset of each grain\'s source position, ± milliseconds' },
      reverse: { type: 'number', default: 0, minimum: 0, maximum: 1, description: 'Probability that a grain plays backwards' },
      spread: { type: 'number', default: 0.7, minimum: 0, maximum: 1, description: 'Stereo width of the cloud (0 = centre)' },
      seed: { type: 'integer', default: 1, description: 'Random seed' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.granular input=voice.wav stretch=8', 'audio.granular input=chord.wav stretch=0 position=0.4 duration=20 pitchSpread=0.1 grainMs=180', 'audio.granular input=bell.wav pitch=12 pitchSpread=7 reverse=0.5 density=8'],
  async run(args, ctx) {
    const a = await load(args.input), sr = a.sr, src = monoOf(a.ch), srcDur = a.n / sr;
    if (args.position >= srcDur) throw new Error(`position=${args.position}s is outside the audio (0 … ${r(srcDur, 3)} s)`);
    const dur = args.duration ?? (args.stretch > 0 ? Math.min(1800, (srcDur - args.position) * args.stretch) : 10), n = Math.round(dur * sr); checkSize(n, 2, 'the result');
    const L = new Float32Array(n), R = new Float32Array(n), rnd = prng(args.seed), gl = Math.max(16, Math.round(args.grainMs / 1000 * sr)), hop = gl / args.density, count = Math.ceil(n / hop);
    const win = new Float32Array(gl); for (let i = 0; i < gl; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / gl);
    for (let k = 0; k < count; k++) {
      const at = Math.round(k * hop + (rnd() - 0.5) * hop * 0.5), t = at / sr, pos = args.position + (args.stretch > 0 ? t / args.stretch : 0) + (rnd() - 0.5) * 2 * args.jitterMs / 1000;
      const rate = 2 ** ((args.pitch + (rnd() - 0.5) * 2 * args.pitchSpread) / 12) * (rnd() < args.reverse ? -1 : 1), pan = (rnd() - 0.5) * args.spread, gL = Math.cos((pan + 0.5) * Math.PI / 2), gR = Math.sin((pan + 0.5) * Math.PI / 2);
      let p = pos * sr + (rate < 0 ? gl * -rate : 0);
      for (let i = 0; i < gl; i++, p += rate) { const j = at + i; if (j < 0 || j >= n) continue; const i0 = Math.floor(p); if (i0 < 0 || i0 + 1 >= src.length) continue; const fr = p - i0, v = (src[i0] + (src[i0 + 1] - src[i0]) * fr) * win[i]; L[j] += v * gL; R[j] += v * gR; }
      if (k % 2000 === 0) ctx.progress(0.9 * k / count);
    }
    const chs = toLevel([L, R], dB(peakOf(a.ch)) ?? -6);
    return { ...(await writeOut(chs, sr, args, args.input, 'grains', a.bitDepth)), grains: count, grainMs: args.grainMs, stretch: args.stretch, sourceSeconds: r(srcDur, 4), duration: r(n / sr, 4), peakDb: dB(peakOf(chs)) };
  },
});

// ═══════════════════════════════════════════════════════ effects ══
const FX_IN = { input: { type: 'string', description: 'VFS path of the source audio' } };
const mixWet = (dry, wet, mix, n) => wet.map((w, c) => { const y = new Float32Array(n), d = dry[c] || dry[0]; for (let i = 0; i < n; i++) y[i] = (i < d.length ? d[i] * (1 - mix) : 0) + w[i] * mix; return y; });
register({
  name: 'audio.reverb',
  description: 'Add room reverberation (Freeverb: eight damped comb filters and four all-pass filters per side). room sets the size / decay time, damping how quickly the highs die (0 = bright hall, 1 = soft carpeted room), mix the wet share, predelayMs the gap before the first reflection. The result is stereo and longer than the input by the reverb tail. Peaks can rise: check clippedSamples, or lower the level first.',
  schema: {
    properties: {
      ...FX_IN,
      room: { type: 'number', default: 0.6, minimum: 0, maximum: 1, description: 'Room size: 0 = closet, 1 = cathedral (decay time grows steeply near 1)' },
      damping: { type: 'number', default: 0.5, minimum: 0, maximum: 1, description: 'High-frequency absorption' },
      mix: { type: 'number', default: 0.3, minimum: 0, maximum: 1, description: 'Wet share: 0 = dry only, 1 = reverb only' },
      predelayMs: { type: 'number', default: 15, minimum: 0, maximum: 500, description: 'Delay before the reverb starts, milliseconds' },
      width: { type: 'number', default: 1, minimum: 0, maximum: 1, description: 'Stereo width of the reverb (0 = mono)' },
      tail: { type: 'number', minimum: 0, maximum: 60, description: 'Seconds added after the input for the reverb to ring out (default: chosen from room; trailing silence is trimmed)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.reverb input=voice.wav', 'audio.reverb input=snare.wav room=0.9 damping=0.2 mix=0.5'],
  async run(args) {
    const a = await load(args.input), sr = a.sr, pd = Math.round(args.predelayMs / 1000 * sr), tail = args.tail ?? 0.6 + 7 * args.room ** 3; checkSize(a.n + (tail + 1) * sr, 2, 'the result');
    const wet0 = freeverb(a.ch.slice(0, 2), sr, { room: args.room, damp: args.damping, width: args.width, tail }), n = wet0[0].length + pd;
    const wet = wet0.map((w) => { const y = new Float32Array(n); y.set(w, pd); return y; });
    let out = mixWet(a.ch.length >= 2 ? a.ch : [a.ch[0], a.ch[0]], wet, args.mix, n); if (args.tail === undefined) out = trimTail(out, sr, -72);
    return { ...(await writeOut(out, sr, args, args.input, 'reverb', a.bitDepth)), room: args.room, damping: args.damping, mix: args.mix, duration: r(out[0].length / sr, 4), addedSeconds: r((out[0].length - a.n) / sr, 3), peakAfterDb: dB(peakOf(out)) };
  },
});
register({
  name: 'audio.delay',
  description: 'Echo: repeat the sound after timeMs, each repeat quieter by feedback (0.5 = half as loud each time). Give bpm and beats instead of timeMs to lock the echoes to a tempo (beats=0.75 at 120 bpm = dotted eighth). pingpong bounces the repeats between left and right (stereo result). damping rolls the highs off each repeat like a tape echo. The result is longer than the input by the echo tail.',
  schema: {
    properties: {
      ...FX_IN,
      timeMs: { type: 'number', default: 300, minimum: 1, maximum: 5000, description: 'Delay time in milliseconds (ignored when bpm is given)' },
      bpm: { type: 'number', minimum: 20, maximum: 400, description: 'Tempo to synchronise to; the delay becomes beats × 60 ÷ bpm seconds' },
      beats: { type: 'number', default: 0.5, minimum: 0.03125, maximum: 8, description: 'With bpm: delay length in beats (0.5 = eighth note, 0.75 = dotted eighth)' },
      feedback: { type: 'number', default: 0.4, minimum: 0, maximum: 0.95, description: 'Share of each echo fed back into the delay' },
      mix: { type: 'number', default: 0.35, minimum: 0, maximum: 1, description: 'Wet share: 0 = dry only, 1 = echoes only' },
      pingpong: { type: 'boolean', default: false, description: 'Alternate the echoes left and right' },
      damping: { type: 'number', default: 6000, minimum: 200, maximum: 20000, description: 'Low-pass in the feedback path, Hz (lower = darker repeats)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.delay input=guitar.wav timeMs=380 feedback=0.5', 'audio.delay input=lead.wav bpm=120 beats=0.75 pingpong=true mix=0.4'],
  async run(args) {
    const a = await load(args.input), sr = a.sr, time = args.bpm ? args.beats * 60 / args.bpm : args.timeMs / 1000;
    if (time > 5) throw new Error(`the delay time works out to ${r(time, 3)} s — the maximum is 5 s`);
    const repeats = args.feedback > 0 ? Math.ceil(Math.log(0.001) / Math.log(args.feedback)) : 1, tail = Math.min(60, time * (repeats + 1)); checkSize(a.n + tail * sr, 2, 'the result');
    const wet = echo(a.ch.slice(0, 2), sr, { time, feedback: args.feedback, pingpong: args.pingpong, damp: args.damping, tail }), n = wet[0].length;
    const out = trimTail(mixWet(args.pingpong && a.ch.length === 1 ? [a.ch[0], a.ch[0]] : a.ch.slice(0, 2), wet, args.mix, n), sr, -72);
    return { ...(await writeOut(out, sr, args, args.input, 'delay', a.bitDepth)), delaySeconds: r(time, 4), feedback: args.feedback, mix: args.mix, pingpong: args.pingpong, duration: r(out[0].length / sr, 4), peakAfterDb: dB(peakOf(out)) };
  },
});
register({
  name: 'audio.modulate',
  description: 'Modulation effects driven by a slow oscillator. mode: chorus (three detuned copies: thicker, wider), flanger (very short swept delay with feedback: jet whoosh), phaser (six swept all-pass stages: swirling notches), tremolo (volume wobble), vibrato (pitch wobble), autopan (moves the sound left–right, stereo result), ring (multiplies by a sine at rate Hz: metallic, robotic). rate is the oscillator speed in Hz, depth its strength 0…1.',
  schema: {
    properties: {
      ...FX_IN,
      mode: { type: 'string', enum: MOD_MODES, default: 'chorus', description: 'Which effect' },
      rate: { type: 'number', minimum: 0.01, maximum: 8000, description: 'Oscillator frequency in Hz (default: 0.8 chorus, 0.3 flanger, 0.4 phaser, 5 tremolo and vibrato, 0.5 autopan, 440 ring)' },
      depth: { type: 'number', default: 0.6, minimum: 0, maximum: 1, description: 'Strength of the modulation' },
      mix: { type: 'number', default: 0.5, minimum: 0, maximum: 1, description: 'Wet share (chorus, flanger, phaser, ring; the others are always fully processed)' },
      feedback: { type: 'number', minimum: 0, maximum: 0.95, description: 'Resonance of flanger and phaser (default 0.5 flanger, 0.4 phaser, 0 chorus)' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.modulate input=pad.wav mode=chorus', 'audio.modulate input=drums.wav mode=flanger rate=0.2 feedback=0.7', 'audio.modulate input=voice.wav mode=ring rate=60 mix=1'],
  async run(args) {
    const a = await load(args.input), mode = args.mode, rate = args.rate ?? { chorus: 0.8, flanger: 0.3, phaser: 0.4, tremolo: 5, vibrato: 5, autopan: 0.5, ring: 440 }[mode], feedback = args.feedback ?? { flanger: 0.5, phaser: 0.4 }[mode] ?? 0;
    if (mode === 'ring' && rate >= a.sr / 2) throw new Error(`rate ${rate} Hz must be below half the sample rate`);
    const out = modulate(a.ch.slice(0, 2), a.sr, { mode, rate, depth: args.depth, mix: args.mix, feedback });
    return { ...(await writeOut(out, a.sr, args, args.input, mode, a.bitDepth)), mode, rate, depth: args.depth, feedback, channels: out.length, peakAfterDb: dB(peakOf(out)) };
  },
});
register({
  name: 'audio.distort',
  description: 'Distortion and lo-fi by wave-shaping. mode: overdrive (smooth tanh saturation), tube (asymmetric, even harmonics, warmer), fuzz (hard clipping), fold (wave folding: bright and buzzy as drive rises), bitcrush (reduce to bits of resolution and hold every downsample-th sample: old sampler / console sound). driveDb pushes the signal into the shaper (0 dB = the input peak just reaches the shaper\'s knee); tone is a low-pass after it. The output is matched to the input peak unless keepLevel=false.',
  schema: {
    properties: {
      ...FX_IN,
      mode: { type: 'string', enum: DRIVE_MODES, default: 'overdrive', description: 'Shaper type' },
      driveDb: { type: 'number', default: 12, minimum: -12, maximum: 60, description: 'Gain into the shaper in dB (more = dirtier; not used by bitcrush)' },
      tone: { type: 'number', minimum: 100, maximum: 20000, description: 'Low-pass after the shaper, Hz (default: none)' },
      bits: { type: 'integer', default: 8, minimum: 1, maximum: 16, description: 'bitcrush: bits of resolution' },
      downsample: { type: 'integer', default: 4, minimum: 1, maximum: 64, description: 'bitcrush: keep every n-th sample (sample-rate reduction, aliasing on purpose)' },
      mix: { type: 'number', default: 1, minimum: 0, maximum: 1, description: 'Wet share: 1 = fully distorted' },
      keepLevel: { type: 'boolean', default: true, description: 'Scale the result to the input peak level' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.distort input=guitar.wav mode=overdrive driveDb=18 tone=5000', 'audio.distort input=drums.wav mode=bitcrush bits=6 downsample=6'],
  async run(args) {
    const a = await load(args.input), pk = peakOf(a.ch) || 1, crush = args.mode === 'bitcrush', drive = crush ? 1 / pk : lin(args.driveDb) / pk;
    if (args.tone && args.tone >= a.sr / 2) throw new Error(`tone ${args.tone} Hz must be below half the sample rate`);
    const out = a.ch.map((x) => { const y = shape(x, { mode: args.mode, drive, bits: args.bits, hold: args.downsample }); if (args.tone) svf(y, a.sr, 'lowpass', args.tone, 0.707); for (let i = 0; i < y.length; i++) y[i] = y[i] * pk * args.mix + x[i] * (1 - args.mix); return y; });
    if (args.keepLevel) { const g = pk / (peakOf(out) || 1); for (const y of out) for (let i = 0; i < y.length; i++) y[i] *= g; }
    return { ...(await writeOut(out, a.sr, args, args.input, args.mode, a.bitDepth)), mode: args.mode, ...(crush ? { bits: args.bits, downsample: args.downsample } : { driveDb: args.driveDb }), rmsBeforeDb: dB(rmsOf(a.ch)), rmsAfterDb: dB(rmsOf(out)), peakAfterDb: dB(peakOf(out)) };
  },
});
register({
  name: 'audio.compress',
  description: 'Dynamic range compressor: turns loud passages down so the whole can be turned up. Levels above thresholdDb are reduced by ratio (4 = every 4 dB over the threshold comes out as 1 dB); attackMs / releaseMs set how fast the gain reacts and recovers; kneeDb softens the onset. ratio ≥ 20 with a short attack acts as a limiter (lookaheadMs lets it catch peaks before they pass). makeup=auto raises the result back to the input peak. Channels are linked. Returns the largest and average gain reduction and the change in RMS.',
  schema: {
    properties: {
      ...FX_IN,
      thresholdDb: { type: 'number', default: -18, minimum: -80, maximum: 0, description: 'Level in dBFS above which gain is reduced' },
      ratio: { type: 'number', default: 4, minimum: 1, maximum: 100, description: 'Compression ratio (1 = off, 4 = moderate, ≥ 20 = limiting)' },
      attackMs: { type: 'number', default: 8, minimum: 0.05, maximum: 500, description: 'Time to clamp down, milliseconds' },
      releaseMs: { type: 'number', default: 150, minimum: 1, maximum: 5000, description: 'Time to recover, milliseconds' },
      kneeDb: { type: 'number', default: 6, minimum: 0, maximum: 40, description: 'Width of the soft knee around the threshold in dB (0 = hard knee)' },
      lookaheadMs: { type: 'number', default: 0, minimum: 0, maximum: 50, description: 'Look this far ahead when measuring the level (for limiting)' },
      makeup: { type: ['string', 'number'], default: 'auto', description: 'Gain after compression: "auto" (back to the input peak), or a number of dB' },
      ...OUT,
    },
    required: ['input'],
  },
  examples: ['audio.compress input=voice.wav thresholdDb=-20 ratio=3', 'audio.compress input=mix.wav thresholdDb=-6 ratio=30 attackMs=0.5 lookaheadMs=5 releaseMs=80'],
  async run(args) {
    const a = await load(args.input), res = compress(a.ch, a.sr, { threshold: args.thresholdDb, ratio: args.ratio, attack: args.attackMs / 1000, release: args.releaseMs / 1000, knee: args.kneeDb, lookahead: args.lookaheadMs / 1000 });
    const auto = args.makeup === 'auto', mk = auto ? (peakOf(a.ch) || 1) / (peakOf(res.chs) || 1) : lin(Number(args.makeup));
    if (!auto && !Number.isFinite(mk)) throw new Error(`makeup must be "auto" or a number of dB (got "${args.makeup}")`);
    for (const y of res.chs) for (let i = 0; i < y.length; i++) y[i] *= mk;
    return { ...(await writeOut(res.chs, a.sr, args, args.input, 'comp', a.bitDepth)), thresholdDb: args.thresholdDb, ratio: args.ratio, maxReductionDb: r(res.maxReduction, 2), meanReductionDb: r(res.meanReduction, 2), makeupDb: r(adb(mk), 2), rmsBeforeDb: dB(rmsOf(a.ch)), rmsAfterDb: dB(rmsOf(res.chs)), peakAfterDb: dB(peakOf(res.chs)) };
  },
});

// ═════════════════════════════════════════════════════ visualize ══
register({
  name: 'audio.visualize',
  description: 'Turn a sound into a video of itself: animated spectrum bars (the FFT, with falling peak caps) over the waveform, with a playhead moving through the whole file, and the audio as the soundtrack. style: bars (spectrum standing on the waveform), mirror (bars growing both ways from the centre line, over the waveform), radial (spectrum as a ring around the live wave), scope (oscilloscope trace over a faint spectrum). theme: phosphor (terminal green), amber, neon, dark, light. Writes MP4 (H.264 + AAC) or WebM, ready to post. The same animation plays live when an audio file is opened in the viewport.',
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the audio (or a video whose sound to draw)' },
      output: { type: 'string', description: 'VFS path to write (default: <input>.viz.mp4); the extension selects the container' },
      style: { type: 'string', enum: VIZ_STYLES, default: 'bars', description: 'Kind of animation' },
      theme: { type: 'string', enum: VIZ_THEMES, default: 'phosphor', description: 'Colours' },
      width: { type: 'integer', default: 1280, minimum: 160, maximum: 3840, description: 'Frame width in pixels (rounded down to even)' },
      height: { type: 'integer', default: 720, minimum: 120, maximum: 2160, description: 'Frame height in pixels (rounded down to even). 1080×1920 gives a vertical video' },
      fps: { type: 'number', default: 30, minimum: 5, maximum: 60, description: 'Frames per second' },
      bands: { type: 'integer', default: 64, minimum: 8, maximum: 256, description: 'Number of spectrum bars (log-spaced, 40 Hz – 16 kHz)' },
      title: { type: 'string', description: 'Text in the top-left corner (default: the file name; pass an empty string for none)' },
      ...RANGE,
      format: { type: 'string', enum: ['auto', 'mp4', 'webm'], default: 'auto', description: 'Container; auto = from the output extension, else mp4' },
      quality: { type: 'string', enum: ['low', 'medium', 'high', 'very-high'], default: 'high', description: 'Video quality preset' },
      backend: { type: 'string', enum: ['auto', 'webcodecs', 'ffmpeg'], default: 'auto', description: 'auto = WebCodecs, falling back to ffmpeg.wasm (slow) when the browser cannot encode' },
      hardware: { type: 'string', enum: ['auto', 'hardware', 'software'], default: 'auto', description: 'WebCodecs only: prefer or require a hardware encoder' },
    },
    required: ['input'],
  },
  examples: ['audio.visualize input=song.mp3', 'audio.visualize input=voice.wav style=mirror theme=neon width=1080 height=1920', 'audio.visualize input=mix.wav style=radial start=30 end=45 output=clip.webm'],
  async run(args, ctx) {
    const a = await load(args.input), [s0, s1] = range(a, args), W = args.width & ~1, H = args.height & ~1, fps = args.fps, dur = (s1 - s0) / a.sr, frames = Math.max(1, Math.ceil(dur * fps));
    if (frames > 20000) throw new Error(`${frames} frames requested — the limit is 20000 (lower fps, or pick a range with start/end)`);
    const oext = args.output ? vfs.extOf(args.output) : '', format = args.format !== 'auto' ? args.format : oext === 'webm' ? 'webm' : 'mp4';
    const viz = createViz(a, { width: W, height: H, style: args.style, theme: args.theme, bands: args.bands, title: args.title ?? vfs.stat(args.input).path, s0, s1 });
    const cv = canvasOf(W, H), g = cv.getContext('2d'), out = vfs.out(args.output, args.input, 'viz', format);
    const { encodeCanvas } = await import('./video.js');
    const tmp = vfs.unique(`.audio-viz-${Date.now()}-${++tmpSeq}`, 'wav'); // the soundtrack: exactly the drawn range
    await vfs.write(tmp, encodeWav(sub(a, s0, s1).slice(0, 2), a.sr, 16).bytes, { mime: 'audio/wav' });
    let res;
    try { res = await encodeCanvas(cv, { frames, fps, format, quality: args.quality, backend: args.backend, hardware: args.hardware, output: out, audio: tmp, paint: (f) => viz.draw(g, f / fps) }, ctx); } finally { vfs.rm(tmp); }
    ctx.progress(1, 'done');
    return { ...res, style: args.style, theme: args.theme, width: W, height: H, fps, frames, bands: args.bands, sourceSeconds: r(dur, 4) };
  },
});

// ══════════════════════════════════════════════════════ previewer ══
// The sound moving: spectrum over the waveform, following the native player. Click the waveform to seek.
M.registerPreviewer(
  (stat) => /^audio\//.test(stat.mime || ''),
  async (stat, el) => {
    el.replaceChildren();
    const wrap = document.createElement('div'); wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;align-items:stretch;width:100%;max-height:100%;min-height:0';
    const au = document.createElement('audio'); au.controls = true; au.preload = 'auto'; au.src = vfs.url(stat.path); au.style.cssText = 'width:100%;flex:none';
    try {
      const a = await load(stat.path), dpr = Math.min(2, globalThis.devicePixelRatio || 1), W = Math.max(480, Math.min(1600, Math.round((el.clientWidth || 800) * dpr))) & ~1, H = Math.round(W * 0.36) & ~1;
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H; cv.title = 'click the waveform to seek, anywhere else to play / pause';
      cv.style.cssText = 'width:100%;height:auto;min-height:0;flex:0 1 auto;object-fit:contain;display:block;cursor:pointer';
      const g = cv.getContext('2d'); let style = 'bars', viz = null;
      try { style = localStorage.getItem('mu.viz') || 'bars'; } catch { /* storage blocked */ }
      const build = () => { viz = createViz(a, { width: W, height: H, style, theme: 'phosphor', title: stat.path }); };
      const paint = () => viz.draw(g, au.currentTime || 0);
      let raf = 0; const loop = () => { raf = 0; if (!cv.isConnected) { au.pause(); return; } paint(); if (!au.paused && !au.ended) raf = requestAnimationFrame(loop); };
      au.addEventListener('play', () => { if (!raf) raf = requestAnimationFrame(loop); });
      for (const ev of ['seeked', 'pause', 'ended', 'timeupdate']) au.addEventListener(ev, () => { if (!raf) paint(); });
      cv.addEventListener('click', (e) => { const b = cv.getBoundingClientRect(), t = viz.seekAt((e.clientX - b.left) * W / b.width, (e.clientY - b.top) * H / b.height); if (t !== null) { au.currentTime = t; paint(); } else if (au.paused) au.play().catch(() => {}); else au.pause(); });
      const bar = document.createElement('div'); bar.style.cssText = 'display:flex;gap:6px;flex:none;flex-wrap:wrap;align-items:center;font-size:12px';
      const btnCss = 'font:inherit;background:none;color:inherit;border:1px solid currentColor;padding:1px 8px;cursor:pointer';
      const btns = VIZ_STYLES.map((s) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = s; b.style.cssText = btnCss; b.onclick = () => { style = s; try { localStorage.setItem('mu.viz', s); } catch { /* storage blocked */ } build(); paint(); mark(); }; bar.appendChild(b); return b; });
      const mark = () => btns.forEach((b) => { b.style.opacity = b.textContent === style ? '1' : '0.45'; });
      const vid = document.createElement('button'); vid.type = 'button'; vid.textContent = '→ video'; vid.title = 'render this animation to an MP4 (audio.visualize)'; vid.style.cssText = `${btnCss};margin-left:auto`;
      vid.onclick = () => M.exec(`audio.visualize input="${stat.path}" style=${style}`); bar.appendChild(vid);
      build(); mark(); paint(); wrap.append(cv, bar);
    } catch (e) { const p = document.createElement('div'); p.textContent = `visualiser unavailable: ${e.message}`; wrap.appendChild(p); }
    wrap.appendChild(au); el.appendChild(wrap);
  },
);
