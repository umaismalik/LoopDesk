"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

// Line icons for the company facts (the same stroke style as the rest of the app).
const FOLDER = "M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z";
const PEOPLE = "M16 19v-1a4 4 0 00-4-4H7a4 4 0 00-4 4v1M9.5 10a3 3 0 100-6 3 3 0 000 6zM21 19v-1a4 4 0 00-3-3.9M15 4.1a3 3 0 010 5.8";
const TAG = "M20.6 13.4l-7.2 7.2a2 2 0 01-2.8 0L3 13V3h10l7.6 7.6a2 2 0 010 2.8zM7.5 7.5h.01";
const BUILDING = "M4 21V5a2 2 0 012-2h8a2 2 0 012 2v16M16 9h2a2 2 0 012 2v10M3 21h18M8 7h4M8 11h4M8 15h4";
const CALENDAR = "M8 3v3M16 3v3M4 8h16M5 5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1z";
const Fact = ({ d }) => <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;

// Super Admin (platform) console: every company on LoopDesk (signed up or existing), with its owner, size and
// plan. The operator can change a company's plan or suspend / reactivate it. Company data itself
// (tickets, chats, files) is never shown here.
const PLAN_LABEL = { trial: "Trial", starter: "Starter", business: "Business", enterprise: "Enterprise", "": "Not set" };
const initials = (name) => String(name || "?").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const dateLabel = (ms) => ms ? new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—";

// The last list this browser loaded is shown at once while the fresh one loads. It belongs to the
// session that loaded it and is removed at sign-out (see clearSession in app/page.js).
export const PLATFORM_CACHE = "rw-platform-cache";
const readCache = (keyValue) => {
  try {
    const cached = JSON.parse(localStorage.getItem(PLATFORM_CACHE) || "null");
    return cached?.sessionKey === keyValue && Array.isArray(cached.data?.tenants) ? cached.data : null;
  } catch { return null; }
};
const writeCache = (keyValue, data) => {
  try { localStorage.setItem(PLATFORM_CACHE, JSON.stringify({ sessionKey: keyValue, data })); } catch {}
};

