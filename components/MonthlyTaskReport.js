"use client";

import { useEffect, useState } from "react";

const currentMonth = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};
const shiftMonth = (value, delta) => {
  const [year, number] = value.split("-").map(Number);
  const date = new Date(year, number - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};
const monthTitle = (value) => new Date(`${value}-01T00:00:00`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
const initials = (name) => String(name || "?").split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
const tone = (percent) => percent >= 75 ? "good" : percent >= 50 ? "mid" : "low";
// Workload: each task weighs by its priority, so three High tasks count as more work than three Low ones.
const WEIGHT = { High: 3, Medium: 2, Low: 1 };
const weightOf = (task) => WEIGHT[task.priority] || 2;
/** Per member: how much work they carried in the month (tasks weighted by priority), heaviest first. */
const workloadOf = (report) => {
  const rows = report.members.map((row) => {
    const points = row.tasks.reduce((sum, task) => sum + weightOf(task), 0);
    return { ...row, points, fresh: row.total - row.carried, high: row.tasks.filter((task) => task.priority === "High").length, open: row.notDone };
  });
  const totalPoints = rows.reduce((sum, row) => sum + row.points, 0);
  const average = rows.length ? totalPoints / rows.length : 0;
  const most = Math.max(1, ...rows.map((row) => row.points));
  return {
    totalPoints, average,
    averageTasks: rows.length ? Math.round((report.total / rows.length) * 10) / 10 : 0,
    rows: rows.map((row) => ({
      ...row,
      share: totalPoints ? Math.round((row.points / totalPoints) * 100) : 0,
      width: Math.round((row.points / most) * 100),
      level: rows.length > 1 && row.points >= average * 1.25 ? "heavy" : rows.length > 1 && row.points <= average * 0.75 ? "light" : "even",
    })).sort((a, b) => b.points - a.points || b.total - a.total || a.name.localeCompare(b.name)),
    mostDone: [...rows].sort((a, b) => b.done - a.done || a.name.localeCompare(b.name))[0],
  };
};
const LEVEL = { heavy: "Above average", light: "Below average", even: "About average" };

/**
 * Per team member: how many of the month's meeting tasks (assigned that month, or carried over from
 * earlier meetings) they completed. `month` makes it follow another month picker; otherwise it has its own.
 */
export default function MonthlyTaskReport({ projectId, keyValue, month: controlledMonth, refreshKey, title = "Monthly task report" }) {
  const [ownMonth, setOwnMonth] = useState(currentMonth);
  const month = controlledMonth || ownMonth;
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState("");
  const [view, setView] = useState("done");
  useEffect(() => {
    let active = true;
    setError("");
    fetch(`/api/meeting-notes?report=${encodeURIComponent(month)}&project=${encodeURIComponent(projectId)}`, { headers: { "x-key": keyValue } })
      .then(async (response) => ({ ok: response.ok, ...(await response.json().catch(() => ({}))) }))
      .then((result) => { if (!active) return; if (!result.ok) setError(result.error || "Could not load the report"); else setReport(result.report); })
      .catch(() => active && setError("Could not load the report"));
    return () => { active = false; };
  }, [month, projectId, keyValue, refreshKey]);
  const thisMonth = month === currentMonth();
  return <section className="mtr" aria-label={title}>
    <header className="mtr-head">
      <div><b>{title}</b><span>{thisMonth ? "So far this month. " : ""}{view === "load"
        ? "Who had the most work: every task a member had in the month, new or carried over, weighted by priority (High 3, Medium 2, Low 1)."
        : "Tasks assigned in the month plus those carried over from earlier meetings. Emailed to each member and the admins on the 1st of every month."}</span></div>
      <div className="seg mtr-views" role="tablist" aria-label="Report view">
        <button type="button" role="tab" aria-selected={view === "done"} className={view === "done" ? "on" : ""} onClick={() => setView("done")}>Completion</button>
        <button type="button" role="tab" aria-selected={view === "load"} className={view === "load" ? "on" : ""} onClick={() => setView("load")}>Workload</button>
      </div>
      {!controlledMonth && <div className="mtr-month" role="group" aria-label="Report month">
        <button type="button" aria-label="Previous month" onClick={() => setOwnMonth(shiftMonth(month, -1))}>‹</button>
        <b>{monthTitle(month)}</b>
        <button type="button" aria-label="Next month" disabled={thisMonth} onClick={() => setOwnMonth(shiftMonth(month, 1))}>›</button>
      </div>}
    </header>
    {error && <p className="mtr-empty">{error}</p>}
    {!error && !report && <p className="mtr-empty">Loading…</p>}
    {report && !report.total && <p className="mtr-empty">No meeting tasks were assigned for {monthTitle(month)}.</p>}
    {report && !!report.total && view === "load" && (() => {
      const load = workloadOf(report);
      const top = load.rows[0];
      return <>
        <div className="mtr-summary">
          <div className="mtr-big"><b className="mtr-who">{top.name}</b><span>most work · {top.total} task{top.total === 1 ? "" : "s"} · {top.share}% of the team&apos;s load</span></div>
          <div><b>{load.averageTasks}</b><span>tasks per member on average</span></div>
          <div><b className="mtr-who">{load.mostDone.name}</b><span>completed the most · {load.mostDone.done} done</span></div>
          <div><b>{report.members.reduce((sum, row) => sum + row.tasks.filter((task) => task.priority === "High").length, 0)}</b><span>High priority tasks in all</span></div>
        </div>
        <ul className="mtr-list">
          {load.rows.map((row, index) => <li key={row.memberId} className={open === row.memberId ? "open" : ""}>
            <button type="button" className="mtr-row mtr-load" aria-expanded={open === row.memberId} onClick={() => setOpen(open === row.memberId ? "" : row.memberId)}>
              <i>{initials(row.name)}</i>
              <span className="mtr-name"><b>{row.name}{index === 0 && load.rows.length > 1 && <em className="mtr-top">Most work</em>}</b><small>{row.total} task{row.total === 1 ? "" : "s"} · {row.fresh} new · {row.carried} carried over{row.high ? ` · ${row.high} High` : ""} · {row.open} still open</small></span>
              <span className={"mtr-bar load " + row.level} aria-hidden="true"><i style={{ width: `${row.width}%` }} /></span>
              <span className="mtr-pct"><b>{row.share}%</b> of load<small className={"mtr-level " + row.level}>{LEVEL[row.level]}</small></span>
            </button>
            {open === row.memberId && <ol className="mtr-tasks">
              {[...row.tasks].sort((a, b) => weightOf(b) - weightOf(a) || Number(a.done) - Number(b.done)).map((task) => <li key={task.id + task.noteId} className={task.done ? "done" : task.overdue ? "overdue" : ""}>
                <span>{task.done ? "✓" : "•"}</span>
                <b>{task.title}</b>
                <small>{task.priority} priority · {task.noteTitle}{task.carried ? " · carried over" : ""}{task.done ? " · done" : task.overdue ? " · overdue" : ` · ${task.status}`}</small>
              </li>)}
            </ol>}
          </li>)}
        </ul>
      </>;
    })()}
    {report && !!report.total && view === "done" && <>
      <div className="mtr-summary">
        <div className={"mtr-big " + tone(report.percentDone)}><b>{report.percentDone}%</b><span>completed</span></div>
        <div><b>{report.done}</b><span>of {report.total} tasks done</span></div>
        <div><b>{report.notDone}</b><span>not completed · {report.percentNotDone}%</span></div>
        <div><b>{report.members.length}</b><span>team member{report.members.length === 1 ? "" : "s"}</span></div>
      </div>
      <ul className="mtr-list">
        {report.members.map((row) => <li key={row.memberId} className={open === row.memberId ? "open" : ""}>
          <button type="button" className="mtr-row" aria-expanded={open === row.memberId} onClick={() => setOpen(open === row.memberId ? "" : row.memberId)}>
            <i>{initials(row.name)}</i>
            <span className="mtr-name"><b>{row.name}</b><small>{row.total} task{row.total === 1 ? "" : "s"}{row.carried ? ` · ${row.carried} carried over` : ""}{row.overdue ? ` · ${row.overdue} overdue` : ""}</small></span>
            <span className={"mtr-bar " + tone(row.percentDone)} aria-hidden="true"><i style={{ width: `${row.percentDone}%` }} /></span>
            <span className="mtr-pct"><b>{row.percentDone}%</b> done<small>{row.percentNotDone}% not done</small></span>
          </button>
          {open === row.memberId && <ol className="mtr-tasks">
            {row.tasks.map((task) => <li key={task.id + task.noteId} className={task.done ? "done" : task.overdue ? "overdue" : ""}>
              <span>{task.done ? "✓" : "•"}</span>
              <b>{task.title}</b>
              <small>{task.noteTitle} · {task.noteDate}{task.carried ? " · carried over" : ""}{task.done ? task.onTime ? " · on time" : " · late" : task.overdue ? " · overdue" : ` · ${task.status}`}</small>
            </li>)}
          </ol>}
        </li>)}
      </ul>
    </>}
  </section>;
}
