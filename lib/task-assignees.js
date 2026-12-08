// A meeting task can be for several team members. `assigneeIds` lists all of them; `assigneeId` is
// always the first one (or ""), kept for older tasks, the database's assignee column and older code.
export const MAX_TASK_ASSIGNEES = 20;

/** Everyone a task is for, in order, without duplicates (older tasks only have `assigneeId`). */
export function taskAssigneeIds(task) {
  const list = Array.isArray(task?.assigneeIds) ? task.assigneeIds : [];
  const ids = [...new Set(list.map((id) => String(id || "")).filter(Boolean))];
  if (!ids.length && task?.assigneeId) return [String(task.assigneeId)];
  return ids;
}

/** Whether `memberId` is one of the task's assignees. */
export const isTaskAssignee = (task, memberId) => !!memberId && taskAssigneeIds(task).includes(String(memberId));

/** The task with these assignees (both fields kept in step). */
export function withAssignees(task, ids) {
  const list = [...new Set((ids || []).map((id) => String(id || "")).filter(Boolean))].slice(0, MAX_TASK_ASSIGNEES);
  return { ...task, assigneeIds: list, assigneeId: list[0] || "" };
}
