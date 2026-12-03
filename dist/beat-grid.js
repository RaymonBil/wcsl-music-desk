// Rejilla de tiempos de una canción: pulso exacto, fase de cada tiempo y dónde cae el «1»
// de cada bloque de 8. Lógica pura (sin DOM): se usa en un Worker y se prueba con node:test.

export const GRID_VERSION = 2; // sube cuando mejora el detector: las rejillas automáticas antiguas se recalculan
const FRAME_SECONDS = 0.01; // 100 tramas por segundo
const LOW_CUTOFF_HZ = 150; // graves: bombo

function movingBaseline(values, window) {
  const out = new Float32Array(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= window) sum -= values[i - window];
    out[i] = Math.max(0, values[i] - sum / Math.min(i + 1, window));
  }
  return out;
}

function normalize(values) {
  let max = 0;
  for (const v of values) if (v > max) max = v;
  if (max > 0) for (let i = 0; i < values.length; i++) values[i] /= max;
  return values;
}

/**
 * Envolventes a 100 tramas/s:
 * - onset: flujo logarítmico de agudos (derivada de la señal) + graves, suavizado. Destaca
 *   golpes de caja, palmas y bombo aunque la mezcla esté muy comprimida (pop actual).
 * - lowOnset / lowRms: graves (bombo) para separar impares y pares.
 * - rms: energía general para detectar cambios de frase.
 */
export function onsetEnvelopes(samples, sampleRate) {
  const hop = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frameRate = sampleRate / hop;
  const frames = Math.floor(samples.length / hop);
  const rms = new Float32Array(frames);
  const lowRms = new Float32Array(frames);
  const highLog = new Float32Array(frames);
  const lowLog = new Float32Array(frames);
  const alpha = 1 - Math.exp((-2 * Math.PI * LOW_CUTOFF_HZ) / sampleRate);
  let low = 0,
    previous = 0;
  for (let f = 0; f < frames; f++) {
    let energy = 0,
      lowEnergy = 0,
      highEnergy = 0;
    for (let j = f * hop, end = j + hop; j < end; j++) {
      const x = samples[j];
      const d = x - previous;
      previous = x;
      low += alpha * (x - low);
      energy += x * x;
      lowEnergy += low * low;
      highEnergy += d * d;
    }
    rms[f] = Math.sqrt(energy / hop);
    lowRms[f] = Math.sqrt(lowEnergy / hop);
    highLog[f] = Math.log(1 + (1000 * highEnergy) / hop);
    lowLog[f] = Math.log(1 + (1000 * lowEnergy) / hop);
  }
  const flux = (values) => {
    const out = new Float32Array(values.length);
    for (let i = 1; i < values.length; i++) out[i] = Math.max(0, values[i] - values[i - 1]);
    return out;
  };
  const window = Math.round(frameRate * 0.5);
  const high = normalize(movingBaseline(flux(highLog), window));
  const lowOnset = normalize(movingBaseline(flux(lowLog), window));
  const raw = new Float32Array(frames);
  for (let i = 0; i < frames; i++) raw[i] = high[i] + 0.7 * lowOnset[i];
  const onset = new Float32Array(frames);
  for (let i = 2; i < frames - 2; i++)
    onset[i] = (raw[i - 2] + 2 * raw[i - 1] + 3 * raw[i] + 2 * raw[i + 1] + raw[i + 2]) / 9;
  return { frameRate, onset: normalize(onset), lowOnset, rms, lowRms };
}

// Valor de la envolvente cerca de una posición (tolera ±1 trama).
function peakNear(values, position) {
  const i = Math.round(position);
  if (i < 1 || i >= values.length - 1) return i >= 0 && i < values.length ? values[i] : 0;
  return Math.max(values[i - 1], values[i], values[i + 1]);
}

function gridScore(onset, period, phase) {
  let score = 0,
    count = 0;
  for (let p = phase; p < onset.length - 1; p += period) {
    const i = Math.floor(p),
      t = p - i;
    score += onset[i] * (1 - t) + onset[i + 1] * t;
    count++;
  }
  return count ? score / count : 0;
}

function searchGrid(onset, frameRate, bpmFrom, bpmTo, bpmStep, phaseStep) {
  let best = { score: -1, bpm: bpmFrom, phase: 0 };
  for (let bpm = bpmFrom; bpm <= bpmTo + 1e-9; bpm += bpmStep) {
    const period = (60 * frameRate) / bpm;
    for (let phase = 0; phase < period; phase += phaseStep) {
      const score = gridScore(onset, period, phase);
      if (score > best.score) best = { score, bpm, phase };
    }
  }
  return best;
}

/**
 * Ajusta el pulso alrededor del BPM conocido (±3 %) y su fase.
 * Devuelve { bpm, phase (segundos del primer tiempo), confidence 0–1 }.
 */
export function fitBeatGrid(env, bpmHint) {
  const { onset, frameRate } = env;
  if (!bpmHint || onset.length < frameRate * 10) return null;
  const coarse = searchGrid(onset, frameRate, bpmHint * 0.97, bpmHint * 1.03, 0.05, 1);
  const fine = searchGrid(
    onset,
    frameRate,
    coarse.bpm - 0.06,
    coarse.bpm + 0.06,
    0.005,
    0.25,
  );
  // Confianza: cuánto destaca la fase elegida frente a una fase a medio tiempo.
  const period = (60 * frameRate) / fine.bpm;
  const off = gridScore(onset, period, (fine.phase + period / 2) % period);
  const confidence = Math.max(0, Math.min(1, (fine.score - off) / (fine.score + 1e-9)));
  return {
    bpm: Math.round(fine.bpm * 1000) / 1000,
    phase: fine.phase / frameRate,
    confidence: Math.round(confidence * 100) / 100,
  };
}

