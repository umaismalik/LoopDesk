import path from "path";
import crypto from "crypto";
import { SEED } from "../../../lib/seed";
import { sendEmail } from "../../../lib/email";
import { getWorkspaceMemberCount, loadDb, loadLoginDb, loadPublicFlowDb, loadProjectTicketIds, loadClientTickets, deleteTicketFiles, loadTicketSummaries, loadTicketAccess, loadMeetingTaskRows, saveDb, createLoginSession, putFile, getFile, delFile, fileUploadUrl, fileViewUrl, fileStart, remote, savePushSubscription, removePushSubscriptions } from "../../../lib/store";
import { check, tickReminders } from "../../../lib/reminders";
import { carriedOverTasks, monthlyReport, rowsOfNotes } from "../../../lib/meeting-report";
import { MAX_TASK_ASSIGNEES, isTaskAssignee, taskAssigneeIds, withAssignees } from "../../../lib/task-assignees";
import { liveRequest, bumpProjectVersion } from "../../../lib/live-api";
import { meetingAiRequest } from "../../../lib/meeting-ai";
import { signupRequest } from "../../../lib/signup-api";
import { cleanSubscription, pushPublicKey, pushToMembers } from "../../../lib/push";
import { CHILD_KINDS, loadOrgMeta, organizationPath, organizationUsage, removeOrgMeta, saveOrgMeta, tenantSuspended } from "../../../lib/tenant-store";
import { deleteScope, deletionScope, isPlatformAdmin, platformRequest } from "../../../lib/platform-api";
import { fileSignatureOk, attachmentError, attachmentKind, descriptionError, taskFileError, taskFileKind } from "../../../lib/limits";
import { publicErrorMessage } from "../../../lib/http-error";
import { verifyPassword } from "../../../lib/passwords";
import { deliverDocutectOutbox, docutectEventsForEdit, docutectProjectId, docutectWebhook, keepDocutectFields, queueDocutectEvents, replyToDocutectCustomer } from "../../../lib/docutect-sync";

