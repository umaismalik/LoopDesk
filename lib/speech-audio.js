// Prepares one part of a meeting recording for speech recognition (16 kHz mono samples).
//
// - Long silences are shortened: speech models invent names and phrases ("Q&A", "Thank you for watching")
//   in them, and they use up the speech service's audio limit.
// - Quiet voices are raised on their own, moment by moment. Raising the whole part by its loudest voice
//   leaves everyone quieter than that voice (another member on the call, the far side of a room) too quiet.

const RATE = 16000;
const FRAME = RATE / 10;            // 0.1 s
const LONGEST_PAUSE = 15;           // frames: pauses up to 1.5 s are kept as they are
const KEEP_AROUND_SPEECH = 4;       // frames kept on each side of a shortened silence
const LEAST_SPEECH = 4;             // frames: less sound than this in a whole part is not speech
const TARGET = 0.08, MAX_GAIN = 12; // level voices are brought up to, and the most they are raised
const NEARBY = 7;                   // frames on each side that decide the gain at a moment

const frameLevels = (audio) => {
  const levels = new Float32Array(Math.ceil(audio.length / FRAME));
  for (let frame = 0; frame < levels.length; frame += 1) {
    const start = frame * FRAME, end = Math.min(audio.length, start + FRAME);
    let energy = 0;
    for (let index = start; index < end; index += 1) energy += audio[index] * audio[index];
    levels[frame] = Math.sqrt(energy / (end - start));
  }
  return levels;
};

// Sound above the part's own background noise. The upper bound keeps every voice when people talk
// without a pause and the "background" is itself speech.
const soundThreshold = (levels) => {
  const floor = Float32Array.from(levels).sort()[Math.floor(levels.length * 0.1)] || 0;
  return Math.min(0.006, Math.max(0.0012, floor * 2));
};

function shortenSilences(audio, levels, threshold) {
  const pieces = [];
  let from = 0, frame = 0, length = 0;
  const keep = (start, end) => { if (end > start) { pieces.push(audio.subarray(start, end)); length += end - start; } };
  while (frame < levels.length) {
    if (levels[frame] >= threshold) { frame += 1; continue; }
    const start = frame;
    while (frame < levels.length && levels[frame] < threshold) frame += 1;
    if (frame - start <= LONGEST_PAUSE) continue;
    keep(from, (start + KEEP_AROUND_SPEECH) * FRAME);
    from = (frame - KEEP_AROUND_SPEECH) * FRAME;
  }
  keep(from, audio.length);
  const result = new Float32Array(length);
  let offset = 0;
  pieces.forEach((piece) => { result.set(piece, offset); offset += piece.length; });
  return result;
}

function levelVoices(audio, threshold) {
  const levels = frameLevels(audio), count = levels.length;
  const gains = new Float32Array(count);
  let last = 0;
  for (let frame = 0; frame < count; frame += 1) {
    let energy = 0, voiced = 0;
    for (let near = Math.max(0, frame - NEARBY); near <= Math.min(count - 1, frame + NEARBY); near += 1) {
      if (levels[near] >= threshold) { energy += levels[near] * levels[near]; voiced += 1; }
    }
    // Between voices the last gain stays, so the background does not swell up in pauses.
    if (voiced) last = Math.min(MAX_GAIN, Math.max(1, TARGET / Math.sqrt(energy / voiced)));
    gains[frame] = last || 1;
  }
  const result = new Float32Array(audio.length);
  for (let index = 0; index < audio.length; index += 1) {
    const position = index / FRAME - 0.5, left = Math.max(0, Math.floor(position)), right = Math.min(count - 1, left + 1);
    const share = Math.min(1, Math.max(0, position - left));
    const value = audio[index] * (gains[left] * (1 - share) + gains[right] * share);
    // Rounds off peaks that the gain would push past full scale; everything below 0.7 is untouched.
    const size = Math.abs(value);
    result[index] = size <= 0.7 ? value : Math.sign(value) * (0.7 + 0.29 * Math.tanh((size - 0.7) / 0.29));
  }
  return result;
}

/** The part ready for recognition, or null when nobody speaks in it. */
export function prepareSpeech(audio) {
  if (!audio.length) return null;
  const levels = frameLevels(audio), threshold = soundThreshold(levels);
  if (levels.filter((level) => level >= threshold).length < LEAST_SPEECH) return null;
  return levelVoices(shortenSilences(audio, levels, threshold), threshold);
}
