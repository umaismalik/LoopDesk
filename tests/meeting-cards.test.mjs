import test from "node:test";
import assert from "node:assert/strict";
import { mergeVoiceCards, replaceHeardCards } from "../lib/meeting-cards.js";

const card = (tasks, points = []) => ({ memberId: "a", name: "Ali", points, tasks, priority: "Medium" });
const tasksOf = (cards) => cards[0].tasks;

test("a task heard in the recording goes straight onto the card, next to typed ones", () => {
  assert.deepEqual(tasksOf(mergeVoiceCards([card(["Typed"])], [card(["Fix login", " "])])), ["Typed", "Fix login"]);
  assert.deepEqual(tasksOf(mergeVoiceCards([], [card(["Fix login"])])), ["Fix login"]);
});

test("a newer version of the recording's cards replaces the older one", () => {
  const first = [card(["Fix log"], ["Did X"])], second = [card(["Fix login"], ["Did X and Y"])];
  const shown = replaceHeardCards(replaceHeardCards([card(["Typed"], ["Mine"])], [], first), first, second);
  assert.deepEqual(tasksOf(shown), ["Typed", "Fix login"]);
  assert.deepEqual(shown[0].points, ["Mine", "Did X and Y"]);
});

test("a heard task that was removed or reworded does not come back", () => {
  const heard = [card(["Fix login", "Write tests"])];
  let shown = replaceHeardCards([], [], heard);
  shown = [{ ...shown[0], tasks: ["Fix the login page"] }];
  shown = replaceHeardCards(shown, heard, [card(["Fix login", "Write tests", "Deploy"])]);
  assert.deepEqual(tasksOf(shown), ["Fix the login page", "Deploy"]);
});

test("discarding the recording takes its lines off the cards and keeps typed ones", () => {
  const heard = [card(["Fix login"], ["Did X"])];
  const shown = replaceHeardCards(replaceHeardCards([card(["Typed"], ["Mine"])], [], heard), heard, []);
  assert.deepEqual([shown[0].tasks, shown[0].points], [["Typed"], ["Mine"]]);
});
