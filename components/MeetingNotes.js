"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import MonthlyTaskReport from "./MonthlyTaskReport";

const currentMonth = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};
const dateLabel = (value) => value ? new Date(value + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "-";
const localDateTime = (value) => {
  if (!value) return "";
  const date = new Date(value.length === 10 ? `${value}T23:59:00` : value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const shiftMonth = (value, delta) => {
  const [year, monthNumber] = value.split("-").map(Number);
  const d = new Date(year, monthNumber - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
// Weeks run Monday to Sunday. Dates are local YYYY-MM-DD strings.
const ymd = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const mondayOf = (value) => { const date = value ? new Date(`${value}T12:00:00`) : new Date(); date.setDate(date.getDate() - ((date.getDay() + 6) % 7)); return ymd(date); };
const addDays = (value, days) => { const date = new Date(`${value}T12:00:00`); date.setDate(date.getDate() + days); return ymd(date); };
const weekTitle = (monday) => {
  const start = new Date(`${monday}T12:00:00`), end = new Date(`${addDays(monday, 6)}T12:00:00`);
  const day = (date, withMonth) => date.toLocaleDateString("en-GB", withMonth ? { day: "numeric", month: "short" } : { day: "numeric" });
  const sameMonth = start.getMonth() === end.getMonth();
  return `${day(start, !sameMonth)} – ${day(end, true)} ${end.getFullYear()}`;
};
// The month a week belongs to: the one holding its Thursday, so most of its days (ISO weeks).
const monthOfWeek = (monday) => addDays(monday, 3).slice(0, 7);
const PERIOD_KEY = "rw-mn-period";
const SECTION_KEY = "rw-mn-section";
// The server's name for the weekly list of tasks added without a meeting.
const TASK_LIST_TITLE = "Tasks outside meetings";
const EMPTY_QUICK = { title: "", assigneeId: null, dueDate: "", priority: "Medium", description: "", noteId: "" };
const monthTitle = (value) => new Date(`${value}-01T00:00:00`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
const initials = (name) => String(name || "?").split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
const AVATAR_COLORS = ["#4f46e5", "#0f9f8f", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d"];
const avatarColor = (id) => AVATAR_COLORS[[...String(id || "")].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % AVATAR_COLORS.length];
const isOverdue = (task) => task.dueDate && task.status !== "Completed" && new Date(task.dueDate).getTime() < Date.now();
const dueLabel = (value) => {
  if (!value) return "No deadline";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "No deadline";
};
const csvCell = (value) => {
  let text = String(value ?? "");
  if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
};

const Icon = ({ d, size = 16 }) => <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const CHEVRON = "M6 9l6 6 6-6";
const EDIT = "M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z";
const CONTEXT = "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2zM8 9h8M8 13h5";
const TAG = "M16 8a4 4 0 10-1.6 3.2M16 8v1.5a2.5 2.5 0 005 0V8a9 9 0 10-3.5 7.1";
const CLIP = "M21.4 11.1l-9.2 9.2a6 6 0 01-8.5-8.5l9.2-9.2a4 4 0 015.7 5.7l-9.2 9.2a2 2 0 01-2.8-2.8l8.5-8.5";
const fileSize = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`;
const toggled = (set, id) => { const next = new Set(set); if (next.has(id)) next.delete(id); else next.add(id); return next; };

/**
 * `openTarget` ({ note, month, task }) opens one meeting note on one task, as linked from a task
 * assignment email; `onTargetOpened` is called once it is shown.
 */
export default function MeetingNotes({ projectId, keyValue, members, canDelete, canManageContent, me, onAccessChange, refreshKey, openTarget, onTargetOpened }) {
  const [month, setMonth] = useState(currentMonth);
  // Teams meet weekly, so notes open on this week (Monday to Sunday), even when it spans two months.
  // Month view stays for the monthly report and exports.
  const [period, setPeriod] = useState(() => { try { return localStorage.getItem(PERIOD_KEY) === "month" ? "month" : "week"; } catch { return "week"; } });
  const [weekStart, setWeekStart] = useState(() => mondayOf());
  const [loadedKey, setLoadedKey] = useState("");
  const periodKey = period === "week" ? `w:${weekStart}` : `m:${month}`;
  const rangeQuery = period === "week" ? `from=${weekStart}&to=${addDays(weekStart, 6)}` : `month=${encodeURIComponent(month)}`;
  const [reportPeriod, setReportPeriod] = useState(period);
  const [reportWeek, setReportWeek] = useState(() => mondayOf());
  const [reportMember, setReportMember] = useState("");
  const [notes, setNotes] = useState([]);
  const [notesOffset, setNotesOffset] = useState(0);
  const [notesTotal, setNotesTotal] = useState(0);
  const [notesHasMore, setNotesHasMore] = useState(false);
  const [notesLoading, setNotesLoading] = useState(false);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskAssignee, setTaskAssignee] = useState("");
  const [taskDeadline, setTaskDeadline] = useState("");
  const [taskPriority, setTaskPriority] = useState("Medium");
  const [taskDescription, setTaskDescription] = useState("");
  // Tagging teammates on a task: who is picked and the message, per task.
  const [tagDrafts, setTagDrafts] = useState({});
  const [commentDrafts, setCommentDrafts] = useState({});
  const [recordingUrls, setRecordingUrls] = useState([]);
  const [editAccess, setEditAccess] = useState(!!canManageContent);
  const [editAccessExpiresAt, setEditAccessExpiresAt] = useState(null);
  const [accessRequests, setAccessRequests] = useState([]);
  const [tab, setTab] = useState("overview");
  const [search, setSearch] = useState("");
  const [reportOpen, setReportOpen] = useState(false);
  // Which member cards and action-item groups are expanded, and which task panel (edit / context) is open.
  const [openMembers, setOpenMembers] = useState(() => new Set());
  const [openGroups, setOpenGroups] = useState(() => new Set());
  const [taskPanels, setTaskPanels] = useState({});
  const [highlightTask, setHighlightTask] = useState("");
  // Tasks from earlier meetings still not completed when the open note's meeting was held.
  const [carried, setCarried] = useState([]);
  const [carriedVersion, setCarriedVersion] = useState(0);
  // Tasks from meetings before the week / month on screen, still open when it began (part of its work).
  const [periodCarried, setPeriodCarried] = useState([]);
  const [localTarget, setLocalTarget] = useState(null);
  // Where "Back" goes from an open note: the Tasks view when the note was opened from a task there.
  const [backTo, setBackTo] = useState("");
  const [monthlyOpen, setMonthlyOpen] = useState(false);
  // Two views: every task of the week / month in one list, or the meetings and their notes.
  const [section, setSection] = useState(() => { try { return localStorage.getItem(SECTION_KEY) === "meetings" ? "meetings" : "tasks"; } catch { return "tasks"; } });
  const [taskWho, setTaskWho] = useState(canManageContent ? "all" : "mine");
  const [taskShow, setTaskShow] = useState("open");
  const [reload, setReload] = useState(0);
  // "+ New task": add a task straight away, no meeting needed.
  const [quickOpen, setQuickOpen] = useState(false);
  const [quick, setQuick] = useState(EMPTY_QUICK);
  // Meetings a new task can be added to: last week, this week, and the week or month on screen.
  const [quickMeetings, setQuickMeetings] = useState(null);
  const target = openTarget || localTarget;
  // The note as last loaded from the server; a live refresh only replaces the open note when the
  // user has not started editing it.
  const baselineRef = useRef("");
  const openNote = (note) => {
    baselineRef.current = note ? JSON.stringify(note) : "";
    setSelected(note); setBackTo("");
    setOpenMembers(new Set()); setOpenGroups(new Set()); setTaskPanels({}); setHighlightTask("");
  };
  const toggleTaskPanel = (taskId, panel) => setTaskPanels((panels) => ({ ...panels, [taskId]: panels[taskId] === panel ? "" : panel }));

  const request = useCallback(async (body, offset = 0) => {
    try {
      const response = await fetch("/api/meeting-notes?" + (body ? `month=${encodeURIComponent(month)}` : rangeQuery) + "&offset=" + offset + "&limit=50&project=" + encodeURIComponent(projectId), {
        method: body ? "POST" : "GET",
        headers: { "x-key": keyValue, ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
        body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
      });
      const result = await response.json();
      return { ...result, ok: response.ok };
    } catch (requestError) {
      return { ok: false, error: requestError instanceof Error ? requestError.message : "Unable to reach the server" };
    }
  }, [projectId, keyValue, rangeQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let active = true;
    setError("");
    setNotesLoading(true);
    request(null, notesOffset).then((result) => {
      if (!active) return;
      if (!result.ok) { setError(result.error || "Could not load notes"); return; }
      setNotes(result.notes || []);
      setLoadedKey(periodKey);
      setNotesOffset(result.pagination?.offset || 0);
      setNotesTotal(result.pagination?.total ?? result.notes.length);
      setNotesHasMore(!!result.pagination?.hasMore);
      const canEdit = !!result.canEdit || !!canManageContent;
      setEditAccess(canEdit);
      setEditAccessExpiresAt(result.expiresAt || null);
      onAccessChange?.(canEdit, result.expiresAt || null, result.requests || []);
      setAccessRequests(result.requests || []);
      setSelected((previous) => {
        if (!previous) return null;
        const fresh = (result.notes || []).find((note) => note.id === previous.id);
        if (!fresh) return null;
        if (JSON.stringify(previous) !== baselineRef.current) return previous;
        baselineRef.current = JSON.stringify(fresh);
        return fresh;
      });
    }).finally(() => { if (active) setNotesLoading(false); });
    return () => { active = false; };
  }, [request, canManageContent, onAccessChange, notesOffset, refreshKey, reload]); // eslint-disable-line react-hooks/exhaustive-deps
  const refreshAccessState = async () => {
    const result = await request();
    if (!result.ok) { setError(result.error || "Could not refresh meeting access"); return; }
    const canEdit = !!result.canEdit || !!canManageContent;
    setEditAccess(canEdit);
    setEditAccessExpiresAt(result.expiresAt || null);
    setAccessRequests(result.requests || []);
    onAccessChange?.(canEdit, result.expiresAt || null, result.requests || []);
  };
  const requestEditAccess = async () => {
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "request-edit-access" });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not request edit access"); return; }
    if (result.canEdit) setEditAccess(true);
    await refreshAccessState();
    setNotice(result.canEdit
      ? "Your one-hour edit access is active."
      : `Request sent to a project admin. Approval lasts one hour. Admin email notifications sent: ${result.adminNotificationsSent || 0}${result.adminNotificationsFailed ? `; email failed: ${result.emailErrors?.[0] || "check server email settings"}` : ""}. Pending requests also appear on the dashboard.`);
  };
  const reviewEditAccess = async (requestId, decision) => {
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "review-edit-access", requestId, decision });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not review access request"); return; }
    await refreshAccessState();
    setNotice(decision === "approve" ? `${result.request.memberName}'s edit access is approved for one hour.` : "Temporary edit request denied.");
  };
  useEffect(() => {
    let active = true;
    const urls = [];
    setRecordingUrls([]);
    const clipCount = selected?.audioFiles?.length || (selected?.audioFile ? 1 : 0);
    if (selected && clipCount) {
      Promise.all(Array.from({ length: clipCount }, async (_, clip) => {
        const response = await fetch("/api/meeting-recording?id=" + encodeURIComponent(selected.id) + "&clip=" + clip + "&project=" + encodeURIComponent(projectId), { headers: { "x-key": keyValue } });
        if (!response.ok) throw new Error("Could not load saved recording clip " + (clip + 1));
        return URL.createObjectURL(await response.blob());
      })).then((loadedUrls) => {
        if (!active) {
          loadedUrls.forEach((url) => URL.revokeObjectURL(url));
          return;
        }
        urls.push(...loadedUrls);
        setRecordingUrls(loadedUrls);
      }).catch((loadError) => { if (active) setError(loadError.message || "Could not load saved recording"); });
    }
    return () => { active = false; urls.forEach((url) => URL.revokeObjectURL(url)); };
  }, [selected?.id, selected?.audioFile?.id, selected?.audioFiles?.length, projectId, keyValue]);

  useEffect(() => {
    if (target?.month && /^\d{4}-\d{2}$/.test(target.month)) { setPeriod("month"); if (target.month !== month) { setMonth(target.month); setNotesOffset(0); } }
  }, [target?.month]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Wait until the notes of the task's month are loaded.
    if (!target?.note || notesLoading || period !== "month" || loadedKey !== `m:${target.month || month}`) return;
    const done = () => { if (openTarget) onTargetOpened?.(); else setLocalTarget(null); };
    const note = notes.find((item) => item.id === target.note);
    if (!note) { setError("That task is no longer in Meeting Notes, or it belongs to another project."); done(); return; }
    openNote(note);
    setSection("meetings");
    setTab("tasks");
    const task = (note.tasks || []).find((item) => item.id === target.task);
    if (task) {
      setOpenGroups(new Set([task.assigneeId || "unassigned"]));
      setHighlightTask(task.id);
      setTimeout(() => document.getElementById("mn-task-" + task.id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
    }
    done();
  }, [target, notes, notesLoading, loadedKey, month, period]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let active = true;
    setCarried([]);
    if (!selected?.id) return undefined;
    fetch(`/api/meeting-notes?carried=${encodeURIComponent(selected.id)}&date=${encodeURIComponent(selected.date)}&at=${encodeURIComponent(selected.createdAt || "")}&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } })
      .then((response) => response.ok ? response.json() : { tasks: [] })
      .then((result) => { if (active) setCarried(result.tasks || []); })
      .catch(() => {});
    return () => { active = false; };
  }, [selected?.id, selected?.date, selected?.createdAt, projectId, keyValue, refreshKey, carriedVersion]);
  const periodStart = period === "week" ? weekStart : `${month}-01`;
  const periodEnd = period === "week" ? addDays(weekStart, 6) : (() => { const [y, m] = month.split("-").map(Number); return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; })();
  useEffect(() => {
    let active = true;
    fetch(`/api/meeting-notes?carriedFrom=${periodStart}&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } })
      .then((response) => response.ok ? response.json() : { tasks: [] })
      .then((result) => { if (active) setPeriodCarried(result.tasks || []); })
      .catch(() => {});
    return () => { active = false; };
  }, [periodStart, projectId, keyValue, refreshKey, carriedVersion, notes]);
  const carriedPending = carried.filter((task) => task.status !== "Completed");
  const carriedByMember = (() => {
    const groups = new Map();
    carriedPending.forEach((task) => groups.set(task.assigneeId, [...(groups.get(task.assigneeId) || []), task]));
    return [...groups.entries()].map(([memberId, tasks]) => ({ memberId, tasks }));
  })();
  const updateCarriedStatus = async (task, status) => {
    setBusy(true); setError("");
    const result = await request({ action: "task-status", noteId: task.origin.noteId, taskId: task.id, status });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not update task status"); return; }
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    setCarriedVersion((version) => version + 1);
    setNotice(status === "Completed" ? `"${task.title}" is completed.` : `"${task.title}" is now ${status}.`);
  };
  const openOriginal = (task) => setLocalTarget({ note: task.origin.noteId, month: task.origin.date.slice(0, 7), task: task.id });
  const showSection = (next) => {
    setSection(next); setNotice(""); setError("");
    if (next === "tasks") openNote(null);
    try { localStorage.setItem(SECTION_KEY, next); } catch {}
  };
  // Opens a task in its meeting (or in the list of tasks outside meetings), ready to edit, comment or attach.
  const openTask = ({ task, noteId, date }) => {
    const note = notes.find((item) => item.id === noteId);
    if (!note) { setLocalTarget({ note: noteId, month: date.slice(0, 7), task: task.id }); return; }
    setSection("meetings");
    openNote(note);
    setTab("tasks");
    setOpenGroups(new Set([task.assigneeId || "unassigned"]));
    setHighlightTask(task.id); setBackTo("tasks");
    setTimeout(() => document.getElementById("mn-task-" + task.id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
  };
  const openQuick = async () => {
    setQuick({ ...EMPTY_QUICK, assigneeId: canManageContent ? "" : me?.id || "" }); setQuickOpen(true); setError("");
    setQuickMeetings(null);
    const thisMonday = mondayOf();
    const from = [addDays(thisMonday, -7), periodStart].sort()[0], to = [addDays(thisMonday, 6), periodEnd].sort()[1];
    try {
      const response = await fetch(`/api/meeting-notes?from=${from}&to=${to}&offset=0&limit=50&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } });
      const result = response.ok ? await response.json() : { notes: [] };
      setQuickMeetings((result.notes || []).filter((note) => note.kind !== "task-list").sort((a, b) => b.date.localeCompare(a.date)));
    } catch { setQuickMeetings([]); }
  };
  // The meetings for the picker, grouped by week (newest first).
  const quickWeeks = (() => {
    const weeks = new Map();
    (quickMeetings || []).forEach((note) => { const monday = mondayOf(note.date); weeks.set(monday, [...(weeks.get(monday) || []), note]); });
    return [...weeks.entries()];
  })();
  const addQuickTask = async (event) => {
    event.preventDefault();
    if (!quick.title.trim()) return;
    setBusy(true); setError(""); setNotice("");
    const result = await request({
      action: "quick-task", date: ymd(new Date()), title: quick.title.trim(), description: quick.description.trim(), priority: quick.priority,
      dueDate: quick.dueDate ? new Date(`${quick.dueDate}T23:59:00`).toISOString() : "",
      ...(canManageContent ? { assigneeId: quick.assigneeId || "" } : {}),
      ...(quick.noteId ? { noteId: quick.noteId } : {}),
    });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add the task"); return; }
    setQuickOpen(false);
    // Show the week or month the task was added to.
    const addedOn = result.note?.date || ymd(new Date());
    if (period === "week" && weekStart !== mondayOf(addedOn)) changeWeek(mondayOf(addedOn));
    else if (period === "month" && month !== addedOn.slice(0, 7)) changeMonth(addedOn.slice(0, 7));
    showSection("tasks"); setTaskShow("open");
    if (canManageContent && quick.assigneeId !== me?.id) setTaskWho("all");
    setReload((value) => value + 1); setCarriedVersion((value) => value + 1);
    const who = memberOf(result.task?.assigneeId)?.name;
    const inMeeting = result.note?.kind !== "task-list" ? ` to ${result.note?.title}` : "";
    setNotice(`Task added${inMeeting}${who && result.task.assigneeId !== me?.id ? ` for ${who}` : ""}.`);
  };
  const setRowStatus = async (row, status) => {
    setBusy(true); setError("");
    const result = await request({ action: "task-status", noteId: row.noteId, taskId: row.task.id, status });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not update the task"); return; }
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    setCarriedVersion((version) => version + 1);
  };

  const save = async () => {
    if (!selected) return;
    if (!editAccess) return saveOwnTasks();
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "update", noteId: selected.id, title: selected.title, summary: selected.summary, transcript: selected.transcript, participantSummaries: selected.participantSummaries, tasks: selected.tasks });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not save note"); return; }
    openNote(result.note);
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    setNotice(result.taskEmailsFailed ? `Saved, but ${result.taskEmailsFailed} task assignment email(s) failed: ${result.emailErrors?.[0] || "check email settings"}` : `Note and tasks saved.${result.taskEmailsSent ? ` Assignment notification sent to ${result.taskEmailsSent} team member(s).` : ""}`);
  };

  // A team member edits the tasks assigned to them at any time, without approval (Admins and
  // Collaborators are told about every change); tasks they added for themselves they can also remove.
  const assignedToMe = (task) => !!me?.id && task?.assigneeId === me.id;
  const addedByMe = (task) => assignedToMe(task) && task.createdBy === me.id;
  const taggedMe = (task) => !!me?.id && (task?.mentions || []).includes(me.id);
  // The server's copy of the open note after a change: the open cards and task panels stay as they are.
  const applyNote = (note) => {
    baselineRef.current = JSON.stringify(note);
    setSelected(note);
    setNotes((items) => items.map((item) => item.id === note.id ? note : item));
  };
  const saveOwnTasks = async () => {
    const before = JSON.parse(baselineRef.current || "{}").tasks || [];
    const changed = (selected.tasks || []).filter((task) => assignedToMe(task) && JSON.stringify(task) !== JSON.stringify(before.find((item) => item.id === task.id)));
    if (!changed.length) return;
    setBusy(true); setError(""); setNotice("");
    let result = null;
    for (const task of changed) {
      result = await request({ action: "own-task-edit", noteId: selected.id, taskId: task.id, title: task.title, description: task.description, priority: task.priority, status: task.status, dueDate: task.dueDate });
      if (!result.ok) break;
    }
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not save your task"); return; }
    applyNote(result.note);
    setNotice(changed.length === 1 ? "Your task was saved." : "Your tasks were saved.");
  };
  const addOwnTask = async (event) => {
    event.preventDefault();
    if (!selected || !taskTitle.trim()) return;
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "own-task-add", noteId: selected.id, title: taskTitle.trim(), description: taskDescription.trim(), priority: taskPriority, dueDate: taskDeadline ? new Date(taskDeadline).toISOString() : "" });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add your task"); return; }
    applyNote(result.note);
    setTaskTitle(""); setTaskDescription(""); setTaskDeadline(""); setTaskPriority("Medium"); setTab("tasks");
    setNotice("Task added. You can edit it any time; your admins are notified of updates.");
  };
  const removeOwnTask = async (task) => {
    if (!selected || !window.confirm(`Remove "${task.title}"?`)) return;
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "own-task-remove", noteId: selected.id, taskId: task.id });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not remove the task"); return; }
    applyNote(result.note);
    setNotice("Task removed.");
  };

  // Saves new action items on the open note (with any unsaved edits); assignees are emailed by the server.
  const createTasks = async (tasks) => {
    if (!selected || !editAccess || !tasks.length) return false;
    const updated = { ...selected, tasks: [...(selected.tasks || []), ...tasks] };
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "update", noteId: updated.id, title: updated.title, summary: updated.summary, transcript: updated.transcript, participantSummaries: updated.participantSummaries, tasks: updated.tasks });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add task"); return false; }
    openNote(result.note); setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    const what = tasks.length === 1 ? "Task" : `${tasks.length} tasks`;
    if (result.taskEmailsFailed) setError(`${what} saved, but assignment email failed: ${result.emailErrors?.[0] || "check email settings"}`);
    else setNotice(`${what} assigned${result.taskEmailsSent ? ` and emailed to ${result.taskEmailsSent} team member(s)` : ""}.`);
    return true;
  };
  const newTask = (title, assigneeId, extra = {}) => ({ id: crypto.randomUUID(), title, description: selected?.summary || "", assigneeId, dueDate: "", status: "Open", priority: "Medium", comments: [], ...extra });
  const addTask = async (event) => {
    event.preventDefault();
    if (!taskTitle.trim()) return;
    const saved = await createTasks([newTask(taskTitle.trim(), taskAssignee, { dueDate: taskDeadline ? new Date(taskDeadline).toISOString() : "", priority: taskPriority })]);
    if (saved) { setTaskTitle(""); setTaskAssignee(""); setTaskDeadline(""); setTaskPriority("Medium"); }
  };
  // A member card's "Next tasks" lines that are not yet action items assigned to that member.
  const unassignedNextTasks = (card) => (card.tasks || []).map((line) => String(line).trim()).filter(Boolean)
    .filter((line) => !(selected?.tasks || []).some((task) => task.assigneeId === card.memberId && task.title.trim() === line));
  const assignNextTasks = (card) => createTasks(unassignedNextTasks(card).map((line) => newTask(line.slice(0, 300), card.memberId, { priority: card.priority || "Medium", description: card.description || selected?.summary || "" })));
  const taskFormRef = useRef(null);

  const addComment = async (task) => {
    const text = (commentDrafts[task.id] || "").trim();
    if (!text || !selected) return;
    setBusy(true); setError("");
    const result = await request({ action: "comment", noteId: selected.id, taskId: task.id, text });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add comment"); return; }
    openNote(result.note); setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    setCommentDrafts((drafts) => ({ ...drafts, [task.id]: "" }));
  };
  const tagTeammates = async (task) => {
    const draft = tagDrafts[task.id] || {};
    const memberIds = draft.ids || [];
    if (!selected || !memberIds.length) return;
    setBusy(true); setError(""); setNotice("");
    const result = await request({ action: "task-mention", noteId: selected.id, taskId: task.id, memberIds, message: (draft.message || "").trim() });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not tag teammates"); return; }
    applyNote(result.note);
    setTagDrafts((drafts) => ({ ...drafts, [task.id]: {} }));
    setTaskPanels((panels) => ({ ...panels, [task.id]: "" }));
    const names = memberIds.map((id) => memberOf(id)?.name).filter(Boolean).join(", ");
    setNotice(`Tagged ${names}. They can see this task now and were notified.`);
  };
  const uploadTaskFiles = async (task, fileList) => {
    const files = [...(fileList || [])];
    if (!selected || !files.length) return;
    setBusy(true); setError(""); setNotice("");
    let latest = null;
    for (const file of files) {
      const form = new FormData();
      form.append("noteId", selected.id); form.append("taskId", task.id); form.append("file", file);
      try {
        const response = await fetch("/api/meeting-task-file?project=" + encodeURIComponent(projectId), { method: "POST", headers: { "x-key": keyValue }, body: form });
        const result = await response.json().catch(() => ({ error: response.status === 413 ? `"${file.name}" is too large` : "Upload failed" }));
        if (!response.ok) { setError(result.error || `Could not attach "${file.name}"`); break; }
        latest = result.note;
      } catch { setError(`Could not attach "${file.name}"`); break; }
    }
    setBusy(false);
    if (latest) { applyNote(latest); setNotice(files.length === 1 ? `"${files[0].name}" attached.` : "Files attached."); }
  };
  const downloadTaskFile = async (task, file) => {
    setError("");
    const response = await fetch(`/api/meeting-task-file?note=${encodeURIComponent(selected.id)}&task=${encodeURIComponent(task.id)}&f=${encodeURIComponent(file.id)}&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } });
    if (!response.ok) { setError((await response.json().catch(() => ({}))).error || "Could not open the file"); return; }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a"); link.href = url; link.download = file.name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const removeTaskFile = async (task, file) => {
    if (!selected || !window.confirm(`Remove "${file.name}" from this task?`)) return;
    setBusy(true); setError("");
    const result = await request({ action: "task-file-remove", noteId: selected.id, taskId: task.id, fileId: file.id });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not remove the file"); return; }
    applyNote(result.note);
  };
  const deleteNote = async () => {
    if (!selected || !canDelete || !window.confirm("Delete this meeting note and its saved recording?")) return;
    setBusy(true); setError("");
    const result = await request({ action: "delete", noteId: selected.id });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not delete note"); return; }
    setNotes((items) => items.filter((item) => item.id !== selected.id));
    setSelected(null); setRecordingUrls([]); setNotice("Meeting note deleted.");
  };
  const updateTaskStatus = async (task, status) => {
    if (!selected) return;
    setBusy(true); setError("");
    const result = await request({ action: "task-status", noteId: selected.id, taskId: task.id, status });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not update task status"); return; }
    openNote(result.note);
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
  };
  const exportReport = async () => {
    setError(""); setNotice("");
    let from, to;
    if (reportPeriod === "month") {
      from = `${month}-01`;
      const [year, monthNumber] = month.split("-").map(Number);
      to = `${month}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, "0")}`;
    } else {
      const start = new Date(`${reportWeek}T12:00:00`);
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const end = new Date(start); end.setDate(start.getDate() + 6);
      from = [start.getFullYear(), String(start.getMonth() + 1).padStart(2, "0"), String(start.getDate()).padStart(2, "0")].join("-");
      to = [end.getFullYear(), String(end.getMonth() + 1).padStart(2, "0"), String(end.getDate()).padStart(2, "0")].join("-");
    }
    try {
      const reportNotes = [];
      let offset = 0, hasMore = true;
      while (hasMore) {
        const response = await fetch(`/api/meeting-notes?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&offset=${offset}&limit=50&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } });
        const result = await response.json();
        if (!response.ok) { setError(result.error || "Could not create report"); return; }
        reportNotes.push(...(result.notes || []));
        hasMore = !!result.pagination?.hasMore;
        offset += result.pagination?.limit || 50;
      }
      const rows = [];
      reportNotes.forEach((note) => {
        const noteTasks = note.tasks || [];
        const cards = note.participantSummaries || [];
        const reportCards = cards.filter((card) => !reportMember || card.memberId === reportMember);
        const memberUpdates = new Map(reportCards.map((card) => [card.memberId, card]));
        const filteredTasks = noteTasks.filter((task) => !reportMember || task.assigneeId === reportMember);
        if (!filteredTasks.length) {
          if (reportCards.length) {
            reportCards.forEach((card) => rows.push([
              note.date, note.title, card.name, members.find((item) => item.id === card.memberId)?.email || "",
              (card.points || []).join(" | "), "", card.description || "", note.summary || "",
              card.priority || "", "", "",
            ]));
          } else if (!reportMember) rows.push([note.date, note.title, "", "", "", "", "", note.summary || "", "", "", ""]);
          return;
        }
        filteredTasks.forEach((task) => {
          const member = members.find((item) => item.id === task.assigneeId);
          const card = memberUpdates.get(task.assigneeId) || cards.find((item) => item.memberId === task.assigneeId);
          const previousUpdates = (card?.points || []).join(" | ");
          const legacyDescriptionLines = new Set([
            ...String(note.summary || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
            ...(card?.points || []).map((line) => String(line).trim()).filter(Boolean),
          ]);
          const taskDescription = card?.description || String(task.description || "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !legacyDescriptionLines.has(line)).join(" | ");
          rows.push([
            note.date, note.title, member?.name || card?.name || "", member?.email || "",
            previousUpdates, task.title, taskDescription, note.summary || "",
            task.priority || card?.priority || "Medium", task.status || "Open", task.dueDate || "",
          ]);
        });
      });
      const headers = ["Meeting date", "Meeting", "Team member", "Email", "Previous task update", "Upcoming task", "Task description / context", "Meeting notes", "Priority", "Status", "Deadline"];
      const content = "\uFEFF" + [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = `meeting-tasks-${from}-to-${to}.csv`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`${rows.length} report row(s) exported. Open the CSV file in Excel.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not create report");
    }
  };
  const taskGroups = selected ? (() => {
    const groups = new Map();
    (selected.tasks || []).forEach((task) => {
      const member = members.find((item) => item.id === task.assigneeId);
      const key = member?.id || "unassigned";
      if (!groups.has(key)) groups.set(key, { id: key, name: member?.name || "Unassigned", tasks: [] });
      groups.get(key).tasks.push(task);
    });
    return [...groups.values()];
  })() : [];
  const canEditMember = (memberId) => !!canManageContent || (editAccess && memberId === me?.id);
  const canEditTask = (task) => !!canManageContent || assignedToMe(task);
  const hasOwnEditable = !!selected?.tasks?.some(assignedToMe);
  const teammates = members.filter((member) => member.role !== "Client" && member.status === "active" && member.id !== me?.id);
  const myAccessRequest = accessRequests.find((item) => item.memberId === me?.id && item.projectId === projectId && item.status === "pending");
  const pendingAccessRequests = accessRequests.filter((item) => item.status === "pending");

  const periodEndAt = `${periodEnd}T23:59:59.999`;
  const doneInPeriod = (task) => task.status === "Completed" && (!task.completedAt || new Date(task.completedAt).getTime() <= new Date(periodEndAt).getTime());
  const q = search.trim().toLowerCase();
  const meetingNotes = notes.filter((note) => note.kind !== "task-list");
  const isTaskList = selected?.kind === "task-list";
  const visibleNotes = q ? meetingNotes.filter((note) => `${note.title} ${note.summary || ""} ${note.createdByName || ""} ${(note.tasks || []).map((task) => task.title).join(" ")}`.toLowerCase().includes(q)) : meetingNotes;
  const selectedTasks = selected?.tasks || [];
  const selectedDone = selectedTasks.filter((task) => task.status === "Completed").length;
  const memberOf = (id) => members.find((item) => item.id === id);
  const changeMonth = (next) => { setMonth(next); setNotesOffset(0); openNote(null); };
  const changeWeek = (monday) => { setWeekStart(monday); setNotesOffset(0); openNote(null); };
  // Arrows step from the week on screen, so quick repeated clicks each move one week.
  const shiftWeek = (days) => { setWeekStart((current) => addDays(current, days)); setNotesOffset(0); openNote(null); };
  const changePeriod = (next) => {
    if (next === period) return;
    setPeriod(next); setNotesOffset(0); openNote(null);
    try { localStorage.setItem(PERIOD_KEY, next); } catch {}
    if (next === "week") changeWeek(mondayOf(month === currentMonth() ? undefined : `${month}-01`));
    setReportPeriod(next);
  };
  useEffect(() => {
    // Not while a task link is opening its own month.
    if (period !== "week" || target) return;
    setMonth(monthOfWeek(weekStart)); setReportWeek(weekStart);
  }, [weekStart, period]); // eslint-disable-line react-hooks/exhaustive-deps
  const thisWeek = mondayOf();
  const periodTitle = period === "week" ? weekTitle(weekStart) : monthTitle(month);

  // Every task of the week / month: from its meetings, added outside meetings, and still open from before.
  const taskRows = (() => {
    const rows = [], seen = new Set();
    notes.forEach((note) => (note.tasks || []).forEach((task) => {
      seen.add(note.id + task.id);
      rows.push({ key: note.id + task.id, task, noteId: note.id, source: note.kind === "task-list" ? "" : note.title, date: note.date, earlier: false });
    }));
    periodCarried.forEach((task) => {
      if (seen.has(task.origin.noteId + task.id)) return;
      rows.push({ key: task.origin.noteId + task.id, task, noteId: task.origin.noteId, source: task.origin.title === TASK_LIST_TITLE ? "" : task.origin.title, date: task.origin.date, earlier: true });
    });
    return rows;
  })();
  const isMine = (task) => assignedToMe(task) || taggedMe(task);
  const whoRows = taskRows.filter((row) => taskWho === "all" || isMine(row.task));
  const taskCounts = {
    open: whoRows.filter((row) => !doneInPeriod(row.task)).length,
    done: whoRows.filter((row) => doneInPeriod(row.task)).length,
    overdue: whoRows.filter((row) => !doneInPeriod(row.task) && isOverdue(row.task)).length,
  };
  const PRIORITY_RANK = { High: 0, Medium: 1, Low: 2 };
  const shownRows = whoRows
    .filter((row) => taskShow === "all" || (taskShow === "done" ? doneInPeriod(row.task) : !doneInPeriod(row.task)))
    .filter((row) => !q || `${row.task.title} ${row.task.description || ""} ${row.source} ${memberOf(row.task.assigneeId)?.name || ""}`.toLowerCase().includes(q))
    .sort((a, b) => (isOverdue(b.task) - isOverdue(a.task))
      || ((a.task.dueDate || "9999") > (b.task.dueDate || "9999") ? 1 : (a.task.dueDate || "9999") < (b.task.dueDate || "9999") ? -1 : 0)
      || (PRIORITY_RANK[a.task.priority] ?? 1) - (PRIORITY_RANK[b.task.priority] ?? 1));
  const activeTeam = members.filter((member) => member.role !== "Client" && member.status === "active");

  return <section className="mn">
    <header className="mn-top">
      <div className="seg mn-views" role="tablist" aria-label="Meeting Notes view">
        <button type="button" role="tab" aria-selected={section === "tasks"} className={section === "tasks" ? "on" : ""} onClick={() => showSection("tasks")}>Tasks</button>
        <button type="button" role="tab" aria-selected={section === "meetings"} className={section === "meetings" ? "on" : ""} onClick={() => showSection("meetings")}>Meetings</button>
      </div>
      <div className="mn-period">
        <div className="seg mn-period-switch" role="group" aria-label="Show by">
          <button type="button" className={period === "week" ? "on" : ""} aria-pressed={period === "week"} onClick={() => changePeriod("week")}>Week</button>
          <button type="button" className={period === "month" ? "on" : ""} aria-pressed={period === "month"} onClick={() => changePeriod("month")}>Month</button>
        </div>
        {period === "week" ? <div className="mn-month" role="group" aria-label="Choose week">
          <button type="button" aria-label="Previous week" onClick={() => shiftWeek(-7)}>‹</button>
          <label><b>{weekTitle(weekStart)}</b><input type="date" value={weekStart} onChange={(event) => event.target.value && changeWeek(mondayOf(event.target.value))} aria-label="Pick a day in the week" /></label>
          <button type="button" aria-label="Next week" onClick={() => shiftWeek(7)}>›</button>
          {weekStart !== thisWeek && <button type="button" className="mn-today" onClick={() => changeWeek(thisWeek)}>Today</button>}
        </div> : <div className="mn-month" role="group" aria-label="Choose month">
          <button type="button" aria-label="Previous month" onClick={() => changeMonth(shiftMonth(month, -1))}>‹</button>
          <label><b>{monthTitle(month)}</b><input type="month" value={month} onChange={(event) => event.target.value && changeMonth(event.target.value)} aria-label="Pick a month" /></label>
          <button type="button" aria-label="Next month" onClick={() => changeMonth(shiftMonth(month, 1))}>›</button>
          {month !== currentMonth() && <button type="button" className="mn-today" onClick={() => changeMonth(currentMonth())}>Today</button>}
        </div>}
      </div>
      <button type="button" className="btn mn-new" onClick={openQuick}>+ New task</button>
    </header>

    <div className="mn-bar">
      <div className="mn-search">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input type="search" placeholder="Search…" value={search} onChange={(event) => setSearch(event.target.value)} aria-label={section === "tasks" ? "Search tasks" : "Search meeting notes"} />
      </div>
      <button type="button" className={"btn alt" + (reportOpen ? " on" : "")} aria-expanded={reportOpen} onClick={() => setReportOpen((open) => !open)}>Reports</button>
    </div>
    {reportOpen && <div className="meeting-report-toolbar mn-report">
      <label>Period<select value={reportPeriod} onChange={(event) => setReportPeriod(event.target.value)}><option value="month">Month ({monthTitle(month)})</option><option value="week">Week</option></select></label>
      {reportPeriod === "week" && <label>Week of<input type="date" value={reportWeek} onChange={(event) => setReportWeek(event.target.value)} /></label>}
      <label>Team member<select value={reportMember} onChange={(event) => setReportMember(event.target.value)}><option value="">Everyone</option>{activeTeam.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      <button type="button" className="btn" onClick={exportReport}>Download Excel (CSV)</button>
      <button type="button" className={"btn alt" + (monthlyOpen ? " on" : "")} aria-expanded={monthlyOpen} onClick={() => setMonthlyOpen((value) => !value)}>{monthlyOpen ? "Hide monthly report" : "Monthly report"}</button>
    </div>}
    {reportOpen && monthlyOpen && <MonthlyTaskReport projectId={projectId} keyValue={keyValue} month={month} refreshKey={`${refreshKey}-${carriedVersion}-${notes.length}`} title={`Task report · ${monthTitle(month)}`} />}

    {error && <div className="meeting-alert" role="alert">{error}</div>}
    {notice && <div className="meeting-success" role="status">{notice}</div>}
    {canDelete && !!pendingAccessRequests.length && <section className="meeting-access-requests"><h3>Edit requests</h3>{pendingAccessRequests.map((item) => <article key={item.id}><div><b>{item.memberName}</b><span>{new Date(item.requestedAt).toLocaleString()}</span></div><div><button type="button" className="btn" disabled={busy} onClick={() => reviewEditAccess(item.id, "approve")}>Approve 1 hour</button><button type="button" className="btn alt" disabled={busy} onClick={() => reviewEditAccess(item.id, "deny")}>Deny</button></div></article>)}</section>}

    {quickOpen && <div className="ov" onClick={() => !busy && setQuickOpen(false)}>
      <form className="modal project-modal mn-quick" onClick={(event) => event.stopPropagation()} onSubmit={addQuickTask} aria-label="New task">
        <h2>New task</h2>
        <label>Task<input autoFocus required maxLength="300" value={quick.title} onChange={(event) => setQuick({ ...quick, title: event.target.value })} placeholder="What needs to be done?" /></label>
        {canManageContent && <label>For<select value={quick.assigneeId || ""} onChange={(event) => setQuick({ ...quick, assigneeId: event.target.value })}>
          <option value="">Unassigned</option>
          {activeTeam.map((member) => <option key={member.id} value={member.id}>{member.id === me?.id ? `${member.name} (me)` : member.name}</option>)}
        </select></label>}
        <label>Meeting<select value={quick.noteId} disabled={!quickMeetings} onChange={(event) => setQuick({ ...quick, noteId: event.target.value })}>
          <option value="">{quickMeetings ? "No meeting · this week" : "Loading meetings…"}</option>
          {quickWeeks.map(([monday, list]) => <optgroup key={monday} label={monday === mondayOf() ? `This week · ${weekTitle(monday)}` : weekTitle(monday)}>
            {list.map((note) => <option key={note.id} value={note.id}>{new Date(`${note.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} · {note.title}</option>)}
          </optgroup>)}
        </select><small className="mn-quick-hint">{quick.noteId ? `Counts in the week of ${weekTitle(mondayOf((quickMeetings || []).find((note) => note.id === quick.noteId)?.date))}` : "Pick a meeting to add it to that meeting's week."}</small></label>
        <div className="mn-quick-row">
          <label>Due date<input type="date" value={quick.dueDate} onChange={(event) => setQuick({ ...quick, dueDate: event.target.value })} /></label>
          <label>Priority<select value={quick.priority} onChange={(event) => setQuick({ ...quick, priority: event.target.value })}><option>High</option><option>Medium</option><option>Low</option></select></label>
        </div>
        <label>Details <small>(optional)</small><textarea rows="3" maxLength="2000" value={quick.description} onChange={(event) => setQuick({ ...quick, description: event.target.value })} /></label>
        <div className="acts end"><button type="button" className="btn alt" disabled={busy} onClick={() => setQuickOpen(false)}>Cancel</button><button className="btn" disabled={busy || !quick.title.trim()}>{busy ? "Adding…" : "Add task"}</button></div>
      </form>
    </div>}

    {section === "tasks" && <section className="mn-tasklist panel">
      <div className="mn-tasklist-head">
        <div className="seg" role="group" aria-label="Show">
          {[["open", "Open", taskCounts.open], ["done", "Done", taskCounts.done], ["all", "All", taskCounts.open + taskCounts.done]].map(([id, label, count]) =>
            <button type="button" key={id} className={taskShow === id ? "on" : ""} aria-pressed={taskShow === id} onClick={() => setTaskShow(id)}>{label} <small>{count}</small></button>)}
        </div>
        {!!taskCounts.overdue && <span className="mn-overdue-chip">{taskCounts.overdue} overdue</span>}
        {canManageContent && <div className="seg mn-who" role="group" aria-label="Whose tasks">
          <button type="button" className={taskWho === "mine" ? "on" : ""} aria-pressed={taskWho === "mine"} onClick={() => setTaskWho("mine")}>Mine</button>
          <button type="button" className={taskWho === "all" ? "on" : ""} aria-pressed={taskWho === "all"} onClick={() => setTaskWho("all")}>Everyone</button>
        </div>}
      </div>
      {notesLoading && !taskRows.length && <div className="mn-skeleton"><span /><span /><span /></div>}
      {!notesLoading && !shownRows.length && <div className="mn-empty-list">
        <b>{q ? "Nothing matches" : taskShow === "done" ? "Nothing done yet" : "No tasks"}</b>
        {!q && taskShow !== "done" && <button type="button" className="btn alt" onClick={openQuick}>+ New task</button>}
      </div>}
      {!!shownRows.length && <ul className="mn-rows">{shownRows.map((row) => {
        const { task } = row, done = doneInPeriod(task), late = !done && isOverdue(task), assignee = memberOf(task.assigneeId);
        return <li key={row.key} className={"mn-row" + (done ? " done" : "") + (late ? " late" : "")}>
          {assignedToMe(task)
            ? <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label={`Status of ${task.title}`} disabled={busy} value={task.status || "Open"} onChange={(event) => setRowStatus(row, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select>
            : <span className={"pill st " + String(task.status || "Open").replace(" ", "")}>{task.status || "Open"}</span>}
          <button type="button" className="mn-row-main" onClick={() => openTask(row)} title="Open task">
            <b>{task.title}</b>
            <small>
              {taskWho === "all" && <>{assignee ? assignee.name : "Unassigned"} · </>}
              {task.dueDate ? <span className={late ? "bad" : ""}>{late ? "Overdue · " : "Due "}{dueLabel(task.dueDate)}</span> : "No due date"}
              {row.source && <> · {row.source}</>}
              {row.earlier && <> · from {dateLabel(row.date)}</>}
            </small>
          </button>
          {task.priority === "High" && <span className="pill High">High</span>}
        </li>;
      })}</ul>}
    </section>}

    {section === "meetings" && !editAccess && !selected && <div className="mn-viewonly">
      <span>View only</span>
      <button type="button" className="ic" disabled={busy || !!myAccessRequest} onClick={requestEditAccess}>{myAccessRequest ? "Edit request sent" : "Ask for edit access"}</button>
    </div>}

    {section === "meetings" && <div className={"mn-layout" + (selected ? " has-selection" : "")}>
      <div className="mn-list">
        <div className="mn-list-head"><b>{periodTitle}</b><span>{meetingNotes.length} meeting{meetingNotes.length === 1 ? "" : "s"}</span></div>
        {notesLoading && !notes.length && <div className="mn-skeleton"><span /><span /><span /></div>}
        {!notesLoading && !visibleNotes.length && <div className="mn-empty-list"><b>{q ? "Nothing matches" : period === "week" ? "No meetings this week" : "No meetings this month"}</b></div>}
        {visibleNotes.map((note, index) => {
          const tasks = note.tasks || [];
          const done = tasks.filter((task) => task.status === "Completed").length;
          const overdue = tasks.filter(isOverdue).length;
          const date = new Date(note.date + "T00:00:00");
          return <button type="button" key={note.id} style={{ animationDelay: `${Math.min(index, 10) * 35}ms` }} className={"mn-card" + (selected?.id === note.id ? " selected" : "")} onClick={() => { openNote(note); setTab("overview"); setNotice(""); }}>
            <span className="mn-date"><b>{Number.isFinite(date.getTime()) ? date.getDate() : "–"}</b><small>{Number.isFinite(date.getTime()) ? date.toLocaleDateString("en-GB", { month: "short" }) : ""}</small></span>
            <span className="mn-card-body">
              <b>{note.title}</b>
              <small>{note.createdByName ? `by ${note.createdByName}` : dateLabel(note.date)}{(note.audioFiles?.length || note.audioFile) ? " · 🎙 recording" : ""}</small>
              {tasks.length > 0 ? <span className="mn-progress" aria-label={`${done} of ${tasks.length} action items completed`}><i style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} /></span> : null}
              <span className="mn-card-chips"><em>{tasks.length} action item{tasks.length === 1 ? "" : "s"}</em>{tasks.length > 0 && <em className="ok">{done} done</em>}{overdue > 0 && <em className="bad">{overdue} overdue</em>}</span>
            </span>
          </button>;
        })}
        {(notesOffset > 0 || notesHasMore) && <div className="tools"><button type="button" className="btn alt" disabled={!notesOffset || notesLoading} onClick={() => setNotesOffset(Math.max(0, notesOffset - 50))}>Previous</button><button type="button" className="btn alt" disabled={!notesHasMore || notesLoading} onClick={() => setNotesOffset(notesOffset + 50)}>{notesLoading ? "Loading…" : "Next"}</button></div>}
      </div>

      {!selected ? <div className="mn-placeholder">
        <span className="mn-placeholder-icon"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M8 13h8M8 17h5" /></svg></span>
        <b>Pick a meeting</b>
      </div> : <article className="mn-detail" key={selected.id}>
        <header className="mn-detail-head">
          <button type="button" className="mn-back" onClick={() => backTo === "tasks" ? showSection("tasks") : openNote(null)}>‹ Back</button>
          <input className="mn-title" disabled={!canManageContent || isTaskList} maxLength="160" value={selected.title} onChange={(event) => setSelected({ ...selected, title: event.target.value })} aria-label="Note title" />
          <div className="mn-detail-meta">
            <span>📅 {dateLabel(selected.date)}</span>
            {selected.createdByName && <span className="mn-by"><i style={{ "--av": avatarColor(selected.createdBy || selected.createdByName) }}>{initials(selected.createdByName)}</i>{selected.createdByName}</span>}
            {selectedTasks.length > 0 && <span className="mn-ring" style={{ "--pct": `${Math.round((selectedDone / selectedTasks.length) * 100)}%` }}><i />{selectedDone}/{selectedTasks.length} done</span>}
            {canDelete && !isTaskList && <button type="button" className="ic dl" disabled={busy} onClick={deleteNote}>Delete</button>}
          </div>
          {!isTaskList && <nav className="mn-tabs" role="tablist">
            {[["overview", "Notes"], ["tasks", `Tasks${selectedTasks.length ? ` · ${selectedTasks.length}` : ""}`], ["transcript", recordingUrls.length ? "Recording" : "Transcript"]].map(([id, label]) =>
              <button type="button" role="tab" key={id} aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>)}
          </nav>}
        </header>

        {tab === "tasks" && canManageContent && <form className="mn-add-task" ref={taskFormRef} onSubmit={addTask} aria-label="Add a task">
          <input required maxLength="300" placeholder="Add a task…" value={taskTitle} onChange={(event) => setTaskTitle(event.target.value)} />
          <select aria-label="Assignee" value={taskAssignee} onChange={(event) => setTaskAssignee(event.target.value)}><option value="">Unassigned</option>{members.filter((member) => member.role !== "Client" && member.status === "active").map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select>
          <select aria-label="Task priority" value={taskPriority} onChange={(event) => setTaskPriority(event.target.value)}><option>High</option><option>Medium</option><option>Low</option></select>
          <input aria-label="Deadline" type="datetime-local" value={taskDeadline} onChange={(event) => setTaskDeadline(event.target.value)} />
          <button className="btn" disabled={busy}>{busy ? "Saving…" : "Add"}</button>
        </form>}
        {tab === "tasks" && !canManageContent && <form className="mn-add-task own" onSubmit={addOwnTask} aria-label="Add my task">
          <input required maxLength="300" placeholder="Add a task for yourself…" value={taskTitle} onChange={(event) => setTaskTitle(event.target.value)} />
          <select aria-label="Task priority" value={taskPriority} onChange={(event) => setTaskPriority(event.target.value)}><option>High</option><option>Medium</option><option>Low</option></select>
          <input aria-label="Deadline" type="datetime-local" value={taskDeadline} onChange={(event) => setTaskDeadline(event.target.value)} />
          <button className="btn" disabled={busy}>{busy ? "Saving…" : "Add"}</button>
        </form>}

        {!isTaskList && !!carriedPending.length && tab === "overview" && <div className="mn-carry-alert" role="status">
          <b>Still open from earlier meetings</b>
          <span>{carriedByMember.map(({ memberId, tasks }) => `${memberOf(memberId)?.name || "Former member"} (${tasks.length})`).join(" · ")}</span>
          <button type="button" className="ic" onClick={() => setTab("tasks")}>See tasks</button>
        </div>}

        {tab === "overview" && <div className="mn-pane">
          <section className="mn-block">
            <h3>Key points</h3>
            <textarea disabled={!canManageContent} rows="7" maxLength="20000" value={selected.summary} onChange={(event) => setSelected({ ...selected, summary: event.target.value })} placeholder="Decisions, progress, blockers and next steps…" />
          </section>
          {!!selected.participantSummaries?.length && <section className="mn-block">
            <h3>Member updates <small>{selected.participantSummaries.length} member{selected.participantSummaries.length === 1 ? "" : "s"}</small>
              <button type="button" className="mn-expand-all" onClick={() => setOpenMembers(openMembers.size === selected.participantSummaries.length ? new Set() : new Set(selected.participantSummaries.map((card) => card.memberId)))}>{openMembers.size === selected.participantSummaries.length ? "Collapse all" : "Expand all"}</button>
            </h3>
            <div className="mn-members">
              {selected.participantSummaries.map((card) => {
                const open = openMembers.has(card.memberId);
                const updates = (card.points || []).filter((line) => String(line).trim()).length, next = (card.tasks || []).filter((line) => String(line).trim()).length;
                const assigned = selectedTasks.filter((task) => task.assigneeId === card.memberId);
                const pendingBefore = carriedPending.filter((task) => task.assigneeId === card.memberId).length;
                return <article className={"mn-member" + (open ? " open" : "")} key={card.memberId} style={{ "--av": avatarColor(card.memberId) }}>
                <button type="button" className="mn-member-head" aria-expanded={open} onClick={() => setOpenMembers((set) => toggled(set, card.memberId))}>
                  <i>{initials(card.name)}</i>
                  <span className="mn-member-name"><b>{card.name}</b><small>{memberOf(card.memberId)?.role || "Team member"}</small></span>
                  <span className="mn-member-counts"><em>{updates} update{updates === 1 ? "" : "s"}</em><em>{next} next task{next === 1 ? "" : "s"}</em>{!!assigned.length && <em className="ok">{assigned.filter((task) => task.status === "Completed").length}/{assigned.length} done</em>}{!!pendingBefore && <em className="bad">{pendingBefore} pending from before</em>}</span>
                  <em className={"pill " + (card.priority || "Medium")}>{card.priority || "Medium"}</em>
                  <span className="mn-chevron"><Icon d={CHEVRON} /></span>
                </button>
                {open && <div className="mn-member-body">
                <div className="mn-member-fields">
                  <label>Updates (done / in progress / blockers)<textarea disabled={!canEditMember(card.memberId)} rows="3" value={(card.points || []).join("\n")} onChange={(event) => setSelected({ ...selected, participantSummaries: selected.participantSummaries.map((item) => item.memberId === card.memberId ? { ...item, points: event.target.value.split("\n") } : item) })} /></label>
                  <label>Next tasks<textarea disabled={!canEditMember(card.memberId)} rows="3" value={(card.tasks || []).join("\n")} onChange={(event) => setSelected({ ...selected, participantSummaries: selected.participantSummaries.map((item) => item.memberId === card.memberId ? { ...item, tasks: event.target.value.split("\n") } : item) })} /></label>
                </div>
                {canManageContent && <div className="mn-member-assign">
                  {unassignedNextTasks(card).length
                    ? <button type="button" className="btn alt" disabled={busy} onClick={() => assignNextTasks(card)}>Assign {unassignedNextTasks(card).length === 1 ? "this next task" : `these ${unassignedNextTasks(card).length} next tasks`} to {card.name}</button>
                    : <small>{(card.tasks || []).some((line) => String(line).trim()) ? `Next tasks are assigned to ${card.name}.` : `Add next tasks above to assign them to ${card.name}.`}</small>}
                  <button type="button" className="ic" onClick={() => { setTaskAssignee(card.memberId); setTab("tasks"); setTimeout(() => { taskFormRef.current?.querySelector("input")?.focus(); taskFormRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, 50); }}>Add a task</button>
                </div>}
                </div>}
              </article>;
              })}
            </div>
          </section>}
        </div>}

        {tab === "tasks" && <div className="mn-pane">
          {!!carried.length && <section className="mn-carried">
            <h3>From earlier meetings <small>{carriedPending.length} not completed{carried.length > carriedPending.length ? ` · ${carried.length - carriedPending.length} completed since` : ""}</small></h3>
            {carried.map((task) => <article id={"mn-task-" + task.id} className={"mn-task carried st-" + String(task.status || "Open").replace(" ", "") + (isOverdue(task) ? " overdue" : "")} key={task.origin.noteId + task.id}>
              <div className="mn-task-top">
                <p className="mn-task-title">{task.title}</p>
                                <span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span>
              </div>
              <div className="mn-task-meta">
                {task.assigneeId === me?.id
                  ? <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label="Task status" disabled={busy} value={task.status} onChange={(event) => updateCarriedStatus(task, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select>
                  : <span className={"pill st " + String(task.status || "Open").replace(" ", "")}>{task.status}</span>}
                <span className={"mn-due" + (isOverdue(task) ? " bad" : "")}>⏰ {isOverdue(task) ? "Overdue · " : ""}{dueLabel(task.dueDate)}</span>
                {memberOf(task.assigneeId) && <span className="mn-assignee"><i style={{ "--av": avatarColor(task.assigneeId) }}>{initials(memberOf(task.assigneeId).name)}</i>{memberOf(task.assigneeId).name}</span>}
              </div>
              <div className="mn-carried-from">
                <span>Assigned in <b>{task.origin.title}</b> · {dateLabel(task.origin.date)}{task.status !== "Completed" ? ` · pending ${task.pendingDays} day${task.pendingDays === 1 ? "" : "s"}` : ""}</span>
                <button type="button" className="ic" onClick={() => openOriginal(task)}>Open in its meeting</button>
              </div>
            </article>)}
          </section>}
          {!taskGroups.length && <div className="mn-empty-list"><b>No tasks yet</b></div>}
          {taskGroups.length > 1 && <div className="mn-group-tools"><button type="button" className="mn-expand-all" onClick={() => setOpenGroups(openGroups.size === taskGroups.length ? new Set() : new Set(taskGroups.map((group) => group.id)))}>{openGroups.size === taskGroups.length ? "Collapse all" : "Expand all"}</button></div>}
          {taskGroups.map((group) => {
            const open = openGroups.has(group.id) || taskGroups.length === 1;
            const done = group.tasks.filter((task) => task.status === "Completed").length, overdue = group.tasks.filter(isOverdue).length;
            return <section className={"mn-task-group" + (open ? " open" : "")} key={group.id} style={{ "--av": avatarColor(group.id) }}>
            <button type="button" className="mn-member-head" aria-expanded={open} disabled={taskGroups.length === 1} onClick={() => setOpenGroups((set) => toggled(set, group.id))}>
              <i>{group.id === "unassigned" ? "?" : initials(group.name)}</i>
              <span className="mn-member-name"><b>{group.name}</b><small>{memberOf(group.id)?.role || (group.id === "unassigned" ? "Not assigned yet" : "Team member")}</small></span>
              <span className="mn-member-counts"><em>{group.tasks.length} task{group.tasks.length === 1 ? "" : "s"}</em><em className="ok">{done} done</em>{overdue > 0 && <em className="bad">{overdue} overdue</em>}</span>
              <span className="mn-group-progress" aria-label={`${done} of ${group.tasks.length} done`}><i style={{ width: `${Math.round((done / group.tasks.length) * 100)}%` }} /></span>
              {taskGroups.length > 1 && <span className="mn-chevron"><Icon d={CHEVRON} /></span>}
            </button>
            {open && <div className="mn-tasks">{group.tasks.map((task) => {
              const panel = taskPanels[task.id] || "";
              const editable = canEditTask(task);
              const updateTask = (changes) => setSelected({ ...selected, tasks: selected.tasks.map((item) => item.id === task.id ? { ...item, ...changes } : item) });
              return <article id={"mn-task-" + task.id} className={"mn-task st-" + String(task.status || "Open").replace(" ", "") + (isOverdue(task) ? " overdue" : "") + (highlightTask === task.id ? " highlight" : "")} key={task.id}>
              <div className="mn-task-top">
                {editable ? <input className="mn-task-title" aria-label="Task title" maxLength="300" value={task.title} onChange={(event) => updateTask({ title: event.target.value })} /> : <p className="mn-task-title">{task.title}</p>}
                <span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span>
                <span className="mn-task-tools">
                  {editable && <button type="button" className={"mn-icon-btn" + (panel === "edit" ? " on" : "")} title="Edit details" aria-label="Edit details" aria-expanded={panel === "edit"} onClick={() => toggleTaskPanel(task.id, "edit")}><Icon d={EDIT} /><span className="mn-icon-text">Edit</span></button>}
                  {(editable || task.description) && <button type="button" className={"mn-icon-btn" + (panel === "context" ? " on" : "") + (task.description ? " has" : "")} title="Description" aria-label="Description" aria-expanded={panel === "context"} onClick={() => toggleTaskPanel(task.id, "context")}><Icon d={CONTEXT} /><span className="mn-icon-text">Details</span></button>}
                  {(editable || !!task.attachments?.length) && <button type="button" className={"mn-icon-btn" + (panel === "files" ? " on" : "") + (task.attachments?.length ? " has" : "")} title="Attachments" aria-label={`Attachments${task.attachments?.length ? ` (${task.attachments.length})` : ""}`} aria-expanded={panel === "files"} onClick={() => toggleTaskPanel(task.id, "files")}><Icon d={CLIP} /><span className="mn-icon-text">Files</span>{!!task.attachments?.length && <small>{task.attachments.length}</small>}</button>}
                  {editable && !!teammates.length && <button type="button" className={"mn-icon-btn" + (panel === "tag" ? " on" : "")} title="Tag a teammate" aria-label="Tag a teammate" aria-expanded={panel === "tag"} onClick={() => toggleTaskPanel(task.id, "tag")}><Icon d={TAG} /><span className="mn-icon-text">Tag</span></button>}
                </span>
              </div>
              <div className="mn-task-meta">
                {canEditTask(task) || task.assigneeId === me?.id
                  ? <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label="Task status" disabled={busy} value={task.status} onChange={(event) => canManageContent || (editAccess && !assignedToMe(task))
                    ? setSelected({ ...selected, tasks: selected.tasks.map((item) => item.id === task.id ? { ...item, status: event.target.value } : item) })
                    : updateTaskStatus(task, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select>
                  : <span className={"pill st " + String(task.status || "Open").replace(" ", "")}>{task.status}</span>}
                <span className={"mn-due" + (isOverdue(task) ? " bad" : "")}>⏰ {isOverdue(task) ? "Overdue · " : ""}{dueLabel(task.dueDate)}</span>
                {task.createdBy && task.createdBy === task.assigneeId && <span className="mn-own-tag" title={task.createdAt ? `Added ${new Date(task.createdAt).toLocaleString()}` : ""}>
                  {addedByMe(task) ? "Added by you" : `Added by ${task.createdByName || memberOf(task.createdBy)?.name || "member"}`}
                </span>}
                {taggedMe(task) && !assignedToMe(task) && <span className="mn-tagged-me">You were tagged</span>}
                {memberOf(task.assigneeId) && <span className="mn-assignee"><i style={{ "--av": avatarColor(task.assigneeId) }}>{initials(memberOf(task.assigneeId).name)}</i>{memberOf(task.assigneeId).name}</span>}
                {!!task.mentions?.length && <span className="mn-mentions" title="Tagged on this task">@ {task.mentions.map((id) => id === me?.id ? "you" : memberOf(id)?.name || "former member").join(", ")}</span>}
              </div>
              {panel === "edit" && editable && <div className="mn-task-panel">
                <b><Icon d={EDIT} size={14} />Edit details</b>
                <div className="mn-task-edit">
                  <label>Priority<select value={task.priority || "Medium"} onChange={(event) => updateTask({ priority: event.target.value })}><option>High</option><option>Medium</option><option>Low</option></select></label>
                  {canManageContent && <label>Assignee<select value={task.assigneeId || ""} onChange={(event) => updateTask({ assigneeId: event.target.value })}><option value="">Unassigned</option>{members.filter((member) => member.role !== "Client" && member.status === "active").map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
                  <label>Deadline<input type="datetime-local" value={localDateTime(task.dueDate)} onChange={(event) => updateTask({ dueDate: event.target.value ? new Date(event.target.value).toISOString() : "" })} /></label>
                  {canManageContent && <button type="button" className="ic dl" onClick={() => setSelected({ ...selected, tasks: selected.tasks.filter((item) => item.id !== task.id) })}>Remove task</button>}
                  {!canManageContent && addedByMe(task) && <button type="button" className="ic dl" disabled={busy} onClick={() => removeOwnTask(task)}>Remove task</button>}
                </div>
              </div>}
              {panel === "context" && <div className="mn-task-panel">
                <b><Icon d={CONTEXT} size={14} />Description</b>
                {editable
                  ? <textarea rows="4" maxLength="2000" value={task.description || ""} onChange={(event) => updateTask({ description: event.target.value })} placeholder="Details of the task: background, links, what done looks like…" aria-label="Task description" />
                  : <p>{task.description}</p>}
              </div>}
              {panel === "files" && <div className="mn-task-panel">
                <b><Icon d={CLIP} size={14} />Attachments</b>
                {!!task.attachments?.length && <ul className="mn-files">{task.attachments.map((file) => <li key={file.id}>
                  <button type="button" className="mn-file" onClick={() => downloadTaskFile(task, file)} title="Download">{file.name}</button>
                  <small>{fileSize(file.size)} · {file.by} · {dateLabel(String(file.at || "").slice(0, 10))}</small>
                  {(canManageContent || file.byId === me?.id) && <button type="button" className="ic dl" disabled={busy} onClick={() => removeTaskFile(task, file)}>Remove</button>}
                </li>)}</ul>}
                {!task.attachments?.length && <p className="mn-files-empty">No files yet.</p>}
                {editable && <label className="mn-attach"><input type="file" multiple disabled={busy} onChange={(event) => { uploadTaskFiles(task, event.target.files); event.target.value = ""; }} /><span>{busy ? "Uploading…" : "Attach files"}</span><small>Designs, screenshots, documents…</small></label>}
              </div>}
              {panel === "tag" && editable && <div className="mn-task-panel">
                <b><Icon d={TAG} size={14} />Tag a teammate</b>
                <p className="mn-tag-hint">They can see this task, comment on it, and get an email and a notification.</p>
                <div className="mn-tag-people">{teammates.map((member) => {
                  const picked = (tagDrafts[task.id]?.ids || []).includes(member.id);
                  return <label key={member.id} className={picked ? "on" : ""}><input type="checkbox" checked={picked} onChange={() => setTagDrafts((drafts) => { const draft = drafts[task.id] || {}; const ids = draft.ids || []; return { ...drafts, [task.id]: { ...draft, ids: picked ? ids.filter((id) => id !== member.id) : [...ids, member.id] } }; })} /><i style={{ "--av": avatarColor(member.id) }}>{initials(member.name)}</i>{member.name}{(task.mentions || []).includes(member.id) && <small>tagged</small>}</label>;
                })}</div>
                <textarea rows="2" maxLength="1000" placeholder="Message (optional), e.g. Please review, I finished the design" value={tagDrafts[task.id]?.message || ""} onChange={(event) => setTagDrafts((drafts) => ({ ...drafts, [task.id]: { ...(drafts[task.id] || {}), message: event.target.value } }))} aria-label="Message for the tagged teammates" />
                <button type="button" className="btn" disabled={busy || !(tagDrafts[task.id]?.ids || []).length} onClick={() => tagTeammates(task)}>{busy ? "Tagging…" : "Tag and notify"}</button>
              </div>}
              {(canManageContent || assignedToMe(task) || taggedMe(task)) && <div className="mn-comments">
                {(task.comments || []).map((comment) => <p key={comment.id}><b>{comment.by}</b><small>{dateLabel(comment.createdAt.slice(0, 10))}</small><br />{comment.text}</p>)}
                <div><input maxLength="2000" placeholder="Write a comment…" value={commentDrafts[task.id] || ""} onChange={(event) => setCommentDrafts({ ...commentDrafts, [task.id]: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addComment(task); } }} /><button type="button" className="btn alt" disabled={busy || !(commentDrafts[task.id] || "").trim()} onClick={() => addComment(task)}>Comment</button></div>
              </div>}
            </article>;
            })}</div>}
          </section>;
          })}
        </div>}

        {tab === "transcript" && <div className="mn-pane">
          {!!recordingUrls.length && <section className="mn-block"><h3>Recording clips <small>{recordingUrls.length}</small></h3><div className="mn-audio">{recordingUrls.map((url, index) => <label key={url}>Clip {index + 1}<audio controls preload="metadata" src={url}>Recording playback is unavailable in this browser.</audio></label>)}</div></section>}
          <section className="mn-block"><h3>Transcript</h3><textarea disabled={!canManageContent} rows="14" maxLength="50000" value={selected.transcript || ""} onChange={(event) => setSelected({ ...selected, transcript: event.target.value })} placeholder="No transcript was saved with this note." /></section>
        </div>}

        {(editAccess || hasOwnEditable) && (canManageContent || JSON.stringify(selected) !== baselineRef.current) && <footer className="mn-save">
          <span>{JSON.stringify(selected) !== baselineRef.current ? "You have unsaved changes" : "All changes saved"}</span>
          <button className="btn" disabled={busy || JSON.stringify(selected) === baselineRef.current} onClick={save}>{busy ? "Saving…" : "Save changes"}</button>
        </footer>}
      </article>}
    </div>}
  </section>;
}
