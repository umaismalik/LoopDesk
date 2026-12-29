import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { prepareSpeech } from "../lib/speech-audio.js";
import { collapseRepeats, heardText } from "../lib/speech-filter.js";

const RATE = 16000;
const tone = (seconds, level) => Float32Array.from({ length: seconds * RATE }, (_, i) => level * Math.SQRT2 * Math.sin(i * 0.12));
const join = (...parts) => { const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { all.set(p, at); at += p.length; } return all; };
const rms = (a, from, to) => Math.sqrt(a.subarray(from * RATE, to * RATE).reduce((s, v) => s + v * v, 0) / ((to - from) * RATE));

test("a part without speech is not sent", () => {
  assert.equal(prepareSpeech(new Float32Array(60 * RATE)), null);
  assert.equal(prepareSpeech(tone(60, 0.0005)), null);
  assert.equal(prepareSpeech(new Float32Array(0)), null);
});

test("a quiet voice after a loud one is raised, the loud one is not", () => {
  const out = prepareSpeech(join(tone(5, 0.3), new Float32Array(RATE), tone(5, 0.01)));
  assert.equal(out.length, 11 * RATE);
  assert.ok(rms(out, 1, 4) > 0.25 && rms(out, 1, 4) < 0.35);
  assert.ok(rms(out, 7, 10) > 0.07, String(rms(out, 7, 10)));
  assert.ok(out.every((value) => Math.abs(value) < 1));
});

test("long silences are shortened, short pauses and continuous speech are kept", () => {
  const out = prepareSpeech(join(tone(3, 0.1), new Float32Array(20 * RATE), tone(3, 0.1)));
  assert.ok(out.length / RATE > 6.5 && out.length / RATE < 7.1);
  assert.equal(prepareSpeech(tone(60, 0.05)).length, 60 * RATE);
  assert.equal(prepareSpeech(join(new Float32Array(10 * RATE), tone(2, 0.05), new Float32Array(10 * RATE))).length < 4 * RATE, true);
});

test("made-up text is dropped, real speech is kept", () => {
  const names = ["Umais Iqbal", "Qasim", "Aadil Ehsan", "Haider"];
  const good = { no_speech_prob: 0.01, avg_logprob: -0.2 }, bad = { no_speech_prob: 0.8, avg_logprob: -1.1 };
  const segments = [
    { text: " Haider, your update?", ...good }, { text: " Q&A", ...good }, { text: " Qasim.", no_speech_prob: 0.5, avg_logprob: -0.4 },
    { text: " Qasim, Aadil Ehsan, Iqbal, Umais", ...good }, { text: " I finished the login page.", ...good }, { text: " Something odd here", ...bad }, { text: " Haider?", ...good },
  ];
  assert.equal(heardText({ segments }, names), "Haider, your update? I finished the login page. Haider?");
  assert.equal(heardText({ text: "حیدر آپ کا اپڈیٹ" }, names), "حیدر آپ کا اپڈیٹ");
  assert.equal(heardText({}, names), "");
});

test("repetitions collapse, ordinary emphasis and numbers stay", () => {
  assert.equal(collapseRepeats("I want to. the the the the the the"), "I want to. the");
  assert.equal(collapseRepeats("and uh and uh and uh done"), "and uh done");
  assert.equal(collapseRepeats("no, no, no, that is wrong"), "no, no, no, that is wrong");
  assert.equal(collapseRepeats("code 0 0 0 0 0"), "code 0 0 0 0 0");
});

test("a withdrawn or limited Groq model is replaced by the spare one", async () => {
  const source = await readFile(new URL("../lib/meeting-ai.js", import.meta.url), "utf8");
  const cut = source.slice(source.indexOf("async function groqChat("), source.indexOf("const GROQ_JSON_SHAPE"));
  const spares = source.match(/const GROQ_SPARE_MODELS = .*;/)[0];
  const run = async (statuses) => {
    const asked = [];
    const fetch = async (_url, init) => {
      const { model } = JSON.parse(init.body);
      asked.push(model);
      const status = statuses[model] || 200;
      return { ok: status === 200, status, headers: new Headers({ "retry-after": "600" }), json: async () => ({ choices: [{ message: { content: `from ${model}` }, finish_reason: "stop" }] }) };
    };
    const chat = new Function("fetch", "process", "console", `${spares}\n${cut}\nreturn groqChat;`)(fetch, { env: { GROQ_API_KEY: "x" } }, { error() {} });
    return { asked, text: await chat("s", "c", { model: "llama-3.3-70b-versatile" }).catch((error) => error.message) };
  };
  assert.deepEqual(await run({ "llama-3.3-70b-versatile": 404 }), { asked: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"], text: "from openai/gpt-oss-120b" });
  assert.equal((await run({ "llama-3.3-70b-versatile": 404, "openai/gpt-oss-120b": 429 })).text, "from openai/gpt-oss-20b");
  assert.match((await run({ "llama-3.3-70b-versatile": 404, "openai/gpt-oss-120b": 429, "openai/gpt-oss-20b": 429 })).text, /429/);
});

test("the recorder is told when the shared tab is silent, and when its sound is back", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let level = 0;
  const track = () => ({ stop() {}, onended: null });
  const stream = () => { const audio = [track()]; return { getTracks: () => audio, getAudioTracks: () => audio, getVideoTracks: () => [] }; };
  const node = () => ({ connect() {}, disconnect() {}, stream: stream(), getFloatTimeDomainData: (frame) => frame.fill(level) });
  let options;
  globalThis.window = { AudioContext: class { createMediaStreamDestination = node; createMediaStreamSource = node; createAnalyser = node; async resume() {} async close() {} } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getDisplayMedia: async (asked) => { options = asked; return stream(); }, getUserMedia: async () => stream() } } });
  const { captureMeetingAudio } = await import("../lib/meeting-audio.js");
  const heard = [];
  const capture = await captureMeetingAudio({ withTab: true, onTabSound: (sound) => heard.push(sound) });
  assert.equal(options.selfBrowserSurface, "exclude");
  t.mock.timers.tick(29_000); assert.deepEqual(heard, []);
  t.mock.timers.tick(2_000); assert.deepEqual(heard, [false]);
  level = 0.1; t.mock.timers.tick(500); assert.deepEqual(heard, [false, true]);
  capture.stop(); level = 0; t.mock.timers.tick(60_000); assert.equal(heard.length, 2);
  (await captureMeetingAudio({ withTab: true, ownTab: true })).stop();
  assert.equal(options.selfBrowserSurface, "include");
});
