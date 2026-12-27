import { assetURL } from '../asset.ts';

// The estimator works at 11,025 Hz. Only the decks need playback-quality
// buffers. Decode other files at the estimator's rate and discard the PCM.
let decoder;
async function samplesForBpm(file, playback, signal) {
  let buffer = await playback;
  signal.throwIfAborted();
  if (!buffer) {
    decoder ??= new OfflineAudioContext(1, 1, 11025);
    const bytes = await file.arrayBuffer();
    signal.throwIfAborted();
    buffer = await decoder.decodeAudioData(bytes);
  }
  signal.throwIfAborted();
  const length = Math.min(buffer.length, buffer.sampleRate * 240);
  const samples = new Float32Array(length);
  const block = 131072;
  let slice = performance.now();
  for (let start = 0; start < length; start += block) {
    if (performance.now() - slice >= 4) {
      if (window.scheduler?.yield) await window.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      slice = performance.now();
    }
    // A playback start during a yield can detach previous channel views.
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    const end = Math.min(start + block, length);
    for (let i = start; i < end; i++) samples[i] = (left[i] + right[i]) * 0.5;
  }
  return { samples, sampleRate: buffer.sampleRate };
}

export async function analyzeBpm(file, playback, signal) {
  const { samples, sampleRate } = await samplesForBpm(file, playback, signal);
  signal.throwIfAborted();
  const worker = new Worker(assetURL('bpm-worker.js'));
  let timer;
  let cancel;
  try {
    return await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => reject(new Error('timeout')), 30000);
      worker.onmessage = event => resolve(event.data);
      worker.onerror = worker.onmessageerror = () => reject(new Error('worker error'));
      worker.postMessage({ type: 'analyze', samples, sampleRate }, [samples.buffer]);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
