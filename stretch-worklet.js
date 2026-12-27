/*
 * ANY@MIXING — key-lock time stretcher (WSOLA): AudioWorklet + testable core.
 *
 * WsolaCore has no Web Audio dependencies, so the same DSP code runs offline
 * in Node (see the wsola tests in the dev scratchpad). The AudioWorkletProcessor
 * at the bottom of this file is only a thin wrapper around it.
 *
 * How it works:
 *   - track PCM is loaded once per deck (transferred, zero-copy) and played in
 *     grains of G = Hs + X samples: a flat body of Hs output samples plus a
 *     short linear crossfade of X samples with the previous grain. Hs is the
 *     hop (~23 ms), X is only ~4 ms. Windows sum to exactly 1, so overlapping
 *     grains keep a flat amplitude envelope;
 *   - the tempo clock advances Hs * rate source samples per hop. A new grain
 *     starts at `clock + delta`, where delta within +/-14 ms is chosen so that
 *     the first C (~23 ms) samples of the grain best match the natural
 *     continuation of the previous grain (all channels summed, one shared
 *     offset for stereo). +/-14 ms covers half a period of bass fundamentals
 *     down to ~36 Hz, so the cursor can skip a whole bass period and still
 *     land in phase instead of slowly detuning or jumping phase at the hop
 *     rate — that was the audible "vibration" of the earlier short search;
 *   - the mismatch energy is normalised by the reference grain energy, and a
 *     small bias (a quarter of that energy at the search edge) pulls delta
 *     toward 0. Quiet and loud tracks behave the same, ties between periodic
 *     matches go to the offset closest to the clock, and phase accuracy is not
 *     traded away for the bias the way it was with the old absolute penalty;
 *   - the short crossfade only mixes the grains for X (~4 ms), so the flat body
 *     passes through untouched; fractional source positions (44.1 kHz buffer
 *     on a 48 kHz context) are read with cubic interpolation;
 *   - messages: play{gen,start,rate} / rate{gen,rate} / stop{gen} / dispose
 *     -> pos{gen,pos,playing} / ended{gen}.
 */
