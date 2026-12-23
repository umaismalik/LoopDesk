"use client";

import { useLayoutEffect, useCallback, useEffect, useRef, useState } from "react";
import MonthlyTaskReport from "./MonthlyTaskReport";
import MentionField, { MentionText } from "./MentionField";
import MemberPicker from "./MemberPicker";
import { isTaskAssignee, taskAssigneeIds, withAssignees } from "../lib/task-assignees";
import { xlsxBlob } from "../lib/xlsx";
import { TASK_FILE_ACCEPT, taskFileError, taskFileKind } from "../lib/limits";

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
// The card of an older week's tasks that were added without choosing a meeting.
const WAITING_TITLE = "Weekly tasks";
const SECTION_KEY = "rw-mn-section";
// The "No meeting" choice in "+ New task": the task goes on the week's Weekly tasks card.
const CARD_CHOICE = "weekly-card";
const EMPTY_QUICK ={ title: "", description: "", assigneeIds: [], dueDate: "", priority: "Medium", noteId: "" };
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

const Icon = ({ d, size = 16 }) => <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const CHEVRON = "M6 9l6 6 6-6";
const EDIT = "M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z";
const CONTEXT = "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2zM8 9h8M8 13h5";
const TAG = "M16 8a4 4 0 10-1.6 3.2M16 8v1.5a2.5 2.5 0 005 0V8a9 9 0 10-3.5 7.1";
const CLIP = "M21.4 11.1l-9.2 9.2a6 6 0 01-8.5-8.5l9.2-9.2a4 4 0 015.7 5.7l-9.2 9.2a2 2 0 01-2.8-2.8l8.5-8.5";
const COMMENT = "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z";
const TASK_STATUSES = ["Open", "In Progress", "Completed"];
const TASK_FILTERS = [["all", "All"], ["open", "Open"], ["progress", "In progress"], ["done", "Done"], ["late", "Overdue"], ["earlier", "From earlier"]];
// A task's status as a circle: empty when open, half filled in progress, a tick when completed.
const StatusIcon = ({ status }) => status === "Completed"
  ? <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="10" style={{ fill: "var(--ok)" }} /><path d="M7.5 12.5l3 3 6-6.5" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
  : status === "In Progress"
    ? <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" strokeWidth="2.2" style={{ stroke: "var(--pri)" }} /><path d="M12 5a7 7 0 010 14z" style={{ fill: "var(--pri)" }} /></svg>
    : <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" strokeWidth="2.2" style={{ stroke: "var(--mut-2)" }} /></svg>;
