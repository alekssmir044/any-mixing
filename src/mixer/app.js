/*
 * ANY@MIXING — браузерный диско-микшер
 * Vanilla JS + Web Audio API.
 *
 * Темп: режим 1 «Питч» — вариспид в обе стороны; режим 2 «Ключ↑» — вниз
 * вариспид, вверх WSOLA-растяжение без смены тона (stretch-worklet.js).
 * Вывод: основной AudioContext и отдельный контекст прослушки (setSinkId).
 */
import { folderAudio, setTrackFolder, trackFolder } from './folder.ts';
import { analyzeBpm } from './bpm.js';
import { assetURL } from '../asset.ts';

// Only local builds need the importer and its MP3 encoder.
const web = import.meta.env.MODE === 'pages';
const bindDownload = web ? null : (await import('./download.ts')).bindDownload;

export function createMixer() {

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  const AUDIO_EXT = /\.(mp3|wav|wave|ogg|oga|flac|m4a|aac|opus|webm|aiff?|caf)$/i;
  const PEAK_BUCKETS = 8192;
  const WINDOW_SECONDS = 20; // Real-time seconds visible in the zoomed waveform.
  const TRANSPORT_FADE = 0.012;
  const WHEEL_SECONDS_PER_100PX = 1.5;
  const BPM_PCT_RANGE = 30;
  // Show a relative tempo until we have a confident BPM estimate.
  const BPM_MIN_CONFIDENCE = 0.25;
  const LOW_CUT_MIN = 20;
  const LOW_CUT_MAX = 2000;
  const HIGH_CUT_MIN = 500;
  const HIGH_CUT_MAX = 20000;
  const DEFAULTS = Object.freeze({ volume: 85, lowCut: 0, highCut: 100, tempo: 0 });
  const DECK_IDS = ['A', 'B'];
  const VOLUME_STEP = 5;
  const REPEAT_DELAY_MS = 320;
  const REPEAT_INTERVAL_MS = 95;
  const volumeKeys = {
    A: { down: 'ArrowLeft', up: 'ArrowRight', label: '← →' },
    B: { down: 'ArrowDown', up: 'ArrowUp', label: '↓ ↑' },
  };
  const METER_SEGMENTS = 14;
  const WORKLET_URL = assetURL('stretch-worklet.js');
  const CONTROL_SMOOTHING = 0.006; // 95% of a fader move in 18 ms, without a hard gain step.
  const TEMPO_MODE_PITCH = 1; // «Питч»: тон следует за темпом в обе стороны
  const TEMPO_MODE_KEY = 2; // «Ключ↑»: вниз с питчем, вверх — тон на месте
  const STRETCH_RATE_EPS = 1.0005;
  const PREVIEW_GAIN = 0.85;
  const PREVIEW_FADE = 0.01;
  // Palette accents on the light Rose Pine surfaces (deck A = Love, deck B = Pine).
  const DECK_COLORS = {
    A: { main: '#eb6f92', rgb: '235,111,146' },
    B: { main: '#31748f', rgb: '49,116,143' },
  };
  const INK_RGB = '66,61,102'; // Deepened Rose Pine Dawn text #423d66 for canvas ink

  // ---------------------------------------------------------------------------
  // DOM refs + state
  // ---------------------------------------------------------------------------

  const $ = (selector, root = document) => root.querySelector(selector);

  const dom = {
    mixer: $('#mixer'),
    folderInput: $('#folderInput'),
    filesInput: $('#filesInput'),
    filesPickBtn: $('#filesPickBtn'),
    folderInfo: $('#folderInfo'),
    folderName: $('#folderName'),
    folderCount: $('#folderCount'),
    engineChip: $('#engineChip'),
    engineLabel: $('#engineLabel'),
    libraryPickBtn: $('#libraryPickBtn'),
    libraryList: $('#libraryList'),
    trackCount: $('#trackCount'),
    trackSearch: $('#trackSearch'),
    liveDeck: $('#liveDeck'),
    liveLabel: $('#liveLabel'),
    deckKeys: { A: $('#deckKeyA'), B: $('#deckKeyB') },
    dropBtn: $('#dropBtn'),
    dropHint: $('#dropHint'),
    masterVol: $('#masterVol'),
    masterValue: $('#masterValue'),
    masterMeter: $('#masterMeter'),
    panicBtn: $('#panicBtn'),
    mainOutput: $('#mainOutput'),
    previewOutput: $('#previewOutput'),
    toastStack: $('#toastStack'),
  };

  const state = {
    tracks: [],
    trackById: new Map(),
    folderName: '',
    activeDeck: 'A',
    master: 0.82,
    meterLevel: 0,
    mainOutput: '', // sinkId основного вывода ('' = системный по умолчанию)
    previewOutput: '', // sinkId вывода для прослушки
    devices: [],
    labelsAsked: false,
    workletFailed: false,
    previewFallbackNotified: false,
  };

  let audio = null;
  // Отдельный аудиоконтекст для прослушки в наушниках (свой sinkId).
  const preview = { ctx: null, gain: null };
  const decks = { A: createDeckState('A'), B: createDeckState('B') };

  function createDeckState(id) {
    return {
      id,
      buffer: null,
      peakData: null,
      track: null,
      loading: false,
      error: null,
      loadSeq: 0,
      playing: false,
      scrubbing: false,
      scrubTimer: 0,
      drag: null,
      source: null,
      envGain: null,
      activeEngine: null, // 'buffer' (вариспид) | 'stretch' (WSOLA) | null
      sourceGen: 0,
      sourcePending: 0, // gen запуска WSOLA, ожидающего готовности ворклета
      stretch: null, // { node, buffer, gen, playing } — постоянный узел деки
      stretchPromise: null,
      stretchBuffer: null,
      stretchPos: 0,
      stretchPosAt: 0,
      previewOn: false,
      pv: null, // { ctx, src, env, startCtx, startOffset }
      pvGen: 0,
      tempoMode: TEMPO_MODE_PITCH,
      startCtx: 0,
      startOffset: 0,
      position: 0,
      duration: 0,
      baseBpm: null,
      targetBpm: null,
      bpmStatus: 'idle',
      bpmApprox: false,
      bpmConfidence: 0,
      phase: 0,
      tempoPct: DEFAULTS.tempo,
      rate: 1,
      volume: DEFAULTS.volume,
      lowCut: DEFAULTS.lowCut,
      highCut: DEFAULTS.highCut,
      nodes: null,
      refs: null,
      sizes: { wave: null, overview: null },
      ctxWave: null,
      ctxOverview: null,
      needsDraw: true,
      resizeObserver: null,
    };
  }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function otherDeckId(id) {
    return id === 'A' ? 'B' : 'A';
  }

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    const totalTenths = Math.floor(seconds * 10 + 1e-6);
    const tenth = totalTenths % 10;
    const totalSeconds = Math.floor(totalTenths / 10);
    const secs = totalSeconds % 60;
    const mins = Math.floor(totalSeconds / 60);
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenth}`;
  }

  function formatSize(bytes) {
    if (!isFinite(bytes) || bytes <= 0) return '—';
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  function formatSampleRate(sr) {
    const k = sr / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)} kHz`;
  }

  function formatHz(freq) {
    if (freq >= 1000) {
      const k = freq / 1000;
      const text = k >= 10 ? String(Math.round(k)) : k.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
      return `${text} kHz`;
    }
    return `${Math.round(freq)} Hz`;
  }

  function lowCutFrequency(value) {
    return LOW_CUT_MIN * Math.pow(LOW_CUT_MAX / LOW_CUT_MIN, clamp(value, 0, 100) / 100);
  }

  function highCutFrequency(value) {
    const maximum = audio ? Math.min(HIGH_CUT_MAX, audio.ctx.sampleRate / 2) : HIGH_CUT_MAX;
    return HIGH_CUT_MIN * Math.pow(maximum / HIGH_CUT_MIN, clamp(value, 0, 100) / 100);
  }

  function pluralTracks(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'трек';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'трека';
    return 'треков';
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function paintRange(input, percent, bipolar) {
    const p = clamp(percent, 0, 100);
    let gradient;
    if (bipolar) {
      const left = Math.min(p, 50);
      const right = Math.max(p, 50);
      gradient = `linear-gradient(90deg, var(--track) 0%, var(--track) ${left}%, var(--acid) ${left}%, var(--acid) ${right}%, var(--track) ${right}%, var(--track) 100%)`;
    } else {
      gradient = `linear-gradient(90deg, var(--acid) 0%, var(--acid) ${p}%, var(--track) ${p}%, var(--track) 100%)`;
    }
    input.style.setProperty('--range-bg', gradient);
  }

  function toast(message) {
    if (!message) return;
    const last = dom.toastStack.lastElementChild;
    if (last?.textContent === message) last.remove();
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    dom.toastStack.appendChild(el);
    while (dom.toastStack.children.length > 3) dom.toastStack.firstElementChild.remove();
    window.setTimeout(() => {
      el.classList.add('is-leaving');
      window.setTimeout(() => el.remove(), 230);
    }, 3000);
  }

  const flashTimers = new WeakMap();
  function flashButton(button) {
    if (!button) return;
    clearTimeout(flashTimers.get(button));
    button.classList.add('is-flash');
    flashTimers.set(button, window.setTimeout(() => button.classList.remove('is-flash'), 270));
  }

  function isTextEntry(target) {
    if (!(target instanceof Element)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const type = (target.getAttribute('type') || 'text').toLowerCase();
      return ['text', 'search', 'email', 'number', 'url', 'tel', 'password'].includes(type);
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Audio engine
  // ---------------------------------------------------------------------------

  function updateEngineChip() {
    if (!audio) {
      dom.engineChip.classList.remove('is-live');
      dom.engineChip.title = 'Звук ещё не запущен. Нажмите A или B.';
      setText(dom.engineLabel, 'AUDIO STANDBY');
      return;
    }
    const running = audio.ctx.state === 'running';
    dom.engineChip.classList.toggle('is-live', running);
    let label = 'AUDIO STANDBY';
    if (running) label = 'AUDIO ONLINE';
    else if (audio.ctx.state !== 'suspended') label = `AUDIO ${audio.ctx.state.toUpperCase()}`;
    dom.engineChip.title = running ? 'Звук работает' : `Звук: ${audio.ctx.state}`;
    setText(dom.engineLabel, label);
  }

  function ensureAudio() {
    if (!audio) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) {
        toast('Web Audio API не поддерживается этим браузером.');
        return null;
      }
      const ctx = new Ctor({ latencyHint: 'interactive' });
      const masterGain = ctx.createGain();
      masterGain.gain.value = state.master;

      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 6;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.18;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.55;

      masterGain.connect(limiter);
      limiter.connect(analyser);
      analyser.connect(ctx.destination);

      audio = {
        ctx,
        masterGain,
        limiter,
        analyser,
        meterFloat: new Float32Array(analyser.fftSize),
        meterBytes: new Uint8Array(analyser.fftSize),
        appliedSink: null,
      };

      for (const id of DECK_IDS) buildDeckNodes(decks[id]);
      ctx.addEventListener('statechange', updateEngineChip);
      updateEngineChip();
      applyMainSink();
      refreshOutputDevices();
    }
    if (audio.ctx.state === 'suspended') {
      audio.ctx.resume().then(updateEngineChip).catch(() => {});
    }
    return audio;
  }

  function buildDeckNodes(deck) {
    const ctx = audio.ctx;
    const low = ctx.createBiquadFilter();
    low.type = 'highpass';
    low.frequency.value = lowCutFrequency(deck.lowCut);
    low.Q.value = 0.7071;

    const high = ctx.createBiquadFilter();
    high.type = 'lowpass';
    high.frequency.value = highCutFrequency(deck.highCut);
    high.Q.value = 0.7071;

    const vol = ctx.createGain();
    vol.gain.value = deck.volume / 100;

    low.connect(high);
    high.connect(vol);
    vol.connect(audio.masterGain);
    deck.nodes = { lowCut: low, highCut: high, vol };
  }

  // ---------------------------------------------------------------------------
  // Deck DOM + canvas plumbing
  // ---------------------------------------------------------------------------

  function buildDeckDOM(deck) {
    const id = deck.id;
    const root = document.getElementById(`deck${id}`);
    root.innerHTML = `
      <div class="deck-watermark" aria-hidden="true"><span>${id}</span></div>
      <div class="deck-head">
        <div class="deck-badge">
          <span class="deck-letter">${id}</span>
        </div>
        <div class="deck-title-wrap">
          <div class="deck-track" data-el="title">Пусто</div>
        </div>
        <div class="deck-state" data-el="state"><i></i><span data-el="stateText">ПУСТО</span></div>
      </div>
      <div class="wave-panel">
        <div class="wave-stage" data-el="waveStage" data-ready="false">
          <canvas data-el="wave" aria-label="Волна трека, дека ${id}"></canvas>
          <div class="wave-empty" data-el="waveEmpty">
            <span class="empty-big" data-el="emptyBig">пусто</span>
          </div>
        </div>
        <div class="overview-stage" data-el="overviewStage" data-ready="false" role="slider" tabindex="-1"
          aria-label="Позиция трека, дека ${id}" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">
          <canvas data-el="overview" aria-hidden="true"></canvas>
        </div>
      </div>
      <div class="time-row">
        <div class="time-main">
          <span class="time-now" data-el="timeNow">00:00.0</span>
          <span class="time-sep">/</span>
          <span class="time-dur" data-el="timeDur">00:00.0</span>
        </div>
        <div class="time-extra">
          <span data-el="bpmMini">BPM —</span>
          <span class="dot">·</span>
          <span class="rate" data-el="rateMini">×1.000</span>
        </div>
      </div>
      <div class="controls-grid">
        <div class="ctrl ctrl--vol" data-ctrl="vol">
          <div class="ctrl-head">
            <span class="ctrl-label">ГРОМКОСТЬ</span>
            <kbd class="volume-keys" aria-hidden="true">${volumeKeys[id].label}</kbd>
            <span class="ctrl-value" data-el="volVal">85%</span>
          </div>
          <input class="range" type="range" data-control="volume" min="0" max="100" step="1" value="${DEFAULTS.volume}" aria-label="Громкость деки ${id}" aria-keyshortcuts="${volumeKeys[id].down} ${volumeKeys[id].up}">
        </div>
        <div class="ctrl ctrl--tempo" data-ctrl="tempo">
          <div class="ctrl-head"><span class="ctrl-label">ТЕМП</span><span class="ctrl-value"><b data-el="bpmVal">—</b><small data-el="bpmDelta"></small></span></div>
          <div class="tempo-row">
            <input class="range range--bipolar" type="range" data-control="tempo" min="-${BPM_PCT_RANGE}" max="${BPM_PCT_RANGE}" step="0.1" value="0" aria-label="Темп деки ${id}, процент" disabled>
            <button class="reset-btn" type="button" data-action="tempo-reset" title="Сбросить темп" aria-label="Сбросить темп" disabled>↺</button>
          </div>
          <div class="tempo-modes" role="group" aria-label="Режим изменения темпа, дека ${id}">
            <button class="mode-btn is-active" type="button" data-action="tempo-mode" data-mode="${TEMPO_MODE_PITCH}" aria-pressed="true" title="Оригинал: тон следует за темпом в обе стороны">ПИТЧ</button>
            <button class="mode-btn" type="button" data-action="tempo-mode" data-mode="${TEMPO_MODE_KEY}" aria-pressed="false" title="Ключ↑: вниз — как в оригинале, вверх — тон остаётся прежним">КЛЮЧ↑</button>
          </div>
        </div>
        <div class="ctrl ctrl--low" data-ctrl="low">
          <div class="ctrl-head"><span class="ctrl-label">LOW CUT</span><span class="ctrl-value" data-el="lowVal">20 Hz</span></div>
          <input class="range" type="range" data-control="lowCut" min="0" max="100" step="0.5" value="${DEFAULTS.lowCut}" aria-label="Low cut деки ${id}">
        </div>
        <div class="ctrl ctrl--high" data-ctrl="high">
          <div class="ctrl-head"><span class="ctrl-label">HIGH CUT</span><span class="ctrl-value" data-el="highVal">20 kHz</span></div>
          <input class="range" type="range" data-control="highCut" min="0" max="100" step="0.5" value="${DEFAULTS.highCut}" aria-label="High cut деки ${id}">
        </div>
      </div>
      <div class="deck-foot">
        <button class="mini-btn mini-btn--preview" type="button" data-action="preview" aria-pressed="false" disabled title="Слушать с текущей позиции на выводе «наушники»">ПРОСЛУШКА</button>
        <button class="mini-btn" type="button" data-action="nudge-back" disabled title="Назад на 5 секунд">−5с</button>
        <button class="mini-btn" type="button" data-action="nudge-fwd" disabled title="Вперёд на 5 секунд">+5с</button>
        <button class="mini-btn" type="button" data-action="cue-start" disabled title="В начало трека">0:00</button>
        <span class="loaded-meta" data-el="loadedMeta">—</span>
      </div>`;

    const refs = { root };
    root.querySelectorAll('[data-el]').forEach((el) => {
      refs[el.dataset.el] = el;
    });
    refs.wavePanel = $('.wave-panel', root);
    refs.stages = [refs.waveStage, refs.overviewStage];
    refs.ctrlVol = $('[data-ctrl="vol"]', root);
    refs.ctrlLow = $('[data-ctrl="low"]', root);
    refs.ctrlHigh = $('[data-ctrl="high"]', root);
    refs.ctrlTempo = $('[data-ctrl="tempo"]', root);
    refs.rangeVol = $('[data-control="volume"]', root);
    refs.rangeTempo = $('[data-control="tempo"]', root);
    refs.rangeLow = $('[data-control="lowCut"]', root);
    refs.rangeHigh = $('[data-control="highCut"]', root);
    refs.resetTempo = $('[data-action="tempo-reset"]', root);
    refs.modeButtons = Array.from(root.querySelectorAll('[data-action="tempo-mode"]'));
    refs.previewBtn = $('[data-action="preview"]', root);
    refs.nudgeButtons = Array.from(root.querySelectorAll('[data-action="nudge-back"], [data-action="nudge-fwd"], [data-action="cue-start"]'));

    deck.refs = refs;
    deck.ctxWave = refs.wave.getContext('2d');
    deck.ctxOverview = refs.overview.getContext('2d');

    refs.rangeVol.addEventListener('input', (e) => handleControlInput(deck, 'volume', e.target.value));
    refs.rangeLow.addEventListener('input', (e) => handleControlInput(deck, 'lowCut', e.target.value));
    refs.rangeHigh.addEventListener('input', (e) => handleControlInput(deck, 'highCut', e.target.value));
    refs.rangeTempo.addEventListener('input', (e) => handleControlInput(deck, 'tempo', e.target.value));
    refs.rangeTempo.addEventListener('dblclick', () => resetTempo(deck));

    // Keep the playing deck highlighted when cueing the other one.
    root.addEventListener('pointerdown', () => {
      if (state.activeDeck === deck.id) return;
      const other = decks[otherDeckId(deck.id)];
      if (other.playing && !deck.playing) return;
      state.activeDeck = deck.id;
      refreshTransportState();
    }, { capture: true });

    bindInlineButtons(root, 'button[data-action]', (btn) => {
      const action = btn.dataset.action;
      if (action === 'tempo-reset') resetTempo(deck);
      else if (action === 'tempo-mode') setTempoMode(deck, Number(btn.dataset.mode));
      else if (action === 'preview') togglePreview(deck);
      else if (action === 'nudge-back') jumpDeckBy(deck, -5);
      else if (action === 'nudge-fwd') jumpDeckBy(deck, 5);
      else if (action === 'cue-start') jumpDeckTo(deck, 0);
    });
    attachWaveInteractions(deck);

    deck.resizeObserver = new ResizeObserver(() => {
      measureDeck(deck);
      deck.needsDraw = true;
    });
    deck.resizeObserver.observe(refs.waveStage);
    deck.resizeObserver.observe(refs.overviewStage);
    measureDeck(deck);
  }

  function measureDeck(deck) {
    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    const entries = [
      ['wave', deck.refs.wave, deck.refs.waveStage],
      ['overview', deck.refs.overview, deck.refs.overviewStage],
    ];
    for (const [key, canvas, stage] of entries) {
      const rect = stage.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      deck.sizes[key] = { w, h, dpr };
    }
    deck.needsDraw = true;
  }

  function clearDeckCanvases(deck) {
    const targets = [
      [deck.ctxWave, deck.sizes.wave],
      [deck.ctxOverview, deck.sizes.overview],
    ];
    for (const [ctx, size] of targets) {
      if (!ctx || !size) continue;
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      ctx.clearRect(0, 0, size.w, size.h);
    }
  }

  // ---------------------------------------------------------------------------
  // Waveform peaks + drawing
  // ---------------------------------------------------------------------------

  // Only the two decks need a waveform. Yield during long tracks.
  async function prepareWave(buffer, isCurrent) {
    const length = buffer.length;
    const buckets = Math.min(PEAK_BUCKETS, Math.max(64, Math.floor(length / 64)));
    const peaks = new Float32Array(buckets);
    const scale = buckets / length;
    const blockSize = 131072;
    let sliceStart = performance.now();
    for (let start = 0; start < length; start += blockSize) {
      if (performance.now() - sliceStart >= 4) {
        if (window.scheduler?.yield) await window.scheduler.yield();
        else await new Promise(resolve => setTimeout(resolve, 0));
        if (!isCurrent()) return null;
        sliceStart = performance.now();
      }
      // Starting a source while yielded can detach getChannelData() views.
      const left = buffer.getChannelData(0);
      const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
      const end = Math.min(start + blockSize, length);
      for (let i = start; i < end; i++) {
        const bucket = (i * scale) | 0;
        const v = Math.max(Math.abs(left[i]), Math.abs(right[i]));
        if (v > peaks[bucket]) peaks[bucket] = v;
      }
    }

    let max = 0;
    for (let i = 0; i < buckets; i++) if (peaks[i] > max) max = peaks[i];
    if (max > 0) {
      for (let i = 0; i < buckets; i++) peaks[i] = Math.pow(peaks[i] / max, 0.72);
    }
    return { peaks, buckets, bucketDur: buffer.duration / buckets };
  }

  function peakInRange(peakData, t0, t1) {
    if (!peakData || t1 <= t0) return 0;
    const { peaks, buckets, bucketDur } = peakData;
    let b0 = Math.floor(t0 / bucketDur);
    let b1 = Math.floor(t1 / bucketDur);
    if (b0 < 0) b0 = 0;
    if (b1 >= buckets) b1 = buckets - 1;
    let max = 0;
    for (let i = b0; i <= b1; i++) {
      if (peaks[i] > max) max = peaks[i];
    }
    return max;
  }

  function drawZoomedWave(deck, ctx, size, pos) {
    const W = size.w;
    const H = size.h;
    ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!deck.peakData || !deck.duration) return;

    const mid = H / 2;
    const secPerPx = (WINDOW_SECONDS * deck.rate) / W;
    const leftSec = pos - (W / 2) * secPerPx;
    const rightSec = leftSec + W * secPerPx;
    const dur = deck.duration;
    const active = state.activeDeck === deck.id;
    const accent = DECK_COLORS[deck.id] || DECK_COLORS.A;

    ctx.fillStyle = `rgba(${INK_RGB},0.20)`;
    ctx.fillRect(0, Math.round(mid), W, 1);

    // Beat grid (lives in original-track time, so it compresses/stretches with BPM).
    if (deck.baseBpm) {
      const beatSec = 60 / deck.baseBpm;
      const phase = deck.phase || 0;
      const k0 = Math.ceil((leftSec - phase) / beatSec);
      const k1 = Math.floor((rightSec - phase) / beatSec);
      if (k1 - k0 < 500) {
        for (let k = k0; k <= k1; k++) {
          const x = (phase + k * beatSec - leftSec) / secPerPx;
          const bar = ((k % 4) + 4) % 4 === 0;
          ctx.fillStyle = bar ? `rgba(${accent.rgb},0.26)` : `rgba(${INK_RGB},0.11)`;
          ctx.fillRect(Math.round(x), 0, 1, H);
          if (bar) {
            ctx.fillStyle = `rgba(${accent.rgb},0.85)`;
            ctx.fillRect(Math.round(x), 0, 1, 6);
          }
        }
      }
    }

    const pk = deck.peakData;
    const step = 3;
    const barW = 1.9;
    const maxHalf = H * 0.43;
    const colorPlayed = `rgba(${accent.rgb},${active ? 0.96 : 0.72})`;
    const colorRest = `rgba(${INK_RGB},${active ? 0.50 : 0.34})`;
    const cursorX = W / 2;

    for (let x = 0; x < W; x += step) {
      const tA = leftSec + x * secPerPx;
      const tB = leftSec + (x + step) * secPerPx;
      if (tB < 0 || tA > dur) continue;
      const peak = peakInRange(pk, Math.max(0, tA), Math.min(dur, tB));
      if (peak < 0.006) continue;
      const half = Math.max(1, peak * maxHalf);
      ctx.fillStyle = x + barW / 2 <= cursorX ? colorPlayed : colorRest;
      ctx.fillRect(x, mid - half, barW, half * 2);
    }

    // Fixed centre playhead / cue marker.
    ctx.fillStyle = accent.main;
    ctx.fillRect(Math.round(cursorX) - 1, 0, 2, H);
    ctx.beginPath();
    ctx.moveTo(cursorX - 5, 0);
    ctx.lineTo(cursorX + 5, 0);
    ctx.lineTo(cursorX, 8);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cursorX - 5, H);
    ctx.lineTo(cursorX + 5, H);
    ctx.lineTo(cursorX, H - 8);
    ctx.closePath();
    ctx.fill();
  }

  function drawOverview(deck, ctx, size, pos) {
    const W = size.w;
    const H = size.h;
    ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!deck.peakData || !deck.duration) return;

    const mid = H / 2;
    const dur = deck.duration;
    const pk = deck.peakData;
    const step = 3;
    const barW = 2;
    const maxHalf = H * 0.37;
    const accent = DECK_COLORS[deck.id] || DECK_COLORS.A;

    ctx.fillStyle = `rgba(${INK_RGB},0.18)`;
    ctx.fillRect(0, Math.round(mid), W, 1);

    for (let x = 0; x < W; x += step) {
      const tA = (x / W) * dur;
      const tB = ((x + step) / W) * dur;
      const peak = peakInRange(pk, tA, tB);
      if (peak < 0.006) continue;
      const half = Math.max(1, peak * maxHalf);
      const centerT = ((x + barW / 2) / W) * dur;
      ctx.fillStyle = centerT <= pos ? `rgba(${accent.rgb},0.92)` : `rgba(${INK_RGB},0.38)`;
      ctx.fillRect(x, mid - half, barW, half * 2);
    }

    const markerX = clamp(pos / dur, 0, 1) * W;
    ctx.fillStyle = accent.main;
    ctx.fillRect(markerX - 1, 0, 2, H);
    ctx.fillRect(markerX - 3, 0, 6, 3);
    ctx.fillRect(markerX - 3, H - 3, 6, 3);
  }

  function drawDeck(deck, pos) {
    if (!deck.buffer || !deck.sizes.wave || !deck.sizes.overview) return;
    drawZoomedWave(deck, deck.ctxWave, deck.sizes.wave, pos);
    drawOverview(deck, deck.ctxOverview, deck.sizes.overview, pos);
    deck.needsDraw = false;
  }

  // ---------------------------------------------------------------------------
  // Playback engine
  // ---------------------------------------------------------------------------

  function anchorDeck(deck) {
    if (!deck.playing || deck.scrubbing || !audio) return;
    const now = audio.ctx.currentTime;
    if (deck.activeEngine === 'stretch') {
      if (deck.sourcePending) return;
      deck.position = livePosition(deck);
      deck.stretchPos = deck.position;
      deck.stretchPosAt = now;
      return;
    }
    if (!deck.source) return;
    const pos = deck.startOffset + Math.max(0, now - deck.startCtx) * deck.rate;
    deck.position = clamp(pos, 0, deck.duration);
    deck.startOffset = deck.position;
    deck.startCtx = now;
  }

  function livePosition(deck) {
    if (!deck.buffer) return 0;
    if (!deck.playing || deck.scrubbing || !audio) {
      return clamp(deck.position, 0, deck.duration);
    }
    if (deck.activeEngine === 'stretch') {
      if (deck.sourcePending) return clamp(deck.position, 0, deck.duration);
      const pos = deck.stretchPos + Math.max(0, audio.ctx.currentTime - deck.stretchPosAt) * deck.rate;
      return clamp(pos, 0, deck.duration);
    }
    if (!deck.source) return clamp(deck.position, 0, deck.duration);
    const pos = deck.startOffset + Math.max(0, audio.ctx.currentTime - deck.startCtx) * deck.rate;
    return clamp(pos, 0, deck.duration);
  }

  // ---------------------------------------------------------------------------
  // Key-lock engine (WSOLA AudioWorklet, only for tempo up in «КЛЮЧ↑» mode)
  // ---------------------------------------------------------------------------

  function wantsStretch(deck) {
    return deck.tempoMode === TEMPO_MODE_KEY && deck.rate > STRETCH_RATE_EPS && !state.workletFailed;
  }

  function ensureStretchNode(deck) {
    if (deck.stretch && deck.stretch.node) return Promise.resolve(deck.stretch);
    if (state.workletFailed || !audio || !audio.ctx.audioWorklet) return Promise.resolve(null);
    if (!deck.stretchPromise) {
      deck.stretchPromise = (async () => {
        try {
          audio.workletReady ??= audio.ctx.audioWorklet.addModule(WORKLET_URL);
          await audio.workletReady;
          const node = new AudioWorkletNode(audio.ctx, 'wsola-stretch', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          const gain = audio.ctx.createGain();
          gain.gain.value = 0;
          node.connect(gain);
          gain.connect(deck.nodes.lowCut);
          const st = { node, gain, gen: 0, playing: false };
          node.port.onmessage = (event) => onStretchMessage(deck, st, event.data || {});
          deck.stretch = st;
          return st;
        } catch (_) {
          state.workletFailed = true;
          deck.stretchPromise = null;
          // The mode switch must not pretend to be in key-lock when it fell back.
          for (const otherId of DECK_IDS) {
            const other = decks[otherId];
            if (other.tempoMode === TEMPO_MODE_KEY) {
              other.tempoMode = TEMPO_MODE_PITCH;
              renderDeck(other);
            }
          }
          toast('Ключ↑ недоступен (страница открыта не по http?) — темп меняется как в режиме «ПИТЧ».');
          return null;
        }
      })();
    }
    return deck.stretchPromise;
  }

  function loadStretchBuffer(deck, st) {
    if (deck.stretchBuffer === deck.buffer) return;
    const buffer = deck.buffer;
    const count = Math.min(buffer.numberOfChannels, 2);
    const channels = [];
    for (let c = 0; c < count; c++) channels.push(new Float32Array(buffer.getChannelData(c)));
    st.node.port.postMessage({ type: 'load', channels, sampleRate: buffer.sampleRate }, channels.map((ch) => ch.buffer));
    deck.stretchBuffer = buffer;
  }

  function onStretchMessage(deck, st, msg) {
    if (msg.type === 'pos') {
      if (msg.gen === st.gen && deck.activeEngine === 'stretch' && deck.playing && !deck.sourcePending && audio) {
        deck.stretchPos = msg.pos;
        deck.stretchPosAt = audio.ctx.currentTime;
      }
      return;
    }
    if (msg.type === 'ended') {
      if (msg.gen !== st.gen || deck.activeEngine !== 'stretch' || !deck.playing) return;
      st.playing = false;
      deck.playing = false;
      deck.activeEngine = null;
      deck.position = deck.duration;
      deck.stretchPos = deck.duration;
      if (audio) {
        const now = audio.ctx.currentTime;
        try {
          st.gain.gain.cancelScheduledValues(now);
          st.gain.gain.setValueAtTime(0, now);
        } catch (_) {}
      }
      if (deck.id === state.activeDeck) {
        const other = decks[otherDeckId(deck.id)];
        if (other.playing || other.buffer) state.activeDeck = other.id;
      }
      onDeckStateChanged();
    }
  }

  function beginStretchPlay(deck, offset) {
    if (!audio) return false;
    const ctx = audio.ctx;
    const gen = ++deck.sourceGen;
    const off = clamp(offset, 0, deck.duration);
    deck.playing = true;
    deck.scrubbing = false;
    deck.activeEngine = 'stretch';
    deck.sourcePending = gen;
    deck.position = off;
    deck.stretchPos = off;
    deck.stretchPosAt = ctx.currentTime;
    const launch = (st) => {
      if (deck.sourcePending !== gen || !deck.playing) return;
      deck.sourcePending = 0;
      if (!st) {
        // Worklet unavailable: fall back to plain varispeed so playback never stalls.
        deck.activeEngine = null;
        deck.playing = false;
        if (startSource(deck, off, true)) onDeckStateChanged();
        return;
      }
      loadStretchBuffer(deck, st);
      const now = ctx.currentTime;
      deck.stretchPosAt = now;
      st.gen = gen;
      st.playing = true;
      const g = st.gain.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(0.0001, now);
      g.linearRampToValueAtTime(1, now + TRANSPORT_FADE);
      st.node.port.postMessage({ type: 'play', gen, start: off, rate: deck.rate });
    };
    if (deck.stretch && deck.stretch.node) launch(deck.stretch);
    else ensureStretchNode(deck).then(launch);
    return true;
  }

  function stopStretch(deck, fade) {
    const st = deck.stretch;
    if (!st || !audio) return;
    const now = audio.ctx.currentTime;
    const g = st.gain.gain;
    try {
      if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now);
      else {
        g.cancelScheduledValues(now);
        g.setValueAtTime(Math.max(0.0001, g.value), now);
      }
      g.linearRampToValueAtTime(0, now + fade);
    } catch (_) {}
    const gen = st.gen;
    st.playing = false;
    window.setTimeout(() => {
      if (st.gen === gen) {
        try { st.node.port.postMessage({ type: 'stop', gen }); } catch (_) {}
      }
    }, Math.ceil(fade * 1000) + 20);
  }

  // Re-picks the playback engine after the rate or the tempo mode changed.
  // The caller must have anchored the deck first (deck.position is current).
  function syncEngineToRate(deck) {
    if (!audio || !deck.playing || deck.scrubbing) return;
    const wantStretch = wantsStretch(deck);
    const cur = deck.activeEngine;
    if (wantStretch && cur !== 'stretch') {
      // Keep playing while the worklet loads. Hand over at the live position
      // only once its PCM copy is ready, even on a slow first module load.
      if (!deck.stretch) {
        deck.source?.playbackRate.setTargetAtTime(deck.rate, audio.ctx.currentTime, CONTROL_SMOOTHING);
        ensureStretchNode(deck).then(st => {
          if (st && deck.activeEngine === 'buffer' && wantsStretch(deck)) {
            anchorDeck(deck);
            syncEngineToRate(deck);
          }
        });
        return;
      }
      if (deck.stretchBuffer !== deck.buffer) {
        loadStretchBuffer(deck, deck.stretch);
        anchorDeck(deck);
      }
      const pos = deck.position;
      if (deck.source) stopSourceWithFade(deck, 0.01);
      deck.sourcePending = 0;
      deck.playing = true;
      beginStretchPlay(deck, pos);
    } else if (!wantStretch && cur === 'stretch') {
      const pos = deck.position;
      stopStretch(deck, 0.01);
      deck.sourcePending = 0;
      deck.activeEngine = null;
      deck.playing = false;
      if (!startSource(deck, pos, false)) onDeckStateChanged();
    } else if (cur === 'stretch') {
      if (deck.stretch && !deck.sourcePending) {
        deck.stretch.node.port.postMessage({ type: 'rate', gen: deck.stretch.gen, rate: deck.rate });
      }
    } else if (deck.source) {
      deck.source.playbackRate.setTargetAtTime(deck.rate, audio.ctx.currentTime, CONTROL_SMOOTHING);
    }
  }

  function stopSourceWithFade(deck, fade) {
    const src = deck.source;
    const env = deck.envGain;
    deck.source = null;
    deck.envGain = null;
    if (!src) {
      if (env) {
        try { env.disconnect(); } catch (_) {}
      }
      return;
    }
    const ctx = audio.ctx;
    const now = ctx.currentTime;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try { src.disconnect(); } catch (_) {}
      try { if (env) env.disconnect(); } catch (_) {}
    };

    src.onended = null;
    try {
      if (env) {
        const gain = env.gain;
        if (typeof gain.cancelAndHoldAtTime === 'function') {
          gain.cancelAndHoldAtTime(now);
        } else {
          gain.cancelScheduledValues(now);
          gain.setValueAtTime(Math.max(0.0001, gain.value), now);
        }
        gain.linearRampToValueAtTime(0, now + fade);
      }
      src.stop(now + fade + 0.03);
    } catch (_) {
      try { src.stop(); } catch (__) {}
    }
    src.onended = cleanup;
    window.setTimeout(cleanup, (fade + 0.08) * 1000);
  }

  function startSource(deck, offset, wrapAtEnd) {
    if (!audio || !deck.buffer || !deck.nodes) return false;
    const ctx = audio.ctx;
    const dur = deck.duration;
    let off = clamp(offset, 0, dur);
    if (off >= dur - 0.02) {
      off = wrapAtEnd ? 0 : Math.max(0, dur - 0.02);
    }

    let src;
    let env;
    let now;
    try {
      src = ctx.createBufferSource();
      src.buffer = deck.buffer;
      src.playbackRate.value = deck.rate;
      env = ctx.createGain();
      now = ctx.currentTime;
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(1, now + TRANSPORT_FADE);
      src.connect(env);
      env.connect(deck.nodes.lowCut);
    } catch (_) {
      try { if (src) src.disconnect(); } catch (__) {}
      try { if (env) env.disconnect(); } catch (__) {}
      return false;
    }

    deck.source = src;
    deck.envGain = env;
    deck.activeEngine = 'buffer';
    deck.sourcePending = 0;
    deck.playing = true;
    deck.scrubbing = false;
    deck.startCtx = now;
    deck.startOffset = off;
    deck.position = off;

    src.onended = () => {
      if (deck.source !== src) return;
      deck.source = null;
      deck.envGain = null;
      deck.activeEngine = null;
      deck.playing = false;
      deck.scrubbing = false;
      deck.position = deck.duration;
      clearScrubTimer(deck);
      try { src.disconnect(); } catch (_) {}
      try { env.disconnect(); } catch (_) {}
      if (deck.id === state.activeDeck) {
        const other = decks[otherDeckId(deck.id)];
        if (other.playing || other.buffer) state.activeDeck = other.id;
      }
      onDeckStateChanged();
    };

    try {
      src.start(now, off);
    } catch (_) {
      deck.source = null;
      deck.envGain = null;
      deck.activeEngine = null;
      deck.playing = false;
      try { src.disconnect(); } catch (__) {}
      try { env.disconnect(); } catch (__) {}
      return false;
    }
    return true;
  }

  function startDeck(deck, offset = deck.position) {
    if (!deck.buffer) {
      if (deck.loading) toast(`Дека ${deck.id}: трек ещё декодируется…`);
      else if (deck.error) toast(`Дека ${deck.id}: трек не декодирован, выбери другой.`);
      else toast(`На деке ${deck.id} нет трека.`);
      return false;
    }
    if (!ensureAudio()) return false;
    clearScrubTimer(deck);
    stopPreview(deck);
    if (deck.source) stopSourceWithFade(deck, 0.008);
    if (deck.stretch && (deck.stretch.playing || deck.sourcePending)) stopStretch(deck, 0.008);
    deck.sourcePending = 0;
    deck.activeEngine = null;
    deck.scrubbing = false;
    deck.playing = false;
    if (offset >= deck.duration - 0.02) offset = 0;
    return wantsStretch(deck) ? beginStretchPlay(deck, offset) : startSource(deck, offset, true);
  }

  function stopDeck(deck, options = {}) {
    const notify = options.notify !== false;
    const fade = options.fade == null ? TRANSPORT_FADE : options.fade;
    const wasPlaying = deck.playing || !!deck.source || !!(deck.stretch && deck.stretch.playing);
    if (deck.playing) anchorDeck(deck);
    clearScrubTimer(deck);
    stopPreview(deck);
    if (deck.source) stopSourceWithFade(deck, fade);
    if (deck.stretch && (deck.stretch.playing || deck.sourcePending)) stopStretch(deck, fade);
    deck.sourcePending = 0;
    deck.activeEngine = null;
    deck.playing = false;
    deck.scrubbing = false;
    deck.needsDraw = true;
    if (notify && wasPlaying) onDeckStateChanged();
    return wasPlaying;
  }

  function clearScrubTimer(deck) {
    if (deck.scrubTimer) {
      window.clearTimeout(deck.scrubTimer);
      deck.scrubTimer = 0;
    }
  }

  function scheduleScrubEnd(deck, delay) {
    clearScrubTimer(deck);
    deck.scrubTimer = window.setTimeout(() => {
      deck.scrubTimer = 0;
      endScrub(deck);
    }, delay);
  }

  function beginScrub(deck) {
    if (!deck.buffer || deck.scrubbing) return;
    clearScrubTimer(deck);
    // While the cue point is being moved the preview goes silent and resumes
    // from the new position once the scrub settles (see endScrub).
    if (deck.previewOn) stopPreview(deck, { keepFlag: true });
    if (deck.playing) {
      anchorDeck(deck);
      if (deck.source) stopSourceWithFade(deck, 0.008);
      if (deck.stretch && (deck.stretch.playing || deck.sourcePending)) stopStretch(deck, 0.008);
      deck.sourcePending = 0;
      deck.activeEngine = null;
      deck.scrubbing = true;
    } else {
      deck.scrubbing = true;
      deck.position = clamp(deck.position, 0, deck.duration);
    }
    deck.needsDraw = true;
  }

  function endScrub(deck) {
    clearScrubTimer(deck);
    if (!deck.scrubbing) return;
    deck.scrubbing = false;
    if (deck.playing) {
      if (deck.position >= deck.duration - 0.02) {
        deck.playing = false;
        deck.position = deck.duration;
        onDeckStateChanged();
      } else {
        const started = wantsStretch(deck) ? beginStretchPlay(deck, deck.position) : startSource(deck, deck.position, false);
        if (!started) {
          deck.playing = false;
          onDeckStateChanged();
        }
      }
      deck.needsDraw = true;
    }
    if (deck.previewOn && deck.buffer) startPreview(deck, deck.position);
  }

  function jumpDeckTo(deck, position) {
    if (!deck.buffer) return;
    clearScrubTimer(deck);
    if (!deck.scrubbing) beginScrub(deck);
    deck.position = clamp(position, 0, deck.duration);
    deck.needsDraw = true;
    endScrub(deck);
  }

  function jumpDeckBy(deck, deltaSeconds) {
    if (!deck.buffer) return;
    jumpDeckTo(deck, livePosition(deck) + deltaSeconds * deck.rate);
  }

  function finalizeScrub(deck) {
    if (deck.drag) finishDeckDrag(deck);
    else if (deck.scrubbing) endScrub(deck);
  }

  // ---------------------------------------------------------------------------
  // Preview output (headphones) + output device routing
  // ---------------------------------------------------------------------------

  function audioCtor() {
    return window.AudioContext || window.webkitAudioContext || null;
  }

  function supportsSinkSelection() {
    const Ctor = audioCtor();
    return !!Ctor && typeof Ctor.prototype.setSinkId === 'function';
  }

  function applyMainSink() {
    if (!audio || typeof audio.ctx.setSinkId !== 'function') return;
    const id = state.mainOutput || '';
    if (audio.appliedSink === id) return;
    audio.appliedSink = id;
    audio.ctx.setSinkId(id).then(() => {
      // Preview set to «как основной» follows the main output.
      if (!state.previewOutput && preview.ctx) {
        preview.appliedSink = null;
        applyPreviewSink();
      }
    }).catch(() => {
      audio.appliedSink = '';
      if (state.mainOutput) {
        state.mainOutput = '';
        renderOutputs();
        toast('Не удалось переключить основной вывод — звук остался на системном.');
        audio.ctx.setSinkId('').catch(() => {});
        if (!state.previewOutput && preview.ctx) {
          preview.appliedSink = null;
          applyPreviewSink();
        }
      }
    });
  }

  function previewSinkTarget() {
    // An empty preview choice means "same device as the main output".
    return state.previewOutput || state.mainOutput || '';
  }

  function applyPreviewSink() {
    if (!preview.ctx || typeof preview.ctx.setSinkId !== 'function') return;
    const id = previewSinkTarget();
    if (preview.appliedSink === id) return;
    preview.appliedSink = id;
    preview.ctx.setSinkId(id).catch(() => {
      preview.appliedSink = '';
      if (state.previewOutput) {
        state.previewOutput = '';
        renderOutputs();
        toast('Не удалось открыть вывод для наушников — прослушка идёт на системный вывод.');
        preview.ctx.setSinkId('').catch(() => {});
      }
    });
  }

  async function refreshOutputDevices() {
    const md = navigator.mediaDevices;
    if (!md || typeof md.enumerateDevices !== 'function') {
      state.devices = [];
      renderOutputs();
      return;
    }
    try {
      const all = await md.enumerateDevices();
      state.devices = all
        .filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Выход ${i + 1}` }));
    } catch (_) {
      state.devices = [];
    }
    if (state.mainOutput && !state.devices.some((d) => d.deviceId === state.mainOutput)) state.mainOutput = '';
    if (state.previewOutput && !state.devices.some((d) => d.deviceId === state.previewOutput)) state.previewOutput = '';
    // A preview set to «как основной» may have to follow a changed main output.
    if (preview.ctx && preview.appliedSink !== previewSinkTarget()) applyPreviewSink();
    renderOutputs();
  }

  // Chrome may hide non-default outputs until microphone permission is
  // granted. Only ask when the user explicitly picks this option.
  async function requestDeviceLabels() {
    if (state.labelsAsked) return;
    const md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') return;
    state.labelsAsked = true;
    if (state.devices.length && state.devices.every((d) => !/^Выход \d+$/.test(d.label))) return;
    try {
      const stream = await md.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      await refreshOutputDevices();
    } catch (_) {
      state.labelsAsked = false;
      toast('Список устройств недоступен. Можно использовать системный выход.');
    }
  }

  function renderOutputs() {
    const supported = supportsSinkSelection();
    const fill = (select, selected, firstLabel) => {
      if (!select) return;
      select.replaceChildren();
      const first = document.createElement('option');
      first.value = '';
      first.textContent = firstLabel;
      select.appendChild(first);
      for (const dev of state.devices) {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label;
        select.appendChild(opt);
      }
      if (supported && !state.labelsAsked && navigator.mediaDevices?.getUserMedia &&
          (!state.devices.length || state.devices.some(d => /^Выход \d+$/.test(d.label)))) {
        select.appendChild(new Option('Показать устройства (доступ к микрофону)…', 'request-devices'));
      }
      select.value = selected;
      if (select.value !== selected) select.value = '';
      select.disabled = !supported;
      if (!supported) select.title = 'Выбор устройства вывода не поддерживается этим браузером (нужен Chrome или Edge)';
      else if (!state.devices.length) select.title = 'Нажми, чтобы разрешить доступ к списку устройств';
      else select.title = 'Куда выводить звук';
    };
    fill(dom.mainOutput, state.mainOutput, 'системный');
    fill(dom.previewOutput, state.previewOutput, 'как основной');
  }

  function onMainOutputChange() {
    if (dom.mainOutput.value === 'request-devices') {
      dom.mainOutput.value = state.mainOutput;
      void requestDeviceLabels();
      return;
    }
    state.mainOutput = dom.mainOutput.value || '';
    if (audio) applyMainSink();
    renderOutputs();
  }

  function onPreviewOutputChange() {
    if (dom.previewOutput.value === 'request-devices') {
      dom.previewOutput.value = state.previewOutput;
      void requestDeviceLabels();
      return;
    }
    state.previewOutput = dom.previewOutput.value || '';
    if (preview.ctx) applyPreviewSink();
    renderOutputs();
  }

  function ensurePreviewCtx() {
    if (preview.ctx) {
      if (preview.ctx.state === 'suspended') preview.ctx.resume().catch(() => {});
      return preview;
    }
    const Ctor = audioCtor();
    if (!Ctor) return null;
    try {
      const ctx = new Ctor({ latencyHint: 'interactive' });
      const gain = ctx.createGain();
      gain.gain.value = PREVIEW_GAIN;
      gain.connect(ctx.destination);
      preview.ctx = ctx;
      preview.gain = gain;
      preview.appliedSink = null;
      applyPreviewSink();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return preview;
    } catch (_) {
      return null;
    }
  }

  function stopPreview(deck, options = {}) {
    if (!deck.previewOn && !deck.pv) return;
    const keepFlag = options.keepFlag === true;
    const pv = deck.pv;
    deck.pv = null;
    deck.pvGen++;
    if (!keepFlag) deck.previewOn = false;
    if (pv && pv.src) {
      const ctx = pv.ctx;
      const now = ctx.currentTime;
      const src = pv.src;
      const env = pv.env;
      src.onended = null;
      try {
        const g = env.gain;
        if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now);
        else {
          g.cancelScheduledValues(now);
          g.setValueAtTime(Math.max(0.0001, g.value), now);
        }
        g.linearRampToValueAtTime(0, now + PREVIEW_FADE);
        src.stop(now + PREVIEW_FADE + 0.02);
      } catch (_) {}
      window.setTimeout(() => {
        try { src.disconnect(); } catch (_) {}
        try { env.disconnect(); } catch (_) {}
      }, (PREVIEW_FADE + 0.08) * 1000);
    }
    if (!keepFlag) renderDeck(deck);
  }

  function startPreview(deck, offset) {
    if (!deck.buffer) return false;
    const pvCtx = ensurePreviewCtx();
    if (!pvCtx) {
      toast('Прослушка недоступна: браузер не поддерживает Web Audio.');
      return false;
    }
    stopPreview(deck, { keepFlag: true });
    const ctx = pvCtx.ctx;
    const dur = deck.duration;
    let off = clamp(offset, 0, dur);
    if (off >= dur - 0.05) off = 0;
    let src = null;
    let env = null;
    try {
      src = ctx.createBufferSource();
      src.buffer = deck.buffer;
      src.playbackRate.value = deck.rate;
      env = ctx.createGain();
      const now = ctx.currentTime;
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(clamp(deck.volume / 100, 0, 1), now + PREVIEW_FADE);
      src.connect(env);
      env.connect(pvCtx.gain);
      deck.pv = { ctx, src, env, gen: ++deck.pvGen, startCtx: now, startOffset: off };
      deck.previewOn = true;
      src.onended = () => {
        if (!deck.pv || deck.pv.src !== src) return;
        deck.pv = null;
        deck.previewOn = false;
        try { src.disconnect(); } catch (_) {}
        try { env.disconnect(); } catch (_) {}
        renderDeck(deck);
      };
      src.start(now, off);
      renderDeck(deck);
      return true;
    } catch (_) {
      try { if (src) src.disconnect(); } catch (__) {}
      try { if (env) env.disconnect(); } catch (__) {}
      return false;
    }
  }

  function togglePreview(deck) {
    if (!deck.buffer) return;
    if (deck.previewOn) {
      stopPreview(deck);
      return;
    }
    const from = deck.playing && !deck.scrubbing ? livePosition(deck) : deck.position;
    const started = startPreview(deck, from);
    // Preview always uses the varispeed buffer source; in key-lock mode the
    // headphones still pitch up so the person knows what they are hearing.
    if (started && wantsStretch(deck)) {
      toast('Прослушка идёт как винил: тон следует за темпом, в эфире ключ сохранится.');
    }
  }

  // ---------------------------------------------------------------------------
  // BPM analysis + loading
  // ---------------------------------------------------------------------------

  function applyBpmToDeck(deck, result) {
    // Detection only relabels the tempo, never interrupts an ongoing mix.
    const bpm = result && result.bpm != null ? result.bpm : null;
    deck.baseBpm = bpm;
    deck.phase = bpm != null ? result.phase || 0 : 0;
    deck.bpmApprox = false; // uncertain results never reach the deck as a number
    deck.bpmConfidence = result.confidence || 0;
    deck.bpmStatus = 'done';
    deck.targetBpm = bpm != null ? bpm * deck.rate : null;
    deck.needsDraw = true;
    renderTempo(deck);
  }

  function fallbackBpm(reason) {
    return { bpm: null, phase: 0, confidence: 0, approx: false, fallback: reason || 'analysis failed', undetermined: true };
  }

  // Only a confident, non-fallback detection becomes a usable BPM.
  function normalizeBpmResult(raw) {
    const bpm = raw ? Number(raw.bpm) : NaN;
    const confidence = raw ? clamp(Number(raw.confidence) || 0, 0, 1) : 0;
    const valid = isFinite(bpm) && bpm >= 40 && bpm <= 220;
    const fallback = raw && raw.fallback ? String(raw.fallback) : null;
    const trusted = valid && !raw.approx && !fallback && confidence >= BPM_MIN_CONFIDENCE;
    if (trusted) {
      return {
        bpm,
        phase: Number(raw.phase) || 0,
        confidence,
        approx: false,
        fallback: null,
        undetermined: false,
      };
    }
    return {
      bpm: null,
      phase: 0,
      confidence,
      approx: false,
      fallback: fallback || (valid ? 'low confidence' : 'bad result'),
      undetermined: true,
    };
  }

  // The pending list contains tracks, never decoded audio. A new folder
  // invalidates both running workers and pending results from the old files.
  const bpmQueue = [];
  let bpmSession = new AbortController();
  let activeBpmJobs = 0;

  function queueBpm(tracks) {
    // New imports first, keeping the order of the files within each batch.
    for (let i = tracks.length - 1; i >= 0; i--) {
      const track = tracks[i];
      if (track.bpmStatus !== 'idle') continue;
      track.bpmStatus = 'queued';
      bpmQueue.push(track);
    }
    pumpBpmQueue();
  }

  function pumpBpmQueue() {
    while (activeBpmJobs < 2 && bpmQueue.length) {
      // If the user cues a track, let it skip the rest of the folder.
      const priority = DECK_IDS.map(id => decks[id].track).find(t => t?.bpmStatus === 'queued');
      const track = priority || bpmQueue.pop();
      if (track.bpmStatus !== 'queued') continue;
      track.bpmStatus = 'working';
      renderTrackBpm(track);
      activeBpmJobs++;
      runBpmJob(track, bpmSession.signal);
    }
  }

  async function runBpmJob(track, signal) {
    try {
      const deck = DECK_IDS.map(id => decks[id]).find(d => d.track === track);
      let result;
      try {
        const raw = await analyzeBpm(track.file, deck?.buffer || track.decoding, signal);
        result = normalizeBpmResult(raw);
      } catch {
        result = fallbackBpm('analysis failed');
      }
      if (signal.aborted || state.trackById.get(track.id) !== track) return;
      track.bpmStatus = 'done';
      track.bpm = result.bpm;
      track.bpmResult = result;
      renderTrackBpm(track);
      for (const id of DECK_IDS) {
        const current = decks[id];
        if (current.track === track && current.buffer) {
          applyBpmToDeck(current, result);
        }
      }
    } finally {
      if (!signal.aborted) {
        activeBpmJobs--;
        pumpBpmQueue();
      }
    }
  }

  // Share the in-flight full-rate decode with analysis and the other deck.
  // Never keep a decoded buffer in the library once playback releases it.
  function decodeForDeck(track, context) {
    if (!track.decoding) {
      track.decoding = track.file.arrayBuffer()
        .then(bytes => state.trackById.get(track.id) === track ? context.decodeAudioData(bytes) : null)
        .finally(() => { track.decoding = null; });
    }
    return track.decoding;
  }

  async function loadTrackToDeck(deckId, track) {
    const deck = decks[deckId];
    if (!track) return;
    if (deck.track === track && deck.buffer && !deck.loading) {
      toast(`«${track.name}» уже загружен на деку ${deckId}.`);
      return;
    }
    const engine = ensureAudio();
    if (!engine) return;

    const seq = ++deck.loadSeq;
    clearScrubTimer(deck);
    deck.drag = null;
    deck.refs.waveStage.classList.remove('is-dragging');
    deck.refs.overviewStage.classList.remove('is-dragging');
    stopPreview(deck);
    if (deck.source) {
      if (deck.playing) anchorDeck(deck);
      stopSourceWithFade(deck, 0.01);
    }
    if (deck.stretch && (deck.stretch.playing || deck.sourcePending)) stopStretch(deck, 0.01);
    deck.sourcePending = 0;
    deck.activeEngine = null;
    if (deck.stretch && deck.stretch.node) {
      try { deck.stretch.node.port.postMessage({ type: 'dispose' }); } catch (_) {}
    }
    deck.stretchBuffer = null;

    deck.playing = false;
    deck.scrubbing = false;
    deck.buffer = null;
    deck.peakData = null;
    deck.track = track;
    deck.loading = true;
    deck.error = null;
    deck.position = 0;
    deck.duration = 0;
    deck.baseBpm = null;
    deck.targetBpm = null;
    deck.phase = 0;
    deck.tempoPct = DEFAULTS.tempo;
    deck.rate = 1;
    deck.bpmStatus = 'working';
    deck.bpmApprox = false;
    deck.bpmConfidence = 0;
    deck.needsDraw = true;
    clearDeckCanvases(deck);
    refreshAfterLibraryChange();

    try {
      // Reusing the other deck's immutable buffer keeps its audio untouched.
      const other = decks[otherDeckId(deckId)];
      const shared = other.track === track && other.buffer;
      const decoded = shared || await decodeForDeck(track, engine.ctx);
      if (deck.loadSeq !== seq || !decoded) return;

      deck.buffer = decoded;
      deck.duration = decoded.duration;
      deck.peakData = shared ? other.peakData : null;
      deck.loading = false;
      deck.error = null;
      deck.needsDraw = true;

      if (track.bpmStatus === 'done' && track.bpmResult) {
        applyBpmToDeck(deck, track.bpmResult);
      }
      refreshAfterLibraryChange();
      if (!deck.peakData) {
        const peaks = await prepareWave(decoded, () => deck.loadSeq === seq);
        if (!peaks || deck.loadSeq !== seq) return;
        deck.peakData = peaks;
        deck.needsDraw = true;
      }
    } catch (_) {
      if (deck.loadSeq !== seq) return;
      deck.loading = false;
      deck.buffer = null;
      deck.peakData = null;
      deck.error = 'decode';
      deck.bpmStatus = 'idle';
      deck.duration = 0;
      deck.position = 0;
      deck.needsDraw = true;
      clearDeckCanvases(deck);
      refreshAfterLibraryChange();
      toast(`Не удалось декодировать «${track.name}». Формат не поддерживается браузером.`);
    }
  }

  function resetDeck(deck) {
    deck.loadSeq++;
    clearScrubTimer(deck);
    deck.drag = null;
    deck.refs.waveStage.classList.remove('is-dragging');
    deck.refs.overviewStage.classList.remove('is-dragging');
    stopPreview(deck);
    if (deck.source) stopSourceWithFade(deck, 0.008);
    if (deck.stretch && (deck.stretch.playing || deck.sourcePending)) stopStretch(deck, 0.008);
    deck.sourcePending = 0;
    deck.activeEngine = null;
    if (deck.stretch && deck.stretch.node) {
      try { deck.stretch.node.port.postMessage({ type: 'dispose' }); } catch (_) {}
    }
    deck.stretchBuffer = null;
    deck.source = null;
    deck.envGain = null;
    deck.buffer = null;
    deck.peakData = null;
    deck.track = null;
    deck.loading = false;
    deck.error = null;
    deck.playing = false;
    deck.scrubbing = false;
    deck.position = 0;
    deck.duration = 0;
    deck.baseBpm = null;
    deck.targetBpm = null;
    deck.bpmStatus = 'idle';
    deck.bpmApprox = false;
    deck.bpmConfidence = 0;
    deck.phase = 0;
    deck.tempoPct = DEFAULTS.tempo;
    deck.rate = 1;
    deck.volume = DEFAULTS.volume;
    deck.lowCut = DEFAULTS.lowCut;
    deck.highCut = DEFAULTS.highCut;
    deck.needsDraw = true;

    if (audio && deck.nodes) {
      const now = audio.ctx.currentTime;
      const { vol, lowCut, highCut } = deck.nodes;
      vol.gain.cancelScheduledValues(now);
      vol.gain.setValueAtTime(DEFAULTS.volume / 100, now);
      lowCut.frequency.cancelScheduledValues(now);
      lowCut.frequency.setValueAtTime(lowCutFrequency(DEFAULTS.lowCut), now);
      highCut.frequency.cancelScheduledValues(now);
      highCut.frequency.setValueAtTime(highCutFrequency(DEFAULTS.highCut), now);
    }
    clearDeckCanvases(deck);
  }

  function resetSessionForNewFolder(folderName, tracks) {
    bpmQueue.length = 0;
    bpmSession.abort();
    // An old file read or native decode cannot be interrupted. Don't make
    // the next folder wait for it, or let its completion free a new slot.
    activeBpmJobs = 0;
    bpmSession = new AbortController();
    for (const id of DECK_IDS) resetDeck(decks[id]);
    state.activeDeck = 'A';
    state.tracks = tracks;
    libraryChanged = true;
    state.trackById = new Map(tracks.map((track) => [track.id, track]));
    metadataQueue.length = 0;
    queueMetadata(tracks);
    state.folderName = folderName;
    dom.trackSearch.value = '';
    refreshAfterLibraryChange();
    if (tracks[0]) loadTrackToDeck('A', tracks[0]);
    if (tracks[1]) loadTrackToDeck('B', tracks[1]);
    queueBpm(tracks);
  }

  // ---------------------------------------------------------------------------
  // Mixer controls
  // ---------------------------------------------------------------------------

  function handleControlInput(deck, control, rawValue) {
    const value = parseFloat(rawValue);
    if (!isFinite(value)) return;
    if (control === 'volume') setDeckVolume(deck, value);
    else if (control === 'lowCut') setDeckLowCut(deck, value);
    else if (control === 'highCut') setDeckHighCut(deck, value);
    else if (control === 'tempo') setDeckTempo(deck, value);
  }

  function setDeckVolume(deck, value) {
    deck.volume = clamp(value, 0, 100);
    if (audio && deck.nodes) {
      deck.nodes.vol.gain.setTargetAtTime(deck.volume / 100, audio.ctx.currentTime, CONTROL_SMOOTHING);
    }
    if (deck.pv && deck.pv.env) {
      deck.pv.env.gain.setTargetAtTime(deck.volume / 100, deck.pv.ctx.currentTime, CONTROL_SMOOTHING);
    }
    renderVolume(deck);
  }

  function setDeckLowCut(deck, value) {
    deck.lowCut = clamp(value, 0, 100);
    if (audio && deck.nodes) {
      deck.nodes.lowCut.frequency.setTargetAtTime(lowCutFrequency(deck.lowCut), audio.ctx.currentTime, CONTROL_SMOOTHING);
    }
    renderLowCut(deck);
  }

  function setDeckHighCut(deck, value) {
    deck.highCut = clamp(value, 0, 100);
    if (audio && deck.nodes) {
      deck.nodes.highCut.frequency.setTargetAtTime(highCutFrequency(deck.highCut), audio.ctx.currentTime, CONTROL_SMOOTHING);
    }
    renderHighCut(deck);
  }

  function setDeckTempo(deck, value) {
    if (!deck.buffer) return;
    const pct = clamp(Math.round(value * 10) / 10, -BPM_PCT_RANGE, BPM_PCT_RANGE);
    anchorDeck(deck);
    deck.tempoPct = pct;
    deck.rate = 1 + pct / 100;
    deck.targetBpm = deck.baseBpm == null ? null : deck.baseBpm * deck.rate;
    syncEngineToRate(deck);
    if (deck.pv && deck.pv.src) {
      deck.pv.src.playbackRate.setTargetAtTime(deck.rate, deck.pv.ctx.currentTime, CONTROL_SMOOTHING);
    }
    deck.needsDraw = true;
    renderTempo(deck);
  }

  function resetTempo(deck) {
    setDeckTempo(deck, 0);
  }

  function setTempoMode(deck, mode) {
    if (mode !== TEMPO_MODE_PITCH && mode !== TEMPO_MODE_KEY) return;
    if (deck.tempoMode === mode) return;
    if (mode === TEMPO_MODE_KEY && (state.workletFailed || !ensureAudio()?.ctx.audioWorklet)) {
      state.workletFailed = true;
      toast('Ключ↑ недоступен в этом браузере — остаётся режим «ПИТЧ».');
      renderDeck(deck);
      return;
    }
    deck.tempoMode = mode;
    if (mode === TEMPO_MODE_KEY) void ensureStretchNode(deck);
    anchorDeck(deck);
    syncEngineToRate(deck);
    deck.needsDraw = true;
    renderDeck(deck);
    if (mode === TEMPO_MODE_KEY) {
      toast(deck.rate > STRETCH_RATE_EPS
        ? 'КЛЮЧ↑: темп выше — тон на месте, темп ниже — тон падает как в оригинале.'
        : 'КЛЮЧ↑: при повышении темпа тон останется прежним, при понижении — упадёт как в оригинале.');
    } else {
      toast('ПИТЧ: тон следует за темпом в обе стороны, как на виниле.');
    }
  }

  function setMasterFromInput(value) {
    state.master = clamp(value, 0, 100) / 100;
    if (audio) {
      audio.masterGain.gain.setTargetAtTime(state.master, audio.ctx.currentTime, CONTROL_SMOOTHING);
    }
    renderMaster();
  }

  function renderMaster() {
    const pct = Math.round(state.master * 100);
    if (dom.masterVol.valueAsNumber !== pct) dom.masterVol.valueAsNumber = pct;
    paintRange(dom.masterVol, pct, false);
    setText(dom.masterValue, `${pct}%`);
    dom.masterVol.setAttribute('aria-valuetext', `${pct}%`);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  // Keep the native slider in charge during a drag. A fader move should never
  // have to rebuild the rest of the deck or rewrite the other inputs.
  function renderRange(input, label, value, text) {
    if (input.valueAsNumber !== value) input.valueAsNumber = value;
    paintRange(input, value, false);
    input.setAttribute('aria-valuetext', text);
    setText(label, text);
  }

  function renderVolume(deck) {
    const r = deck.refs;
    renderRange(r.rangeVol, r.volVal, deck.volume, `${Math.round(deck.volume)}%`);
  }

  function renderLowCut(deck) {
    const r = deck.refs;
    renderRange(r.rangeLow, r.lowVal, deck.lowCut, formatHz(lowCutFrequency(deck.lowCut)));
    r.ctrlLow.classList.toggle('is-modified', deck.lowCut > 0.25);
  }

  function renderHighCut(deck) {
    const r = deck.refs;
    renderRange(r.rangeHigh, r.highVal, deck.highCut, formatHz(highCutFrequency(deck.highCut)));
    r.ctrlHigh.classList.toggle('is-modified', deck.highCut < 99.5);
  }

  function renderTempo(deck) {
    const r = deck.refs;
    const ready = !!deck.buffer;
    const pct = ready ? deck.tempoPct : 0;
    const relative = `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
    const bpm = deck.targetBpm?.toFixed(1);
    const pending = ready && deck.bpmStatus === 'working';

    r.rangeTempo.disabled = !ready;
    if (r.rangeTempo.valueAsNumber !== pct) r.rangeTempo.valueAsNumber = pct;
    paintRange(r.rangeTempo, 50 + 50 * pct / BPM_PCT_RANGE, true);
    r.ctrlTempo.classList.toggle('is-modified', pct !== 0);
    r.resetTempo.disabled = pct === 0;
    r.rangeTempo.setAttribute('aria-valuetext', bpm ? `${bpm} BPM, ${relative}` : relative);
    setText(r.bpmVal, bpm ?? (ready ? relative : '—'));
    setText(r.bpmDelta, bpm ? `ориг. ${deck.baseBpm.toFixed(1)}` : pending ? 'анализ' : '');
    setText(r.bpmMini, `BPM ${bpm ?? (pending ? '…' : '—')}`);
    setText(r.rateMini, ready ? `×${deck.rate.toFixed(3)}${wantsStretch(deck) ? ' · KEY' : ''}` : '×—');
  }

  function renderPosition(deck, position) {
    const r = deck.refs;
    const time = formatTime(position);
    if (r.overviewStage.hasAttribute('aria-valuetext') && r.timeNow.textContent === time) return;
    setText(r.timeNow, time);
    r.overviewStage.setAttribute('aria-valuenow', String(position));
    r.overviewStage.setAttribute('aria-valuetext', time);
  }

  function renderDecks() {
    for (const id of DECK_IDS) renderDeck(decks[id]);
  }

  function renderDeck(deck) {
    const r = deck.refs;
    if (!r) return;

    const active = state.activeDeck === deck.id;
    const hasBuffer = !!deck.buffer;
    r.root.dataset.active = String(active);
    r.root.dataset.playing = String(deck.playing);
    r.root.dataset.loading = String(deck.loading);
    r.root.dataset.empty = String(!deck.track);

    const title = deck.track ? deck.track.name : 'Пусто';
    setText(r.title, title);
    r.title.title = title;

    let stateText = 'ПУСТО';
    if (deck.loading) stateText = 'ДЕКОД';
    else if (deck.error) stateText = 'ОШИБКА';
    else if (deck.playing) stateText = active ? 'ON AIR' : 'ИГРАЕТ';
    else if (hasBuffer) stateText = active ? 'АКТИВНА' : 'НА ОЧЕРЕДИ';
    setText(r.stateText, stateText);

    const showEmpty = !hasBuffer;
    r.waveEmpty.hidden = !showEmpty;
    if (showEmpty) {
      r.waveEmpty.classList.toggle('is-error', !!deck.error && !deck.loading);
      if (deck.loading) setText(r.emptyBig, 'декодирую…');
      else if (deck.error) setText(r.emptyBig, 'не читается');
      else setText(r.emptyBig, 'пусто');
    }
    r.waveStage.dataset.ready = String(hasBuffer);
    r.waveStage.dataset.loading = String(deck.loading);
    r.overviewStage.dataset.ready = String(hasBuffer);

    r.overviewStage.tabIndex = hasBuffer ? 0 : -1;
    r.overviewStage.setAttribute('aria-disabled', String(!hasBuffer));
    r.overviewStage.setAttribute('aria-valuemax', String(deck.duration));
    renderVolume(deck);
    renderLowCut(deck);
    renderHighCut(deck);
    renderTempo(deck);

    // Tempo mode switch: ПИТЧ (varispeed) / КЛЮЧ↑ (key-lock on tempo up).
    for (const btn of r.modeButtons) {
      const on = Number(btn.dataset.mode) === deck.tempoMode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
      if (Number(btn.dataset.mode) === TEMPO_MODE_KEY) {
        btn.disabled = state.workletFailed;
        btn.title = state.workletFailed
          ? 'Ключ↑ недоступен в этом браузере'
          : 'Ключ↑: вниз — как в оригинале, вверх — тон остаётся прежним';
      }
    }

    for (const button of r.nudgeButtons) button.disabled = !hasBuffer;
    r.previewBtn.disabled = !hasBuffer;
    r.previewBtn.classList.toggle('is-active', deck.previewOn);
    r.previewBtn.setAttribute('aria-pressed', String(deck.previewOn));
    r.previewBtn.title = deck.previewOn
      ? 'Остановить прослушку'
      : 'Слушать с текущей позиции на выводе «наушники»';

    let meta = '—';
    if (deck.loading) meta = 'читаю файл…';
    else if (deck.error) meta = 'ошибка декодирования';
    else if (hasBuffer && deck.track) {
      const channels = bufferChannelLabel(deck.buffer.numberOfChannels);
      meta = `${formatSampleRate(deck.buffer.sampleRate)} · ${channels} · ${deck.track.sizeText}`;
    } else if (deck.track) {
      meta = deck.track.ext;
    }
    setText(r.loadedMeta, meta);
    r.loadedMeta.title = meta;

    renderPosition(deck, livePosition(deck));
    setText(r.timeDur, formatTime(hasBuffer ? deck.duration : 0));
  }

  function bufferChannelLabel(count) {
    if (count === 1) return 'mono';
    if (count === 2) return 'stereo';
    return `${count} ch`;
  }

  function renderTransport() {
    const active = decks[state.activeDeck];
    const otherId = otherDeckId(active.id);
    const other = decks[otherId];
    const A = active.id;
    const B = otherId;

    const playingDecks = DECK_IDS.map((id) => decks[id]).filter((deck) => deck.playing);

    if (!playingDecks.length) {
      dom.liveDeck.textContent = '—';
      dom.liveDeck.classList.add('is-idle');
      setText(dom.liveLabel, 'тишина');
    } else {
      dom.liveDeck.textContent = playingDecks.map((deck) => deck.id).join('+');
      dom.liveDeck.classList.remove('is-idle');
      if (playingDecks.length > 1) setText(dom.liveLabel, 'обе в эфире');
      else setText(dom.liveLabel, playingDecks[0].id === state.activeDeck ? 'активная' : 'в эфире');
    }

    for (const id of DECK_IDS) {
      const btn = dom.deckKeys[id];
      if (!btn) continue;
      const deck = decks[id];
      btn.classList.toggle('is-on', deck.playing);
      btn.classList.toggle('is-cued', !deck.playing && !!deck.buffer);
      btn.setAttribute('aria-pressed', String(deck.playing));
    }

    let dropHint;
    if (!active.playing && !other.playing) {
      if (active.buffer && other.buffer) dropHint = `запустить ${A} + ${B} вместе`;
      else if (active.buffer) dropHint = other.loading ? `${B} ещё грузится` : `на ${B} нет трека`;
      else if (other.buffer) dropHint = `запустить ${B} с текущей позиции`;
      else dropHint = active.loading || other.loading ? 'трек ещё декодируется' : 'запустить оба трека';
    } else if (active.playing && !other.playing) {
      if (other.buffer) dropHint = `${B} поверх ${A}`;
      else dropHint = other.loading ? `${B} ещё грузится` : `на ${B} нет трека`;
    } else if (!active.playing && other.playing) {
      if (active.buffer) dropHint = `${A} поверх ${B}`;
      else dropHint = active.loading ? `${A} ещё грузится` : `на ${A} нет трека`;
    } else {
      dropHint = 'обе уже играют';
    }

    setText(dom.dropHint, dropHint);
  }

  // ---------------------------------------------------------------------------
  // Transport: Enter = parallel drop, Esc = stop all
  // ---------------------------------------------------------------------------

  function refreshTransportState() {
    decks.A.needsDraw = true;
    decks.B.needsDraw = true;
    renderDecks();
    renderTransport();
  }

  function onDeckStateChanged() {
    refreshTransportState();
  }

  // Loading a folder, the two decks and their analyses may all finish in a
  // single frame. Update the library once, without delaying audio commands.
  let libraryFrame = 0;
  function refreshAfterLibraryChange() {
    if (libraryFrame) return;
    libraryFrame = requestAnimationFrame(() => {
      libraryFrame = 0;
      refreshTransportState();
      renderLibrary();
    });
  }

  function triggerDeckStart(id) {
    const deck = decks[id];
    if (!deck || deck.playing) return;
    finalizeScrub(deck);
    if (!startDeck(deck)) return;
    state.activeDeck = id;
    flashButton(dom.deckKeys[id]);
    refreshTransportState();
  }

  function toggleDeck(id) {
    const deck = decks[id];
    if (!deck.playing) return triggerDeckStart(id);
    finalizeScrub(deck);
    stopDeck(deck, { notify: false });
    const other = decks[otherDeckId(id)];
    if (other.playing) state.activeDeck = other.id;
    flashButton(dom.deckKeys[id]);
    refreshTransportState();
  }

  function triggerDrop() {
    ensureAudio();
    let active = decks[state.activeDeck];
    let other = decks[otherDeckId(active.id)];

    if (!active.buffer && !active.loading && other.buffer) {
      state.activeDeck = other.id;
      active = decks[state.activeDeck];
      other = decks[otherDeckId(active.id)];
    }

    let started = false;
    for (const deck of [active, other]) {
      if (!deck.buffer || deck.playing) continue;
      finalizeScrub(deck);
      started = startDeck(deck) || started;
    }

    if (!active.playing && !other.playing) {
      const loading = active.loading || other.loading;
      toast(loading ? 'Трек ещё декодируется…' : 'Сначала выбери папку с треками.');
      refreshTransportState();
      return;
    }

    if (!started) {
      const missing = !active.buffer ? active : !other.buffer ? other : null;
      if (missing) {
        toast(missing.loading ? `Дека ${missing.id}: трек ещё декодируется…` : `На деке ${missing.id} нет трека.`);
      }
    }

    flashButton(dom.dropBtn);
    refreshTransportState();
  }

  function panicStopAll() {
    heldArrows.clear();
    for (const id of DECK_IDS) {
      const deck = decks[id];
      deck.drag = null;
      deck.refs.waveStage.classList.remove('is-dragging');
      deck.refs.overviewStage.classList.remove('is-dragging');
      stopDeck(deck, { notify: false, fade: 0.015 });
    }
    refreshTransportState();
    flashButton(dom.panicBtn);
  }

  // ---------------------------------------------------------------------------
  // Library
  // ---------------------------------------------------------------------------

  function normalizedSearch(text) {
    return text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[\s_]+/g, ' ').trim();
  }

  const metadataQueue = [];
  let metadataWorker;
  let indexing = false;
  function queueMetadata(tracks) {
    for (const track of tracks) {
      if (track.indexed) continue;
      track.indexed = true;
      metadataQueue.push(track);
    }
    if (!indexing) readNextMetadata();
  }

  function readNextMetadata() {
    const track = metadataQueue.shift();
    indexing = !!track;
    if (!track) return;
    metadataWorker ??= new Worker(new URL('./metadata.worker.ts', import.meta.url), {type:'module', name:'Теги треков'});
    metadataWorker.onerror = () => {
      metadataWorker.terminate();
      metadataWorker = null;
      metadataQueue.length = 0;
      indexing = false;
    };
    metadataWorker.onmessage = ({data}) => {
      if (data.text && state.trackById.get(track.id) === track) {
        track.searchText += ' ' + normalizedSearch(data.text);
        if (data.summary) {
          track.sub = data.summary + ' · ' + track.sub;
          const sub = track.row?.querySelector('.track-sub');
          if (sub) sub.title = sub.textContent = track.sub;
        }
        if (dom.trackSearch.value) {
          previousQuery = null;
          refreshAfterLibraryChange();
        }
      }
      metadataWorker.onmessage = null;
      readNextMetadata();
    };
    metadataWorker.postMessage(track.file);
  }

  function makeTrack(file, index, relPath = file.webkitRelativePath || file.name) {
    const name = file.name.replace(/\.[^.]+$/, '') || file.name;
    const extMatch = file.name.match(/\.([^.]+)$/);
    const ext = extMatch ? extMatch[1].toUpperCase() : 'AUDIO';
    const sizeText = formatSize(file.size);
    const segments = relPath.split('/');
    const dir = segments.length > 1 ? segments.slice(0, -1).join(' / ') : '';
    const sub = [dir, ext, sizeText].filter(Boolean).join(' · ');
    return {
      id: `track-${index}`,
      file,
      name,
      relPath,
      sub,
      ext,
      sizeText,
      searchText: normalizedSearch(`${name} ${relPath}`),
      bpmStatus: 'idle',
      bpm: null,
      bpmApprox: false,
      bpmResult: null,
      decoding: null,
    };
  }

  function addDownload(file, key, savedHere, position) {
    const id = 'download-' + key;
    // Keep an already playing instance intact even if the same link is pasted twice.
    const sameFile = savedHere && trackFolder
      ? state.tracks.find(track => track.relPath === trackFolder.name + '/' + file.name && track.file.size === file.size)
      : null;
    const track = state.trackById.get(id) || sameFile || { ...makeTrack(file, 0), id };
    insertTracks([track], 'Загрузки', position);
    if (position !== undefined) return;
    const targets = DECK_IDS.filter(key => decks[key].track === track);
    toast(targets.length
      ? `«${track.name}» · дека ${targets.join(' + ')}`
      : 'Трек в начале списка. Выберите деку A или B.');
  }

  function handleFilesInput() {
    const files = Array.from(dom.filesInput.files || []);
    dom.filesInput.value = '';
    if (!files.length) return;
    const tracks = new Map();
    for (const file of files) {
      if (!AUDIO_EXT.test(file.name) && !file.type.startsWith('audio/')) continue;
      const id = `file-${file.size}-${file.lastModified}-${file.name}`;
      tracks.set(id, state.trackById.get(id) || { ...makeTrack(file, 0), id });
    }
    if (!tracks.size) return toast('Выберите аудиофайлы.');
    insertTracks(Array.from(tracks.values()), 'Файлы');
  }

  function insertTracks(tracks, source, position) {
    const added = new Set(tracks);
    state.tracks = state.tracks.filter(track => !added.has(track));
    state.tracks.splice(position ?? 0, 0, ...tracks);
    for (const track of tracks) state.trackById.set(track.id, track);
    queueMetadata(tracks);
    libraryChanged = true;
    if (!state.folderName) state.folderName = source;
    if (position === undefined) {
      dom.trackSearch.value = '';
      dom.libraryList.scrollTop = 0;
    }
    refreshAfterLibraryChange();

    for (const id of DECK_IDS) {
      if (decks[id].track) continue;
      const next = tracks.find(track => decks[otherDeckId(id)].track !== track);
      if (next) loadTrackToDeck(id, next);
    }
    queueBpm(tracks);
  }

  function buildLibraryEmpty(kind) {
    const wrap = document.createElement('div');
    wrap.className = 'library-empty';

    const mark = document.createElement('span');
    mark.className = 'empty-mark';
    const strong = document.createElement('strong');
    const text = document.createElement('p');

    if (kind === 'search') {
      mark.textContent = '?';
      strong.textContent = 'Ничего не найдено';
      text.textContent = 'Попробуй другой запрос или очисти поиск.';
    } else if (state.folderName) {
      mark.textContent = '∅';
      strong.textContent = !web && trackFolder ? 'Папка для треков готова' : 'В папке нет аудио';
      text.textContent = !web && trackFolder ? 'Добавьте файлы или вставьте ссылку.' : 'Поддерживаются MP3, WAV, OGG, FLAC, M4A, AAC и OPUS.';
      wrap.append(mark, strong, text, makePickButton('ВЫБРАТЬ ДРУГУЮ ПАПКУ'));
      return wrap;
    } else {
      mark.textContent = '+';
      strong.textContent = 'Папка не выбрана';
      text.textContent = 'Первые два трека попадут на деки A и B.';
      wrap.append(mark, strong, text, makePickButton('ВЫБРАТЬ ПАПКУ'));
      return wrap;
    }

    wrap.append(mark, strong, text);
    return wrap;
  }

  function makePickButton(label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn--ghost';
    button.dataset.action = 'pick-folder';
    button.textContent = label;
    return button;
  }

  function buildTrackRow(track, index) {
    const row = document.createElement('div');
    row.className = 'track-row';
    row.dataset.trackId = track.id;

    const main = document.createElement('div');
    main.className = 'track-main';

    const indexEl = document.createElement('span');
    indexEl.className = 'track-index';
    indexEl.textContent = String(index).padStart(2, '0');

    const textWrap = document.createElement('span');
    textWrap.className = 'track-text';
    const nameEl = document.createElement('span');
    nameEl.className = 'track-name';
    nameEl.textContent = track.name;
    nameEl.title = track.relPath;
    const subEl = document.createElement('span');
    subEl.className = 'track-sub';
    subEl.title = track.sub;
    subEl.textContent = track.sub;
    textWrap.append(nameEl, subEl);
    main.append(indexEl, textWrap);

    const bpmEl = document.createElement('span');
    bpmEl.className = 'track-bpm';
    track.bpmEl = bpmEl;
    const actions = document.createElement('span');
    actions.className = 'track-actions';
    for (const id of DECK_IDS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'track-load';
      btn.dataset.loadDeck = id;
      btn.textContent = id;
      actions.appendChild(btn);
    }

    row.append(main, bpmEl, actions);
    return row;
  }

  function renderTrackBpm(track) {
    const bpmEl = track.bpmEl;
    if (!bpmEl) return;
    if (track.bpmStatus === 'done' && track.bpm != null) {
      bpmEl.dataset.status = 'done';
      bpmEl.textContent = String(Math.round(track.bpm));
      bpmEl.title = `BPM ${track.bpm.toFixed(1)} · автоопределение`;
    } else if (track.bpmStatus === 'done') {
      bpmEl.dataset.status = 'none';
      bpmEl.textContent = '—';
      bpmEl.title = track.bpmResult.fallback === 'analysis failed'
        ? 'Не удалось проанализировать аудиофайл'
        : 'Недостаточно данных для определения BPM';
    } else if (track.bpmStatus === 'working') {
      bpmEl.dataset.status = 'working';
      bpmEl.textContent = '…';
      bpmEl.title = 'Анализирую темп…';
    } else {
      bpmEl.dataset.status = 'queued';
      bpmEl.textContent = '…';
      bpmEl.title = 'В очереди на анализ BPM';
    }
    bpmEl.setAttribute('aria-label', bpmEl.title);
  }

  function updateTrackRow(track, row) {
    renderTrackBpm(track);
    for (const btn of row.querySelectorAll('[data-load-deck]')) {
      const id = btn.dataset.loadDeck;
      const deck = decks[id];
      btn.classList.remove('is-loaded', 'is-loading');
      const isCurrent = deck.track === track && !deck.error;
      if (isCurrent) {
        btn.classList.add(deck.loading ? 'is-loading' : 'is-loaded');
        btn.title = deck.loading ? `Дека ${id}: трек загружается…` : `Трек уже на деке ${id}`;
      } else {
        btn.title = `Загрузить «${track.name}» на деку ${id}`;
      }
      btn.setAttribute('aria-label', btn.title);
    }
  }

  // Changes in loading, BPM and deck assignment should leave all other
  // rows (and any focused controls) in place, even for large folders.
  let libraryChanged = true;
  let previousQuery = null;
  let emptySearch;
  function renderLibrary() {
    const query = normalizedSearch(dom.trackSearch.value.trim());
    if (libraryChanged) {
      libraryChanged = false;
      previousQuery = '';
      setText(dom.trackCount, String(state.tracks.length).padStart(2, '0'));
      setText(dom.folderName, state.folderName || 'Папка не выбрана');
      setText(dom.folderCount, state.tracks.length ? `${state.tracks.length} ${pluralTracks(state.tracks.length)}` : '');
      dom.folderInfo.title = state.folderName || 'Папка не выбрана';
      dom.libraryPickBtn.hidden = !state.tracks.length;
      const fragment = document.createDocumentFragment();
      state.tracks.forEach((track, i) => {
        track.row = buildTrackRow(track, i + 1);
        track.rowState = '';
        fragment.appendChild(track.row);
      });
      if (!state.tracks.length) fragment.appendChild(buildLibraryEmpty('empty'));
      emptySearch = buildLibraryEmpty('search');
      emptySearch.hidden = true;
      fragment.appendChild(emptySearch);
      dom.libraryList.replaceChildren(fragment);
    }
    const filtering = previousQuery !== query;
    const words = query.split(' ');
    let matches = 0;
    for (const track of state.tracks) {
      if (filtering) {
        const show = !query || words.every(word => track.searchText.includes(word));
        if (show) matches++;
        if (track.row.hidden === show) track.row.hidden = !show;
      }
      let status = 'ready';
      for (const id of DECK_IDS) {
        const deck = decks[id];
        if (deck.track === track && !deck.error) status += deck.loading ? id + '…' : id;
      }
      if (track.rowState !== status) {
        updateTrackRow(track, track.row);
        track.rowState = status;
      }
    }
    if (filtering) {
      previousQuery = query;
      emptySearch.hidden = !query || matches > 0 || !state.tracks.length;
      dom.libraryList.scrollTop = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Waveform interactions: drag / wheel / overview scrub
  // ---------------------------------------------------------------------------

  function attachWaveInteractions(deck) {
    const { waveStage, overviewStage, wavePanel } = deck.refs;
    overviewStage.addEventListener('keydown', (event) => {
      if (!deck.buffer || deck.drag || event.ctrlKey || event.metaKey || event.altKey) return;
      const step = event.shiftKey ? 1 : 0.1;
      let position = livePosition(deck);
      switch (event.key) {
        case 'ArrowLeft': case 'ArrowDown': position -= step; break;
        case 'ArrowRight': case 'ArrowUp': position += step; break;
        case 'Home': position = 0; break;
        case 'End': position = deck.duration; break;
        default: return;
      }
      event.preventDefault();
      jumpDeckTo(deck, position);
    });
    for (const stage of [waveStage, overviewStage]) {
      stage.addEventListener('pointerdown', (event) => onStagePointerDown(deck, event));
      stage.addEventListener('pointermove', (event) => onStagePointerMove(deck, event));
      stage.addEventListener('pointerup', (event) => {
        onStagePointerMove(deck, event);
        finishDeckDrag(deck, event.pointerId);
      });
      stage.addEventListener('pointercancel', (event) => finishDeckDrag(deck, event.pointerId));
      stage.addEventListener('lostpointercapture', (event) => finishDeckDrag(deck, event.pointerId));
    }
    wavePanel.addEventListener('wheel', (event) => onWavePanelWheel(deck, event), { passive: false });
  }

  function onStagePointerDown(deck, event) {
    if (!deck.buffer || deck.drag || event.button !== 0) return;
    const stage = event.currentTarget;
    const rect = stage.getBoundingClientRect();
    event.preventDefault();
    deck.refs.overviewStage.focus({ preventScroll: true });
    clearScrubTimer(deck);
    deck.drag = {
      mode: stage === deck.refs.overviewStage ? 'overview' : 'wave',
      pointerId: event.pointerId,
      stage,
      left: rect.left,
      width: Math.max(rect.width, 1),
      startX: event.clientX,
      startPos: livePosition(deck),
    };
    try { stage.setPointerCapture(event.pointerId); } catch (_) {}
    stage.classList.add('is-dragging');
    onStagePointerMove(deck, event);
  }

  function onStagePointerMove(deck, event) {
    const drag = deck.drag;
    if (!drag || drag.pointerId !== event.pointerId || drag.stage !== event.currentTarget) return;
    const dx = event.clientX - drag.startX;
    if (!deck.scrubbing) {
      // Focusing a deck with a tap on its large wave must not cut the sound.
      if (drag.mode === 'wave' && Math.abs(dx) < 1) return;
      beginScrub(deck);
      drag.startPos = deck.position;
    }
    if (drag.mode === 'overview') {
      deck.position = clamp((event.clientX - drag.left) / drag.width, 0, 1) * deck.duration;
    } else {
      const secPerPx = (WINDOW_SECONDS * deck.rate) / drag.width;
      deck.position = clamp(drag.startPos - dx * secPerPx, 0, deck.duration);
    }
    deck.needsDraw = true;
  }

  function finishDeckDrag(deck, pointerId) {
    const drag = deck.drag;
    if (!drag || (pointerId != null && drag.pointerId !== pointerId)) return;
    deck.drag = null;
    drag.stage.classList.remove('is-dragging');
    try { drag.stage.releasePointerCapture(drag.pointerId); } catch (_) {}
    endScrub(deck);
  }

  function onWavePanelWheel(deck, event) {
    if (!deck.buffer || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    if (deck.drag) return;

    let delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 320 : 1;
    const pixels = delta * unit;
    const modifier = event.shiftKey ? 0.25 : event.altKey ? 4 : 1;
    const deltaTrack = (pixels / 100) * WHEEL_SECONDS_PER_100PX * deck.rate * modifier;

    beginScrub(deck);
    deck.position = clamp(deck.position + deltaTrack, 0, deck.duration);
    deck.needsDraw = true;
    scheduleScrubEnd(deck, 65);
  }

  // ---------------------------------------------------------------------------
  // Folder picker + global events
  // ---------------------------------------------------------------------------

  let selecting = false;
  async function openFolderPicker() {
    ensureAudio();
    if (selecting) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      dom.folderInput.click();
      return;
    }
    selecting = true;
    try {
      const handle = await window.showDirectoryPicker({ id: 'any-mixing', mode: web ? 'read' : 'readwrite' });
      const entries = await folderAudio(handle, AUDIO_EXT);
      selectFolder(handle.name, entries, handle);
    } catch (error) {
      if (error.name !== 'AbortError') {
        toast(web ? 'Не удалось открыть папку. Проверьте доступ на чтение.'
          : 'Не удалось открыть папку. Выберите папку с доступом на чтение и запись.');
      }
    } finally { selecting = false; }
  }

  function handleFolderInput() {
    const rawFiles = Array.from(dom.folderInput.files || []);
    dom.folderInput.value = '';
    if (!rawFiles.length) return;
    const firstPath = rawFiles[0].webkitRelativePath || '';
    const folderName = firstPath ? firstPath.split('/')[0] : 'выбранная папка';
    const entries = rawFiles.filter(file => AUDIO_EXT.test(file.name) || (file.type || '').startsWith('audio/'))
      .map(file => ({ file, path: file.webkitRelativePath || file.name }));
    selectFolder(folderName, entries);
  }

  function selectFolder(folderName, entries, handle) {
    entries.sort((a, b) => a.path.localeCompare(b.path, 'ru', { numeric: true, sensitivity: 'base' }));
    const tracks = entries.map(({ file, path }, index) => makeTrack(file, index, path));
    if (!web) {
      setTrackFolder(handle);
      updateDestination(!handle);
    }
    resetSessionForNewFolder(folderName, tracks);

    if (!tracks.length) {
      toast(!web && handle ? `Треки будут сохраняться в «${folderName}».` : `В папке «${folderName}» нет аудиофайлов.`);
    }
  }

  function onLibraryClick(event) {
    if (event.target.closest('[data-action="pick-folder"]')) openFolderPicker();
  }

  function loadFromRow(button) {
    if (button.matches('.is-loaded, .is-loading')) return;
    const track = state.trackById.get(button.closest('.track-row').dataset.trackId);
    if (track) loadTrackToDeck(button.dataset.loadDeck, track);
  }

  // The OS normally repeats only the most recent key. Give each held
  // arrow its own deadline so both faders can move at the same time.
  const heldArrows = new Map();

  function moveFader(input, delta) {
    const next = clamp(input.valueAsNumber + delta, 0, 100);
    if (input.valueAsNumber === next) return;
    input.valueAsNumber = next;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function onVolumeArrow(event) {
    const key = event.key;
    const id = DECK_IDS.find(id => key === volumeKeys[id].down || key === volumeKeys[id].up);
    if (!id) return;
    const focused = event.target instanceof Element && event.target.closest('input, [role="slider"]');
    if (focused && !focused.matches('[data-control="volume"], #masterVol')) return;

    event.preventDefault();
    if (event.repeat || heldArrows.has(key)) return;
    const input = focused || decks[id].refs.rangeVol;
    const delta = key === volumeKeys[id].up ? VOLUME_STEP : -VOLUME_STEP;
    heldArrows.set(key, { input, delta, next: performance.now() + REPEAT_DELAY_MS });
    moveFader(input, delta);
  }

  function releaseVolumeArrow(event) {
    const released = heldArrows.get(event.key);
    if (!released) return;
    heldArrows.delete(event.key);
    // Releasing opposite arrows a few milliseconds apart is one gesture.
    for (const press of heldArrows.values()) {
      if (press.input === released.input && press.delta === -released.delta) {
        press.next = Math.max(press.next, performance.now() + REPEAT_INTERVAL_MS);
      }
    }
  }

  function repeatVolumeArrows(now) {
    for (const press of heldArrows.values()) {
      if (now < press.next) continue;
      press.next = now + REPEAT_INTERVAL_MS;
      // Opposite arrows held together should leave the fader steady.
      const opposed = Array.from(heldArrows.values()).some(other =>
        other.input === press.input && other.delta === -press.delta);
      if (!opposed) moveFader(press.input, press.delta);
    }
  }

  function onGlobalKeyDown(event) {
    if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTextEntry(event.target)) return;
    if (event.key === 'Enter' && event.target instanceof Element && event.target.closest('button,a')) {
      if (event.repeat) event.preventDefault();
      return;
    }

    // A focused <select> keeps its native keyboard handling,
    // Esc still falls through to the panic stop below.
    const onSelect = event.target instanceof Element && event.target.tagName === 'SELECT';
    if (onSelect && event.key !== 'Escape' && event.code !== 'Escape') return;

    if (!event.shiftKey && event.key.startsWith('Arrow')) return onVolumeArrow(event);

    if (
      !event.shiftKey &&
      (event.code === 'Digit1' || event.code === 'Numpad1' || (!event.code && event.key === '1'))
    ) {
      event.preventDefault();
      if (event.repeat) return;
      toggleDeck('A');
    } else if (
      !event.shiftKey &&
      (event.code === 'Digit2' || event.code === 'Numpad2' || (!event.code && event.key === '2'))
    ) {
      event.preventDefault();
      if (event.repeat) return;
      toggleDeck('B');
    } else if (event.key === 'Enter' || event.code === 'NumpadEnter') {
      event.preventDefault();
      if (event.repeat) return;
      triggerDrop();
    } else if (event.key === 'Escape' || event.code === 'Escape') {
      event.preventDefault();
      if (event.repeat) return;
      panicStopAll();
    }
  }

  // Multi-touch gestures may produce no click at all. The transport responds
  // on press, while controls in scrollable areas require release on target.
  // Detail-zero clicks still cover keyboards and assistive technology.
  function bindTransportButton(button, action) {
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.ctrlKey) return;
      // Enter must still start both tracks while a pointer holds one button.
      event.preventDefault();
      dom.mixer.focus({ preventScroll: true });
      action();
    });
    button.addEventListener('pointerup', () => {
      // Some mobile browsers unlock audio only on release.
      if (audio?.ctx.state === 'suspended') ensureAudio();
    });
    button.addEventListener('click', (event) => {
      if (event.detail === 0) action();
    });
  }

  function bindInlineButtons(root, selector, action) {
    root.addEventListener('pointerdown', (event) => {
      const button = event.target.closest(selector);
      if (button && !button.disabled && event.button === 0 && !event.ctrlKey) {
        button.setPointerCapture(event.pointerId);
      }
    });
    root.addEventListener('pointerup', (event) => {
      const button = event.target.closest(selector);
      if (!button || button.disabled || !button.hasPointerCapture(event.pointerId)) return;
      if (button.contains(document.elementFromPoint(event.clientX, event.clientY))) action(button);
    });
    root.addEventListener('click', (event) => {
      const button = event.target.closest(selector);
      if (event.detail === 0 && button && !button.disabled) action(button);
    });
  }

  function bindGlobalEvents() {
    if (dom.libraryPickBtn) dom.libraryPickBtn.addEventListener('click', openFolderPicker);
    dom.folderInput.addEventListener('change', handleFolderInput);
    dom.filesPickBtn.addEventListener('click', () => dom.filesInput.click());
    dom.filesInput.addEventListener('change', handleFilesInput);
    dom.trackSearch.addEventListener('input', refreshAfterLibraryChange);
    dom.libraryList.addEventListener('click', onLibraryClick);
    bindInlineButtons(dom.libraryList, '[data-load-deck]', loadFromRow);
    dom.masterVol.addEventListener('input', (event) => setMasterFromInput(parseFloat(event.target.value)));
    dom.mainOutput.addEventListener('change', onMainOutputChange);
    dom.previewOutput.addEventListener('change', onPreviewOutputChange);
    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', () => { refreshOutputDevices(); });
    }

    for (const id of DECK_IDS) bindTransportButton(dom.deckKeys[id], () => toggleDeck(id));
    bindTransportButton(dom.dropBtn, triggerDrop);
    bindTransportButton(dom.panicBtn, panicStopAll);

    dom.mixer.addEventListener('click', (event) => {
      // Pointer users can go straight back to keyboard shortcuts. Keyboard
      // users keep their current button focused and can activate it again.
      const button = event.target.closest('button');
      if (event.detail && button && button === document.activeElement) button.blur();
    });

    window.addEventListener('keydown', onGlobalKeyDown);
    window.addEventListener('keyup', releaseVolumeArrow);
    window.addEventListener('blur', () => heldArrows.clear());
    document.addEventListener('visibilitychange', () => heldArrows.clear());
    document.addEventListener('focusin', (event) => {
      if (event.target.closest('input, select, textarea, [role="slider"], [contenteditable]')) heldArrows.clear();
    });
    document.addEventListener('pointerdown', (event) => {
      if (dom.mixer.contains(event.target)) ensureAudio();
    }, { capture: true, passive: true });
  }

  // ---------------------------------------------------------------------------
  // Meter + animation loop
  // ---------------------------------------------------------------------------

  function buildMeter() {
    dom.masterMeter.replaceChildren();
    for (let i = 0; i < METER_SEGMENTS; i++) {
      const seg = document.createElement('span');
      seg.className = 'meter-seg';
      seg.dataset.hot = String(i >= METER_SEGMENTS - 3);
      seg.dataset.on = 'false';
      dom.masterMeter.appendChild(seg);
    }
  }

  function updateMeter() {
    const segments = dom.masterMeter.children;
    let target = 0;

    if (audio) {
      const analyser = audio.analyser;
      let sum = 0;
      if (typeof analyser.getFloatTimeDomainData === 'function') {
        analyser.getFloatTimeDomainData(audio.meterFloat);
        const data = audio.meterFloat;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        target = Math.sqrt(sum / data.length);
      } else {
        analyser.getByteTimeDomainData(audio.meterBytes);
        const data = audio.meterBytes;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        target = Math.sqrt(sum / data.length);
      }

      if (target > 1e-6) {
        const db = 20 * Math.log10(target);
        const normalized = clamp((db + 54) / 54, 0, 1);
        target = Math.pow(normalized, 1.35);
      } else {
        target = 0;
      }
    }

    state.meterLevel = target > state.meterLevel ? target : state.meterLevel * 0.87 + target * 0.13;
    if (state.meterLevel < 0.002) state.meterLevel = 0;

    const lit = Math.round(state.meterLevel * METER_SEGMENTS);
    for (let i = 0; i < segments.length; i++) {
      const on = i < lit ? 'true' : 'false';
      if (segments[i].dataset.on !== on) segments[i].dataset.on = on;
    }
  }

  function tick(now) {
    window.requestAnimationFrame(tick);
    if (heldArrows.size) repeatVolumeArrows(now);

    for (const id of DECK_IDS) {
      const deck = decks[id];
      const moving = deck.playing && !deck.scrubbing;
      if (!deck.buffer || (!moving && !deck.needsDraw)) continue;
      const pos = livePosition(deck);
      drawDeck(deck, pos);
      renderPosition(deck, pos);
    }
    if (state.meterLevel || decks.A.playing || decks.B.playing) updateMeter();
  }

  // ---------------------------------------------------------------------------
  // Boot + tiny debug API (handy for poking around in DevTools)
  // ---------------------------------------------------------------------------

  function setupDebugApi() {
    const api = {
      getState() {
        const summary = {};
        for (const id of DECK_IDS) {
          const deck = decks[id];
          summary[id] = {
            track: deck.track ? deck.track.name : null,
            active: state.activeDeck === id,
            playing: deck.playing,
            scrubbing: deck.scrubbing,
            loading: deck.loading,
            error: deck.error,
            hasBuffer: !!deck.buffer,
            position: Number(livePosition(deck).toFixed(3)),
            duration: Number((deck.duration || 0).toFixed(3)),
            baseBpm: deck.baseBpm,
            targetBpm: deck.targetBpm,
            rate: Number(deck.rate.toFixed(4)),
            tempoPct: deck.tempoPct,
            tempoMode: deck.tempoMode,
            activeEngine: deck.activeEngine,
            stretchReady: !!(deck.stretch && deck.stretch.node),
            stretchLoaded: !!deck.buffer && deck.stretchBuffer === deck.buffer,
            previewOn: deck.previewOn,
            volume: deck.volume,
            lowCutHz: Number(lowCutFrequency(deck.lowCut).toFixed(2)),
            highCutHz: Number(highCutFrequency(deck.highCut).toFixed(2)),
            lowCutSlider: deck.lowCut,
            highCutSlider: deck.highCut,
            loadSeq: deck.loadSeq,
          };
        }
        return {
          activeDeck: state.activeDeck,
          audioState: audio ? audio.ctx.state : null,
          master: state.master,
          meterLevel: Number(state.meterLevel.toFixed(3)),
          mainOutput: state.mainOutput,
          previewOutput: state.previewOutput,
          devices: state.devices.map((d) => d.label),
          sinkSupported: supportsSinkSelection(),
          workletFailed: state.workletFailed,
          previewCtxState: preview.ctx ? preview.ctx.state : null,
          tracks: state.tracks.map((track) => ({
            name: track.name,
            bpm: track.bpm,
            bpmStatus: track.bpmStatus,
            bpmApprox: track.bpmApprox,
            bpmUndetermined: !!(track.bpmResult && track.bpmResult.undetermined),
          })),
          decks: summary,
        };
      },
      loadTrack(deckId, index) {
        const track = state.tracks[index];
        if (track) loadTrackToDeck(deckId, track);
      },
      drop: triggerDrop,
      deckStart: triggerDeckStart,
      stopAll: panicStopAll,
      setTempoMode(deckId, mode) {
        if (decks[deckId]) setTempoMode(decks[deckId], Number(mode));
      },
      togglePreview(deckId) {
        if (decks[deckId]) togglePreview(decks[deckId]);
      },
      setOutputs(main, previewSink) {
        if (main != null) {
          state.mainOutput = main;
          if (audio) applyMainSink();
        }
        if (previewSink != null) {
          state.previewOutput = previewSink;
          if (preview.ctx) applyPreviewSink();
        }
        renderOutputs();
      },
    };
    window.__ANY_MIX__ = api;
    window.__TLR_MIX__ = api; // old alias, kept for existing scripts
  }

  function init() {
    buildMeter();
    for (const id of DECK_IDS) buildDeckDOM(decks[id]);
    renderMaster();
    renderOutputs();
    refreshAfterLibraryChange();
    bindGlobalEvents();
    updateEngineChip();
    setupDebugApi();
    refreshOutputDevices();
    window.requestAnimationFrame(tick);
  }

  const updateDestination = bindDownload?.(addDownload);
  init();
  return { stop: panicStopAll, toast };
}
