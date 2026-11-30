import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeBeatGrid, beatPosition, markOne, shiftGrid } from "../dist/beat-grid.js";

const RATE = 11025;
// Canción sintética: bombo (60 Hz) en 1-3-5-7, caja (ruido) en 2-4-6-8, y cada bloque de 8
// alterna volumen (estrofa/estribillo) para marcar el inicio de frase.
function song({ bpm, firstOne, seconds = 60, startCount = 1, seed = 7, alternate = true }) {
  const n = Math.floor(seconds * RATE);
  const out = new Float32Array(n);
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const period = 60 / bpm;
  // Tiempos desde antes del primer «1» (anacrusa) hasta el final.
  for (let k = -(startCount - 1); ; k++) {
    const t = firstOne + k * period;
    if (t >= seconds) break;
    if (t < 0) continue;
    const count = (((k % 8) + 8) % 8) + 1;
    const block = Math.floor(k / 8);
    const gain = !alternate || block % 2 === 0 ? 0.5 : 1;
    const start = Math.floor(t * RATE);
    for (let i = 0; i < RATE * 0.12 && start + i < n; i++) {
      const env = Math.exp(-i / (RATE * 0.03));
      out[start + i] +=
        count % 2 === 1
          ? gain * 0.9 * env * Math.sin((2 * Math.PI * 60 * i) / RATE)
          : gain * 0.5 * env * rnd();
    }
    // relleno suave entre tiempos (corcheas de hi-hat)
    const half = Math.floor((t + period / 2) * RATE);
    for (let i = 0; i < RATE * 0.02 && half + i < n; i++) out[half + i] += 0.05 * gain * rnd();
  }
  return out;
}

for (const c of [
  { bpm: 95, firstOne: 0.6 },
  { bpm: 88.4, firstOne: 1.137 },
  { bpm: 102.7, firstOne: 2.25, startCount: 7 },
])
  test(`rejilla: ${c.bpm} BPM, primer 1 en ${c.firstOne}s`, () => {
    const grid = analyzeBeatGrid(song(c), RATE, Math.round(c.bpm));
    assert.ok(grid, "hay rejilla");
    assert.ok(Math.abs(grid.bpm - c.bpm) < 0.05, `bpm ${grid.bpm}`);
    // El «1» detectado coincide con un «1» real (módulo bloque de 8) con error < 25 ms.
    const block = (8 * 60) / c.bpm;
    const diff = Math.abs(((grid.offset - c.firstOne) % block + block * 1.5) % block - block / 2);
    assert.ok(diff < 0.025, `offset ${grid.offset} vs ${c.firstOne} (dif ${diff.toFixed(3)})`);
  });

test("sin cambios de frase claros, al menos acierta impares y pares", () => {
  const c = { bpm: 92, firstOne: 0.9, alternate: false };
  const grid = analyzeBeatGrid(song(c), RATE, 92);
  const beat = 60 / c.bpm;
  const beats = (grid.offset - c.firstOne) / beat;
  const rounded = Math.round(beats);
  assert.ok(Math.abs(beats - rounded) < 0.04, "cae en un tiempo");
  assert.equal(((rounded % 2) + 2) % 2, 0, "el 1 cae en un tiempo impar");
});

test("beatPosition cuenta 1–8 y bloques, también con la canción a otra velocidad", () => {
  const grid = { bpm: 120, offset: 1 }; // un tiempo cada 0,5 s
  assert.deepEqual(
    [0.99, 1, 1.5, 4.5, 5].map((t) => beatPosition(grid, t).count),
    [8, 1, 2, 8, 1],
  );
  assert.equal(beatPosition(grid, 5).block, 2);
  assert.equal(beatPosition(grid, 1 + 32 * 0.5).phrase, 2, "frase de 4 bloques");
});

test("marcar el 1 se ajusta al tiempo más cercano y descuenta la reacción", () => {
  const grid = { bpm: 120, offset: 1 };
  const moved = markOne(grid, 2.58); // pulsado ~80 ms tarde sobre el tiempo de 2,5 s
  assert.equal(beatPosition(moved, 2.5).count, 1);
  assert.equal(moved.source, "manual");
});

test("mover un tiempo, milisegundos y BPM", () => {
  const grid = { bpm: 120, offset: 1 };
  assert.equal(beatPosition(shiftGrid(grid, { beats: 1 }), 1.5).count, 1, "el 1 pasa al tiempo siguiente");
  assert.equal(beatPosition(shiftGrid(grid, { beats: -1 }), 0.5).count, 1);
  assert.equal(shiftGrid(grid, { seconds: 0.02 }).offset, 1.02);
  assert.equal(shiftGrid(grid, { bpm: 0.1 }).bpm, 120.1);
});