/**
 * Elige qué tiempo es el «1». Impares/pares: en pop y R&B el bombo marca 1-3-5-7 y la caja
 * 2-4-6-8, así que la paridad con más graves es la de los impares. Entre 1, 3, 5 y 7 se
 * elige el tiempo donde más cambia la energía de un bloque de 8 al siguiente (inicio de frase).
 */
export function findDownbeat(env, bpm, phaseSeconds) {
  const { onset, lowOnset, rms, lowRms, frameRate } = env;
  const period = (60 * frameRate) / bpm;
  const beats = [];
  // Solo tiempos con su ventana completa dentro de la canción (sin bordes truncados).
  for (let p = phaseSeconds * frameRate; p + period < rms.length; p += period) beats.push(p);
  if (beats.length < 16) return { offset: phaseSeconds, parityConfidence: 0 };

  const energyAt = beats.map((p) => {
    const from = Math.max(0, Math.round(p)),
      to = Math.min(rms.length, Math.round(p + period));
    let sum = 0;
    for (let i = from; i < to; i++) sum += rms[i];
    return to > from ? sum / (to - from) : 0;
  });
  const maxEnergy = Math.max(...energyAt, 1e-9);
  for (let k = 0; k < energyAt.length; k++) energyAt[k] /= maxEnergy;
  // Graves justo después de cada tiempo (bombo): energía, no ataque, para no perder golpes repetidos.
  const lowAt = beats.map((p) => {
    let sum = 0;
    for (let i = Math.round(p); i < Math.min(lowRms.length, Math.round(p) + 6); i++) sum += lowRms[i];
    return sum;
  });
  const fullAt = beats.map((p) => peakNear(onset, p));

  const parity = [0, 0];
  lowAt.forEach((v, k) => (parity[k % 2] += v));
  const odd = parity[0] >= parity[1] ? 0 : 1;
  const parityConfidence =
    Math.abs(parity[0] - parity[1]) / (parity[0] + parity[1] + 1e-9);

  const mean = (from, to) => {
    let s = 0,
      n = 0;
    for (let k = Math.max(0, from); k < Math.min(energyAt.length, to); k++) {
      s += energyAt[k];
      n++;
    }
    return n ? s / n : 0;
  };
  let bestResidue = odd,
    bestScore = -Infinity;
  for (let r = odd; r < 8; r += 2) {
    let novelty = 0,
      accent = 0,
      n = 0;
    for (let k = r; k < beats.length; k += 8) {
      if (k >= 8 && k + 8 <= beats.length)
        novelty += Math.abs(mean(k, k + 8) - mean(k - 8, k));
      accent += fullAt[k] + peakNear(lowOnset, beats[k]);
      n++;
    }
    const score = novelty / Math.max(1, n) + 0.05 * (accent / Math.max(1, n));
    if (score > bestScore) {
      bestScore = score;
      bestResidue = r;
    }
  }
  const blockSeconds = (8 * 60) / bpm;
  let offset = phaseSeconds + (bestResidue * 60) / bpm;
  while (offset - blockSeconds >= 0) offset -= blockSeconds;
  return {
    offset: Math.round(offset * 1000) / 1000,
    parityConfidence: Math.round(parityConfidence * 100) / 100,
  };
}

/** Análisis completo: { bpm, offset (s del primer «1»), confidence, source: "auto", v } */
export function analyzeBeatGrid(samples, sampleRate, bpmHint) {
  const env = onsetEnvelopes(samples, sampleRate);
  const grid = fitBeatGrid(env, bpmHint);
  if (!grid) return null;
  const down = findDownbeat(env, grid.bpm, grid.phase);
  return {
    bpm: grid.bpm,
    offset: down.offset,
    confidence: Math.min(grid.confidence, Math.max(0.2, down.parityConfidence * 2)),
    source: "auto",
    v: GRID_VERSION,
  };
}

/** Posición en la rejilla para un instante de la canción (segundos de canción, no de reloj). */
export function beatPosition(grid, seconds, lead = 0) {
  if (!grid?.bpm) return null;
  const period = 60 / grid.bpm;
  const index = Math.floor((seconds + lead - grid.offset) / period);
  const count = (((index % 8) + 8) % 8) + 1;
  const block = Math.floor(index / 8) + 1;
  return { index, count, block, phrase: Math.floor((block - 1) / 4) + 1, blockInPhrase: (((block - 1) % 4) + 4) % 4 + 1 };
}

/** Desplaza la rejilla para que el tiempo más cercano a `seconds` pase a ser el «1». */
export function markOne(grid, seconds, reaction = 0.08) {
  const period = 60 / grid.bpm;
  const nearest = Math.round((seconds - reaction - grid.offset) / period);
  const blockSeconds = 8 * period;
  let offset = grid.offset + nearest * period;
  offset = ((offset % blockSeconds) + blockSeconds) % blockSeconds;
  return { ...grid, offset: Math.round(offset * 1000) / 1000, source: "manual" };
}

export function shiftGrid(grid, { beats = 0, seconds = 0, bpm = 0 } = {}) {
  const nextBpm = Math.round((grid.bpm + bpm) * 1000) / 1000;
  const period = 60 / nextBpm;
  const blockSeconds = 8 * period;
  let offset = grid.offset + beats * period + seconds;
  offset = ((offset % blockSeconds) + blockSeconds) % blockSeconds;
  return { ...grid, bpm: nextBpm, offset: Math.round(offset * 1000) / 1000, source: "manual" };
}
