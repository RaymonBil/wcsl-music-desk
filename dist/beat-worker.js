import { analyzeBeatGrid } from "./beat-grid.js";

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: analyzeBeatGrid(data.samples, data.rate, data.bpm) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