export default function PlatformConsole({ keyValue, onCompanyDeleted }) {
  const [cached] = useState(() => readCache(keyValue));
  const [data, setData] = useState(cached || { tenants: [], plans: [], signupsOpen: true });
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [busyId, setBusyId] = useState("");
  // Deleting a company: { tenant, summary, typed, busy, error }.
  const [removal, setRemoval] = useState(null);

  const call = useCallback(async (body) => {
    try {
      const response = await fetch("/api/platform", {
        method: body ? "POST" : "GET",
        headers: { "x-key": keyValue, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
      return { ...(await response.json().catch(() => ({}))), ok: response.ok };
    } catch {
      return { ok: false, error: "Unable to reach the server" };
    }
  }, [keyValue]);
  const refresh = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    const result = await call();
    setLoading(false);
    if (!result.ok) { setError(result.error || "Could not load companies"); return; }
    const { ok, ...fresh } = result;
    setError(""); setData(fresh); writeCache(keyValue, fresh);
  }, [call, keyValue]);
  // With a saved list on screen, the refresh happens without a loading state.
  useEffect(() => { refresh({ quiet: !!cached }); }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = async (tenant, body, message) => {
    if (body.status === "suspended" && !confirm(`Suspend ${tenant.name}? Its members will not be able to use LoopDesk until you reactivate it. No data is deleted.`)) return;
    setBusyId(tenant.id); setNotice(""); setError("");
    const result = await call({ organizationId: tenant.id, ...body });
    setBusyId("");
    if (!result.ok) { setError(result.error || "Could not save"); return; }
    setData((d) => {
      const next = { ...d, tenants: d.tenants.map((t) => t.id === tenant.id ? { ...t, ...("status" in body ? { status: body.status } : {}), ...("plan" in body ? { plan: body.plan } : {}) } : t) };
      writeCache(keyValue, next);
      return next;
    });
    setNotice(message);
  };

  const startRemoval = async (tenant) => {
    setNotice(""); setError("");
    setRemoval({ tenant, summary: null, typed: "", busy: true, error: "" });
    const result = await call({ organizationId: tenant.id, action: "delete-preview" });
    setRemoval((r) => r && r.tenant.id === tenant.id ? { ...r, busy: false, summary: result.ok ? result.summary : null, error: result.ok ? "" : result.error || "Could not read the company" } : r);
  };
  const confirmRemoval = async (event) => {
    event.preventDefault();
    if (!removal?.summary || removal.typed.trim() !== removal.tenant.name) return;
    setRemoval((r) => ({ ...r, busy: true, error: "" }));
    const result = await call({ organizationId: removal.tenant.id, action: "delete-company", confirmName: removal.typed.trim() });
    if (!result.ok) { setRemoval((r) => ({ ...r, busy: false, error: result.error || "Could not delete the company" })); return; }
    const name = removal.tenant.name;
    setRemoval(null);
    const removedId = removal.tenant.id;
    setData((d) => { const next = { ...d, tenants: d.tenants.filter((t) => t.id !== removedId) }; writeCache(keyValue, next); return next; });
    setNotice(`${name} and all its data were deleted.`);
    onCompanyDeleted?.();
  };

  const monthAgo = Date.now() - 30 * 864e5;
  const stats = useMemo(() => ({
    total: data.tenants.length,
    active: data.tenants.filter((t) => t.status !== "suspended").length,
    suspended: data.tenants.filter((t) => t.status === "suspended").length,
    recent: data.tenants.filter((t) => t.createdAt > monthAgo).length,
    people: data.tenants.reduce((sum, t) => sum + t.people, 0),
  }), [data.tenants, monthAgo]);
  const q = query.trim().toLowerCase();
  const rows = data.tenants.filter((t) => (!statusFilter || (statusFilter === "suspended" ? t.status === "suspended" : t.status !== "suspended"))
    && (!q || `${t.name} ${t.ownerName} ${t.ownerEmail} ${t.departments.join(" ")} ${t.subsidiaries.join(" ")}`.toLowerCase().includes(q)));

  return <section className="pc">
    <header className="pc-hero">
      <div>
        <span className="pc-eyebrow">PLATFORM ADMIN</span>
        <h2>Companies on LoopDesk</h2>
        <p>Every company workspace: owner, size and plan. Suspend a company to pause its access without deleting any data.</p>
      </div>
      <span className={"pc-signups" + (data.signupsOpen ? " open" : "")}>{data.signupsOpen ? "Self sign-up is open" : "Self sign-up is closed (SIGNUP_DISABLED)"}</span>
      <div className="pc-stats">
        <div><b>{stats.total}</b><span>Companies</span></div>
        <div className="ok"><b>{stats.active}</b><span>Active</span></div>
        <div className={stats.suspended ? "bad" : ""}><b>{stats.suspended}</b><span>Suspended</span></div>
        <div className="info"><b>{stats.recent}</b><span>New in 30 days</span></div>
        <div><b>{stats.people}</b><span>People</span></div>
      </div>
    </header>

    <div className="pc-bar">
      <div className="activity-search">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input type="search" placeholder="Search company, owner or email…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search companies" />
      </div>
      <div className="seg" role="group" aria-label="Filter by status">
        {[["", "All"], ["active", "Active"], ["suspended", "Suspended"]].map(([value, label]) => <button type="button" key={label} className={statusFilter === value ? "on" : ""} aria-pressed={statusFilter === value} onClick={() => setStatusFilter(value)}>{label}</button>)}
      </div>
      <button type="button" className="btn alt" onClick={refresh} disabled={loading}>{loading ? "Loading…" : "Refresh"}</button>
    </div>
    {error && <div className="meeting-alert" role="alert">{error}</div>}
    {notice && <div className="meeting-success" role="status">{notice}</div>}

    <div className="pc-list">
      {loading && !data.tenants.length && <div className="mn-skeleton"><span /><span /><span /></div>}
      {!loading && !rows.length && <div className="activity-empty"><b>{data.tenants.length ? "No company matches" : "No companies yet"}</b><span>{data.tenants.length ? "Try another search or filter." : "Companies appear here when they sign up."}</span></div>}
      {rows.map((t, index) => <article key={t.id} className={"pc-card" + (t.status === "suspended" ? " suspended" : "")} style={{ animationDelay: `${Math.min(index, 10) * 35}ms` }}>
        <span className="pc-logo">{initials(t.name)}</span>
        <div className="pc-main">
          <div className="pc-title"><b>{t.name}</b><span className={"pc-status " + (t.status === "suspended" ? "bad" : "ok")}>{t.status === "suspended" ? "Suspended" : "Active"}</span></div>
          <p className="pc-owner">{t.ownerName ? <>{t.ownerName} · <a href={"mailto:" + t.ownerEmail}>{t.ownerEmail}</a></> : "Owner not recorded"}</p>
          <div className="pc-facts">
            <span><Fact d={FOLDER} />{t.projects} project{t.projects === 1 ? "" : "s"}</span>
            <span><Fact d={PEOPLE} />{t.people} {t.people === 1 ? "person" : "people"}</span>
            {t.departments.length > 0 && <span title={t.departments.join(", ")}><Fact d={TAG} />{t.departments.length} department{t.departments.length === 1 ? "" : "s"}</span>}
            {t.subsidiaries.length > 0 && <span title={t.subsidiaries.join(", ")}><Fact d={BUILDING} />{t.subsidiaries.length} sub-compan{t.subsidiaries.length === 1 ? "y" : "ies"}</span>}
            <span><Fact d={CALENDAR} />Since {dateLabel(t.createdAt)}</span>
          </div>
        </div>
        <div className="pc-actions">
          <label>Plan<select value={t.plan || ""} disabled={busyId === t.id} onChange={(e) => change(t, { action: "set-plan", plan: e.target.value }, `${t.name} is now on the ${PLAN_LABEL[e.target.value]} plan.`)}>
            {!t.plan && <option value="">Not set</option>}
            {data.plans.map((plan) => <option key={plan} value={plan}>{PLAN_LABEL[plan] || plan}</option>)}
          </select></label>
          {t.status === "suspended"
            ? <button type="button" className="btn" disabled={busyId === t.id} onClick={() => change(t, { action: "set-status", status: "active" }, `${t.name} is active again.`)}>Reactivate</button>
            : <button type="button" className="btn alt pc-suspend" disabled={busyId === t.id} onClick={() => change(t, { action: "set-status", status: "suspended" }, `${t.name} is suspended. Its members can no longer use LoopDesk.`)}>Suspend</button>}
          <button type="button" className="btn alt pc-delete" disabled={busyId === t.id} onClick={() => startRemoval(t)}>Delete</button>
        </div>
      </article>)}
    </div>
    {removal && <div className="ov" onClick={() => !removal.busy && setRemoval(null)}><form className="modal pc-remove" onClick={(e) => e.stopPropagation()} onSubmit={confirmRemoval} aria-label={`Delete ${removal.tenant.name}`}>
      <h2>Delete {removal.tenant.name}?</h2>
      {!removal.summary && removal.busy && <p className="note">Checking what this company holds…</p>}
      {removal.summary && <>
        <p className="pc-remove-warn">This permanently deletes the company and everything in it. It cannot be undone.</p>
        <ul className="pc-remove-list">
          <li>{plural(removal.summary.projects.length, "project", "projects")}{removal.summary.projects.length ? `: ${removal.summary.projects.join(", ")}` : ""}</li>
          {!!removal.summary.units.length && <li>{plural(removal.summary.units.length, "department or sub-company", "departments or sub-companies")}: {removal.summary.units.join(", ")}</li>}
          <li>{plural(removal.summary.tickets, "ticket", "tickets")}, {plural(removal.summary.files, "file", "files")}, {plural(removal.summary.meetings, "meeting", "meetings")}, {plural(removal.summary.notes, "meeting note", "meeting notes")}, and all team chat</li>
          <li>{removal.summary.peopleRemoved === 1 ? "1 account that belongs" : `${removal.summary.peopleRemoved} accounts that belong`} only to this company{removal.summary.peopleKept ? ` (${plural(removal.summary.peopleKept, "person who also works", "people who also work")} in another company ${removal.summary.peopleKept === 1 ? "keeps their account" : "keep their accounts"})` : ""}</li>
        </ul>
        <label><span>Type <b>{removal.tenant.name}</b> to confirm</span><input autoFocus value={removal.typed} onChange={(e) => setRemoval((r) => ({ ...r, typed: e.target.value }))} autoComplete="off" spellCheck={false} /></label>
      </>}
      {removal.error && <div className="meeting-alert" role="alert">{removal.error}</div>}
      <div className="acts end">
        <button type="button" className="btn alt" disabled={removal.busy && !!removal.summary} onClick={() => setRemoval(null)}>Cancel</button>
        <button className="btn pc-delete-confirm" disabled={!removal.summary || removal.busy || removal.typed.trim() !== removal.tenant.name}>{removal.busy && removal.summary ? "Deleting…" : "Delete company"}</button>
      </div>
    </form></div>}
    <p className="note">Changes apply within about a minute. Super admins are set with PLATFORM_ADMIN_EMAILS on the server (comma separated); by default, the ADMIN_EMAIL account.</p>
  </section>;
}
