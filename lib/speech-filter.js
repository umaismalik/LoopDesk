// Removes text a speech model made up instead of heard. On silence and unclear sound Whisper writes
// stock phrases ("Q&A", "Thank you for watching"), words from its spelling hint (the team's names) and
// endless repetitions. The model's own confidence per segment tells these apart from real speech.

const words = (text) => String(text || "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];

const STOCK = /^(?:q\s*(?:&|and)\s*a|thank(?:s| you)(?: (?:so|very) much)? for (?:watching|listening)|(?:please )?(?:like and )?subscribe\b.*|subtitles? by\b.*|music|applause)$/i;

/** "the the the the" -> "the", "I am here. I am here. I am here." -> "I am here." */
export function collapseRepeats(text) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  const keys = tokens.map((token) => words(token).join("") || token);
  const kept = [];
  for (let at = 0; at < tokens.length;) {
    let skipped = false;
    for (let size = 1; size <= 8 && at + size * 3 <= tokens.length; size += 1) {
      let times = 1;
      while (at + size * (times + 1) <= tokens.length && keys.slice(at, at + size).every((key, index) => key === keys[at + size * times + index])) times += 1;
      // Three in a row can be how someone talks ("no, no, no"); a phrase or a fourth time is the model.
      if (times < (size === 1 ? 4 : 3) || keys.slice(at, at + size).every((key) => /^\d+$/.test(key))) continue;
      kept.push(...tokens.slice(at, at + size));
      at += size * times;
      skipped = true;
      break;
    }
    if (!skipped) { kept.push(tokens[at]); at += 1; }
  }
  return kept.join(" ");
}

/** Text of a speech service's answer without the made-up segments. `names` is the spelling hint. */
export function heardText(result, names = []) {
  const nameWords = new Set(names.flatMap(words));
  const segments = Array.isArray(result?.segments) && result.segments.length ? result.segments : [{ text: result?.text }];
  const real = segments.filter((segment) => {
    const spoken = words(segment.text);
    if (!spoken.length) return false;
    const noSpeech = Number(segment.no_speech_prob) || 0, confidence = Number(segment.avg_logprob) || 0;
    if (noSpeech > 0.6 && confidence < -0.7) return false;
    if (STOCK.test(String(segment.text).trim().replace(/[\s.!?,]+$/, ""))) return false;
    // Only names: a list of them is the hint repeated; one or two may be someone being called, if heard clearly.
    if (spoken.every((word) => nameWords.has(word))) return new Set(spoken).size < 4 && noSpeech < 0.3 && confidence > -0.7;
    return true;
  });
  return collapseRepeats(real.map((segment) => String(segment.text).trim()).join(" ")).trim();
}