(function (root) {
  'use strict';

  const HOP_SECONDS = 0.023;
  const CROSSFADE_SECONDS = 0.004;
  const COMPARE_SECONDS = 0.023;
  const TOLERANCE_SECONDS = 0.014;
  const SEARCH_BIAS = 0.25;
  const COARSE = 4;
  const REPORT_SECONDS = 0.04;
  const MIN_RATE = 0.25;
  const MAX_RATE = 4;

  function clampNum(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function sampleLinear(arr, pos, len) {
    if (pos < 0 || pos >= len) return 0;
    const i = Math.floor(pos);
    const f = pos - i;
    if (i + 1 >= len) return arr[i] * (1 - f);
    return arr[i] * (1 - f) + arr[i + 1] * f;
  }

  // 4-point Catmull-Rom interpolation; zero outside the buffer.
  function sampleCubic(arr, pos, len) {
    if (pos < 0 || pos > len - 1) return 0;
    const i = Math.floor(pos);
    const f = pos - i;
    const y1 = arr[i];
    const y2 = i + 1 < len ? arr[i + 1] : 0;
    const y0 = i > 0 ? arr[i - 1] : y1;
    const y3 = i + 2 < len ? arr[i + 2] : 0;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * f + c2) * f + c1) * f + y1;
  }

  class WsolaCore {
    constructor(outRate) {
      this.outRate = outRate;
      this.channels = [];
      this.nch = 0;
      this.len = 0;
      this.srcRate = outRate;
      this.gen = 0;
      this.playing = false;
      this.rate = 1;
      this.ratio = 1;
      this.Hs = 0;      // hop, output samples
      this.X = 0;       // crossfade length, output samples
      this.G = 0;       // grain length = Hs + X (ring buffer size)
      this.window = null;
      this.acc = [];
      this.head = 0;
      this.hopIndex = 0;
      this.posInHop = 0;
      this.prevS = 0;
      this.clockS = 0;
      this.totalHops = Infinity;
      this.tol = 0;
      this.cmp = 0;
      this.reportEvery = 1;
      this.sinceReport = 0;
    }

    load(channels, srcRate) {
      this.channels = channels || [];
      this.nch = this.channels.length;
      this.len = this.nch ? this.channels[0].length : 0;
      this.srcRate = srcRate || this.outRate;
      this.playing = false;
      this.gen = 0;
      this.acc = [];
      this.window = null;
      this.report();
    }

    dispose() {
      this.playing = false;
      this.channels = [];
      this.nch = 0;
      this.len = 0;
      this.acc = [];
      this.window = null;
    }

    setup() {
      const outRate = this.outRate;
      const Hs = Math.max(64, Math.round(HOP_SECONDS * outRate));
      const X = Math.max(16, Math.min(Hs >> 1, Math.round(CROSSFADE_SECONDS * outRate)));
      this.Hs = Hs;
      this.X = X;
      this.G = Hs + X;
      // Trapezoid: linear fade-in over X, flat 1 over the body, linear fade-out
      // over X. Placed every Hs samples, the fade-out and the next fade-in sum
      // to exactly 1, and the body is passed through untouched.
      const w = new Float32Array(this.G);
      for (let m = 0; m < X; m++) w[m] = (m + 0.5) / X;
      for (let m = X; m < Hs; m++) w[m] = 1;
      for (let m = 0; m < X; m++) w[Hs + m] = 1 - (m + 0.5) / X;
      this.window = w;
      this.acc = [];
      for (let c = 0; c < this.nch; c++) this.acc.push(new Float32Array(this.G));
      this.tol = Math.max(8, Math.round(TOLERANCE_SECONDS * this.srcRate));
      this.cmp = Math.max(X, Math.round(COMPARE_SECONDS * outRate));
      this.reportEvery = Math.max(128, Math.round(REPORT_SECONDS * outRate));
    }

    play(startSec, rate, gen) {
      if (!this.nch || !this.len) return false;
      if (!this.window) this.setup();
      this.gen = gen;
      this.rate = clampNum(rate, MIN_RATE, MAX_RATE);
      this.ratio = this.srcRate / this.outRate;
      for (const a of this.acc) a.fill(0);
      this.hopIndex = 0;
      this.posInHop = 0;
      this.head = 0;
      this.totalHops = Infinity;
      this.sinceReport = 0;
      this.prevS = clampNum(startSec * this.srcRate, 0, Math.max(0, this.len - 1));
      this.clockS = this.prevS;
      this.addGrain(0, 0);
      this.playing = true;
      this.report();
      return true;
    }

    setRate(rate) {
      this.rate = clampNum(rate, MIN_RATE, MAX_RATE);
    }

    stop(gen) {
      if (gen === this.gen) this.playing = false;
    }

    // Offset (source samples) of the next grain relative to the tempo clock.
    // The candidate that best continues the previous grain `ref` wins, with a
    // small bias toward the clock itself when several (periodic) offsets match
    // equally well. The energy is summed over all channels so stereo keeps a
    // single shared offset and stays phase-coherent.
    findDelta(clock, ref) {
      const { ratio, len, tol, nch, channels, cmp } = this;
      const lo = Math.max(-tol, -clock);
      const hi = Math.min(tol, Math.max(0, len - 1 - clock));
      if (hi <= lo) return 0;
      // Reference energy over the comparison window, so the mismatch cost is
      // dimensionless (4 * energy on the coarse pass, where every 4th sample
      // is compared).
      let refEnergy = 1e-9;
      for (let c = 0; c < nch; c++) {
        const src = channels[c];
        for (let m = 0; m < cmp; m++) {
          const b = sampleLinear(src, ref + m * ratio, len);
          refEnergy += b * b;
        }
      }
      const pen = (d) => {
        const q = d / tol;
        return SEARCH_BIAS * q * q;
      };
      const energy = (d, step) => {
        let e = 0;
        for (let c = 0; c < nch; c++) {
          const src = channels[c];
          for (let m = 0; m < cmp; m += step) {
            const a = sampleLinear(src, clock + d + m * ratio, len);
            const b = sampleLinear(src, ref + m * ratio, len);
            const diff = a - b;
            e += diff * diff;
          }
        }
        return (e * step) / refEnergy;
      };
      let bestD = 0;
      let bestE = Infinity;
      for (let d = lo; d <= hi; d += COARSE) {
        const e = pen(d) + energy(d, COARSE);
        if (e < bestE) { bestE = e; bestD = d; }
      }
      const from = Math.max(lo, bestD - COARSE + 1);
      const to = Math.min(hi, bestD + COARSE - 1);
      for (let d = from; d <= to; d += 1) {
        const e = pen(d) + energy(d, 1);
        if (e < bestE) { bestE = e; bestD = d; }
      }
      return bestD;
    }

    // Adds grain `j` into the circular accumulator starting at ring offset `offset`.
    addGrain(j, offset) {
      const { Hs, G, window, ratio, len, nch } = this;
      let s;
      if (j === 0) {
        s = this.prevS;
      } else {
        const advance = Hs * ratio * this.rate;
        this.clockS += advance;
        const clock = this.clockS;
        if (clock > len - 1) {
          // The tempo clock has left the buffer: the current hop plays the
          // fading tail of the previous grain, then playback ends.
          this.totalHops = Math.min(this.totalHops, j + 1);
          return;
        }
        s = clock + this.findDelta(clock, this.prevS + Hs * ratio);
        s = clampNum(s, 0, Math.max(0, len - 1));
      }
      for (let c = 0; c < nch; c++) {
        const src = this.channels[c];
        const acc = this.acc[c];
        for (let m = 0; m < G; m++) {
          const idx = s + m * ratio;
          if (idx > len - 1) break;
          acc[(offset + m) % G] += window[m] * sampleCubic(src, idx, len);
        }
      }
      this.prevS = s;
      if (s + (G - 1) * ratio >= len - 1) this.totalHops = Math.min(this.totalHops, j + 1);
    }

    // Source position (seconds) at the current output cursor.
    position() {
      const { Hs, ratio, rate, srcRate, len } = this;
      const s = this.prevS + this.posInHop * ratio * rate;
      const val = s / srcRate;
      const max = len / srcRate;
      return val < 0 ? 0 : val > max ? max : val;
    }

    report() {
      if (typeof this.onReport === 'function') this.onReport(this.position(), this.playing);
    }

    // Renders `frames` output frames into outChannels (arrays of >= frames).
    // Returns true on the call where playback reaches the end of the track.
    process(outChannels, frames) {
      const chs = outChannels;
      for (let c = 0; c < chs.length; c++) chs[c].fill(0, 0, frames);
      if (!this.playing) return false;
      const { Hs, G, acc, nch } = this;
      const nOut = Math.min(nch, chs.length);
      let written = 0;
      let ended = false;
      while (written < frames) {
        if (this.hopIndex >= this.totalHops) {
          this.playing = false;
          ended = true;
          break;
        }
        const take = Math.min(frames - written, Hs - this.posInHop);
        for (let c = 0; c < nOut; c++) {
          const src = acc[c];
          const dst = chs[c];
          let idx = this.head + this.posInHop;
          if (idx >= G) idx -= G;
          for (let i = 0; i < take; i++) {
            dst[written + i] = src[idx];
            idx++;
            if (idx >= G) idx -= G;
          }
        }
        written += take;
        this.posInHop += take;
        if (this.posInHop >= Hs) {
          this.posInHop = 0;
          this.hopIndex++;
          if (this.hopIndex >= this.totalHops) {
            this.playing = false;
            ended = true;
            break;
          }
          // Retire the part that has just been played out. What remains is the
          // fading tail (X samples) of the grain that just finished; the next
          // grain is added on top of it starting at the new head.
          const oldHead = this.head;
          for (let c = 0; c < nch; c++) {
            const src = acc[c];
            for (let i = 0; i < Hs; i++) src[(oldHead + i) % G] = 0;
          }
          this.head = (oldHead + Hs) % G;
          this.addGrain(this.hopIndex, this.head);
        }
      }
      this.sinceReport += frames;
      if (this.sinceReport >= this.reportEvery) {
        this.sinceReport = 0;
        this.report();
      }
      return ended;
    }
  }

  root.WsolaCore = WsolaCore;
  if (typeof module !== 'undefined' && module.exports) module.exports = { WsolaCore };

  // -------------------------------------------------------------------------
  // AudioWorklet wrapper (only active inside an AudioWorkletGlobalScope)
  // -------------------------------------------------------------------------

  if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
    class StretchProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.core = new WsolaCore(sampleRate);
        this.core.onReport = (pos, playing) => {
          this.port.postMessage({ type: 'pos', gen: this.core.gen, pos, playing });
        };
        this.port.onmessage = (event) => this.handle(event.data || {});
      }

      handle(msg) {
        const core = this.core;
        if (msg.type === 'load') {
          core.load(msg.channels || [], msg.sampleRate || sampleRate);
        } else if (msg.type === 'play') {
          core.play(Number(msg.start) || 0, Number(msg.rate) || 1, msg.gen || 0);
        } else if (msg.type === 'rate') {
          if (msg.gen === core.gen) core.setRate(Number(msg.rate) || 1);
        } else if (msg.type === 'stop') {
          core.stop(msg.gen);
        } else if (msg.type === 'dispose') {
          core.dispose();
        }
      }

      process(inputs, outputs) {
        const out = outputs[0];
        if (!out || !out.length) return true;
        const ended = this.core.process(out, out[0].length);
        if (ended) {
          this.port.postMessage({ type: 'ended', gen: this.core.gen });
          this.port.postMessage({ type: 'pos', gen: this.core.gen, pos: this.core.len / this.core.srcRate, playing: false });
        }
        return true;
      }
    }
    registerProcessor('wsola-stretch', StretchProcessor);
  }
})(typeof self !== 'undefined' ? self : globalThis);
