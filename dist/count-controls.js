// Pestaña «Contar tiempos»: bloques de 8 sincronizados con la canción que suena.
import { beatPosition, markOne, shiftGrid, GRID_VERSION } from "./beat-grid.js";

const LEAD_SECONDS = 0.05; // se adelanta un poco la luz para compensar la latencia de salida
const ANALYSIS_RATE = 11025;

export function createCountController({
  $,
  state,
  audio,
  notify,
  play,
  getTrack, // async id -> canción con blob (o sin él)
  fetchAudio, // async id -> Blob (local o nube)
  decode, // async Blob -> AudioBuffer
  canSave, // () => true si puede guardar en la biblioteca (gestión)
  saveGrid, // async (id, grid) -> guarda en la biblioteca
}) {
  let trackId = null;
  let grid = null;
  let frame = 0;
  let lastIndex = null;
  let clickContext = null;
  let highlight = "all";
  let analyzing = 0;
  let followed = null; // última canción del reproductor que se ha seguido

  const cells = [...$("countCells").querySelectorAll(".count-cell")];
  const localKey = (id) => `wcsl-beatgrid-${id}`;

  function readLocal(id) {
    try {
      const raw = localStorage.getItem(localKey(id));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function writeLocal(id, value) {
    try {
      localStorage.setItem(localKey(id), JSON.stringify(value));
    } catch {}
  }

  const playable = () =>
    state.tracks
      .filter((t) => state.mode !== "player" || t.ready)
      .slice()
      .sort((a, b) => String(a.title).localeCompare(String(b.title), "es"));

  function fillSelect() {
    const options = playable()
      .map(
        (t) =>
          `<option value="${t.id}">${escapeHtml(t.title)}${t.artist ? " · " + escapeHtml(t.artist) : ""}${t.bpm ? ` (${Math.round(t.bpm)} BPM)` : ""}</option>`,
      )
      .join("");
    $("countTrack").innerHTML = options || '<option value="">No hay canciones disponibles</option>';
  }

  function escapeHtml(text) {
    return String(text ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  function describe() {
    if (!grid) return;
    const how =
      grid.source === "manual"
        ? "ajustado a mano"
        : grid.confidence >= 0.5
          ? "detectado automáticamente"
          : "detectado automáticamente · revisa el 1";
    const saved = readLocal(trackId) && !canSave() ? " · ajuste de este dispositivo" : "";
    $("countStatus").textContent = `${grid.bpm.toFixed(2).replace(".", ",")} BPM · ${how}${saved}`;
  }

  async function analyze(id, { force = false } = {}) {
    const track = state.tracks.find((t) => t.id === id);
    if (!track) return null;
    if (!track.bpm) {
      $("countStatus").textContent =
        "Esta canción no tiene BPM. Analízala o anótalo en «Editar» para poder contar.";
      return null;
    }
    if (!force) {
      const local = !canSave() ? readLocal(id) : null;
      if (local?.bpm) return local;
      const saved = track.beatGrid;
      const stale = saved?.source === "auto" && (saved.v || 0) < GRID_VERSION;
      if (saved?.bpm && !stale) return saved;
    }
    const token = ++analyzing;
    $("countStatus").textContent = "Analizando el pulso de la canción… (unos segundos)";
    try {
      const blob = await fetchAudio(id);
      if (!blob) throw new Error("No se ha podido leer el audio.");
      const buffer = await decode(blob);
      const stride = Math.max(1, Math.round(buffer.sampleRate / ANALYSIS_RATE));
      const rate = buffer.sampleRate / stride;
      const channels = [...Array(buffer.numberOfChannels)].map((_, c) => buffer.getChannelData(c));
      const samples = new Float32Array(Math.floor(buffer.length / stride));
      for (let i = 0; i < samples.length; i++) {
        let sum = 0;
        for (let j = 0; j < stride; j++)
          for (const ch of channels) sum += ch[i * stride + j] || 0;
        samples[i] = sum / (stride * channels.length);
      }
      const result = await runWorker(samples, rate, track.bpm);
      if (token !== analyzing) return null;
      if (!result) throw new Error("No se ha encontrado un pulso claro.");
      if (canSave()) await saveGrid(id, result).catch(() => {});
      return result;
    } catch (error) {
      if (token === analyzing)
        $("countStatus").textContent = `No se ha podido analizar: ${error.message} Puedes marcar el 1 a mano mientras suena.`;
      return null;
    }
  }

  function runWorker(samples, rate, bpm) {
    return new Promise((resolve, reject) => {
      const worker = new Worker("beat-worker.js", { type: "module" });
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error("El análisis ha tardado demasiado."));
      }, 60000);
      worker.onmessage = (e) => {
        clearTimeout(timer);
        worker.terminate();
        e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.result);
      };
      worker.onerror = (e) => {
        clearTimeout(timer);
        worker.terminate();
        reject(new Error(e.message));
      };
      worker.postMessage({ samples, rate, bpm }, [samples.buffer]);
    });
  }

  async function selectTrack(id) {
    if (!id) return;
    trackId = id;
    $("countTrack").value = id;
    grid = null;
    lastIndex = null;
    render(null);
    const track = state.tracks.find((t) => t.id === id);
    $("countBlock").textContent = "Bloque —";
    $("countPhrase").textContent = "";
    // Sin BPM no se puede contar; sin rejilla se intenta una provisional con el BPM conocido.
    grid = await analyze(id);
    if (trackId !== id) return;
    if (!grid && track?.bpm) grid = { bpm: track.bpm, offset: 0, source: "manual", confidence: 0 };
    describe();
  }

  function render(position) {
    const active = position?.count;
    for (const cell of cells) {
      const count = Number(cell.dataset.count);
      const dim =
        (highlight === "odd" && count % 2 === 0) ||
        (highlight === "even" && count % 2 === 1) ||
        (highlight === "one" && count !== 1);
      cell.classList.toggle("dim", dim);
      cell.classList.toggle("on", count === active && !dim);
    }
    if (position) {
      $("countBlock").textContent =
        position.block >= 1 ? `Bloque ${position.block}` : "Entrada";
      $("countPhrase").textContent =
        position.block >= 1 ? `Frase ${position.phrase} · bloque ${position.blockInPhrase} de 4` : "";
    }
  }

  function click(accent) {
    try {
      clickContext ??= new AudioContext();
      const now = clickContext.currentTime;
      const osc = clickContext.createOscillator();
      const gain = clickContext.createGain();
      osc.frequency.value = accent ? 1760 : 1100;
      gain.gain.setValueAtTime(accent ? 0.5 : 0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      osc.connect(gain).connect(clickContext.destination);
      osc.start(now);
      osc.stop(now + 0.06);
    } catch {}
  }

  function tick() {
    frame = requestAnimationFrame(tick);
    // Si cambia la canción del reproductor, el contador la sigue.
    if (state.current && state.current !== followed) {
      followed = state.current;
      if (state.current !== trackId) {
        selectTrack(state.current);
        return;
      }
    }
    if (!grid || state.current !== trackId) {
      render(null);
      return;
    }
    const position = beatPosition(grid, audio.currentTime, LEAD_SECONDS);
    if (position.index !== lastIndex) {
      lastIndex = position.index;
      if (!audio.paused) {
        const count = position.count;
        const audible =
          highlight === "all" ||
          (highlight === "odd" && count % 2 === 1) ||
          (highlight === "even" && count % 2 === 0) ||
          (highlight === "one" && count === 1);
        if ($("countClick").checked && audible) click(count === 1);
        const cell = cells[count - 1];
        cell.classList.remove("hit");
        void cell.offsetWidth;
        if (audible) cell.classList.add("hit");
      }
      render(position);
    }
  }

  function setGrid(next, message) {
    grid = next;
    lastIndex = null;
    describe();
    if (message) notify(message);
  }

  function open() {
    fillSelect();
    $("countView").hidden = false;
    document.body.classList.add("count-mode");
    followed = state.current;
    const first = state.current || trackId || $("countTrack").value;
    if (first) selectTrack(first);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(tick);
    $("closeCount").focus();
  }
  function close() {
    $("countView").hidden = true;
    document.body.classList.remove("count-mode");
    cancelAnimationFrame(frame);
    $("openCount").focus();
  }

  $("openCount").onclick = open;
  $("closeCount").onclick = close;
  $("countTrack").onchange = () => selectTrack($("countTrack").value);
  $("countPlay").onclick = () => {
    if (!trackId) return;
    if (state.current === trackId) {
      audio.paused ? audio.play() : audio.pause();
      return;
    }
    play(trackId);
  };
  $("countHighlight").onclick = (e) => {
    const button = e.target.closest("[data-highlight]");
    if (!button) return;
    highlight = button.dataset.highlight;
    for (const b of $("countHighlight").querySelectorAll("[data-highlight]"))
      b.setAttribute("aria-pressed", String(b === button));
    render(grid && state.current === trackId ? beatPosition(grid, audio.currentTime, LEAD_SECONDS) : null);
  };
  $("countHideNumbers").onchange = () =>
    $("countCells").classList.toggle("hide-numbers", $("countHideNumbers").checked);
  $("countClick").onchange = () => {
    if ($("countClick").checked) {
      clickContext ??= new AudioContext();
      clickContext.resume?.();
    }
  };
  $("countMarkOne").onclick = () => {
    if (!grid || state.current !== trackId || audio.paused) {
      notify("Reproduce la canción y pulsa «Marcar el 1» justo cuando suene el 1.");
      return;
    }
    setGrid(markOne(grid, audio.currentTime));
  };
  $("countNudges").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || !grid) return;
    setGrid(
      shiftGrid(grid, {
        beats: Number(b.dataset.shiftBeats || 0),
        seconds: Number(b.dataset.shiftMs || 0) / 1000,
        bpm: Number(b.dataset.shiftBpm || 0),
      }),
    );
  };
  $("countDetect").onclick = async () => {
    if (!trackId) return;
    const id = trackId;
    const result = await analyze(id, { force: true });
    if (result && trackId === id) setGrid(result, "Pulso detectado de nuevo.");
  };
  $("countSave").onclick = async () => {
    if (!grid || !trackId) return;
    if (canSave()) {
      await saveGrid(trackId, { ...grid, source: grid.source || "manual" });
      notify("Ajuste guardado para esta canción. Lo verá todo el equipo.");
    } else {
      writeLocal(trackId, grid);
      notify("Ajuste guardado en este dispositivo.");
    }
    describe();
  };
  window.addEventListener("keydown", (event) => {
    if ($("countView").hidden || document.querySelector("dialog[open]")) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (event.key === "Escape") close();
    if (event.key === "1" || event.key.toLowerCase() === "m") {
      event.preventDefault();
      $("countMarkOne").click();
    }
  });

  return { open, close, refresh: fillSelect };
}
