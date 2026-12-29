import test from "node:test";
import assert from "node:assert/strict";
import { correctTurnNames, lastTurnMember } from "../lib/local-transcription.js";

const people = (...names) => names.map((name, index) => ({ id: String(index), name, aliases: [] }));
const TEAM = people("Umais Iqbal", "Irfan", "Haider", "Ali", "SamiUllah Waheed", "Zunaira", "Mashal", "Mashhood");
const called = (name, team = TEAM) => lastTurnMember(`Okay ${name}, your update?`, team)?.name;

test("similar-sounding names reach the right member", () => {
  const heard = {
    "Umais Iqbal": ["Umais", "Umair", "Omais", "Umes", "Amais", "Umaiz"], Irfan: ["Erfan", "Irfaan", "Irphan"], Haider: ["Heider", "Hider", "Hyder", "Haidar"],
    Ali: ["Ali", "Aly", "Ally", "Alee"], "SamiUllah Waheed": ["Sami", "Samee", "Sammy", "Samiullah", "Sami Ullah"], Zunaira: ["Zunera", "Junaira"], Mashal: ["Mashaal"], Mashhood: ["Mashud", "Mashood"],
  };
  for (const [member, words] of Object.entries(heard)) for (const word of words) assert.equal(called(word), member, word);
});

test("names of other people and ordinary words are not turned into members", () => {
  for (const word of ["Qasim", "Ameer", "Header", "Iran", "Excel", "Module", "Friday"]) assert.ok(!called(word), word);
  const text = "The Header of the Excel sheet is done. Same, I will email Qasim on Friday.";
  assert.equal(correctTurnNames(text, TEAM), text);
});

test("among similar names the one actually said wins", () => {
  const team = people("Adil Khan", "Adeel Ahmed", "Ali Raza", "Aadil Ali");
  assert.equal(called("Adil", team), "Adil Khan");
  assert.equal(called("Adeel", team), "Adeel Ahmed");
  assert.equal(called("Ali", team), "Ali Raza");
  assert.equal(called("Aadil Ali", team), "Aadil Ali");
  assert.equal(called("Adil Ahmed", people("Adil Khan", "Adil Ahmed")), "Adil Ahmed");
  assert.ok(!called("Adil", people("Adil Khan", "Adil Ahmed")));
});

test("the transcript gets the members' own spelling", () => {
  assert.equal(correctTurnNames("Thanks Heider. Now Umair, please share. Ask Sami Ullah too.", TEAM), "Thanks Haider. Now Umais, please share. Ask SamiUllah too.");
});
