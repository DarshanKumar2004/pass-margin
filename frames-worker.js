// Reads the frames in a recording away from the page, so the page keeps responding.
import { openRecording, readFrames } from './src/index.js';

onmessage = async ({ data: { file, name, given } }) => {
  try {
    if (file.name !== name) Object.defineProperty(file, 'name', { value: name });
    const rec = await openRecording(file, given);
    if (!rec.rate) return postMessage({ frames: [], sound: false });
    const frames = await readFrames(rec, { progress: (done, count) => postMessage({ done, count }) });
    postMessage({ frames, sound: rec.channels === 1 });
  } catch (e) { postMessage({ frames: [], error: e.message }); }
};
