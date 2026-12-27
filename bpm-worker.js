/*
 * ANY@MIXING — offline BPM estimator v2 (Web Worker + Node test friendly)
 *
 * Pipeline:
 *   mono PCM -> 11 kHz -> multi-band (kick / mid / hats) log-energy spectral flux
 *   -> local-mean whitening -> two complementary tempo views:
 *
 *   1. Harmonic tempogram (Fourier): magnitude of the onset envelope at the
 *      beat frequency and at 2x, 4x and 0.5x that frequency. Phase-invariant,
 *      so it does not get fooled by incommensurate grids (3:2, 2:3, ...).
 *   2. Accent comb: the envelope is sampled on the beat grid and on the
 *      half-beat grid. At the true tempo beats carry more energy than the
 *      off-beats; at half tempo both are equal (two kicks per beat -> no
 *      accent); at double tempo the off-beats are stronger than the beats.
 *
 *   score(bpm) = harmonic(bpm) * accentFactor(bpm) * gentle log-normal prior
 *
 *   A coarse sweep runs on a ~30 s window, then the top candidates are refined
 *   on up to 120 s of the most rhythmic part (0.002 BPM resolution). The beat
 *   phase is taken from the best-aligned comb.
 */
(function (root) {
  'use strict';

  const TARGET_SR = 11025;
  const FRAME = 1024;
  const HOP = 128; // ~11.6 ms between onset frames
  const MAX_ANALYZE_SECONDS = 240;
  const MAX_SCORE_SECONDS = 120; // longest steady window used for final scoring
  const COARSE_WINDOW_SECONDS = 30;
  const MIN_BPM = 55;
  const MAX_BPM = 210;
  const FALLBACK_BPM = 120;
  const PRIOR_BPM = 124;
  const PRIOR_SIGMA_OCT = 1.0;
  const COARSE_STEP = 0.25;
  const FINE_STEP = 0.01;
  const ULTRA_STEP = 0.002;
  const FINE_RADIUS = 0.55;
  const TOP_CANDIDATES = 5;

  // Fourier harmonic weights: beat, half-beat (8ths), quarter-beat (16ths), two-beat pattern.
  const HARMONIC_WEIGHTS = { beat: 1.0, halfBeat: 0.45, quarterBeat: 0.18, twoBeat: 0.32 };
  // Accent factor: reward beat-stronger-than-offbeat, penalise the inverse.
  const ACCENT_BONUS = 0.55;
  const ACCENT_PENALTY = 0.4;

  // Band bin ranges (10.77 Hz per bin at 11.025 kHz / 1024).
  const BANDS = [
    { lo: 2, hi: 16, weight: 1.0 }, // ~22-172 Hz: kick, sub, 808, bass fundamentals
    { lo: 16, hi: 100, weight: 0.8 }, // ~172-1077 Hz: snare, clap, bass mids, chords
    { lo: 100, hi: 420, weight: 0.32 }, // ~1.1-4.5 kHz: hats, shakers, transient snap
  ];

  // Flux peaks register a touch before the true transient (the STFT window has
  // to fill up first). Calibrated against synthetic click tracks.
  const FLUX_LATENCY_FRAMES = 0;

  function fallback(reason) {
    return {
      bpm: FALLBACK_BPM,
      phase: 0,
      confidence: 0,
      approx: true,
      fallback: reason || 'analysis failed',
    };
  }

  function makeFft(n) {
    const levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let x = i;
      let r = 0;
      for (let j = 0; j < levels; j++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / n);
      sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    return function fft(re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          const tr = re[i];
          re[i] = re[j];
          re[j] = tr;
          const ti = im[i];
          im[i] = im[j];
          im[j] = ti;
        }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0; j < half; j++) {
            const k = j * step;
            const wr = cos[k];
            const wi = sin[k];
            const a = i + j;
            const b = a + half;
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr;
            im[b] = im[a] - xi;
            re[a] += xr;
            im[a] += xi;
          }
        }
      }
    };
  }

  function resample(input, sampleRate) {
    const ratio = sampleRate / TARGET_SR;
    const cap = MAX_ANALYZE_SECONDS * TARGET_SR;
    if (ratio <= 1.05) {
      const length = Math.min(input.length, cap);
      return { data: input.subarray(0, length), sr: sampleRate };
    }
    const outLen = Math.min(Math.floor(input.length / ratio), cap);
    const out = new Float32Array(outLen);
    const inv = 1 / ratio;
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      let end = Math.floor((i + 1) * ratio);
      if (end <= start) end = start + 1;
      if (end > input.length) end = input.length;
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = sum * inv;
    }
    return { data: out, sr: TARGET_SR };
  }

  // Positive log-energy flux per frequency band.
  function computeBandFlux(ds, sr) {
    const frames = Math.floor((ds.length - FRAME) / HOP) + 1;
    if (frames < 64) return null;

    const fft = makeFft(FRAME);
    const window = new Float64Array(FRAME);
    for (let i = 0; i < FRAME; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME);

    let mean = 0;
    for (let i = 0; i < ds.length; i++) mean += ds[i];
    mean /= ds.length;

    const bandCount = BANDS.length;
    const bandOfBin = new Int8Array(FRAME / 2);
    for (let b = 0; b < bandCount; b++) {
      for (let k = BANDS[b].lo; k < BANDS[b].hi && k < FRAME / 2; k++) bandOfBin[k] = b + 1;
    }

    const re = new Float64Array(FRAME);
    const im = new Float64Array(FRAME);
    const bandEnergy = [];
    for (let b = 0; b < bandCount; b++) bandEnergy.push(new Float64Array(frames));
    const totals = new Float64Array(bandCount);

    for (let f = 0; f < frames; f++) {
      const offset = f * HOP;
      for (let i = 0; i < FRAME; i++) {
        re[i] = (ds[offset + i] - mean) * window[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 1; k < FRAME / 2; k++) {
        const b = bandOfBin[k];
        if (!b) continue;
        const e = re[k] * re[k] + im[k] * im[k];
        bandEnergy[b - 1][f] += e;
        totals[b - 1] += e;
      }
    }

    let loudestTotal = 0;
    for (let b = 0; b < bandCount; b++) if (totals[b] > loudestTotal) loudestTotal = totals[b];
    if (!(loudestTotal > 1e-6)) return null;

    // Log-ratio flux with a floor relative to each band's typical energy.
    const fluxPerBand = [];
    for (let b = 0; b < bandCount; b++) {
      const energy = bandEnergy[b];
      const eps = Math.max(1e-12, (totals[b] / frames) * 1e-3);
      const flux = new Float32Array(frames);
      let prev = Math.log(energy[0] + eps);
      // Reject sustained tones before normalization amplifies codec noise.
      // Require four distinct rises of at least ~0.2 dB in an audible band.
      let rises = 0;
      let lastRise = -Infinity;
      for (let f = 1; f < frames; f++) {
        const cur = Math.log(energy[f] + eps);
        let d = cur - prev;
        prev = cur;
        if (d > 0) {
          if (d > 10) d = 10;
          flux[f] = d;
          if (d > 0.05 && (f - lastRise) * HOP >= 0.12 * sr) {
            rises++;
            lastRise = f;
          }
        }
      }
      // A band that carries (almost) no energy gets muted instead of amplified.
      const share = totals[b] / loudestTotal;
      fluxPerBand.push({ flux, active: rises >= 4 && share > 0.005 });
    }
    return { frames, fluxPerBand };
  }

  // Local-mean whitening + half-wave rectification + RMS normalisation.
  function conditionEnvelope(flux, frames, sr) {
    const half = Math.max(3, Math.round(0.3 * (sr / HOP)));
    const prefix = new Float64Array(frames + 1);
    for (let i = 0; i < frames; i++) prefix[i + 1] = prefix[i] + flux[i];

    const raw = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const a = Math.max(0, i - half);
      const b = Math.min(frames, i + half + 1);
      const localMean = (prefix[b] - prefix[a]) / (b - a);
      const v = flux[i] - localMean;
      raw[i] = v > 0 ? v : 0;
    }
    const env = new Float32Array(frames);
    let energy = 0;
    for (let i = 0; i < frames; i++) {
      const p = raw[i > 0 ? i - 1 : 0];
      const n = raw[i < frames - 1 ? i + 1 : frames - 1];
      const v = 0.25 * p + 0.5 * raw[i] + 0.25 * n;
      env[i] = v;
      energy += v * v;
    }
    const rms = Math.sqrt(energy / frames);
    if (!(rms > 1e-7)) return null;
    for (let i = 0; i < frames; i++) env[i] /= rms;
    return env;
  }

  function buildOnsetEnvelope(ds, sr) {
    const bands = computeBandFlux(ds, sr);
    if (!bands) return null;
    const { frames, fluxPerBand } = bands;

    // If one band is dead, redistribute its weight over the active bands.
    let activeWeight = 0;
    for (let b = 0; b < BANDS.length; b++) {
      if (fluxPerBand[b].active) activeWeight += BANDS[b].weight;
    }
    if (!(activeWeight > 0)) return null;

    const env = new Float32Array(frames);
    for (let b = 0; b < BANDS.length; b++) {
      if (!fluxPerBand[b].active) continue;
      const bandEnv = conditionEnvelope(fluxPerBand[b].flux, frames, sr);
      if (!bandEnv) continue;
      const gain = BANDS[b].weight / activeWeight;
      for (let i = 0; i < frames; i++) env[i] += bandEnv[i] * gain;
    }

    let energy = 0;
    for (let i = 0; i < frames; i++) energy += env[i] * env[i];
    if (!(energy > 1e-6)) return null;
    const scale = 1 / Math.sqrt(energy / frames);
    for (let i = 0; i < frames; i++) env[i] *= scale;
    return { env, frames };
  }

  function priorFor(bpm) {
    const oct = Math.log2(bpm / PRIOR_BPM);
    return Math.exp(-0.5 * (oct / PRIOR_SIGMA_OCT) * (oct / PRIOR_SIGMA_OCT));
  }

  // Most rhythmically dense contiguous window of the given length (in frames).
  function pickWindow(env, frames, windowFrames, stepFrames) {
    if (frames <= windowFrames) return { start: 0, length: frames };
    const prefix = new Float64Array(frames + 1);
    for (let i = 0; i < frames; i++) prefix[i + 1] = prefix[i] + env[i] * env[i];
    let bestStart = 0;
    let bestEnergy = -1;
    for (let start = 0; start + windowFrames <= frames; start += stepFrames) {
      const e = prefix[start + windowFrames] - prefix[start];
      if (e > bestEnergy) {
        bestEnergy = e;
        bestStart = start;
      }
    }
    return { start: bestStart, length: windowFrames };
  }

  // Windowed, zero-mean copy of the envelope: |S(f)| is then comparable between candidates.
  function makeScoringSignal(env, win) {
    const length = win.length;
    const signal = new Float64Array(length);
    let mean = 0;
    for (let i = 0; i < length; i++) mean += env[win.start + i];
    mean /= length;
    let sumWindow = 0;
    const denom = Math.max(1, length - 1);
    for (let i = 0; i < length; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom);
      signal[i] = (env[win.start + i] - mean) * w;
      sumWindow += w;
    }
    const inv = 1 / Math.max(1e-9, sumWindow);
    for (let i = 0; i < length; i++) signal[i] *= inv;
    return signal;
  }

  // Harmonic tempogram value: magnitudes at f, 2f, 4f and f/2 in one pass.
  function harmonicMag(signal, length, beatOmega) {
    const w2 = beatOmega * 2;
    const w4 = beatOmega * 4;
    const wh = beatOmega * 0.5;
    const c1 = Math.cos(beatOmega), s1 = Math.sin(beatOmega);
    const c2 = Math.cos(w2), s2 = Math.sin(w2);
    const c4 = Math.cos(w4), s4 = Math.sin(w4);
    const ch = Math.cos(wh), sh = Math.sin(wh);
    let r1 = 1, i1 = 0, r2 = 1, i2 = 0, r4 = 1, i4 = 0, rh = 1, ih = 0;
    let a1 = 0, b1 = 0, a2 = 0, b2 = 0, a4 = 0, b4 = 0, ah = 0, bh = 0;
    for (let n = 0; n < length; n++) {
      const v = signal[n];
      a1 += v * r1; b1 += v * i1;
      a2 += v * r2; b2 += v * i2;
      a4 += v * r4; b4 += v * i4;
      ah += v * rh; bh += v * ih;
      let t = r1 * c1 - i1 * s1; i1 = r1 * s1 + i1 * c1; r1 = t;
      t = r2 * c2 - i2 * s2; i2 = r2 * s2 + i2 * c2; r2 = t;
      t = r4 * c4 - i4 * s4; i4 = r4 * s4 + i4 * c4; r4 = t;
      t = rh * ch - ih * sh; ih = rh * sh + ih * ch; rh = t;
    }
    const m1 = Math.sqrt(a1 * a1 + b1 * b1);
    const m2 = Math.sqrt(a2 * a2 + b2 * b2);
    const m4 = Math.sqrt(a4 * a4 + b4 * b4);
    const mh = Math.sqrt(ah * ah + bh * bh);
    return (
      HARMONIC_WEIGHTS.beat * m1 +
      HARMONIC_WEIGHTS.halfBeat * m2 +
      HARMONIC_WEIGHTS.quarterBeat * m4 +
      HARMONIC_WEIGHTS.twoBeat * mh
    );
  }

  function sampleEnv(env, base, limit, pos) {
    const i = Math.floor(pos);
    if (i < 0 || i >= limit) return 0;
    const frac = pos - i;
    if (i + 1 >= limit) return env[base + i];
    return env[base + i] * (1 - frac) + env[base + i + 1] * frac;
  }

  // Accent comb: find the beat phase where the beats carry the most energy and
  // compare that with the energy halfway between beats.
  function accentStats(env, win, periodFrames, phaseStep) {
    const limit = win.length - 1;
    const phaseCount = Math.max(8, Math.ceil(periodFrames / phaseStep));
    let bestObjective = -Infinity;
    let best = { accent: 0, phase: 0 };

    for (let s = 0; s < phaseCount; s++) {
      const p = (s * periodFrames) / phaseCount;
      let sb = 0, nb = 0, sh = 0, nh = 0, sq = 0, nq = 0;
      for (let t = p; t < limit; t += periodFrames) {
        sb += sampleEnv(env, win.start, limit, t);
        nb++;
        const th = t + periodFrames * 0.5;
        if (th < limit) {
          sh += sampleEnv(env, win.start, limit, th);
          nh++;
        }
        const tq1 = t + periodFrames * 0.25;
        if (tq1 < limit) {
          sq += sampleEnv(env, win.start, limit, tq1);
          nq++;
        }
        const tq3 = t + periodFrames * 0.75;
        if (tq3 < limit) {
          sq += sampleEnv(env, win.start, limit, tq3);
          nq++;
        }
      }
      if (!nb) continue;
      const b = sb / nb;
      const h = nh ? sh / nh : 0;
      const q = nq ? sq / nq : 0;
      const objective = b + 0.15 * q;
      if (objective > bestObjective) {
        bestObjective = objective;
        best = { accent: (b - h) / (b + h + 1e-6), phase: p };
      }
    }
    return best;
  }

  function accentFactorFor(accent) {
    return accent > 0 ? 1 + ACCENT_BONUS * accent : 1 + ACCENT_PENALTY * accent;
  }

  function estimateBpm(input, sampleRate) {
    if (!input || !input.length || !sampleRate) return fallback('no audio');

    const res = resample(input, sampleRate);
    const ds = res.data;
    const sr = res.sr;
    if (ds.length < sr * 4) return fallback('track is too short');

    const onset = buildOnsetEnvelope(ds, sr);
    if (!onset) return fallback('no rhythmic content');
    const { env, frames } = onset;
    if (frames < Math.ceil(8 * sr / HOP)) return fallback('track is too short');

    const frameDur = HOP / sr;
    const omegaOf = (bpm) => 2 * Math.PI * (bpm / 60) * frameDur;
    const periodOf = (bpm) => (60 / bpm) / frameDur; // beat period in frames

    // Long window for the final decision, short one for the coarse sweep.
    const longWin = pickWindow(env, frames, Math.floor((MAX_SCORE_SECONDS * sr) / HOP), Math.round(sr / HOP));
    const shortWin = pickWindow(env, frames, Math.floor((COARSE_WINDOW_SECONDS * sr) / HOP), Math.round(sr / HOP));
    const longSignal = makeScoringSignal(env, longWin);
    const shortSignal = makeScoringSignal(env, shortWin);

    function evaluateLong(bpm, phaseStep) {
      const harmonic = harmonicMag(longSignal, longWin.length, omegaOf(bpm));
      const acc = accentStats(env, longWin, periodOf(bpm), phaseStep);
      const factor = accentFactorFor(acc.accent);
      const raw = harmonic * factor;
      return { raw, total: raw * priorFor(bpm), phase: acc.phase, accent: acc.accent };
    }
    function evaluateShort(bpm) {
      const harmonic = harmonicMag(shortSignal, shortWin.length, omegaOf(bpm));
      const acc = accentStats(env, shortWin, periodOf(bpm), 1.0);
      return harmonic * accentFactorFor(acc.accent);
    }

    // --- coarse sweep on the short window ---------------------------------
    const coarseCount = Math.floor((MAX_BPM - MIN_BPM) / COARSE_STEP) + 1;
    const coarseBpm = new Float64Array(coarseCount);
    const coarseRaw = new Float64Array(coarseCount);
    const coarseTotal = new Float64Array(coarseCount);
    for (let i = 0; i < coarseCount; i++) {
      const bpm = MIN_BPM + i * COARSE_STEP;
      const raw = evaluateShort(bpm);
      coarseBpm[i] = bpm;
      coarseRaw[i] = raw;
      coarseTotal[i] = raw * priorFor(bpm);
    }

    const peaks = [];
    for (let i = 0; i < coarseCount; i++) {
      const v = coarseTotal[i];
      const left = i > 0 ? coarseTotal[i - 1] : -Infinity;
      const right = i < coarseCount - 1 ? coarseTotal[i + 1] : -Infinity;
      if (v >= left && v > right) peaks.push(i);
    }
    peaks.sort((a, b) => coarseTotal[b] - coarseTotal[a]);
    if (!peaks.length) return fallback('no stable tempo');

    // --- refinement on the long window ------------------------------------
    let best = { bpm: coarseBpm[peaks[0]], total: -Infinity, raw: 0, phase: 0, accent: 0 };
    const limit = Math.min(TOP_CANDIDATES, peaks.length);
    for (let p = 0; p < limit; p++) {
      const center = coarseBpm[peaks[p]];
      const from = Math.max(MIN_BPM, center - FINE_RADIUS);
      const to = Math.min(MAX_BPM, center + FINE_RADIUS);
      let localBpm = center;
      let localTotal = -Infinity;
      const steps = Math.round((to - from) / FINE_STEP);
      for (let k = 0; k <= steps; k++) {
        const bpm = from + k * FINE_STEP;
        const ev = evaluateLong(bpm, 0.5);
        if (ev.total > localTotal) {
          localTotal = ev.total;
          localBpm = bpm;
        }
        if (ev.total > best.total) best = { bpm, total: ev.total, raw: ev.raw, phase: ev.phase, accent: ev.accent };
      }
      const uFrom = Math.max(MIN_BPM, localBpm - FINE_STEP);
      const uTo = Math.min(MAX_BPM, localBpm + FINE_STEP);
      const uSteps = Math.round((uTo - uFrom) / ULTRA_STEP);
      for (let k = 0; k <= uSteps; k++) {
        const bpm = uFrom + k * ULTRA_STEP;
        const ev = evaluateLong(bpm, 0.25);
        if (ev.total > best.total) best = { bpm, total: ev.total, raw: ev.raw, phase: ev.phase, accent: ev.accent };
      }
    }

    if (!(best.total > -Infinity)) return fallback('no stable tempo');

    // Clarity: how far the winner stands above the typical tempo candidate.
    const sortedRaw = Float64Array.from(coarseRaw).sort();
    const medianRaw = sortedRaw[Math.floor(sortedRaw.length / 2)] || 0;
    const maxCoarse = sortedRaw[sortedRaw.length - 1] || 0;
    const confidence = Math.max(0, Math.min(1, (best.raw - medianRaw) / (maxCoarse + 1e-9) * 0.5 + 0.5 * ((best.raw - medianRaw) / (best.raw + 1e-9))));

    // --- beat phase ---------------------------------------------------------
    // Fine phase scan around the winning comb offset.
    const periodFrames = periodOf(best.bpm);
    const limitIdx = longWin.length - 1;
    let phaseFrames = best.phase;
    let phaseScore = -Infinity;
    for (let d = -0.6; d <= 0.6001; d += 0.05) {
      const p = best.phase + d;
      if (p < 0) continue;
      let sb = 0, nb = 0, sh = 0, nh = 0;
      for (let t = p; t < limitIdx; t += periodFrames) {
        sb += sampleEnv(env, longWin.start, limitIdx, t);
        nb++;
        const th = t + periodFrames * 0.5;
        if (th < limitIdx) {
          sh += sampleEnv(env, longWin.start, limitIdx, th);
          nh++;
        }
      }
      const b = nb ? sb / nb : 0;
      const h = nh ? sh / nh : 0;
      const value = b + 0.35 * h * (b > h ? 1 : 0.2);
      if (value > phaseScore) {
        phaseScore = value;
        phaseFrames = p;
      }
    }

    const beatSec = 60 / best.bpm;
    const frameTime = ((longWin.start + phaseFrames - FLUX_LATENCY_FRAMES) * HOP + FRAME * 0.5) / sr;
    let phaseSec = frameTime % beatSec;
    if (phaseSec < 0) phaseSec += beatSec;

    return {
      bpm: Math.round(best.bpm * 100) / 100,
      phase: phaseSec,
      confidence,
      approx: confidence < 0.25,
      fallback: null,
    };
  }

  root.estimateBpm = estimateBpm;
  if (typeof module !== 'undefined' && module.exports) module.exports = { estimateBpm, fallback };

  if (typeof root.postMessage === 'function' && typeof root.addEventListener === 'function') {
    root.addEventListener('message', function (event) {
      const msg = event.data || {};
      if (msg.type !== 'analyze') return;
      try {
        const result = estimateBpm(msg.samples, msg.sampleRate);
        root.postMessage(result);
      } catch (error) {
        root.postMessage(fallback(error && error.message ? error.message : 'worker error'));
      }
    });
  }
})(typeof self !== 'undefined' ? self : globalThis);
