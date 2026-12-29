// Member cards filled from a recording. What is heard goes straight onto the card (points and next
// tasks); tasks are created and emailed only when the meeting's notes are saved.

const union = (...lists) => [...new Set(lists.flatMap((list) => list || []))];

/** Adds cards to the ones on screen, line by line. Tasks someone took off a card are not added again. */
export function mergeVoiceCards(existing, incoming) {
  const cards = new Map(existing.map((card) => [card.memberId, card]));
  incoming.forEach((card) => {
    const previous = cards.get(card.memberId);
    const dismissed = union(previous?.dismissed, card.dismissed);
    cards.set(card.memberId, {
      ...previous, ...card,
      points: union(previous?.points, card.points).slice(0, 20),
      tasks: union(previous?.tasks, (card.tasks || []).filter((line) => line.trim() && !dismissed.includes(line))).slice(0, 20),
      dismissed,
      priority: card.priority || previous?.priority || "Medium",
    });
  });
  return [...cards.values()];
}

/**
 * Replaces what an earlier version of the recording's cards (`before`) put on the cards with the newer
 * version (`after`). Lines people typed stay; a heard task they removed or reworded does not come back.
 */
export function replaceHeardCards(items, before, after) {
  return mergeVoiceCards(items.map((card) => {
    const old = before.find((item) => item.memberId === card.memberId);
    if (!old) return card;
    const tasks = card.tasks || [], oldTasks = old.tasks || [];
    return {
      ...card,
      points: (card.points || []).filter((line) => !(old.points || []).includes(line)),
      tasks: tasks.filter((line) => !oldTasks.includes(line)),
      dismissed: union(card.dismissed, oldTasks.filter((line) => !tasks.includes(line))),
    };
  }), after);
}