const fileSize = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`;
const toggled = (set, id) => { const next = new Set(set); if (next.has(id)) next.delete(id); else next.add(id); return next; };

const PLAY = "M8 5v14l11-7z";
const DOC = "M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M8 13h8M8 17h5";
// One attachment: a picture shows a preview, a video a play button, a document its name. Clicking opens it.
/**
 * A task title: wraps onto more lines as it gets longer and can be dragged taller (bottom-right corner).
 * Enter submits the form (or leaves the field); titles stay one paragraph.
 */
function TitleField({ value, onChange, className = "", ...rest }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + 2 + "px";
  }, [value]);
  return <textarea ref={ref} rows={1} {...rest} className={"mn-grow " + className} value={value}
    onChange={(event) => { event.target.value = event.target.value.replace(/\s*\n+\s*/g, " "); onChange(event); }}
    onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (event.currentTarget.form) event.currentTarget.form.requestSubmit(); else event.currentTarget.blur(); } }} />;
}

function FileTile({ file, kind, getUrl, onOpen }) {
  const [thumb, setThumb] = useState("");
  useEffect(() => {
    let active = true;
    if (kind === "image") getUrl(file).then((url) => { if (active) setThumb(url); }).catch(() => {});
    return () => { active = false; };
  }, [file.id, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  return <button type="button" className={"mn-tile " + kind} onClick={onOpen} title={kind === "document" ? "Open in a new tab" : "Open"}>
    <span className="mn-tile-media">
      {kind === "image" && (thumb ? <img src={thumb} alt="" loading="lazy" /> : <span className="mn-tile-wait" />)}
      {kind === "video" && <span className="mn-tile-play"><Icon d={PLAY} size={22} /></span>}
      {kind !== "image" && kind !== "video" && <Icon d={DOC} size={26} />}
    </span>
    <span className="mn-tile-name">{file.name}</span>
  </button>;
}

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
  const [taskAssignees, setTaskAssignees] = useState([]);
  const [taskDeadline, setTaskDeadline] = useState("");
  const [taskPriority, setTaskPriority] = useState("Medium");
  const [taskDescription, setTaskDescription] = useState("");
  // Tagging teammates on a task: who is picked and the message, per task.
  const [tagDrafts, setTagDrafts] = useState({});
  const [commentDrafts, setCommentDrafts] = useState({});
  // An upload in progress ({ taskId, name, pct }), the open picture / video, and view links already fetched.
  const [upload, setUpload] = useState(null);
  const [fileDragTask, setFileDragTask] = useState("");
  // Board drag and drop: the card being dragged, the column under it, and the card that just landed.
  const [dragCard, setDragCard] = useState("");
  const [dropStatus, setDropStatus] = useState("");
  const [droppedCard, setDroppedCard] = useState("");
  const [viewer, setViewer] = useState(null);
  const fileLinksRef = useRef({});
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
  // The add-a-task form in a meeting stays closed until "+ Add task" is pressed.
  const [addOpen, setAddOpen] = useState(false);
  const [highlightTask, setHighlightTask] = useState("");
  // A meeting's Tasks tab: whose tasks are shown, the status filter, a search, List or Board, and the task open in the side panel.
  const [taskMember, setTaskMember] = useState("all");
  const [taskFilter, setTaskFilter] = useState("all");
  const [taskQuery, setTaskQuery] = useState("");
  const [taskView, setTaskView] = useState("list");
  const [drawerKey, setDrawerKey] = useState("");
  const [drawerTab, setDrawerTab] = useState("details");
  // The Notes tab reads as text; Key points and each member's update open for editing on "Edit".
  const [editingKp, setEditingKp] = useState(false);
  const [editingCard, setEditingCard] = useState("");
  const [kpAll, setKpAll] = useState(false);
  // Tasks from earlier meetings still not completed when the open note's meeting was held.
  const [carried, setCarried] = useState([]);
  const [carriedVersion, setCarriedVersion] = useState(0);
  const [localTarget, setLocalTarget] = useState(null);
  // Where "Back" goes from an open note: the Tasks view when the note was opened from a task there.
  const [backTo, setBackTo] = useState("");
  const [monthlyOpen, setMonthlyOpen] = useState(false);
  // Two views: every task of the week / month in one list, or the meetings and their notes.
  const [section, setSection] = useState(() => { try { return localStorage.getItem(SECTION_KEY) === "meetings" ? "meetings" : "tasks"; } catch { return "tasks"; } });
  const [reload, setReload] = useState(0);
  // "+ New task": add a task straight away, no meeting needed.
  const [quickOpen, setQuickOpen] = useState(false);
  const [quick, setQuick] = useState(EMPTY_QUICK);
  const target = openTarget || localTarget;
  // The note as last loaded from the server; a live refresh only replaces the open note when the
  // user has not started editing it.
  const baselineRef = useRef("");
  // The open note as on screen now (handlers read it after awaiting the server).
  const selectedRef = useRef(null);
  selectedRef.current = selected;
  const openNote = (note) => {
    baselineRef.current = note ? JSON.stringify(note) : "";
    setSelected(note); setBackTo("");
    setOpenMembers(new Set()); setOpenGroups(new Set()); setTaskPanels({}); setHighlightTask(""); setAddOpen(false);
    setTaskMember("all"); setTaskFilter("all"); setTaskQuery(""); setDrawerKey("");
    setEditingKp(false); setEditingCard(""); setKpAll(false);
    // A team member starts on their own update and tasks; Admins and Collaborators on everyone.
    if (!canManageContent && me?.id) setTaskMember(me.id);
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
    if (!note) { setError("That task is no longer in Team Tasks, or it belongs to another project."); done(); return; }
    openNote(note);
    setSection("meetings");
    setTab(target.task === "-" ? "overview" : "tasks");
    const task = (note.tasks || []).find((item) => item.id === target.task);
    if (task) {
      setTaskMember("all"); setTaskFilter("all"); setDrawerKey("o:" + task.id);
      setHighlightTask(task.id);
      setTimeout(() => document.getElementById("mn-row-" + task.id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
    }
    done();
  }, [target, notes, notesLoading, loadedKey, month, period]); // eslint-disable-line react-hooks/exhaustive-deps

  const carriedFor = useRef("");
  useEffect(() => {
    let active = true;
    // Another meeting: start empty. The same meeting refreshing: keep what is shown until the new list arrives.
    if (carriedFor.current !== (selected?.id || "")) { setCarried([]); carriedFor.current = selected?.id || ""; }
    if (!selected?.id) return undefined;
    fetch(`/api/meeting-notes?carried=${encodeURIComponent(selected.id)}&date=${encodeURIComponent(selected.date)}&at=${encodeURIComponent(selected.createdAt || "")}&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } })
      .then((response) => response.ok ? response.json() : { tasks: [] })
      .then((result) => { if (active) setCarried(result.tasks || []); })
      .catch(() => {});
    return () => { active = false; };
  }, [selected?.id, selected?.date, selected?.createdAt, projectId, keyValue, refreshKey, carriedVersion]);
  const periodStart = period === "week" ? weekStart : `${month}-01`;
  const periodEnd = period === "week" ? addDays(weekStart, 6) : (() => { const [y, m] = month.split("-").map(Number); return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; })();
  const carriedPending = carried.filter((task) => task.status !== "Completed");
  const carriedByMember = (() => {
    const groups = new Map();
    carriedPending.forEach((task) => taskAssigneeIds(task).forEach((memberId) => groups.set(memberId, [...(groups.get(memberId) || []), task])));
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
  // A comment on a task from an earlier meeting is saved in that meeting, where the task lives.
  const addCarriedComment = async (task) => {
    const draftKey = task.origin.noteId + task.id;
    const text = (commentDrafts[draftKey] || "").trim();
    if (!text) return;
    setBusy(true); setError("");
    const result = await request({ action: "comment", noteId: task.origin.noteId, taskId: task.id, text });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add comment"); return; }
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item));
    setCommentDrafts((drafts) => ({ ...drafts, [draftKey]: "" }));
    setCarriedVersion((version) => version + 1);
  };
  // From the summary of earlier tasks: show that member's tasks in the Tasks tab.
  const showMemberTasks = (memberId) => {
    setTab("tasks"); setTaskMember(memberId); setTaskFilter("all");
  };
  // A task opened in the side panel starts on its Details tab.
  useEffect(() => { setDrawerTab("details"); }, [drawerKey]);
  // Escape closes the task side panel (unless a file is open on top of it).
  useEffect(() => {
    if (!drawerKey) return undefined;
    const onKey = (event) => { if (event.key === "Escape" && !document.querySelector(".mn-viewer")) setDrawerKey(""); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerKey]);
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
    setTaskMember("all"); setTaskFilter("all"); setDrawerKey("o:" + task.id);
    setHighlightTask(task.id); setBackTo("tasks");
    setTimeout(() => document.getElementById("mn-row-" + task.id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
  };
  // "+ New task" adds a task to one of the meetings on screen (the latest is chosen), or to the week's
  // "Weekly tasks" card ("No meeting"), where it stays until an Admin or Collaborator moves it into a meeting.
  const openQuick = () => { setQuick({ ...EMPTY_QUICK, assigneeIds: me?.id ? [me.id] : [], noteId: meetingNotes[0]?.id || CARD_CHOICE }); setQuickOpen(true); setError(""); setNotice(""); };
  const addQuickTask = async (event) => {
    event.preventDefault();
    if (!quick.title.trim()) return;
    if (!quick.noteId) { setError("Choose a meeting, or No meeting"); return; }
    setBusy(true); setError(""); setNotice("");
    const result = await request({
      action: "quick-task", date: quickDate, title: quick.title.trim(), description: quick.description.trim(), priority: quick.priority,
      dueDate: quick.dueDate ? new Date(`${quick.dueDate}T23:59:00`).toISOString() : "",
      assigneeIds: quick.assigneeIds || [],
      noteId: quick.noteId === CARD_CHOICE ? "" : quick.noteId,
    });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add the task"); return; }
    setQuickOpen(false);
    setReload((value) => value + 1); setCarriedVersion((value) => value + 1);
    const forOthers = taskAssigneeIds(result.task).some((id) => id !== me?.id);
    const added = forOthers ? `Task added for ${taskAssigneeIds(result.task).map((id) => id === me?.id ? "you" : memberOf(id)?.name || "a former member").join(", ")}` : "Task added";
    setNotice(result.task?.outsideMeeting ? `${added} to the week's Weekly tasks card.` : `${added}.`);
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
    applyNote(result.note);
    setNotice(result.taskEmailsFailed ? `Saved, but ${result.taskEmailsFailed} task assignment email(s) failed: ${result.emailErrors?.[0] || "check email settings"}` : `Note and tasks saved.${result.taskEmailsSent ? ` Assignment notification sent to ${result.taskEmailsSent} team member(s).` : ""}`);
  };

  // A team member edits the tasks assigned to them at any time, without approval (Admins and
  // Collaborators are told about every change); tasks they added for themselves they can also remove.
  const assignedToMe = (task) => isTaskAssignee(task, me?.id);
  const addedByMe = (task) => !!me?.id && task.createdBy === me.id;
  // A team member can edit a task they are on or that they added (also when it is for someone else).
  const ownTask = (task) => assignedToMe(task) || addedByMe(task);
  const taggedMe = (task) => !!me?.id && (task?.mentions || []).includes(me.id);
  // The server's copy of the open note after a change. The tab, the member chosen, the filters and the
  // open task panel stay as they are, and edits not saved yet are kept on top of the server's copy
  // (comments, files, tags and reminders always come from the server).
  const applyNote = (note) => {
    let base = null;
    try { base = JSON.parse(baselineRef.current || "null"); } catch {}
    const current = selectedRef.current;
    baselineRef.current = JSON.stringify(note);
    setNotes((items) => items.map((item) => item.id === note.id ? note : item));
    if (!current || !base || current.id !== note.id || base.id !== note.id || JSON.stringify(current) === JSON.stringify(base)) { setSelected(note); return; }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const SERVER_FIELDS = ["comments", "attachments", "mentions", "remindersSent"];
    const baseTasks = new Map((base.tasks || []).map((task) => [task.id, task]));
    const mineTasks = new Map((current.tasks || []).map((task) => [task.id, task]));
    const tasks = (note.tasks || [])
      .filter((task) => !(baseTasks.has(task.id) && !mineTasks.has(task.id)))
      .map((task) => {
        const mine = mineTasks.get(task.id), was = baseTasks.get(task.id);
        if (!mine || !was || same(mine, was)) return task;
        const merged = { ...task };
        Object.keys(mine).forEach((field) => { if (!SERVER_FIELDS.includes(field) && !same(mine[field], was[field])) merged[field] = mine[field]; });
        return merged;
      });
    (current.tasks || []).forEach((task) => { if (!baseTasks.has(task.id) && !tasks.some((item) => item.id === task.id)) tasks.push(task); });
    const fields = {};
    ["title", "summary", "transcript", "participantSummaries"].forEach((field) => { if (!same(current[field], base[field])) fields[field] = current[field]; });
    setSelected({ ...note, ...fields, tasks });
  };
  const saveOwnTasks = async () => {
    const before = JSON.parse(baselineRef.current || "{}").tasks || [];
    const changed = (selected.tasks || []).filter((task) => ownTask(task) && JSON.stringify(task) !== JSON.stringify(before.find((item) => item.id === task.id)));
    if (!changed.length) return;
    setBusy(true); setError(""); setNotice("");
    let result = null;
    for (const task of changed) {
      result = await request({ action: "own-task-edit", noteId: selected.id, taskId: task.id, title: task.title, description: task.description, priority: task.priority, status: task.status, dueDate: task.dueDate, assigneeIds: taskAssigneeIds(task) });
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
    const result = await request({ action: "own-task-add", noteId: selected.id, title: taskTitle.trim(), description: taskDescription.trim(), priority: taskPriority, dueDate: taskDeadline ? new Date(taskDeadline).toISOString() : "", assigneeIds: taskAssignees.length ? taskAssignees : [me.id] });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add your task"); return; }
    applyNote(result.note);
    const forOthers = taskAssignees.filter((id) => id !== me.id);
    setTaskTitle(""); setTaskDescription(""); setTaskAssignees([]); setTaskDeadline(""); setTaskPriority("Medium"); setTab("tasks"); setAddOpen(false);
    setNotice(forOthers.length ? `Task added for ${taskAssignees.map((id) => id === me.id ? "you" : memberOf(id)?.name || "a teammate").join(", ")}.` : "Task added.");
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
    applyNote(result.note);
    const what = tasks.length === 1 ? "Task" : `${tasks.length} tasks`;
    if (result.taskEmailsFailed) setError(`${what} saved, but assignment email failed: ${result.emailErrors?.[0] || "check email settings"}`);
    else setNotice(`${what} assigned${result.taskEmailsSent ? ` and emailed to ${result.taskEmailsSent} team member(s)` : ""}.`);
    return true;
  };
  const newTask = (title, assigneeIds, extra = {}) => withAssignees({ id: crypto.randomUUID(), title, description: "", dueDate: "", status: "Open", priority: "Medium", comments: [], ...extra }, assigneeIds);
  const addTask = async (event) => {
    event.preventDefault();
    if (!taskTitle.trim()) return;
    const saved = await createTasks([newTask(taskTitle.trim(), taskAssignees, { description: taskDescription.trim(), dueDate: taskDeadline ? new Date(taskDeadline).toISOString() : "", priority: taskPriority })]);
    if (saved) { setTaskTitle(""); setTaskDescription(""); setTaskAssignees([]); setTaskDeadline(""); setTaskPriority("Medium"); setAddOpen(false); }
  };
  // A member card's "Next tasks" lines that are not yet action items assigned to that member.
  const unassignedNextTasks = (card) => (card.tasks || []).map((line) => String(line).trim()).filter(Boolean)
    .filter((line) => !(selected?.tasks || []).some((task) => isTaskAssignee(task, card.memberId) && task.title.trim() === line));
  const assignNextTasks = (card) => createTasks(unassignedNextTasks(card).map((line) => newTask(line.slice(0, 300), [card.memberId], { priority: card.priority || "Medium", description: card.description || selected?.summary || "" })));
  const taskFormRef = useRef(null);

  const addComment = async (task) => {
    const text = (commentDrafts[task.id] || "").trim();
    if (!text || !selected) return;
    setBusy(true); setError("");
    const result = await request({ action: "comment", noteId: selected.id, taskId: task.id, text });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not add comment"); return; }
    applyNote(result.note);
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
  // Sends a file straight to storage with progress (files up to 400 MB never pass through the API).
  const putFile = (url, file) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.setRequestHeader("x-upsert", "false");
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) setUpload((current) => current && { ...current, pct: Math.round((event.loaded / event.total) * 100) }); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { resolve(""); return; }
      let message = "";
      try { const body = JSON.parse(xhr.responseText); message = body.message || body.error || ""; } catch {}
      resolve(xhr.status === 413 || /exceed|too large|maximum allowed size/i.test(message)
        ? `"${file.name}" is larger than storage currently allows. An admin needs to raise the upload limit to 400 MB in Supabase (Project Settings → Storage).`
        : `Could not upload "${file.name}"${message ? `: ${message}` : "."}`);
    };
    xhr.onerror = () => resolve(`Uploading "${file.name}" was interrupted. Check your connection and try again.`);
    xhr.send(file);
  });
  // Drag files from the computer onto a task's Files panel to attach them.
  const fileDropProps = (task) => {
    const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
    return {
      onDragOver: (event) => { if (!hasFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy"; if (fileDragTask !== task.id) setFileDragTask(task.id); },
      onDragLeave: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFileDragTask(""); },
      onDrop: (event) => { if (!hasFiles(event)) return; event.preventDefault(); setFileDragTask(""); setDrawerTab("files"); uploadTaskFiles(task, event.dataTransfer.files); },
    };
  };
  const uploadTaskFiles = async (task, fileList) => {
    const files = [...(fileList || [])];
    if (!selected || !files.length) return;
    setBusy(true); setError(""); setNotice("");
    let latest = null;
    for (const file of files) {
      const problem = taskFileError(file);
      if (problem) { setError(problem); break; }
      setUpload({ taskId: task.id, name: file.name, pct: 0 });
      const start = await request({ action: "task-file-start", noteId: selected.id, taskId: task.id, name: file.name, size: file.size, type: file.type });
      if (!start.ok) { setError(start.error || `Could not attach "${file.name}"`); break; }
      if (start.direct) {
        const failed = await putFile(start.uploadUrl, file);
        if (failed) { setError(failed); break; }
        const done = await request({ action: "task-file-done", noteId: selected.id, taskId: task.id, fileId: start.fileId, name: file.name, type: file.type });
        if (!done.ok) { setError(done.error || `Could not attach "${file.name}"`); break; }
        latest = done.note;
        continue;
      }
      // Local storage: the file goes through the API.
      const form = new FormData();
      form.append("noteId", selected.id); form.append("taskId", task.id); form.append("file", file);
      try {
        const response = await fetch("/api/meeting-task-file?project=" + encodeURIComponent(projectId), { method: "POST", headers: { "x-key": keyValue }, body: form });
        const result = await response.json().catch(() => ({ error: response.status === 413 ? `"${file.name}" is too large` : "Upload failed" }));
        if (!response.ok) { setError(result.error || `Could not attach "${file.name}"`); break; }
        latest = result.note;
      } catch { setError(`Could not attach "${file.name}"`); break; }
    }
    setUpload(null); setBusy(false);
    if (latest) { applyNote(latest); setNotice(files.length === 1 ? `"${files[0].name}" attached.` : "Files attached."); }
  };
  // A link the browser can show or play directly: a time-limited storage link, or (local storage) the file itself.
  const fileUrl = async (file) => {
    const cached = fileLinksRef.current[file.id];
    if (cached && Date.now() - cached.at < 45 * 60 * 1000) return cached.url;
    const base = `/api/meeting-task-file?note=${encodeURIComponent(selected.id)}&task=${encodeURIComponent((selected.tasks || []).find((task) => (task.attachments || []).some((item) => item.id === file.id))?.id || "")}&f=${encodeURIComponent(file.id)}&project=${encodeURIComponent(projectId)}`;
    const response = await fetch(base + "&link=1", { headers: { "x-key": keyValue } });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Could not open the file");
    let url = result.url;
    if (!url) {
      const blob = await fetch(base, { headers: { "x-key": keyValue } });
      if (!blob.ok) throw new Error("Could not open the file");
      url = URL.createObjectURL(await blob.blob());
    }
    fileLinksRef.current[file.id] = { url, at: Date.now() };
    return url;
  };
  // Pictures and videos open here; documents open in a new tab.
  const openFile = async (file) => {
    setError("");
    const kind = taskFileKind(file.name) || "document";
    if (kind === "document") {
      const tab = window.open("", "_blank");
      try {
        const url = await fileUrl(file);
        if (tab) { tab.opener = null; tab.location.href = url; } else window.open(url, "_blank", "noopener");
      } catch (openError) { tab?.close(); setError(openError.message); }
      return;
    }
    setViewer({ file, kind, url: "" });
    try {
      const url = await fileUrl(file);
      setViewer((current) => current?.file.id === file.id ? { ...current, url } : current);
    } catch (openError) { setViewer(null); setError(openError.message); }
  };
  const downloadTaskFile = async (file) => {
    try {
      const url = await fileUrl(file);
      const link = document.createElement("a");
      link.href = url.startsWith("blob:") ? url : `${url}${url.includes("?") ? "&" : "?"}download=${encodeURIComponent(file.name)}`;
      link.download = file.name; link.rel = "noopener"; link.click();
    } catch (downloadError) { setError(downloadError.message); }
  };
  useEffect(() => {
    if (!viewer) return undefined;
    const close = (event) => { if (event.key === "Escape") setViewer(null); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [viewer]);
  const removeTaskFile = async (task, file) => {
    if (!selected || !window.confirm(`Remove "${file.name}" from this task?`)) return;
    setBusy(true); setError("");
    const result = await request({ action: "task-file-remove", noteId: selected.id, taskId: task.id, fileId: file.id });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not remove the file"); return; }
    applyNote(result.note);
  };
  // "Move to meeting" on a Weekly tasks card (Admins and Collaborators): the chosen tasks go into one of
  // that week's meetings; the card goes away once it is empty.
  const [moveCard, setMoveCard] = useState(null);
  const cardWeekMeetings = (card) => notes.filter((note) => note.kind !== "task-list" && note.date >= card.date && note.date <= addDays(card.date, 6));
  const openMoveCard = () => {
    const targets = cardWeekMeetings(selected);
    setMoveCard({ targetId: targets[0]?.id || "", taskIds: (selected.tasks || []).map((task) => task.id) });
    setError(""); setNotice("");
  };
  const moveCardTasks = async (event) => {
    event.preventDefault();
    if (!selected || !moveCard?.targetId || !moveCard.taskIds.length) return;
    setBusy(true); setError("");
    const result = await request({ action: "move-card-tasks", noteId: selected.id, targetNoteId: moveCard.targetId, taskIds: moveCard.taskIds });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not move the tasks"); return; }
    setMoveCard(null);
    setNotes((items) => items.map((item) => item.id === result.note.id ? result.note : item.id === selected.id ? result.card : item).filter(Boolean));
    if (result.card) applyNote(result.card); else { setSelected(null); }
    setCarriedVersion((value) => value + 1);
    setNotice(`${result.moved} task${result.moved === 1 ? "" : "s"} moved into ${result.note.title}.${result.card ? "" : " The Weekly tasks card is now empty and has been removed."}`);
  };
  const deleteNote = async () => {
    const outside = (selected?.tasks || []).filter((task) => task.outsideMeeting).length;
    if (!selected || !canDelete || !window.confirm(`Delete this meeting note and its saved recording?${outside ? `\n\n${outside} task${outside === 1 ? "" : "s"} added outside the meeting will go back to the week's Weekly tasks card.` : ""}`)) return;
    setBusy(true); setError("");
    const result = await request({ action: "delete", noteId: selected.id });
    setBusy(false);
    if (!result.ok) { setError(result.error || "Could not delete note"); return; }
    setNotes((items) => items.filter((item) => item.id !== selected.id));
    setSelected(null); setRecordingUrls([]);
    if (result.movedBack) { setReload((value) => value + 1); setCarriedVersion((value) => value + 1); }
    setNotice(result.movedBack ? `Meeting note deleted. ${result.movedBack} task${result.movedBack === 1 ? "" : "s"} went back to the week's Weekly tasks card.` : "Meeting note deleted.");
  };
  const updateTaskStatus = async (task, status) => {
    if (!selected) return;
    const before = selected;
    // The card moves at once; it goes back if the server refuses.
    setSelected((current) => current && current.id === before.id ? { ...current, tasks: (current.tasks || []).map((item) => item.id === task.id ? { ...item, status } : item) } : current);
    setBusy(true); setError("");
    const result = await request({ action: "task-status", noteId: before.id, taskId: task.id, status });
    setBusy(false);
    if (!result.ok) { setSelected((current) => current && current.id === before.id ? { ...current, tasks: (current.tasks || []).map((item) => item.id === task.id ? { ...item, status: task.status || "Open" } : item) } : current); setError(result.error || "Could not update task status"); return; }
    // Keep the tab, view, filters and open panel as they are.
    // Only this task takes the server's copy, so other unsaved edits stay; the saved baseline follows it.
    const savedTask = (result.note.tasks || []).find((saved) => saved.id === task.id);
    if (savedTask) {
      try {
        const base = JSON.parse(baselineRef.current || "null");
        if (base && base.id === result.note.id) baselineRef.current = JSON.stringify({ ...base, tasks: (base.tasks || []).map((item) => item.id === task.id ? savedTask : item) });
      } catch {}
      setSelected((current) => current && current.id === result.note.id ? { ...current, tasks: (current.tasks || []).map((item) => item.id === task.id ? savedTask : item) } : current);
    }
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
      // Only tasks (from meetings or added directly), one row per assignee; no meeting notes or updates.
      const rows = reportNotes.flatMap((note) => (note.tasks || []).flatMap((task) => {
        const ids = taskAssigneeIds(task).filter((id) => !reportMember || id === reportMember);
        if (reportMember && !ids.length) return [];
        return (ids.length ? ids : [""]).map((memberId) => ({
          assignee: memberId ? memberOf(memberId)?.name || "Former member" : "Unassigned",
          createdAt: task.createdAt || note.date,
          values: [
            task.title,
            String(task.description || "").trim(),
            memberId ? memberOf(memberId)?.name || "Former member" : "Unassigned",
            task.priority || "Medium",
            task.status || "Open",
            task.createdAt || note.date,
            task.createdByName || memberOf(task.createdBy)?.name || "",
            task.dueDate || "",
            task.status === "Completed" ? task.completedAt || "" : "",
            note.kind === "task-list" ? "Added outside meeting" : task.outsideMeeting ? `${note.title} (added outside meeting)` : note.title,
          ],
        }));
      })).sort((a, b) => a.assignee.localeCompare(b.assignee) || String(a.createdAt).localeCompare(String(b.createdAt)));
      const periodLabel = reportPeriod === "month" ? monthTitle(month) : weekTitle(from);
      const who = reportMember ? memberOf(reportMember)?.name || "One member" : "All team members";
      const blob = xlsxBlob({
        name: "Team Tasks",
        title: `Team Tasks report · ${periodLabel}`,
        subtitle: `${who} · ${rows.length} task${rows.length === 1 ? "" : "s"} · generated ${new Date().toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`,
        columns: [
          { header: "Task", width: 42 },
          { header: "Description", width: 50 },
          { header: "Assigned to", width: 22 },
          { header: "Priority", width: 11 },
          { header: "Status", width: 13 },
          { header: "Created on", width: 14, type: "date" },
          { header: "Created by", width: 20 },
          { header: "Deadline", width: 18, type: "datetime" },
          { header: "Completed on", width: 16, type: "date" },
          { header: "Source", width: 28 },
        ],
        rows: rows.map((row) => row.values),
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = `team-tasks-${from}-to-${to}.xlsx`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(rows.length ? `Excel report downloaded with ${rows.length} task${rows.length === 1 ? "" : "s"}.` : "Excel report downloaded; there are no tasks in this period.");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not create report");
    }
  };
  const taskGroups = selected ? (() => {
    const groups = new Map();
    // A task for several members shows under each of them.
    (selected.tasks || []).forEach((task) => {
      const assigned = taskAssigneeIds(task).map((id) => members.find((item) => item.id === id)).filter(Boolean);
      (assigned.length ? assigned : [null]).forEach((member) => {
        const key = member?.id || "unassigned";
        if (!groups.has(key)) groups.set(key, { id: key, name: member?.name || "Unassigned", tasks: [] });
        groups.get(key).tasks.push(task);
      });
    });
    // Tasks from earlier meetings show as cards under their members, after this meeting's own tasks:
    // still open ones first, then the ones completed since this meeting was held. The task itself stays in its meeting.
    [...carriedPending, ...carried.filter((task) => task.status === "Completed")].forEach((task) => {
      taskAssigneeIds(task).forEach((id) => {
        const member = members.find((item) => item.id === id);
        const key = member?.id || id;
        if (!groups.has(key)) groups.set(key, { id: key, name: member?.name || "Former member", tasks: [] });
        groups.get(key).tasks.push({ ...task, carriedCard: true });
      });
    });
    return [...groups.values()];
  })() : [];
  const canEditMember = (memberId) => !!canManageContent || (editAccess && memberId === me?.id);
  const canEditTask = (task) => !!canManageContent || ownTask(task);
  const hasOwnEditable = !!selected?.tasks?.some(ownTask);
  // Active team members to assign, plus anyone already on the task who has since left (so they can be removed).
  const assignableMembers = (current = []) => members.filter((member) => (member.role !== "Client" && member.status === "active") || current.includes(member.id));
  const teammates = members.filter((member) => member.role !== "Client" && member.status === "active" && member.id !== me?.id);
  const mentionPeople = teammates.map((member) => ({ id: member.id, name: member.name, role: member.role }));
  const myAccessRequest = accessRequests.find((item) => item.memberId === me?.id && item.projectId === projectId && item.status === "pending");
  const pendingAccessRequests = accessRequests.filter((item) => item.status === "pending");

  const periodEndAt = `${periodEnd}T23:59:59.999`;
  const doneInPeriod = (task) => task.status === "Completed" && (!task.completedAt || new Date(task.completedAt).getTime() <= new Date(periodEndAt).getTime());
  const q = search.trim().toLowerCase();
  const meetingNotes = notes.filter((note) => note.kind !== "task-list");
  const isTaskList = selected?.kind === "task-list";
  // An older week's tasks added without choosing a meeting show as their own card, so they can be found.
  const listedNotes = notes.filter((note) => note.kind !== "task-list" || (note.tasks || []).length);
  const visibleNotes = q ? listedNotes.filter((note) => `${note.title} ${note.summary || ""} ${note.createdByName || ""} ${(note.tasks || []).map((task) => task.title).join(" ")}`.toLowerCase().includes(q)) : listedNotes;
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
  // "+ New task" goes into the week on screen, or in month view into this month (today) or the month's first day.
  const quickDate = period === "week" ? weekStart : month === currentMonth() ? ymd(new Date()) : `${month}-01`;
  const periodTitle = period === "week" ? weekTitle(weekStart) : monthTitle(month);

  // My tasks in the week or month on screen (from its meetings or added outside them): open first, then by due date.
  const myRows = notes.flatMap((note) => (note.tasks || []).filter(assignedToMe).map((task) => ({ key: note.id + task.id, task, noteId: note.id, date: note.date, source: note.kind === "task-list" ? "Added outside meeting" : task.outsideMeeting ? `${note.title} · added outside meeting` : note.title })))
    .sort((a, b) => (a.task.status === "Completed") - (b.task.status === "Completed") || (a.task.dueDate || "9999").localeCompare(b.task.dueDate || "9999"));
  const activeTeam = members.filter((member) => member.role !== "Client" && member.status === "active");

  // ---- A meeting's Tasks tab: rows, filters, board and the side panel ----
  const rowKey = (task) => task.carriedCard ? `c:${task.origin.noteId}:${task.id}` : `o:${task.id}`;
  const passTaskFilter = (task, filter) => filter === "all"
    || (filter === "open" && (task.status || "Open") === "Open")
    || (filter === "progress" && task.status === "In Progress")
    || (filter === "done" && task.status === "Completed")
    || (filter === "late" && isOverdue(task))
    || (filter === "earlier" && task.carriedCard && task.status !== "Completed");
  const taskQ = taskQuery.trim().toLowerCase();
  const matchesQuery = (task) => !taskQ || `${task.title} ${task.description || ""}`.toLowerCase().includes(taskQ);
  const uniqueCards = (list) => { const seen = new Set(); return list.filter((task) => { const key = rowKey(task); if (seen.has(key)) return false; seen.add(key); return true; }); };
  // Everyone in the open meeting, for the People list: whoever has tasks here or a member update; you first.
  const noteCards = isTaskList ? [] : selected?.participantSummaries || [];
  const navPeople = [...new Set([...taskGroups.map((group) => group.id), ...noteCards.map((card) => card.memberId)])]
    .map((id) => {
      const group = taskGroups.find((item) => item.id === id), card = noteCards.find((item) => item.memberId === id), tasks = group?.tasks || [];
      return { id, name: group?.name || memberOf(id)?.name || card?.name || "Former member", total: tasks.length, done: tasks.filter((task) => task.status === "Completed").length, late: tasks.filter(isOverdue).length };
    })
    .sort((a, b) => (b.id === me?.id) - (a.id === me?.id));
  const focus = navPeople.some((person) => person.id === taskMember) ? taskMember : "all";
  const memberScope = focus === "all" ? taskGroups : taskGroups.filter((group) => group.id === focus);
  const scopedCards = uniqueCards(memberScope.flatMap((group) => group.tasks)).filter(matchesQuery);
  const filterCount = (filter) => scopedCards.filter((task) => passTaskFilter(task, filter)).length;
  const summaryOf = (tasks) => {
    const done = tasks.filter((task) => task.status === "Completed").length, late = tasks.filter(isOverdue).length;
    const earlier = tasks.filter((task) => task.carriedCard && task.status !== "Completed").length;
    return `${tasks.length} task${tasks.length === 1 ? "" : "s"} · ${done} done${earlier ? ` · ${earlier} from earlier` : ""}${late ? ` · ${late} overdue` : ""}`;
  };
  const shownGroups = memberScope.map((group) => ({ ...group, summary: summaryOf(group.tasks), shown: group.tasks.filter((task) => matchesQuery(task) && passTaskFilter(task, taskFilter)) })).filter((group) => group.shown.length);
  const shownCount = taskView === "board" ? scopedCards.filter((task) => passTaskFilter(task, taskFilter)).length : shownGroups.length;
  const boardCards = scopedCards.filter((task) => passTaskFilter(task, taskFilter));
  const everyoneCards = uniqueCards(taskGroups.flatMap((group) => group.tasks));
  const taskPeople = [
    ...(navPeople.length > 1 ? [{ id: "all", name: "Everyone", total: everyoneCards.length, done: everyoneCards.filter((task) => task.status === "Completed").length, late: everyoneCards.filter(isOverdue).length }] : []),
    ...navPeople,
  ];
  const personOn = (id) => taskPeople.length === 1 || focus === id;
  const ownDone = selectedTasks.filter((task) => task.status === "Completed").length;
  const ownPct = selectedTasks.length ? Math.round((ownDone / selectedTasks.length) * 100) : 0;
  const earlierLabel = (task) => `${task.origin.waiting ? `Weekly tasks · ${weekTitle(task.origin.date)}` : `${task.origin.title} · ${dateLabel(task.origin.date)}`}${task.status !== "Completed" ? ` · ${task.pendingDays} day${task.pendingDays === 1 ? "" : "s"}` : ""}`;
  // A deadline in words: Today, Tomorrow, In 3 days, 2 days late (the date itself shows on hover).
  const shortDue = (value) => {
    if (!value) return "No deadline";
    const due = new Date(value);
    if (!Number.isFinite(due.getTime())) return "No deadline";
    const days = Math.round((new Date(due.getFullYear(), due.getMonth(), due.getDate()) - new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate())) / 86400000);
    if (days === 0) return due.getTime() < Date.now() ? "Due today" : "Today";
    if (days === 1) return "Tomorrow";
    if (days === -1) return "1 day late";
    if (days < 0) return `${-days} days late`;
    if (days < 7) return `In ${days} days`;
    return due.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  };
  const fullDue = (value) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "No deadline";
  // The status a click on a row's circle moves to, and whether this person may change it there.
  const setStatusTo = (task, next) => {
    if (!next || (task.status || "Open") === next) return;
    if (task.carriedCard) { if (ownTask(task)) updateCarriedStatus(task, next); return; }
    if (canManageContent || (editAccess && !ownTask(task))) setSelected((current) => ({ ...current, tasks: current.tasks.map((item) => item.id === task.id ? { ...item, status: next, completedAt: next === "Completed" ? item.completedAt || new Date().toISOString() : "" } : item) }));
    else updateTaskStatus(task, next);
  };
  const changeRowStatus = (task) => setStatusTo(task, { Open: "In Progress", "In Progress": "Completed", Completed: "Open" }[task.status || "Open"]);
  const canChangeRowStatus = (task) => task.carriedCard ? ownTask(task) : canEditTask(task);
  const renderTaskRow = (task) => {
    const key = rowKey(task), status = task.status || "Open", late = isOverdue(task), changeable = canChangeRowStatus(task);
    const icon = <StatusIcon status={status} />;
    return <div id={"mn-row-" + task.id} key={key} className={"mn-trow" + (drawerKey === key ? " on" : "") + (status === "Completed" ? " done" : "") + (highlightTask === task.id ? " highlight" : "")}>
      {changeable
        ? <button type="button" className="mn-trow-status" disabled={busy} onClick={() => changeRowStatus(task)} title={`${status} · click to change`} aria-label={`Status ${status}. Change status of ${task.title}`}>{icon}</button>
        : <span className="mn-trow-status" title={status} role="img" aria-label={`Status ${status}`}>{icon}</span>}
      <button type="button" className="mn-trow-main" onClick={() => setDrawerKey(key)} aria-label={`Open ${task.title}`}>
        <span className="mn-trow-text">
          <b>{task.title}</b>
          {task.carriedCard && status !== "Completed" && <small className="mn-tt-earlier">↺ {earlierLabel(task)}</small>}
          {task.carriedCard && status === "Completed" && <small>Completed since · from {task.origin.waiting ? "Weekly tasks" : task.origin.title}</small>}
          {!task.carriedCard && task.outsideMeeting && <small>Added outside the meeting</small>}
        </span>
        {(!!task.comments?.length || !!task.attachments?.length) && <span className="mn-trow-counts">
          {!!task.comments?.length && <span title="Comments"><Icon d={COMMENT} size={13} />{task.comments.length}</span>}
          {!!task.attachments?.length && <span title="Files"><Icon d={CLIP} size={13} />{task.attachments.length}</span>}
        </span>}
        <span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span>
        <span className={"mn-tt-due" + (late ? " bad" : status === "Completed" ? " ok" : "")} title={fullDue(task.dueDate)}>{status === "Completed" ? "Done" : shortDue(task.dueDate)}</span>
        <span className="mn-trow-go" aria-hidden="true"><Icon d="M9 6l6 6-6 6" size={15} /></span>
      </button>
    </div>;
  };
  // The task open in the side panel: this meeting's own task as currently edited, or one from an earlier meeting.
  const drawerTask = (() => {
    if (!selected || tab !== "tasks" || !drawerKey) return null;
    if (drawerKey.startsWith("o:")) return (selected.tasks || []).find((task) => task.id === drawerKey.slice(2)) || null;
    const found = carried.find((task) => `c:${task.origin.noteId}:${task.id}` === drawerKey);
    return found ? { ...found, carriedCard: true } : null;
  })();
  // "+ Add a task for …" under a member's tasks opens the add form with that member chosen.
  const addTaskFor = (memberId) => {
    setTaskAssignees([memberId]);
    setAddOpen(true);
    setTimeout(() => { taskFormRef.current?.scrollIntoView({ block: "center", behavior: "smooth" }); taskFormRef.current?.querySelector("input")?.focus(); }, 60);
  };
  // Key points as a list: one point per line; a line starting "Decision:", "Priority:", "Blocker:" or "Next:" gets its colour.
  const keyPointsOf = (text) => String(text || "").split("\n").map((line) => line.trim().replace(/^([-*•]|\d+[.)])\s+/, "")).filter(Boolean).map((line) => {
    const match = line.match(/^(decision|priority|blocker|next)\s*[:\-–]\s*(.+)$/i);
    return match ? { kind: match[1].toLowerCase(), label: match[1][0].toUpperCase() + match[1].slice(1).toLowerCase(), text: match[2] } : { kind: "", label: "", text: line };
  });
  const drawerTabsBar = (task, { files = false, comments = false, tag = false }) => {
    const tabs = [["details", "Details"]];
    if (files) tabs.push(["files", `Files${task.attachments?.length ? ` · ${task.attachments.length}` : ""}`]);
    if (comments) tabs.push(["comments", `Comments${task.comments?.length ? ` · ${task.comments.length}` : ""}`]);
    if (tag) tabs.push(["tag", "Tag"]);
    return <div className="mn-dtabs" role="tablist" aria-label="Task sections">{tabs.map(([id, label]) => <button type="button" role="tab" key={id} aria-selected={drawerTab === id} className={drawerTab === id ? "on" : ""} onClick={() => setDrawerTab(id)}>{label}</button>)}</div>;
  };
  const renderTaskCard = (task) => {
              if (task.carriedCard) {
                const draftKey = task.origin.noteId + task.id;
                return <article id={"mn-task-" + task.id} className={"mn-task carried st-" + String(task.status || "Open").replace(" ", "") + (isOverdue(task) ? " overdue" : "")} key={draftKey}>
                <div className="mn-task-main">
                <div className="mn-earlier-tag">{task.status === "Completed" ? "From an earlier meeting · completed since" : "From an earlier meeting"}</div>
                <div className="mn-task-top"><p className="mn-task-title">{task.title}</p></div>
                {drawerTabsBar(task, { comments: canManageContent || ownTask(task) || taggedMe(task) })}
                {drawerTab === "details" && task.description && <p className="mn-carried-desc"><MentionText text={task.description} people={members} /></p>}
                {drawerTab === "details" && <div className="mn-carried-from">
                  <span>{task.origin.waiting ? <>Added outside meetings · week of <b>{weekTitle(task.origin.date)}</b></> : <>{task.outsideMeeting ? "Added outside meeting, in" : "Assigned in"} <b>{task.origin.title}</b> · {dateLabel(task.origin.date)}</>}{task.status !== "Completed" ? ` · pending ${task.pendingDays} day${task.pendingDays === 1 ? "" : "s"}` : ""}{task.attachments?.length ? ` · ${task.attachments.length} file${task.attachments.length === 1 ? "" : "s"}` : ""}</span>
                  <button type="button" className="ic" onClick={() => openOriginal(task)}>Open in its meeting</button>
                </div>}
                {drawerTab === "comments" && (canManageContent || ownTask(task) || taggedMe(task)) && <div className="mn-comments">
                  {(task.comments || []).map((comment) => <p key={comment.id}><b>{comment.by}</b><small>{dateLabel(comment.createdAt.slice(0, 10))}</small><br /><MentionText text={comment.text} people={members} /></p>)}
                  <div><MentionField className="mn-comment-field" people={mentionPeople} maxLength="2000" placeholder="Write a comment… Type @ to mention someone" value={commentDrafts[draftKey] || ""} onChange={(event) => setCommentDrafts((drafts) => ({ ...drafts, [draftKey]: event.target.value }))} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCarriedComment(task); } }} /><button type="button" className="btn alt" disabled={busy || !(commentDrafts[draftKey] || "").trim()} onClick={() => addCarriedComment(task)}>Comment</button></div>
                </div>}
                </div>
                <aside className="mn-task-props" aria-label="Task properties">
                  <div className="mn-prop"><span>Status</span>{ownTask(task) ? <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label="Task status" disabled={busy} value={task.status} onChange={(event) => updateCarriedStatus(task, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select>                     : <span className={"pill st " + String(task.status || "Open").replace(" ", "")}>{task.status}</span>}</div>
                  <div className="mn-prop"><span>Deadline</span><b className={"mn-prop-due" + (isOverdue(task) ? " bad" : "")}>{isOverdue(task) ? "Overdue · " : ""}{dueLabel(task.dueDate)}</b></div>
                  <div className="mn-prop"><span>Priority</span><b><span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span></b></div>
                  <div className="mn-prop mn-prop-wide"><span>Assignees</span><div className="mn-prop-people">{taskAssigneeIds(task).map((id) => memberOf(id) && <span key={id} className="mn-assignee"><i style={{ "--av": avatarColor(id) }}>{initials(memberOf(id).name)}</i>{memberOf(id).name}</span>)}{!taskAssigneeIds(task).some((id) => memberOf(id)) && <em>Nobody</em>}</div></div>
                </aside>
              </article>;
              }
              const editable = canEditTask(task);
              const panel = drawerTab;
              const updateTask = (changes) => setSelected({ ...selected, tasks: selected.tasks.map((item) => item.id === task.id ? { ...item, ...changes } : item) });
              return <article id={"mn-task-" + task.id} className={"mn-task file-drop file-drop-area st-" + String(task.status || "Open").replace(" ", "") + (isOverdue(task) ? " overdue" : "") + (highlightTask === task.id ? " highlight" : "") + (fileDragTask === task.id ? " over" : "")} key={task.id} {...(editable && !busy ? fileDropProps(task) : {})}>
              <div className="mn-task-main">
              <div className="mn-task-top">
                {editable ? <TitleField className="mn-task-title" aria-label="Task title" maxLength="300" value={task.title} onChange={(event) => updateTask({ title: event.target.value })} /> : <p className="mn-task-title">{task.title}</p>}
              </div>
              {(task.outsideMeeting || task.createdBy || taggedMe(task) || !!task.mentions?.length) && <div className="mn-task-flags">
                {task.outsideMeeting && (() => {
                  const day = task.addedOn || String(task.createdAt || "").slice(0, 10);
                  const when = day ? new Date(`${day}T12:00:00`) : null;
                  const by = task.createdBy ? (addedByMe(task) ? "you" : task.createdByName || memberOf(task.createdBy)?.name || "a member") : "";
                  const full = `Added outside the meeting${when ? ` on ${dateLabel(day)}` : ""}${by ? ` by ${by}` : ""}`;
                  return <span className="mn-outside-tag" title={full} aria-label={full}>
                    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                    <span>Outside meeting</span>
                    {when && Number.isFinite(when.getTime()) && <small>{when.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</small>}
                  </span>;
                })()}
                {!task.outsideMeeting && task.createdBy && isTaskAssignee(task, task.createdBy) && <span className="mn-own-tag" title={task.createdAt ? `Added ${new Date(task.createdAt).toLocaleString()}` : ""}>
                  {addedByMe(task) ? "Added by you" : `Added by ${task.createdByName || memberOf(task.createdBy)?.name || "member"}`}
                </span>}
                {taggedMe(task) && !assignedToMe(task) && <span className="mn-tagged-me">You were tagged</span>}
                {!!task.mentions?.length && <span className="mn-mentions" title="Tagged on this task">@ {task.mentions.map((id) => id === me?.id ? "you" : memberOf(id)?.name || "former member").join(", ")}</span>}
              </div>}
              {drawerTabsBar(task, { files: editable || !!task.attachments?.length, comments: canManageContent || ownTask(task) || taggedMe(task), tag: editable && !!teammates.length })}
              {panel === "details" && (editable || task.description) && <div className="mn-task-panel">
                <b><Icon d={CONTEXT} size={14} />Description</b>
                {editable
                  ? <MentionField as="textarea" people={mentionPeople} rows="4" maxLength="2000" value={task.description || ""} onChange={(event) => updateTask({ description: event.target.value })} placeholder="Details of the task… Type @ to mention someone." aria-label="Task description" />
                  : <p><MentionText text={task.description} people={members} /></p>}
              </div>}
              {panel === "details" && !editable && !task.description && <p className="mn-files-empty">No description.</p>}
              {panel === "files" && <div className="mn-task-panel">
                <b><Icon d={CLIP} size={14} />Attachments</b>
                {!!task.attachments?.length && <ul className="mn-tiles">{task.attachments.map((file) => <li key={file.id}>
                  <FileTile file={file} kind={taskFileKind(file.name) || "document"} getUrl={fileUrl} onOpen={() => openFile(file)} />
                  <small>{fileSize(file.size)} · {file.by}</small>
                  {(canManageContent || file.byId === me?.id) && <button type="button" className="mn-tile-remove" disabled={busy} onClick={() => removeTaskFile(task, file)} aria-label={`Remove ${file.name}`} title="Remove">×</button>}
                </li>)}</ul>}
                {!task.attachments?.length && <p className="mn-files-empty">No files yet.</p>}
                {upload?.taskId === task.id && <div className="mn-upload" role="status"><span>Uploading {upload.name}… {upload.pct}%</span><i><b style={{ width: `${upload.pct}%` }} /></i></div>}
                {editable && <label className="mn-attach"><input type="file" multiple accept={TASK_FILE_ACCEPT} disabled={busy} onChange={(event) => { uploadTaskFiles(task, event.target.files); event.target.value = ""; }} /><span>{upload ? "Uploading…" : "Attach files"}</span><small>Click, or drag files anywhere on this task · images, videos, documents and ZIP, up to 400 MB each</small></label>}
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
              {panel === "comments" && (canManageContent || ownTask(task) || taggedMe(task)) && <div className="mn-comments">
                {!task.comments?.length && <p className="mn-files-empty">No comments yet.</p>}
                {(task.comments || []).map((comment) => <p key={comment.id}><b>{comment.by}</b><small>{dateLabel(comment.createdAt.slice(0, 10))}</small><br /><MentionText text={comment.text} people={members} /></p>)}
                <div><MentionField className="mn-comment-field" people={mentionPeople} maxLength="2000" placeholder="Write a comment… Type @ to mention someone" value={commentDrafts[task.id] || ""} onChange={(event) => setCommentDrafts((drafts) => ({ ...drafts, [task.id]: event.target.value }))} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addComment(task); } }} /><button type="button" className="btn alt" disabled={busy || !(commentDrafts[task.id] || "").trim()} onClick={() => addComment(task)}>Comment</button></div>
              </div>}
              </div>
              <aside className="mn-task-props" aria-label="Task properties">
                <div className="mn-prop"><span>Status</span>{canEditTask(task) ? <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label="Task status" disabled={busy} value={task.status} onChange={(event) => setStatusTo(task, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select> : <span className={"pill st " + String(task.status || "Open").replace(" ", "")}>{task.status}</span>}</div>
                <div className="mn-prop mn-prop-wide"><span>Assignees</span>{editable ? <MemberPicker label="Assignees" value={taskAssigneeIds(task)} members={assignableMembers(taskAssigneeIds(task))} onChange={(ids) => { if (canManageContent || ids.length) updateTask(withAssignees({}, ids)); }} /> : <div className="mn-prop-people">{taskAssigneeIds(task).map((id) => memberOf(id) && <span key={id} className="mn-assignee"><i style={{ "--av": avatarColor(id) }}>{initials(memberOf(id).name)}</i>{memberOf(id).name}</span>)}{!taskAssigneeIds(task).some((id) => memberOf(id)) && <em>Nobody</em>}</div>}</div>
                <div className="mn-prop"><span>Priority</span>{editable ? <select value={task.priority || "Medium"} onChange={(event) => updateTask({ priority: event.target.value })}><option>High</option><option>Medium</option><option>Low</option></select> : <b><span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span></b>}</div>
                <div className="mn-prop"><span>Deadline</span>{editable ? <input type="datetime-local" value={localDateTime(task.dueDate)} onChange={(event) => updateTask({ dueDate: event.target.value ? new Date(event.target.value).toISOString() : "" })} /> : null}{(!editable || isOverdue(task)) && <b className={"mn-prop-due" + (isOverdue(task) ? " bad" : "")}>{isOverdue(task) ? "Overdue · " : ""}{dueLabel(task.dueDate)}</b>}</div>
                {(canManageContent || addedByMe(task) || task.createdBy) && <div className="mn-prop mn-prop-wide mn-prop-actions">
                  {task.createdBy && <small className="mn-prop-created">Created{task.createdAt ? ` ${dateLabel(String(task.createdAt).slice(0, 10))}` : ""} by {addedByMe(task) ? "you" : task.createdByName || memberOf(task.createdBy)?.name || "a member"}</small>}
                  {canManageContent && <button type="button" className="ic dl" onClick={() => setSelected({ ...selected, tasks: selected.tasks.filter((item) => item.id !== task.id) })}>Remove task</button>}
                  {!canManageContent && addedByMe(task) && <button type="button" className="ic dl" disabled={busy} onClick={() => removeOwnTask(task)}>Remove task</button>}
                </div>}
              </aside>
            </article>;
  };

  return <section className={"mn" + (section === "meetings" && drawerTask ? " has-drawer" : "")}>
    <header className="mn-top">
      <div className="seg mn-views" role="tablist" aria-label="Team Tasks view">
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
      {section === "tasks" && <button type="button" className="btn mn-new" onClick={openQuick}>+ New task</button>}
    </header>

    {section === "meetings" && <div className="mn-bar">
      <div className="mn-search">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input type="search" placeholder="Search…" value={search} onChange={(event) => setSearch(event.target.value)} aria-label={section === "tasks" ? "Search tasks" : "Search meeting notes"} />
      </div>
      <button type="button" className={"btn alt" + (reportOpen ? " on" : "")} aria-expanded={reportOpen} onClick={() => setReportOpen((open) => !open)}>Reports</button>
    </div>}
    {section === "meetings" && reportOpen && <div className="meeting-report-toolbar mn-report">
      <label>Period<select value={reportPeriod} onChange={(event) => setReportPeriod(event.target.value)}><option value="month">Month ({monthTitle(month)})</option><option value="week">Week</option></select></label>
      {reportPeriod === "week" && <label>Week of<input type="date" value={reportWeek} onChange={(event) => setReportWeek(event.target.value)} /></label>}
      <label>Team member<select value={reportMember} onChange={(event) => setReportMember(event.target.value)}><option value="">Everyone</option>{activeTeam.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      <button type="button" className="btn" onClick={exportReport}>Download Excel report</button>
      <button type="button" className={"btn alt" + (monthlyOpen ? " on" : "")} aria-expanded={monthlyOpen} onClick={() => setMonthlyOpen((value) => !value)}>{monthlyOpen ? "Hide monthly report" : "Monthly report"}</button>
    </div>}
    {section === "meetings" && reportOpen && monthlyOpen && <MonthlyTaskReport projectId={projectId} keyValue={keyValue} month={month} refreshKey={`${refreshKey}-${carriedVersion}-${notes.length}`} title={`Task report · ${monthTitle(month)}`} />}

    {error && <div className="meeting-alert" role="alert">{error}</div>}
    {notice && <div className="meeting-success" role="status">{notice}</div>}
    {canDelete && !!pendingAccessRequests.length && <section className="meeting-access-requests"><h3>Edit requests</h3>{pendingAccessRequests.map((item) => <article key={item.id}><div><b>{item.memberName}</b><span>{new Date(item.requestedAt).toLocaleString()}</span></div><div><button type="button" className="btn" disabled={busy} onClick={() => reviewEditAccess(item.id, "approve")}>Approve 1 hour</button><button type="button" className="btn alt" disabled={busy} onClick={() => reviewEditAccess(item.id, "deny")}>Deny</button></div></article>)}</section>}

    {quickOpen && <div className="ov" onClick={() => !busy && setQuickOpen(false)}>
      <form className="modal project-modal mn-quick" onClick={(event) => event.stopPropagation()} onSubmit={addQuickTask} aria-label="New task">
        <h2>New task <small className="mn-quick-week">{period === "week" ? weekTitle(weekStart) : monthTitle(month)}</small></h2>
        <label>Task<TitleField autoFocus required maxLength="300" value={quick.title} onChange={(event) => setQuick({ ...quick, title: event.target.value })} placeholder="What needs to be done?" /></label>
        {<label>For<MemberPicker label="For" emptyLabel={canManageContent ? "Nobody yet" : "Me"} value={quick.assigneeIds || []} members={activeTeam.map((member) => member.id === me?.id ? { ...member, name: `${member.name} (me)` } : member)} onChange={(ids) => setQuick({ ...quick, assigneeIds: ids })} /></label>}
<label>Meeting<select required value={quick.noteId} onChange={(event) => setQuick({ ...quick, noteId: event.target.value })}>
          {meetingNotes.map((note) => <option key={note.id} value={note.id}>{new Date(`${note.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} · {note.title}</option>)}
          <option value={CARD_CHOICE}>No meeting · Weekly tasks card</option>
        </select></label>
        {quick.noteId === CARD_CHOICE && <p className="mn-quick-info">{meetingNotes.length ? "" : period === "week" ? "This week has no meeting yet. " : "This month has no meeting yet. "}The task goes on {period === "week" ? "this week's" : `the week of ${weekTitle(mondayOf(quickDate))}'s`} <b>Weekly tasks</b> card. An admin or collaborator can move it into a meeting later.</p>}
        <label>Description <small>(optional)</small><MentionField as="textarea" people={mentionPeople} rows="3" maxLength="2000" value={quick.description} onChange={(event) => setQuick((current) => ({ ...current, description: event.target.value }))} placeholder="Details, links, what done looks like… Type @ to mention someone." /></label>
        <div className="mn-quick-row">
          <label>Due date<input type="date" value={quick.dueDate} onChange={(event) => setQuick({ ...quick, dueDate: event.target.value })} /></label>
          <label>Priority<select value={quick.priority} onChange={(event) => setQuick({ ...quick, priority: event.target.value })}><option>High</option><option>Medium</option><option>Low</option></select></label>
        </div>
        <div className="acts end"><button type="button" className="btn alt" disabled={busy} onClick={() => setQuickOpen(false)}>Cancel</button><button className="btn" disabled={busy || !quick.title.trim() || !quick.noteId}>{busy ? "Adding…" : "Add task"}</button></div>
      </form>
    </div>}

    {moveCard && selected?.kind === "task-list" && <div className="ov" onClick={() => !busy && setMoveCard(null)}>
      <form className="modal project-modal mn-quick mn-move" onClick={(event) => event.stopPropagation()} onSubmit={moveCardTasks} aria-label="Move to meeting">
        <h2>Move to meeting <small className="mn-quick-week">{weekTitle(selected.date)}</small></h2>
        <label>Meeting<select required value={moveCard.targetId} onChange={(event) => setMoveCard({ ...moveCard, targetId: event.target.value })}>
          {cardWeekMeetings(selected).map((note) => <option key={note.id} value={note.id}>{new Date(`${note.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} · {note.title}</option>)}
        </select></label>
        <fieldset className="mn-move-tasks">
          <legend>Tasks <button type="button" className="mn-move-all" onClick={() => setMoveCard({ ...moveCard, taskIds: moveCard.taskIds.length === selectedTasks.length ? [] : selectedTasks.map((task) => task.id) })}>{moveCard.taskIds.length === selectedTasks.length ? "Select none" : "Select all"}</button></legend>
          {selectedTasks.map((task) => <label key={task.id} className="mn-move-task">
            <input type="checkbox" checked={moveCard.taskIds.includes(task.id)} onChange={(event) => setMoveCard({ ...moveCard, taskIds: event.target.checked ? [...moveCard.taskIds, task.id] : moveCard.taskIds.filter((id) => id !== task.id) })} />
            <span><b>{task.title}</b><small>{taskAssigneeIds(task).map((id) => memberOf(id)?.name || "A former member").join(", ") || "Nobody yet"}</small></span>
          </label>)}
        </fieldset>
        <p className="mn-quick-info">Comments, files, status and deadlines move with each task. Tasks you leave unticked stay on the card.</p>
        <div className="acts end"><button type="button" className="btn alt" disabled={busy} onClick={() => setMoveCard(null)}>Cancel</button><button className="btn" disabled={busy || !moveCard.targetId || !moveCard.taskIds.length}>{busy ? "Moving…" : `Move ${moveCard.taskIds.length} task${moveCard.taskIds.length === 1 ? "" : "s"}`}</button></div>
      </form>
    </div>}

    {section === "tasks" && <section className="mn-tasklist panel">
      {notesLoading && !myRows.length && <div className="mn-skeleton"><span /><span /></div>}
      {!notesLoading && !myRows.length && <div className="mn-empty-list">
        <b>{period === "week" ? "No tasks this week" : "No tasks this month"}</b>
        <button type="button" className="btn alt" onClick={openQuick}>+ New task</button>
      </div>}
      {!!myRows.length && <ul className="mn-rows">{myRows.map((row) => {
        const { task } = row, done = task.status === "Completed", late = !done && isOverdue(task);
        return <li key={row.key} className={"mn-row" + (done ? " done" : "") + (late ? " late" : "")}>
          <select className={"mn-status st " + String(task.status || "Open").replace(" ", "")} aria-label={`Status of ${task.title}`} disabled={busy} value={task.status || "Open"} onChange={(event) => setRowStatus(row, event.target.value)}><option>Open</option><option>In Progress</option><option>Completed</option></select>
          <button type="button" className="mn-row-main" onClick={() => openTask(row)} title="Open task">
            <b>{task.title}</b>
            {(task.dueDate || row.source) && <small>
              {task.dueDate && <span className={late ? "bad" : ""}>{late ? "Overdue · " : "Due "}{dueLabel(task.dueDate)}</span>}
              {task.dueDate && row.source && " · "}{row.source}
            </small>}
          </button>
        </li>;
      })}</ul>}
      {(notesOffset > 0 || notesHasMore) && <div className="tools"><button type="button" className="btn alt" disabled={!notesOffset || notesLoading} onClick={() => setNotesOffset(Math.max(0, notesOffset - 50))}>Previous</button><button type="button" className="btn alt" disabled={!notesHasMore || notesLoading} onClick={() => setNotesOffset(notesOffset + 50)}>{notesLoading ? "Loading…" : "Next"}</button></div>}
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
          const waiting = note.kind === "task-list";
          return <button type="button" key={note.id} style={{ animationDelay: `${Math.min(index, 10) * 35}ms` }} className={"mn-card" + (waiting ? " waiting" : "") + (selected?.id === note.id ? " selected" : "")} onClick={() => { openNote(note); setTab(waiting ? "tasks" : "overview"); setNotice(""); }}>
            <span className="mn-date"><b>{Number.isFinite(date.getTime()) ? date.getDate() : "–"}</b><small>{Number.isFinite(date.getTime()) ? date.toLocaleDateString("en-GB", { month: "short" }) : ""}</small></span>
            <span className="mn-card-body">
              <b>{waiting ? WAITING_TITLE : note.title}</b>
              <small>{waiting ? `Week of ${weekTitle(note.date)} · added outside meetings` : note.createdByName ? `by ${note.createdByName}` : dateLabel(note.date)}{(note.audioFiles?.length || note.audioFile) ? " · 🎙 recording" : ""}</small>
              {tasks.length > 0 ? <span className="mn-progress" aria-label={`${done} of ${tasks.length} action items completed`}><i style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} /></span> : null}
              <span className="mn-card-chips"><em>{tasks.length} action item{tasks.length === 1 ? "" : "s"}</em>{tasks.length > 0 && <em className="ok">{done} done</em>}{overdue > 0 && <em className="bad">{overdue} overdue</em>}</span>
            </span>
          </button>;
        })}
        {(notesOffset > 0 || notesHasMore) && <div className="tools"><button type="button" className="btn alt" disabled={!notesOffset || notesLoading} onClick={() => setNotesOffset(Math.max(0, notesOffset - 50))}>Previous</button><button type="button" className="btn alt" disabled={!notesHasMore || notesLoading} onClick={() => setNotesOffset(notesOffset + 50)}>{notesLoading ? "Loading…" : "Next"}</button></div>}
        {selected && (tab === "tasks" || tab === "overview") && !!taskPeople.length && <section className="mn-people" aria-label="People">
          <h3>{taskPeople.length === 1 ? "You in this meeting" : "People"}</h3>
          {taskPeople.map((person) => <button type="button" key={person.id} className={"mn-person" + (personOn(person.id) ? " on" : "")} title={person.name} aria-pressed={personOn(person.id)} onClick={() => setTaskMember(person.id)}>
            <i style={{ "--av": person.id === "all" ? "#0f172a" : avatarColor(person.id) }}>{person.id === "all" ? "All" : person.id === "unassigned" ? "?" : initials(person.name)}</i>
            <span className="mn-person-main">
              <span className="mn-person-name"><b>{person.name}</b>{person.late > 0 && <em>{person.late} late</em>}</span>
              <span className="mn-person-bar"><i style={{ width: `${person.total ? Math.round((person.done / person.total) * 100) : 0}%` }} /></span>
            </span>
            <small>{person.done}/{person.total}</small>
          </button>)}
        </section>}
        {selected && tab === "tasks" && (() => {
          const soon = scopedCards.filter((task) => task.status !== "Completed" && task.dueDate).sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate))).slice(0, 5);
          return !!soon.length && <section className="mn-people mn-soon" aria-label="Due soon">
            <h3>Due soon</h3>
            {soon.map((task) => <button type="button" key={rowKey(task)} className={"mn-soon-item" + (drawerKey === rowKey(task) ? " on" : "")} onClick={() => setDrawerKey(rowKey(task))}>
              <StatusIcon status={task.status || "Open"} />
              <span><b>{task.title}</b><small className={isOverdue(task) ? "bad" : ""} title={fullDue(task.dueDate)}>{shortDue(task.dueDate)}</small></span>
            </button>)}
          </section>;
        })()}
        {selected && tab === "overview" && !isTaskList && <section className="mn-people mn-side-glance" aria-label="This meeting at a glance">
          <h3>At a glance</h3>
          <div className="mn-tt-progress big" style={{ "--pct": `${ownPct * 3.6}deg` }}>
            <span className="mn-tt-ring" aria-hidden="true"><b>{ownPct}%</b></span>
            <span><b>{ownDone} of {selectedTasks.length} done</b><small>tasks from this meeting</small></span>
          </div>
          <div className="mn-glance">
            {[["open", "Open"], ["progress", "In progress"], ["late", "Overdue"], ["earlier", "From earlier"]].map(([id, label]) => <button type="button" key={id} className={id === "late" ? "bad" : id === "earlier" ? "warn" : ""} onClick={() => { setTab("tasks"); setTaskFilter(id); }}><small>{label}</small><b>{everyoneCards.filter((task) => passTaskFilter(task, id)).length}</b></button>)}
          </div>
          {(!!recordingUrls.length || !!selected.transcript) && <button type="button" className="mn-nlink" onClick={() => setTab("transcript")}>{recordingUrls.length ? `Recording · ${recordingUrls.length} clip${recordingUrls.length === 1 ? "" : "s"} ›` : "Transcript ›"}</button>}
        </section>}
      </div>

      {!selected ? <div className="mn-placeholder">
        <span className="mn-placeholder-icon"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M8 13h8M8 17h5" /></svg></span>
        <b>Pick a meeting</b>
      </div> : <article className="mn-detail" key={selected.id}>
        <header className="mn-detail-head">
          <button type="button" className="mn-back" onClick={() => backTo === "tasks" ? showSection("tasks") : openNote(null)}>‹ Back</button>
          <input className="mn-title" disabled={!canManageContent || isTaskList} maxLength="160" value={isTaskList ? WAITING_TITLE : selected.title} onChange={(event) => setSelected({ ...selected, title: event.target.value })} aria-label="Note title" />
          <div className="mn-detail-meta">
            <span>📅 {dateLabel(selected.date)}</span>
            {selected.createdByName && <span className="mn-by"><i style={{ "--av": avatarColor(selected.createdBy || selected.createdByName) }}>{initials(selected.createdByName)}</i>{selected.createdByName}</span>}
            {!isTaskList && !!selected.participantSummaries?.length && <span className="mn-faces" aria-label={`${selected.participantSummaries.length} member${selected.participantSummaries.length === 1 ? "" : "s"} in this meeting`}>
              {selected.participantSummaries.slice(0, 5).map((card) => <i key={card.memberId} style={{ "--av": avatarColor(card.memberId) }} title={card.name}>{initials(card.name)}</i>)}
              {selected.participantSummaries.length > 5 && <i className="more">+{selected.participantSummaries.length - 5}</i>}
            </span>}
            {selectedTasks.length > 0 && <span className="mn-ring" style={{ "--pct": `${Math.round((selectedDone / selectedTasks.length) * 100)}%` }}><i />{selectedDone}/{selectedTasks.length} done</span>}
            {canDelete && !isTaskList && <button type="button" className="ic dl" disabled={busy} onClick={deleteNote}>Delete</button>}
            {canManageContent && isTaskList && !!selectedTasks.length && (() => {
              const none = !cardWeekMeetings(selected).length;
              return <button type="button" className="btn alt mn-move-card" disabled={busy || none} title={none ? "This week has no meeting yet" : "Move tasks from this card into a meeting of this week"} onClick={openMoveCard}>Move to meeting</button>;
            })()}
          </div>
          {!isTaskList && <nav className="mn-tabs" role="tablist">
            {[["overview", "Notes"], ["tasks", `Tasks${selectedTasks.length ? ` · ${selectedTasks.length}` : ""}`], ["transcript", recordingUrls.length ? "Recording" : "Transcript"]].map(([id, label]) =>
              <button type="button" role="tab" key={id} aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>)}
          </nav>}
        </header>

        {tab === "tasks" && !addOpen && <button type="button" className="btn mn-add-open" onClick={() => { setTaskAssignees(canManageContent ? [] : [me.id]); setAddOpen(true); }}>+ Add task</button>}
        {tab === "tasks" && addOpen && <form className={"mn-add-task mn-add-form" + (canManageContent ? "" : " own")} ref={taskFormRef} onSubmit={canManageContent ? addTask : addOwnTask} aria-label="Add a task">
          <div className="mn-add-head"><b>New task</b><button type="button" className="mn-add-close" onClick={() => setAddOpen(false)} aria-label="Close">×</button></div>
          <label className="mn-add-full">Title<TitleField autoFocus required maxLength="300" placeholder={canManageContent ? "What needs to be done?" : "What will you work on?"} value={taskTitle} onChange={(event) => setTaskTitle(event.target.value)} /></label>
          <label className="mn-add-full">Description <small>(optional)</small><MentionField as="textarea" people={mentionPeople} rows="3" maxLength="2000" placeholder="Details, links… Type @ to mention someone" value={taskDescription} onChange={(event) => setTaskDescription(event.target.value)} /></label>
          <label>Assign to<MemberPicker label="Assign to" value={taskAssignees} members={assignableMembers(taskAssignees)} onChange={setTaskAssignees} /></label>
          <label>Priority<select value={taskPriority} onChange={(event) => setTaskPriority(event.target.value)}><option>High</option><option>Medium</option><option>Low</option></select></label>
          <label>Deadline <small>(optional)</small><input type="datetime-local" value={taskDeadline} onChange={(event) => setTaskDeadline(event.target.value)} /></label>
          <div className="mn-add-actions"><button type="button" className="btn alt" disabled={busy} onClick={() => setAddOpen(false)}>Cancel</button><button className="btn" disabled={busy || !taskTitle.trim()}>{busy ? "Saving…" : "Add task"}</button></div>
        </form>}

        {canManageContent && !!carriedPending.length && (tab === "overview" || tab === "tasks") && (() => {
          const overdueCount = carriedPending.filter(isOverdue).length;
          const shown = carriedByMember.slice(0, 4);
          return <details className="mn-earlier">
          <summary>
            <span className="mn-earlier-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg></span>
            <span className="mn-earlier-text"><b>{carriedPending.length} task{carriedPending.length === 1 ? "" : "s"} pending</b><small>from earlier meetings</small></span>
            {overdueCount > 0 && <em className="mn-earlier-late">{overdueCount} overdue</em>}
            <span className="mn-earlier-faces" aria-label={`${carriedByMember.length} member${carriedByMember.length === 1 ? "" : "s"}`}>
              {shown.map(({ memberId }) => <i key={memberId} style={{ "--av": avatarColor(memberId) }} title={memberOf(memberId)?.name || "Former member"}>{initials(memberOf(memberId)?.name || "?")}</i>)}
              {carriedByMember.length > shown.length && <i className="more">+{carriedByMember.length - shown.length}</i>}
            </span>
            <span className="mn-chevron"><Icon d={CHEVRON} /></span>
          </summary>
          <div className="mn-earlier-body">
            {carriedByMember.map(({ memberId, tasks }) => {
              const late = tasks.filter(isOverdue).length;
              return <button type="button" key={memberId} className={"mn-earlier-chip" + (late ? " late" : "")} onClick={() => showMemberTasks(memberId)} title={late ? `${late} overdue` : "See tasks"}>
                <i style={{ "--av": avatarColor(memberId) }}>{initials(memberOf(memberId)?.name || "?")}</i>
                <span>{memberOf(memberId)?.name || "Former member"}</span>
                <b>{tasks.length}</b>
              </button>;
            })}
          </div>
        </details>;
        })()}

        {tab === "overview" && (() => {
          const points = keyPointsOf(selected.summary);
          const tagged = ["decision", "priority", "blocker", "next"].map((kind) => ({ kind, items: points.filter((point) => point.kind === kind) })).filter((group) => group.items.length);
          const plain = points.filter((point) => !point.kind);
          const LIMIT = 8;
          const plainLimit = Math.max(4, LIMIT - tagged.reduce((sum, group) => sum + group.items.length, 0));
          const plainShown = kpAll ? plain : plain.slice(0, plainLimit);
          const canToggle = plain.length > plainLimit;
          const cards = selected.participantSummaries || [];
          const focusCards = focus === "all" ? cards : cards.filter((card) => card.memberId === focus);
          const looseMembers = cards.filter((card) => unassignedNextTasks(card).length).length;
          const compact = focus === "all" && cards.length > 1;
          const renderCard = (card) => {
            const editing = editingCard === card.memberId;
            const updates = (card.points || []).map((line) => String(line).trim()).filter(Boolean);
            const next = (card.tasks || []).map((line) => String(line).trim()).filter(Boolean);
            const loose = unassignedNextTasks(card);
            const before = carriedPending.filter((task) => isTaskAssignee(task, card.memberId)).length;
            const first = card.name.split(" ")[0];
            const updateCard = (changes) => setSelected({ ...selected, participantSummaries: selected.participantSummaries.map((item) => item.memberId === card.memberId ? { ...item, ...changes } : item) });
            return <article className={"mn-mcard wide" + (editing ? " editing" : "")} key={card.memberId} style={{ "--av": avatarColor(card.memberId) }}>
              <header>
                <i>{initials(card.name)}</i>
                <span className="mn-mcard-name"><b>{card.name}</b><small>{memberOf(card.memberId)?.role || "Team member"}</small></span>
                {before > 0 && <button type="button" className="mn-mcard-before" onClick={() => { setTab("tasks"); setTaskFilter("earlier"); }} title="See tasks from earlier meetings">↺ {before} from before</button>}
                <em className={"pill " + (card.priority || "Medium")}>{card.priority || "Medium"}</em>
                {canEditMember(card.memberId) && <button type="button" className={"mn-icon-btn" + (editing ? " on" : "")} aria-label={editing ? `Stop editing ${card.name}` : `Edit ${card.name}'s update`} aria-pressed={editing} onClick={() => setEditingCard(editing ? "" : card.memberId)}><Icon d={EDIT} /></button>}
              </header>
              {editing ? <div className="mn-mcard-fields">
                <label>Updates (done, in progress, blockers)<textarea rows="4" value={(card.points || []).join("\n")} onChange={(event) => updateCard({ points: event.target.value.split("\n") })} /></label>
                <label>Next tasks, one per line<textarea rows="4" value={(card.tasks || []).join("\n")} onChange={(event) => updateCard({ tasks: event.target.value.split("\n") })} /></label>
                <button type="button" className="btn" onClick={() => setEditingCard("")}>Done</button>
              </div> : <div className="mn-mcard-cols">
                <div className="mn-mcard-sec">
                  <small>Updates</small>
                  {updates.length ? <ul className="mn-mcard-updates">{updates.map((line, index) => <li key={index}>{line}</li>)}</ul> : <p className="mn-nempty">No updates.</p>}
                </div>
                <div className="mn-mcard-sec">
                  <small>Next tasks</small>
                  {next.length ? <ul className="mn-mcard-next">{next.map((line, index) => {
                    const task = selectedTasks.find((item) => isTaskAssignee(item, card.memberId) && item.title.trim() === line);
                    const status = task?.status || "Open";
                    return <li key={index}>
                      <span>{line}</span>
                      {task
                        ? <button type="button" className={"mn-nchip st-" + status.replace(" ", "")} onClick={() => { setTab("tasks"); setDrawerKey("o:" + task.id); }} title="Open this task">{status === "Completed" ? "Done" : status}</button>
                        : <em className="mn-nchip loose">Not a task yet</em>}
                    </li>;
                  })}</ul> : <p className="mn-nempty">No next tasks.</p>}
                </div>
              </div>}
              {!editing && canManageContent && <footer className="mn-mcard-foot">
                {!!loose.length && <button type="button" className="mn-mcard-assign" disabled={busy} onClick={() => assignNextTasks(card)}>{loose.length === 1 ? `Make this next task a task for ${first}` : `Make these ${loose.length} next tasks tasks for ${first}`}</button>}
                <button type="button" className="mn-nlink" onClick={() => { setTab("tasks"); addTaskFor(card.memberId); }}>+ Add a task</button>
              </footer>}
            </article>;
          };
          return <div className="mn-notes">
            {taskPeople.length > 1 && <div className="mn-people-chips" role="group" aria-label="Show the update of">
              {taskPeople.map((person) => <button type="button" key={person.id} className={personOn(person.id) ? "on" : ""} aria-pressed={personOn(person.id)} onClick={() => setTaskMember(person.id)}>
                <i style={{ "--av": person.id === "all" ? "#0f172a" : avatarColor(person.id) }}>{person.id === "all" ? "All" : initials(person.name)}</i>
                <span>{person.id === "all" ? "Everyone" : person.name.split(" ")[0]}</span>
              </button>)}
            </div>}

            <section className="mn-nblock">
              <header className="mn-nhead">
                <h3>Key points</h3>
                {!!points.length && <small>{points.length} point{points.length === 1 ? "" : "s"}</small>}
                {canManageContent && (editingKp
                  ? <button type="button" className="mn-nedit on" onClick={() => setEditingKp(false)}>Done</button>
                  : <button type="button" className="mn-nedit" onClick={() => setEditingKp(true)}>{points.length ? "Edit" : "Add"}</button>)}
              </header>
              {editingKp ? <>
                <small className="mn-nhint">One point per line. Start a line with Decision:, Priority:, Blocker: or Next: to put it in that group. Type @ to mention someone.</small>
                <MentionField as="textarea" people={mentionPeople} rows="8" maxLength="20000" value={selected.summary || ""} onChange={(event) => setSelected({ ...selected, summary: event.target.value })} placeholder={"Decision: …\nPriority: …\nBlocker: …\nNext: …"} aria-label="Key points" />
              </> : !points.length ? <p className="mn-nempty">No key points yet.</p> : <>
                {!!tagged.length && <div className="mn-kp-groups">{tagged.map((group) => <div key={group.kind} className={"mn-kp-group k-" + group.kind}>
                  <b>{group.items[0].label}{group.items.length > 1 ? "s" : ""}</b>
                  <ul>{group.items.map((point, index) => <li key={index}><MentionText text={point.text} people={members} /></li>)}</ul>
                </div>)}</div>}
                {!!plainShown.length && <ul className="mn-kp-list">{plainShown.map((point, index) => <li key={index}><MentionText text={point.text} people={members} /></li>)}</ul>}
                {canToggle && <button type="button" className="mn-nlink" onClick={() => setKpAll(!kpAll)}>{kpAll ? "Show fewer" : `Show all ${points.length} points`}</button>}
              </>}
            </section>

            {!!cards.length && <section className="mn-nmembers">
              <header className="mn-nhead">
                <h3>{compact ? "Member updates" : focusCards.length ? `${focusCards[0].name.split(" ")[0]}'s update` : "Member update"}</h3>
                <small>{compact ? `${cards.length} members${canManageContent && looseMembers ? ` · ${looseMembers} with next tasks that are not tasks yet` : ""} · pick one to read it` : ""}</small>
                {!compact && cards.length > 1 && taskPeople.length > 1 && <button type="button" className="mn-nedit" onClick={() => setTaskMember("all")}>All members</button>}
              </header>
              {compact ? <div className="mn-mrows">{cards.map((card) => {
                const updates = (card.points || []).map((line) => String(line).trim()).filter(Boolean);
                const next = (card.tasks || []).map((line) => String(line).trim()).filter(Boolean);
                const loose = unassignedNextTasks(card).length;
                const before = carriedPending.filter((task) => isTaskAssignee(task, card.memberId)).length;
                return <button type="button" key={card.memberId} className="mn-mrow" style={{ "--av": avatarColor(card.memberId) }} onClick={() => { setTaskMember(card.memberId); setEditingCard(""); }}>
                  <i>{initials(card.name)}</i>
                  <span className="mn-mrow-main">
                    <b>{card.name}</b>
                    <small>{updates[0] || "No updates"}</small>
                  </span>
                  <span className="mn-mrow-tags">
                    <em>{updates.length} update{updates.length === 1 ? "" : "s"}</em>
                    <em>{next.length} next</em>
                    {canManageContent && loose > 0 && <em className="loose">{loose} not a task</em>}
                    {before > 0 && <em className="warn">↺ {before}</em>}
                  </span>
                  <span className="mn-trow-go" aria-hidden="true"><Icon d="M9 6l6 6-6 6" size={15} /></span>
                </button>;
              })}</div>
                : focusCards.length ? focusCards.map(renderCard)
                  : <p className="mn-nempty">{focus === me?.id ? "You have no update in this meeting." : "No update from this member in this meeting."}</p>}
            </section>}
          </div>;
        })()}

        {tab === "tasks" && <div className="mn-pane mn-tt">
          {taskPeople.length > 1 && <div className="mn-people-chips" role="group" aria-label="Show the tasks of">
            {taskPeople.map((person) => <button type="button" key={person.id} className={personOn(person.id) ? "on" : ""} aria-pressed={personOn(person.id)} onClick={() => setTaskMember(person.id)}>
              <i style={{ "--av": person.id === "all" ? "#0f172a" : avatarColor(person.id) }}>{person.id === "all" ? "All" : initials(person.name)}</i>
              <span>{person.id === "all" ? "Everyone" : person.name.split(" ")[0]}</span><b>{person.total}</b>
            </button>)}
          </div>}
          {!!taskGroups.length && (() => {
            const total = scopedCards.length, done = scopedCards.filter((task) => task.status === "Completed").length, pct = total ? Math.round((done / total) * 100) : 0;
            return <div className="mn-tt-tiles" role="group" aria-label="Filter tasks">
              <div className="mn-tt-progress" style={{ "--pct": `${pct * 3.6}deg` }}>
                <span className="mn-tt-ring" aria-hidden="true"><b>{pct}%</b></span>
                <span><b>{done} of {total} done</b><small>{focus === "all" ? "Everyone" : memberOf(focus)?.name || "This member"}</small></span>
              </div>
              {TASK_FILTERS.map(([id, label]) => <button type="button" key={id} className={(taskFilter === id ? "on" : "") + (id === "late" ? " bad" : id === "earlier" ? " warn" : "")} aria-pressed={taskFilter === id} onClick={() => setTaskFilter(id)}><small>{id === "all" ? "All tasks" : label}</small><b>{filterCount(id)}</b></button>)}
            </div>;
          })()}
          {!!taskGroups.length && <div className="mn-tt-bar">
            <b className="mn-tt-scope">{focus === "all" ? "Everyone" : memberOf(focus)?.name || "Unassigned"}{taskFilter !== "all" ? ` · ${TASK_FILTERS.find(([id]) => id === taskFilter)?.[1]}` : ""}</b>
            <label className="mn-tt-search">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
              <input type="search" placeholder="Search tasks" aria-label="Search tasks" value={taskQuery} onChange={(event) => setTaskQuery(event.target.value)} />
            </label>
            <div className="mn-tt-views" role="group" aria-label="View">
              <button type="button" className={taskView === "list" ? "on" : ""} aria-pressed={taskView === "list"} onClick={() => setTaskView("list")}>List</button>
              <button type="button" className={taskView === "board" ? "on" : ""} aria-pressed={taskView === "board"} onClick={() => setTaskView("board")}>Board</button>
            </div>
          </div>}
          {!taskGroups.length && <div className="mn-empty-list"><b>No tasks yet</b></div>}
          {!!taskGroups.length && !shownCount && <div className="mn-empty-list"><b>Nothing here</b><span>No tasks match this filter.</span></div>}
          {taskView === "list" && shownGroups.map((group) => <section className="mn-tt-group" key={group.id}>
            <header className="mn-tt-ghead">
              <i style={{ "--av": avatarColor(group.id) }}>{group.id === "unassigned" ? "?" : initials(group.name)}</i>
              <b>{group.name}</b>
              <small>{group.summary}</small>
            </header>
            {group.shown.map((task) => renderTaskRow(task))}
            {group.id !== "unassigned" && memberOf(group.id) && !isTaskList && <button type="button" className="mn-tt-addfor" onClick={() => addTaskFor(group.id)}>+ Add a task for {group.id === me?.id ? "yourself" : group.name.split(" ")[0]}</button>}
          </section>)}
          {taskView === "board" && !!shownCount && <div className="mn-board">
            {TASK_STATUSES.map((status) => {
              const cards = boardCards.filter((task) => (task.status || "Open") === status);
              const dragged = dragCard && boardCards.find((task) => rowKey(task) === dragCard);
              const canDropHere = !!dragged && (dragged.status || "Open") !== status;
              return <section className={"mn-board-col st-" + status.replace(" ", "") + (canDropHere ? " can-drop" : "") + (canDropHere && dropStatus === status ? " drop-over" : "")} key={status}
                onDragOver={(event) => { if (!canDropHere) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (dropStatus !== status) setDropStatus(status); }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget) && dropStatus === status) setDropStatus(""); }}
                onDrop={(event) => { event.preventDefault(); setDropStatus(""); setDragCard(""); if (canDropHere) { setStatusTo(dragged, status); setDroppedCard(dragCard); setTimeout(() => setDroppedCard(""), 600); } }}>
                <header><i aria-hidden="true" /><b>{status}</b><small>{cards.length}</small></header>
                {canDropHere && <div className="mn-board-drop" aria-hidden="true">Drop here to mark {status}</div>}
                {cards.map((task) => <button type="button" key={rowKey(task)} className={"mn-board-card" + (drawerKey === rowKey(task) ? " on" : "") + (canChangeRowStatus(task) ? " movable" : "") + (dragCard === rowKey(task) ? " dragging" : "") + (droppedCard === rowKey(task) ? " dropped" : "")} onClick={() => setDrawerKey(rowKey(task))}
                  draggable={canChangeRowStatus(task)} title={canChangeRowStatus(task) ? "Drag to another column to change the status" : undefined}
                  onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", task.title); setDragCard(rowKey(task)); }}
                  onDragEnd={() => { setDragCard(""); setDropStatus(""); }}>
                  <b>{task.title}</b>
                  {task.carriedCard && task.status !== "Completed" && <small className="mn-tt-earlier">↺ {earlierLabel(task)}</small>}
                  <span className="mn-board-meta">
                    <span className={"pill " + (task.priority || "Medium")}>{task.priority || "Medium"}</span>
                    <span className={"mn-tt-due" + (isOverdue(task) ? " bad" : task.status === "Completed" ? " ok" : "")}>{task.status === "Completed" ? "Done" : shortDue(task.dueDate)}</span>
                    <span className="mn-tt-faces">{taskAssigneeIds(task).slice(0, 3).map((id) => <i key={id} style={{ "--av": avatarColor(id) }} title={memberOf(id)?.name || "Former member"}>{initials(memberOf(id)?.name || "?")}</i>)}</span>
                  </span>
                </button>)}
              </section>;
            })}
          </div>}
        </div>}

        {tab === "transcript" && <div className="mn-pane">
          {!!recordingUrls.length && <section className="mn-block"><h3>Recording clips <small>{recordingUrls.length}</small></h3><div className="mn-audio">{recordingUrls.map((url, index) => <label key={url}>Clip {index + 1}<audio controls preload="metadata" src={url}>Recording playback is unavailable in this browser.</audio></label>)}</div></section>}
          <section className="mn-block"><h3>Transcript</h3><textarea disabled={!canManageContent} rows="14" maxLength="50000" value={selected.transcript || ""} onChange={(event) => setSelected({ ...selected, transcript: event.target.value })} placeholder="No transcript was saved with this note." /></section>
        </div>}

        {!drawerTask && (editAccess || hasOwnEditable) && (canManageContent || JSON.stringify(selected) !== baselineRef.current) && <footer className="mn-save">
          <span>{JSON.stringify(selected) !== baselineRef.current ? "You have unsaved changes" : "All changes saved"}</span>
          <button className="btn" disabled={busy || JSON.stringify(selected) === baselineRef.current} onClick={save}>{busy ? "Saving…" : "Save changes"}</button>
        </footer>}
      </article>}
    </div>}

    {section === "meetings" && drawerTask && (() => {
      // The tasks in the order they show (list or board), for ‹ › stepping between them.
      const order = taskView === "board" ? boardCards : uniqueCards(shownGroups.flatMap((group) => group.shown));
      const at = order.findIndex((task) => rowKey(task) === drawerKey);
      const step = (by) => { const next = order[at + by]; if (next) setDrawerKey(rowKey(next)); };
      const dirty = !drawerTask.carriedCard && (editAccess || hasOwnEditable) && JSON.stringify(selected) !== baselineRef.current;
      return <>
      <div className="mn-drawer-backdrop" onClick={() => setDrawerKey("")} aria-hidden="true" />
      <aside className="mn-drawer" role="dialog" aria-modal="true" aria-label={`Task: ${drawerTask.title}`}>
        <header className="mn-drawer-head">
          <nav className="mn-crumbs" aria-label="Where this task is">
            <span>{isTaskList ? WAITING_TITLE : selected.title}</span><i aria-hidden="true">›</i>
            <span>{focus === "all" ? "Everyone" : memberOf(focus)?.name || "Unassigned"}{at >= 0 ? ` · task ${at + 1} of ${order.length}` : ""}</span>
            {drawerTask.carriedCard && <em>From an earlier meeting</em>}
          </nav>
          <button type="button" className="mn-step" disabled={at <= 0} onClick={() => step(-1)} aria-label="Previous task">‹</button>
          <button type="button" className="mn-step" disabled={at < 0 || at >= order.length - 1} onClick={() => step(1)} aria-label="Next task">›</button>
          <button type="button" className="mn-drawer-close" onClick={() => setDrawerKey("")} aria-label="Close task details">×</button>
        </header>
        <div className="mn-drawer-body">{renderTaskCard(drawerTask)}</div>
        {dirty && <footer className="mn-drawer-save">
          <span>You have unsaved changes</span>
          <button type="button" className="btn alt" disabled={busy} onClick={() => { try { setSelected(JSON.parse(baselineRef.current)); } catch {} }}>Discard</button>
          <button type="button" className="btn" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save changes"}</button>
        </footer>}
      </aside>
      </>;
    })()}

    {viewer && <div className="ov mn-viewer" onClick={() => setViewer(null)} role="dialog" aria-modal="true" aria-label={viewer.file.name}>
      <div className="mn-viewer-box" onClick={(event) => event.stopPropagation()}>
        <header>
          <b title={viewer.file.name}>{viewer.file.name}</b>
          <button type="button" className="btn alt" disabled={!viewer.url} onClick={() => downloadTaskFile(viewer.file)}>Download</button>
          <button type="button" className="mn-viewer-close" onClick={() => setViewer(null)} aria-label="Close">×</button>
        </header>
        <div className="mn-viewer-body">
          {!viewer.url && <span className="mn-tile-wait big" aria-label="Loading" />}
          {viewer.url && viewer.kind === "image" && <img src={viewer.url} alt={viewer.file.name} />}
          {viewer.url && viewer.kind === "video" && <video src={viewer.url} controls autoPlay playsInline preload="metadata">Your browser cannot play this video. Use Download.</video>}
        </div>
      </div>
    </div>}
  </section>;
}