export const dynamic = "force-dynamic";
// Meeting transcription and AI notes can take up to a minute for long recordings.
export const maxDuration = 60;
const load = (scope) => loadDb(() => ({ tickets: SEED, members: [], invites: [], meetings: [] }), scope);
const save = async (d) => {
  const activeProject = d._activeProject;
  const data = { ...d };
  delete data._activeProject;
  delete data._activeProjectId;
  if (activeProject) {
    activeProject.tickets = d.tickets; activeProject.files = d.files; activeProject.audit = d.audit;
    delete data.tickets; delete data.files; delete data.audit;
  }
  await saveDb(data, d);
};
const uid = () => crypto.randomBytes(16).toString("hex");
// API responses carry session data, so no browser or proxy may cache them.
const J = (o, s = 200, headers = {}) => Response.json(o, { status: s, headers: { "Cache-Control": "no-store", ...headers } });
const isWorkspaceWriteBusy = (error) => {
  const message = String(error?.message || error);
  return /"code"\s*:\s*"55P03"/.test(message) || message.includes("Workspace write is busy; retry shortly.");
};
const googleOAuthConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const googleRedirectUri = (origin) => new URL("/api/google-meet?action=callback", siteUrl(origin)).toString();
const sealGoogleToken = (token) => {
  const key = crypto.createHash("sha256").update(process.env.GOOGLE_CLIENT_SECRET || "").digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
};
const openGoogleToken = (sealed) => {
  const [iv, tag, encrypted] = String(sealed || "").split(".").map((part) => Buffer.from(part, "base64url"));
  const key = crypto.createHash("sha256").update(process.env.GOOGLE_CLIENT_SECRET || "").digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
};
const googleCalendarForOrganization = (d, organizationId) => d.googleCalendars?.[organizationId];
// The project connected to DocuTect (by its configured id, or by name when that is not set).
const isDocutectProject = (item) => !!item && (item.id === docutectProjectId() || /^docutect$/i.test(String(item.name || "").trim()));
async function googleAccessToken(d, organizationId) {
  const calendar = googleCalendarForOrganization(d, organizationId);
  if (!googleOAuthConfigured() || !calendar?.refreshToken) {
    throw new Error("Connect a Google Calendar account first. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server.");
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: openGoogleToken(calendar.refreshToken),
      grant_type: "refresh_token",
    }),
    cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok || !result.access_token) {
    throw new Error("Google Calendar authorization expired. Disconnect and reconnect the Google account.");
  }
  return result.access_token;
}
// Creates the meeting on the connected organization Google Calendar with every participant as a guest.
// sendUpdates=all makes Google send each guest a calendar invitation, so the meeting appears in their
// own Google Calendar and they get its notifications/reminders. With `withMeet`, a Meet room is added.
async function createGoogleCalendarEvent(d, meeting, timeZone, organizationId, { withMeet = false } = {}) {
  const accessToken = await googleAccessToken(d, organizationId);
  const [year, month, day] = meeting.date.split("-").map(Number);
  const [hour, minute] = meeting.time.split(":").map(Number);
  const endDateTime = new Date(Date.UTC(year, month - 1, day, hour, minute + meeting.duration)).toISOString().slice(0, 19);
  const eventsUrl = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  const eventUrl = `${eventsUrl}/${meeting.id}`;
  const guests = new Map();
  [...(meeting.attendees || []), ...(meeting.organizer ? [meeting.organizer] : [])]
    .filter((person) => person?.email)
    .forEach((person) => guests.set(person.email.toLowerCase(), { email: person.email, displayName: person.name }));
  const location = withMeet ? "" : meeting.online ? meeting.roomUrl || (meeting.roomProvider === "zoom" ? "Zoom" : "Online") : "In person";
  let response = await fetch(`${eventsUrl}?conferenceDataVersion=${withMeet ? 1 : 0}&sendUpdates=all`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: meeting.id,
      summary: meeting.title,
      description: [meeting.agenda, meeting.online && !withMeet && meeting.roomUrl ? `Join: ${meeting.roomUrl}` : ""].filter(Boolean).join("\n\n"),
      ...(location ? { location } : {}),
      // Guests join the Meet room directly instead of waiting to be admitted, and Google notifies them.
      attendees: [...guests.values()],
      guestsCanSeeOtherGuests: true,
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }, { method: "email", minutes: 30 }] },
      start: { dateTime: `${meeting.date}T${meeting.time}:00`, timeZone },
      end: { dateTime: endDateTime, timeZone },
      ...(withMeet ? {
        conferenceData: {
          createRequest: {
            requestId: `${meeting.id}-${uid()}`,
            conferenceSolutionKey: { type: "hangoutsMeet" },
          },
        },
      } : {}),
    }),
    cache: "no-store",
  });
  let event = await response.json();
  if (response.status === 409) {
    response = await fetch(eventUrl, { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
    event = await response.json();
  }
  if (!response.ok) {
    const message = event.error?.message || "Google Calendar could not create the meeting";
    if (response.status === 401) throw new Error("Google Calendar authorization expired. Disconnect and reconnect the Google account.");
    throw new Error(message);
  }
  if (!withMeet) return { eventId: event.id, htmlLink: event.htmlLink || "" };
  let meetLink = event.hangoutLink || event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === "video")?.uri;
  for (let attempt = 0; !meetLink && attempt < 5; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await fetch(eventUrl, { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
    if (!response.ok) break;
    event = await response.json();
    meetLink = event.hangoutLink || event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === "video")?.uri;
  }
  if (!meetLink) {
    const cleanup = await fetch(`${eventUrl}?sendUpdates=all`, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
    if (!cleanup.ok && cleanup.status !== 404 && cleanup.status !== 410) throw new Error("Google did not return a Meet link and the temporary calendar event could not be removed. Check Google Calendar before retrying.");
    throw new Error("Google created the calendar event but did not return a Meet link yet. The temporary event was removed; please try again in a moment.");
  }
  return { meetLink, eventId: event.id, htmlLink: event.htmlLink || "" };
}
// Removes a deleted meeting from Google Calendar; guests receive Google's cancellation notice.
async function deleteGoogleCalendarEvent(d, eventId, organizationId) {
  const accessToken = await googleAccessToken(d, organizationId);
  const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
    method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store",
  });
  if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error(`Google Calendar returned ${response.status}`);
}
const pub = (m) => ({ id: m.id, name: m.name, email: m.email, phone: m.phone || "", role: m.role, hasPw: !!m.pw, status: m.status || "active" });
// Project roles. Admin: everything. Collaborator: every ticket and meeting note, invites anyone except as
// Admin or Collaborator, cannot create or delete companies. The team roles (Developer and the rest) see
// the tickets and tasks that are theirs. Client: raises and follows their own tickets.
const TEAM_ROLES = ["Developer", "Designer (Multimedia)", "DevOps Developer", "UI/UX Designer", "Content Writer"];
const ROLES = ["Admin", "Collaborator", ...TEAM_ROLES, "Client"];
const td = () => new Date().toISOString().slice(0, 10);
const esc = (v) => String(v).replace(/[<>&"]/g, "");
const emailHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));
const emails = (d, ids) => d.members.filter((m) => ids.includes(m.id) && m.status !== "disabled" && d._activeProject.members.some((x) => x.memberId === m.id && x.status !== "disabled")).map((m) => m.email);
const CATS = ["Requirements & Design", "Reports & Releases", "Guides & Communication", "Other"];
const claim = (d, m) => (d.projects || [{ tickets: d.tickets || [] }]).forEach((project) => project.tickets.forEach((t) => {
  const tk = String(t.owner || "").toLowerCase().split(/[;&,\n]/).map((x) => x.replace(/\(.*?\)/g, "").trim()).filter((x) => x.length > 2);
  if (tk.some((x) => m.name.toLowerCase().startsWith(x)) && !(t.assignees || []).includes(m.id)) t.assignees = [...(t.assignees || []), m.id];
}));
async function migrate(d) {
  const sd = Object.fromEntries(SEED.map((t) => [t.id, t]));
  d.tickets.forEach((t) => {
    (t.attachments || []).forEach((a) => d.files.push({ id: a.file, name: a.name, size: a.size, cat: a.cat, by: a.by, at: a.at }));
    delete t.attachments;
    const o = sd[t.id];
    if (o) { if (o.details.length > (t.details || "").length) t.details = o.details; t.owner = o.owner; }
    t.assignees = t.assignees || (t.assignee ? [t.assignee] : []); delete t.assignee;
  });
  d.members.forEach((m) => claim(d, m));
  d.v2 = true; await save(d);
}
const np = (v) => String(v || "").replace(/[^\d+]/g, "");
const hash = (p) => { const s = crypto.randomBytes(16).toString("hex"); return s + ":" + crypto.scryptSync(p, s, 64).toString("hex"); };
const fails = new Map();
const SESSION = 30 * 864e5, CONFIGURED_SITE = process.env.APP_URL || "";
// Next ticket id of a type ("ISS-07", "FTR-12") after the highest number already in `ids`.
const nextTicketId = (ids, type) => {
  const prefix = type === "feature" ? "FTR-" : "ISS-";
  const n = Math.max(0, ...ids.filter((id) => String(id).startsWith(prefix)).map((id) => parseInt(String(id).split("-").pop(), 10) || 0)) + 1;
  return prefix + String(n).padStart(2, "0");
};
// Ticket permissions: Admins and Collaborators manage everything; other team members own the tickets
// assigned to them or raised by them.
const canManageTickets = (member) => ["Admin", "Collaborator"].includes(member?.role);
const ownsTicket = (ticket, memberId) => (ticket.assignees || []).includes(memberId) || ticket.raisedBy === memberId;
// Developers only see the tickets assigned to them (or that they raised), and only the files of those
// tickets plus project-wide documents that are not tied to any ticket. The database query applies the
// same rule; this filter keeps local storage and an older schema consistent with it.
// Every role except Admin, Collaborator and Client (who has a portal of their own) sees only its own work.
const limitedToOwnTickets = (member) => !!member?.role && !["Admin", "Collaborator", "Client"].includes(member.role);
const visibleTickets = (tickets, member) => limitedToOwnTickets(member) ? tickets.filter((t) => ownsTicket(t, member.id)) : tickets;
const visibleFiles = (files, tickets, member) => !limitedToOwnTickets(member) ? files : files.filter((file) => {
  if (!file.ticket) return true;
  const ticket = tickets.find((t) => t.id === file.ticket);
  return !ticket || ownsTicket(ticket, member.id);
});
// Meeting notes for a Developer: only the tasks assigned to them or that they were tagged on, and only
// their own member card; other members' tasks and updates stay private. Admins and Collaborators see all.
// A team member sees tasks they are on, were tagged in, or created (also when they gave them to someone else).
const taskVisibleTo = (task, member) => !limitedToOwnTickets(member) || isTaskAssignee(task, member.id) || (task.mentions || []).includes(member.id) || (!!task.createdBy && task.createdBy === member.id);
const visibleNote = (note, member) => limitedToOwnTickets(member) ? {
  ...note,
  tasks: (note.tasks || []).filter((task) => taskVisibleTo(task, member)),
  participantSummaries: (note.participantSummaries || []).filter((card) => card.memberId === member.id),
} : note;
// A task added outside meetings goes on that week's "Weekly tasks" card (kind "task-list", dated the
// week's Monday), marked `outsideMeeting`. It stays there until an Admin or Collaborator moves it into a
// meeting of that week ("Move to meeting"); the card goes away once empty. If that meeting is deleted,
// those tasks go back to the card. `date` is the member's own local day (YYYY-MM-DD).
const TASK_LIST_TITLE = "Weekly tasks";
const taskListMonday = (date) => {
  const value = String(date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const day = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value) return "";
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
};
const addDaysYmd = (value, days) => {
  const day = new Date(`${value}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
};
// The week's card and its meetings, among the notes loaded in `d`.
const weekTaskList = (d, projectId, date) => d.meetingNotes.find((note) => note.projectId === projectId && note.kind === "task-list" && note.date === taskListMonday(date));
const weekMeetings = (d, projectId, date) => {
  const monday = taskListMonday(date);
  return monday ? d.meetingNotes.filter((note) => note.projectId === projectId && note.kind !== "task-list" && note.date >= monday && note.date <= addDaysYmd(monday, 6)) : [];
};
// "in the meeting X" for emails, or nothing for a task added outside a meeting.
const inNoteHtml = (note, task) => note.kind === "task-list" || task?.outsideMeeting ? "" : ` in the meeting <b>${emailHtml(note.title)}</b>`;
// Opens one task in Meeting Notes (emails use the full address, notifications the path).
const meetingTaskLink = (site, note, task, projectId) => `${site || ""}/?meeting-task=${encodeURIComponent(task.id)}&note=${encodeURIComponent(note.id)}&month=${encodeURIComponent(String(note.date || "").slice(0, 7))}&project=${encodeURIComponent(projectId || "")}`;
// What a member changed on a task, in words for the email and notification.
const taskChangeLines = (before, after) => {
  if (!before) return [];
  const lines = [];
  if (before.title !== after.title) lines.push(`Title: "${before.title}" → "${after.title}"`);
  if ((before.status || "Open") !== (after.status || "Open")) lines.push(`Status: ${before.status || "Open"} → ${after.status || "Open"}`);
  if ((before.priority || "Medium") !== (after.priority || "Medium")) lines.push(`Priority: ${before.priority || "Medium"} → ${after.priority || "Medium"}`);
  if ((before.dueDate || "") !== (after.dueDate || "")) lines.push(`Deadline: ${before.dueDate ? deadlineLabel(before.dueDate) : "none"} → ${after.dueDate ? deadlineLabel(after.dueDate) : "none"}`);
  if ((before.description || "") !== (after.description || "")) lines.push("Description updated");
  return lines;
};
// Project Admins and Collaborators (who are told when a team member updates a task), minus `exceptId`.
const projectManagers = (d, project, exceptId) => project.members
  .filter((entry) => ["Admin", "Collaborator"].includes(entry.role) && entry.status !== "disabled")
  .map((entry) => d.members.find((member) => member.id === entry.memberId && member.status !== "disabled"))
  .filter((member) => member && member.id !== exceptId);
// Teammates written as "@Full Name" in a text (a name followed by a letter or digit is not a match).
const mentionedIn = (text, people) => {
  const value = String(text || "").toLowerCase();
  if (!value.includes("@")) return [];
  return people.filter((person) => {
    const tag = "@" + String(person.name || "").toLowerCase();
    if (tag === "@") return false;
    for (let at = value.indexOf(tag); at >= 0; at = value.indexOf(tag, at + 1)) {
      const next = value[at + tag.length];
      if (!next || !/[\p{L}\p{N}]/u.test(next)) return true;
    }
    return false;
  });
};
// Who is mentioned in `after` and was not already in `before`, never the writer.
const newMentions = (before, after, people, writerId) => {
  const already = new Set(mentionedIn(before, people).map((person) => person.id));
  return mentionedIn(after, people).filter((person) => !already.has(person.id) && person.id !== writerId);
};
// Task attachment ids carry a signature, so a finished upload can only be attached to the task it was started for.
const FILE_SECRET = () => process.env.SUPABASE_SERVICE_KEY || process.env.CRON_SECRET || "loopdesk-local";
const taskFileSig = (noteId, taskId, token) => crypto.createHmac("sha256", FILE_SECRET()).update(`${noteId}:${taskId}:${token}`).digest("hex").slice(0, 16);
const sameIds = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
// Field-order-insensitive comparison that ignores values the server maintains itself.
const SERVER_TICKET_FIELDS = new Set(["rem", "attachments", "clientRef", "raisedBy"]);
const canonicalTicket = (t) => JSON.stringify(Object.keys(t || {}).filter((k) => !SERVER_TICKET_FIELDS.has(k) && t[k] !== undefined).sort().map((k) => [k, k === "assignees" ? [...(t[k] || [])].sort() : t[k]]));
const sameTicket = (a, b) => canonicalTicket(a) === canonicalTicket(b);
// One email per member newly added as an assignee, with the full task, as a deferred send.
function assignmentEmails(d, t, previousAssignees, actor, projectName, siteLink) {
  const added = (t.assignees || []).filter((id) => !(previousAssignees || []).includes(id) && id !== actor.id);
  if (!added.length) return [];
  const name = (id) => d.members.find((m) => m.id === id)?.name || "";
  const kind = t.type === "feature" ? "feature" : "issue";
  const rows = [
    ["Type", kind === "feature" ? "Feature" : "Issue"], ["Status", t.status], ["Priority", t.priority], ["Deadline", t.deadline],
    ["Raised on", t.date], ["Raised by", t.by === "Client" ? "Client" : name(t.raisedBy) || t.by], ["Version", t.version],
    ["Assigned to", (t.assignees || []).map(name).filter(Boolean).join(", ")],
  ].filter(([, value]) => value).map(([label, value]) => `<tr><td style="padding:4px 14px 4px 0;color:#64748b;white-space:nowrap">${emailHtml(label)}</td><td style="padding:4px 0">${emailHtml(value)}</td></tr>`).join("");
  const block = (label, value) => value ? `<p style="margin:14px 0 4px"><b>${emailHtml(label)}</b></p><div style="white-space:pre-wrap;padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc">${emailHtml(value)}</div>` : "";
  return d.members.filter((m) => added.includes(m.id) && m.status !== "disabled" && m.email).map((m) => () => send(m.email,
    `Assigned to you: ${t.id} - ${t.title}`,
    `<p>Hello ${emailHtml(m.name)},</p><p><b>${emailHtml(actor.name)}</b> assigned you ${kind === "feature" ? "a feature" : "an issue"} in <b>${emailHtml(projectName)}</b>.</p>`
    + `<h3 style="margin:16px 0 8px">${emailHtml(t.id)} - ${emailHtml(t.title)}</h3><table style="border-collapse:collapse;font-size:14px">${rows}</table>`
    + block("Description / details", t.details) + block("Notes", (t.notes || []).map((n) => `${n.at || ""} ${n.by || ""}: ${n.text || ""}`.trim()).join("\n"))
    + `<p style="margin-top:18px"><a href="${emailHtml(siteLink)}">Open LoopDesk</a> to view the ticket and its attachments.</p>`));
}
// Clients see their own serial ("ISS-01", "ISS-02", …) instead of the project-wide ticket id, which
// stays the database key. `clientRef` is stored on the ticket. This gives every loaded ticket of the
// client that lacks one the next serial in its type, oldest first, and reports whether any changed.
const ticketNumber = (id) => parseInt(String(id || "").split("-").pop(), 10) || 0;
async function assignClientRefs(d, projectId, clientId) {
  const loaded = d.tickets.filter((t) => t.createdBy === clientId);
  const stored = (await loadClientTickets(projectId, clientId)) || loaded;
  const byId = new Map(stored.map((t) => [t.id, { id: t.id, type: t.type, date: t.date, clientRef: t.clientRef }]));
  loaded.forEach((t) => byId.set(t.id, { id: t.id, type: t.type, date: t.date, clientRef: t.clientRef || byId.get(t.id)?.clientRef }));
  let changed = false;
  for (const type of ["issue", "feature"]) {
    const prefix = type === "feature" ? "FTR-" : "ISS-";
    const ofType = [...byId.values()].filter((t) => (t.type === "feature" ? "feature" : "issue") === type);
    let last = Math.max(0, ...ofType.map((t) => ticketNumber(t.clientRef)));
    const missing = ofType.filter((t) => !t.clientRef)
      .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || ticketNumber(a.id) - ticketNumber(b.id));
    for (const entry of missing) {
      const ticket = loaded.find((t) => t.id === entry.id);
      if (!ticket) continue;
      last += 1;
      ticket.clientRef = prefix + String(last).padStart(2, "0");
      changed = true;
    }
  }
  return changed;
}
const siteUrl = (origin) => {
  if (!CONFIGURED_SITE || CONFIGURED_SITE.toLowerCase().includes("your-project.vercel.app")) return origin;
  try { return new URL(CONFIGURED_SITE).origin; } catch { return origin; }
};
// Links that a person opens from an email point back to the site the request came from, so a stale
// or mistyped APP_URL cannot send invitees to a deployment without this API. APP_URL is only the fallback.
const browserSiteUrl = (origin) => {
  try { const parsed = new URL(origin); if (/^https?:$/.test(parsed.protocol) && parsed.hostname) return parsed.origin; } catch {}
  return siteUrl(origin);
};
const live = (x) => { const t = +String(x).split(".")[1]; return !t || Date.now() - t < SESSION; };
const pwOk = (p) => p && p.length >= 8 && /[a-z]/i.test(p) && /\d/.test(p);
const PWMSG = "Password must be 8+ characters with at least one letter and one number";
const log = (d, who, act, detail) => { d.audit.unshift({ id: uid(), at: new Date().toISOString(), who, act, detail: detail || "" }); d.audit.length = Math.min(d.audit.length, 1000); };
const TICKET_AUDIT_FIELDS = [
  ["title", "Title"], ["type", "Type"], ["status", "Status"], ["priority", "Priority"],
  ["by", "Raised by"], ["date", "Raised date"], ["closed", "Completed date"],
  ["version", "Version"], ["deployed", "Deployed date"], ["deadline", "Deadline"],
  ["details", "Description"], ["resolution", "Resolution"], ["assignees", "Assignees"],
  ["createdBy", "Client"], ["notes", "History"],
];
const auditValue = (field, value, members) => {
  if (value === undefined || value === null || value === "") return "—";
  if (field === "assignees") return (Array.isArray(value) ? value : []).map((id) => memberName(members, id)).join(", ") || "Unassigned";
  if (field === "createdBy") return memberName(members, value);
  if (field === "notes") return JSON.stringify(value);
  return String(value);
};
const memberName = (members, id) => members.find((member) => member.id === id)?.name || String(id);
const deadlineLabel = (value) => {
  const text = String(value || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? `${date.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC` : text;
};
const ticketChanges = (oldTicket, newTicket, members) => TICKET_AUDIT_FIELDS.flatMap(([field, label]) =>
  JSON.stringify(oldTicket[field]) === JSON.stringify(newTicket[field]) ? [] : [{
    field: label,
    old: auditValue(field, oldTicket[field], members),
    new: auditValue(field, newTicket[field], members),
  }]
);

// Wall-clock date/time in an IANA time zone -> UTC Date (two passes cover DST boundaries).
const zonedTimeToUtc = (date, time, timeZone) => {
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = time.split(":").map(Number);
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (instant) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(instant)).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant;
  };
  let utc = wanted - offsetAt(wanted);
  utc = wanted - offsetAt(utc);
  return new Date(utc);
};
const icsDate = (value) => value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsText = (value) => String(value || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
// RFC 5545 lines are folded at 75 octets.
const icsFold = (line) => { const out = []; let rest = line; while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = " " + rest.slice(74); } out.push(rest); return out.join("\r\n"); };
// Calendar invitation for one attendee. Mail apps (Gmail, Outlook, Apple Mail) add a REQUEST to the
// attendee's calendar with a reminder, and remove the event again on a CANCEL with the same UID.
function meetingIcs(meeting, attendee, organizer, method = "REQUEST") {
  const start = zonedTimeToUtc(meeting.date, meeting.time, meeting.timeZone || "UTC");
  const end = new Date(start.getTime() + meeting.duration * 60000);
  const location = meeting.online ? meeting.roomUrl || (meeting.roomProvider === "zoom" ? "Zoom" : "Google Meet") : "In person";
  const description = [meeting.agenda, meeting.roomUrl ? "Join: " + meeting.roomUrl : ""].filter(Boolean).join("\n\n");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LoopDesk//Meetings//EN", "CALSCALE:GREGORIAN", "METHOD:" + method,
    "BEGIN:VEVENT",
    "UID:" + meeting.id + "@loopdesk",
    "SEQUENCE:" + (method === "CANCEL" ? 1 : 0),
    "DTSTAMP:" + icsDate(new Date()),
    "DTSTART:" + icsDate(start),
    "DTEND:" + icsDate(end),
    "SUMMARY:" + icsText(meeting.title),
    ...(description ? ["DESCRIPTION:" + icsText(description)] : []),
    "LOCATION:" + icsText(location),
    ...(meeting.roomUrl ? ["URL:" + meeting.roomUrl] : []),
    "ORGANIZER;CN=" + icsText(organizer?.name || "LoopDesk") + ":mailto:" + (organizer?.email || attendee.email),
    "ATTENDEE;CN=" + icsText(attendee.name) + ";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:" + attendee.email,
    "STATUS:" + (method === "CANCEL" ? "CANCELLED" : "CONFIRMED"),
    ...(method === "CANCEL" ? [] : ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsText(meeting.title), "TRIGGER:-PT10M", "END:VALARM"]),
    "END:VEVENT", "END:VCALENDAR",
  ].map(icsFold).join("\r\n") + "\r\n";
}

async function send(to, subject, html, calendar) {
  const result = await sendEmail({ to, subject, html, ...(calendar ? { calendar } : {}) });
  if (!result.sent) console.error(`Email delivery failed for ${to} (${subject}): ${result.error}`);
  return result;
}
// One email per filled member card: that member's key points and action items together. With
// `sentSummaries`, a card whose content was already emailed is not sent again.
// Emails a member only when a task is newly assigned to them (a new task, or one reassigned to them),
// never again when its title, context, priority, deadline or status is edited later. The email has
// just the meeting title and the task, with a link that opens that task in Meeting Notes.
async function emailAssignedTasks(d, { tasks, previousTasks = [], title, projectName, note, projectId, site }) {
  const previousById = new Map(previousTasks.map((task) => [task.id, task]));
  const assignedByMember = new Map();
  // Each member newly added to a task (a new task, or added to an existing one) hears about it once.
  tasks.forEach((task) => {
    const previous = previousById.get(task.id);
    const before = previous ? taskAssigneeIds(previous) : [];
    taskAssigneeIds(task).filter((memberId) => !before.includes(memberId)).forEach((memberId) => {
      const assigned = assignedByMember.get(memberId) || [];
      assigned.push(task);
      assignedByMember.set(memberId, assigned);
    });
  });
  return Promise.all([...assignedByMember.entries()].map(async ([memberId, assignedTasks]) => {
    const member = d.members.find((item) => item.id === memberId && item.status !== "disabled");
    if (!member) return { sent: false, skipped: true };
    const taskLink = (task) => site && note?.id ? meetingTaskLink(site, note, task, projectId) : "";
    if (note?.id) await pushToMembers([memberId], {
      title: assignedTasks.length === 1 ? "New task assigned to you" : `${assignedTasks.length} new tasks assigned to you`,
      body: `${assignedTasks.map((task) => task.title).join(", ")} · ${title}`,
      url: meetingTaskLink("", note, assignedTasks[0], projectId), tag: "task-" + assignedTasks[0].id,
    });
    const rows = assignedTasks.map((task) => {
      const link = taskLink(task);
      return `<tr><td style="padding:12px 14px;border:1px solid #e5e8f0;border-radius:10px;background:#f8f9fd">
<div style="font-size:15px;font-weight:700;color:#0f172a;margin:0 0 4px">${emailHtml(task.title)}</div>
<div style="font-size:12.5px;color:#64748b;margin:0 0 ${link ? "10px" : "0"}">${emailHtml(task.priority || "Medium")} priority${task.dueDate ? ` · due ${emailHtml(deadlineLabel(task.dueDate))}` : ""}</div>
${link ? `<a href="${link}" style="display:inline-block;padding:9px 16px;background:#4f46e5;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700;font-size:13px">Open task</a>` : ""}
</td></tr><tr><td style="height:8px"></td></tr>`;
    }).join("");
    const subject = assignedTasks.length === 1 ? `Task assigned: ${assignedTasks[0].title} (${title})` : `${assignedTasks.length} tasks assigned: ${title}`;
    const result = await send(member.email, subject, `<p style="margin:0 0 6px">Hello ${emailHtml(member.name)},</p>
<p style="margin:0 0 14px">${assignedTasks.length === 1 ? "A task was" : "These tasks were"} assigned to you${note?.kind === "task-list" || assignedTasks.every((task) => task.outsideMeeting) ? "" : ` in the meeting <b>${emailHtml(title)}</b>`}${projectName ? ` (${emailHtml(projectName)})` : ""}:</p>
<table role="presentation" style="border-collapse:separate;width:100%;margin:0 0 6px">${rows}</table>`);
    return { sent: result.sent, error: result.error, skipped: false };
  }));
}
// Tells people about one meeting task (a team member's update, or being tagged on it): an email and a
// laptop / phone notification each. Never throws, so the change itself is always saved and answered.
async function notifyTask({ to, subject, intro, lines = [], note, task, projectId, projectName, site, push, button = "Open task" }) {
  const people = (to || []).filter(Boolean);
  if (!people.length) return { sent: 0, failed: 0 };
  const link = site ? meetingTaskLink(site, note, task, projectId) : "";
  const card = `<table role="presentation" style="border-collapse:separate;width:100%;margin:0 0 6px"><tr><td style="padding:12px 14px;border:1px solid #e5e8f0;border-radius:10px;background:#f8f9fd">
<div style="font-size:15px;font-weight:700;color:#0f172a;margin:0 0 4px">${emailHtml(task.title)}</div>
<div style="font-size:12.5px;color:#64748b;margin:0 0 ${lines.length || link ? "10px" : "0"}">${task.id === "-" ? "Meeting notes" : emailHtml(note.kind === "task-list" ? "Task" : note.title)}${projectName ? ` · ${emailHtml(projectName)}` : ""}${task.id === "-" ? "" : ` · ${emailHtml(task.status || "Open")}`}</div>
${lines.length ? `<ul style="margin:0 0 ${link ? "12px" : "0"};padding-left:18px;font-size:13px;color:#334155">${lines.map((line) => `<li style="margin:0 0 3px">${emailHtml(line)}</li>`).join("")}</ul>` : ""}
${link ? `<a href="${link}" style="display:inline-block;padding:9px 16px;background:#4f46e5;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700;font-size:13px">${emailHtml(button)}</a>` : ""}
</td></tr></table>`;
  try {
    const [mails] = await Promise.all([
      Promise.all(people.filter((person) => person.email).map((person) => send(person.email, subject, `<p style="margin:0 0 6px">Hello ${emailHtml(person.name)},</p>
<p style="margin:0 0 14px">${intro}</p>${card}`))),
      pushToMembers(people.map((person) => person.id), { ...push, url: meetingTaskLink("", note, task, projectId), tag: "task-" + task.id }),
    ]);
    return { sent: mails.filter((item) => item.sent).length, failed: mails.filter((item) => !item.sent).length };
  } catch (error) {
    console.warn("Task notification failed:", error?.message || error);
    return { sent: 0, failed: people.length };
  }
}
// Invitation email: says clearly which company (and department / sub-company) is inviting, to which
// project, in which role, and who sent it.
const ROLE_ABOUT = {
  Admin: "manage the project, its team, tickets and settings",
  Collaborator: "work on every ticket and manage meeting notes",
  Developer: "work on the tickets and tasks assigned to you",
  "Designer (Multimedia)": "work on the design and multimedia tickets and tasks assigned to you",
  "DevOps Developer": "work on the infrastructure and deployment tickets and tasks assigned to you",
  "UI/UX Designer": "work on the UI/UX tickets and tasks assigned to you",
  "Content Writer": "work on the content tickets and tasks assigned to you",
  Client: "raise and follow your own tickets and requests",
};
const UNIT_LABEL = { department: "Department", subsidiary: "Sub-company" };
const mail = (to, link, role, projectName, org = {}, inviter = null) => {
  const company = org.companyName || "Your team";
  const from = org.unitName ? `${company} · ${org.unitName}` : company;
  const row = (label, value) => `<tr><td style="padding:7px 14px 7px 0;color:#64748b;font-size:13px;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:7px 0;font-size:14px;color:#0f172a;font-weight:600">${value}</td></tr>`;
  const subject = `${inviter?.name ? inviter.name + " from " : ""}${from} invited you to ${projectName} on LoopDesk`;
  const html = `<p style="margin:0 0 6px;font-size:13px;color:#4f46e5;font-weight:700;letter-spacing:.04em;text-transform:uppercase">Invitation from ${emailHtml(company)}</p>
<h2 style="margin:0 0 14px;font-size:20px;color:#0f172a">${emailHtml(from)} has invited you to join LoopDesk</h2>
<p style="margin:0 0 16px">${inviter?.name ? `<b>${emailHtml(inviter.name)}</b>${inviter.email ? ` (${emailHtml(inviter.email)})` : ""} has` : "You have been"} invited you to collaborate with <b>${emailHtml(company)}</b>${org.unitName ? `'s <b>${emailHtml(org.unitName)}</b> ${UNIT_LABEL[org.unitKind]?.toLowerCase() || "team"}` : ""} on LoopDesk, their team and project management workspace.</p>
<table role="presentation" style="border-collapse:collapse;margin:0 0 18px;padding:12px 16px;background:#f8f9fd;border:1px solid #e5e8f0;border-radius:10px;width:100%">
${row("Company", emailHtml(company))}${org.unitName ? row(UNIT_LABEL[org.unitKind] || "Team", emailHtml(org.unitName)) : ""}${row("Project", emailHtml(projectName))}${row("Your role", `${emailHtml(role)}<div style="font-weight:400;font-size:12.5px;color:#64748b;margin-top:2px">You will be able to ${ROLE_ABOUT[role] || "work on this project"}.</div>`)}${inviter?.name ? row("Invited by", emailHtml(inviter.name)) : ""}
</table>
<p style="margin:0 0 18px"><a href="${link}" style="display:inline-block;padding:12px 22px;background:#4f46e5;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700">Accept invitation</a></p>
<p style="margin:0;color:#64748b;font-size:12px">This invitation gives access to the ${emailHtml(projectName)} project of ${emailHtml(from)} only. If you were not expecting it, you can ignore this email.</p>`;
  return send(to, subject, html);
};
async function resetLink(d, m, origin) {
  const token = uid();
  d.resets = d.resets.filter((x) => x.id !== m.id).concat({ id: m.id, token, at: Date.now() });
  const link = browserSiteUrl(origin) + "/?reset=" + token;
  const result = await send(m.email, "Reset your LoopDesk password", `<p>Hello ${emailHtml(m.name)},</p><p>Use this link to set a new password. It expires in 1 hour and works once.</p><p><a href="${link}">Reset password</a></p><p>If you did not request this, you can ignore this email.</p>`);
  log(d, m.name, "Password reset link issued");
  return { link, sent: result.sent, emailError: result.error };
}

async function h(req, p, m) {
  const u = new URL(req.url), r = p[0];
  if (r === "cron") {
    if (!process.env.CRON_SECRET || req.headers.get("authorization") !== "Bearer " + process.env.CRON_SECRET) return J({ error: "denied" }, 401);
    const reminders = await check();
    // DocuTect sync events that could not be delivered earlier are retried here as well.
    await deliverDocutectOutbox().catch((error) => console.warn("DocuTect sync retry failed:", error?.message || error));
    return J({ ok: true, reminders });
  }
  // DocuTect ticket sync: signed server-to-server calls, no user session (see lib/docutect-sync.js).
  if (r === "integrations" && p[1] === "docutect" && m === "POST") return docutectWebhook(req);
  const key = req.headers.get("x-key");
  // Live-update polling and team chat use a lightweight session check, not the workspace load.
  if (r === "chat") return liveRequest(req, r, m, key, u);
  // Every open browser polls pulse; about once a minute one of those polls also runs the reminder check.
  if (r === "pulse") return (await Promise.all([liveRequest(req, r, m, key, u), key ? tickReminders().catch(() => {}) : null]))[0];
  // Cloud meeting transcription and AI-filled member cards (see lib/meeting-ai.js).
  if (r === "meeting-ai") return meetingAiRequest(req, m, key, u);
  // Public self sign-up creates a new company workspace (see lib/signup-api.js).
  if (r === "signup") return signupRequest(req, m, u);
  // Platform Admin console: every company on LoopDesk, for the operator only (see lib/platform-api.js).
  if (r === "platform") return platformRequest(req, m, key);
  if (remote && r === "login" && m === "POST") {
    const body = await req.json();
    const id = String(body.id || "").trim().toLowerCase();
    const failure = fails.get(id) || { n: 0, t: 0 };
    if (failure.n >= 5 && Date.now() - failure.t < 300000) return J({ error: "Too many attempts. Try again in 5 minutes." }, 429);
    const phone = id.includes("@") ? "" : np(id);
    const d = await loadLoginDb(id.includes("@") ? id : "", phone, () => ({ tickets: SEED, members: [], invites: [], meetings: [] }));
    const member = d.members.find((item) => item.email === id || (phone && np(item.phone) === phone));
    if (!member || !(await verifyPassword(String(body.password || ""), member.pw))) {
      // Keep the lockout table bounded so a flood of made-up identifiers cannot exhaust memory.
      if (fails.size > 5000) for (const [entry, value] of fails) if (Date.now() - value.t > 300000) fails.delete(entry);
      fails.set(id, { n: failure.n + 1, t: Date.now() });
      return J({ error: "Invalid email/phone or password" }, 401);
    }
    if (member.status === "disabled") return J({ error: "This account is disabled. Please contact an admin." }, 403);
    fails.delete(id);
    const sessionToken = uid() + "." + Date.now();
    await createLoginSession(member.id, sessionToken);
    return J({ key: sessionToken });
  }
  if (remote && !key && r === "db" && m === "GET") {
    let memberCount;
    try {
      memberCount = await getWorkspaceMemberCount();
    } catch (error) {
      if (!/"code"\s*:\s*"PGRST002"/.test(String(error?.message || error))) throw error;
      console.warn("Supabase schema cache is temporarily unavailable; showing sign-in while it recovers.");
      return J({ loginRequired: true });
    }
    if (memberCount > 0) return J({ loginRequired: true });
    if (!process.env.ADMIN_EMAIL || !pwOk(process.env.ADMIN_PASSWORD)) return J({ setup: true });
  }
  let publicFlow = "";
  let publicBody = {};
  let publicToken = "";
  if (remote && !key) {
    if (r === "invite" && m === "GET") {
      publicFlow = "invite";
      publicToken = u.searchParams.get("t") || "";
    } else if (r === "accept" && m === "POST") {
      publicFlow = "accept";
      publicBody = await req.clone().json();
      publicToken = String(publicBody.token || "");
    } else if (r === "forgot" && m === "POST") {
      publicFlow = "forgot";
      publicBody = await req.clone().json();
    } else if (r === "reset" && m === "POST") {
      publicFlow = "reset";
      publicBody = await req.clone().json();
      publicToken = String(publicBody.token || "");
    } else if (r === "google-meet" && m === "GET" && u.searchParams.get("action") === "callback") {
      publicFlow = "oauth";
      publicToken = u.searchParams.get("state") || "";
    } else if (r !== "db" || m !== "GET") {
      return J({ error: "denied" }, 401);
    }
  }
  const requestedProject = u.searchParams.get("project");
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(u.searchParams.get("limit") || "100", 10) || 100));
  const boundedOffset = (value) => Math.min(2147483647, Math.max(0, Number.parseInt(value || "0", 10) || 0));
  const safePageOffset = boundedOffset(
    (r === "tickets" ? u.searchParams.get("offset") : u.searchParams.get("ticketOffset")) || "0",
  );
  const collectionLimit = Math.min(200, Math.max(1, Number.parseInt(u.searchParams.get("limit") || "100", 10) || 100));
  const collectionOffset = boundedOffset(u.searchParams.get("offset"));
  let scopedBody = publicBody;
  if (remote && key && m === "POST" && !["upload", "meeting-recording", "meeting-task-file"].includes(r)) {
    scopedBody = await req.clone().json();
  }
  let collection = "";
  let rangeStart = "";
  let rangeEnd = "";
  let recordId = "";
  if (r === "db" && m === "GET") collection = "overview";
  if (r === "files" && m === "GET") collection = "files";
  if (r === "activity" && m === "GET") collection = "audit";
  if (r === "meetings") {
    collection = "meetings";
    if (m === "GET") {
      const month = u.searchParams.get("month") || "";
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        const [year, monthNumber] = month.split("-").map(Number);
        rangeStart = `${month}-01`;
        rangeEnd = `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, "0")}`;
      }
    } else {
      recordId = String(scopedBody.id || "");
      if (scopedBody.action === "notes") rangeStart = String(scopedBody.occurrenceDate || "");
    }
  }
  if (r === "meeting-notes") {
    collection = "meeting-notes";
    if (m === "GET") {
      rangeStart = u.searchParams.get("from") || "";
      rangeEnd = u.searchParams.get("to") || "";
      if (!rangeStart && !rangeEnd) {
        const month = u.searchParams.get("month") || "";
        if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
          const [year, monthNumber] = month.split("-").map(Number);
          rangeStart = `${month}-01`;
          rangeEnd = `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, "0")}`;
        }
      } else {
        const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(new Date(`${value}T00:00:00Z`).getTime()) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
        if (!validDate(rangeStart) || !validDate(rangeEnd) || rangeStart > rangeEnd || (new Date(`${rangeEnd}T00:00:00Z`) - new Date(`${rangeStart}T00:00:00Z`)) / 864e5 > 366) {
          return J({ error: "Enter a valid report range of no more than one year" }, 400);
        }
      }
    } else recordId = String(scopedBody.noteId || scopedBody.id || scopedBody.meetingId || "");
  }
  if (r === "meeting-recording") {
    collection = "meeting-notes";
    if (m === "GET") recordId = u.searchParams.get("id") || "";
    else if (m === "POST") {
      const formData = await req.clone().formData();
      recordId = String(formData.get("noteId") || "");
    }
  }
  if (r === "meeting-task-file") {
    collection = "meeting-notes";
    if (m === "GET") recordId = u.searchParams.get("note") || "";
    else if (m === "POST") recordId = String((await req.clone().formData()).get("noteId") || "");
  }
  if (r === "file" && m === "GET") {
    collection = "files";
    recordId = path.basename(u.searchParams.get("f") || "");
  }
  if (r === "filedel" && m === "POST") {
    collection = "files";
    recordId = String(scopedBody.id || "");
  }
  if (["upload", "addlink"].includes(r) && m === "POST") collection = "files";
  let d;
  if (publicFlow) {
    const id = String(publicBody.id || "").trim().toLowerCase();
    const phone = id.includes("@") ? "" : np(id);
    d = await loadPublicFlowDb(publicFlow, publicToken, id.includes("@") ? id : "", phone);
    d._publicFlow = publicFlow;
    if (!d._publicFlowFound) {
      if (publicFlow === "forgot") return J({ ok: true });
      if (publicFlow === "reset") return J({ error: "This reset link is invalid or has expired." }, 400);
      if (publicFlow === "oauth") {
        const destination = new URL("/", siteUrl(u.origin));
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", "state");
        return Response.redirect(destination);
      }
      return J({ error: "Invalid or expired invite" }, 404);
    }
  } else {
    d = await load(key ? {
      sessionToken: key,
      projectId: requestedProject,
      ticketOffset: safePageOffset,
      ticketLimit: pageSize,
      collection,
      rangeStart,
      rangeEnd,
      collectionOffset,
      collectionLimit: r === "meeting-notes" ? Math.min(collectionLimit, 50) : collectionLimit,
      recordId,
    } : undefined);
  }
  if (d._scopeUnauthorized) return J({ error: "denied" }, 401);
  if (d._scopeForbidden) return J({ error: "You are not a member of this project" }, 403);
  d.audit = d.audit || []; d.resets = d.resets || []; d.files = d.files || []; d.meetings = d.meetings || []; d.meetingNotes = d.meetingNotes || [];
  d.meetingEditRequests = d.meetingEditRequests || [];
  d.meetings.forEach((meeting) => { if (!meeting.projectId) meeting.projectId = "rewaldo"; });
  if (!d.v2) await migrate(d);
  if (!d.v3) {
    const cm = { "Version Chain Management Docs": "Release & Version Docs", "Issue Report Docs": "Bug & Issue Reports" };
    d.tickets.forEach((t) => { if (t.status === "Done") t.status = "Completed"; });
    d.files.forEach((x) => { x.cat = cm[x.cat] || x.cat; });
    d.v3 = true; await save(d);
  }
  if (!d.v4) {
    const cm = {
      "Requirements & Specifications": "Requirements & Design",
      "Architecture & Design": "Requirements & Design",
      "Bug & Issue Reports": "Reports & Releases",
      "Test Cases & QA Reports": "Reports & Releases",
      "Release & Version Docs": "Reports & Releases",
      "Deployment & Runbooks": "Reports & Releases",
      "User Manuals & Guides": "Guides & Communication",
      "Client Communication": "Guides & Communication",
      "Other Docs": "Other",
    };
    d.files.forEach((x) => { x.cat = cm[x.cat] || (CATS.includes(x.cat) ? x.cat : "Other"); });
    d.v4 = true; await save(d);
  }
  if (!Array.isArray(d.projects)) {
    const legacy = {
      id: "rewaldo",
      name: "Rewaldo",
      tickets: d.tickets || SEED,
      files: d.files || [],
      audit: d.audit || [],
      members: d.members.map((member) => ({ memberId: member.id, role: member.role || "Developer", status: "active" })),
    };
    d.projects = [legacy];
    delete d.tickets; delete d.files; delete d.audit;
    d.projects.push({ id: "docutect", name: "DocuTect", tickets: [], files: [], audit: [], members: d.members.filter((member) => member.role === "Admin").map((member) => ({ memberId: member.id, role: "Admin", status: "active" })) });
    await save(d);
  }
  d.projects.forEach((x) => {
    x.tickets = x.tickets || []; x.files = x.files || []; x.audit = x.audit || [];
    if (!Array.isArray(x.members)) {
      const existingTeam = x.id === "rewaldo" ? d.members : d.members.filter((member) => member.role === "Admin");
      x.members = existingTeam.map((member) => ({ memberId: member.id, role: member.role || "Admin", status: "active" }));
    }
  });
  d.organizations = d.organizations || [];
  // Signed-in and public-flow requests load only the caller's slice of the workspace, so a missing
  // "solexes" row there does not mean it is missing from the database. Only a full, unscoped load may
  // create the default organization; otherwise re-inserting it on every save is rejected as a conflict.
  const scopedLoad = !!(key || d._publicFlow);
  let defaultOrganization = d.organizations.find((item) => item.id === "solexes")
    || (scopedLoad ? d.organizations[0] : null);
  if (!defaultOrganization) {
    defaultOrganization = {
      id: "solexes",
      name: "My Company",
      adminIds: [...new Set(d.projects.flatMap((item) => item.members.filter((entry) => entry.role === "Admin" && entry.status !== "disabled").map((entry) => entry.memberId)))],
    };
    if (!scopedLoad) d.organizations.push(defaultOrganization);
  }
  d.projects.forEach((item) => {
    if (!item.organizationId) item.organizationId = defaultOrganization.id;
    const organization = d.organizations.find((entry) => entry.id === item.organizationId);
    if (organization) {
      organization.adminIds = [...new Set([...(organization.adminIds || []), ...item.members.filter((entry) => entry.role === "Admin" && entry.status !== "disabled").map((entry) => entry.memberId)])];
    }
  });
  if (!d.v6) { d.v6 = true; await save(d); }
  d.invites = d.invites || [];
  d.invites.forEach((invite) => { invite.projectId = invite.projectId || "rewaldo"; });
  if (!d.v5) { d.v5 = true; await save(d); }
  let project = d.projects.find((x) => x.id === requestedProject) || d.projects[0];
  if (requestedProject && !d.projects.some((x) => x.id === requestedProject)) return J({ error: "Project not found" }, 404);
  // Public flows (forgot password, reset, invite) load only the rows they need, so they may have no project.
  if (!project) project = { id: "", name: "", members: [], tickets: [], files: [], audit: [] };
  d.resets = d.resets || [];
  // Bootstrap the first admin only from a full, unscoped workspace load. A scoped public-flow load (for
  // example "forgot password" for an unknown email) also has zero members but the workspace is not empty.
  if (!d._publicFlow && !key && !d.members.length && process.env.ADMIN_EMAIL && pwOk(process.env.ADMIN_PASSWORD)) {
    const m = { id: uid().slice(0, 8), name: process.env.ADMIN_NAME || "Admin", email: process.env.ADMIN_EMAIL.trim().toLowerCase(), phone: "", pw: hash(process.env.ADMIN_PASSWORD), role: "Admin", sessions: [] };
    d.members.push(m);
    d.projects.forEach((x) => { x.members.push({ memberId: m.id, role: "Admin", status: "active" }); });
    d.organizations.forEach((organization) => { organization.adminIds = [...new Set([...(organization.adminIds || []), m.id])]; });
    claim(d, m); await save(d);
  }
  // `key` is "" when the browser sends an empty x-key header; keep account strictly an object or null.
  const account = (key && d.members.find((x) => x.status !== "disabled" && (x.key === key || (x.sessions || []).some((v) => v === key && live(v))))) || null;
  if (!requestedProject && account) project = d.projects.find((x) => x.members.some((entry) => entry.memberId === account.id && entry.status !== "disabled")) || project;
  d._activeProject = project; d._activeProjectId = project.id;
  d.tickets = project.tickets; d.files = project.files; d.audit = project.audit;
  const membership = account && project.members.find((x) => x.memberId === account.id && x.status !== "disabled");
  const me = membership ? { ...account, role: membership.role } : null;
  // All of one week's notes for this project (its meetings and its "Weekly tasks" card), loaded on their
  // own so tasks can move between the card and a meeting of that week in one save.
  const loadWeekNotes = async (date) => {
    const monday = taskListMonday(date);
    if (!monday) return null;
    const w = await load(key ? {
      sessionToken: key, projectId: project.id, ticketOffset: safePageOffset, ticketLimit: pageSize,
      collection: "meeting-notes", rangeStart: monday, rangeEnd: addDaysYmd(monday, 6), collectionOffset: 0, collectionLimit: 50, recordId: "",
    } : undefined);
    if (!w || w._scopeUnauthorized || w._scopeForbidden) return null;
    w.meetingNotes = w.meetingNotes || [];
    const weekProject = (w.projects || []).find((item) => item.id === project.id);
    if (!weekProject) return null;
    w._activeProject = weekProject; w._activeProjectId = weekProject.id;
    w.tickets = weekProject.tickets || []; w.files = weekProject.files || []; w.audit = weekProject.audit || [];
    return w;
  };
  // A suspended company's members can only sign out until the platform operator reactivates it.
  if (me && !["logout", "logoutall"].includes(r) && !isPlatformAdmin(account.email) && await tenantSuspended(project.organizationId)) {
    return J({ error: "This company workspace is suspended. Please contact LoopDesk support.", suspended: true }, 403);
  }
  const meetingMemberships = account ? project.members
    .filter((entry) => entry.memberId === account.id && entry.status !== "disabled") : [];
  const canUseMeetings = !!meetingMemberships?.some((entry) => entry.role !== "Client");
  const canManageMeetings = !!meetingMemberships?.some((entry) => entry.role === "Admin");
  try {
    if (r === "google-meet" && m === "GET" && u.searchParams.get("action") === "callback") {
      const state = u.searchParams.get("state") || "";
      const pendingStates = Array.isArray(d.googleOAuthStates) ? d.googleOAuthStates : [];
      const pending = pendingStates.find((item) => item.state === state && item.expiresAt > Date.now());
      const pendingProject = pending && d.projects.find((item) => item.id === pending.projectId);
      const pendingMembership = pendingProject?.members.find((entry) => entry.memberId === pending.memberId && entry.role === "Admin" && entry.status !== "disabled");
      const pendingMember = d.members.find((member) => member.id === pending?.memberId && member.status !== "disabled");
      d.googleOAuthStates = pendingStates.filter((item) => item.state !== state);
      await save(d);
      const destination = new URL("/", siteUrl(u.origin));
      if (!pending || !pendingMembership || !pendingMember || u.searchParams.has("error") || !u.searchParams.get("code")) {
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", pending ? pendingMembership ? "consent" : "permission" : "state");
        return Response.redirect(destination);
      }
      if (!googleOAuthConfigured()) {
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", "configuration");
        return Response.redirect(destination);
      }
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          code: u.searchParams.get("code"),
          grant_type: "authorization_code",
          redirect_uri: googleRedirectUri(u.origin),
        }),
        cache: "no-store",
      });
      const tokens = await tokenResponse.json();
      if (!tokenResponse.ok || !tokens.access_token) {
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", "token");
        return Response.redirect(destination);
      }
      const profileResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        cache: "no-store",
      });
      const profile = profileResponse.ok ? await profileResponse.json() : {};
      if (!profile.email) {
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", "profile");
        return Response.redirect(destination);
      }
      const currentCalendar = googleCalendarForOrganization(d, pendingProject.organizationId);
      const previousToken = String(profile.email || "").toLowerCase() === String(currentCalendar?.email || "").toLowerCase()
        ? currentCalendar?.refreshToken
        : "";
      if (!tokens.refresh_token && !previousToken) {
        destination.searchParams.set("google-meet", "error");
        destination.searchParams.set("reason", "refresh-token");
        return Response.redirect(destination);
      }
      d.googleCalendars = {
        ...(d.googleCalendars || {}),
        [pendingProject.organizationId]: {
          organizationId: pendingProject.organizationId,
          refreshToken: tokens.refresh_token ? sealGoogleToken(tokens.refresh_token) : previousToken,
          email: String(profile.email || ""),
          connectedBy: pending.memberId,
          connectedAt: new Date().toISOString(),
        },
      };
      await save(d);
      destination.searchParams.set("google-meet", "connected");
      return Response.redirect(destination);
    }
    if (m === "GET" && r === "db") {
      if (!d.members.length) return J({ setup: true });
      if (!me) return J({ error: account ? "You are not a member of this project" : "denied" }, account ? 403 : 401);
      // Main companies (tenants) and their child organizations (departments / sub-companies).
      const orgMeta = await loadOrgMeta(d.organizations.map((item) => item.id));
      // The DocuTect project always sits directly under its main company, never in a department.
      const misplaced = d.projects.filter((item) => isDocutectProject(item) && orgMeta.get(item.organizationId)?.parentId);
      if (misplaced.length) {
        misplaced.forEach((item) => {
          const fromId = item.organizationId, toId = orgMeta.get(fromId).parentId;
          const calendar = item.id === project.id && googleCalendarForOrganization(d, fromId);
          if (calendar?.refreshToken && !googleCalendarForOrganization(d, toId)) d.googleCalendars = { ...(d.googleCalendars || {}), [toId]: { ...calendar, organizationId: toId } };
          item.organizationId = toId;
          if (item.id === project.id) log(d, "LoopDesk", "Moved project", `${d.organizations.find((o) => o.id === fromId)?.name || "Department"} → directly under ${d.organizations.find((o) => o.id === toId)?.name || "the company"}`);
        });
        try { await save(d); } catch (error) { console.warn("Could not move DocuTect under its company:", error?.message || error); }
      }
      const projects = d.projects.filter((x) => x.members.some((entry) => entry.memberId === account.id && entry.status !== "disabled")).map(({ id, name, organizationId }) => ({ id, name, organizationId: organizationId || defaultOrganization.id }));
      const organizationRows = d.organizations
        .filter((organization) => (organization.adminIds || []).includes(account.id) || projects.some((item) => d.projects.find((projectItem) => projectItem.id === item.id)?.organizationId === organization.id))
        .map(({ id, name, adminIds }) => ({ id, name, canCreateProject: (adminIds || []).includes(account.id) }));
      const organizations = organizationRows.map((item) => {
        const meta = orgMeta.get(item.id);
        const parentId = meta?.parentId || "";
        const parent = parentId && d.organizations.find((entry) => entry.id === parentId);
        const tenantAdmin = (d.organizations.find((entry) => entry.id === (parentId || item.id))?.adminIds || []).includes(account.id);
        return { ...item, parentId, kind: parentId ? meta.kind : "tenant", status: meta?.status || "active", parentName: parent?.name || "", canCreateProject: item.canCreateProject || (!!parentId && tenantAdmin), canAddChild: !parentId && tenantAdmin };
      });
      const elevatedMeetingRole = ["Admin", "Collaborator"].includes(me.role);
      const editGrant = d.meetingEditRequests.find((item) => item.projectId === project.id && item.memberId === account.id && item.status === "approved" && item.expiresAt > Date.now());
      const meetingEditRequests = d.meetingEditRequests.filter((item) => item.projectId === project.id && (me.role === "Admin" ? true : item.memberId === account.id));
      const meetingEditAccess = elevatedMeetingRole || !!editGrant;
      const meetingEditAccessExpiresAt = editGrant ? editGrant.expiresAt : null;
      if (me.role === "Client") {
        // Give tickets raised before per-client numbering (or raised by staff on the client's behalf)
        // their client serial once. A failed write only delays this to the next load.
        try {
          if (await assignClientRefs(d, project.id, me.id)) await save(d);
        } catch (error) {
          console.warn("Could not assign client ticket numbers:", error?.message || error);
        }
        const mine = d.tickets.filter((t) => t.createdBy === me.id);
        return J({ me: pub(me), projects, organizations, projectId: project.id, canUseMeetings, canManageMeetings, meetingEditAccess, meetingEditAccessExpiresAt, meetingEditRequests, tickets: mine.map((t) => ({ id: t.id, clientRef: t.clientRef, type: t.type, date: t.date, by: t.by, title: t.title, details: t.details, resolution: t.resolution, notes: t.notes, closed: t.closed, createdBy: t.createdBy, status: ["Completed", "Reopened"].includes(t.status) ? t.status : "In Progress" })), ticketPagination: { offset: d._scope?.ticket_offset || 0, limit: d._scope?.ticket_limit || d.tickets.length, total: d._scope?.ticket_total ?? d.tickets.length, hasMore: (d._scope?.ticket_offset || 0) + d.tickets.length < (d._scope?.ticket_total ?? d.tickets.length) }, members: [], invites: [], audit: [], files: d.files.filter((x) => mine.some((t) => t.id === x.ticket)) });
      }
      const members = project.members.map((entry) => {
        const member = d.members.find((x) => x.id === entry.memberId);
        return member ? { ...pub(member), role: entry.role, status: entry.status === "disabled" || member.status === "disabled" ? "disabled" : "active" } : null;
      }).filter(Boolean);
      const googleCalendar = googleCalendarForOrganization(d, project.organizationId);
      const myTickets = visibleTickets(d.tickets, me);
      const ticketTotal = limitedToOwnTickets(me) && !remote ? myTickets.length : d._scope?.ticket_total ?? myTickets.length;
      return J({ me: pub(me), projects: projects.map((item) => { const projectItem = d.projects.find((entry) => entry.id === item.id); return { ...item, organizationId: projectItem?.organizationId || defaultOrganization.id }; }), organizations, projectId: project.id, canUseMeetings, canManageMeetings, meetingEditAccess, meetingEditAccessExpiresAt, meetingEditRequests, isPlatformAdmin: isPlatformAdmin(account.email), googleCalendarConfigured: googleOAuthConfigured(), pushPublicKey: pushPublicKey(), googleCalendarConnected: !!googleCalendar?.refreshToken, googleCalendarEmail: me.role === "Admin" ? googleCalendar?.email || "" : "", nameAliases: project.nameAliases || {}, tickets: myTickets, ticketPagination: { offset: d._scope?.ticket_offset || 0, limit: d._scope?.ticket_limit || myTickets.length, total: ticketTotal, hasMore: (d._scope?.ticket_offset || 0) + myTickets.length < ticketTotal }, members, invites: me.role === "Admin" ? d.invites.filter((x) => x.projectId === project.id) : [], audit: me.role === "Admin" ? d.audit.slice(0, 300) : [], files: visibleFiles(d.files, d.tickets, me) });
    }
    if (m === "GET" && r === "invite") {
      const i = d.invites.find((x) => x.token === u.searchParams.get("t"));
      const inviteProject = i && d.projects.find((x) => x.id === i.projectId);
      if (!i || !inviteProject) return J({ error: "Invalid or expired invite" }, 404);
      const org = await organizationPath(d.organizations, inviteProject.organizationId);
      return J({ email: i.email, role: i.role, projectId: inviteProject.id, projectName: inviteProject.name, ...org, invitedBy: i.invitedByName || "", existing: d.members.some((x) => x.email === i.email) });
    }
    if (m === "GET" && r === "file") {
      if (!me) return J({ error: account ? "You are not a member of this project" : "denied" }, account ? 403 : 401);
      const f = path.basename(u.searchParams.get("f") || "");
      if (!d.files.some((x) => x.id === f)) return J({ error: "missing" }, 404);
      const ownsFileTicket = d._scope?.file_authorized ?? d.files.some((item) =>
        item.id === f && d.tickets.some((ticket) => ticket.id === item.ticket && ticket.createdBy === me.id));
      if (me.role === "Client" && !ownsFileTicket) return J({ error: "denied" }, 403);
      if (limitedToOwnTickets(me)) {
        const fileTicket = d.files.find((item) => item.id === f)?.ticket;
        const access = fileTicket ? await loadTicketAccess(project.id, fileTicket, d.tickets) : null;
        if (access && !ownsTicket(access, me.id)) return J({ error: "denied" }, 403);
      }
      const buf = await getFile(f);
      if (!buf) return J({ error: "missing" }, 404);
      return new Response(buf, { headers: { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(u.searchParams.get("n") || f)}` } });
    }
    if (r === "meetings" && m === "GET") {
      if (!canUseMeetings) return J({ error: "Team access required" }, account ? 403 : 401);
      const month = u.searchParams.get("month") || "";
      if (!/^\d{4}-\d{2}$/.test(month)) return J({ error: "Invalid calendar month" }, 400);
      const [year, monthNumber] = month.split("-").map(Number);
      if (monthNumber < 1 || monthNumber > 12) return J({ error: "Invalid calendar month" }, 400);
      const from = `${month}-01`, lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      const to = `${month}-${String(lastDay).padStart(2, "0")}`;
      const results = [];
      d.meetings.filter((meeting) => meeting.projectId === project.id).forEach((meeting) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(meeting.date) || !Number.isFinite(new Date(`${meeting.date}T00:00:00Z`).getTime())) return;
        const { occurrences = {}, ...base } = meeting;
        if (meeting.date >= from && meeting.date <= to) {
          const saved = occurrences[meeting.date] || {};
          results.push({ ...base, weekly: false, occurrenceDate: meeting.date, notes: saved.notes || "", participantSummaries: saved.participantSummaries || [], notesUpdatedAt: saved.updatedAt || "" });
        }
      });
      return J({
        meetings: results.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)),
        pagination: {
          offset: d._scope?.collection_offset || 0,
          limit: d._scope?.collection_limit || results.length,
          total: d._scope?.collection_total ?? results.length,
          hasMore: (d._scope?.collection_offset || 0) + results.length < (d._scope?.collection_total ?? results.length),
        },
      });
    }
    if (r === "google-meet" && m === "GET" && u.searchParams.get("action") === "status") {
      if (!canManageMeetings) return J({ error: "Project admin access required" }, 403);
      return J({
        configured: googleOAuthConfigured(),
        connected: !!googleCalendarForOrganization(d, project.organizationId)?.refreshToken,
        email: googleCalendarForOrganization(d, project.organizationId)?.email || "",
      });
    }
    if (r === "meeting-notes" && m === "GET") {
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const elevatedMeetingRole = ["Admin", "Collaborator"].includes(me.role);
      const editGrant = d.meetingEditRequests.find((item) => item.projectId === project.id && item.memberId === account.id && item.status === "approved" && item.expiresAt > Date.now());
      const access = {
        canEdit: elevatedMeetingRole || !!editGrant,
        expiresAt: editGrant?.expiresAt || null,
        requests: d.meetingEditRequests.filter((item) => item.projectId === project.id && (me.role === "Admin" || item.memberId === account.id)),
      };
      const carriedFor = u.searchParams.get("carried") || "", reportMonth = u.searchParams.get("report") || "";
      // Tasks from meetings before a period (week or month) still open when it began: the period's
      // work includes them, like the monthly report does.
      const carriedFrom = u.searchParams.get("carriedFrom") || "";
      if (carriedFrom) {
        const realDate = /^\d{4}-\d{2}-\d{2}$/.test(carriedFrom) && Number.isFinite(new Date(`${carriedFrom}T00:00:00Z`).getTime()) && new Date(`${carriedFrom}T00:00:00Z`).toISOString().slice(0, 10) === carriedFrom;
        if (!realDate) return J({ error: "Choose a week or month" }, 400);
        const rows = (await loadMeetingTaskRows(project.id, carriedFrom)) ||
          rowsOfNotes(d.meetingNotes.filter((note) => note.projectId === project.id && note.date <= carriedFrom));
        const visibleRows = limitedToOwnTickets(me) ? rows.filter((row) => taskVisibleTo(row.task, me)) : rows;
        return J({ ...access, tasks: carriedOverTasks(visibleRows, { id: "", date: carriedFrom, createdAt: `${carriedFrom}T00:00:00.000Z` }) });
      }
      if (carriedFor || reportMonth) {
        const validDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
        if (carriedFor && !validDay(u.searchParams.get("date") || "")) return J({ error: "Choose a meeting note" }, 400);
        if (reportMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(reportMonth)) return J({ error: "Choose a month" }, 400);
        const upTo = carriedFor ? u.searchParams.get("date") : `${reportMonth}-31`;
        const rows = (await loadMeetingTaskRows(project.id, upTo)) ||
          rowsOfNotes(d.meetingNotes.filter((note) => note.projectId === project.id && note.date <= upTo));
        // A Developer sees only their own tasks, as in the notes themselves.
        const visibleRows = limitedToOwnTickets(me) ? rows.filter((row) => isTaskAssignee(row.task, account.id) || row.task.createdBy === account.id) : rows;
        if (carriedFor) {
          const tasks = carriedOverTasks(visibleRows, { id: carriedFor, date: u.searchParams.get("date"), createdAt: u.searchParams.get("at") || "" });
          return J({ ...access, tasks });
        }
        const team = project.members.map((entry) => d.members.find((member) => member.id === entry.memberId)).filter(Boolean);
        return J({ ...access, report: monthlyReport(visibleRows, reportMonth, team) });
      }
      // The database returns one page of the period with its total; local storage returns the whole period.
      const notesPage = (list) => d._scope ? {
        offset: d._scope.collection_offset || 0,
        limit: d._scope.collection_limit || list.length,
        total: d._scope.collection_total ?? list.length,
        hasMore: (d._scope.collection_offset || 0) + d.meetingNotes.length < (d._scope.collection_total ?? d.meetingNotes.length),
      } : { offset: 0, limit: list.length, total: list.length, hasMore: false };
      const month = u.searchParams.get("month") || "";
      const from = u.searchParams.get("from") || "", to = u.searchParams.get("to") || "";
      if (from || to) {
        const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(new Date(`${value}T00:00:00Z`).getTime()) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
        if (!validDate(from) || !validDate(to) || from > to || (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 864e5 > 366) return J({ error: "Enter a valid report range of no more than one year" }, 400);
        const list = d.meetingNotes.filter((note) => note.projectId === project.id && note.date >= from && note.date <= to).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
        return J({ ...access, notes: list.map((note) => visibleNote(note, me)), pagination: notesPage(list) });
      }
      if (!/^\d{4}-\d{2}$/.test(month) || Number(month.slice(5)) < 1 || Number(month.slice(5)) > 12) return J({ error: "Invalid notes month" }, 400);
      const list = d.meetingNotes.filter((note) => note.projectId === project.id && note.date.startsWith(month)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return J({ ...access, notes: list.map((note) => visibleNote(note, me)), pagination: notesPage(list) });
    }
    if (r === "files" && m === "GET") {
      return J({
        files: visibleFiles(d.files, d.tickets, me),
        pagination: {
          offset: d._scope?.collection_offset || 0,
          limit: d._scope?.collection_limit || d.files.length,
          total: d._scope?.collection_total ?? d.files.length,
          hasMore: (d._scope?.collection_offset || 0) + d.files.length < (d._scope?.collection_total ?? d.files.length),
        },
      });
    }
    if (r === "activity" && m === "GET") {
      if (me.role !== "Admin") return J({ error: "Admin only" }, 403);
      return J({
        audit: d.audit,
        pagination: {
          offset: d._scope?.collection_offset || 0,
          limit: d._scope?.collection_limit || d.audit.length,
          total: d._scope?.collection_total ?? d.audit.length,
          hasMore: (d._scope?.collection_offset || 0) + d.audit.length < (d._scope?.collection_total ?? d.audit.length),
        },
      });
    }
    if (r === "meeting-recording" && m === "GET") {
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const note = d.meetingNotes.find((item) => item.id === u.searchParams.get("id") && item.projectId === project.id);
      const clipIndex = Number(u.searchParams.get("clip") || 0);
      if (!Number.isInteger(clipIndex) || clipIndex < 0) return J({ error: "Invalid recording clip" }, 400);
      const clip = note?.audioFiles?.[clipIndex] || (clipIndex === 0 ? note?.audioFile : null);
      if (!clip) return J({ error: "Recording not found" }, 404);
      const audio = await getFile(clip.id);
      if (!audio) return J({ error: "Recording file is missing" }, 404);
      return new Response(audio, { headers: { "Content-Type": clip.type || "audio/webm", "Content-Disposition": `inline; filename="${clip.name}"`, "Cache-Control": "private, no-store" } });
    }
    if (r === "meeting-task-file" && m === "GET") {
      // A file attached to a meeting task: for whoever may see that task.
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const note = d.meetingNotes.find((item) => item.id === u.searchParams.get("note") && item.projectId === project.id);
      const task = note && (note.tasks || []).find((item) => item.id === u.searchParams.get("task"));
      const file = task && taskVisibleTo(task, me) && (task.attachments || []).find((item) => item.id === u.searchParams.get("f"));
      if (!file) return J({ error: "Attachment not found" }, 404);
      // A time-limited link the browser uses directly (images, video streaming, big downloads).
      if (u.searchParams.get("link")) return J({ url: await fileViewUrl(path.basename(file.id)), name: file.name, type: file.type || "", kind: taskFileKind(file.name) });
      const buf = await getFile(path.basename(file.id));
      if (!buf) return J({ error: "The file is missing" }, 404);
      return new Response(buf, { headers: { "Content-Type": file.type || "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`, "Cache-Control": "private, no-store" } });
    }
    if (r === "analytics" && m === "GET") {
      // Dashboard analytics cover every ticket in the project, not just the page the table loaded.
      if (!me || me.role === "Client") return J({ error: "Team access required" }, 403);
      const rows = (await loadTicketSummaries(project.id)) || project.tickets.map((t) => ({
        id: t.id, type: t.type, status: t.status, title: t.title, date: t.date, deadline: t.deadline,
        priority: t.priority, closed: t.closed, assignees: t.assignees || [], raisedBy: t.raisedBy,
      }));
      return J({ tickets: visibleTickets(rows, me).map(({ raisedBy, ...row }) => row), generatedAt: new Date().toISOString() });
    }
    if (r === "tickets" && m === "GET") {
      const myTickets = visibleTickets(d.tickets, me);
      const total = limitedToOwnTickets(me) && !remote ? myTickets.length : d._scope?.ticket_total ?? myTickets.length;
      return J({
        tickets: myTickets,
        pagination: {
          offset: d._scope?.ticket_offset || 0,
          limit: d._scope?.ticket_limit || myTickets.length,
          total,
          hasMore: (d._scope?.ticket_offset || 0) + myTickets.length < total,
        },
      });
    }
    if (m !== "POST") return J({ error: "not found" }, 404);
    if (r === "google-meet") {
      if (!canManageMeetings) return J({ error: "Project admin access required" }, 403);
      const b = await req.json();
      if (b.action === "disconnect") {
        const calendars = { ...(d.googleCalendars || {}) };
        delete calendars[project.organizationId];
        d.googleCalendars = calendars;
        await save(d);
        return J({ ok: true });
      }
      if (b.action !== "connect") return J({ error: "Invalid Google Meet action" }, 400);
      if (!googleOAuthConfigured()) return J({ error: "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment before connecting Google Calendar." }, 400);
      const state = uid();
      d.googleOAuthStates = (d.googleOAuthStates || []).filter((item) => item.expiresAt > Date.now()).slice(-9);
      d.googleOAuthStates.push({ state, memberId: account.id, projectId: project.id, expiresAt: Date.now() + 10 * 60 * 1000 });
      await save(d);
      const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authorizationUrl.search = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        redirect_uri: googleRedirectUri(u.origin),
        response_type: "code",
        scope: "openid email https://www.googleapis.com/auth/calendar.events",
        access_type: "offline",
        prompt: "consent",
        state,
      }).toString();
      return J({ ok: true, authorizationUrl: authorizationUrl.toString() });
    }
    const chk = (b) => {
      if (!b.name) return "Name is required";
      if (!pwOk(b.password)) return PWMSG;
      if (d.members.some((x) => np(x.phone) && np(x.phone) === np(b.phone))) return "Phone number already in use";
      return "";
    };
    if (r === "accept") {
      const b = await req.json(), i = d.invites.find((x) => x.token === b.token);
      if (!i) return J({ error: "Invalid invite" }, 404);
      const inviteProject = d.projects.find((x) => x.id === i.projectId);
      if (!inviteProject) return J({ error: "The invited project no longer exists" }, 404);
      if (inviteProject.members.some((x) => d.members.find((member) => member.id === x.memberId)?.email === i.email)) return J({ error: "This account is already a member of the project" }, 400);
      let member = d.members.find((x) => x.email === i.email);
      if (member) {
        if (member.status === "disabled") return J({ error: "This account is disabled. Contact an administrator." }, 403);
        if (!(await verifyPassword(String(b.password || ""), member.pw))) return J({ error: "Incorrect account password" }, 403);
      } else {
        const e = chk(b); if (e) return J({ error: e }, 400);
        member = { id: uid().slice(0, 8), name: String(b.name).trim(), email: i.email.toLowerCase(), phone: np(b.phone), pw: hash(b.password), role: i.role, sessions: [] };
        d.members.push(member);
      }
      inviteProject.members.push({ memberId: member.id, role: i.role, status: "active" });
      const k = uid() + "." + Date.now(); member.sessions = [...(member.sessions || []), k].slice(-5);
      if (inviteProject === project && !d._publicFlow) claim(d, member);
      d.invites = d.invites.filter((x) => x !== i); await save(d);
      return J({ key: k, projectId: inviteProject.id });
    }
    if (r === "forgot") {
      const b = await req.json(), id = String(b.id || "").trim().toLowerCase(), f = fails.get("f" + id) || { n: 0, t: 0 };
      if (f.n >= 3 && Date.now() - f.t < 900000) return J({ ok: true });
      fails.set("f" + id, { n: f.n + 1, t: Date.now() });
      const m = d.members.find((x) => x.email === id || (!id.includes("@") && np(x.phone) && np(x.phone) === np(id)));
      if (m && m.status !== "disabled") { await resetLink(d, m, u.origin); await save(d); }
      return J({ ok: true });
    }
    if (r === "reset") {
      const b = await req.json(), i = d.resets.find((x) => x.token === b.token && Date.now() - x.at < 3600000);
      if (!i) return J({ error: "This reset link is invalid or has expired." }, 400);
      if (!pwOk(b.password)) return J({ error: PWMSG }, 400);
      const m = d.members.find((x) => x.id === i.id);
      m.pw = hash(b.password); m.sessions = []; delete m.key;
      d.resets = d.resets.filter((x) => x.id !== i.id); log(d, m.name, "Password reset completed"); await save(d);
      return J({ ok: true });
    }
    if (r === "login") {
      const b = await req.json(), id = String(b.id || "").trim().toLowerCase(), f = fails.get(id) || { n: 0, t: 0 };
      if (f.n >= 5 && Date.now() - f.t < 300000) return J({ error: "Too many attempts. Try again in 5 minutes." }, 429);
      const m = d.members.find((x) => x.email === id || (!id.includes("@") && np(x.phone) && np(x.phone) === np(id)));
      if (!m || !(await verifyPassword(String(b.password || ""), m.pw))) { fails.set(id, { n: f.n + 1, t: Date.now() }); log(d, id, "Failed sign-in"); await save(d); return J({ error: "Invalid email/phone or password" }, 401); }
      if (m.status === "disabled") return J({ error: "This account is disabled. Please contact an admin." }, 403);
      fails.delete(id); log(d, m.name, "Signed in");
      const k = uid() + "." + Date.now(); m.sessions = [...(m.sessions || []), k].slice(-5); await save(d);
      return J({ key: k });
    }
    if (!me) return J({ error: "denied" }, 401);
    if (r === "meetings") {
      if (!canUseMeetings) return J({ error: "Team access required" }, 403);
      const activeMembers = project.members
        .filter((entry) => entry.status !== "disabled")
        .map((entry) => d.members.find((member) => member.id === entry.memberId && member.status !== "disabled"))
        .filter(Boolean);
      const b = await req.json();
      const activeMeetingGrant = d.meetingEditRequests.some((item) => item.projectId === project.id && item.memberId === account.id && item.status === "approved" && item.expiresAt > Date.now());
      const canEditMeetingContent = ["Admin", "Collaborator"].includes(me.role) || activeMeetingGrant;
      const canManageAllMeetingContent = ["Admin", "Collaborator"].includes(me.role);
      const canEditMemberContent = (memberId) => canManageAllMeetingContent || (activeMeetingGrant && String(memberId) === account.id);
      if (b.action === "create") {
        const title = String(b.title || "").trim().slice(0, 120), agenda = String(b.agenda || "").trim().slice(0, 3000);
        const date = String(b.date || ""), time = String(b.time || ""), duration = Number(b.duration || 60);
        const timeZone = String(b.timeZone || "UTC");
        const attendeeIds = Array.isArray(b.attendeeIds) ? [...new Set(b.attendeeIds.map(String))] : [];
        const parsedDate = new Date(`${date}T00:00:00Z`);
        try { new Intl.DateTimeFormat("en-US", { timeZone }); }
        catch { return J({ error: "Select a valid meeting time zone" }, 400); }
        if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date ||
          !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isInteger(duration) || duration < 15 || duration > 60) {
          return J({ error: "Enter a title, valid date and time, and a duration between 15 and 60 minutes" }, 400);
        }
        if (attendeeIds.length > 100) return J({ error: "A meeting can have at most 100 invitees" }, 400);
        const eligibleMembers = project.members
          .filter((entry) => entry.status !== "disabled" && entry.role !== "Client")
          .map((entry) => d.members.find((member) => member.id === entry.memberId && member.status !== "disabled"))
          .filter(Boolean);
        const attendees = attendeeIds.map((id) => eligibleMembers.find((member) => member.id === id));
        if (attendees.some((member) => !member)) return J({ error: "One or more selected invitees are not active team members in this project" }, 400);
        const online = b.online === true;
        const roomProvider = online ? String(b.roomProvider || "google-meet") : "";
        let roomName = "", roomUrl = "";
        if (online) {
          if (!["google-meet", "zoom"].includes(roomProvider)) return J({ error: "Select Google Meet or Zoom" }, 400);
          if (b.roomUrl) {
            try {
              const parsedRoomUrl = new URL(String(b.roomUrl));
              const validHost = roomProvider === "google-meet" ? parsedRoomUrl.hostname === "meet.google.com"
                : parsedRoomUrl.hostname === "zoom.us" || parsedRoomUrl.hostname.endsWith(".zoom.us");
              if (parsedRoomUrl.protocol !== "https:" || parsedRoomUrl.username || parsedRoomUrl.password || !validHost) return J({ error: "Paste a valid HTTPS meeting link from the selected conference service" }, 400);
              roomUrl = parsedRoomUrl.toString();
            } catch {
              return J({ error: "Paste a valid HTTPS meeting link from the selected conference service" }, 400);
            }
          }
        }
        const meeting = { id: uid().slice(0, 12), projectId: project.id, title, date, time, duration, agenda, weekly: false, online, roomProvider, roomName, roomUrl, attendees: attendees.map((member) => ({ id: member.id, name: member.name, email: member.email })), roster: eligibleMembers.map((member) => ({ id: member.id, name: member.name, email: member.email })), createdBy: account.id, createdByName: me.name, timeZone, occurrences: {} };
        const calendarConnected = !!googleCalendarForOrganization(d, project.organizationId)?.refreshToken;
        // The organizer is invited too, so the meeting also lands on their own calendar.
        const organizer = d.members.find((member) => member.id === account.id);
        const calendarMeeting = { ...meeting, organizer: organizer?.email ? { name: organizer.name, email: organizer.email } : null };
        let calendarSynced = false, calendarError = "";
        if (online && roomProvider === "google-meet" && calendarConnected && !roomUrl) {
          try {
            const googleEvent = await createGoogleCalendarEvent(d, calendarMeeting, timeZone, project.organizationId, { withMeet: true });
            meeting.roomUrl = googleEvent.meetLink;
            meeting.googleCalendarEventId = googleEvent.eventId;
            calendarSynced = true;
          } catch (error) {
            return J({ error: `Could not create Google Meet room: ${error.message}` }, 502);
          }
        } else if (online && roomProvider === "google-meet" && !roomUrl) {
          return J({ error: "Connect Google Calendar as a project admin to create a Meet room automatically, or paste a Google Meet link." }, 400);
        } else if (calendarConnected) {
          // In-person, Zoom and pasted-link meetings are also put on everyone's Google Calendar. A calendar
          // failure does not block the meeting; the app's own email invitation still goes out.
          try {
            const googleEvent = await createGoogleCalendarEvent(d, calendarMeeting, timeZone, project.organizationId);
            meeting.googleCalendarEventId = googleEvent.eventId;
            calendarSynced = true;
          } catch (error) {
            calendarError = `Google Calendar invitation was not sent: ${error.message}`;
          }
        }
        // Without Google Calendar sync, each invitation email carries a calendar invite (.ics) so the
        // meeting is still added to every invitee's calendar with a reminder.
        if (!calendarSynced) meeting.calendarInviteSent = attendees.length > 0;
        d.meetings.push(meeting); await save(d);
        const invitationResults = await Promise.all(attendees.map((member) => send(
          member.email,
          `Meeting invitation: ${title}`,
          `<p>Hello ${emailHtml(member.name)},</p><p>${emailHtml(me.name)} invited you to the <b>${emailHtml(project.name)}</b> meeting <b>${emailHtml(title)}</b>.</p><p><b>Date:</b> ${emailHtml(date)}<br><b>Time:</b> ${emailHtml(time)}<br><b>Duration:</b> ${duration} minutes</p>${meeting.roomUrl ? `<p><b>Join the online meeting:</b> <a href="${emailHtml(meeting.roomUrl)}">${emailHtml(meeting.roomUrl)}</a></p>` : online ? "<p>The organizer has not added the online meeting link yet. Please contact them for the join link.</p>" : "<p>This meeting is in person.</p>"}${agenda ? `<p><b>Agenda:</b><br>${emailHtml(agenda).replace(/\n/g, "<br>")}</p>` : ""}${calendarSynced ? "<p>This meeting has also been added to your Google Calendar.</p>" : "<p>A calendar invite is attached. Accept it in Gmail/Outlook (or open the invite file) to add this meeting to your calendar with a reminder.</p>"}`,
          calendarSynced ? undefined : { method: "REQUEST", content: meetingIcs(meeting, member, calendarMeeting.organizer) },
        )));
        const sent = invitationResults.filter((result) => result.sent).length;
        const emailErrors = [...new Set(invitationResults.filter((result) => !result.sent).map((result) => result.error))];
        return J({ ok: true, meeting: { ...meeting, occurrenceDate: date, notes: "", participantSummaries: [] }, inviteEmailsSent: sent, inviteEmailsTotal: attendees.length, emailErrors, calendarSynced, calendarConnected, calendarError });
      }
      if (b.action === "participant-tasks") {
        if (!canManageAllMeetingContent) return J({ error: "Only an Admin or Collaborator can email meeting action items" }, 403);
        if (!canEditMeetingContent) return J({ error: "Admin or Collaborator access, or a current one-hour admin approval, is required to email meeting action items" }, 403);
        const meeting = d.meetings.find((item) => item.id === String(b.id || "") && item.projectId === project.id);
        const occurrenceDate = String(b.occurrenceDate || "");
        const occurrence = new Date(`${occurrenceDate}T00:00:00Z`);
        if (!meeting || occurrenceDate !== meeting.date || !Number.isFinite(occurrence.getTime()) || occurrence.toISOString().slice(0, 10) !== occurrenceDate) {
          return J({ error: "Meeting occurrence not found" }, 404);
        }
        const attendee = d.members.find((member) => member.id === String(b.memberId || "") && member.status !== "disabled" && project.members.some((entry) => entry.memberId === member.id && entry.status !== "disabled"));
        if (!attendee?.email) return J({ error: "The identified team member is not on this meeting roster" }, 400);
        const tasks = Array.isArray(b.tasks)
          ? [...new Set(b.tasks.slice(0, 10).map((task) => String(task).trim().slice(0, 500)).filter(Boolean))]
          : [];
        if (!tasks.length) return J({ ok: true, sent: false, skipped: true });

        meeting.occurrences = meeting.occurrences || {};
        const previous = meeting.occurrences[occurrenceDate] || {};
        const emailedTasks = previous.emailedTasks || {};
        const alreadySent = new Set(emailedTasks[attendee.id] || []);
        const newTasks = tasks.filter((task) => !alreadySent.has(task.toLowerCase()));
        if (!newTasks.length) return J({ ok: true, sent: false, skipped: true });

        const taskList = newTasks.map((task) => `<li>${emailHtml(task)}</li>`).join("");
        const result = await send(
          attendee.email,
          `Action items for you: ${meeting.title}`,
          `<p>Hello ${emailHtml(attendee.name)},</p><p>These action items were identified for you during <b>${emailHtml(meeting.title)}</b> on ${emailHtml(occurrenceDate)}:</p><ul>${taskList}</ul><p>Please review and correct these items in the project portal if needed.</p>`
        );
        if (!result.sent) return J({ ok: false, error: result.error || "Could not email the identified member's action items" }, 502);
        emailedTasks[attendee.id] = [...new Set([...alreadySent, ...newTasks.map((task) => task.toLowerCase())])].slice(-50);
        meeting.occurrences[occurrenceDate] = { ...previous, emailedTasks };
        await save(d);
        return J({ ok: true, sent: true, memberName: attendee.name, taskCount: newTasks.length });
      }
      if (b.action === "participant-summary") {
        if (!canEditMemberContent(b.memberId)) return J({ error: "Temporary edit access only allows changes to your own member card" }, 403);
        if (!canEditMeetingContent) return J({ error: "Admin or Collaborator access, or a current one-hour admin approval, is required to edit meeting cards" }, 403);
        const meeting = d.meetings.find((item) => item.id === String(b.id || "") && item.projectId === project.id);
        const occurrenceDate = String(b.occurrenceDate || "");
        const occurrence = new Date(`${occurrenceDate}T00:00:00Z`);
        if (!meeting || occurrenceDate !== meeting.date || !Number.isFinite(occurrence.getTime()) || occurrence.toISOString().slice(0, 10) !== occurrenceDate) {
          return J({ error: "Meeting occurrence not found" }, 404);
        }
        const attendee = d.members.find((member) => member.id === String(b.memberId || "") && member.status !== "disabled" && project.members.some((entry) => entry.memberId === member.id && entry.status !== "disabled"));
        if (!attendee?.email) return J({ error: "The identified team member is not on this meeting roster" }, 400);
        const cleanLines = (value, limit) => Array.isArray(value)
          ? [...new Set(value.slice(0, limit).map((line) => String(line).trim().slice(0, 500)).filter(Boolean))]
          : [];
        const points = cleanLines(b.points, 10);
        const tasks = cleanLines(b.tasks, 10);
        if (!points.length && !tasks.length) return J({ error: "Add at least one key point or action item before sharing" }, 400);
        const priority = ["High", "Medium", "Low"].includes(b.priority) ? b.priority : "Medium";
        const content = JSON.stringify({ points, tasks, priority });
        meeting.occurrences = meeting.occurrences || {};
        const previous = meeting.occurrences[occurrenceDate] || {};
        const sentSummaries = previous.sentSummaries || {};
        if (sentSummaries[attendee.id] === content) return J({ ok: true, sent: false, skipped: true, memberName: attendee.name });
        const lines = [
          ...points.map((line) => `<li>${emailHtml(line)}</li>`),
          ...tasks.map((line) => `<li><b>${emailHtml(priority)} priority action:</b> ${emailHtml(line)}</li>`),
        ].join("");
        const result = await send(
          attendee.email,
          `Meeting notes for you: ${meeting.title}`,
          `<p>Hello ${emailHtml(attendee.name)},</p><p>Here are your reviewed notes from <b>${emailHtml(meeting.title)}</b> on ${emailHtml(occurrenceDate)}:</p><ul>${lines}</ul><p>These notes were shared with you by ${emailHtml(me.name)}.</p>`
        );
        if (!result.sent) return J({ ok: false, error: result.error || "Could not email the participant's notes" }, 502);
        const participantSummaries = previous.participantSummaries || [];
        const card = { memberId: attendee.id, name: attendee.name, points, tasks, priority };
        meeting.occurrences[occurrenceDate] = {
          ...previous,
          participantSummaries: [...participantSummaries.filter((summary) => summary.memberId !== attendee.id), card],
          sentSummaries: { ...sentSummaries, [attendee.id]: content },
          updatedAt: new Date().toISOString(),
          updatedBy: me.name,
        };
        await save(d);
        return J({ ok: true, sent: true, memberName: attendee.name });
      }
      if (b.action === "notes") {
        if (!canEditMeetingContent) return J({ error: "Admin or Collaborator access, or a current one-hour admin approval, is required to edit meeting notes" }, 403);
        const meeting = d.meetings.find((item) => item.id === b.id && item.projectId === project.id), occurrenceDate = String(b.occurrenceDate || "");
        const occurrence = new Date(`${occurrenceDate}T00:00:00Z`);
        if (!meeting || !/^\d{4}-\d{2}-\d{2}$/.test(occurrenceDate) || !Number.isFinite(occurrence.getTime()) || occurrence.toISOString().slice(0, 10) !== occurrenceDate) return J({ error: "Meeting not found" }, 404);
        if (occurrenceDate !== meeting.date) return J({ error: "Invalid meeting occurrence" }, 400);
        const notes = String(b.notes || "").trim();
        if (notes.length > 20000) return J({ error: "Meeting notes must be 20,000 characters or fewer" }, 400);
        meeting.occurrences = meeting.occurrences || {};
        const submitted = Array.isArray(b.participantSummaries) ? b.participantSummaries : [];
        if (submitted.length > 100) return J({ error: "Too many participant summaries" }, 400);
        const attendees = activeMembers.filter((member) => member.role !== "Client");
        let participantSummaries = submitted.map((summary) => {
          const attendee = attendees.find((member) => member.id === String(summary.memberId));
          if (!attendee) return null;
          const cleanLines = (value, maximum) => Array.isArray(value)
            ? [...new Set(value.slice(0, maximum).map((line) => String(line).trim().slice(0, 500)).filter(Boolean))]
            : [];
          return {
            memberId: attendee.id,
            name: attendee.name,
            points: cleanLines(summary.points, 10),
            tasks: cleanLines(summary.tasks, 10),
            description: String(summary.description || "").trim().slice(0, 2000),
            priority: ["High", "Medium", "Low"].includes(summary.priority) ? summary.priority : "Medium",
          };
        });
        if (participantSummaries.some((summary) => !summary)) return J({ error: "A participant summary does not belong to this meeting's invitees" }, 400);
        const summaryLength = participantSummaries.reduce((total, summary) => total + summary.points.concat(summary.tasks).reduce((length, line) => length + line.length, 0) + summary.description.length, 0);
        if (summaryLength > 50000) return J({ error: "Participant summaries must contain 50,000 characters or fewer" }, 400);
        const previous = meeting.occurrences[occurrenceDate] || {};
        if (!canManageAllMeetingContent) {
          if (notes !== String(previous.notes || "")) return J({ error: "Temporary edit access only allows changes to your own member card, not shared meeting notes" }, 403);
          const previousCards = previous.participantSummaries || [];
          const signature = (card) => JSON.stringify({
            name: card.name, points: card.points || [], tasks: card.tasks || [],
            description: card.description || "", priority: card.priority || "Medium",
          });
          const blank = (card) => !(card.points || []).length && !(card.tasks || []).length && !card.description && (!card.priority || card.priority === "Medium");
          const oldCardsValid = previousCards.every((oldCard) => {
            const submittedCard = participantSummaries.find((card) => card.memberId === oldCard.memberId);
            return submittedCard && (canEditMemberContent(oldCard.memberId) || signature(submittedCard) === signature(oldCard));
          });
          const newCardsValid = participantSummaries.every((card) => {
            if (canEditMemberContent(card.memberId)) return true;
            const oldCard = previousCards.find((item) => item.memberId === card.memberId);
            return oldCard ? signature(card) === signature(oldCard) : blank(card);
          });
          if (!oldCardsValid || !newCardsValid) return J({ error: "Temporary edit access only allows changes to your own member card" }, 403);
          const ownCard = participantSummaries.find((card) => card.memberId === account.id);
          participantSummaries = ownCard && !blank(ownCard)
            ? [...previousCards.filter((card) => card.memberId !== account.id), ownCard]
            : previousCards;
        }
        const sentSummaries = previous.sentSummaries || {};
        // Members are emailed only about tasks newly assigned to them (below), not every time a card is
        // edited; a card is emailed only when someone presses "Share … by email".
        const mailResults = [];
        const cardEmailed = new Set();
        meeting.occurrences[occurrenceDate] = {
          ...previous,
          notes,
          participantSummaries,
          sentSummaries,
          updatedAt: new Date().toISOString(),
          updatedBy: me.name,
        };
        const managedNote = d.meetingNotes.find((item) => item.projectId === project.id && item.meetingId === meeting.id && item.date === occurrenceDate && item.entryType === "meeting");
        const generatedTasks = participantSummaries.flatMap((summary) => summary.tasks.map((title) => {
          const existing = (managedNote?.tasks || []).find((task) => task.title.toLowerCase() === title.toLowerCase() && isTaskAssignee(task, summary.memberId));
          const description = (summary.description || "").slice(0, 2000);
          return existing
            ? { ...existing, description: description || existing.description || "", priority: summary.priority || "Medium" }
            : { id: uid().slice(0, 12), title, description, assigneeId: summary.memberId, assigneeIds: [summary.memberId], dueDate: "", status: "Open", comments: [], priority: summary.priority || "Medium", remindersSent: [] };
        }));
        const taskMap = new Map((managedNote?.tasks || []).map((task) => [task.id, task]));
        generatedTasks.forEach((task) => taskMap.set(task.id, task));
        const nextTasks = [...taskMap.values()].slice(0, 200);
        const savedNote = managedNote || {
          id: uid().slice(0, 12), projectId: project.id, meetingId: meeting.id, entryType: "meeting",
          date: occurrenceDate, createdBy: account.id, createdByName: me.name, createdAt: new Date().toISOString(),
        };
        savedNote.entryType = "meeting";
        savedNote.title = meeting.title;
        savedNote.summary = notes;
        // A recording's transcript is added to the meeting's one entry (a later recording is appended).
        const heard = canManageAllMeetingContent ? String(b.transcript || "").trim().slice(0, 200_000) : "";
        const earlier = String(savedNote.transcript || "");
        savedNote.transcript = heard && !earlier.includes(heard) ? [earlier, heard].filter(Boolean).join("\n\n").slice(-400_000) : earlier;
        savedNote.participantSummaries = participantSummaries;
        savedNote.tasks = nextTasks;
        savedNote.updatedAt = new Date().toISOString();
        if (!managedNote) d.meetingNotes.push(savedNote);
        await save(d);
        const taskEmailResults = await emailAssignedTasks(d, {
          tasks: generatedTasks.filter((task) => !taskAssigneeIds(task).some((memberId) => cardEmailed.has(memberId))),
          previousTasks: managedNote?.tasks || [],
          title: meeting.title,
          projectName: project.name,
          note: savedNote, projectId: project.id, site: browserSiteUrl(u.origin),
        });
        return J({
          ok: true,
          note: savedNote,
          summaryEmailsSent: mailResults.filter((result) => result.sent).length,
          summaryEmailsFailed: mailResults.filter((result) => !result.sent && !result.skipped).length,
          taskEmailsSent: taskEmailResults.filter((result) => result.sent).length,
          taskEmailsFailed: taskEmailResults.filter((result) => !result.sent && !result.skipped).length,
          emailErrors: [...new Set([...mailResults, ...taskEmailResults].filter((result) => result.error).map((result) => result.error))],
        });
      }
      if (b.action === "delete") {
        const index = d.meetings.findIndex((item) => item.id === b.id && item.projectId === project.id), meeting = d.meetings[index];
        const isAdmin = meetingMemberships.some((entry) => entry.role === "Admin");
        if (!meeting) return J({ error: "Meeting not found" }, 404);
        if (meeting.createdBy !== account.id && !isAdmin) return J({ error: "Only the meeting creator or a team admin can delete it" }, 403);
        d.meetings.splice(index, 1); await save(d);
        let calendarError = "";
        if (meeting.googleCalendarEventId && googleCalendarForOrganization(d, project.organizationId)?.refreshToken) {
          try { await deleteGoogleCalendarEvent(d, meeting.googleCalendarEventId, project.organizationId); }
          catch (error) { calendarError = `The meeting was deleted here but could not be removed from Google Calendar: ${error.message}`; }
        } else if (meeting.calendarInviteSent) {
          // Remove the emailed calendar invite from each invitee's calendar.
          const organizer = d.members.find((member) => member.id === meeting.createdBy);
          await Promise.all((meeting.attendees || []).filter((person) => person.email).map((person) => send(
            person.email,
            `Meeting cancelled: ${meeting.title}`,
            `<p>Hello ${emailHtml(person.name)},</p><p>The <b>${emailHtml(project.name)}</b> meeting <b>${emailHtml(meeting.title)}</b> on ${emailHtml(meeting.date)} at ${emailHtml(meeting.time)} has been cancelled by ${emailHtml(me.name)}.</p>`,
            { method: "CANCEL", content: meetingIcs(meeting, person, organizer?.email ? { name: organizer.name, email: organizer.email } : null, "CANCEL") },
          )));
        }
        return J({ ok: true, calendarError });
      }
      return J({ error: "Invalid meeting action" }, 400);
    }
    if (r === "meeting-task-file") {
      // Attach a file (a design, screenshot, document…) to a meeting task: the assignee, an Admin or a
      // Collaborator, without approval. Admins and Collaborators are told when a team member attaches one.
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const formData = await req.formData();
      const note = d.meetingNotes.find((item) => item.id === String(formData.get("noteId") || "") && item.projectId === project.id);
      const task = note && (note.tasks || []).find((item) => item.id === String(formData.get("taskId") || ""));
      if (!task) return J({ error: "Task not found" }, 404);
      const manager = ["Admin", "Collaborator"].includes(me.role);
      if (!manager && !isTaskAssignee(task, account.id) && task.createdBy !== account.id) return J({ error: "You can attach files only to tasks assigned to you or added by you" }, 403);
      if ((task.attachments || []).length >= 20) return J({ error: "A task can have up to 20 attachments" }, 400);
      const f = formData.get("file");
      if (!f || typeof f.arrayBuffer !== "function") return J({ error: "File is missing" }, 400);
      const fileProblem = taskFileError(f);
      if (fileProblem) return J({ error: fileProblem }, f.size > 0 && taskFileKind(f.name) ? 413 : 400);
      const buffer = Buffer.from(await f.arrayBuffer());
      if (!fileSignatureOk(f.name, buffer)) return J({ error: `"${f.name}" content does not match its file type. Upload a genuine image, video or document.` }, 400);
      const id = "task-" + uid() + path.extname(f.name || "").toLowerCase().slice(0, 10);
      await putFile(id, buffer, f.type);
      const attachment = { id, name: String(f.name || "file").slice(0, 200), size: f.size, type: f.type || "", by: me.name, byId: account.id, at: new Date().toISOString() };
      task.attachments = [...(task.attachments || []), attachment];
      note.updatedAt = new Date().toISOString();
      try { await save(d); } catch (error) { await delFile(id).catch(() => {}); throw error; }
      if (!manager) await notifyTask({
        to: projectManagers(d, project, account.id), subject: `${me.name} attached a file: ${task.title}`,
        intro: `<b>${emailHtml(me.name)}</b> attached <b>${emailHtml(attachment.name)}</b> to a task${inNoteHtml(note)}.`,
        note, task, projectId: project.id, projectName: project.name, site: browserSiteUrl(u.origin),
        push: { title: `${me.name} attached a file`, body: `${task.title} · ${attachment.name}` },
      });
      return J({ ok: true, note: visibleNote(note, me), attachment });
    }
    if (r === "meeting-recording") {
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const activeMeetingGrant = d.meetingEditRequests.some((item) => item.projectId === project.id && item.memberId === account.id && item.status === "approved" && item.expiresAt > Date.now());
      if (!["Admin", "Collaborator"].includes(me.role)) return J({ error: "Only an Admin or Collaborator can change shared meeting recordings" }, 403);
      const formData = await req.formData();
      const noteId = String(formData.get("noteId") || "");
      const clipIndex = Number(formData.get("clipIndex") || 0);
      const file = formData.get("file");
      const note = d.meetingNotes.find((item) => item.id === noteId && item.projectId === project.id);
      if (!note || !file || typeof file.arrayBuffer !== "function") return J({ error: "Meeting note or recording file is missing" }, 400);
      if (!Number.isInteger(clipIndex) || clipIndex < 0 || clipIndex >= 60) return J({ error: "Recording clip index is invalid" }, 400);
      if (!String(file.type || "").startsWith("audio/")) return J({ error: "The uploaded recording must be an audio file" }, 400);
      const maxBytes = remote ? 4e6 : 25e6;
      if (file.size < 1 || file.size > maxBytes) return J({ error: `Recording must be smaller than ${maxBytes / 1e6} MB` }, 413);
      const extension = file.type.includes("ogg") ? ".ogg" : file.type.includes("mp4") ? ".mp4" : ".webm";
      const name = uid() + extension;
      await putFile(name, Buffer.from(await file.arrayBuffer()), file.type || "audio/webm");
      const audioFiles = note.audioFiles || (note.audioFile ? [note.audioFile] : []);
      const previousClip = audioFiles[clipIndex];
      audioFiles[clipIndex] = { id: name, name: `${note.title.replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}-${clipIndex + 1}${extension}`, type: file.type || "audio/webm", size: file.size };
      note.audioFiles = audioFiles;
      note.audioFile = audioFiles[0];
      if (previousClip?.id && previousClip.id !== name) await delFile(previousClip.id);
      note.updatedAt = new Date().toISOString();
      await save(d);
      return J({ ok: true, note });
    }
    if (r === "meeting-notes") {
      if (!canUseMeetings || me.role === "Client") return J({ error: "Team access required" }, 403);
      const b = await req.json();
      const activeMembers = project.members
        .filter((entry) => entry.status !== "disabled")
        .map((entry) => d.members.find((member) => member.id === entry.memberId && member.status !== "disabled"))
        .filter(Boolean);
      const cleanLines = (value, limit, lineLimit) => Array.isArray(value)
        ? value.slice(0, limit).map((line) => String(line).trim().slice(0, lineLimit)).filter(Boolean)
        : [];
      // A card of someone who has since left the project is kept as it was stored, so the note can still be saved.
      const cleanCards = (value, previousCards = []) => {
        if (!Array.isArray(value) || value.length > 100) return null;
        const cards = value.map((card) => {
          const member = activeMembers.find((item) => item.id === String(card.memberId));
          if (!member) return previousCards.find((item) => item.memberId === String(card.memberId)) || null;
          return {
            memberId: member.id,
            name: member.name,
            points: cleanLines(card.points, 10, 500),
            tasks: cleanLines(card.tasks, 20, 500),
            description: String(card.description || "").trim().slice(0, 2000),
            priority: ["High", "Medium", "Low"].includes(card.priority) ? card.priority : "Medium",
          };
        });
        return cards.some((card) => !card) ? null : cards;
      };
      const activeMeetingGrant = d.meetingEditRequests.some((item) => item.projectId === project.id && item.memberId === account.id && item.status === "approved" && item.expiresAt > Date.now());
      const canEditMeetingContent = ["Admin", "Collaborator"].includes(me.role) || activeMeetingGrant;
      const canManageAllMeetingContent = ["Admin", "Collaborator"].includes(me.role);
      const canEditMemberContent = (memberId) => canManageAllMeetingContent || (activeMeetingGrant && String(memberId) === account.id);
      // Who can be @mentioned: the project's active team (not clients).
      const team = activeMembers.filter((member) => project.members.some((entry) => entry.memberId === member.id && entry.role !== "Client"));
      // Mentioned teammates can see and comment on the task, like tagged ones.
      const addMentions = (task, people) => { if (people.length) task.mentions = [...new Set([...(task.mentions || []), ...people.map((person) => person.id)])]; };
      const quote = (text) => `</p><p style="margin:0 0 14px;padding:10px 12px;border-left:3px solid #4f46e5;background:#f8f9fd;white-space:pre-wrap">${emailHtml(String(text).slice(0, 600))}`;
      // where: "comment" | "description" | "notes"
      const tellMentioned = (note, task, people, where, text) => !people.length ? null : notifyTask({
        to: people,
        subject: where === "notes" ? `${me.name} mentioned you in the meeting notes: ${note.title}` : `${me.name} mentioned you on a task: ${task.title}`,
        intro: where === "notes"
          ? `<b>${emailHtml(me.name)}</b> mentioned you in the notes of the meeting <b>${emailHtml(note.title)}</b>. Please take a look.${quote(text)}`
          : `<b>${emailHtml(me.name)}</b> mentioned you in ${where === "comment" ? "a comment on" : "the description of"} the task <b>${emailHtml(task.title)}</b>${inNoteHtml(note, task)}. Please take a look.${quote(text)}`,
        note, task: where === "notes" ? { id: "-", title: note.title } : task, projectId: project.id, projectName: project.name, site: browserSiteUrl(u.origin),
        button: where === "notes" ? "View meeting notes" : "View task",
        push: { title: `${me.name} mentioned you`, body: `${where === "notes" ? note.title : task.title} · ${String(text).slice(0, 120)}` },
      });
      if (b.action === "request-edit-access") {
        if (["Admin", "Collaborator"].includes(me.role)) return J({ ok: true, canEdit: true });
        const existing = d.meetingEditRequests.find((item) => item.projectId === project.id && item.memberId === account.id && (item.status === "pending" || (item.status === "approved" && item.expiresAt > Date.now())));
        if (existing) return J({ ok: true, request: existing, canEdit: existing.status === "approved" });
        const request = { id: uid().slice(0, 12), projectId: project.id, memberId: account.id, memberName: me.name, status: "pending", requestedAt: new Date().toISOString() };
        d.meetingEditRequests = [...d.meetingEditRequests.filter((item) => !(item.projectId === project.id && item.memberId === account.id && item.status !== "pending" && !(item.status === "approved" && item.expiresAt > Date.now()))), request].slice(-1000);
        await save(d);
        const admins = project.members
          .filter((entry) => entry.role === "Admin" && entry.status !== "disabled")
          .map((entry) => d.members.find((member) => member.id === entry.memberId && member.status !== "disabled" && member.email))
          .filter(Boolean);
        const origin = u.origin;
        const notificationResults = await Promise.all(admins.map((admin) => send(
          admin.email,
          `Meeting edit approval requested: ${project.name}`,
          `<p>Hello ${emailHtml(admin.name)},</p><p><b>${emailHtml(me.name)}</b> requested temporary meeting edit access for <b>${emailHtml(project.name)}</b>.</p><p>Approval grants edit access for one hour. Open the project dashboard and review the pending request.</p><p><a href="${emailHtml(origin)}">Open dashboard</a></p>`
        )));
        return J({
          ok: true,
          request,
          adminNotificationsSent: notificationResults.filter((item) => item.sent).length,
          adminNotificationsFailed: notificationResults.filter((item) => !item.sent).length,
          emailErrors: [...new Set(notificationResults.filter((item) => !item.sent).map((item) => item.error).filter(Boolean))],
        });
      }
      if (b.action === "review-edit-access") {
        if (me.role !== "Admin") return J({ error: "Only a project admin can approve temporary meeting edit access" }, 403);
        const accessRequest = d.meetingEditRequests.find((item) => item.id === String(b.requestId || "") && item.projectId === project.id && item.status === "pending");
        if (!accessRequest) return J({ error: "Pending access request not found" }, 404);
        if (!["approve", "deny"].includes(b.decision)) return J({ error: "Select approve or deny" }, 400);
        accessRequest.status = b.decision === "approve" ? "approved" : "denied";
        accessRequest.reviewedAt = new Date().toISOString();
        accessRequest.reviewedBy = me.name;
        if (b.decision === "approve") accessRequest.expiresAt = Date.now() + 60 * 60 * 1000;
        await save(d);
        return J({ ok: true, request: accessRequest });
      }
      if (b.action === "create" && !canManageAllMeetingContent) return J({ error: "Only an Admin or Collaborator can create a shared meeting note" }, 403);
      const cleanTasks = (value, previousTasks = []) => {
        if (!Array.isArray(value) || value.length > 200) return null;
        const ids = new Set();
        const tasks = value.map((task) => {
          const id = String(task.id || uid().slice(0, 12));
          if (ids.has(id)) return null;
          ids.add(id);
          const assigneeIds = taskAssigneeIds(task);
          if (assigneeIds.length > MAX_TASK_ASSIGNEES) return null;
          // Someone who has left may stay on a task they were already on; new assignees must be on the team.
          const assignedBefore = previousTasks.find((item) => item.id === id);
          if (assigneeIds.some((memberId) => !activeMembers.some((member) => member.id === memberId && member.role !== "Client") && !isTaskAssignee(assignedBefore, memberId))) return null;
          const dueDate = String(task.dueDate || "");
          const parsedDueDate = dueDate ? new Date(dueDate) : null;
          const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(dueDate);
          if (dueDate && (!Number.isFinite(parsedDueDate.getTime()) || (dateOnly && parsedDueDate.toISOString().slice(0, 10) !== dueDate) || (!dateOnly && !/^\d{4}-\d{2}-\d{2}T/.test(dueDate)))) return null;
          const previous = previousTasks.find((item) => item.id === id);
          const comments = previous?.comments || [];
          const status = ["Open", "In Progress", "Completed"].includes(task.status) ? task.status : "Open";
          const title = String(task.title || "").trim().slice(0, 300);
          const description = String(task.description || "").trim().slice(0, 2000);
          if (!title) return null;
          return {
            id, title, description, assigneeId: assigneeIds[0] || "", assigneeIds, dueDate, status, comments,
            priority: ["High", "Medium", "Low"].includes(task.priority) ? task.priority : "Medium",
            remindersSent: previous?.dueDate === dueDate ? previous.remindersSent || [] : [],
            completedAt: status === "Completed" ? (previous?.status === "Completed" && previous.completedAt) || new Date().toISOString() : "",
            // Who added the task and when come from the stored task, never from the request.
            createdBy: previous ? previous.createdBy || "" : account.id,
            createdByName: previous ? previous.createdByName || "" : me.name,
            createdAt: previous ? previous.createdAt || "" : new Date().toISOString(),
            // Tags and attachments change only through their own actions, never through a note save.
            mentions: previous?.mentions || [],
            attachments: previous?.attachments || [],
            // Whether it was added outside a meeting is kept from the stored task too.
            ...(previous?.outsideMeeting ? { outsideMeeting: true } : {}),
            ...(previous?.addedOn ? { addedOn: previous.addedOn } : {}),
          };
        });
        return tasks.some((task) => !task) ? null : tasks;
      };
      const isManager = canManageAllMeetingContent;
      const site = browserSiteUrl(u.origin);
      // A team member (not an Admin or Collaborator) changed a task: tell the project's Admins and Collaborators.
      const tellManagers = (note, task, what, lines = []) => isManager ? null : notifyTask({
        to: projectManagers(d, project, account.id),
        subject: `${me.name} ${what}: ${task.title}`,
        intro: `<b>${emailHtml(me.name)}</b> ${emailHtml(what)}${inNoteHtml(note, task)}.`,
        lines, note, task, projectId: project.id, projectName: project.name, site,
        push: { title: `${me.name} ${what}`, body: `${task.title}${lines.length ? " · " + lines.join(" · ") : ""}` },
      });
      // Files attached to tasks that are gone from a note are removed from storage too.
      const removeTaskFiles = async (tasks) => {
        for (const file of (tasks || []).flatMap((task) => task.attachments || [])) await delFile(path.basename(file.id)).catch(() => {});
      };
      if (b.action === "create") {
        const title = String(b.title || "").trim().slice(0, 160), date = String(b.date || ""), summary = String(b.summary || ""), transcript = String(b.transcript || "");
        const meeting = b.meetingId ? d.meetings.find((item) => item.id === b.meetingId && item.projectId === project.id) : null;
        if (b.meetingId && !meeting) return J({ error: "Meeting not found in this project" }, 404);
        const parsedDate = new Date(`${date}T00:00:00Z`);
        if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date || (meeting && meeting.date !== date) || summary.length > 20000 || transcript.length > 50000) {
          return J({ error: "Enter a title, valid date, and notes within the allowed length" }, 400);
        }
        let participantSummaries = cleanCards(b.participantSummaries || []);
        const tasks = cleanTasks(b.tasks || []);
        if (!participantSummaries || !tasks) return J({ error: "Invalid member-specific notes or action items" }, 400);
        const note = {
          id: uid().slice(0, 12), projectId: project.id, meetingId: meeting?.id || "",
          date, title, summary, transcript, participantSummaries, tasks,
          createdBy: account.id, createdByName: me.name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        d.meetingNotes.push(note); await save(d);
        // Each assigned member gets one short email per new task (meeting title, task, link); the cards and
        // shared notes are not emailed automatically.
        const summaryResults = [];
        const cardEmailed = new Set();
        const alreadyEmailedTasks = meeting?.occurrences?.[date]?.emailedTasks || {};
        const emailedTaskKeys = new Set(Object.entries(alreadyEmailedTasks).flatMap(([memberId, titles]) => titles.map((taskTitle) => `${memberId}:${taskTitle}`)));
        const taskEmailResults = b.deferEmails ? [] : await emailAssignedTasks(d, {
          tasks: tasks.filter((task) => !taskAssigneeIds(task).some((memberId) => cardEmailed.has(memberId)) && !(taskAssigneeIds(task).length && taskAssigneeIds(task).every((memberId) => emailedTaskKeys.has(`${memberId}:${task.title.toLowerCase()}`)))),
          title,
          projectName: project.name,
          note, projectId: project.id, site: browserSiteUrl(u.origin),
        });
        return J({
          ok: true, note,
          summaryEmailsSent: summaryResults.filter((result) => result.sent).length,
          summaryEmailsFailed: summaryResults.filter((result) => !result.sent && !result.skipped).length,
          taskEmailsSent: taskEmailResults.filter((result) => result.sent).length,
          taskEmailsFailed: taskEmailResults.filter((result) => !result.sent && !result.skipped).length,
          emailErrors: [...new Set([...summaryResults, ...taskEmailResults].filter((result) => result.error).map((result) => result.error))],
        });
      }
      if (b.action === "quick-task") {
        // A task added from Team Tasks, by anyone on the team and without approval. A team member adds it
        // for themselves; an Admin or Collaborator can assign it to anyone. It goes into the meeting chosen
        // (so it counts in that meeting's week) and carries forward like any action item.
        const monday = taskListMonday(b.date);
        const title = String(b.title || "").trim().slice(0, 300);
        const description = String(b.description || "").trim().slice(0, 2000);
        const priority = ["High", "Medium", "Low"].includes(b.priority) ? b.priority : "Medium";
        const dueDate = String(b.dueDate || "");
        // Anyone on the team can give it to one or more teammates (Admins and Collaborators included).
        // Admins and Collaborators may leave it for nobody yet; a team member's task defaults to themselves.
        let assigneeIds = Array.isArray(b.assigneeIds) ? taskAssigneeIds({ assigneeIds: b.assigneeIds }) : taskAssigneeIds({ assigneeId: String(b.assigneeId ?? account.id) });
        if (!isManager && !assigneeIds.length) assigneeIds = [account.id];
        if (!monday) return J({ error: "Enter a valid date" }, 400);
        if (!title) return J({ error: "Enter what needs to be done" }, 400);
        if (dueDate && (!/^\d{4}-\d{2}-\d{2}T/.test(dueDate) || !Number.isFinite(new Date(dueDate).getTime()))) return J({ error: "Enter a valid deadline" }, 400);
        if (assigneeIds.length > MAX_TASK_ASSIGNEES) return J({ error: `A task can be for up to ${MAX_TASK_ASSIGNEES} team members` }, 400);
        if (assigneeIds.some((assigneeId) => !activeMembers.some((member) => member.id === assigneeId && project.members.some((entry) => entry.memberId === assigneeId && entry.role !== "Client")))) return J({ error: "Choose people on this team" }, 400);
        // It goes into the meeting chosen, or (no meeting chosen) on the week's "Weekly tasks" card.
        const now = new Date().toISOString();
        const outsideMeeting = !b.noteId;
        const store = outsideMeeting ? await loadWeekNotes(String(b.date)) : d;
        if (!store) return J({ error: "Could not load this week. Try again." }, 503);
        let list;
        if (outsideMeeting) {
          list = weekTaskList(store, project.id, String(b.date));
          if (!list) {
            list = {
              id: uid().slice(0, 12), projectId: project.id, meetingId: "", kind: "task-list",
              date: monday, title: TASK_LIST_TITLE, summary: "", transcript: "", participantSummaries: [], tasks: [],
              createdBy: account.id, createdByName: me.name, createdAt: now, updatedAt: now,
            };
            store.meetingNotes.push(list);
          }
        } else {
          list = d.meetingNotes.find((item) => item.id === String(b.noteId) && item.projectId === project.id && item.kind !== "task-list");
          if (!list) return J({ error: "That meeting was not found" }, 404);
        }
        if ((list.tasks || []).length >= 200) return J({ error: outsideMeeting ? "This week's card already has the maximum number of tasks" : "This meeting already has the maximum number of tasks" }, 400);
        const previousTasks = [...(list.tasks || [])];
        const task = {
          id: uid().slice(0, 12), title, description, assigneeId: assigneeIds[0] || "", assigneeIds, dueDate, status: "Open", comments: [], priority,
          remindersSent: [], createdBy: account.id, createdByName: me.name, createdAt: now,
          completedAt: "", mentions: [], attachments: [],
          ...(outsideMeeting ? { outsideMeeting: true, addedOn: String(b.date) } : {}),
        };
        list.tasks = [...previousTasks, task];
        const mentioned = newMentions("", description, team, account.id);
        addMentions(task, mentioned);
        list.updatedAt = now;
        await save(store);
        await tellMentioned(list, task, mentioned, "description", description);
        await tellManagers(list, task, "added a task", [`Priority: ${priority}`, ...(dueDate ? [`Deadline: ${deadlineLabel(dueDate)}`] : []), ...(description ? [description.slice(0, 300)] : [])]);
        // Everyone it is for except whoever added it gets the assignment email.
        const emailed = assigneeIds.some((memberId) => memberId !== account.id)
          ? await emailAssignedTasks(d, { tasks: [task], previousTasks: [withAssignees({ id: task.id }, assigneeIds.includes(account.id) ? [account.id] : [])], title: outsideMeeting ? "Team Tasks" : list.title, projectName: project.name, note: list, projectId: project.id, site })
          : [];
        return J({ ok: true, note: visibleNote(list, me), task, taskEmailsSent: emailed.filter((result) => result.sent).length });
      }
      const note = d.meetingNotes.find((item) => item.id === String(b.noteId || "") && item.projectId === project.id);
      if (!note) return J({ error: "Meeting note not found" }, 404);
      if (b.action === "move-card-tasks") {
        // An Admin or Collaborator moves tasks from a week's "Weekly tasks" card into one of that week's
        // meetings, with their comments, files, status, deadlines and reminders. The card goes once empty.
        if (!isManager) return J({ error: "Only an Admin or Collaborator can move tasks into a meeting" }, 403);
        if (note.kind !== "task-list") return J({ error: "Choose a Weekly tasks card" }, 400);
        const taskIds = new Set((Array.isArray(b.taskIds) ? b.taskIds : []).map(String));
        if (!taskIds.size) return J({ error: "Choose the tasks to move" }, 400);
        const w = await loadWeekNotes(note.date);
        if (!w) return J({ error: "Could not load this week. Try again." }, 503);
        const list = w.meetingNotes.find((item) => item.id === note.id);
        const target = weekMeetings(w, project.id, note.date).find((item) => item.id === String(b.targetNoteId || ""));
        if (!list) return J({ error: "This card was not found" }, 404);
        if (!target) return J({ error: "Choose a meeting of this week" }, 400);
        const moving = (list.tasks || []).filter((task) => taskIds.has(task.id));
        if (!moving.length) return J({ error: "Those tasks are no longer on this card" }, 400);
        if ((target.tasks || []).length + moving.length > 200) return J({ error: "That meeting cannot hold more than 200 tasks" }, 400);
        const now = new Date().toISOString();
        target.tasks = [...(target.tasks || []), ...moving.map((task) => ({ ...task, outsideMeeting: true }))];
        list.tasks = list.tasks.filter((task) => !taskIds.has(task.id));
        target.updatedAt = now; list.updatedAt = now;
        if (!list.tasks.length) w.meetingNotes = w.meetingNotes.filter((item) => item !== list);
        await save(w);
        return J({ ok: true, moved: moving.length, note: visibleNote(target, me), card: list.tasks.length ? visibleNote(list, me) : null });
      }
      if (b.action === "task-status") {
        if (!["Open", "In Progress", "Completed"].includes(b.status)) return J({ error: "Choose Open, In Progress, or Completed" }, 400);
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        if (!task) return J({ error: "Task not found" }, 404);
        if (!isTaskAssignee(task, account.id) && !(isManager || task.createdBy === account.id)) return J({ error: "You can only update the status of tasks assigned to you or added by you" }, 403);
        const previousStatus = task.status || "Open";
        if (previousStatus === b.status) return J({ ok: true, note: visibleNote(note, me) });
        if (b.status === "Completed" && task.status !== "Completed") task.completedAt = new Date().toISOString();
        if (b.status !== "Completed") task.completedAt = "";
        task.status = b.status;
        note.updatedAt = new Date().toISOString();
        await save(d);
        await tellManagers(note, task, b.status === "Completed" ? "completed a task" : "updated a task", [`Status: ${previousStatus} → ${b.status}`]);
        return J({ ok: true, note: visibleNote(note, me) });
      }
      if (b.action === "own-task-add" || b.action === "own-task-edit") {
        // Any team member, without approval: add a task for themselves or any teammate (Admins and
        // Collaborators included), or change a task assigned to them or added by them (title, description,
        // priority, deadline, status, who it is for). Every change is emailed and pushed to the project's
        // Admins and Collaborators; people newly put on a task get the assignment email.
        const title = String(b.title || "").trim().slice(0, 300);
        const description = String(b.description || "").trim().slice(0, 2000);
        const priority = ["High", "Medium", "Low"].includes(b.priority) ? b.priority : "Medium";
        const status = ["Open", "In Progress", "Completed"].includes(b.status) ? b.status : "Open";
        const dueDate = String(b.dueDate || "");
        if (!title) return J({ error: "Enter what needs to be done" }, 400);
        if (dueDate && (!/^\d{4}-\d{2}-\d{2}T/.test(dueDate) || !Number.isFinite(new Date(dueDate).getTime()))) return J({ error: "Enter a valid deadline" }, 400);
        const pickedAssignees = Array.isArray(b.assigneeIds) ? taskAssigneeIds({ assigneeIds: b.assigneeIds }) : null;
        if (pickedAssignees) {
          if (!pickedAssignees.length) return J({ error: "Choose who the task is for" }, 400);
          if (pickedAssignees.length > MAX_TASK_ASSIGNEES) return J({ error: `A task can be for up to ${MAX_TASK_ASSIGNEES} team members` }, 400);
          if (pickedAssignees.some((assigneeId) => !activeMembers.some((member) => member.id === assigneeId && project.members.some((entry) => entry.memberId === assigneeId && entry.role !== "Client")))) return J({ error: "Choose people on this team" }, 400);
        }
        let task, lines = [], mentioned = [], previousForEmail = null;
        if (b.action === "own-task-add") {
          if ((note.tasks || []).length >= 200) return J({ error: "This meeting note already has the maximum number of tasks" }, 400);
          task = {
            id: uid().slice(0, 12), title, description, assigneeId: (pickedAssignees || [account.id])[0], assigneeIds: pickedAssignees || [account.id], dueDate, status, comments: [], priority,
            remindersSent: [], createdBy: account.id, createdByName: me.name, createdAt: new Date().toISOString(),
            completedAt: status === "Completed" ? new Date().toISOString() : "", mentions: [], attachments: [],
          };
          note.tasks = [...(note.tasks || []), task];
          mentioned = newMentions("", description, team, account.id);
          lines = [`Priority: ${priority}`, ...(dueDate ? [`Deadline: ${deadlineLabel(dueDate)}`] : []), ...(description ? [description.slice(0, 300)] : [])];
          if (taskAssigneeIds(task).some((id) => id !== account.id)) lines.unshift(`For: ${taskAssigneeIds(task).map((id) => team.find((member) => member.id === id)?.name || "a teammate").join(", ")}`);
          previousForEmail = withAssignees({ id: task.id }, [account.id]);
        } else {
          task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
          if (!task) return J({ error: "Task not found" }, 404);
          if (!isTaskAssignee(task, account.id) && task.createdBy !== account.id) return J({ error: "You can edit only tasks assigned to you or added by you" }, 403);
          const before = { ...task };
          previousForEmail = withAssignees({ id: task.id }, taskAssigneeIds(before));
          mentioned = newMentions(before.description, description, team, account.id);
          if (task.dueDate !== dueDate) task.remindersSent = [];
          const completedAt = status === "Completed" ? (task.status === "Completed" && task.completedAt) || new Date().toISOString() : "";
          Object.assign(task, { title, description, priority, status, dueDate, completedAt });
          if (pickedAssignees) Object.assign(task, withAssignees({}, pickedAssignees));
          lines = taskChangeLines(before, task);
          if (pickedAssignees && taskAssigneeIds(before).join() !== pickedAssignees.join()) lines.push(`For: ${pickedAssignees.map((id) => team.find((member) => member.id === id)?.name || "a teammate").join(", ")}`);
          if (!lines.length) return J({ ok: true, note: visibleNote(note, me) });
        }
        addMentions(task, mentioned);
        note.updatedAt = new Date().toISOString();
        await save(d);
        await tellManagers(note, task, b.action === "own-task-add" ? "added a task" : "updated a task", lines);
        await tellMentioned(note, task, mentioned, "description", description);
        // Teammates newly put on the task (not whoever made the change) get the assignment email.
        if (taskAssigneeIds(task).some((id) => id !== account.id && !taskAssigneeIds(previousForEmail).includes(id))) {
          await emailAssignedTasks(d, { tasks: [task], previousTasks: [withAssignees({ id: task.id }, [...taskAssigneeIds(previousForEmail), account.id])], title: note.kind === "task-list" ? "Team Tasks" : note.title, projectName: project.name, note, projectId: project.id, site }).catch(() => []);
        }
        return J({ ok: true, note: visibleNote(note, me) });
      }
      if (b.action === "own-task-remove") {
        // A team member can remove a task they added for themselves.
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        if (!task) return J({ error: "Task not found" }, 404);
        if (task.createdBy !== account.id) return J({ error: "You can remove only tasks you added" }, 403);
        note.tasks = note.tasks.filter((item) => item !== task);
        note.updatedAt = new Date().toISOString();
        await save(d);
        await removeTaskFiles([task]);
        await tellManagers(note, task, "removed a task");
        return J({ ok: true, note: visibleNote(note, me) });
      }
      if (b.action === "task-mention") {
        // Tag teammates on a task ("have a look, I did this"): they can then see it and comment, and
        // get an email and a notification. The assignee, an Admin or a Collaborator can tag.
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        if (!task) return J({ error: "Task not found" }, 404);
        if (!isManager && !isTaskAssignee(task, account.id) && task.createdBy !== account.id) return J({ error: "You can tag teammates only on tasks assigned to you or added by you" }, 403);
        const ids = [...new Set((Array.isArray(b.memberIds) ? b.memberIds : []).map(String))].slice(0, 20);
        const tagged = ids.map((id) => activeMembers.find((member) => member.id === id && member.id !== account.id && project.members.some((entry) => entry.memberId === id && entry.role !== "Client")));
        if (!ids.length || tagged.some((member) => !member)) return J({ error: "Choose teammates from this project to tag" }, 400);
        const message = String(b.message || "").trim().slice(0, 1000);
        const newlyTagged = tagged.filter((member) => !(task.mentions || []).includes(member.id));
        task.mentions = [...new Set([...(task.mentions || []), ...tagged.map((member) => member.id)])];
        task.comments = [...(task.comments || []), {
          id: uid().slice(0, 12), by: me.name, byId: account.id, mentions: tagged.map((member) => member.id),
          text: `${tagged.map((member) => "@" + member.name).join(" ")}${message ? " " + message : ""}`, createdAt: new Date().toISOString(),
        }].slice(-100);
        note.updatedAt = new Date().toISOString();
        await save(d);
        const result = await notifyTask({
          to: tagged, subject: `${me.name} tagged you on a task: ${task.title}`,
          button: "View task",
          intro: `<b>${emailHtml(me.name)}</b> tagged you on the task <b>${emailHtml(task.title)}</b>${inNoteHtml(note)} and would like you to take a look${message ? `:</p><p style="margin:0 0 14px;padding:10px 12px;border-left:3px solid #4f46e5;background:#f8f9fd">${emailHtml(message)}` : "."}`,
          note, task, projectId: project.id, projectName: project.name, site,
          push: { title: `${me.name} tagged you`, body: `${task.title}${message ? " · " + message : ""}` },
        });
        return J({ ok: true, note: visibleNote(note, me), notified: result.sent, newlyTagged: newlyTagged.length });
      }
      if (b.action === "comment") {
        // The assignee, anyone tagged on the task, an Admin or a Collaborator can comment, without approval.
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        const text = String(b.text || "").trim().slice(0, 2000);
        if (!task || !text) return J({ error: "Task or comment is missing" }, 400);
        if (!isManager && !isTaskAssignee(task, account.id) && task.createdBy !== account.id && !(task.mentions || []).includes(account.id)) return J({ error: "You can comment only on tasks assigned to you or that you were tagged on" }, 403);
        const mentioned = newMentions("", text, team, account.id);
        task.comments = [...(task.comments || []), { id: uid().slice(0, 12), by: me.name, byId: account.id, text, createdAt: new Date().toISOString(), ...(mentioned.length ? { mentions: mentioned.map((person) => person.id) } : {}) }].slice(-100);
        addMentions(task, mentioned);
        note.updatedAt = new Date().toISOString();
        await save(d);
        await tellMentioned(note, task, mentioned, "comment", text);
        // The Admins and Collaborators hear about a team member's comment, and the assignee about anyone else's.
        const assignees = taskAssigneeIds(task).filter((memberId) => memberId !== account.id).map((memberId) => d.members.find((member) => member.id === memberId && member.status !== "disabled")).filter(Boolean);
        // Anyone mentioned already got their own email above.
        const to = [...(isManager ? [] : projectManagers(d, project, account.id)), ...assignees].filter((person, index, list) => list.findIndex((item) => item.id === person.id) === index && !mentioned.some((item) => item.id === person.id));
        await notifyTask({
          to, subject: `${me.name} commented on a task: ${task.title}`,
          intro: `<b>${emailHtml(me.name)}</b> commented on a task${inNoteHtml(note)}:</p><p style="margin:0 0 14px;padding:10px 12px;border-left:3px solid #4f46e5;background:#f8f9fd">${emailHtml(text)}`,
          note, task, projectId: project.id, projectName: project.name, site,
          push: { title: `${me.name} commented`, body: `${task.title} · ${text}` },
        });
        return J({ ok: true, note: visibleNote(note, me) });
      }
      if (b.action === "task-file-start" || b.action === "task-file-done") {
        // Big files go straight from the browser to storage: "start" checks the file and returns a one-time
        // upload link; after the upload, "done" checks what arrived and attaches it to the task. With local
        // storage there is no link and the browser posts the file to /api/meeting-task-file instead.
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        if (!task) return J({ error: "Task not found" }, 404);
        if (!isManager && !isTaskAssignee(task, account.id) && task.createdBy !== account.id) return J({ error: "You can attach files only to tasks assigned to you or added by you" }, 403);
        if ((task.attachments || []).length >= 20) return J({ error: "A task can have up to 20 attachments" }, 400);
        const name = String(b.name || "file").slice(0, 200), type = String(b.type || "").slice(0, 120);
        if (b.action === "task-file-start") {
          const problem = taskFileError({ name, size: Number(b.size) || 0, type });
          if (problem) return J({ error: problem }, 400);
          if (!remote) return J({ ok: true, direct: false });
          const token = uid();
          const fileId = `task-${token}-${taskFileSig(note.id, task.id, token)}${path.extname(name).toLowerCase().slice(0, 10)}`;
          return J({ ok: true, direct: true, fileId, uploadUrl: await fileUploadUrl(fileId) });
        }
        const fileId = path.basename(String(b.fileId || ""));
        const parts = fileId.match(/^task-([a-f0-9]{32})-([a-f0-9]{16})(\.[a-z0-9]{1,9})?$/);
        if (!parts || parts[2] !== taskFileSig(note.id, task.id, parts[1]) || (parts[3] || "") !== path.extname(name).toLowerCase().slice(0, 10)) return J({ error: "This upload does not belong to this task" }, 400);
        if ((task.attachments || []).some((item) => item.id === fileId)) return J({ ok: true, note: visibleNote(note, me) });
        const stored = await fileStart(fileId);
        if (!stored) return J({ error: `"${name}" did not finish uploading. Try again.` }, 400);
        const problem = taskFileError({ name, size: stored.size, type }) || (fileSignatureOk(name, stored.head) ? "" : `"${name}" content does not match its file type. Upload a genuine image, video or document.`);
        if (problem) { await delFile(fileId).catch(() => {}); return J({ error: problem }, 400); }
        const attachment = { id: fileId, name, size: stored.size, type, by: me.name, byId: account.id, at: new Date().toISOString() };
        task.attachments = [...(task.attachments || []), attachment];
        note.updatedAt = new Date().toISOString();
        await save(d);
        await tellManagers(note, task, "attached a file", [attachment.name]);
        return J({ ok: true, note: visibleNote(note, me), attachment });
      }
      if (b.action === "task-file-remove") {
        const task = (note.tasks || []).find((item) => item.id === String(b.taskId || ""));
        const file = task && (task.attachments || []).find((item) => item.id === String(b.fileId || ""));
        if (!file) return J({ error: "Attachment not found" }, 404);
        if (!isManager && file.byId !== account.id) return J({ error: "You can remove only files you attached" }, 403);
        task.attachments = task.attachments.filter((item) => item !== file);
        note.updatedAt = new Date().toISOString();
        await save(d);
        await delFile(path.basename(file.id)).catch(() => {});
        return J({ ok: true, note: visibleNote(note, me) });
      }
      if (!canEditMeetingContent) return J({ error: "Admin or Collaborator access, or a current one-hour admin approval, is required to edit meeting notes and tasks" }, 403);
      if (b.action === "update") {
        const title = String(b.title || "").trim().slice(0, 160), summary = String(b.summary || ""), transcript = String(b.transcript || "");
        let participantSummaries = cleanCards(b.participantSummaries || [], note.participantSummaries || []);
        let tasks = cleanTasks(b.tasks || [], note.tasks || []);
        if (!title) return J({ error: "The meeting needs a title" }, 400);
        if (summary.length > 20000 || transcript.length > 50000) return J({ error: "Key points or the transcript are too long" }, 400);
        if (!participantSummaries) return J({ error: "A member update is for someone who is not on this project" }, 400);
        if (!tasks) return J({ error: "A task has no title, an invalid deadline, or an assignee who is not on this project. Check the tasks and save again." }, 400);
        const previousTasks = note.tasks || [];
        if (limitedToOwnTickets(me)) {
          // A Developer only received their own action items (and ones they were tagged on) and their own
          // member card; keep everyone else's exactly as stored.
          const hiddenTasks = previousTasks.filter((task) => !taskVisibleTo(task, me));
          if (tasks.some((task) => hiddenTasks.some((hidden) => hidden.id === task.id))) return J({ error: "You can only change tasks assigned to you" }, 403);
          tasks = [...hiddenTasks, ...tasks];
          if (participantSummaries.some((card) => card.memberId !== account.id)) return J({ error: "You can only change your own member card" }, 403);
          const ownCard = participantSummaries.find((card) => card.memberId === account.id);
          participantSummaries = (note.participantSummaries || []).map((card) => card.memberId === account.id && ownCard ? ownCard : card);
        }
        if (!canManageAllMeetingContent) {
          if (title !== note.title || summary !== note.summary || transcript !== note.transcript) return J({ error: "Temporary edit access only allows changes to your member card and your assigned tasks" }, 403);
          const previousCards = note.participantSummaries || [];
          if (participantSummaries.length !== previousCards.length || previousCards.some((previous) => {
            const submitted = participantSummaries.find((card) => card.memberId === previous.memberId);
            return !submitted || (!canEditMemberContent(previous.memberId) && JSON.stringify(submitted) !== JSON.stringify(previous));
          })) return J({ error: "Temporary edit access only allows changes to your own member card" }, 403);
          const taskSignature = (task) => JSON.stringify({
            title: task.title, description: task.description || "", assignees: taskAssigneeIds(task).join(","),
            dueDate: task.dueDate || "", status: task.status || "Open", priority: task.priority || "Medium",
            comments: task.comments || [], remindersSent: task.remindersSent || [],
          });
          if (tasks.length !== previousTasks.length || previousTasks.some((previous) => {
            const submitted = tasks.find((task) => task.id === previous.id);
            return !submitted || (isTaskAssignee(previous, account.id)
              ? taskAssigneeIds(submitted).join(",") !== taskAssigneeIds(previous).join(",")
              : taskSignature(submitted) !== taskSignature(previous));
          })) return J({ error: "Temporary edit access only allows changes to tasks assigned to you; you cannot add, remove, reassign, or edit another member's tasks" }, 403);
        }
        const taskMentions = tasks.map((task) => {
          const people = newMentions(previousTasks.find((previous) => previous.id === task.id)?.description || "", task.description, team, account.id);
          addMentions(task, people);
          return { task, people };
        }).filter((item) => item.people.length);
        const notesMentioned = newMentions(note.summary, summary, team, account.id);
        note.title = title; note.summary = summary; note.transcript = transcript;
        note.participantSummaries = participantSummaries; note.tasks = tasks; note.updatedAt = new Date().toISOString();
        await save(d);
        await removeTaskFiles(previousTasks.filter((previous) => !tasks.some((task) => task.id === previous.id)));
        if (!isManager) {
          for (const task of tasks) {
            const lines = taskChangeLines(previousTasks.find((previous) => previous.id === task.id), task);
            if (lines.length) await tellManagers(note, task, "updated a task", lines);
          }
        }
        const taskEmailResults = await emailAssignedTasks(d, { tasks, previousTasks, title, projectName: project.name, note, projectId: project.id, site: browserSiteUrl(u.origin) });
        for (const { task, people } of taskMentions) await tellMentioned(note, task, people, "description", task.description);
        await tellMentioned(note, null, notesMentioned, "notes", summary);
        return J({
          ok: true, note: visibleNote(note, me),
          taskEmailsSent: taskEmailResults.filter((result) => result.sent).length,
          taskEmailsFailed: taskEmailResults.filter((result) => !result.sent && !result.skipped).length,
          emailErrors: [...new Set(taskEmailResults.filter((result) => result.error).map((result) => result.error))],
        });
      }
      if (b.action === "delete") {
        if (me.role !== "Admin") return J({ error: "Only an admin can delete meeting notes" }, 403);
        // Tasks that were added outside the meeting go back to the week's "Weekly tasks" card (with their
        // comments, files and status) instead of being deleted with it.
        const keepTasks = note.kind === "task-list" ? [] : (note.tasks || []).filter((task) => task.outsideMeeting);
        let movedBack = 0;
        if (keepTasks.length) {
          const w = await loadWeekNotes(note.date);
          const stored = w?.meetingNotes.find((item) => item.id === note.id);
          if (!stored) return J({ error: "Could not load this week to keep its tasks. Try again." }, 503);
          const back = (stored.tasks || []).filter((task) => task.outsideMeeting);
          const now = new Date().toISOString();
          let list = weekTaskList(w, project.id, note.date);
          if (!list) {
            list = {
              id: uid().slice(0, 12), projectId: project.id, meetingId: "", kind: "task-list",
              date: taskListMonday(note.date), title: TASK_LIST_TITLE, summary: "", transcript: "", participantSummaries: [], tasks: [],
              createdBy: account.id, createdByName: me.name, createdAt: now, updatedAt: now,
            };
            w.meetingNotes.push(list);
          }
          list.tasks = [...(list.tasks || []), ...back.filter((task) => !(list.tasks || []).some((item) => item.id === task.id))];
          list.updatedAt = now;
          w.meetingNotes = w.meetingNotes.filter((item) => item.id !== note.id);
          await save(w);
          movedBack = back.length;
        } else {
          d.meetingNotes = d.meetingNotes.filter((item) => item.id !== note.id); await save(d);
        }
        const audioIds = new Set([...(note.audioFiles || []), note.audioFile].filter(Boolean).map((clip) => clip.id));
        for (const audioId of audioIds) await delFile(audioId);
        // Files of the tasks that went back to the card stay.
        await removeTaskFiles((note.tasks || []).filter((task) => !task.outsideMeeting));
        return J({ ok: true, movedBack });
      }
      return J({ error: "Invalid meeting note action" }, 400);
    }
    if (r === "name-aliases") {
      // Extra spellings / pronunciations of team members' names, used by meeting transcription so a
      // spoken name opens the right member card. Shared by the whole project team.
      if (!["Admin", "Collaborator"].includes(me.role)) return J({ error: "Only an Admin or Collaborator can edit name spellings" }, 403);
      const b = await req.json();
      const submitted = b.aliases && typeof b.aliases === "object" ? b.aliases : {};
      const teamIds = new Set(project.members.filter((entry) => entry.status !== "disabled" && entry.role !== "Client").map((entry) => entry.memberId));
      const cleaned = {};
      for (const [memberId, value] of Object.entries(submitted)) {
        if (!teamIds.has(memberId)) continue;
        const list = (Array.isArray(value) ? value : String(value || "").split(","))
          .map((alias) => String(alias).replace(/[^\p{L}\p{N}' -]/gu, "").trim().slice(0, 40)).filter(Boolean);
        if (list.length) cleaned[memberId] = [...new Set(list)].slice(0, 10);
      }
      project.nameAliases = cleaned;
      log(d, me.name, "Updated name spellings for meeting transcription");
      await save(d);
      return J({ ok: true, nameAliases: cleaned });
    }
    if (r === "logoutall") { account.sessions = []; delete account.key; log(d, me.name, "Signed out of all devices"); await save(d); return J({ ok: true }); }
    if (r === "logout") { account.sessions = (account.sessions || []).filter((x) => x !== key); await save(d); return J({ ok: true }); }
    if (r === "account") {
      const b = await req.json();
      if (b.password && me.pw && !(await verifyPassword(String(b.current || ""), me.pw))) return J({ error: "Current password is incorrect" }, 403);
      if (b.phone) {
        if (d.members.some((x) => x !== account && np(x.phone) === np(b.phone))) return J({ error: "Phone number already in use" }, 400);
        account.phone = np(b.phone);
      }
      if (b.name) account.name = String(b.name).trim().slice(0, 80);
      if (b.password) {
        if (!pwOk(b.password)) return J({ error: PWMSG }, 400);
        account.pw = hash(b.password); account.sessions = [key]; delete account.key;
      }
      account.email = account.email.toLowerCase(); log(d, account.name, b.password ? "Changed password" : "Updated account"); await save(d);
      return J({ ok: true });
    }
    if (r === "organization") {
      // New main companies are created only through self sign-up. Inside a company, its admins add
      // child organizations: departments or sub-companies.
      const body = await req.json();
      const name = String(body.name || "").trim().slice(0, 80);
      const kind = CHILD_KINDS.includes(body.kind) ? body.kind : "department";
      const parentId = String(body.parentId || "");
      if (!name) return J({ error: "Enter a name" }, 400);
      const meta = await loadOrgMeta(d.organizations.map((item) => item.id));
      const parent = d.organizations.find((item) => item.id === parentId);
      if (!parent || meta.get(parentId)?.parentId) return J({ error: "Choose the main company to add this to" }, 400);
      if (!(parent.adminIds || []).includes(account.id)) return J({ error: `Only an admin of ${parent.name} can add departments or sub-companies` }, 403);
      const siblings = d.organizations.filter((item) => meta.get(item.id)?.parentId === parentId);
      if (siblings.some((item) => item.name.toLowerCase() === name.toLowerCase())) return J({ error: `${parent.name} already has "${name}"` }, 400);
      const organization = { id: uid().slice(0, 12), name, adminIds: [...new Set([...(parent.adminIds || []), account.id])] };
      d.organizations.push(organization);
      await save(d);
      try {
        await saveOrgMeta({ organizationId: organization.id, parentId, kind, ownerId: account.id });
      } catch (error) {
        // Without its parent link it would look like a separate main company; undo it.
        d.organizations = d.organizations.filter((item) => item !== organization);
        await save(d).catch(() => {});
        throw error;
      }
      return J({ ok: true, organization: { id: organization.id, name, parentId, kind, parentName: parent.name, status: "active", canCreateProject: true, canAddChild: false } });
    }
    if (r === "push-test") {
      // "Send a test" from the bell: a notification to the signed-in member's own devices, with the
      // outcome in words, so a setup problem is visible instead of silent.
      const result = await pushToMembers([account.id], { title: "LoopDesk test notification", body: "Notifications work on this device.", url: "/", tag: "push-test" });
      return J({ ok: true, ...result });
    }
    if (r === "push-subscribe" || r === "push-unsubscribe") {
      // This browser's laptop / phone notifications for the signed-in member. A browser belongs to one
      // member at a time, so subscribing removes it from whoever used it before.
      const body = await req.json();
      if (r === "push-unsubscribe") {
        await removePushSubscriptions([account.id], [String(body.endpoint || "")]);
        return J({ ok: true });
      }
      if (!pushPublicKey()) return J({ error: "Notifications are not set up on the server yet" }, 400);
      const subscription = cleanSubscription(body.subscription);
      if (!subscription) return J({ error: "This browser did not give a valid notification subscription" }, 400);
      const others = project.members.map((entry) => entry.memberId).filter((id) => id !== account.id);
      await removePushSubscriptions(others, [subscription.endpoint]).catch(() => {});
      await savePushSubscription(account.id, subscription);
      return J({ ok: true });
    }
    if (r === "workspace-delete") {
      // Delete a project, a department / sub-company, or a whole company with everything in it.
      // Projects and departments: an admin of the main company (or a platform admin); companies:
      // platform admins only. First a preview, then the exact name must be typed.
      const body = await req.json();
      const kind = ["project", "unit", "company"].includes(body.kind) ? body.kind : "";
      const id = String(body.id || "");
      if (!kind || !id) return J({ error: "Choose what to delete" }, 400);
      const platformAdmin = isPlatformAdmin(account.email);
      const scope = await deletionScope(kind, id, account).catch((error) => error);
      if (scope instanceof Error) return J({ error: scope.message }, scope.status || 500);
      const meta = await loadOrgMeta([scope.target.organizationId, id].filter(Boolean));
      const orgOf = kind === "project" ? scope.target.organizationId : id;
      const rootId = meta.get(orgOf)?.parentId || orgOf;
      const companyAdmin = (d.organizations.find((item) => item.id === rootId)?.adminIds || []).includes(account.id);
      if (kind === "company" ? !platformAdmin : !(companyAdmin || platformAdmin)) {
        return J({ error: kind === "company" ? "Only a platform admin can delete a company" : "Only an admin of the company can delete this" }, 403);
      }
      // Never leave the person deleting it without any project to open.
      const left = d.projects.filter((item) => !scope.projectIds.includes(item.id) && item.members.some((entry) => entry.memberId === account.id && entry.status !== "disabled"));
      const lastOne = !left.length;
      if (body.preview) return J({ ok: true, summary: scope.summary, lastOne });
      if (lastOne) return J({ error: "This would remove every project you can open. Create or join another project first." }, 400);
      if (String(body.confirmName || "").trim() !== scope.target.name) return J({ error: `Type the name exactly (${scope.target.name}) to delete it` }, 400);
      await deleteScope(scope);
      return J({ ok: true, deleted: scope.summary, nextProjectId: left[0]?.id || "", openProjectDeleted: scope.projectIds.includes(project.id) });
    }
    if (r === "project-move") {
      // Moves the open project to the main company or to another of its departments / sub-companies.
      // Only an admin of the main company can do this, and only within that company.
      const body = await req.json();
      const targetId = String(body.organizationId || "");
      const currentId = project.organizationId || defaultOrganization.id;
      if (targetId === currentId) return J({ error: "The project is already there" }, 400);
      const meta = await loadOrgMeta([currentId, targetId]);
      const rootOf = (id) => meta.get(id)?.parentId || id;
      const root = d.organizations.find((item) => item.id === rootOf(currentId));
      const target = d.organizations.find((item) => item.id === targetId);
      if (!root || !target || rootOf(targetId) !== root.id) return J({ error: "Choose the company or one of its departments" }, 400);
      if (isDocutectProject(project) && targetId !== root.id) return J({ error: "DocuTect stays directly under the company, not in a department or sub-company" }, 400);
      if (!(root.adminIds || []).includes(account.id)) return J({ error: `Only an admin of ${root.name} can move projects` }, 403);
      if (d.projects.some((item) => item.id !== project.id && item.organizationId === targetId && item.name.toLowerCase() === project.name.toLowerCase())) return J({ error: `${target.name} already has a project named "${project.name}"` }, 400);
      const from = d.organizations.find((item) => item.id === currentId);
      // Keep Google Calendar / Meet working: the connection belongs to the organization.
      const calendar = googleCalendarForOrganization(d, currentId);
      if (calendar?.refreshToken && !googleCalendarForOrganization(d, targetId) && !(await organizationUsage(targetId)).calendar) {
        d.googleCalendars = { ...(d.googleCalendars || {}), [targetId]: { ...calendar, organizationId: targetId } };
      }
      project.organizationId = targetId;
      target.adminIds = [...new Set([...(target.adminIds || []), account.id])];
      log(d, me.name, "Moved project", `${from?.name || "?"} → ${target.name}`);
      await save(d);
      // Tell the admin when the department it came from is now empty, so it can be removed.
      let emptied = null;
      if (from && meta.get(currentId)?.parentId && !(await organizationUsage(currentId)).projects.length) emptied = { id: from.id, name: from.name, kind: meta.get(currentId).kind };
      return J({ ok: true, project: { id: project.id, name: project.name, organizationId: targetId }, emptied });
    }
    if (r === "organization-remove") {
      // Removes an empty department or sub-company. Main companies are never removed here.
      const body = await req.json();
      const id = String(body.organizationId || "");
      const meta = await loadOrgMeta([id]);
      const unit = d.organizations.find((item) => item.id === id);
      const parentId = meta.get(id)?.parentId;
      if (!unit || !parentId) return J({ error: "Only a department or sub-company can be removed" }, 400);
      const parent = d.organizations.find((item) => item.id === parentId);
      if (!(parent?.adminIds || []).includes(account.id)) return J({ error: `Only an admin of ${parent?.name || "the company"} can remove it` }, 403);
      if ((await organizationUsage(id)).projects.length || d.projects.some((item) => item.organizationId === id)) return J({ error: `${unit.name} still has projects. Move them first.` }, 400);
      d.organizations = d.organizations.filter((item) => item.id !== id);
      if (d.googleCalendars?.[id]) { const { [id]: _removed, ...rest } = d.googleCalendars; d.googleCalendars = rest; }
      log(d, me.name, "Removed " + (meta.get(id).kind === "subsidiary" ? "sub-company" : "department"), unit.name);
      await save(d);
      await removeOrgMeta(id);
      return J({ ok: true });
    }
    if (r === "project") {
      if (me.role !== "Admin") return J({ error: "Admin only" }, 403);
      const body = await req.json();
      const name = String(body.name || "").trim().slice(0, 60);
      if (!name) return J({ error: "Project name is required" }, 400);
      const organizationId = String(body.organizationId || project.organizationId || defaultOrganization.id);
      const organization = d.organizations.find((item) => item.id === organizationId);
      if (!organization || !(organization.adminIds || []).includes(account.id)) return J({ error: "Only an admin of this company can create a project in it" }, 403);
      if (d.projects.some((x) => x.organizationId === organizationId && x.name.toLowerCase() === name.toLowerCase())) return J({ error: "A project with this name already exists in this company" }, 400);
      const created = { id: uid().slice(0, 12), organizationId, name, tickets: [], files: [], audit: [], members: [{ memberId: account.id, role: "Admin", status: "active" }] };
      organization.adminIds = [...new Set([...(organization.adminIds || []), account.id])];
      created.audit.unshift({ at: new Date().toISOString(), who: me.name, act: "Created project", detail: name });
      d.projects.push(created); await save(d);
      return J({ ok: true, project: { id: created.id, name: created.name, organizationId: created.organizationId } });
    }
    if (r === "docutect-reply") {
      // "Reply to customer" on a ticket raised in DocuTect: it appears in the customer's DocuTect thread.
      if (me.role === "Client") return J({ error: "Not allowed" }, 403);
      const b = await req.json(), ticketId = String(b.id || ""), text = String(b.text || "").trim();
      if (project.id !== docutectProjectId()) return J({ error: "This project is not connected to DocuTect" }, 400);
      if (!text) return J({ error: "Write a reply first" }, 400);
      if (text.length > 5000) return J({ error: "Replies must be 5,000 characters or fewer" }, 400);
      const access = await loadTicketAccess(project.id, ticketId, d.tickets);
      if (!access) return J({ error: "Ticket not found" }, 404);
      if (!canManageTickets(me) && !ownsTicket(access, me.id)) return J({ error: "You can only reply on tickets assigned to you" }, 403);
      const ticket = await replyToDocutectCustomer(project.id, ticketId, me, text);
      if (!ticket) return J({ error: "This ticket did not come from DocuTect" }, 400);
      return J({ ok: true, ticket });
    }
    if (r === "tickets") {
      if (me.role === "Client") return J({ error: "Not allowed" }, 403);
      const b = await req.json();
      if (!Array.isArray(b.tickets)) return J({ error: "Invalid input" }, 400);
      // A Developer's browser only holds their own tickets; keep every other loaded ticket untouched
      // instead of reading its absence as a deletion, and refuse writes to tickets they cannot see.
      const hiddenTickets = limitedToOwnTickets(me) ? d.tickets.filter((t) => !ownsTicket(t, me.id)) : [];
      if (hiddenTickets.some((t) => b.tickets.some((x) => x.id === t.id))) return J({ error: "You can only update tickets assigned to you" }, 403);
      const previousIds = new Set(d.tickets.map((t) => t.id));
      for (const t of b.tickets) {
        const original = d.tickets.find((x) => x.id === t.id);
        if (original && original.details === t.details) continue;
        const problem = descriptionError(t.details);
        if (problem) return J({ error: `${previousIds.has(t.id) ? t.id + ": " : ""}${problem}` }, 400);
      }
      const gone = d.tickets.filter((t) => !hiddenTickets.includes(t) && !b.tickets.some((x) => x.id === t.id));
      const old = Object.fromEntries(d.tickets.map((t) => [t.id, t]));
      // The DocuTect link is server-owned, and customer messages that arrived after this browser loaded
      // the ticket must survive its save.
      b.tickets.forEach((t) => keepDocutectFields(old[t.id], t));
      // Admins and Collaborators manage every ticket. Other team members may raise tickets and update
      // the ones that are theirs (assigned to them or raised by them), but not reassign or delete.
      const manager = canManageTickets(me);
      if (!manager) {
        if (gone.length) return J({ error: "Only admins and collaborators can delete tickets" }, 403);
        for (const t of b.tickets) {
          const o = old[t.id];
          if (!o || sameTicket(o, t)) continue;
          if (!ownsTicket(o, me.id)) return J({ error: `You can only update tickets assigned to you (${o.id} is not)` }, 403);
          if (!sameIds(o.assignees, t.assignees)) return J({ error: "Only admins and collaborators can change assignees" }, 403);
          if ((o.raisedBy || "") !== (t.raisedBy || "") || (o.createdBy || "") !== (t.createdBy || "")) return J({ error: "Not allowed" }, 403);
        }
      }
      // Remember which team member raised each new ticket; never let an edit rewrite it.
      b.tickets.forEach((t) => {
        const o = old[t.id];
        if (o) { if (o.raisedBy) t.raisedBy = o.raisedBy; else delete t.raisedBy; }
        else t.raisedBy = me.id;
      });
      // The browser numbers new tickets from the page it has loaded, which can miss tickets on other
      // pages or created by clients. Re-number any new ticket whose id is already taken project-wide.
      const renamed = {};
      const newTickets = b.tickets.filter((t) => !old[t.id]);
      if (newTickets.length) {
        const taken = (await loadProjectTicketIds(project.id)) || d.tickets.map((t) => t.id);
        const used = new Set(taken);
        for (const t of newTickets) {
          if (used.has(t.id)) {
            const next = nextTicketId([...used], t.type);
            renamed[t.id] = next;
            t.id = next;
          }
          used.add(t.id);
        }
      }
      // Keep a client's own serial across staff edits; the browser may send a ticket without it.
      b.tickets.forEach((t) => {
        const o = old[t.id];
        if (o?.clientRef && !t.clientRef && o.createdBy === t.createdBy) t.clientRef = o.clientRef;
      });
      // Tickets staff raise on a client's behalf join that client's own numbering.
      const clientIds = new Set(project.members.filter((x) => x.role === "Client").map((x) => x.memberId));
      for (const clientId of new Set(b.tickets.filter((t) => !t.clientRef && clientIds.has(t.createdBy)).map((t) => t.createdBy))) {
        await assignClientRefs({ tickets: b.tickets }, project.id, clientId);
      }
      // Emails go out only after the save succeeds, so nobody is told about a change that was rejected.
      const jobs = [];
      b.tickets.forEach((t) => {
        const o = old[t.id];
        if (o) t.rem = o.deadline !== t.deadline ? [] : (o.rem || []);
        jobs.push(...assignmentEmails(d, t, o?.assignees || [], me, project.name, browserSiteUrl(u.origin)));
        if (!o) log(d, me.name, "Created " + t.id, t.title);
        else if (!sameTicket(o, t)) {
          const changes = ticketChanges(o, t, d.members);
          log(d, me.name, "Updated " + t.id, changes.length ? changes : t.title);
          const c = d.members.find((m) => m.id === t.createdBy);
          if (c && o.status !== "Completed" && t.status === "Completed") jobs.push(() => send(c.email, "Your ticket " + (t.clientRef || t.id) + " has been resolved",
            `<p>Hello ${emailHtml(c.name)},</p><p>Your ticket <b>${emailHtml(t.clientRef || t.id)}</b> - ${emailHtml(t.title)} has been marked as resolved.</p><p>Please <a href="${emailHtml(browserSiteUrl(u.origin))}">sign in to the portal</a> to review the solution and check the fix in your product. If you are not satisfied, you can reopen the ticket from the portal.</p>`));
        }
      });
      gone.forEach((t) => log(d, me.name, "Deleted " + t.id, t.title));
      // Status, priority and resolution changes of DocuTect tickets go back to DocuTect.
      const docutectEvents = project.id === docutectProjectId() ? b.tickets.flatMap((t) => docutectEventsForEdit(old[t.id], t)) : [];
      if (docutectEvents.length) jobs.push(() => queueDocutectEvents(docutectEvents).catch((error) => console.warn("DocuTect sync queue failed:", error?.message || error)));
      const goneIds = gone.map((t) => t.id);
      if (goneIds.length && !remote) d.files = d.files.filter((file) => !goneIds.includes(file.ticket));
      d.tickets = [...hiddenTickets, ...b.tickets]; await save(d);
      if (goneIds.length && remote) await deleteTicketFiles(project.id, goneIds).catch((error) => console.warn("Could not remove attachments of deleted tickets:", error?.message || error));
      await Promise.all(jobs.map((job) => job()));
      return J({ ok: true, renamed });
    }
    if (r === "client") {
      if (me.role !== "Client") return J({ error: "Not allowed" }, 403);
      const b = await req.json();
      if (b.action === "delete") {
        // A client may delete a ticket they raised; it disappears for the team as well.
        const t = d.tickets.find((x) => x.id === b.id && x.createdBy === me.id);
        if (!t) return J({ error: "This ticket cannot be deleted" }, 404);
        d.tickets = d.tickets.filter((x) => x !== t);
        if (!remote) d.files = d.files.filter((file) => file.ticket !== t.id);
        log(d, me.name, "Deleted " + t.id + (t.clientRef ? " (client " + t.clientRef + ")" : ""), t.title);
        await save(d);
        if (remote) await deleteTicketFiles(project.id, [t.id]).catch((error) => console.warn("Could not remove attachments of a deleted ticket:", error?.message || error));
        await Promise.all(emails(d, t.assignees || []).map((e) => send(e, "Ticket deleted by client: " + t.id, `<p>${esc(me.name)} deleted <b>${esc(t.id)}</b> - ${esc(t.title)}. It has been removed from the project.</p>`)));
        return J({ ok: true });
      }
      if (b.action === "reopen") {
        const t = d.tickets.find((x) => x.id === b.id && x.createdBy === me.id), why = String(b.reason || "").trim().slice(0, 500);
        if (!t || t.status !== "Completed" || !why) return J({ error: "This ticket cannot be reopened" }, 400);
        const previousStatus = t.status;
        t.status = "Reopened"; t.closed = ""; t.notes = [...(t.notes || []), { at: td(), by: me.name, text: "Reopened: " + why }];
        log(d, me.name, "Reopened " + t.id, [
          { field: "Status", old: previousStatus, new: t.status },
          { field: "Reopen reason", old: "—", new: why },
        ]); await save(d);
        // The assignees are told their ticket is back on their plate; project admins get a copy.
        const link = emailHtml(browserSiteUrl(u.origin));
        const ref = emailHtml(t.id) + (t.clientRef ? ` (client's ${emailHtml(t.clientRef)})` : "");
        const assigneeNames = d.members.filter((x) => (t.assignees || []).includes(x.id)).map((x) => x.name).join(", ");
        const assigneeEmails = emails(d, t.assignees || []);
        const adminIds = project.members.filter((x) => x.role === "Admin" && x.status !== "disabled").map((x) => x.memberId);
        const adminEmails = emails(d, adminIds).filter((e) => !assigneeEmails.includes(e));
        const reasonBlock = `<blockquote style="margin:12px 0;padding:10px 14px;border-left:3px solid #eb6834;background:#fff7ed">${emailHtml(why)}</blockquote>`;
        await Promise.all([
          ...assigneeEmails.map((e) => send(e, `Your ticket ${t.id} was reopened by the client`,
            `<p>Hello,</p><p><b>${emailHtml(me.name)}</b> reopened your ticket <b>${ref}</b> — ${emailHtml(t.title)} in <b>${emailHtml(project.name)}</b>. They are not satisfied with the solution.</p><p>Reason given:</p>${reasonBlock}<p>Please review the ticket and update its status once it is fixed.</p><p><a href="${link}">Open LoopDesk</a></p>`)),
          ...adminEmails.map((e) => send(e, `Copy: ticket ${t.id} reopened by ${me.name}`,
            `<p>This is a copy for project admins.</p><p><b>${emailHtml(me.name)}</b> (client) reopened <b>${ref}</b> — ${emailHtml(t.title)} in <b>${emailHtml(project.name)}</b>.</p><p>Reason given:</p>${reasonBlock}<p>Assigned to: <b>${assigneeNames ? emailHtml(assigneeNames) : "nobody yet — please assign it"}</b>${assigneeNames ? " (they have been emailed)" : ""}.</p><p><a href="${link}">Open LoopDesk</a></p>`)),
        ]);
        return J({ ok: true });
      }
      const x = b.ticket || {}, title = String(x.title || "").trim().slice(0, 150), details = String(x.details || "").trim();
      if (!title) return J({ error: "Title is required" }, 400);
      if (descriptionError(details)) return J({ error: descriptionError(details) }, 400);
      if (x.id) {
        const t = d.tickets.find((y) => y.id === x.id && y.createdBy === me.id);
        if (!t || t.status === "Completed") return J({ error: "This ticket cannot be edited" }, 400);
        const previous = { ...t };
        t.title = title; t.details = details;
        const changes = ticketChanges(previous, t, d.members);
        if (changes.length) log(d, me.name, "Updated " + t.id, changes);
        await save(d);
        return J({ id: t.id });
      }
      const type = x.type === "feature" ? "feature" : "issue";
      // A client only sees their own tickets, so number against every ticket in the project. If another
      // request takes the same number first, the save is rejected as a conflict; pick the next one.
      const projectTicketIds = async () => (await loadProjectTicketIds(project.id)) || d.tickets.map((y) => y.id);
      const t = { id: nextTicketId(await projectTicketIds(), type), type, date: td(), by: "Client", title, priority: "", assignees: [], details, version: "", deployed: "", status: "Open", closed: "", createdBy: me.id };
      d.tickets.push(t);
      await assignClientRefs(d, project.id, me.id);
      log(d, me.name, "Created " + t.id + (t.clientRef ? " (client " + t.clientRef + ")" : ""), title);
      const createdEvent = d.audit[0];
      for (let attempt = 0; ; attempt += 1) {
        try {
          await save(d);
          break;
        } catch (error) {
          if (attempt >= 2 || !String(error?.message || error).includes("A record was created by another request")) throw error;
          t.id = nextTicketId([...await projectTicketIds(), t.id], type);
          createdEvent.act = "Created " + t.id + (t.clientRef ? " (client " + t.clientRef + ")" : "");
        }
      }
      await Promise.all(d.members.filter((m) => m.role === "Admin").map((m) => send(m.email, "New client ticket " + t.id, `<p>${esc(me.name)} raised <b>${t.id}</b>${t.clientRef ? " (their " + esc(t.clientRef) + ")" : ""}: ${esc(title)}</p>`)));
      return J({ id: t.id, clientRef: t.clientRef });
    }
    if (r === "addlink") {
      const b = await req.json(), tk = String(b.ticket || "");
      if (!/^https?:\/\//i.test(b.url || "") || !CATS.includes(b.cat)) return J({ error: "Enter a valid http(s) link" }, 400);
      if (me.role === "Client" && !d.tickets.some((t) => t.id === tk && t.createdBy === me.id)) return J({ error: "Not allowed" }, 403);
      if (limitedToOwnTickets(me) && tk) {
        const access = await loadTicketAccess(project.id, tk, d.tickets);
        if (!access || !ownsTicket(access, me.id)) return J({ error: "You can only add links to tickets assigned to you" }, 403);
      }
      d.files.unshift({ id: uid().slice(0, 12), name: String(b.name || b.url).slice(0, 120), url: b.url, cat: b.cat, by: me.name, at: td(), ticket: tk });
      log(d, me.name, "Added document link", String(b.name || b.url)); await save(d);
      return J({ ok: true });
    }
    if (r === "upload") {
      const fd = await req.formData(), f = fd.get("file"), cat = String(fd.get("cat") || ""), tk = String(fd.get("ticket") || "");
      if (me.role === "Client" && !d.tickets.some((t) => t.id === tk && t.createdBy === me.id)) return J({ error: "Not allowed" }, 403);
      if (!CATS.includes(cat)) return J({ error: "Invalid category" }, 400);
      if (limitedToOwnTickets(me) && tk) {
        const access = await loadTicketAccess(project.id, tk, d.tickets);
        if (!access || !ownsTicket(access, me.id)) return J({ error: "You can only attach files to tickets assigned to you" }, 403);
      }
      if (!f || typeof f.arrayBuffer !== "function") return J({ error: "File is missing" }, 400);
      const fileProblem = attachmentError(f);
      if (fileProblem) return J({ error: fileProblem }, f.size > 0 && attachmentKind(f.name) ? 413 : 400);
      const buffer = Buffer.from(await f.arrayBuffer());
      if (!fileSignatureOk(f.name, buffer)) return J({ error: `"${f.name}" content does not match its file type. Upload a genuine image or document.` }, 400);
      const n = uid() + path.extname(f.name || "").toLowerCase().slice(0, 10);
      await putFile(n, buffer, f.type);
      d.files.unshift({ id: n, name: f.name, size: f.size, cat, by: me.name, at: td(), ticket: tk });
      log(d, me.name, "Uploaded file", f.name + " (" + cat + ")"); await save(d);
      return J({ ok: true });
    }
    if (r === "filedel") {
      const b = await req.json(), x = d.files.find((y) => y.id === b.id);
      if (me.role === "Collaborator" || me.role === "Client") return J({ error: "Not allowed" }, 403);
      if (x) { if (!x.url) await delFile(path.basename(x.id)); d.files = d.files.filter((y) => y !== x); log(d, me.name, "Deleted file", x.name); await save(d); }
      return J({ ok: true });
    }
    // A Collaborator may also invite, but not as Admin or Collaborator.
    if (me.role !== "Admin" && !(r === "invite" && me.role === "Collaborator")) return J({ error: "Admin only" }, 403);
    const b = await req.json();
    if (r === "invite") {
      b.email = String(b.email || "").trim().toLowerCase();
      if (!ROLES.includes(b.role) || !b.email) return J({ error: "Invalid input" }, 400);
      if (me.role !== "Admin" && ["Admin", "Collaborator"].includes(b.role)) return J({ error: "Only an Admin can invite someone as Admin or Collaborator" }, 403);
      const existing = d.members.find((x) => x.email === b.email);
      if (existing && project.members.some((x) => x.memberId === existing.id)) return J({ error: "Already a member of " + project.name }, 400);
      if (d.invites.some((x) => x.projectId === project.id && x.email === b.email)) return J({ error: "An invitation is already pending for this project" }, 400);
      const token = uid(), link = browserSiteUrl(u.origin) + "/?invite=" + token;
      d.invites.push({ token, email: b.email, role: b.role, projectId: project.id, invitedByName: me.name, invitedByEmail: me.email }); await save(d);
      log(d, me.name, "Invited member", b.email + " to " + project.name + " as " + b.role); await save(d);
      const result = await mail(b.email, link, b.role, project.name, await organizationPath(d.organizations, project.organizationId), { name: me.name, email: me.email });
      return J({ link, sent: result.sent, emailError: result.error });
    }
    if (r === "adminreset") {
      const x = d.members.find((y) => y.id === b.id);
      if (!x) return J({ error: "Not found" }, 404);
      const o = await resetLink(d, x, u.origin); log(d, me.name, "Sent password reset to", x.name); await save(d);
      return J(o);
    }
    if (r === "status") {
      const x = d.members.find((y) => y.id === b.id), entry = project.members.find((y) => y.memberId === b.id);
      if (x && entry && x.id !== account.id) {
        if (b.disabled && entry.role === "Admin" && entry.status !== "disabled" && project.members.filter((y) => y.role === "Admin" && y.status !== "disabled").length < 2) return J({ error: "A project must have at least one active admin" }, 400);
        entry.status = b.disabled ? "disabled" : "active"; log(d, me.name, b.disabled ? "Disabled project member" : "Enabled project member", x.name + " in " + project.name); await save(d);
      }
      return J({ ok: true });
    }
    if (r === "role") {
      const x = d.members.find((x) => x.id === b.id), entry = project.members.find((y) => y.memberId === b.id);
      if (!ROLES.includes(b.role)) return J({ error: "Invalid role" }, 400);
      if (x && entry && x.id !== account.id) {
        if (entry.role === "Admin" && b.role !== "Admin" && entry.status !== "disabled" && project.members.filter((y) => y.role === "Admin" && y.status !== "disabled").length < 2) return J({ error: "A project must have at least one active admin" }, 400);
        entry.role = b.role; log(d, me.name, "Changed project role", x.name + " to " + b.role + " in " + project.name); await save(d);
      }
      return J({ ok: true });
    }
    if (r === "remove") {
      if (b.token) d.invites = d.invites.filter((x) => x.token !== b.token || x.projectId !== project.id);
      else if (b.id !== account.id) {
        const removed = d.members.find((x) => x.id === b.id);
        const entry = project.members.find((x) => x.memberId === b.id);
        if (entry && entry.role === "Admin" && entry.status !== "disabled" && project.members.filter((x) => x.role === "Admin" && x.status !== "disabled").length < 2) return J({ error: "A project must have at least one active admin" }, 400);
        project.members = project.members.filter((x) => x.memberId !== b.id);
        project.tickets.forEach((t) => { t.assignees = (t.assignees || []).filter((id) => id !== b.id); });
        log(d, me.name, "Removed project member", (removed || {}).name + " from " + project.name);
      }
      await save(d);
      return J({ ok: true });
    }
  } catch (e) {
    const message = String(e);
    if (isWorkspaceWriteBusy(e)) {
      return J({ error: "Another workspace update is being processed. Please retry shortly." }, 503, { "Retry-After": "1" });
    }
    const conflict = message.includes("Concurrent update detected") || message.includes("A record was created by another request");
    return J({ error: conflict ? "This record changed in another request. Reload the page and retry." : publicErrorMessage(e, "API request") }, conflict ? 409 : 500);
  }
  return J({ error: "not found" }, 404);
}
// Writes that do not change what other people see in the project; everything else bumps the
// project's version so open browsers refresh automatically.
const NO_PULSE = new Set(["pulse", "chat", "meeting-ai", "login", "logout", "logoutall", "forgot", "reset", "accept", "cron", "integrations"]);
const handle = async (req, { params }, method) => {
  try {
    const response = await h(req, params.p, method);
    if (method === "POST" && response.status < 400 && !NO_PULSE.has(params.p[0])) {
      await bumpProjectVersion(new URL(req.url).searchParams.get("project") || "");
    }
    return response;
  } catch (error) {
    if (isWorkspaceWriteBusy(error)) {
      return J({ error: "Another workspace update is being processed. Please retry shortly." }, 503, { "Retry-After": "1" });
    }
    const conflict = String(error.message).includes("Concurrent update detected") || String(error.message).includes("A record was created by another request");
    return J({ error: conflict ? "This record changed in another request. Reload the page and retry." : publicErrorMessage(error, "API request") }, conflict ? 409 : 500);
  }
};
export const GET = (req, context) => handle(req, context, "GET");
export const POST = (req, context) => handle(req, context, "POST");
