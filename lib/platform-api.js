// Platform Admin console API: the LoopDesk operator (Solexes) sees every company that signed up and
// can suspend / reactivate it or change its plan. Only the emails in PLATFORM_ADMIN_EMAILS
// (comma separated; defaults to ADMIN_EMAIL) can use it. It never opens a company's own data.
import fs from "fs";
import { publicErrorMessage } from "./http-error";
import path from "path";
import { remote } from "./store";
import { loadAllOrgMeta, removeOrgMeta, updateOrgMeta } from "./tenant-store";

const U = process.env.SUPABASE_URL, K = process.env.SUPABASE_SERVICE_KEY;
const H = (x = {}) => ({ apikey: K, ...(String(K).startsWith("sb_") ? {} : { Authorization: "Bearer " + K }), ...x });
const J = (o, s = 200) => Response.json(o, { status: s, headers: { "Cache-Control": "no-store" } });
const enc = encodeURIComponent;
export const PLANS = ["trial", "starter", "business", "enterprise"];

export const platformAdminEmails = () => (process.env.PLATFORM_ADMIN_EMAILS || process.env.ADMIN_EMAIL || "")
  .split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
export const isPlatformAdmin = (email) => !!email && platformAdminEmails().includes(String(email).toLowerCase());

async function rest(pathAndQuery) {
  const response = await fetch(`${U}/rest/v1/${pathAndQuery}`, { headers: H(), cache: "no-store" });
  if (!response.ok) throw new Error(`Database request failed: ${response.status} ${await response.text()}`);
  return response.json();
}
async function all(table, select) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await rest(`${table}?select=${select}&limit=1000&offset=${offset}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function sessionMember(token) {
  if (!token) return null;
  if (!remote) {
    const d = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "db.json"), "utf8"));
    const member = d.members.find((m) => m.status !== "disabled" && (m.sessions || []).includes(token));
    return member ? { id: member.id, name: member.name, email: member.email } : null;
  }
  const [row] = await rest(`member_sessions?token=eq.${enc(token)}&select=expires_at,members(id,name,email,status)&limit=1`);
  if (!row || (row.expires_at != null && Number(row.expires_at) <= Date.now()) || row.members?.status === "disabled") return null;
  return row.members;
}

const groupBy = (rows, keyOf) => {
  const groups = new Map();
  rows.forEach((row) => {
    const key = keyOf(row);
    if (groups.has(key)) groups.get(key).push(row); else groups.set(key, [row]);
  });
  return groups;
};

// Every company with its departments / sub-companies, projects, people and owner.
async function overview() {
  let organizations, admins, projects, memberships, members, meta;
  if (!remote) {
    const d = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "db.json"), "utf8"));
    organizations = (d.organizations || []).map((o) => ({ id: o.id, name: o.name, created_at: "" }));
    admins = (d.organizations || []).flatMap((o) => (o.adminIds || []).map((memberId) => ({ organization_id: o.id, member_id: memberId })));
    projects = d.projects.map((p) => ({ id: p.id, organization_id: p.organizationId, name: p.name }));
    memberships = d.projects.flatMap((p) => p.members.map((m) => ({ project_id: p.id, member_id: m.memberId, status: m.status })));
    members = d.members.map((m) => ({ id: m.id, name: m.name, email: m.email }));
  } else {
    // Every table (and the company settings) is read in one parallel round trip.
    [organizations, admins, projects, memberships, meta] = await Promise.all([
      all("organizations", "id,name,created_at"),
      all("organization_admins", "organization_id,member_id"),
      all("projects", "id,organization_id,name"),
      all("project_members", "project_id,member_id,status"),
      loadAllOrgMeta(),
    ]);
    members = null;
  }
  meta ||= await loadAllOrgMeta();
  // Indexes so each company is counted in time proportional to its own size, not the whole platform.
  const projectsByOrg = groupBy(projects, (p) => p.organization_id);
  const peopleByProject = groupBy(memberships.filter((x) => x.status !== "disabled"), (x) => x.project_id);
  const firstAdminByOrg = new Map();
  admins.forEach((a) => { if (!firstAdminByOrg.has(a.organization_id)) firstAdminByOrg.set(a.organization_id, a.member_id); });
  const childrenOf = new Map();
  organizations.forEach((o) => {
    const parentId = meta.get(o.id)?.parentId;
    if (parentId) childrenOf.set(parentId, [...(childrenOf.get(parentId) || []), o]);
  });
  const tenants = organizations.filter((o) => !meta.get(o.id)?.parentId).map((o) => {
    const m = meta.get(o.id) || {};
    const children = childrenOf.get(o.id) || [];
    const tenantProjects = [o.id, ...children.map((c) => c.id)].flatMap((id) => projectsByOrg.get(id) || []);
    const people = new Set(tenantProjects.flatMap((p) => (peopleByProject.get(p.id) || []).map((x) => x.member_id)));
    const ownerId = m.ownerId || firstAdminByOrg.get(o.id) || "";
    return {
      id: o.id, name: o.name, status: m.status || "active", plan: m.plan || "", createdAt: m.createdAt || (o.created_at ? Date.parse(o.created_at) : 0),
      signedUp: !!m.ownerId && m.plan !== "", ownerId,
      departments: children.filter((c) => meta.get(c.id)?.kind === "department").map((c) => c.name),
      subsidiaries: children.filter((c) => meta.get(c.id)?.kind === "subsidiary").map((c) => c.name),
      projects: tenantProjects.length, people: people.size,
    };
  });
  // Owner names and emails, looked up only for the owners.
  const ownerIds = [...new Set(tenants.map((t) => t.ownerId).filter(Boolean))];
  if (!members && ownerIds.length) members = await rest(`members?id=in.(${ownerIds.map((id) => `"${id.replace(/"/g, "")}"`).join(",")})&select=id,name,email`);
  const byId = new Map((members || []).map((m) => [m.id, m]));
  tenants.forEach((t) => { const owner = byId.get(t.ownerId); t.ownerName = owner?.name || ""; t.ownerEmail = owner?.email || ""; delete t.ownerId; });
  return tenants.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// ---------------------------------------------------------------------------------------------
// Deleting a company: the company, its departments / sub-companies, every project in them with all
// their data (tickets, files, meetings, notes, chat), and the accounts that belong to no other
// company. Platform admins' own accounts are never deleted. Shown as a preview first.
// ---------------------------------------------------------------------------------------------
const inList = (ids) => `in.(${ids.map((id) => `"${String(id).replace(/["\\]/g, "")}"`).join(",")})`;
const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
async function write(method, pathAndQuery, body) {
  const response = await fetch(`${U}/rest/v1/${pathAndQuery}`, { method, headers: H({ "Content-Type": "application/json", Prefer: "return=minimal" }), body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  if (!response.ok) throw new Error(`Database request failed: ${response.status} ${await response.text()}`);
}
async function countRows(table, filter) {
  const response = await fetch(`${U}/rest/v1/${table}?${filter}&select=*`, { method: "HEAD", headers: H({ Prefer: "count=exact" }), cache: "no-store" });
  return Number(String(response.headers.get("content-range") || "").split("/")[1]) || 0;
}
// Rows from an "in (...)" filter, in batches so the address stays short.
async function restIn(table, column, ids, select, extra = "") {
  const rows = [];
  for (const part of chunks(ids, 80)) rows.push(...await rest(`${table}?${column}=${inList(part)}${extra}&select=${select}`));
  return rows;
}
const storedFiles = ({ files = [], notes = [], tasks = [] }) => [...new Set([
  ...files.filter((file) => !file.url).map((file) => file.id),
  ...notes.flatMap((note) => [...(note.audioFiles || []), note.audioFile].filter(Boolean).map((clip) => clip.id)),
  ...tasks.flatMap((task) => (task.attachments || []).map((file) => file.id)),
].filter(Boolean).map((id) => path.basename(String(id))))];

// What deleting a company, a department / sub-company, or one project removes. `kind` is "company",
// "unit" or "project". People are removed only when they belong to nothing else.
const fail = (message, status) => Object.assign(new Error(message), { status });
export async function deletionScope(kind, id, me) {
  const meta = await loadAllOrgMeta();
  if (kind === "company" && meta.get(id)?.parentId) throw fail("Choose a main company, not a department", 400);
  if (kind === "unit" && !meta.get(id)?.parentId) throw fail("Choose a department or sub-company", 400);
  const unitIds = kind === "company" ? [...meta.entries()].filter(([, m]) => m.parentId === id).map(([unitId]) => unitId) : [];
  const orgIds = kind === "project" ? [] : [id, ...unitIds];
  const keepEmails = new Set(platformAdminEmails());
  if (!remote) {
    const d = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data", "db.json"), "utf8"));
    const target = kind === "project" ? d.projects.find((p) => p.id === id) : (d.organizations || []).find((o) => o.id === id);
    if (!target) throw fail(kind === "project" ? "Project not found" : "Company not found", 404);
    const projects = kind === "project" ? [target] : d.projects.filter((p) => orgIds.includes(p.organizationId));
    const projectIds = projects.map((p) => p.id);
    const candidates = new Set([...projects.flatMap((p) => p.members.map((m) => m.memberId)), ...d.organizations.filter((o) => orgIds.includes(o.id)).flatMap((o) => o.adminIds || [])]);
    const elsewhere = new Set([...d.projects.filter((p) => !projectIds.includes(p.id)).flatMap((p) => p.members.map((m) => m.memberId)), ...d.organizations.filter((o) => !orgIds.includes(o.id)).flatMap((o) => o.adminIds || [])]);
    const removable = d.members.filter((m) => candidates.has(m.id) && !elsewhere.has(m.id) && m.id !== me.id && !keepEmails.has(String(m.email || "").toLowerCase()));
    const notes = (d.meetingNotes || []).filter((n) => projectIds.includes(n.projectId));
    return {
      kind, target: { id: target.id, name: target.name, organizationId: target.organizationId || "" }, orgIds, projectIds, removableIds: removable.map((m) => m.id),
      summary: {
        name: target.name, units: d.organizations.filter((o) => unitIds.includes(o.id)).map((o) => o.name), projects: projects.map((p) => p.name),
        peopleRemoved: removable.length, peopleKept: candidates.size - removable.length,
        tickets: projects.reduce((n, p) => n + (p.tickets || []).length, 0), files: projects.reduce((n, p) => n + (p.files || []).length, 0),
        meetings: (d.meetings || []).filter((m) => projectIds.includes(m.projectId)).length, notes: notes.length,
      },
      files: storedFiles({ files: projects.flatMap((p) => p.files || []), notes, tasks: notes.flatMap((n) => n.tasks || []) }),
    };
  }
  const [target] = kind === "project"
    ? await rest(`projects?id=eq.${enc(id)}&select=id,name,organization_id`)
    : await rest(`organizations?id=eq.${enc(id)}&select=id,name`);
  if (!target) throw fail(kind === "project" ? "Project not found" : "Company not found", 404);
  const units = unitIds.length ? await restIn("organizations", "id", unitIds, "id,name") : [];
  const projects = kind === "project" ? [target] : await restIn("projects", "organization_id", orgIds, "id,name");
  const projectIds = projects.map((p) => p.id);
  const memberships = projectIds.length ? await restIn("project_members", "project_id", projectIds, "member_id") : [];
  const admins = orgIds.length ? await restIn("organization_admins", "organization_id", orgIds, "member_id") : [];
  const candidates = [...new Set([...memberships, ...admins].map((row) => row.member_id))];
  const elsewhere = new Set();
  if (candidates.length) {
    (await restIn("project_members", "member_id", candidates, "member_id", projectIds.length ? `&project_id=not.${inList(projectIds)}` : "")).forEach((row) => elsewhere.add(row.member_id));
    (await restIn("organization_admins", "member_id", candidates, "member_id", orgIds.length ? `&organization_id=not.${inList(orgIds)}` : "")).forEach((row) => elsewhere.add(row.member_id));
  }
  const people = candidates.length ? await restIn("members", "id", candidates, "id,email") : [];
  const removable = people.filter((m) => !elsewhere.has(m.id) && m.id !== me.id && !keepEmails.has(String(m.email || "").toLowerCase()));
  const count = async (table) => {
    let total = 0;
    for (const part of chunks(projectIds, 80)) total += await countRows(table, `project_id=${inList(part)}`);
    return total;
  };
  const [tickets, files, meetings, notes] = await Promise.all(["tickets", "project_files", "meetings", "meeting_notes"].map(count));
  return {
    kind, target: { id: target.id, name: target.name, organizationId: target.organization_id || "" }, orgIds, projectIds, removableIds: removable.map((m) => m.id),
    summary: { name: target.name, units: units.map((u) => u.name), projects: projects.map((p) => p.name), peopleRemoved: removable.length, peopleKept: candidates.length - removable.length, tickets, files, meetings, notes },
  };
}

export async function deleteScope(scope) {
  const { orgIds, projectIds, removableIds } = scope;
  if (!remote) {
    const file = path.join(process.cwd(), "data", "db.json");
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const name of scope.files) { try { fs.unlinkSync(path.join(process.cwd(), "data", "uploads", name)); } catch {} }
    d.projects = d.projects.filter((p) => !projectIds.includes(p.id));
    d.meetings = (d.meetings || []).filter((m) => !projectIds.includes(m.projectId));
    d.meetingNotes = (d.meetingNotes || []).filter((n) => !projectIds.includes(n.projectId));
    d.invites = (d.invites || []).filter((i) => !projectIds.includes(i.projectId));
    d.meetingEditRequests = (d.meetingEditRequests || []).filter((r) => !projectIds.includes(r.projectId));
    d.organizations = d.organizations.filter((o) => !orgIds.includes(o.id));
    orgIds.forEach((id) => { if (d.googleCalendars) delete d.googleCalendars[id]; });
    d.members = d.members.filter((m) => !removableIds.includes(m.id));
    fs.writeFileSync(file + ".tmp", JSON.stringify(d, null, 1)); fs.renameSync(file + ".tmp", file);
    for (const id of orgIds) await removeOrgMeta(id);
    return;
  }
  // Stored files first, while the rows that name them still exist.
  const notes = projectIds.length ? await restIn("meeting_notes", "project_id", projectIds, "id,payload") : [];
  const files = projectIds.length ? await restIn("project_files", "project_id", projectIds, "id,payload") : [];
  const tasks = notes.length ? await restIn("meeting_note_tasks", "note_id", notes.map((n) => n.id), "payload") : [];
  const names = storedFiles({ files: files.map((f) => ({ id: f.id, url: f.payload?.url })), notes: notes.map((n) => n.payload || {}), tasks: tasks.map((t) => t.payload || {}) });
  for (const part of chunks(names, 100)) {
    await fetch(`${U}/storage/v1/object/uploads`, { method: "DELETE", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: part }) }).catch(() => {});
  }
  // Deleting a project removes its tickets, files, audit, meetings, notes, invites and chat with it.
  for (const part of chunks(projectIds, 80)) await write("DELETE", `projects?id=${inList(part)}`);
  for (const id of projectIds) await write("DELETE", `workspace_meta?key=like.${enc(`monthly-report:*:${id}`)}`).catch(() => {});
  // The company and its units (their admins, settings and calendar connection go with them).
  if (orgIds.length) await write("DELETE", `organizations?id=${inList(orgIds)}`);
  // Accounts that belonged only to this company. One still named on another company's calendar
  // connection is kept, since deleting it would break that connection.
  let ids = removableIds;
  if (ids.length) {
    const linked = new Set((await restIn("google_calendar_connections", "connected_by", ids, "connected_by")).map((row) => row.connected_by));
    ids = ids.filter((id) => !linked.has(id));
  }
  for (const part of chunks(ids, 80)) {
    await write("DELETE", `workspace_meta?key=${inList(part.map((id) => "push:" + id))}`).catch(() => {});
    await write("DELETE", `members?id=${inList(part)}`);
  }
}

export async function platformRequest(req, method, key) {
  try {
    const me = await sessionMember(key);
    if (!me) return J({ error: "denied" }, 401);
    if (!isPlatformAdmin(me.email)) return J({ error: "Platform admins only" }, 403);
    if (method === "GET") return J({ tenants: await overview(), plans: PLANS, signupsOpen: String(process.env.SIGNUP_DISABLED || "").toLowerCase() !== "true" });
    const b = await req.json();
    const organizationId = String(b.organizationId || "");
    if (!organizationId) return J({ error: "Choose a company" }, 400);
    if (b.action === "set-status") {
      if (!["active", "suspended"].includes(b.status)) return J({ error: "Invalid status" }, 400);
      return J({ ok: true, meta: await updateOrgMeta(organizationId, { status: b.status }) });
    }
    if (b.action === "set-plan") {
      if (!PLANS.includes(b.plan)) return J({ error: "Invalid plan" }, 400);
      return J({ ok: true, meta: await updateOrgMeta(organizationId, { plan: b.plan }) });
    }
    if (b.action === "delete-preview" || b.action === "delete-company") {
      const scope = await deletionScope("company", organizationId, me);
      if (b.action === "delete-preview") return J({ ok: true, summary: scope.summary });
      // The company's exact name must be typed to delete it.
      if (String(b.confirmName || "").trim() !== scope.target.name) return J({ error: `Type the company name exactly (${scope.target.name}) to delete it` }, 400);
      await deleteScope(scope);
      return J({ ok: true, deleted: scope.summary });
    }
    return J({ error: "Unknown action" }, 400);
  } catch (error) {
    if (error?.status) return J({ error: error.message }, error.status);
    return J({ error: publicErrorMessage(error, "Platform request") }, 500);
  }
}
