"use client";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PasswordInput, { EyeIcon } from "../components/PasswordInput";
import useFileDrop from "../components/useFileDrop";
import { createPortal, flushSync } from "react-dom";
import dynamic from "next/dynamic";
import { generateEnglishKeyPoints, generateMeetingParticipantCards } from "../lib/local-transcription";
import { cloudTranscriptionStatus } from "../lib/cloud-transcription";
import { LiveTranscription, mergeCards } from "../lib/live-transcription";
import { TabAudioError, canShareTabAudio, captureMeetingAudio } from "../lib/meeting-audio";
import { deleteSession, listSessions } from "../lib/recording-store";
import Dashboard from "./dashboard";
import { disablePush, enablePush, pushState as readPushState, registerWorker, syncPush } from "../lib/push-client";
import { ATTACHMENT_ACCEPT, ATTACHMENT_HINT, attachmentError, DESCRIPTION_CHAR_LIMIT, DESCRIPTION_WORD_LIMIT, descriptionError, wordCount } from "../lib/limits";

// Each screen's code downloads only when that screen is first opened, so sign-in and the dashboard
// start with a much smaller bundle.
const screenLoading = () => <div className="screen-loading" aria-busy="true" />;
const MeetingNotes = dynamic(() => import("../components/MeetingNotes"), { ssr: false, loading: screenLoading });
const ActivityLog = dynamic(() => import("../components/ActivityLog"), { ssr: false, loading: screenLoading });
const TeamChat = dynamic(() => import("../components/TeamChat"), { ssr: false, loading: screenLoading });
const PlatformConsole = dynamic(() => import("../components/PlatformConsole"), { ssr: false, loading: screenLoading });

const STATUS = ["Open", "In Progress", "Testing", "Completed", "Reopened"], PRIO = ["High", "Medium", "Low"];
// Project roles (the API checks the same list). Collaborators can invite anyone except as Admin or Collaborator.
const TEAM_ROLES = ["Developer", "Designer (Multimedia)", "DevOps Developer", "UI/UX Designer", "Content Writer"];
const ROLES = ["Admin", "Collaborator", ...TEAM_ROLES, "Client"];
// A role as a CSS class for its badge: "UI/UX Designer" → "rUIUXDesigner".
const roleClass = (role) => "r" + String(role || "").replace(/[^A-Za-z]/g, "");
const CATS = ["Requirements & Design", "Reports & Releases", "Guides & Communication", "Other"];
const today = () => new Date().toISOString().slice(0, 10);
const localDateKey = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const fmt = (d) => d ? new Date(d + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "-";
const ml = (m, s) => new Date(m + "-01T00:00:00").toLocaleDateString("en-GB", { month: s ? "short" : "long", year: s ? "2-digit" : "numeric" });
const blank = (type) => ({ type, by: "Team", title: "", priority: "Medium", assignees: [], details: "", version: "", deployed: "", status: "Open", date: today(), closed: "" });
const ticketNumber = (t) => Number((t.id || "").match(/-(\d+)$/)?.[1] || 0);
const nextId = (l, type) => (type === "issue" ? "ISS-" : "FTR-") + String(Math.max(0, ...l.filter((t) => t.type === type).map(ticketNumber)) + 1).padStart(2, "0");
const conferenceLaunchUrl = (provider) => ({
  "google-meet": "https://meet.google.com/new",
  "microsoft-teams": "https://teams.microsoft.com/",
  zoom: "https://zoom.us/start/videomeeting",
}[provider] || "");
const meetingCards = (meeting, members) => {
  const saved = new Map((meeting?.participantSummaries || []).map((card) => [card.memberId, card]));
  const eligible = members.filter((member) => member.status === "active" && member.role !== "Client");
  return eligible.map((member) => {
    const id = member.id;
    const card = saved.get(id);
    return { memberId: id, name: member.name, points: card?.points || [], tasks: card?.tasks || [], description: card?.description || "", priority: card?.priority || "Medium" };
  });
};
const meetingVoiceAttendees = (members, me) => {
  const activeTeam = members.filter((member) => member.status === "active" && member.role !== "Client");
  if (me?.role === "Admin" && !activeTeam.some((member) => member.id === me.id)) return [...activeTeam, me];
  return activeTeam;
};
const MEMBER_CARD_COLORS = ["#2563eb", "#0f9f8f", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#4f46e5", "#65a30d"];
// Signing out forgets the login and this member's saved chat copies on this browser.
const clearSession = () => {
  try {
    localStorage.removeItem("rw-key");
    localStorage.removeItem(WORKSPACE_CACHE);
    localStorage.removeItem(NAV_COUNTS);
    localStorage.removeItem("rw-platform-cache");
    Object.keys(localStorage).filter((name) => name.startsWith("rw-chat-cache:")).forEach((name) => localStorage.removeItem(name));
  } catch {}
};
// Instant start: the last workspace this browser loaded is shown at once on the next visit, then
// replaced by the fresh copy from the server a moment later. It belongs to the session that loaded
// it (a different sign-in on this computer never sees it) and is removed at sign-out.
const WORKSPACE_CACHE = "rw-workspace-cache";
const readWorkspaceCache = (sessionKey, projectId) => {
  try {
    const cached = JSON.parse(localStorage.getItem(WORKSPACE_CACHE) || "null");
    if (!cached || cached.sessionKey !== sessionKey || !cached.data?.me) return null;
    if (projectId && cached.data.projectId !== projectId) return null;
    return cached.data;
  } catch { return null; }
};
const writeWorkspaceCache = (sessionKey, data) => {
  try {
    // The activity log is large and has its own screen, so it is not kept.
    const { ok, status, audit, ...rest } = data;
    localStorage.setItem(WORKSPACE_CACHE, JSON.stringify({ sessionKey, data: { ...rest, audit: [] } }));
  } catch {}
};
// A task link from an email, kept until the person has signed in and the task is shown.
const OPEN_TASK = "rw-open-task";
const readOpenTask = () => { try { return JSON.parse(sessionStorage.getItem(OPEN_TASK) || "null"); } catch { return null; } };
// The sidebar counts (meetings this month, attachments, activity, tickets by type) as last seen, so a
// fresh visit shows them at once instead of 0 until each screen has been opened.
const NAV_COUNTS = "rw-nav-counts";
const readNavCounts = (sessionKey, projectId) => {
  try {
    const cached = JSON.parse(localStorage.getItem(NAV_COUNTS) || "null");
    return cached && cached.sessionKey === sessionKey && cached.projectId === projectId ? cached.counts : null;
  } catch { return null; }
};
const writeNavCounts = (sessionKey, projectId, counts) => {
  try { localStorage.setItem(NAV_COUNTS, JSON.stringify({ sessionKey, projectId, counts })); } catch {}
};
// Screens that load on demand, fetched in the background once the app is idle so that opening them
// later is instant instead of showing a loading placeholder.
const preloadScreens = (platformAdmin) => {
  const run = () => {
    import("../components/TeamChat");
    import("../components/MeetingNotes");
    import("../components/ActivityLog");
    if (platformAdmin) import("../components/PlatformConsole");
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
};
// A recording clip's preview URLs (one per recording file).
const revokeClip = (clip) => (clip.urls || (clip.url ? [clip.url] : [])).forEach((url) => URL.revokeObjectURL(url));
const mergeVoiceCards = (existing, incoming) => {
  const cards = new Map(existing.map((card) => [card.memberId, card]));
  incoming.forEach((card) => {
    const previous = cards.get(card.memberId);
    const tasks = [...new Set([...(previous?.tasks || []), ...(card.tasks || [])])].slice(0, 20);
    const dismissed = [...new Set([...(previous?.dismissed || []), ...(card.dismissed || [])])];
    cards.set(card.memberId, {
      ...previous, ...card,
      points: [...new Set([...(previous?.points || []), ...(card.points || [])])].slice(0, 20),
      tasks,
      // Tasks heard in the recording wait here until the lead approves (✓) or dismisses (✕) each one.
      suggested: [...new Set([...(previous?.suggested || []), ...(card.suggested || [])])].filter((line) => line.trim() && !tasks.includes(line) && !dismissed.includes(line)).slice(0, 20),
      dismissed,
      priority: card.priority || previous?.priority || "Medium",
    });
  });
  return [...cards.values()];
};
// Cards from a recording: their tasks are only suggestions until the lead approves them.
const asSuggested = (cards) => cards.map((card) => ({ ...card, suggested: card.tasks || [], tasks: [] }));
let jitsiApiScriptPromise;
function JitsiMeetingEmbed({ roomUrl, title }) {
  const containerRef = useRef(null);
  const [status, setStatus] = useState("Connecting to the Jitsi room…");
  useEffect(() => {
    let disposed = false, api;
    const loadApi = () => {
      if (window.JitsiMeetExternalAPI) return Promise.resolve();
      if (!jitsiApiScriptPromise) {
        jitsiApiScriptPromise = new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://meet.jit.si/external_api.js";
          script.async = true;
          script.onload = resolve;
          script.onerror = () => {
            jitsiApiScriptPromise = null;
            reject(new Error("Could not load Jitsi's meeting embed API."));
          };
          document.head.appendChild(script);
        });
      }
      return jitsiApiScriptPromise;
    };
    loadApi().then(() => {
      if (disposed || !containerRef.current || !window.JitsiMeetExternalAPI) return;
      const roomName = new URL(roomUrl).pathname.split("/").filter(Boolean).pop();
      if (!roomName) throw new Error("The Jitsi meeting link is invalid.");
      api = new window.JitsiMeetExternalAPI("meet.jit.si", {
        roomName,
        parentNode: containerRef.current,
        width: "100%",
        height: "100%",
        configOverwrite: {
          prejoinPageEnabled: false,
          startWithAudioMuted: false,
          startWithVideoMuted: false,
        },
        interfaceConfigOverwrite: { DISABLE_JOIN_LEAVE_NOTIFICATIONS: true },
      });
      api.addListener("videoConferenceJoined", () => setStatus("Connected. Allow microphone and camera if your browser asks."));
      api.addListener("cameraError", () => setStatus("Camera access failed. Check this site's camera permission and close other apps using the camera."));
      api.addListener("micError", () => setStatus("Microphone access failed. Check this site's microphone permission and close other apps using the microphone."));
      api.addListener("readyToClose", () => setStatus("The Jitsi room was closed."));
    }).catch((error) => {
      if (!disposed) setStatus(error.message || "Unable to open the Jitsi meeting in the dashboard.");
    });
    return () => {
      disposed = true;
      api?.dispose();
    };
  }, [roomUrl]);
  return <><div className="meeting-room-frame" ref={containerRef} aria-label={"Jitsi meeting: " + title} /><p className="meeting-invite-hint" role="status">{status}</p></>;
}
const api = async (p, body, key, projectId) => {
  try {
    const resource = p.split("?")[0];
    const pageQuery = projectId && resource !== "db" && resource !== "tickets"
      ? "&ticketOffset=" + encodeURIComponent(localStorage.getItem("rw-ticket-offset") || "0")
      : "";
    const r = await fetch("/api/" + p + (projectId ? (p.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(projectId) + pageQuery : ""), {
      method: body ? "POST" : "GET",
      headers: { "x-key": key || "", ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
      body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
    });
    const text = await r.text();
    if (!text.trim()) return { ok: false, status: r.status, error: `Server returned an empty response (HTTP ${r.status})` };
    try {
      const result = JSON.parse(text);
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid API response");
      return { ...result, ok: r.ok, status: r.status };
    } catch {
      return { ok: false, status: r.status, error: `Server returned an invalid response (HTTP ${r.status})` };
    }
  } catch (error) {
    return { ok: false, status: 0, error: `Unable to reach the server: ${error instanceof Error ? error.message : String(error)}` };
  }
};
const Ic = ({ d }) => (<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>);
const EYE = "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8zM12 9a3 3 0 100 6 3 3 0 000-6z";
const PEN = "M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z";
const TRASH = "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6";
const CLIP = "M21 11l-9 9a5 5 0 01-7-7l9-9a3.5 3.5 0 015 5l-9 9a2 2 0 01-3-3l8-8";

function Assign({ t, members, can, onChange }) {
  const [open, setOpen] = useState(null);
  const sel = t.assignees || [];
  const names = members.filter((m) => sel.includes(m.id)).map((m) => m.name.split(" ")[0]);
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (e) => { if (e.key === "Escape") setOpen(null); };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [open]);
  return (<div className="ms">
    <button type="button" className="msb" disabled={!can} aria-expanded={!!open} onClick={(e) => { if (open) return setOpen(null); const r = e.currentTarget.getBoundingClientRect(); setOpen({ x: Math.min(r.left, window.innerWidth - 250), y: Math.min(r.bottom + 4, window.innerHeight - 280) }); }}>{names.length ? names.join(", ") : "Unassigned"} &#9662;</button>
    {open && typeof document !== "undefined" && createPortal(<>
      <div className="msv" onMouseDown={() => setOpen(null)} />
      <div className="msp" style={{ left: open.x, top: open.y }} onMouseDown={(e) => e.stopPropagation()}>
        {members.map((m) => (<label key={m.id} className="mo"><input type="checkbox" checked={sel.includes(m.id)} onChange={() => onChange(sel.includes(m.id) ? sel.filter((x) => x !== m.id) : [...sel, m.id])} />{m.name} <em>{m.role}</em></label>))}
        {!members.length && <small>No team members yet</small>}
      </div>
    </>, document.body)}
  </div>);
}

const BELL = "M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 01-3.46 0";
const UPLOAD = "M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12";
const VIDEO = "M23 7l-7 5 7 5V7zM14 5H3a2 2 0 00-2 2v10a2 2 0 002 2h11a2 2 0 002-2V7a2 2 0 00-2-2z";
const LINK = "M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71";
const toMs = (v) => (typeof v === "number" ? v : Date.parse(v || "")) || 0;
const timeAgo = (v) => {
  const ms = toMs(v);
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
};

// Top-right notification bell. Admins see pending meeting-edit requests and approve/deny them here;
// other members see the outcome of their own requests. The bell shakes whenever the unread count rises.
// Turning on laptop / phone notifications for this browser, shown at the top of the bell panel.
const PUSH_TEXT = {
  on: ["Laptop & phone alerts are on", "Task updates, tags and assignments pop up here even when LoopDesk is closed."],
  off: ["Get alerts on this device", "Task updates, tags and new tasks pop up even when LoopDesk is closed."],
  blocked: ["Alerts are blocked in this browser", "Allow notifications for this site in the browser settings (the lock icon next to the address), then reload."],
  "ios-install": ["Alerts on iPhone", "Tap Share → Add to Home Screen, open LoopDesk from the Home Screen, then turn alerts on here."],
  unsupported: ["Alerts not available", "This browser cannot show notifications. Use Chrome, Edge, Firefox or Safari."],
};
// Light / dark switch: remembered on this device; until chosen, the device setting decides.
// Sidebar icons: one line-drawn icon per menu item, all on the same 24 px grid.
const NAV_ICON_PATHS = {
  all: "M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z",
  issue: "M8 8V6a4 4 0 018 0v2M5 13H2M22 13h-3M5.5 8.5L3 6M18.5 8.5L21 6M5.5 18.5L3 21M18.5 18.5L21 21M7 8h10a1 1 0 011 1v5a6 6 0 01-12 0V9a1 1 0 011-1zM12 12v6",
  feature: "M12 3l2.3 5.4L20 9l-4.4 3.8L17 18.5 12 15.6 7 18.5l1.4-5.7L4 9l5.7-.6z",
  files: "M21.4 11.1l-9.2 9.2a6 6 0 01-8.5-8.5l9.2-9.2a4 4 0 015.7 5.7l-9.2 9.2a2 2 0 01-2.8-2.8l8.5-8.5",
  team: "M16 19v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM22 19v-1a4 4 0 00-3-3.9M16 3.1a3.5 3.5 0 010 6.8",
  chat: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12zM8.5 12h.01M12 12h.01M15.5 12h.01",
  meetings: "M15 10l5-3v10l-5-3M3 7a2 2 0 012-2h8a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2z",
  "meeting-notes": "M9 11l2 2 4-4M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2zM8 17h8",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  platform: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4",
  portal: "M4 7a2 2 0 012-2h12a2 2 0 012 2v2a2 2 0 000 4v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2a2 2 0 000-4zM10 5v12",
  account: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  signout: "M15 4h3a2 2 0 012 2v12a2 2 0 01-2 2h-3M10 16l-4-4 4-4M6 12h11",
};
const NavIcon = ({ name }) => <span className="nav-ic" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d={NAV_ICON_PATHS[name] || NAV_ICON_PATHS.all} /></svg></span>;
// Menu items are grouped under small headings in the sidebar.
const NAV_GROUP = { all: "Work", issue: "Work", feature: "Work", files: "Work", portal: "Work", team: "Team", chat: "Team", meetings: "Team", "meeting-notes": "Team", activity: "Admin", platform: "Admin" };
// Light / dark switch, icon only. Where the browser can, the new theme spreads out from the button in a
// circle (View Transitions API); elsewhere colours cross-fade. People who ask for less motion get none.
function ThemeToggle() {
  const [theme, setTheme] = useState("light");
  useEffect(() => { setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light"); }, []);
  const dark = theme === "dark";
  const toggle = (event) => {
    const next = dark ? "light" : "dark";
    const root = document.documentElement;
    const apply = () => {
      root.dataset.theme = next;
      try { localStorage.setItem("rw-theme", next); } catch {}
      flushSync(() => setTheme(next));
    };
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (still) return apply();
    if (!document.startViewTransition) {
      root.classList.add("theme-fading");
      apply();
      setTimeout(() => root.classList.remove("theme-fading"), 450);
      return;
    }
    const box = event.currentTarget.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.classList.add("theme-switching");
    const transition = document.startViewTransition(apply);
    transition.ready.then(() => root.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 620, easing: "cubic-bezier(.65,0,.35,1)", pseudoElement: "::view-transition-new(root)" },
    )).catch(() => {});
    transition.finished.finally(() => root.classList.remove("theme-switching"));
  };
  const label = dark ? "Switch to light mode" : "Switch to dark mode";
  return <button type="button" className={"theme-btn" + (dark ? " is-dark" : "")} onClick={toggle} aria-pressed={dark} aria-label={label} title={label}>
    <svg className="theme-sun" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>
    <svg className="theme-moon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z" /></svg>
  </button>;
}
// One round button with the person's initials; it opens My account and Sign out.
function AccountMenu({ me, onAccount, onSignOut, active }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (event) => { if (!ref.current?.contains(event.target)) setOpen(false); };
    const esc = (event) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const name = me?.name || "Account";
  const letters = name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  return <div className={"acct-menu" + (open ? " open" : "")} ref={ref}>
    <button type="button" className={"acct-btn" + (active ? " on" : "")} aria-haspopup="menu" aria-expanded={open} aria-label="Account menu" title={name} onClick={() => setOpen((value) => !value)}>
      <span className="acct-av">{letters}</span>
      <svg className="acct-chev" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </button>
    {open && <div className="acct-pop" role="menu">
      <div className="acct-who"><span className="acct-av lg">{letters}</span><div><b>{name}</b>{me?.email && <small>{me.email}</small>}{me?.role && <em>{me.role}</em>}</div></div>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onAccount(); }}><NavIcon name="account" /><span>My account</span></button>
      <button type="button" role="menuitem" className="danger" onClick={() => { setOpen(false); onSignOut(); }}><NavIcon name="signout" /><span>Sign out</span></button>
    </div>}
  </div>;
}
function PushToggle({ push }) {
  const [test, setTest] = useState({ busy: false, text: "", ok: true });
  if (!push?.available) return null;
  const [title, text] = PUSH_TEXT[push.status] || PUSH_TEXT.unsupported;
  // Sends a notification to this account's devices and says what happened.
  const sendTest = async () => {
    setTest({ busy: true, text: "", ok: true });
    const r = await push.onTest();
    if (!r?.ok) { setTest({ busy: false, text: r?.error || "Could not send a test", ok: false }); return; }
    const problems = (r.errors || []).join(" · ");
    setTest({
      busy: false, ok: !!r.sent && !problems,
      text: r.sent
        ? `Sent to ${r.sent} of ${r.devices} device${r.devices === 1 ? "" : "s"}. It should pop up in a few seconds.${problems ? " Problem: " + problems : ""}`
        : problems || "No device of yours has alerts turned on yet.",
    });
  };
  return <div className={"bell-push " + push.status}>
    <div><b>{title}</b><span>{text}</span>
      {test.text && <span className={"bell-push-test " + (test.ok ? "ok" : "bad")} role="status">{test.text}</span>}
    </div>
    {push.status === "off" && <button type="button" className="btn" disabled={push.busy} onClick={push.onEnable}>{push.busy ? "Turning on…" : "Turn on"}</button>}
    {push.status === "on" && <button type="button" className="btn alt" disabled={test.busy} onClick={sendTest}>{test.busy ? "Sending…" : "Send a test"}</button>}
  </div>;
}
function NotificationBell({ requests, isAdmin, meId, notice, onReview, push }) {
  const [open, setOpen] = useState(false);
  const [ring, setRing] = useState(false);
  const [seen, setSeen] = useState(() => {
    try { return JSON.parse(localStorage.getItem("rw-seen-notifications") || "[]"); } catch { return []; }
  });
  const ref = useRef(null);
  const items = useMemo(() => [...requests]
    .filter((r) => isAdmin ? r.status === "pending" : r.memberId === meId)
    .sort((a, b) => toMs(b.reviewedAt || b.requestedAt) - toMs(a.reviewedAt || a.requestedAt))
    .slice(0, 20), [requests, isAdmin, meId]);
  const tag = (r) => r.id + ":" + r.status;
  const unread = isAdmin ? items.length : items.filter((r) => r.status !== "pending" && !seen.includes(tag(r))).length;
  const previous = useRef(unread);
  useEffect(() => {
    if (unread > previous.current) {
      setRing(true);
      try { navigator.vibrate?.(180); } catch {}
      const t = setTimeout(() => setRing(false), 1200);
      previous.current = unread;
      return () => clearTimeout(t);
    }
    previous.current = unread;
  }, [unread]);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (e.type === "keydown" ? e.key === "Escape" : !ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  const toggle = () => {
    setOpen((o) => !o);
    if (!isAdmin && unread) {
      const next = [...new Set([...seen, ...items.map(tag)])].slice(-200);
      setSeen(next);
      try { localStorage.setItem("rw-seen-notifications", JSON.stringify(next)); } catch {}
    }
  };
  const statusText = { pending: "Waiting for an admin", approved: "Approved · edit access for 1 hour", denied: "Denied by an admin" };
  return (
    <div className="bell" ref={ref}>
      <button type="button" className={"bell-btn" + (ring ? " ring" : "") + (unread ? " has" : "")} aria-label={`Notifications${unread ? `, ${unread} new` : ""}`} aria-expanded={open} onClick={toggle}>
        <Ic d={BELL} />
        {unread > 0 && <span className="bell-count">{unread > 9 ? "9+" : unread}</span>}
      </button>
      {open && <div className="bell-panel" role="dialog" aria-label="Notifications">
        <div className="bell-head"><b>Notifications</b><span>{isAdmin ? `${items.length} pending` : "Alerts & requests"}</span></div>
        <PushToggle push={push} />
        {notice && <div className="bell-notice" role="status">{notice}</div>}
        <div className="bell-list">
          {items.map((r) => (
            <article key={r.id} className={"bell-item " + r.status}>
              <span className="bell-avatar">{(r.memberName || "?").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase()}</span>
              <div className="bell-body">
                <p>{isAdmin ? <><b>{r.memberName}</b> asked for one-hour edit access to meeting cards and notes.</> : <>Your request for meeting edit access: <b>{r.status}</b></>}</p>
                <small>{isAdmin ? timeAgo(r.requestedAt) : `${statusText[r.status] || r.status} · ${timeAgo(r.reviewedAt || r.requestedAt)}`}</small>
                {isAdmin && <div className="bell-actions">
                  <button type="button" className="btn" onClick={() => onReview(r.id, "approve")}>Approve 1 hour</button>
                  <button type="button" className="btn alt" onClick={() => onReview(r.id, "deny")}>Deny</button>
                </div>}
              </div>
            </article>
          ))}
          {!items.length && <div className="bell-empty"><Ic d={BELL} /><b>You're all caught up</b><span>{isAdmin ? "No pending meeting edit requests." : "No notifications yet."}</span></div>}
        </div>
      </div>}
    </div>
  );
}

export default function Page() {
  const [screen, setScreen] = useState("loading");
  const [key, setKey] = useState("");
  const [me, setMe] = useState(null);
  const [canUseMeetings, setCanUseMeetings] = useState(false);
  const [canManageMeetings, setCanManageMeetings] = useState(false);
  const [meetingEditAccess, setMeetingEditAccess] = useState(false);
  const [meetingEditAccessExpiresAt, setMeetingEditAccessExpiresAt] = useState(null);
  const [meetingEditRequests, setMeetingEditRequests] = useState([]);
  const [projects, setProjects] = useState([]);
  const [organizations, setOrganizations] = useState([]);
  const [projectId, setProjectId] = useState("");
  const [projectModal, setProjectModal] = useState(false);
  const [organizationModal, setOrganizationModal] = useState(false);
  const [organizationName, setOrganizationName] = useState("");
  const [organizationKind, setOrganizationKind] = useState("department");
  // Moving the open project to the main company or another of its departments / sub-companies.
  const [moveTarget, setMoveTarget] = useState(null);
  // Deleting a project, a department / sub-company or a company from the sidebar:
  // { kind, id, name, summary, lastOne, typed, busy, error }.
  const [removal, setRemoval] = useState(null);
  // Self sign-up: a new company creates its own workspace (confirmed by email).
  const [signup, setSignup] = useState({ companyName: "", name: "", email: "", password: "", projectName: "", accept: false });
  const [signupBusy, setSignupBusy] = useState(false);
  const [signInBusy, setSignInBusy] = useState(false);
  const [signupSentTo, setSignupSentTo] = useState("");
  const [showSignupPassword, setShowSignupPassword] = useState(false);
  const [projectOrganizationId, setProjectOrganizationId] = useState("");
  const [projectName, setProjectName] = useState("");
  const [tickets, setTickets] = useState([]);
  const [ticketOffset, setTicketOffset] = useState(0);
  const [ticketTotal, setTicketTotal] = useState(0);
  // Issues / features across every ticket page; null while all tickets are loaded (counted locally).
  const [ticketTypeTotals, setTicketTypeTotals] = useState(null);
  const [ticketHasMore, setTicketHasMore] = useState(false);
  const [ticketPageLoading, setTicketPageLoading] = useState(false);
  const [members, setMembers] = useState([]);
  const [invites, setInvites] = useState([]);
  const [audit, setAudit] = useState([]);
  const [auditOffset, setAuditOffset] = useState(0);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [files, setFiles] = useState([]);
  const [fileOffset, setFileOffset] = useState(0);
  const [fileTotal, setFileTotal] = useState(0);
  const [fileHasMore, setFileHasMore] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [fc, setFc] = useState(0);
  const [lk, setLk] = useState({ url: "", name: "" });
  const [fa, setFa] = useState("");
  const [amsg, setAmsg] = useState("");
  const [inv, setInv] = useState(null);
  const [invPassword, setInvPassword] = useState("");
  const [view, setView] = useState("all");
  const [navOpen, setNavOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [q, setQ] = useState(""), [fs, setFs] = useState(""), [fp, setFp] = useState(""), [fm, setFm] = useState("");
  const [modal, setModal] = useState(null);
  // Files dropped anywhere on the Attachments page are uploaded one after another.
  const filesDrop = useFileDrop(async (dropped) => { for (const f of dropped) await uploadOne(f); }, uploading);
  // Files dropped on the ticket form are checked and added to the files picked so far.
  const ticketDrop = useFileDrop((dropped) => {
    const problems = dropped.map(attachmentError).filter(Boolean);
    if (problems.length) return alert(problems.join("\n"));
    setModal((current) => current ? { ...current, _files: [...(current._files || []), ...dropped] } : current);
  });
  const [detail, setDetail] = useState(null);
  const [customerReply, setCustomerReply] = useState("");
  const [customerReplyBusy, setCustomerReplyBusy] = useState(false);
  const [ucat, setUcat] = useState(CATS[0]);
  const [form, setForm] = useState({ name: "", email: "", role: "Developer" });
  const [msg, setMsg] = useState("");
  const [lf, setLf] = useState({ name: "", email: "", phone: "", password: "", id: "" });
  const [acct, setAcct] = useState(null);
  const [meetingMonth, setMeetingMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [meetings, setMeetings] = useState([]);
  const [meetingOffset, setMeetingOffset] = useState(0);
  const [meetingTotal, setMeetingTotal] = useState(0);
  const [meetingHasMore, setMeetingHasMore] = useState(false);
  const [meetingPageLoading, setMeetingPageLoading] = useState(false);
  const [meetingsLoading, setMeetingsLoading] = useState(false);
  const [meetingSelected, setMeetingSelected] = useState(null);
  const [meetingDraft, setMeetingDraft] = useState("");
  const [meetingFormOpen, setMeetingFormOpen] = useState(false);
  // "Start meeting now" asks who to invite first; nobody is invited unless picked.
  const [instantPickerOpen, setInstantPickerOpen] = useState(false);
  const [instantAttendeeIds, setInstantAttendeeIds] = useState([]);
  const [instantTitle, setInstantTitle] = useState("");
  const [instantAgenda, setInstantAgenda] = useState("");
  const [meetingForm, setMeetingForm] = useState({ title: "Team meeting", date: today(), time: "10:00", duration: "60", agenda: "", online: true, roomProvider: "google-meet", roomUrl: "", attendeeIds: [] });
  const [participantSummaries, setParticipantSummaries] = useState([]);
  const [selectedMeetingMemberId, setSelectedMeetingMemberId] = useState("");
  const [meetingCardView, setMeetingCardView] = useState("selected");
  const [recordingCards, setRecordingCards] = useState([]);
  const [meetingError, setMeetingError] = useState("");
  const [meetingNotice, setMeetingNotice] = useState("");
  const [dashboardNotice, setDashboardNotice] = useState("");
  const [meetingVoiceError, setMeetingVoiceError] = useState("");
  const [meetingBusy, setMeetingBusy] = useState(false);
  const [googleCalendarConfigured, setGoogleCalendarConfigured] = useState(false);
  // Laptop / phone notifications: the server's public key and this browser's state.
  const [pushKey, setPushKey] = useState("");
  const [pushStatus, setPushStatus] = useState("unsupported");
  const [pushBusy, setPushBusy] = useState(false);
  const [googleCalendarConnected, setGoogleCalendarConnected] = useState(false);
  const [googleCalendarEmail, setGoogleCalendarEmail] = useState("");
  const [recordingState, setRecordingState] = useState("idle");
  // Online meetings: also record the meeting tab's audio (the other members' voices), mixed with the mic.
  const [recordTabAudio, setRecordTabAudio] = useState(() => { try { return localStorage.getItem("rw-tab-audio") !== "0"; } catch { return true; } });
  const [tabAudioOn, setTabAudioOn] = useState(false);
  const [tabSilent, setTabSilent] = useState(false);
  const [tabAudioSupported, setTabAudioSupported] = useState(false);
  useEffect(() => { setTabAudioSupported(canShareTabAudio()); }, []);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  // Extra spellings of team members' names (per project), so a spoken name opens the right card.
  const [nameAliases, setNameAliases] = useState({});
  // Live updates: the project's change version (bumps whenever anyone changes something) and the
  // chat channels' latest-message times, both from the lightweight /api/pulse poll.
  const [liveVersion, setLiveVersion] = useState("");
  const [pulseChannels, setPulseChannels] = useState([]);
  const [chatRead, setChatRead] = useState({});
  const [pwOpen, setPwOpen] = useState(false);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [hasRecordedVoiceNote, setHasRecordedVoiceNote] = useState(false);
  const [transcriptionProgress, setTranscriptionProgress] = useState("");
  // How this project transcribes ({ mode: "cloud" | "device", ai, offline }) and recordings saved in this
  // browser that were never finished or saved (closed tab, crash), which can be recovered.
  const [transcriptionInfo, setTranscriptionInfo] = useState(null);
  const [savedRecordings, setSavedRecordings] = useState([]);
  const [meetingTaskTarget, setMeetingTaskTarget] = useState(null);
  const [recordingClips, setRecordingClips] = useState([]);
  const [recordingTranscript, setRecordingTranscript] = useState("");
  const [recordingSaved, setRecordingSaved] = useState(false);
  const [recordingNoteId, setRecordingNoteId] = useState("");
  const [sharingParticipantIds, setSharingParticipantIds] = useState([]);
  const [conferenceJoined, setConferenceJoined] = useState(false);
  // Shared notes stay out of the way until the meeting actually starts (join or record) or already has notes.
  const [meetingNotesOpen, setMeetingNotesOpen] = useState(false);
  const recordingStreamRef = useRef(null);
  const recordingTimerRef = useRef(null);
  const handleMeetingAccessChange = useCallback((canEdit, expiresAt, requests) => {
    setMeetingEditAccess(canEdit);
    setMeetingEditAccessExpiresAt(expiresAt);
    if (requests) setMeetingEditRequests(requests);
  }, []);
  const recordingClipsRef = useRef([]);
  const recordingNotesStartRef = useRef(null);
  // Shared notes written by the AI for this recording session (empty when the on-device model was used).
  const aiNotesRef = useRef("");
  // The live transcription of the clip being recorded (lib/live-transcription.js).
  const liveRecordingRef = useRef(null);
  // The card the recorder last clicked: speech goes to that member until someone else is addressed.
  const manualFocusRef = useRef("");
  // What the live transcription last put into the cards and shared notes, so each update replaces it
  // without touching what people typed themselves.
  const liveAppliedRef = useRef({ transcriptBase: "", cardsBase: [], aiBase: "", cards: [], notes: "" });
  useEffect(() => { recordingClipsRef.current = recordingClips; }, [recordingClips]);
  useEffect(() => () => recordingClipsRef.current.forEach(revokeClip), []);
  useEffect(() => () => {
    clearInterval(recordingTimerRef.current);
    // The recording stays saved in this browser and can be recovered from the Meetings screen.
    liveRecordingRef.current?.stream?.getTracks().forEach((track) => track.stop());
    recordingStreamRef.current?.stop();
  }, []);

  // Workspace fields shared by a full load and a silent live refresh. A live refresh never touches the
  // current view, forms the user is typing in, or the page they are on.
  const applyWorkspace = useCallback((data) => {
      setMe(data.me); setIsPlatformAdmin(!!data.isPlatformAdmin); setCanUseMeetings(data.canUseMeetings === undefined ? data.me.role !== "Client" : data.canUseMeetings); setCanManageMeetings(!!data.canManageMeetings); setMeetingEditAccess(!!data.meetingEditAccess); setMeetingEditAccessExpiresAt(data.meetingEditAccessExpiresAt || null); setMeetingEditRequests(data.meetingEditRequests || []); setGoogleCalendarConfigured(!!data.googleCalendarConfigured); setPushKey(data.pushPublicKey || ""); setGoogleCalendarConnected(!!data.googleCalendarConnected); setGoogleCalendarEmail(data.googleCalendarEmail || ""); setNameAliases(data.nameAliases || {}); setProjects(data.projects || []); setOrganizations(data.organizations || []); setProjectId(data.projectId); localStorage.setItem("rw-project", data.projectId);
      setTickets(data.tickets); setTicketOffset(data.ticketPagination?.offset || 0); setTicketTotal(data.ticketPagination?.total ?? data.tickets.length); setTicketHasMore(!!data.ticketPagination?.hasMore); setMembers(data.members); setInvites(data.invites || []);
  }, []);
  // The real totals behind the sidebar counts, read in the background. The screens themselves load
  // only one page (or one month), so counting what is loaded would show 0 or at most a page.
  const refreshNavCounts = useCallback(async (k, pid, { role, canMeet, allTicketsLoaded }) => {
    if (!k || !pid || role === "Client") return;
    const month = monthKey(liveRef.current?.meetingMonth || new Date());
    const total = (r) => r.pagination?.total ?? 0;
    await Promise.all([
      api("files?offset=0&limit=1", null, k, pid).then((r) => { if (r.ok) setFileTotal(total(r)); }),
      role === "Admin" ? api("activity?offset=0&limit=1", null, k, pid).then((r) => { if (r.ok) setAuditTotal(total(r)); }) : null,
      canMeet ? api(`meetings?month=${month}&offset=0&limit=1`, null, k, pid).then((r) => { if (r.ok) setMeetingTotal(total(r)); }) : null,
      allTicketsLoaded ? setTicketTypeTotals(null) : api("analytics", null, k, pid).then((r) => {
        if (!Array.isArray(r.tickets)) return;
        setTicketTypeTotals({ issue: r.tickets.filter((t) => t.type === "issue").length, feature: r.tickets.filter((t) => t.type === "feature").length });
      }),
    ].filter(Boolean)).catch(() => {});
  }, []);
  const load = useCallback(async (k, requestedProject) => {
    const selectedProject = requestedProject || localStorage.getItem("rw-project") || "";
    localStorage.setItem("rw-ticket-offset", "0");
    setMeetingOffset(0);
    // Nobody is signed in on this browser: show the sign-in form at once. The server check below
    // still runs and switches to first-time setup when the workspace has no accounts yet.
    if (!k) setScreen((current) => current === "loading" ? "login" : current);
    // The saved copy only speeds up opening the app or another project. When this project is already
    // on screen (a reload after saving a ticket, for example), the older copy would briefly hide
    // what was just saved, so wait for the server instead.
    const onScreen = liveRef.current?.screen === "app" && !!selectedProject && liveRef.current?.projectId === selectedProject;
    const cached = k && !onScreen ? readWorkspaceCache(k, requestedProject) : null;
    if (cached) applyDb(cached, { fromCache: true });
    const r = await api("db", null, k, selectedProject);
    if (r.loginRequired) { if (k) clearSession(); return setScreen((current) => ["loading", "app"].includes(current) ? "login" : current); }
    if (r.setup) return setScreen("setup");
    if (r.status === 401) {
      clearSession();
      setKey("");
      return setScreen("login");
    }
    if (r.suspended) { setMsg(r.error); return setScreen("suspended"); }
    if (!r.ok && r.status === 403) {
      // The remembered project belongs to someone else (for example a shared computer, or a project
      // this person was removed from): forget it and open their own project instead.
      localStorage.removeItem("rw-project");
      const fallback = selectedProject ? await api("db", null, k) : r;
      if (fallback.ok) return applyDb(fallback);
      if (fallback.suspended) { setMsg(fallback.error); return setScreen("suspended"); }
      // This login has no project at all: show the sign-in / sign-up screen, never a dead-end popup.
      clearSession();
      setKey("");
      setMsg("This account is not part of any project yet. Sign in with another account, ask your admin for an invitation, or create your own company workspace.");
      return setScreen("login");
    }
    if (!r.ok) {
      if (r.status === 401) setScreen("login");
      // With the saved copy on screen, a brief network problem is not worth a popup: the live pulse
      // refreshes the workspace as soon as the server answers again.
      else if (!cached) alert(r.error || "Unable to load project");
      return;
    }
    applyDb(r);
    function applyDb(data, { fromCache = false } = {}) {
      if (!fromCache) { writeWorkspaceCache(k, data); preloadScreens(!!data.isPlatformAdmin); }
      applyWorkspace(data);
      const counts = readNavCounts(k, data.projectId);
      setView((v) => data.me.role === "Client" && v !== "account" ? "portal" : v); setAcct({ name: data.me.name, phone: data.me.phone || "", current: "", password: "", confirm: "" }); setAudit(data.audit || []); setAuditOffset(0); setAuditTotal(counts?.audit ?? data.audit.length); setAuditHasMore(false); setFiles(data.files || []); setFileOffset(0); setFileTotal(counts?.files ?? data.files.length); setFileHasMore(false); setScreen("app");
      setMeetingTotal(counts?.meetings ?? 0); setTicketTypeTotals(counts?.ticketTypes ?? null);
      if (!fromCache) refreshNavCounts(k, data.projectId, {
        role: data.me.role, canMeet: data.canUseMeetings === undefined ? data.me.role !== "Client" : !!data.canUseMeetings,
        allTicketsLoaded: (data.ticketPagination?.total ?? data.tickets.length) <= data.tickets.length,
      });
    }
  }, [refreshNavCounts]);
  useEffect(() => {
    if (screen === "app" && key && projectId) writeNavCounts(key, projectId, { files: fileTotal, audit: auditTotal, meetings: meetingTotal, ticketTypes: ticketTypeTotals });
  }, [screen, key, projectId, fileTotal, auditTotal, meetingTotal, ticketTypeTotals]);
  useEffect(() => {
    const sp = new URLSearchParams(location.search), t = sp.get("invite");
    if (sp.get("reset")) { setScreen("reset"); return; }
    // A task link from an assignment email: open that task in Meeting Notes once signed in.
    if (sp.get("meeting-task")) {
      const target = { task: sp.get("meeting-task"), note: sp.get("note") || "", month: sp.get("month") || "", project: sp.get("project") || "" };
      try { sessionStorage.setItem(OPEN_TASK, JSON.stringify(target)); } catch {}
      history.replaceState(null, "", "/");
    }
    // A chat notification: open that conversation in Team Chat.
    if (sp.get("chat")) {
      const chatProject = sp.get("project") || "";
      try {
        if (chatProject) { localStorage.setItem(`rw-chat-active:${chatProject}`, sp.get("chat")); localStorage.setItem("rw-project", chatProject); }
      } catch {}
      setView("chat");
      history.replaceState(null, "", "/");
    }
    // A direct sign-up link to send to new companies: https://your-site/?start
    if (sp.has("start") && !localStorage.getItem("rw-key")) { setScreen("signup"); return; }
    if (sp.get("signup")) {
      setScreen("verifying");
      api("signup", { action: "verify", token: sp.get("signup") }).then((r) => {
        history.replaceState(null, "", "/");
        if (!r.key) { setMsg(r.error || "We could not confirm your sign-up."); setScreen("login"); return; }
        localStorage.setItem("rw-key", r.key); localStorage.setItem("rw-project", r.projectId);
        setKey(r.key); load(r.key, r.projectId);
      });
      return;
    }
    if (sp.has("google-meet")) {
      setView("meetings");
      if (sp.get("google-meet") === "connected") setMeetingNotice("Google Calendar connected. New online meetings can now create shareable Google Meet rooms automatically.");
      else setMeetingError(`Google Calendar connection did not complete (${sp.get("reason") || "cancelled"}). Check the OAuth setup and try again.`);
      history.replaceState(null, "", "/");
    }
    if (t) {
      // Only a 404 means the invite is gone; retry transient server/network failures instead of reporting them as expired.
      const openInvite = async () => {
        let r;
        for (const delay of [0, 800, 2000, 4000]) {
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
          r = await api("invite?t=" + encodeURIComponent(t));
          if (r.email || (r.status >= 400 && r.status < 500)) break;
        }
        setInv({ ...r, token: t });
        setScreen(r.email ? "accept" : r.status >= 400 && r.status < 500 ? "denied" : "inviteError");
      };
      openInvite();
    }
    else { const k = localStorage.getItem("rw-key") || ""; setKey(k); load(k, readOpenTask()?.project || undefined); }
  }, [load]);
  // Opens the task from an email link in its project's Meeting Notes (after sign-in if needed).
  useEffect(() => {
    if (screen !== "app" || !key || !projectId) return;
    const target = readOpenTask();
    if (!target) return;
    if (target.project && target.project !== projectId && !target.switched) {
      try { sessionStorage.setItem(OPEN_TASK, JSON.stringify({ ...target, switched: true })); } catch {}
      load(key, target.project);
      return;
    }
    try { sessionStorage.removeItem(OPEN_TASK); } catch {}
    if (target.project && target.project !== projectId) { setMsg("That task belongs to a project you are not a member of."); return; }
    setMeetingTaskTarget(target);
    setView("meeting-notes");
  }, [screen, key, projectId, load]);
  // ---- Live updates -------------------------------------------------------------------------
  // Every 5 seconds (while the tab is visible) ask the server for the project's change version. When
  // someone changes anything, quietly reload what is on screen; nobody has to press refresh.
  const liveRef = useRef({});
  liveRef.current = { screen, key, projectId, view, ticketOffset, fileOffset, auditOffset, meetingOffset, meetingMonth, meetingSelected, role: me?.role, meId: me?.id, members, canUseMeetings };
  const silentRefresh = useCallback(async () => {
    const c = liveRef.current;
    if (!c.key || !c.projectId) return;
    const r = await api(`db?ticketOffset=${c.ticketOffset || 0}`, null, c.key, c.projectId);
    if (!r.ok || !r.me || r.projectId !== c.projectId || liveRef.current.projectId !== c.projectId) return;
    writeWorkspaceCache(c.key, r);
    applyWorkspace(r);
    // Someone added a meeting, file or ticket: keep the sidebar counts right on every screen.
    refreshNavCounts(c.key, c.projectId, { role: c.role, canMeet: c.canUseMeetings, allTicketsLoaded: (r.ticketPagination?.total ?? r.tickets.length) <= r.tickets.length });
    if (c.view === "files") {
      const f = await api(`files?offset=${c.fileOffset}&limit=100`, null, c.key, c.projectId);
      if (f.ok) { setFiles(f.files || []); setFileTotal(f.pagination?.total ?? (f.files || []).length); setFileHasMore(!!f.pagination?.hasMore); }
    } else setFiles(r.files || []);
    if (c.view === "activity" && c.role === "Admin") {
      const a = await api(`activity?offset=${c.auditOffset}&limit=100`, null, c.key, c.projectId);
      if (a.ok) { setAudit(a.audit || []); setAuditTotal(a.pagination?.total ?? (a.audit || []).length); setAuditHasMore(!!a.pagination?.hasMore); }
    }
    if (c.view === "meetings" && !c.meetingSelected) {
      const m = await api(`meetings?month=${monthKey(c.meetingMonth)}&offset=${c.meetingOffset}&limit=100`, null, c.key, c.projectId);
      if (m.ok && !liveRef.current.meetingSelected) { setMeetings(m.meetings || []); setMeetingTotal(m.pagination?.total ?? (m.meetings || []).length); setMeetingHasMore(!!m.pagination?.hasMore); }
    }
  }, [applyWorkspace, refreshNavCounts]);
  useEffect(() => {
    if (screen !== "app" || !key || !projectId) return;
    let stopped = false, busy = false, last = "", timer;
    const tick = async () => {
      clearTimeout(timer);
      if (!document.hidden && !busy) {
        busy = true;
        const r = await api("pulse", null, key, projectId);
        busy = false;
        if (stopped) return;
        if (r.ok) {
          if (r.channels) {
            notifyNewMessages(r.channels);
            setPulseChannels((previous) => JSON.stringify(previous) === JSON.stringify(r.channels) ? previous : r.channels);
          }
          if (last && r.v !== last) { setLiveVersion(r.v); silentRefresh(); }
          last = r.v;
        }
      }
      if (!stopped) timer = setTimeout(tick, 5000);
    };
    tick();
    const onVisible = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [screen, key, projectId, silentRefresh]);
  // Laptop / phone notifications: the service worker is registered once signed in, and a browser that
  // already allowed notifications is (re)linked to whoever is signed in, without asking again.
  const savePushOnServer = useCallback((subscription) => api("push-subscribe", { subscription }, key, projectId), [key, projectId]);
  useEffect(() => {
    if (screen !== "app" || !key || !projectId) return;
    let active = true;
    registerWorker().then(() => pushKey ? syncPush(pushKey, savePushOnServer) : readPushState())
      .catch(() => readPushState()).then((state) => { if (active) setPushStatus(state); });
    return () => { active = false; };
  }, [screen, key, pushKey, me?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const turnOnPush = async () => {
    setPushBusy(true);
    try { setPushStatus(await enablePush(pushKey, savePushOnServer)); }
    catch (error) { alert(error.message || "Could not turn on notifications"); setPushStatus(await readPushState()); }
    finally { setPushBusy(false); }
  };
  const stopPush = () => disablePush((endpoint) => api("push-unsubscribe", { endpoint }, key, projectId));
  // Desktop notification for a chat message from someone else while the chat is not on screen
  // (only after the person turned notifications on in Team Chat).
  const chatSeenRef = useRef({});
  const notifyNewMessages = (channels) => {
    const c = liveRef.current, seen = chatSeenRef.current, first = !seen.__init;
    seen.__init = true;
    channels.forEach((channel) => {
      const before = seen[channel.id];
      seen[channel.id] = channel.lastMessageAt;
      if (first || before === undefined || channel.lastMessageAt <= before || channel.lastAuthorId === c.meId) return;
      if (!document.hidden && c.view === "chat") return;
      let enabled = false;
      try { enabled = typeof Notification !== "undefined" && Notification.permission === "granted" && localStorage.getItem("rw-chat-notify") !== "off"; } catch {}
      if (!enabled) return;
      const author = c.members.find((m) => m.id === channel.lastAuthorId)?.name || "A teammate";
      try {
        const note = new Notification(channel.kind === "dm" ? `${author} sent you a message` : `New message in #${channel.name}`, { body: channel.kind === "dm" ? "Open Team Chat to reply." : `${author} posted in #${channel.name}`, icon: "/loopdesk-mark.svg", tag: "chat-" + channel.id });
        note.onclick = () => { window.focus(); setView("chat"); note.close(); };
      } catch {}
    });
  };
  // Chat "last read" times live in this browser, per project and person.
  const chatReadKey = me && projectId ? `rw-chat-read:${projectId}:${me.id}` : "";
  useEffect(() => {
    if (!chatReadKey) return;
    try { setChatRead(JSON.parse(localStorage.getItem(chatReadKey) || "{}")); } catch { setChatRead({}); }
  }, [chatReadKey]);
  const markChatRead = useCallback((channelId, at) => {
    setChatRead((current) => {
      if ((current[channelId] || 0) >= at) return current;
      const next = { ...current, [channelId]: at };
      try { localStorage.setItem(chatReadKey, JSON.stringify(next)); } catch {}
      return next;
    });
  }, [chatReadKey]);
  const chatUnread = pulseChannels.filter((c) => c.lastMessageAt > (chatRead[c.id] || 0) && c.lastAuthorId !== me?.id).length;

  useEffect(() => {
    if (!meetingEditAccessExpiresAt) return;
    const timer = setTimeout(() => {
      if (Date.now() >= meetingEditAccessExpiresAt) {
        setMeetingEditAccess(false);
        setMeetingEditAccessExpiresAt(null);
      }
    }, Math.max(0, meetingEditAccessExpiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [meetingEditAccessExpiresAt]);
  useEffect(() => {
    if (view === "meetings" || recordingState !== "idle" || !meetingSelected || (recordingClips.length && !recordingSaved)) return;
    setMeetingSelected(null);
    setMeetingDraft("");
    setParticipantSummaries([]);
    setSelectedMeetingMemberId("");
    setRecordingTranscript("");
    setRecordingCards([]);
    setMeetingError("");
    setMeetingNotice("");
  }, [view, recordingState, meetingSelected, recordingClips.length, recordingSaved]);
  // Meeting edit-access requests and approvals need no polling of their own: every request or
  // approval changes the project version, and the 5-second live pulse then refreshes the workspace,
  // which carries the requests, the grant and its expiry.
  useEffect(() => {
    if (view !== "meetings" || !key || !projectId) return;
    let cancelled = false;
    setMeetingsLoading(true);
    api(`meetings?month=${monthKey(meetingMonth)}&offset=${meetingOffset}&limit=100`, null, key, projectId).then((r) => {
      if (cancelled) return;
      if (!r.ok) { setMeetingError(r.error || "Unable to load meetings"); return; }
      setMeetings(r.meetings || []);
      setMeetingOffset(r.pagination?.offset || 0);
      setMeetingTotal(r.pagination?.total ?? r.meetings.length);
      setMeetingHasMore(!!r.pagination?.hasMore);
      setMeetingSelected((selected) => selected && (r.meetings || []).some((item) => item.id === selected.id && item.occurrenceDate === selected.occurrenceDate)
        ? (r.meetings || []).find((item) => item.id === selected.id && item.occurrenceDate === selected.occurrenceDate)
        : null);
    }).catch((error) => { if (!cancelled) setMeetingError(error.message || "Unable to load meetings"); })
      .finally(() => { if (!cancelled) setMeetingsLoading(false); });
    return () => { cancelled = true; };
  }, [view, key, projectId, meetingMonth]);

  const join = async (path, body) => {
    if (signInBusy) return;
    setMsg(""); setSignInBusy(true);
    try {
      const r = await api(path, body);
      if (!r.key) return setMsg(r.error || "Failed");
      localStorage.setItem("rw-key", r.key); setKey(r.key); history.replaceState(null, "", "/");
      await load(r.key, r.projectId);
    } finally { setSignInBusy(false); }
  };
  const acceptInvite = async (e) => {
    e.preventDefault();
    setMsg("");
    const r = await api("accept", { token: inv.token, name: lf.name, password: invPassword || lf.password, phone: lf.phone });
    if (!r.key) return setMsg(r.error || "Failed to accept invitation");
    localStorage.setItem("rw-key", r.key); localStorage.setItem("rw-project", r.projectId);
    setKey(r.key); history.replaceState(null, "", "/"); load(r.key, r.projectId);
  };
  const loadTicketPage = async (offset) => {
    setTicketPageLoading(true);
    const result = await api(`tickets?offset=${offset}&limit=100`, null, key, projectId);
    setTicketPageLoading(false);
    if (!result.ok) { alert(result.error || "Unable to load tickets"); return; }
    setTickets(result.tickets || []);
    setTicketOffset(result.pagination?.offset || 0);
    localStorage.setItem("rw-ticket-offset", String(result.pagination?.offset || 0));
    setTicketTotal(result.pagination?.total ?? result.tickets.length);
    setTicketHasMore(!!result.pagination?.hasMore);
  };
  const loadFilePage = async (offset) => {
    setFileLoading(true);
    const result = await api(`files?offset=${offset}&limit=100`, null, key, projectId);
    setFileLoading(false);
    if (!result.ok) { alert(result.error || "Unable to load files"); return; }
    setFiles(result.files || []);
    setFileOffset(result.pagination?.offset || 0);
    setFileTotal(result.pagination?.total ?? result.files.length);
    setFileHasMore(!!result.pagination?.hasMore);
  };
  const loadAuditPage = async (offset) => {
    setAuditLoading(true);
    const result = await api(`activity?offset=${offset}&limit=100`, null, key, projectId);
    setAuditLoading(false);
    if (!result.ok) { alert(result.error || "Unable to load activity"); return; }
    setAudit(result.audit || []);
    setAuditOffset(result.pagination?.offset || 0);
    setAuditTotal(result.pagination?.total ?? result.audit.length);
    setAuditHasMore(!!result.pagination?.hasMore);
  };
  const loadMeetingPage = async (month, offset) => {
    setMeetingPageLoading(true);
    const result = await api(`meetings?month=${month}&offset=${offset}&limit=100`, null, key, projectId);
    setMeetingPageLoading(false);
    if (!result.ok) { setMeetingError(result.error || "Unable to load meetings"); return; }
    setMeetings(result.meetings || []);
    setMeetingOffset(result.pagination?.offset || 0);
    setMeetingTotal(result.pagination?.total ?? result.meetings.length);
    setMeetingHasMore(!!result.pagination?.hasMore);
    setMeetingSelected((selected) => selected && (result.meetings || []).some((item) => item.id === selected.id && item.occurrenceDate === selected.occurrenceDate)
      ? (result.meetings || []).find((item) => item.id === selected.id && item.occurrenceDate === selected.occurrenceDate)
      : null);
  };
  useEffect(() => {
    if (!key || !projectId) return;
    if (view === "files") loadFilePage(0);
    if (view === "activity" && admin) loadAuditPage(0);
  }, [view, projectId, key]);
  const commit = async (next) => {
    const previousCount = tickets.length;
    setTickets(next);
    const result = await api(`tickets?offset=${ticketOffset}&limit=100`, { tickets: next }, key, projectId);
    if (!result.ok) { alert(result.error || "Save failed"); load(key); return; }
    const total = Math.max(0, ticketTotal + next.length - previousCount);
    setTicketTotal(total);
    setTicketHasMore(ticketOffset + next.length < total);
    if (!next.length && ticketOffset > 0) loadTicketPage(Math.max(0, ticketOffset - 100));
    return result;
  };

  const admin = me && me.role === "Admin", client = me && me.role === "Client";
  // Admins and Collaborators manage every ticket; other team members update only tickets assigned to
  // them or raised by them, and cannot reassign or delete. The server enforces the same rules.
  const manager = !!me && ["Admin", "Collaborator"].includes(me.role);
  const ownsTicket = (t) => !!me && ((t.assignees || []).includes(me.id) || t.raisedBy === me.id);
  const canEditTicket = (t) => manager || (!!me && !client && ownsTicket(t));
  const canDeleteFiles = !!me && !["Collaborator", "Client"].includes(me.role);
  const canEditMeetingContent = !!me && (["Admin", "Collaborator"].includes(me.role) || meetingEditAccess);
  const activeProject = projects.find((p) => p.id === projectId);
  const activeOrganization = organizations.find((organization) => organization.id === activeProject?.organizationId);
  // The main company (tenant) of the open project, and every organization in display order:
  // each main company followed by its departments and sub-companies.
  const activeTenant = activeOrganization?.parentId ? organizations.find((item) => item.id === activeOrganization.parentId) || null : activeOrganization;
  const orgLabel = (item) => item.parentId ? `${item.parentName ? item.parentName + " › " : ""}${item.name}` : item.name;
  const KIND_LABEL = { department: "Department", subsidiary: "Sub-company" };
  const orderedOrganizations = [
    ...organizations.filter((item) => !item.parentId).flatMap((tenant) => [tenant, ...organizations.filter((child) => child.parentId === tenant.id)]),
    ...organizations.filter((item) => item.parentId && !organizations.some((tenant) => tenant.id === item.parentId)),
  ];
  // A main-company admin can move the open project between the company and its units.
  // DocuTect always stays directly under the company.
  const moveDestinations = !activeTenant ? [] : /^docutect$/i.test(String(activeProject?.name || "").trim()) ? [activeTenant] : [activeTenant, ...organizations.filter((item) => item.parentId === activeTenant.id)];
  const canMoveProject = !!activeTenant?.canAddChild && moveDestinations.some((item) => item.id !== activeOrganization?.id);
  const canDel = () => manager;
  // Dashboard lists cover the whole project; a ticket outside the loaded page opens via its log search.
  // Opens a ticket from anywhere (dashboard, chat links like "ISS-01", "iss-1" or "FTR 3"): goes to the
  // Issues or Features page with filters cleared and opens that ticket's details.
  const openTicket = (raw) => {
    const match = String(raw || "").trim().toUpperCase().match(/^(ISS|FTR)[- ]?0*(\d+)$/);
    if (!match) return;
    const type = match[1] === "FTR" ? "feature" : "issue", number = Number(match[2]);
    const found = tickets.find((t) => t.type === type && ticketNumber(t) === number);
    setView(type); setFs(""); setFp(""); setFa(""); setFm(""); setNavOpen(false);
    if (found) { setQ(""); setDetail(found.id); }
    else setQ(`${match[1]}-${String(number).padStart(2, "0")}`);
  };
  const base = useMemo(() => tickets.filter((t) => view === "all" || t.type === view), [tickets, view]);
  const months = useMemo(() => [...new Set(base.map((t) => (t.date || "").slice(0, 7)).filter(Boolean))].sort(), [base]);
  const rows = useMemo(() => base.filter((t) =>
    (!fs || t.status === fs) && (!fp || t.priority === fp) && (!fa || (fa === "none" ? !(t.assignees || []).length : (t.assignees || []).includes(fa))) && (!fm || (t.date || "").startsWith(fm)) &&
    (!q || (t.id + t.title + t.details + members.filter((m) => (t.assignees || []).includes(m.id)).map((m) => m.name).join(" ")).toLowerCase().includes(q.toLowerCase()))
  ).sort((a, b) => view === "issue" || view === "feature"
    ? ticketNumber(a) - ticketNumber(b) || a.id.localeCompare(b.id)
    : (a.date || "").localeCompare(b.date || "") || a.id.localeCompare(b.id)), [base, q, fs, fp, fm, fa, members, view]);

  const patch = (id, o) => commit(tickets.map((t) => t.id === id ? { ...t, ...o } : t));
  const setStatus = (t, status) => patch(t.id, { status, closed: status === "Completed" ? (t.closed || today()) : "" });
  const del = (t) => { if (confirm("Delete " + t.id + "?")) commit(tickets.filter((x) => x.id !== t.id)); };
  const attachAll = async (id, m) => {
    for (const f of m._files || []) {
      const fd = new FormData(); fd.append("file", f); fd.append("cat", m._cat || CATS[CATS.length - 1]); fd.append("ticket", id);
      const r = await api("upload", fd, key, projectId); if (!r.ok) alert(r.error || "Upload failed");
    }
    if (m._url) { const r = await api("addlink", { url: m._url, name: m._uname || m._url, cat: m._cat || CATS[CATS.length - 1], ticket: id }, key, projectId); if (!r.ok) alert(r.error || "Invalid link"); }
  };
  const save = async (e) => {
    e.preventDefault();
    const m = modal, t = { ...m }; ["_files", "_cat", "_url", "_uname"].forEach((k) => delete t[k]);
    const descriptionProblem = descriptionError(t.details);
    if (descriptionProblem) return alert(descriptionProblem);
    setModal(null);
    if (me.role === "Client") {
      const r = await api("client", { ticket: t }, key, projectId);
      if (!r.id) return alert(r.error || "Failed");
      await attachAll(r.id, m); return load(key);
    }
    t.closed = t.status === "Completed" ? (t.closed || today()) : "";
    let savedId = t.id;
    if (!t.id) {
      t.id = nextId(tickets, t.type);
      const result = await commit([...tickets, t]);
      if (!result) return;
      // The server may renumber the ticket if its id is already used outside the loaded page.
      savedId = result.renamed?.[t.id] || t.id;
    } else if (!(await commit(tickets.map((x) => x.id === t.id ? t : x)))) return;
    await attachAll(savedId, m); load(key);
  };
  const deleteOwnTicket = async (t) => {
    if (!confirm(`Delete ${t.clientRef || t.id} "${t.title}"? It will be removed for the support team as well.`)) return;
    const r = await api("client", { action: "delete", id: t.id }, key, projectId);
    if (!r.ok) alert(r.error || "Could not delete the ticket");
    setDetail(null); load(key);
  };
  const reopen = async (t) => {
    const reason = prompt("Why are you not satisfied with the solution? (required)");
    if (!reason || !reason.trim()) return;
    const r = await api("client", { action: "reopen", id: t.id, reason }, key, projectId);
    if (!r.ok) alert(r.error || "Failed");
    setDetail(null); load(key);
  };
  const addLink = async () => {
    const r = await api("addlink", { url: lk.url, name: lk.name || lk.url, cat: CATS[fc] }, key, projectId);
    if (!r.ok) return alert(r.error || "Failed");
    setLk({ url: "", name: "" }); await load(key); await loadFilePage(fileOffset);
  };
  // Exports exactly what the Issues or Features table shows (current filters and search applied).
  const exportCsv = () => {
    const cols = [["id", "ID"], ["date", "Raised on"], ["by", "Raised by"], ["title", "Title"], ["priority", "Priority"], ["assignee", "Assignees"], ["details", "Description"], ["version", "Version"], ["deployed", "Deployed on"], ["deadline", "Deadline"], ["status", "Status"], ["closed", "Completed on"]];
    const cell = (value) => { let text = String(value ?? ""); if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = "'" + text; return '"' + text.replace(/"/g, '""') + '"'; };
    const csv = "﻿" + [cols.map(([, label]) => cell(label)).join(","), ...rows.map((t) => cols.map(([c]) => cell(c === "assignee" ? anames(t.assignees) : t[c] || "")).join(","))].join("\r\n");
    const projectSlug = (activeProject?.name || "project").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `${projectSlug}-${view === "feature" ? "features" : "issues"}-${today()}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const dt = tickets.find((t) => t.id === detail);
  // "Reply to customer" on a DocuTect ticket: it is posted to the customer's DocuTect thread.
  const sendCustomerReply = async () => {
    const text = customerReply.trim();
    if (!dt || !text || customerReplyBusy) return;
    setCustomerReplyBusy(true);
    try {
      const r = await api("docutect-reply", { id: dt.id, text }, key, projectId);
      if (!r.ok) return alert(r.error || "Could not send the reply");
      setTickets((list) => list.map((t) => t.id === r.ticket.id ? r.ticket : t));
      setCustomerReply("");
    } finally { setCustomerReplyBusy(false); }
  };
  // Used by both the file picker and drag-and-drop on the Attachments page.
  const uploadOne = async (f) => {
    const problem = attachmentError(f);
    if (problem) return alert(problem);
    setUploading(true);
    try {
      const fd = new FormData(); fd.append("file", f); fd.append("cat", CATS[fc]);
      const r = await api("upload", fd, key, projectId);
      if (!r.ok) alert(r.error || "Upload failed");
      await load(key); await loadFilePage(fileOffset);
    } finally { setUploading(false); }
  };
  const uploadFile = async (e) => {
    const picked = [...(e.target.files || [])];
    e.target.value = "";
    for (const f of picked) await uploadOne(f);
  };
  const saveAcct = async (e, pw) => {
    e.preventDefault(); setAmsg("");
    if (pw && acct.password !== acct.confirm) return setAmsg("Passwords do not match");
    const r = await api("account", pw ? { current: acct.current, password: acct.password } : { name: acct.name, phone: acct.phone }, key, projectId);
    if (!r.ok) return setAmsg(r.error || "Failed");
    setAmsg(pw ? "Password changed" : "Profile saved"); if (pw) setPwOpen(false); load(key);
  };
  const adm = async (p, body) => {
    const r = await api(p, body, key, projectId);
    if (!r.ok) return alert(r.error || "Action failed");
    if (p === "filedel") { await loadFilePage(fileOffset); return; }
    load(key);
  };
  const refreshMeetings = async (month = monthKey(meetingMonth)) => {
    setMeetingOffset(0);
    const r = await api("meetings?month=" + month + "&offset=0&limit=100", null, key, projectId);
    if (!r.ok) { setMeetingError(r.error || "Unable to load meetings"); return; }
    setMeetings(r.meetings || []);
    setMeetingTotal(r.pagination?.total ?? r.meetings.length);
    setMeetingHasMore(!!r.pagination?.hasMore);
  };
  const createMeeting = async (e) => {
    e.preventDefault(); setMeetingError(""); setMeetingNotice(""); setMeetingBusy(true);
    try {
      const r = await api("meetings", { action: "create", ...meetingForm, duration: Number(meetingForm.duration), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" }, key, projectId);
      if (!r.ok) { setMeetingError(r.error || "Could not create meeting"); return; }
      setMeetingFormOpen(false);
      setMeetingMonth(new Date(meetingForm.date + "T00:00:00"));
      setMeetingSelected({ ...r.meeting, occurrenceDate: meetingForm.date });
      setMeetingDraft("");
      const savedCards = meetingCards(r.meeting, members);
      setParticipantSummaries(savedCards);
      setSelectedMeetingMemberId(savedCards[0]?.memberId || "");
      setMeetingCardView("selected");
      const calendarText = r.calendarSynced ? " Added to Google Calendar — every participant gets a calendar invitation and reminder notifications." : "";
      if (r.inviteEmailsSent < r.inviteEmailsTotal || r.calendarError) setMeetingError(`Meeting scheduled.${calendarText} ${r.calendarError ? r.calendarError + " " : ""}${r.inviteEmailsSent < r.inviteEmailsTotal ? `Invitation emails were delivered to ${r.inviteEmailsSent} of ${r.inviteEmailsTotal} invitees. ${r.emailErrors?.[0] || "Check the server email configuration."}` : ""}`.trim());
      else setMeetingNotice(`Meeting scheduled.${calendarText}${r.inviteEmailsTotal ? ` Invitation emails sent to ${r.inviteEmailsSent} team member(s).` : ""}${!r.calendarConnected ? " Ask a project admin to connect Google Calendar so meetings appear on everyone's calendar." : ""}`);
      await refreshMeetings(meetingForm.date.slice(0, 7));
    } catch (error) { setMeetingError(error.message || "Could not create meeting"); }
    finally { setMeetingBusy(false); }
  };
  // One click: create a Google Meet room for "now", open it in a new tab, and open the meeting workspace here.
  // The tab is opened synchronously (before the API call) so browsers do not block it as a popup.
  const startInstantMeeting = async (attendeeIds, title, agenda) => {
    setMeetingError(""); setMeetingNotice(""); setMeetingBusy(true);
    const tab = window.open("", "_blank");
    try {
      tab?.document.write('<title>Starting meeting…</title><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#334155"><p>Creating your Google Meet room…</p></body>');
    } catch {}
    try {
      const now = new Date();
      const date = localDateKey(now), time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      // Only the team members picked in the start dialog; clients and the starter are never added.
      const team = attendeeIds.filter((id) => members.some((m) => m.id === id && m.status === "active" && m.role !== "Client" && m.id !== me.id));
      const r = await api("meetings", { action: "create", title: String(title || "").trim().slice(0, 120) || `${activeProject?.name || "Team"} meeting`, date, time, duration: 60, agenda: String(agenda || "").trim().slice(0, 3000), online: true, roomProvider: "google-meet", roomUrl: "", attendeeIds: team, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" }, key, projectId);
      if (!r.ok || !r.meeting?.roomUrl) { tab?.close(); setMeetingError(r.error || "Could not create the Google Meet room."); return; }
      if (tab && !tab.closed) tab.location.href = r.meeting.roomUrl; else window.open(r.meeting.roomUrl, "_blank", "noopener");
      setMeetingMonth(new Date(now.getFullYear(), now.getMonth(), 1));
      await refreshMeetings(date.slice(0, 7));
      openMeeting({ ...r.meeting, occurrenceDate: date });
      setMeetingNotesOpen(true);
      setMeetingNotice(`Google Meet started and opened in a new tab.${r.inviteEmailsTotal ? ` Invitations with the join link sent to ${r.inviteEmailsSent} of ${r.inviteEmailsTotal} team member(s).` : ""}`);
    } catch (error) { tab?.close(); setMeetingError(error.message || "Could not start the meeting."); }
    finally { setMeetingBusy(false); }
  };
  const connectGoogleCalendar = async () => {
    setMeetingError("");
    const result = await api("google-meet", { action: "connect" }, key, projectId);
    if (!result.ok || !result.authorizationUrl) {
      setMeetingError(result.error || "Could not start Google Calendar connection.");
      return;
    }
    window.location.assign(result.authorizationUrl);
  };
  const disconnectGoogleCalendar = async () => {
    const result = await api("google-meet", { action: "disconnect" }, key, projectId);
    if (!result.ok) {
      setMeetingError(result.error || "Could not disconnect Google Calendar.");
      return;
    }
    setGoogleCalendarConnected(false);
    setGoogleCalendarEmail("");
    setMeetingNotice("Google Calendar disconnected.");
  };
  const saveMeetingNotes = async () => {
    if (!meetingSelected || !canEditMeetingContent) return;
    const pending = participantSummaries.reduce((count, card) => count + (card.suggested || []).length, 0);
    if (pending && !confirm(`${pending} suggested task${pending === 1 ? " is" : "s are"} not approved yet and will not be created. Save anyway?`)) return;
    setMeetingError(""); setMeetingNotice(""); setMeetingBusy(true);
    try {
      const cards = participantSummaries.map(({ suggested, dismissed, ...card }) => card);
      const transcript = recordingClips.length && !recordingSaved ? recordingTranscript.trim() : "";
      const r = await api("meetings", { action: "notes", id: meetingSelected.id, occurrenceDate: meetingSelected.occurrenceDate, notes: meetingDraft, participantSummaries: cards, transcript }, key, projectId);
      if (!r.ok) { setMeetingError(r.error || "Could not save meeting notes"); return; }
      if (recordingClips.length && !recordingSaved) {
        recordingClips.forEach((clip) => deleteSession(clip.id));
        recordingNotesStartRef.current = null;
        setRecordingSaved(true);
      }
      setParticipantSummaries((items) => items.map((card) => ({ ...card, suggested: [], dismissed: [] })));
      const saved = { ...meetingSelected, notes: meetingDraft, participantSummaries };
      setMeetingSelected(saved);
      setMeetings((items) => items.map((item) => item.id === saved.id && item.occurrenceDate === saved.occurrenceDate ? saved : item));
      const emailFailures = (r.summaryEmailsFailed || 0) + (r.taskEmailsFailed || 0);
      setMeetingError(emailFailures ? `Notes were saved to Team Tasks, but ${emailFailures} summary or task assignment email(s) failed. ${r.emailErrors?.[0] || "Check the server email configuration."}` : "");
      const emailSent = (r.summaryEmailsSent || 0) + (r.taskEmailsSent || 0);
      setMeetingNotice(emailFailures ? "" : `Notes saved to Team Tasks.${emailSent ? ` ${emailSent} summary or task email(s) sent.` : ""}`);
    } catch (error) { setMeetingError(error.message || "Could not save meeting notes"); }
    finally { setMeetingBusy(false); }
  };
  // Recording or unsaved clips pin the user to the open meeting so captured audio is not lost.
  const meetingLocked = recordingState !== "idle" || (!!recordingClips.length && !recordingSaved);
  const resetMeetingSession = () => {
    setRecordingTranscript(""); recordingClips.forEach(revokeClip); setRecordingClips([]);
    setRecordingSaved(false); setRecordingNoteId(""); setRecordingCards([]); setConferenceJoined(false);
    setMeetingError(""); setMeetingNotice(""); setMeetingVoiceError(""); setHasRecordedVoiceNote(false);
    setRecordingSeconds(0); aiNotesRef.current = "";
  };
  const openMeeting = (meeting) => {
    if (meetingLocked) return;
    resetMeetingSession();
    const cards = meetingCards(meeting, members);
    setMeetingSelected(meeting); setMeetingDraft(meeting.notes || ""); setParticipantSummaries(cards);
    setSelectedMeetingMemberId(cards[0]?.memberId || ""); setMeetingCardView("selected");
    manualFocusRef.current = cards[0]?.memberId || "";
    setMeetingNotesOpen(!!String(meeting.notes || "").trim());
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const closeMeeting = () => {
    if (meetingLocked) return;
    resetMeetingSession();
    setMeetingSelected(null); setMeetingDraft(""); setParticipantSummaries([]); setSelectedMeetingMemberId("");
  };
  const deleteMeeting = async (meeting) => {
    if (!confirm("Delete this meeting" + (meeting.weekly ? " series" : "") + "?")) return;
    const r = await api("meetings", { action: "delete", id: meeting.id }, key, projectId);
    if (!r.ok) { setMeetingError(r.error || "Could not delete meeting"); return; }
    if (r.calendarError) setMeetingError(r.calendarError);
    else if (meeting.googleCalendarEventId) setMeetingNotice("Meeting deleted and removed from Google Calendar; participants were notified of the cancellation.");
    setMeetingSelected(null); setMeetingDraft(""); await refreshMeetings();
  };
  const MAX_RECORDING_SECONDS = 2 * 3600;
  const runRecordingClock = () => {
    clearInterval(recordingTimerRef.current);
    recordingTimerRef.current = setInterval(() => {
      const live = liveRecordingRef.current;
      if (!live || live.paused) return;
      setRecordingSeconds(live.seconds);
      if (live.seconds >= MAX_RECORDING_SECONDS) finishMeetingRecording("The recording reached the 2-hour limit and was finished. Start another clip to keep recording.");
    }, 1000);
  };
  // Team members with their extra name spellings, for the speech model and card routing.
  const voiceAttendees = useMemo(() => meetingVoiceAttendees(members, me).map((member) => ({ ...member, aliases: nameAliases[member.id] || [] })), [members, me, nameAliases]);
  // Shows a member's card because their name was heard; unlike a click it does not change who the
  // recorder says is speaking.
  const showMemberTurn = useCallback((memberId) => {
    if (!memberId) return;
    const member = members.find((item) => item.id === memberId) || (me?.id === memberId ? me : null);
    if (!member) return;
    setParticipantSummaries((items) => items.some((item) => item.memberId === memberId)
      ? items
      : [...items, { memberId, name: member.name, points: [], tasks: [], description: "", priority: "Medium" }]);
    setSelectedMeetingMemberId(memberId);
    setMeetingCardView("selected");
  }, [members, me]);
  // Puts the live transcript, notes and cards on screen. Each update replaces the previous update's
  // lines; anything people typed into the cards or notes meanwhile is kept.
  const applyLiveView = useCallback((view) => {
    const applied = liveAppliedRef.current;
    const previousCards = applied.cards, previousNotes = applied.notes;
    const viewCards = asSuggested(view.cards);
    applied.cards = viewCards; applied.notes = view.notes;
    setRecordingTranscript([applied.transcriptBase, view.transcript].filter(Boolean).join("\n\n"));
    setRecordingCards(mergeCards([applied.cardsBase, view.cards]));
    setParticipantSummaries((items) => mergeVoiceCards(items.map((card) => {
      const old = previousCards.find((item) => item.memberId === card.memberId);
      return old ? { ...card, points: (card.points || []).filter((line) => !old.points.includes(line)), suggested: (card.suggested || []).filter((line) => !old.suggested.includes(line)) } : card;
    }), viewCards.map((card) => ({ ...card, priority: card.priority || "Medium" }))));
    setMeetingDraft((draft) => {
      const base = previousNotes && draft.includes(previousNotes) ? draft.replace(previousNotes, "").replace(/\n{3,}/g, "\n\n").trim() : draft.trimEnd();
      return view.notes ? `${base ? `${base}\n\n` : ""}${view.notes}` : base;
    });
  }, []);
  const liveOptions = () => ({
    key, projectId, attendees: voiceAttendees,
    focus: () => manualFocusRef.current,
    onUpdate: applyLiveView,
    onStatus: (text, info) => { setTranscriptionProgress(text); setTranscriptionInfo(info); },
    onTurn: showMemberTurn,
    onMicLost: () => finishMeetingRecording("The microphone stopped (for example the computer went to sleep). Everything recorded until then is being finished."),
  });
  // A new clip adds to the unsaved recording set; after a saved set it starts afresh.
  const beginLiveClip = (fresh) => {
    liveAppliedRef.current = fresh
      ? { transcriptBase: "", cardsBase: [], aiBase: "", cards: [], notes: "" }
      : { transcriptBase: recordingTranscript, cardsBase: recordingCards, aiBase: aiNotesRef.current, cards: [], notes: "" };
  };
  // A clip is finished: keep its recording files and final notes with the unsaved recording set.
  const completeLiveClip = (live, result) => {
    applyLiveView(result);
    const applied = liveAppliedRef.current;
    if (result.ai && result.notes) aiNotesRef.current = [applied.aiBase, result.notes].filter(Boolean).join("\n\n");
    const clip = { id: live.id, audioFiles: result.audioFiles, urls: result.audioFiles.map((blob) => URL.createObjectURL(blob)), transcript: result.transcript || " " };
    setRecordingClips((clips) => [...clips.filter((item) => item.id !== clip.id), clip]);
    setHasRecordedVoiceNote(true);
    setRecordingState("idle");
    setTranscriptionProgress("");
    liveRecordingRef.current = null;
    if (!result.transcript.trim()) {
      setMeetingVoiceError("No speech was recognised in this recording. Check that the microphone can hear the speakers, then record again.");
    } else if (!result.cards.length) {
      setMeetingNotice("Transcript added to shared meeting notes. To fill a member's card automatically, address them by name (for example \"Ali, tell me about your tasks\") or click their card while they speak.");
    } else {
      setMeetingNotice(`English notes ready. Filled ${result.cards.length === 1 ? "the card" : "cards"} for ${result.cards.map((card) => card.name).join(", ")}. Review them, then save: each member is emailed only the tasks assigned to them, with a link to open each task.`);
    }
  };
  const releaseMeetingAudio = () => { recordingStreamRef.current?.stop(); recordingStreamRef.current = null; setTabAudioOn(false); };
  const finishMeetingRecording = async (notice = "") => {
    const live = liveRecordingRef.current;
    if (!live || live.finishing) return;
    clearInterval(recordingTimerRef.current);
    // The recorder takes what it has already buffered; the microphone and the shared tab can stop.
    setTimeout(releaseMeetingAudio, 1500);
    setRecordingState("transcribing");
    if (notice) setMeetingNotice(notice);
    try {
      completeLiveClip(live, await live.finish());
    } catch (error) {
      liveRecordingRef.current = null;
      setRecordingState("idle");
      setTranscriptionProgress("");
      setMeetingVoiceError(`${error.message || "The recording could not be finished."} It is saved in this browser: use "Recover" above the calendar to finish it.`);
      refreshSavedRecordings();
    }
  };
  const startMeetingRecording = async () => {
    setMeetingNotesOpen(true);
    if (!recordingSaved && recordingClips.length >= 20) {
      setMeetingVoiceError("A single recording note can contain up to 20 clips. Save or cancel this recording set before starting another.");
      return;
    }
    setMeetingVoiceError("");
    setMeetingError("");
    if (recordingSaved) {
      recordingClips.forEach(revokeClip);
      setRecordingClips([]);
      setRecordingTranscript("");
      setRecordingCards([]);
      setRecordingSaved(false);
      setRecordingNoteId("");
      aiNotesRef.current = "";
    }
    if (!window.isSecureContext) {
      setMeetingVoiceError("Microphone recording requires a secure connection (HTTPS). Open the portal using HTTPS, or use localhost for local development.");
      return;
    }
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (policy?.allowsFeature && !policy.allowsFeature("microphone")) {
      setMeetingVoiceError("This page is not allowed to use the microphone. The site must allow microphone access in its Permissions-Policy.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setMeetingVoiceError("Audio recording is not supported by this browser. Use an up-to-date browser such as Chrome or Edge.");
      return;
    }
    let capture = null;
    try {
      const withTab = recordTabAudio && tabAudioSupported;
      capture = await captureMeetingAudio({
        withTab,
        ownTab: meetingSelected?.roomProvider === "jitsi" && conferenceJoined,
        onMicLost: () => liveRecordingRef.current?.onMicLost(),
        onTabSound: (heard) => setTabSilent(!heard),
        onTabEnded: () => { setTabAudioOn(false); setMeetingNotice("The meeting tab stopped being shared, so only the microphone is recording now. To record the other members again, finish this clip and start another."); },
      });
      const stream = capture.stream;
      recordingStreamRef.current = capture;
      setTabAudioOn(capture.tabShared);
      setTabSilent(false);
      if (recordingSaved || !recordingClips.length) recordingNotesStartRef.current = meetingDraft;
      manualFocusRef.current = selectedMeetingMemberId;
      beginLiveClip(recordingSaved);
      const live = new LiveTranscription({ ...liveOptions(), meeting: meetingSelected });
      liveRecordingRef.current = live;
      setTranscriptionProgress("Starting…");
      await live.start(stream);
      setRecordingSeconds(0); setRecordingState("recording");
      runRecordingClock();
    } catch (error) {
      liveRecordingRef.current = null;
      capture?.stop();
      recordingStreamRef.current = null;
      setTabAudioOn(false);
      const message = error instanceof TabAudioError ? error.message : error.name === "NotAllowedError"
        ? "Microphone access was blocked. Allow microphone access for this site in your browser's address-bar settings, then try again. If the page is embedded, its host must also grant microphone access."
        : error.name === "NotFoundError"
          ? "No microphone was found. Connect or enable a microphone, then try again."
          : error.name === "NotReadableError"
            ? "The microphone is busy or unavailable. Close other apps using it and try again."
            : error.message || "Unable to start audio recording.";
      setMeetingVoiceError(message);
      setRecordingState("idle");
    }
  };
  const pauseMeetingRecording = () => {
    if (recordingState !== "recording" || !liveRecordingRef.current) return;
    liveRecordingRef.current.pause();
    setRecordingState("paused");
  };
  const resumeMeetingRecording = () => {
    if (recordingState !== "paused" || !liveRecordingRef.current) return;
    liveRecordingRef.current.resume();
    setRecordingState("recording");
  };
  const stopMeetingRecording = () => finishMeetingRecording();
  // Recordings this browser still holds for the project that were never finished or saved.
  const refreshSavedRecordings = useCallback(() => {
    if (!projectId) return;
    listSessions(projectId).then((sessions) => setSavedRecordings(sessions.filter((session) =>
      session.id !== liveRecordingRef.current?.id && !recordingClipsRef.current.some((clip) => clip.id === session.id))));
  }, [projectId]);
  useEffect(() => {
    if (view === "meetings" && recordingState === "idle") refreshSavedRecordings();
  }, [view, recordingState, projectId, refreshSavedRecordings]);
  // Whether the server transcribes (fast, accurate) or this computer does, shown before recording.
  useEffect(() => {
    if (view !== "meetings" || !key || !projectId) return;
    let cancelled = false;
    cloudTranscriptionStatus(key, projectId).then((status) => { if (!cancelled) setTranscriptionInfo((info) => info?.offline ? info : { mode: status.speech ? "cloud" : "device", ai: status.ai, offline: false, keyError: status.speechError || status.aiError || "" }); });
    return () => { cancelled = true; };
  }, [view, key, projectId]);
  // Closing or reloading the tab while recording would stop it: ask first.
  useEffect(() => {
    if (recordingState === "idle" && !(recordingClips.length && !recordingSaved)) return;
    const warn = (event) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [recordingState, recordingClips.length, recordingSaved]);
  const recoverRecording = async (saved) => {
    if (meetingLocked || liveRecordingRef.current) { setMeetingError("Save or cancel the current recording before recovering another one."); return; }
    if (meetingSelected?.id !== saved.meeting?.id || meetingSelected?.occurrenceDate !== saved.meeting?.occurrenceDate) openMeeting(saved.meeting);
    else resetMeetingSession();
    setMeetingNotesOpen(true);
    setSavedRecordings((items) => items.filter((item) => item.id !== saved.id));
    liveAppliedRef.current = { transcriptBase: "", cardsBase: [], aiBase: "", cards: [], notes: "" };
    recordingNotesStartRef.current = saved.meeting?.notes || "";
    setRecordingState("transcribing");
    setTranscriptionProgress("Recovering the saved recording…");
    try {
      const live = await LiveTranscription.recover(saved.id, liveOptions());
      liveRecordingRef.current = live;
      setRecordingSeconds(saved.seconds || 0);
      completeLiveClip(live, await live.finish());
      setMeetingNotice("The saved recording was recovered and transcribed. Review the notes and cards, then save the recording as a note.");
    } catch (error) {
      liveRecordingRef.current = null;
      setRecordingState("idle");
      setTranscriptionProgress("");
      setMeetingVoiceError(error.message || "The saved recording could not be recovered.");
      refreshSavedRecordings();
    }
  };
  const discardSavedRecording = async (saved) => {
    if (!confirm(`Delete the unsaved recording of "${saved.meeting?.title || "a meeting"}" from this browser? This cannot be undone.`)) return;
    await deleteSession(saved.id);
    refreshSavedRecordings();
  };
  const shareParticipantSummary = async (card) => {
    if (!meetingSelected || !canEditMeetingContent || sharingParticipantIds.includes(card.memberId)) return;
    setMeetingError(""); setMeetingNotice("");
    setSharingParticipantIds((ids) => [...ids, card.memberId]);
    try {
      const result = await api("meetings", {
        action: "participant-summary",
        id: meetingSelected.id,
        occurrenceDate: meetingSelected.occurrenceDate || meetingSelected.date,
        memberId: card.memberId,
        points: card.points,
        tasks: card.tasks,
        priority: card.priority || "Medium",
      }, key, projectId);
      if (!result.ok) {
        setMeetingError(`Could not share ${card.name}'s notes: ${result.error || "email delivery failed"}`);
        return;
      }
      if (result.sent) {
        const sharedCard = { ...card, points: [...card.points], tasks: [...card.tasks] };
        const summaries = [...(meetingSelected.participantSummaries || []).filter((item) => item.memberId !== card.memberId), sharedCard];
        setMeetingSelected((selected) => selected ? { ...selected, participantSummaries: summaries } : selected);
        setParticipantSummaries(summaries);
        setSelectedMeetingMemberId(card.memberId);
        setMeetings((items) => items.map((item) => item.id === meetingSelected.id && item.occurrenceDate === (meetingSelected.occurrenceDate || meetingSelected.date)
          ? { ...item, participantSummaries: summaries }
          : item));
        setMeetingNotice(`${card.name}'s reviewed meeting notes were emailed directly to them.`);
      } else {
        setMeetingNotice(`${card.name}'s current notes were already shared.`);
      }
    } finally {
      setSharingParticipantIds((ids) => ids.filter((id) => id !== card.memberId));
    }
  };
  const cancelRecordingNotes = () => {
    if (!confirm("Discard this recording and its notes? This cannot be undone.")) return;
    recordingClips.forEach((clip) => { revokeClip(clip); deleteSession(clip.id); });
    if (recordingNotesStartRef.current !== null) setMeetingDraft(recordingNotesStartRef.current);
    recordingNotesStartRef.current = null;
    aiNotesRef.current = "";
    setRecordingClips([]);
    setRecordingTranscript("");
    setRecordingCards([]);
    setRecordingSaved(false);
    setRecordingNoteId("");
    setMeetingVoiceError("");
    setMeetingError("");
    setMeetingNotice("Unsaved recording notes were discarded. You can start a new recording.");
  };
  const createProject = async (e) => {
    e.preventDefault();
    const r = await api("project", { name: projectName, organizationId: projectOrganizationId || activeOrganization?.id }, key, projectId);
    if (!r.ok) return alert(r.error || "Could not create project");
    setProjectModal(false); setProjectName(""); setView("all"); load(key, r.project.id);
  };
  const createOrganization = async (e) => {
    e.preventDefault();
    const result = await api("organization", { name: organizationName, kind: organizationKind, parentId: activeTenant?.id }, key, projectId);
    if (!result.ok) return alert(result.error || "Could not create it");
    setOrganizations((items) => [...items.filter((item) => item.id !== result.organization.id), result.organization]);
    setProjectOrganizationId(result.organization.id);
    setOrganizationName("");
    setOrganizationModal(false);
    setProjectName("");
    setProjectModal(true);
    load(key, projectId);
  };
  const moveProject = async (e) => {
    e.preventDefault();
    const result = await api("project-move", { organizationId: moveTarget }, key, projectId);
    if (!result.ok) return alert(result.error || "Could not move the project");
    setMoveTarget(null);
    const emptied = result.emptied;
    const kindName = emptied?.kind === "subsidiary" ? "sub-company" : "department";
    if (emptied && confirm(`"${emptied.name}" has no projects now. Remove the ${kindName} "${emptied.name}"?`)) {
      const removed = await api("organization-remove", { organizationId: emptied.id }, key, projectId);
      if (!removed.ok) alert(removed.error || `Could not remove the ${kindName}`);
      else setOrganizations((items) => items.filter((item) => item.id !== emptied.id));
    }
    load(key, projectId);
  };
  const startRemoval = async (kind, id, name) => {
    setRemoval({ kind, id, name, summary: null, lastOne: false, typed: "", busy: true, error: "" });
    const result = await api("workspace-delete", { kind, id, preview: true }, key, projectId);
    setRemoval((current) => current && current.id === id ? { ...current, busy: false, summary: result.ok ? result.summary : null, lastOne: !!result.lastOne, error: result.ok ? "" : result.error || "Could not check what would be deleted" } : current);
  };
  const confirmRemoval = async (e) => {
    e.preventDefault();
    if (!removal?.summary || removal.lastOne || removal.typed.trim() !== removal.name) return;
    setRemoval((current) => ({ ...current, busy: true, error: "" }));
    const result = await api("workspace-delete", { kind: removal.kind, id: removal.id, confirmName: removal.typed.trim() }, key, projectId);
    if (!result.ok) { setRemoval((current) => ({ ...current, busy: false, error: result.error || "Could not delete it" })); return; }
    setRemoval(null);
    // If the open project was part of it, open another one.
    const next = result.openProjectDeleted ? result.nextProjectId : projectId;
    if (next) { setProjectId(next); setView(client ? "portal" : "all"); }
    load(key, next || undefined);
  };
  const requestMeetingEditAccess = async () => {
    setMeetingError(""); setMeetingNotice("");
    const result = await api("meeting-notes", { action: "request-edit-access" }, key, projectId);
    if (!result.ok) { setMeetingError(result.error || "Could not request temporary edit access"); return; }
    if (result.canEdit) setMeetingEditAccess(true);
    if (result.request) setMeetingEditRequests((requests) => [...requests.filter((item) => item.id !== result.request.id), result.request]);
    setMeetingNotice(result.canEdit
      ? "Your one-hour meeting edit access is active."
      : `One-hour access request sent. Admin email notifications sent: ${result.adminNotificationsSent || 0}${result.adminNotificationsFailed ? `; email failed: ${result.emailErrors?.[0] || "check server email settings"}` : ""}. Pending requests also appear on the admin dashboard.`);
  };
  const reviewMeetingEditRequest = async (requestId, decision) => {
    const result = await api("meeting-notes", { action: "review-edit-access", requestId, decision }, key, projectId);
    if (!result.ok) { setDashboardNotice(result.error || "Could not review access request"); return; }
    setMeetingEditRequests((requests) => requests.map((item) => item.id === requestId ? result.request : item));
    setDashboardNotice(decision === "approve" ? `${result.request.memberName} has meeting edit access for one hour.` : `Edit request from ${result.request.memberName} was denied.`);
  };
  const sendInvite = async (e) => {
    e.preventDefault();
    const r = await api("invite", { email: form.email, role: form.role }, key, projectId);
    setMsg(r.error ? r.error : r.sent ? "Invitation to " + activeProject?.name + " emailed to " + form.email : (r.emailError || "Email could not be sent.") + " Copy the project invitation link: " + r.link);
    setForm({ ...form, email: "" }); load(key);
  };
  const f = (k) => ({ value: modal[k] || "", onChange: (e) => setModal({ ...modal, [k]: e.target.value }) });
  const anames = (ids) => members.filter((m) => (ids || []).includes(m.id)).map((m) => m.name).join(", ") || "Unassigned";
  const fh = (a) => a.url || fl(a);
  const fl = (a) => "/api/file?f=" + encodeURIComponent(a.id) + "&n=" + encodeURIComponent(a.name) + "&project=" + encodeURIComponent(projectId);
  const openFile = async (file) => {
    if (file.url) {
      window.open(file.url, "_blank", "noopener,noreferrer");
      return;
    }
    try {
      const response = await fetch(fl(file), { headers: { "x-key": key }, cache: "no-store" });
      if (!response.ok) throw new Error((await response.text()) || response.statusText);
      const blobUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = file.name || "download";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (error) {
      setMsg("Could not download file: " + (error.message || "request failed"));
    }
  };
  const selectMeetingMember = (memberId) => {
    const member = members.find((item) => item.id === memberId && item.status === "active" && item.role !== "Client");
    if (!member) return;
    setParticipantSummaries((items) => items.some((item) => item.memberId === memberId)
      ? items
      : [...items, { memberId, name: member.name, points: [], tasks: [], description: "", priority: "Medium" }]);
    setSelectedMeetingMemberId(memberId);
    setMeetingCardView("selected");
    manualFocusRef.current = memberId;
  };
  const moveMeetingMember = (direction) => {
    const eligible = members.filter((member) => member.status === "active" && member.role !== "Client");
    if (!eligible.length) return;
    const currentIndex = eligible.findIndex((member) => member.id === selectedMeetingMemberId);
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + eligible.length) % eligible.length;
    selectMeetingMember(eligible[nextIndex].id);
  };

  const L = (k) => ({ value: lf[k], onChange: (e) => setLf({ ...lf, [k]: e.target.value }) });
  const A = (k) => ({ value: (acct || {})[k] || "", onChange: (e) => setAcct({ ...acct, [k]: e.target.value }) });
  const S = (k) => ({ value: signup[k], onChange: (e) => setSignup({ ...signup, [k]: e.target.value }) });
  const submitSignup = async (e) => {
    e?.preventDefault();
    setMsg(""); setSignupBusy(true);
    const r = await api("signup", { action: "request", ...signup });
    setSignupBusy(false);
    if (!r.ok) { setMsg(r.error || "Sign-up failed"); return; }
    setSignupSentTo(r.email); setScreen("signupSent");
  };
  // Password strength for the sign-up form: 0 (empty) to 4 (strong).
  const passwordScore = (() => {
    const p = signup.password || "";
    if (!p) return 0;
    let score = p.length >= 8 ? 1 : 0;
    if (/[a-z]/i.test(p) && /\d/.test(p)) score += 1;
    if (p.length >= 12) score += 1;
    if (/[^a-z0-9]/i.test(p) && /[A-Z]/.test(p)) score += 1;
    return Math.max(1, score);
  })();
  if (screen === "signup") return (
    <div className="su">
      <aside className="su-brand">
        <div className="su-brand-top">
          <span className="brand-mark"><img src="/loopdesk-mark.svg" alt="" /></span>
          <div><b>LoopDesk</b><small>Team &amp; project management</small></div>
        </div>
        <div className="su-pitch">
          <h1>Run every project, team and client in one place.</h1>
          <p>Create your company workspace in a minute. Free to start, no card needed.</p>
        </div>
        <ul className="su-features">
          {[["🎫", "Issues & features", "Track tickets with clients, deadlines and live updates"],
            ["💬", "Team chat", "Channels and direct messages with read receipts"],
            ["🎙️", "Meetings & notes", "Urdu / English recordings turned into English notes and tasks"],
            ["🏢", "Departments & sub-companies", "Organize your company the way it really works"]].map(([icon, title, text], index) =>
            <li key={title} style={{ animationDelay: `${120 + index * 70}ms` }}><span>{icon}</span><div><b>{title}</b><small>{text}</small></div></li>)}
        </ul>
        <p className="su-brand-foot">Your data stays private to your company.</p>
      </aside>

      <main className="su-main">
        <form className="su-card" onSubmit={submitSignup} noValidate={false}>
          <div className="su-mobile-brand"><span className="brand-mark"><img src="/loopdesk-mark.svg" alt="" /></span><b>LoopDesk</b></div>
          <header className="su-head">
            <h2>Create your company workspace</h2>
            <p>You become the owner and admin. Invite your team and clients afterwards.</p>
          </header>

          <div className="su-grid">
            <label className="su-field su-full">
              <span className="su-label">Company name</span>
              <input required maxLength={80} autoComplete="organization" placeholder="e.g. Acme Technologies" {...S("companyName")} />
            </label>
            <label className="su-field">
              <span className="su-label">Your name</span>
              <input required maxLength={80} autoComplete="name" placeholder="Full name" {...S("name")} />
            </label>
            <label className="su-field">
              <span className="su-label">Work email</span>
              <input required type="email" autoComplete="email" inputMode="email" placeholder="you@company.com" {...S("email")} />
            </label>
            <label className="su-field">
              <span className="su-label">Password</span>
              <span className="su-password">
                <input required type={showSignupPassword ? "text" : "password"} minLength={8} autoComplete="new-password" placeholder="8+ characters" {...S("password")} />
                <button type="button" onClick={() => setShowSignupPassword((v) => !v)} aria-label={showSignupPassword ? "Hide password" : "Show password"} title={showSignupPassword ? "Hide password" : "Show password"}><EyeIcon open={showSignupPassword} /></button>
              </span>
              <span className={"su-strength s" + passwordScore} aria-live="polite"><i /><i /><i /><i /><em>{["Use a letter and a number", "Weak", "Fair", "Good", "Strong"][passwordScore]}</em></span>
            </label>
            <label className="su-field">
              <span className="su-label">First project <em>Optional</em></span>
              <input maxLength={60} placeholder="My first project" {...S("projectName")} />
            </label>
          </div>

          <label className="su-check">
            <input type="checkbox" checked={signup.accept} onChange={(e) => setSignup({ ...signup, accept: e.target.checked })} />
            <span>I have read and agree to the <b>Terms of Service</b> and <b>Privacy Policy</b>.</span>
          </label>

          {msg && <p className="su-error" role="alert">{msg}</p>}

          <button className="btn su-submit" disabled={signupBusy || !signup.accept}>{signupBusy ? <><span className="su-spin" />Sending confirmation…</> : "Create workspace"}</button>

          <p className="su-hint">Already use LoopDesk with this email (for example, invited by another company)? Enter that account's password and the new company is added to your existing login.</p>
          <p className="su-switch">Already have an account? <button type="button" onClick={() => { setMsg(""); setScreen("login"); }}>Sign in</button></p>
        </form>
      </main>
    </div>
  );
  if (screen !== "app") return (
    <div className="gate"><div className="modal">
      <div className="brand dk"><span className="brand-mark"><img src="/loopdesk-mark.svg" alt="" /></span><div><b>LoopDesk</b><small>Team &amp; project management</small></div></div>
      {screen === "loading" && <p>Loading...</p>}
      {screen === "suspended" && <div className="signup-sent"><span className="signup-mail" aria-hidden="true">⏸</span><h2>Workspace paused</h2><p>{msg || "This company workspace is suspended."}</p><div className="acts end"><button type="button" className="btn alt" onClick={async () => { await stopPush(); await api("logout", {}, key); clearSession(); location.reload(); }}>Sign out</button></div></div>}
      {screen === "verifying" && <div className="signup-wait"><span className="signup-spinner" /><p>Confirming your email and creating your workspace…</p></div>}
      {screen === "signupSent" && (<div className="signup-sent">
        <span className="signup-mail" aria-hidden="true">✉</span>
        <h2>Check your inbox</h2>
        <p>We sent a confirmation link to <b>{signupSentTo}</b>. Open it to create <b>{signup.companyName}</b> and sign in. The link expires in 24 hours.</p>
        <p className="note">Nothing arrived? Check your spam folder, or send the email again.</p>
        <div className="acts end"><button type="button" className="ic" onClick={() => { setMsg(""); setScreen("signup"); }}>Change details</button><button type="button" className="btn alt" disabled={signupBusy} onClick={submitSignup}>{signupBusy ? "Sending…" : "Send again"}</button></div>
      </div>)}
      {screen === "denied" && <p>This invitation is invalid or has expired. Please ask an admin for a new one.</p>}
      {screen === "inviteError" && <><p>We could not open this invitation because the server had a temporary problem. Your invitation is still valid.</p>{inv?.error && <p className="muted">{inv.error}</p>}<div className="acts end"><button className="btn" onClick={() => location.reload()}>Try again</button></div></>}
      {screen === "login" && (<form onSubmit={(e) => { e.preventDefault(); join("login", { id: lf.id, password: lf.password }); }}><h2>Sign in</h2>
        <div className="g"><label className="full">Email or phone number<input required autoComplete="username" {...L("id")} /></label>
          <label className="full">Password<PasswordInput required autoComplete="current-password" {...L("password")} /></label></div>
        <div className="acts end"><button type="button" className="ic" onClick={() => { setMsg(""); setScreen("forgot"); }}>Forgot password?</button><button className="btn" disabled={signInBusy} aria-busy={signInBusy}>{signInBusy ? <><span className="su-spin" />Signing in…</> : "Sign in"}</button></div>
        <div className="signup-cta"><span>New to LoopDesk?</span><button type="button" className="ic" onClick={() => { setMsg(""); setScreen("signup"); }}>Create your company workspace →</button></div></form>)}
      {screen === "forgot" && (<form onSubmit={async (e) => { e.preventDefault(); await api("forgot", { id: lf.id }); setMsg("If an account exists for that email or phone, a reset link has been sent."); }}><h2>Forgot password</h2>
        <div className="g"><label className="full">Email or phone number<input required {...L("id")} /></label></div>
        <div className="acts end"><button type="button" className="ic" onClick={() => { setMsg(""); setScreen("login"); }}>Back to sign in</button><button className="btn">Send reset link</button></div></form>)}
      {screen === "reset" && (<form onSubmit={async (e) => { e.preventDefault(); const r = await api("reset", { token: new URLSearchParams(location.search).get("reset"), password: lf.password }); if (!r.ok) return setMsg(r.error || "Failed"); history.replaceState(null, "", "/"); setLf({ ...lf, password: "" }); setMsg("Password updated. Please sign in."); setScreen("login"); }}><h2>Set a new password</h2>
        <div className="g"><label className="full">New password (8+ characters, letter and number)<PasswordInput required minLength={8} autoComplete="new-password" {...L("password")} /></label></div>
        <div className="acts end"><button className="btn">Update password</button></div></form>)}
      {screen === "setup" && <p>No admin account exists yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in the .env.local file, restart the server, then sign in.</p>}
      {screen === "accept" && inv && (<form onSubmit={acceptInvite}><div className="invite-card">
          <span className="invite-from">Invitation from {inv.companyName || "your team"}</span>
          <h2>Join {inv.unitName ? `${inv.companyName} · ${inv.unitName}` : inv.companyName || inv.projectName}</h2>
          <dl>
            {inv.companyName && <><dt>Company</dt><dd>{inv.companyName}</dd></>}
            {inv.unitName && <><dt>{inv.unitKind === "subsidiary" ? "Sub-company" : "Department"}</dt><dd>{inv.unitName}</dd></>}
            <dt>Project</dt><dd>{inv.projectName}</dd>
            <dt>Your role</dt><dd>{inv.role}</dd>
            {inv.invitedBy && <><dt>Invited by</dt><dd>{inv.invitedBy}</dd></>}
            <dt>Email</dt><dd>{inv.email}</dd>
          </dl>
        </div>
        <div className="g">{inv.existing ? <label className="full">Enter your existing account password<PasswordInput required autoComplete="current-password" value={invPassword} onChange={(e) => setInvPassword(e.target.value)} /></label> : <>
          <label className="full">Your name<input required {...L("name")} /></label>
          <label className="full">Create password (8+ characters, letter and number)<PasswordInput required minLength={8} autoComplete="new-password" {...L("password")} /></label></>}
        </div>
        {msg && <p className="err">{msg}</p>}
        <div className="acts end"><button className="btn">{inv.existing ? "Join project" : "Create account and join"}</button></div></form>)}
      {msg && screen !== "suspended" && <p className="err">{msg}</p>}
    </div></div>
  );

  const nav = client ? [["portal", "My Tickets"], ...(canUseMeetings ? [["meetings", "Meetings"]] : [])] : [["all", "Dashboard"], ["issue", "Issues"], ["feature", "Features"], ["files", "Attachments"], ["team", "Team"], ["chat", "Team Chat"], ...(canUseMeetings ? [["meetings", "Meetings"], ["meeting-notes", "Team Tasks"]] : []), ...(admin ? [["activity", "Activity"]] : []), ...(isPlatformAdmin ? [["platform", "Super Admin"]] : [])];
  // Theme switch and account menu: top right of the page header, in the phone bar, and (in Team Chat,
  // which has no page header) at the foot of the sidebar.
  const signOut = async () => { await stopPush(); await api("logout", {}, key); clearSession(); location.reload(); };
  const topTools = <>{!client && <NotificationBell requests={meetingEditRequests.filter((item) => item.projectId === projectId)} isAdmin={!!admin} meId={me.id} notice={dashboardNotice} onReview={reviewMeetingEditRequest} push={{ available: !!pushKey, status: pushStatus, busy: pushBusy, onEnable: turnOnPush, onTest: () => api("push-test", {}, key, projectId) }} />}<ThemeToggle /><AccountMenu me={me} active={view === "account"} onAccount={() => { setAmsg(""); setView("account"); setNavOpen(false); }} onSignOut={signOut} /></>;
  const firstOfMonth = new Date(meetingMonth.getFullYear(), meetingMonth.getMonth(), 1);
  const calendarStart = new Date(firstOfMonth); calendarStart.setDate(firstOfMonth.getDate() - ((firstOfMonth.getDay() + 6) % 7));
  const calendarDates = Array.from({ length: 42 }, (_, i) => { const date = new Date(calendarStart); date.setDate(calendarStart.getDate() + i); return date; });
  return (
    <div className={"app" + (navOpen ? " nav-open" : "")}>
      <div className="side-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
      <aside className="side" onClick={(e) => { if (e.target.closest(".nav")) setNavOpen(false); }}>
        <div className="brand"><span className="brand-mark"><img src="/loopdesk-mark.svg" alt="" /></span><div><b>LoopDesk</b><small>Team &amp; project management</small></div></div>
        <div className="project-picker">
          <label htmlFor="organization-select">COMPANY</label>
          <select id="organization-select" value={activeOrganization?.id || ""} onChange={(event) => {
            const value = event.target.value;
            if (value === "__add_child__") { setOrganizationName(""); setOrganizationKind("department"); setOrganizationModal(true); return; }
            if (value === "__delete_unit__") { startRemoval("unit", activeOrganization.id, activeOrganization.name); return; }
            if (value === "__delete_company__") { startRemoval("company", activeTenant.id, activeTenant.name); return; }
            const nextProject = projects.find((item) => item.organizationId === value);
            if (nextProject) { setProjectId(nextProject.id); setMeetingSelected(null); setMeetingDraft(""); setParticipantSummaries([]); setView(client ? "portal" : "all"); setModal(null); setDetail(null); load(key, nextProject.id); return; }
            // A department or sub-company without projects yet: offer to create its first project.
            if (organizations.find((item) => item.id === value)?.canCreateProject) { setProjectName(""); setProjectOrganizationId(value); setProjectModal(true); }
          }}>
            {orderedOrganizations.map((organization) => <option key={organization.id} value={organization.id}>{organization.parentId ? `\u00a0\u00a0↳ ${organization.name} · ${KIND_LABEL[organization.kind] || "Unit"}` : organization.name}</option>)}
            {activeTenant?.canAddChild && <option value="__add_child__">＋ Add department or sub-company…</option>}
            {!!activeOrganization?.parentId && (activeTenant?.canAddChild || isPlatformAdmin) && <option value="__delete_unit__">Delete {activeOrganization.name} ({(KIND_LABEL[activeOrganization.kind] || "unit").toLowerCase()})…</option>}
            {!activeOrganization?.parentId && isPlatformAdmin && activeTenant && <option value="__delete_company__">Delete company {activeTenant.name}…</option>}
          </select>
          {activeOrganization?.parentId && <small className="org-trail">{activeOrganization.parentName || activeTenant?.name} › {activeOrganization.name}</small>}
          <label htmlFor="project-select">PROJECT</label>
          <select id="project-select" value={projectId} onChange={(e) => {
            if (e.target.value === "__add_project__") { setProjectName(""); setProjectOrganizationId(activeOrganization?.id || organizations.find((item) => item.canCreateProject)?.id || ""); setProjectModal(true); return; }
            if (e.target.value === "__delete_project__") { startRemoval("project", projectId, activeProject?.name || ""); return; }
            if (e.target.value === "__move_project__") { setMoveTarget(moveDestinations.find((item) => item.id !== activeOrganization?.id)?.id || ""); return; }
            const id = e.target.value;
            setProjectId(id); setMeetingSelected(null); setMeetingDraft(""); setParticipantSummaries([]); setView(client ? "portal" : "all"); setModal(null); setDetail(null); load(key, id);
          }}>
            {projects.filter((item) => item.organizationId === activeOrganization?.id).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            {organizations.some((item) => item.id === activeOrganization?.id && item.canCreateProject) && <option value="__add_project__">＋ Add project…</option>}
            {canMoveProject && <option value="__move_project__">⇄ Move this project…</option>}
            {(activeTenant?.canAddChild || isPlatformAdmin) && !!activeProject && <option value="__delete_project__">Delete project {activeProject.name}…</option>}
          </select>
        </div>
        {nav.map(([k, l], index) => (<Fragment key={k}>{NAV_GROUP[k] !== NAV_GROUP[nav[index - 1]?.[0]] && <div className="nav-group">{NAV_GROUP[k]}</div>}<button className={"nav " + (view === k ? "on" : "")} aria-current={view === k ? "page" : undefined} onClick={() => {
          if (k === "meetings" && view !== "meetings" && recordingState === "idle") {
            setMeetingSelected(null); setMeetingDraft(""); setParticipantSummaries([]); setSelectedMeetingMemberId("");
            setRecordingTranscript(""); setRecordingCards([]); setRecordingNoteId(""); setRecordingSaved(false); setMeetingError(""); setMeetingNotice("");
          }
          setView(k);
        }}><NavIcon name={k} /><span className="nav-label">{l}</span>{k === "platform" ? null : k === "chat" ? chatUnread > 0 && <em className="nav-unread">{chatUnread > 9 ? "9+" : chatUnread}</em> : k !== "meeting-notes" && <em>{k === "files" ? fileTotal : k === "activity" ? auditTotal : k === "team" ? members.length : k === "meetings" ? meetingTotal : k === "all" ? (ticketTypeTotals ? ticketTotal : tickets.length) : ticketTypeTotals && (k === "issue" || k === "feature") ? ticketTypeTotals[k] : tickets.filter((t) => k === "portal" || t.type === k).length}</em>}</button></Fragment>))}
        {view === "chat" && <div className="side-foot side-tools">{topTools}</div>}
      </aside>
      <main className={"main" + (view === "chat" ? " chat-mode" : "")}>
        <div className="mobile-bar">
          <button type="button" className="menu-btn" aria-label="Open menu" aria-expanded={navOpen} onClick={() => setNavOpen(true)}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
          </button>
          <span className="brand-mark"><img src="/loopdesk-mark.svg" alt="" /></span><b>LoopDesk</b>
          <span className="mobile-view">{activeProject?.name}</span>
          <div className="top-tools mobile-tools">{topTools}</div>
        </div>
        {view !== "chat" && <header className="top">
          <div><h1>{{ all: "Support Dashboard", issue: "Issues Log", feature: "Features Log", team: "Team & Roles", meetings: "Meeting Calendar", "meeting-notes": "Team Tasks", activity: "Activity Log", files: "Attachments", account: "My Account", portal: "My Tickets", chat: "Team Chat", platform: "Super Admin" }[view]}</h1><p><b>{activeOrganization?.name}</b> · <b>{activeProject?.name}</b></p></div>
          <div className="top-actions">
            <div className="top-tools desk-tools">{topTools}</div>
            {["issue", "feature", "portal"].includes(view) && <div className="acts">
              {view !== "issue" && <button className={"btn" + (view === "portal" ? " alt" : "")} onClick={() => setModal(blank("feature"))}>+ New Feature</button>}
              {view !== "feature" && <button className="btn" onClick={() => setModal(blank("issue"))}>+ New Issue</button>}
            </div>}
          </div>
        </header>}

        {view === "meetings" ? (<section className="meeting-page">
          {!!savedRecordings.length && recordingState === "idle" && <div className="meeting-recovery" role="status">
            {savedRecordings.map((saved) => <div key={saved.id}>
              <div><b>Unsaved recording found</b><span>{saved.meeting?.title || "Meeting"} · {new Date(saved.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · about {Math.max(1, Math.round((saved.seconds || 0) / 60))} min. It was not finished or saved (the tab was closed, the computer restarted or the connection dropped). It is still on this computer.</span></div>
              <div><button className="btn" disabled={!["Admin", "Collaborator"].includes(me.role)} onClick={() => recoverRecording(saved)}>Recover and finish</button><button className="btn alt" onClick={() => discardSavedRecording(saved)}>Discard</button></div>
            </div>)}
          </div>}
          {!meetingSelected && <>
          <div className="meeting-hero">
            <div><span className="meeting-eyebrow">TEAM WORKSPACE</span><h2>One place for every team meeting</h2><p>Plan shared meetings, capture decisions, and keep follow-ups in one place across all projects.</p></div>
            <div className="meeting-hero-badge"><b>{meetings.length}</b><span>{meetings.length === 1 ? "meeting this month" : "meetings this month"}</span></div>
          </div>
          <div className="panel">
            <div className="meeting-toolbar">
              <div className="meeting-month"><button className="btn alt" aria-label="Previous month" onClick={() => { setMeetingOffset(0); setMeetingMonth(new Date(meetingMonth.getFullYear(), meetingMonth.getMonth() - 1, 1)); }}>‹</button><h2>{meetingMonth.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}</h2><button className="btn alt" aria-label="Next month" onClick={() => { setMeetingOffset(0); setMeetingMonth(new Date(meetingMonth.getFullYear(), meetingMonth.getMonth() + 1, 1)); }}>›</button><button className="btn alt meeting-today" onClick={() => { setMeetingOffset(0); setMeetingMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1)); }}>Today</button></div>
              <div className="meeting-toolbar-actions">
                <button className="btn alt" onClick={() => { setMeetingError(""); setMeetingForm({ title: "Team meeting", date: localDateKey(new Date()), time: "10:00", duration: "60", agenda: "", online: true, roomProvider: "google-meet", roomUrl: "", attendeeIds: [] }); setMeetingFormOpen((open) => !open); setInstantPickerOpen(false); }}>+ Schedule meeting</button>
                {googleCalendarConnected && <button className="btn meeting-instant" disabled={meetingBusy || meetingLocked} aria-expanded={instantPickerOpen} onClick={() => { setInstantPickerOpen((open) => !open); setMeetingFormOpen(false); }}><Ic d={VIDEO} />{meetingBusy ? "Starting…" : "Start meeting now"}</button>}
              </div>
            </div>
            {instantPickerOpen && googleCalendarConnected && <div className="meeting-create instant-picker">
              <h3>Start a Google Meet now</h3>
              <p className="meeting-invite-hint">Give the meeting a title and agenda, then select who should get the invitation and the join link. Only the people you tick are invited.</p>
              <div className="meeting-form-grid">
                <label className="meeting-agenda">Meeting title<input required maxLength={120} value={instantTitle} onChange={(e) => setInstantTitle(e.target.value)} placeholder="e.g. Sprint 12 planning" /></label>
                <label className="meeting-agenda">Agenda<textarea rows="3" maxLength="3000" value={instantAgenda} onChange={(e) => setInstantAgenda(e.target.value)} placeholder="Topics to discuss — shown in the invitation and the calendar event" /></label>
              </div>
              <fieldset className="meeting-invitees">
                <legend>Invite team members</legend>
                {members.filter((member) => member.status === "active" && member.role !== "Client" && member.id !== me.id).map((member) => (
                  <label key={member.id}><input type="checkbox" checked={instantAttendeeIds.includes(member.id)} onChange={(event) => setInstantAttendeeIds((ids) => event.target.checked ? [...ids, member.id] : ids.filter((id) => id !== member.id))} /> {member.name} <span>{member.email}</span></label>
                ))}
                {!members.some((member) => member.status === "active" && member.role !== "Client" && member.id !== me.id) && <p>No other active team members in this project.</p>}
              </fieldset>
              <div className="acts end">
                <button type="button" className="btn alt" onClick={() => setInstantPickerOpen(false)}>Cancel</button>
                <button type="button" className="btn" disabled={meetingBusy || meetingLocked || !instantTitle.trim()} title={instantTitle.trim() ? undefined : "Enter a meeting title first"} onClick={() => { const ids = instantAttendeeIds, title = instantTitle, agenda = instantAgenda; setInstantPickerOpen(false); setInstantAttendeeIds([]); setInstantTitle(""); setInstantAgenda(""); startInstantMeeting(ids, title, agenda); }}>{instantAttendeeIds.length ? `Start & invite ${instantAttendeeIds.length}` : "Start without inviting"}</button>
              </div>
            </div>}
            {!googleCalendarConnected && <div className="meet-setup">
              <span className="files-drop-icon"><Ic d={VIDEO} /></span>
              <div>
                <b>Sync meetings with Google Calendar</b>
                <span>{canManageMeetings
                  ? googleCalendarConfigured
                    ? "Connect your Google account once. After that, every meeting you schedule is added to each participant's Google Calendar (they get Google's invitation and reminder notifications), online meetings get their own Meet link automatically, and \"Start meeting now\" opens a call in one click."
                    : "One-time setup: add your Google OAuth keys (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) in Vercel, then connect your Google account here. No more copying links from Google Meet."
                  : "Ask a project admin to connect Google Calendar so meetings appear on everyone's calendar. Until then, paste a Meet or Zoom link when scheduling."}</span>
              </div>
              {canManageMeetings && googleCalendarConfigured && <button className="btn" onClick={connectGoogleCalendar}>Connect Google Calendar</button>}
            </div>}
            {meetingError && <div className="meeting-alert" role="alert"><b>Action needed</b><span>{meetingError}</span></div>}
            {meetingNotice && <div className="meeting-success" role="status">{meetingNotice}</div>}
            {meetingFormOpen && <form className="meeting-create" onSubmit={createMeeting}>
              <h3>Schedule a team meeting</h3>
              <div className="meeting-form-grid">
                <label>Meeting title<input required maxLength={120} value={meetingForm.title} onChange={(e) => setMeetingForm({ ...meetingForm, title: e.target.value })} /></label>
                <label>Date<input required type="date" value={meetingForm.date} onChange={(e) => setMeetingForm({ ...meetingForm, date: e.target.value })} /></label>
                <label>Start time<input required type="time" value={meetingForm.time} onChange={(e) => setMeetingForm({ ...meetingForm, time: e.target.value })} /></label>
                <label>Duration (minutes)<input required type="number" min="15" max="60" step="15" value={meetingForm.duration} onChange={(e) => setMeetingForm({ ...meetingForm, duration: e.target.value })} /></label>
                <label className="meeting-weekly"><input type="checkbox" checked={meetingForm.online} onChange={(e) => setMeetingForm({ ...meetingForm, online: e.target.checked })} /> Online meeting</label>
                {meetingForm.online && <>
                  <label>Conference service<select value={meetingForm.roomProvider} onChange={(e) => setMeetingForm({ ...meetingForm, roomProvider: e.target.value, roomUrl: "" })}><option value="google-meet">Google Meet</option><option value="zoom">Zoom</option></select></label>
                  {meetingForm.roomProvider === "google-meet" ? <div className="meeting-provider-actions">
                    {googleCalendarConnected
                      ? <span className="meeting-google-status">Connected to Google Calendar{googleCalendarEmail ? ` · ${googleCalendarEmail}` : ""}</span>
                      : canManageMeetings && googleCalendarConfigured
                        ? <button type="button" className="btn alt" onClick={connectGoogleCalendar}>Connect Google Calendar</button>
                        : canManageMeetings
                          ? <span className="meeting-invite-hint">Automatic Meet links are not set up yet (see the Google Meet card above). For now, paste a Meet link below.</span>
                          : <span className="meeting-invite-hint">A project admin must connect Google Calendar to create Meet rooms automatically.</span>}
                    {canManageMeetings && googleCalendarConnected && <button type="button" className="btn alt" onClick={disconnectGoogleCalendar}>Disconnect</button>}
                    {!googleCalendarConnected && <label className="meeting-agenda">Existing Google Meet link (optional)<input type="url" placeholder="Paste an existing Meet link if not connecting Google Calendar" value={meetingForm.roomUrl} onChange={(e) => setMeetingForm({ ...meetingForm, roomUrl: e.target.value })} /></label>}
                  </div> : <div className="meeting-provider-actions">
                    <a className="btn alt" href={conferenceLaunchUrl("zoom")} target="_blank" rel="noreferrer">Open Zoom</a>
                    <label className="meeting-agenda">Shared join link (needed in invite emails)<input type="url" placeholder="Paste the Zoom invite link" value={meetingForm.roomUrl} onChange={(e) => setMeetingForm({ ...meetingForm, roomUrl: e.target.value })} /></label>
                  </div>}
                </>}
                <fieldset className="meeting-invitees">
                  <legend>Invite team members</legend>
                  {members.filter((member) => member.status === "active" && member.role !== "Client").map((member) => (
                    <label key={member.id}><input type="checkbox" checked={meetingForm.attendeeIds.includes(member.id)} onChange={(event) => setMeetingForm({
                      ...meetingForm,
                      attendeeIds: event.target.checked
                        ? [...meetingForm.attendeeIds, member.id]
                        : meetingForm.attendeeIds.filter((id) => id !== member.id),
                    })} /> {member.name} <span>{member.email}</span></label>
                  ))}
                  {!members.some((member) => member.status === "active" && member.role !== "Client") && <p>No active team members available to invite.</p>}
                </fieldset>
                <label className="meeting-agenda">Agenda<textarea rows="3" maxLength="3000" value={meetingForm.agenda} onChange={(e) => setMeetingForm({ ...meetingForm, agenda: e.target.value })} placeholder="Topics for the team to discuss" /></label>
              </div>
              <p className="meeting-invite-hint">{googleCalendarConnected ? "The meeting will be added to every invitee's Google Calendar (and yours); Google sends each of them an invitation and reminder notifications. " : ""}{meetingForm.online ? meetingForm.roomProvider === "google-meet" ? googleCalendarConnected ? "A Google Meet room and shareable link will be created automatically when you schedule." : "Connect Google Calendar to create a shareable Meet room automatically, or paste a Meet link above. Meetings are limited to 60 minutes." : "Open Zoom, create a meeting there, then paste its shareable invite link. Meetings are limited to 60 minutes." : "This is an in-person meeting; invitees receive the date and time by email. Meetings are limited to 60 minutes."} For online meetings, tick "Record the online meeting's audio" when recording and share the meeting tab, so everyone's voice is recorded.</p>
              <div className="acts end"><button type="button" className="btn alt" onClick={() => setMeetingFormOpen(false)}>Cancel</button><button className="btn" disabled={meetingBusy}>{meetingBusy ? "Saving…" : "Schedule"}</button></div>
            </form>}
            <div className="meeting-calendar">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => <div className="meeting-weekday" key={day}>{day}</div>)}
              {calendarDates.map((date) => {
                const dateKey = localDateKey(date), inMonth = date.getMonth() === meetingMonth.getMonth();
                return <div className={"meeting-day" + (inMonth ? "" : " outside") + (dateKey === localDateKey(new Date()) ? " today" : "")} key={dateKey}>
                  <span className="meeting-day-number">{date.getDate()}</span>
                  {meetings.filter((meeting) => meeting.date === dateKey).map((meeting) => <button disabled={meetingLocked} className="meeting-event" key={meeting.id + dateKey} onClick={() => openMeeting(meeting)}>
                    <b>{meeting.time}</b> {meeting.title}{meeting.online && <small>Online</small>}
                  </button>)}
                </div>;
              })}
            </div>
            {meetingsLoading && <p className="meeting-empty">Loading calendar…</p>}
            {!meetingsLoading && !meetings.length && <p className="meeting-empty">No meetings scheduled for this month. Schedule a meeting on any date to get started.</p>}
            <div className="tools"><span className="note">Showing {meetings.length ? meetingOffset + 1 : 0}–{meetingOffset + meetings.length} of {meetingTotal} meetings</span><button className="btn alt" disabled={!meetingOffset || meetingPageLoading} onClick={() => loadMeetingPage(monthKey(meetingMonth), Math.max(0, meetingOffset - 100))}>Previous</button><button className="btn alt" disabled={!meetingHasMore || meetingPageLoading} onClick={() => loadMeetingPage(monthKey(meetingMonth), meetingOffset + 100)}>{meetingPageLoading ? "Loading…" : "Next"}</button></div>
          </div>
          </>}
          {meetingSelected && <div className="meeting-workspace">
            <header className="panel meeting-workspace-head">
              <button type="button" className="btn alt meeting-back" disabled={meetingLocked} title={meetingLocked ? "Finish or save the recording first" : undefined} onClick={closeMeeting}>← Calendar</button>
              <div className="meeting-workspace-title">
                <h2>{meetingSelected.title}</h2>
                <p>{fmt(meetingSelected.occurrenceDate)} · {meetingSelected.time} · {meetingSelected.duration} min{activeProject?.name ? ` · ${activeProject.name}` : ""}{meetingSelected.online ? " · Online" : " · In person"}</p>
              </div>
              {(meetingSelected.createdBy === me.id || canManageMeetings) && <button type="button" className="ic dl" disabled={meetingLocked} onClick={() => deleteMeeting(meetingSelected)}>Delete</button>}
            </header>
            {meetingError && <div className="meeting-alert" role="alert"><b>Action needed</b><span>{meetingError}</span></div>}
            {meetingNotice && <div className="meeting-success" role="status">{meetingNotice}</div>}
            {!canEditMeetingContent && <div className="meeting-access-banner"><div><b>View-only meeting cards</b><span>Only Admins and Collaborators can edit meeting cards and notes. Request a one-hour approval from a project admin; you can still change status on tasks assigned to you in Team Tasks.</span></div><button type="button" className="btn" disabled={meetingBusy || meetingEditRequests.some((item) => item.projectId === projectId && item.memberId === me.id && item.status === "pending")} onClick={requestMeetingEditAccess}>{meetingEditRequests.some((item) => item.projectId === projectId && item.memberId === me.id && item.status === "pending") ? "Request pending" : "Request 1-hour edit access"}</button></div>}
            {!["Admin", "Collaborator"].includes(me.role) && meetingEditAccess && meetingEditAccessExpiresAt && <div className="meeting-access-banner active"><div><b>Temporary edit access is active</b><span>Expires {new Date(meetingEditAccessExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</span></div></div>}
            <div className="meeting-workspace-grid">
              <div className="meeting-workspace-main">
                {!!recordingTranscript && <label className="meeting-transcript-review">English transcript (AI-generated; review and correct before sharing)<textarea disabled={!canEditMeetingContent || recordingState !== "idle"} rows="6" value={recordingTranscript} onChange={(event) => {
                  const transcript = event.target.value;
                  setRecordingTranscript(transcript);
                  if (aiNotesRef.current) return;
                  const keyPoints = generateEnglishKeyPoints(transcript, voiceAttendees);
                  const baseNotes = recordingNotesStartRef.current || "";
                  setMeetingDraft(keyPoints ? (baseNotes.trim() ? `${baseNotes.trimEnd()}\n\n` : "") + keyPoints : baseNotes);
                  const suggestions = generateMeetingParticipantCards(transcript, voiceAttendees, selectedMeetingMemberId);
                  setRecordingCards((previous) => suggestions.map((card) => ({ ...card, priority: previous.find((item) => item.memberId === card.memberId)?.priority || "Medium" })));
                  if (suggestions.length) {
                    setParticipantSummaries((previous) => mergeVoiceCards(previous, asSuggested(suggestions)));
                    setSelectedMeetingMemberId(suggestions[0].memberId);
                    setMeetingCardView("selected");
                  }
                }} /></label>}
                <section className="meeting-summary-cards" aria-label="Team member updates and upcoming tasks">
                  <div className="meeting-cards-heading"><h3>Team task cards <small>While recording, a member's card opens and fills when their name is called ("Sami, your update?"). You can also click a member's card while they speak: what is said from then on goes to that card.</small></h3>
                    <div className="meeting-member-controls">
                      <button type="button" className="btn alt" onClick={() => moveMeetingMember(-1)} disabled={!members.some((member) => member.status === "active" && member.role !== "Client")}>‹ Previous</button>
                      <button type="button" className="btn alt" onClick={() => moveMeetingMember(1)} disabled={!members.some((member) => member.status === "active" && member.role !== "Client")}>Next member ›</button>
                      <button type="button" className={"btn " + (meetingCardView === "all" ? "" : "alt")} aria-pressed={meetingCardView === "all"} onClick={() => setMeetingCardView((mode) => mode === "all" ? "selected" : "all")}>{meetingCardView === "all" ? "Show selected" : "Show all members"}</button>
                    </div>
                  </div>
                  <div className="meeting-member-picker" aria-label="Choose a member card">{members.filter((member) => member.status === "active" && member.role !== "Client").map((member, index) => {
                    const hasCard = participantSummaries.some((card) => card.memberId === member.id);
                    return <button type="button" key={member.id} className={"meeting-member-chip" + (selectedMeetingMemberId === member.id ? " selected" : "")} style={{ "--member-accent": MEMBER_CARD_COLORS[index % MEMBER_CARD_COLORS.length] }} aria-pressed={selectedMeetingMemberId === member.id} onClick={() => { selectMeetingMember(member.id); setMeetingCardView("selected"); }}>
                      <span>{member.name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase()}</span><b>{member.name}</b>{hasCard && <small>Notes</small>}
                    </button>;
                  })}</div>
                  <div className={"meeting-summary-grid " + (meetingCardView === "all" ? "all-member-cards" : "single-member-card")}>{participantSummaries.filter((card) => meetingCardView === "all" || card.memberId === selectedMeetingMemberId).map((card) => {
                    const memberIndex = members.filter((member) => member.status === "active" && member.role !== "Client").findIndex((member) => member.id === card.memberId);
                    const recentWork = tickets.filter((ticket) => (ticket.assignees || []).includes(card.memberId)).sort((a, b) => (b.closed || b.date || "").localeCompare(a.closed || a.date || "")).slice(0, 3);
                    return <article className={"meeting-summary-card" + (selectedMeetingMemberId === card.memberId ? " selected-member-card" : "")} key={card.memberId} style={{ "--member-accent": MEMBER_CARD_COLORS[(memberIndex < 0 ? 0 : memberIndex) % MEMBER_CARD_COLORS.length] }} onClick={(event) => {
                      if (meetingCardView === "all" && !event.target.closest("input,textarea,select,button,label")) {
                        setSelectedMeetingMemberId(card.memberId);
                        manualFocusRef.current = card.memberId;
                        setMeetingCardView("selected");
                      }
                    }}>
                      <h4>{card.name}<span>{members.find((member) => member.id === card.memberId)?.role || "Team member"}</span></h4>
                      <div className="meeting-recent-work"><b>Recent task updates</b>{recentWork.length ? recentWork.map((ticket) => <p key={ticket.id}><span>{ticket.title}</span><em>{ticket.status} · {ticket.closed || ticket.date}</em></p>) : <small>No recent ticket updates.</small>}</div>
                      <label>Previous task update (one per line)<textarea disabled={!canEditMeetingContent || (!["Admin", "Collaborator"].includes(me.role) && card.memberId !== me.id)} rows="2" value={(card.points || []).join("\n")} onChange={(event) => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, points: event.target.value.split("\n") } : item))} placeholder="Summarize progress or blockers from the last task" /></label>
                      <label>Task description / context<textarea disabled={!canEditMeetingContent || (!["Admin", "Collaborator"].includes(me.role) && card.memberId !== me.id)} rows="2" value={card.description || ""} onChange={(event) => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, description: event.target.value } : item))} placeholder="Add notes or context for the assigned task" /></label>
                      <label>Priority for upcoming tasks<select disabled={!canEditMeetingContent || (!["Admin", "Collaborator"].includes(me.role) && card.memberId !== me.id)} value={card.priority || "Medium"} onChange={(event) => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, priority: event.target.value } : item))}><option>High</option><option>Medium</option><option>Low</option></select></label>
                      <label>Next tasks (one per line)<textarea disabled={!canEditMeetingContent || (!["Admin", "Collaborator"].includes(me.role) && card.memberId !== me.id)} rows="2" value={(card.tasks || []).join("\n")} onChange={(event) => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, tasks: event.target.value.split("\n") } : item))} placeholder="Write the next action; details and deadline can be managed in Team Tasks" /></label>
                      {!!(card.suggested || []).length && <div className="meeting-suggested">
                        <b>Suggested tasks from the recording <small>Only approved (✓) tasks are created</small></b>
                        {card.suggested.map((line) => <div key={line} className="meeting-suggested-row">
                          <span>{line}</span>
                          {canEditMeetingContent && ["Admin", "Collaborator"].includes(me.role) && <>
                            <button type="button" className="ok" title="Approve: create this task" aria-label={`Approve task: ${line}`} onClick={() => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, tasks: [...(item.tasks || []).filter(Boolean), line], suggested: item.suggested.filter((entry) => entry !== line) } : item))}>✓</button>
                            <button type="button" className="no" title="Dismiss" aria-label={`Dismiss task: ${line}`} onClick={() => setParticipantSummaries((items) => items.map((item) => item.memberId === card.memberId ? { ...item, suggested: item.suggested.filter((entry) => entry !== line), dismissed: [...(item.dismissed || []), line] } : item))}>✕</button>
                          </>}
                        </div>)}
                      </div>}
                    </article>;
                  })}
                    {!selectedMeetingMemberId && <div className="meeting-member-empty"><b>Ready for the next update?</b><span>Click a team member's card above, or start recording and their turn will be selected when their name is recognized.</span></div>}
                  </div>
                </section>
                {meetingNotesOpen && <section className="panel meeting-notes-panel">
                  <label className="meeting-notes-label">Shared meeting notes<textarea disabled={!["Admin", "Collaborator"].includes(me.role)} rows="10" maxLength="20000" value={meetingDraft} onChange={(e) => setMeetingDraft(e.target.value)} placeholder="Capture decisions, action items, and follow-ups here." /></label>
                </section>}
                <div className="meeting-notes-actions">
                    {canEditMeetingContent && <button className="btn" disabled={meetingBusy || recordingState !== "idle"} onClick={saveMeetingNotes}>{meetingBusy ? "Saving…" : "Save notes"}</button>}
                </div>
              </div>
              <aside className="meeting-workspace-side">
                <section className="panel meeting-side-card" aria-label="Meeting details">
                  <h3>Details</h3>
                      {meetingSelected.online && <section className="meeting-room">
                        <div className="meeting-room-toolbar"><div><h3>{meetingSelected.roomProvider === "jitsi" ? "Jitsi conference room" : `${meetingSelected.roomProvider === "google-meet" ? "Google Meet" : meetingSelected.roomProvider === "zoom" ? "Zoom" : "Microsoft Teams"} conference`}</h3>{meetingSelected.roomUrl ? <a href={meetingSelected.roomUrl} target="_blank" rel="noreferrer">{meetingSelected.roomUrl}</a> : <span className="meeting-invite-hint">No shared invite link is saved.</span>}</div>
                          {meetingSelected.roomProvider === "jitsi" ? <button className="btn" onClick={() => { setMeetingNotesOpen(true); setConferenceJoined((joined) => !joined); }}>{conferenceJoined ? "Close room" : "Join in dashboard"}</button> : <a className="btn" href={meetingSelected.roomUrl || conferenceLaunchUrl(meetingSelected.roomProvider)} target="_blank" rel="noreferrer" onClick={() => setMeetingNotesOpen(true)}>{meetingSelected.roomUrl ? "Join meeting" : `Open ${meetingSelected.roomProvider === "google-meet" ? "Google Meet" : meetingSelected.roomProvider === "zoom" ? "Zoom" : "Teams"}`}</a>}
                          {meetingSelected.roomProvider === "jitsi" && <a className="btn alt" href={meetingSelected.roomUrl} target="_blank" rel="noreferrer">Open in new tab</a>}
                        </div>
                        {conferenceJoined && meetingSelected.roomProvider === "jitsi" && <JitsiMeetingEmbed roomUrl={meetingSelected.roomUrl} title={meetingSelected.title} />}
                        <p className="meeting-invite-hint">{meetingSelected.roomProvider === "jitsi" ? "Public Jitsi room: anyone with the link may join, and duration/availability is not guaranteed." : meetingSelected.roomUrl ? "The conference opens in a new tab; meeting duration and recording depend on that provider's account." : "The button opens the conference service, but does not create a shared room or send an invite link. Create the room there and share its join link with invitees."}</p>
                      </section>}
                  {meetingSelected.agenda && <div className="meeting-agenda-read"><b>Agenda</b><p>{meetingSelected.agenda}</p></div>}
                  <div className="meeting-attendee-list"><b>Meeting invitees</b><span>{(meetingSelected.attendees || []).length ? meetingSelected.attendees.map((attendee) => attendee.name).join(", ") : "No invitees selected"}</span></div>
                </section>
                <section className="panel meeting-side-card meeting-recorder" aria-label="Recording">
                  <h3>Recording</h3>
                  <div className="meeting-note-tools">
                    <p className="meeting-invite-hint">Speak in Urdu, English or a mix — notes are written in English while you speak. Call a member by name ("Ali, apne tasks batao" / "Ali, your update") or click their card, and their card fills.</p>
                    {transcriptionInfo?.keyError && me.role === "Admin" && <p className="meeting-transcription-warning">{transcriptionInfo.keyError} Fix it in the hosting settings and redeploy.</p>}
                    {transcriptionInfo?.mode === "device" && !transcriptionInfo.keyError && <p className="meeting-transcription-warning">{me.role === "Admin" ? "Fast cloud transcription is not set up, so this computer transcribes the meeting: slower and less accurate for Urdu. Add GROQ_API_KEY (speech) and ANTHROPIC_API_KEY (notes and cards) in the hosting settings to turn it on." : "Cloud transcription is not set up, so this computer transcribes the meeting (slower). Ask your admin to turn on cloud transcription."}</p>}
                    {transcriptionInfo?.mode === "cloud" && !transcriptionInfo.ai && me.role === "Admin" && <p className="meeting-transcription-warning">AI notes are off: add ANTHROPIC_API_KEY in the hosting settings so Claude writes the notes and member cards.</p>}
                    {recordingState === "idle" && (!recordingNoteId || recordingSaved) && tabAudioSupported && <label className="meeting-tab-audio">
                      <input type="checkbox" checked={recordTabAudio} onChange={(event) => { setRecordTabAudio(event.target.checked); try { localStorage.setItem("rw-tab-audio", event.target.checked ? "1" : "0"); } catch {} }} />
                      <span><b>Record the online meeting's audio</b><small>For Google Meet: choose the Meet tab and turn on "Also share tab audio". Everyone's voice is recorded clearly, even with headphones.</small></span>
                    </label>}
                    {recordingState === "idle" && (!recordingNoteId || recordingSaved) && <button className="btn meeting-record-button" disabled={!["Admin", "Collaborator"].includes(me.role)} onClick={startMeetingRecording}>{hasRecordedVoiceNote ? "Record another clip" : recordTabAudio && tabAudioSupported ? "Start recording (mic + meeting)" : "Start microphone recording"}</button>}
                    {recordingState !== "idle" && recordingState !== "transcribing" && <p className={"meeting-tab-audio-state" + (tabAudioOn ? " on" : "")}>{tabAudioOn ? "Recording your microphone and the meeting tab (everyone's voice)." : "Recording your microphone only."}</p>}
                    {recordingState === "recording" && tabAudioOn && tabSilent && <p className="meeting-transcription-warning" role="alert">No sound is coming from the shared tab. If other members are talking, their voices are not being recorded: finish this clip and start another, choose the Google Meet tab and turn on "Also share tab audio".</p>}
                    {recordingState !== "idle" && transcriptionInfo?.uncleaned && <p className="meeting-transcription-warning">The AI that cleans up the transcript is not answering (usually its free limit is used up), so the newest text is unedited and may contain mistakes.</p>}
                    {recordingState === "recording" && <>
                      <button className="btn alt meeting-record-button" onClick={pauseMeetingRecording}>Pause</button>
                      <button className="btn meeting-record-button recording" onClick={stopMeetingRecording}>Finish & transcribe</button>
                    </>}
                    {recordingState === "paused" && <>
                      <button className="btn meeting-record-button" onClick={resumeMeetingRecording}>Resume recording</button>
                      <button className="btn alt meeting-record-button" onClick={stopMeetingRecording}>Finish & transcribe</button>
                    </>}
                    {recordingState === "transcribing" && <button className="btn meeting-record-button" disabled>Finishing notes…</button>}
                    {recordingState !== "idle" && <p className="meeting-invite-hint">The recording is saved on this computer as it goes. If the internet drops it keeps recording and catches up when the connection is back. Keep this tab open until the notes are ready.</p>}
                    <span className={"meeting-record-status " + recordingState} aria-live="polite">{recordingState === "recording" ? `Recording · ${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")} · ${transcriptionProgress || "Listening…"}` : recordingState === "paused" ? `Recording paused · ${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")} · ${transcriptionProgress}` : recordingState === "transcribing" ? transcriptionProgress || "Finishing the notes…" : "Speak in Urdu, English or a mix. Review the transcript and member cards before saving."}</span>
                  </div>
                  {!!recordingClips.length && <div className="meeting-audio-preview"><span>Recording clips ({recordingClips.length})</span><div>{recordingClips.map((clip, index) => <div key={clip.id}><label>Clip {index + 1}</label>{clip.urls.map((url, part) => <audio key={url} controls preload="metadata" src={url} title={clip.urls.length > 1 ? `Part ${part + 1}` : undefined}>Audio preview unavailable in this browser.</audio>)}</div>)}</div></div>}
                  {!!recordingClips.length && !recordingSaved && recordingState === "idle" && <div className="meeting-record-save"><span>Recording finished. Check the member cards, approve the suggested tasks (✓), then press <b>Save notes</b>. Everything is saved in this meeting's one entry; the audio itself is not uploaded.</span><div><button className="btn alt" disabled={meetingBusy} onClick={cancelRecordingNotes}>Discard recording</button></div></div>}
                  {meetingVoiceError && <div className="meeting-alert meeting-voice-alert" role="alert"><b>Voice note unavailable</b><span>{meetingVoiceError}</span></div>}
                </section>
              </aside>
            </div>
          </div>}
        </section>) : view === "meeting-notes" ? <MeetingNotes projectId={projectId} keyValue={key} members={members} canDelete={admin} canManageContent={!!me && ["Admin", "Collaborator"].includes(me.role)} me={me} onAccessChange={handleMeetingAccessChange} refreshKey={liveVersion} openTarget={meetingTaskTarget} onTargetOpened={() => setMeetingTaskTarget(null)} /> : view === "portal" ? (<section className="panel"><div className="wrap"><table className="tm ticket-cards"><thead><tr><th>ID</th><th>Ticket</th><th>Type</th><th>Raised</th><th>Status</th><th>Completed</th><th className="ra-h">Actions</th></tr></thead><tbody>
          {[...tickets].sort((a, b) => (b.date || "").localeCompare(a.date || "")).map((t) => (<tr key={t.id}>
            <td className="tc-id"><b className={"id " + t.type}>{t.clientRef || t.id}</b></td><td className="tt tc-title">{t.title}</td><td data-label="Type">{t.type === "issue" ? "Issue" : "Feature"}</td><td className="nw" data-label="Raised">{fmt(t.date)}</td>
            <td data-label="Status"><span className={"pill st " + t.status.replace(" ", "")}>{t.status}</span></td><td className="nw" data-label="Completed">{fmt(t.closed)}</td>
            <td className="ra tc-actions"><div className="row-actions">
              {t.status === "Completed"
                ? <button className="ic reopen" title="Not satisfied? Reopen this ticket" onClick={() => reopen(t)}>Reopen</button>
                : <button className="ic" title="Edit" aria-label="Edit" onClick={() => setModal({ ...t })}><Ic d={PEN} /></button>}
              <button className="ic" title="View details, solution and attachments" aria-label="View details" onClick={() => setDetail(t.id)}><Ic d={EYE} /></button>
              <button className="ic dl" title="Delete ticket" aria-label="Delete ticket" onClick={() => deleteOwnTicket(t)}><Ic d={TRASH} /></button></div></td></tr>))}
          {!tickets.length && <tr><td colSpan="7" className="empty">You have not raised any tickets yet. Use the buttons above to raise one.</td></tr>}</tbody></table></div>
          <div className="tools"><span className="note">Showing {tickets.length ? ticketOffset + 1 : 0}–{ticketOffset + tickets.length} of {ticketTotal} tickets</span><button className="btn alt" disabled={ticketOffset === 0 || ticketPageLoading} onClick={() => loadTicketPage(Math.max(0, ticketOffset - 100))}>Previous</button><button className="btn alt" disabled={!ticketHasMore || ticketPageLoading} onClick={() => loadTicketPage(ticketOffset + 100)}>{ticketPageLoading ? "Loading…" : "Next"}</button></div></section>) : view === "account" ? (<section className="acc">
          <div className="panel"><h3>Profile</h3>
            <div className="prof"><span className="av">{me.name.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase()}</span><div><b>{me.name}</b><div className="dd">{me.email}</div><span className={"pill " + roleClass(me.role)}>{me.role}</span>{isPlatformAdmin && <span className="pill rSuperAdmin">Super Admin</span>}</div></div>
            <form onSubmit={(e) => saveAcct(e, false)}><div className="g">
              <label>Full name<input required {...A("name")} /></label><label>Phone number<input type="tel" {...A("phone")} /></label>
              <label>Email<input disabled value={me.email} /></label><label>Role<input disabled value={me.role} /></label></div>
              <div className="acts end"><button className="btn">Save profile</button></div></form></div>
          <div className="panel"><h3>Security</h3>
            {!pwOpen ? <div className="pw-closed"><div><b>Password</b><span>Use a strong password you do not use anywhere else.</span></div><button type="button" className="btn" onClick={() => { setAmsg(""); setAcct({ ...acct, current: "", password: "", confirm: "" }); setPwOpen(true); }}>Change password</button></div>
            : <form className="pw-form" onSubmit={(e) => saveAcct(e, true)}><div className="g">
              {me.hasPw && <label className="full">Current password<PasswordInput required autoComplete="current-password" {...A("current")} /></label>}
              <label>New password<PasswordInput required minLength={8} autoComplete="new-password" {...A("password")} /></label>
              <label>Confirm new password<PasswordInput required minLength={8} autoComplete="new-password" {...A("confirm")} /></label></div>
              <p className="note">8+ characters with at least one letter and one number.</p>
              <div className="acts end"><button type="button" className="btn alt" onClick={() => { setPwOpen(false); setAmsg(""); }}>Cancel</button><button className="btn">Update password</button></div></form>}
            <div className="acts"><button className="btn alt" onClick={async () => { if (confirm("Sign out of all devices?")) { await stopPush(); await api("logoutall", {}, key); clearSession(); location.reload(); } }}>Sign out of all devices</button></div>
            {amsg && <p className="err">{amsg}</p>}</div>
        </section>) : view === "files" ? (<section className={"panel files-page file-drop file-drop-area" + (filesDrop.dragging ? " over" : "")} {...filesDrop.bind}>
          <div className="subtabs" role="tablist">{CATS.map((c, i) => (<button key={c} role="tab" aria-selected={fc === i} className={"tab " + (fc === i ? "on" : "")} onClick={() => setFc(i)}>{c}<em>{files.filter((x) => x.cat === c).length}</em></button>))}</div>
          <div className="files-add">
            <label className={"files-drop" + (filesDrop.dragging ? " over" : "") + (uploading ? " busy" : "")}>
              <input type="file" multiple className="sr-only" accept={ATTACHMENT_ACCEPT} disabled={uploading} onChange={uploadFile} />
              <span className="files-drop-icon"><Ic d={UPLOAD} /></span>
              <span className="files-drop-text"><b>{uploading ? "Uploading…" : <>Click to upload <span>or drag files anywhere on this page</span></>}</b><small>Saved to <strong>{CATS[fc]}</strong></small><small>{ATTACHMENT_HINT}</small></span>
            </label>
            <form className="files-link" onSubmit={(e) => { e.preventDefault(); addLink(); }}>
              <div className="files-link-head"><span className="files-drop-icon small"><Ic d={LINK} /></span><div><b>Add a document link</b><small>Google Drive, Docs, Figma, Notion…</small></div></div>
              <div className="files-link-fields">
                <input type="url" required placeholder="https://…" aria-label="Document link" value={lk.url} onChange={(e) => setLk({ ...lk, url: e.target.value })} />
                <input placeholder="Name (optional)" aria-label="Link name" value={lk.name} onChange={(e) => setLk({ ...lk, name: e.target.value })} />
                <button className="btn">Add link</button>
              </div>
            </form>
          </div>
          {files.some((x) => x.cat === CATS[fc]) ? <div className="wrap files-wrap"><table className="tm files-table"><thead><tr><th>File</th><th>Size</th><th>Uploaded by</th><th>Date</th><th>Ticket</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {files.filter((x) => x.cat === CATS[fc]).map((a) => (<tr key={a.id}><td className="tt files-name">{a.url ? <a className="fl" href={fh(a)} target="_blank" rel="noreferrer"><Ic d={a.url ? LINK : CLIP} /> <span>{a.name}</span></a> : <button type="button" className="fl" onClick={() => openFile(a)}><Ic d={CLIP} /> <span>{a.name}</span></button>}</td><td className="nw" data-label="Size">{a.url ? "Link" : Math.ceil(a.size / 1024) + " KB"}</td><td data-label="Uploaded by">{a.by}</td><td className="nw" data-label="Date">{fmt(a.at)}</td><td className="nw" data-label="Ticket">{a.ticket || "-"}</td>
              <td className="ra files-actions">{a.url ? <a className="ic" href={fh(a)} target="_blank" rel="noreferrer">Open link</a> : <button type="button" className="ic" onClick={() => openFile(a)}>Download</button>}{canDeleteFiles && <button type="button" className="ic dl" aria-label={"Delete " + a.name} onClick={() => confirm("Delete " + a.name + "?") && adm("filedel", { id: a.id })}><Ic d={TRASH} /></button>}</td></tr>))}
            </tbody></table></div> : <div className="files-empty"><span className="files-drop-icon"><Ic d={CLIP} /></span><b>No files in {CATS[fc]} yet</b><span>Upload a file or add a link above. Ticket attachments appear here too.</span></div>}
          <div className="tools"><span className="note">Showing {files.length ? fileOffset + 1 : 0}–{fileOffset + files.length} of {fileTotal} files</span><button className="btn alt" disabled={!fileOffset || fileLoading} onClick={() => loadFilePage(Math.max(0, fileOffset - 100))}>Previous</button><button className="btn alt" disabled={!fileHasMore || fileLoading} onClick={() => loadFilePage(fileOffset + 100)}>{fileLoading ? "Loading…" : "Next"}</button></div>
        </section>) : view === "platform" && isPlatformAdmin ? <PlatformConsole keyValue={key} onCompanyDeleted={() => load(key)} /> : view === "activity" ? <ActivityLog audit={audit} offset={auditOffset} total={auditTotal} hasMore={auditHasMore} loading={auditLoading} onPage={loadAuditPage} /> : view === "chat" ? <TeamChat key={projectId} projectId={projectId} keyValue={key} me={me} members={members} projectName={activeProject?.name || ""} organizationName={activeOrganization?.name || ""} pulseChannels={pulseChannels} lastRead={chatRead} onRead={markChatRead} onOpenTicket={openTicket} /> : view === "team" ? (<>
          {(admin || me.role === "Collaborator") && (<section className="panel"><h3>Invite a member to {activeProject?.name}</h3>
            <p className="note">This invitation is for <b>{activeProject?.name}</b> only. Members can have different roles in other projects.</p>
            <form className="tools" onSubmit={sendInvite}>
              <input required type="email" placeholder="Email address" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{ROLES.filter((r) => admin || !["Admin", "Collaborator"].includes(r)).map((r) => <option key={r}>{r}</option>)}</select>
              <button className="btn">Send invite</button></form>
            {msg && <p className="note">{msg}</p>}
            {invites.map((i) => (<div className="inv" key={i.token}><span>{i.email} <em>({i.role} · {activeProject?.name}, pending)</em></span>
              <button className="ic" onClick={() => navigator.clipboard.writeText(location.origin + "/?invite=" + i.token)}>Copy link</button>
              {admin && <button className="ic dl" onClick={() => adm("remove", { token: i.token })}>Revoke</button>}</div>))}
          </section>)}
          <section className="panel"><div className="wrap"><table className="tm ticket-cards team-cards"><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>
            {members.map((m) => (<tr key={m.id}><td className="tt tc-title">{m.name}</td><td data-label="Email">{m.email}</td><td data-label="Phone">{m.phone || "-"}</td>
              <td data-label="Role"><select disabled={!admin || m.id === me.id} value={m.role} onChange={(e) => adm("role", { id: m.id, role: e.target.value })}>{(ROLES.includes(m.role) ? ROLES : [m.role, ...ROLES]).map((r) => <option key={r}>{r}</option>)}</select></td>
              <td data-label="Status"><span className={"pill " + (m.status === "disabled" ? "Low" : "rDeveloper")}>{m.status === "disabled" ? "Disabled" : "Active"}</span></td>
              <td className="ra tc-wide">{admin && m.id !== me.id && (<>
                <button className="ic" onClick={async () => { const r = await api("adminreset", { id: m.id }, key, projectId); setMsg(r.sent ? "Reset link emailed to " + m.email : (r.emailError || "Email could not be sent.") + " Send this link to " + m.name + ": " + r.link); }}>Reset password</button>
                <button className="ic" onClick={() => adm("status", { id: m.id, disabled: m.status !== "disabled" })}>{m.status === "disabled" ? "Enable" : "Disable"}</button>
                <button className="ic dl" aria-label={"Remove " + m.name} title="Remove from project" onClick={() => confirm("Remove " + m.name + "?") && adm("remove", { id: m.id })}><Ic d={TRASH} /></button></>)}</td></tr>))}
          </tbody></table></div>
          <p className="note">Roles apply only to {activeProject?.name} in {activeOrganization?.name}. <b>Admin</b>: everything. <b>Collaborator</b>: every ticket and meeting note, and can invite people except as Admin or Collaborator; cannot create or delete companies. <b>Developer, Designer (Multimedia), DevOps Developer, UI/UX Designer, Content Writer</b>: see the tickets and tasks assigned to them or raised by them, and update their own work. <b>Client</b>: sees and manages only the tickets they raised.</p></section>
        </>) : (<>
          {view === "all" ? <Dashboard key={projectId} apiGet={(path) => api(path, null, key, projectId)} members={members} projectName={activeProject?.name || ""} onOpenTicket={openTicket} refreshKey={liveVersion} /> : (
          <section className="panel">
            <div className="tools ticket-filters">
              <input placeholder="Search by ID, title, details..." value={q} onChange={(e) => setQ(e.target.value)} />
              <select value={fm} onChange={(e) => setFm(e.target.value)}><option value="">All months</option>{months.map((m) => <option key={m} value={m}>{ml(m)}</option>)}</select>
              <select value={fs} onChange={(e) => setFs(e.target.value)}><option value="">All statuses</option>{STATUS.map((s) => <option key={s}>{s}</option>)}</select>
              <select value={fp} onChange={(e) => setFp(e.target.value)}><option value="">All priorities</option>{PRIO.map((s) => <option key={s}>{s}</option>)}</select>
              <select value={fa} onChange={(e) => setFa(e.target.value)}><option value="">All assignees</option><option value="none">Unassigned</option>{members.filter((x) => x.role !== "Client").map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
              <button type="button" className="btn alt export-btn" disabled={!rows.length} title={`Download the ${rows.length} ticket(s) shown below as an Excel CSV`} onClick={exportCsv}>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>Export CSV</button>
            </div>
            <p className="note">Showing {tickets.length ? ticketOffset + 1 : 0}–{ticketOffset + tickets.length} of {ticketTotal} tickets. Search and filters apply to this page.{TEAM_ROLES.includes(me.role) && " You see only the tickets assigned to you or raised by you."}</p>
            <div className="wrap"><table className="ticket-cards">
              <thead><tr><th>ID</th><th>Ticket</th><th>Raised</th><th>Priority</th><th>Assignee</th><th>Release</th><th>Status</th><th>Completed</th><th className="ra-h">Actions</th></tr></thead>
              <tbody>
                {rows.map((t) => (<tr key={t.id}>
                    <td className="tc-id"><b className={"id " + t.type}>{t.id}</b></td>
                    <td className="tc-title"><div className="tt">{t.title}</div>{t.docutect && <div className="dt-tags"><span className="dt-badge" title={t.docutect.email ? `Raised in DocuTect by ${t.docutect.user || t.docutect.email} (${t.docutect.email})` : "Raised in DocuTect"}>DocuTect{t.docutect.org ? " · " + t.docutect.org : ""}</span>{t.docutect.label && <span className="dt-label">{t.docutect.label}</span>}{t.docutect.blocking && <span className="dt-label block">Blocking</span>}</div>}</td>
                    <td className="nw" data-label="Raised">{fmt(t.date)}<div className="dd">{t.by}</div></td>
                    <td data-label="Priority">{t.by === "Client" ? <select className={"psel " + (t.priority || "none")} disabled={!canEditTicket(t)} value={t.priority || ""} onChange={(e) => patch(t.id, { priority: e.target.value })}><option value="">Set priority</option>{PRIO.map((x) => <option key={x}>{x}</option>)}</select> : <span className={"pill " + t.priority}>{t.priority}</span>}</td>
                    <td data-label="Assignee"><Assign t={t} members={members.filter((x) => x.role !== "Client")} can={manager} onChange={(v) => patch(t.id, { assignees: v })} /></td>
                    <td className="nw" data-label="Release">{t.version || "-"}<div className="dd">{fmt(t.deployed)}</div></td>
                    <td data-label="Status"><select className={"st " + t.status.replace(" ", "")} disabled={!canEditTicket(t)} title={canEditTicket(t) ? undefined : "Only the assignee, an admin or a collaborator can change this"} value={t.status} onChange={(e) => setStatus(t, e.target.value)}>{STATUS.map((s) => <option key={s}>{s}</option>)}</select></td>
                    <td className="nw" data-label="Completed">{fmt(t.closed)}{t.deadline && <div className="dd">Due {fmt(t.deadline)}</div>}</td>
                    <td className="ra tc-actions"><div className="row-actions">
                      <button className="ic" title="View details and attachments" aria-label="View details" onClick={() => setDetail(t.id)}><Ic d={EYE} /></button>
                      <button className={"ic" + (canEditTicket(t) ? "" : " ghost-slot")} title="Edit" aria-label="Edit" disabled={!canEditTicket(t)} aria-hidden={!canEditTicket(t)} tabIndex={canEditTicket(t) ? 0 : -1} onClick={() => setModal({ ...t })}><Ic d={PEN} /></button>
                      <button className="ic dl" disabled={!canDel(t)} title={canDel(t) ? "Delete" : "Only admins and collaborators can delete tickets"} aria-label="Delete" onClick={() => del(t)}><Ic d={TRASH} /></button>
                    </div></td></tr>))}
                {!rows.length && <tr><td colSpan="9" className="empty">No tickets found.</td></tr>}
              </tbody>
            </table></div>
            <div className="tools">
              <button className="btn alt" disabled={ticketOffset === 0 || ticketPageLoading} onClick={() => loadTicketPage(Math.max(0, ticketOffset - 100))}>Previous</button>
              <button className="btn alt" disabled={!ticketHasMore || ticketPageLoading} onClick={() => loadTicketPage(ticketOffset + 100)}>{ticketPageLoading ? "Loading…" : "Next"}</button>
            </div>
          </section>)}
        </>)}
      </main>

      {modal && (<div className="ov" onClick={() => setModal(null)}><form className={"modal ticket-drop" + (ticketDrop.dragging ? " drop-over" : "")} onClick={(e) => e.stopPropagation()} onSubmit={save} {...ticketDrop.bind}>
        <h2>{modal.id ? "Edit " + modal.id : "New " + (modal.type === "issue" ? "Issue" : "Feature")}</h2>
        <div className="g">
          <label className="full">Title<input required {...f("title")} /></label>
          {!client && (<>
          <label>Priority<select {...f("priority")}>{modal.by === "Client" && <option value="">Not set</option>}{PRIO.map((s) => <option key={s}>{s}</option>)}</select></label>
          <label>Status<select {...f("status")}>{STATUS.map((s) => <option key={s}>{s}</option>)}</select></label>
          <label>Raised by<select disabled={!manager && !!modal.id} {...f("by")}><option>Team</option><option>Client</option></select></label>
          <label>Assignees<Assign t={modal} members={members.filter((x) => x.role !== "Client")} can={manager || !modal.id} onChange={(v) => setModal({ ...modal, assignees: v })} /></label>
          <label>Raised / requested on<input type="date" {...f("date")} /></label>
          <label>Version<input placeholder="1.0.1" {...f("version")} /></label>
          <label>Deployed on<input type="date" {...f("deployed")} /></label>
          <label>Deadline<input type="date" {...f("deadline")} /></label>
          <label>Client (notified when closed)<select disabled={!manager && !!modal.id} {...f("createdBy")}><option value="">None</option>{members.filter((x) => x.role === "Client").map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
          </>)}
          {client && <p className="note full">The date is added automatically.</p>}
          <label className="full">{client ? "Description" : "Description / fix details"}<textarea rows="4" maxLength={DESCRIPTION_CHAR_LIMIT} aria-invalid={wordCount(modal.details) > DESCRIPTION_WORD_LIMIT} {...f("details")} />
            <small className={"word-count" + (wordCount(modal.details) > DESCRIPTION_WORD_LIMIT ? " over" : "")} aria-live="polite">{wordCount(modal.details)} / {DESCRIPTION_WORD_LIMIT} words{wordCount(modal.details) > DESCRIPTION_WORD_LIMIT ? " — please shorten the description" : ""}</small></label>
          {!client && <label className="full">Resolution / solution (shown to the client)<textarea rows="3" {...f("resolution")} /></label>}
          <div className={"full ab file-drop" + (ticketDrop.dragging ? " over" : "")}><b>Attachments</b>
            <div className="tools up"><select value={modal._cat || CATS[CATS.length - 1]} onChange={(e) => setModal({ ...modal, _cat: e.target.value })}>{CATS.map((c) => <option key={c}>{c}</option>)}</select>
              <input type="file" multiple accept={ATTACHMENT_ACCEPT} onChange={(e) => {
                const picked = [...e.target.files];
                const problems = picked.map(attachmentError).filter(Boolean);
                e.target.value = "";
                if (problems.length) return alert(problems.join("\n"));
                setModal({ ...modal, _files: [...(modal._files || []), ...picked] });
              }} /></div>
            {!!modal._files?.length && <ul className="drop-list">{modal._files.map((file, i) => <li key={i}><span>{file.name}</span><button type="button" aria-label={"Remove " + file.name} onClick={() => setModal({ ...modal, _files: modal._files.filter((_, j) => j !== i) })}>×</button></li>)}</ul>}
            <p className="note">Drag files anywhere on this form, or pick them above. {ATTACHMENT_HINT}</p>
            <div className="tools up"><input placeholder="Or paste a link (Google Drive, Docs...)" value={modal._url || ""} onChange={(e) => setModal({ ...modal, _url: e.target.value })} />
              <input placeholder="Link name (optional)" value={modal._uname || ""} onChange={(e) => setModal({ ...modal, _uname: e.target.value })} /></div></div>
        </div>
        <div className="acts end"><button type="button" className="btn alt" onClick={() => setModal(null)}>Cancel</button><button className="btn" disabled={!!descriptionError(modal.details)}>Save ticket</button></div>
      </form></div>)}

      {projectModal && (<div className="ov" onClick={() => setProjectModal(false)}><form className="modal project-modal" onClick={(e) => e.stopPropagation()} onSubmit={createProject}>
        <h2>Add a project</h2>
        <p className="note">Each company can have multiple isolated projects. Project members, notes, tasks, files, and meetings stay scoped to their project.</p>
        <label>Company, department or sub-company<select required value={projectOrganizationId} onChange={(event) => setProjectOrganizationId(event.target.value)}>{orderedOrganizations.filter((item) => item.canCreateProject || item.id === projectOrganizationId).map((organization) => <option key={organization.id} value={organization.id}>{orgLabel(organization)}</option>)}</select></label>
        <label>Project name<input autoFocus required maxLength={60} value={projectName} onChange={(e) => setProjectName(e.target.value)} placeholder="e.g. DocuTect" /></label>
        <div className="acts end"><button type="button" className="btn alt" onClick={() => setProjectModal(false)}>Cancel</button><button className="btn">Create project</button></div>
      </form></div>)}
      {organizationModal && (<div className="ov" onClick={() => setOrganizationModal(false)}><form className="modal project-modal" onClick={(e) => e.stopPropagation()} onSubmit={createOrganization}>
        <h2>Add to {activeTenant?.name}</h2>
        <p className="note">Organize {activeTenant?.name} into departments or sub-companies. Each one gets its own projects; {activeTenant?.name}'s admins can manage all of them.</p>
        <div className="org-kind" role="radiogroup" aria-label="Type">
          {[["department", "Department", "A team inside the company, e.g. Marketing, Development, HR"], ["subsidiary", "Sub-company", "A separate business owned by the company, e.g. a branch or brand"]].map(([value, label, hint]) =>
            <label key={value} className={organizationKind === value ? "on" : ""}><input type="radio" name="org-kind" value={value} checked={organizationKind === value} onChange={() => setOrganizationKind(value)} /><b>{label}</b><small>{hint}</small></label>)}
        </div>
        <label>{organizationKind === "subsidiary" ? "Sub-company name" : "Department name"}<input autoFocus required maxLength={80} value={organizationName} onChange={(event) => setOrganizationName(event.target.value)} placeholder={organizationKind === "subsidiary" ? "e.g. Solexes Dubai" : "e.g. Mobile Development"} /></label>
        <div className="acts end"><button type="button" className="btn alt" onClick={() => setOrganizationModal(false)}>Cancel</button><button className="btn">Create {organizationKind === "subsidiary" ? "sub-company" : "department"}</button></div>
      </form></div>)}
      {removal && (<div className="ov" onClick={() => !removal.busy && setRemoval(null)}><form className="modal pc-remove" onClick={(e) => e.stopPropagation()} onSubmit={confirmRemoval} aria-label={`Delete ${removal.name}`}>
        <h2>Delete {removal.kind === "project" ? "project" : removal.kind === "unit" ? "" : "company"} {removal.name}?</h2>
        {!removal.summary && removal.busy && <p className="note">Checking what this holds…</p>}
        {removal.summary && <>
          <p className="pc-remove-warn">{removal.lastOne ? "This is the only project you can open, so it cannot be deleted. Create or join another project first." : "This permanently deletes it and everything in it. It cannot be undone."}</p>
          <ul className="pc-remove-list">
            {removal.kind !== "project" && <li>{removal.summary.projects.length === 1 ? "1 project" : `${removal.summary.projects.length} projects`}{removal.summary.projects.length ? `: ${removal.summary.projects.join(", ")}` : ""}</li>}
            {!!removal.summary.units.length && <li>{removal.summary.units.length === 1 ? "1 department or sub-company" : `${removal.summary.units.length} departments or sub-companies`}: {removal.summary.units.join(", ")}</li>}
            <li>{[["ticket", removal.summary.tickets], ["file", removal.summary.files], ["meeting", removal.summary.meetings], ["meeting note", removal.summary.notes]].map(([word, n]) => `${n} ${word}${n === 1 ? "" : "s"}`).join(", ")}, and all team chat</li>
            <li>{removal.summary.peopleRemoved === 1 ? "1 account that belongs" : `${removal.summary.peopleRemoved} accounts that belong`} only here{removal.summary.peopleKept ? ` (${removal.summary.peopleKept} who also work elsewhere keep their account${removal.summary.peopleKept === 1 ? "" : "s"})` : ""}</li>
          </ul>
          {!removal.lastOne && <label><span>Type <b>{removal.name}</b> to confirm</span><input autoFocus value={removal.typed} onChange={(e) => setRemoval((current) => ({ ...current, typed: e.target.value }))} autoComplete="off" spellCheck={false} /></label>}
        </>}
        {removal.error && <div className="meeting-alert" role="alert">{removal.error}</div>}
        <div className="acts end">
          <button type="button" className="btn alt" disabled={removal.busy && !!removal.summary} onClick={() => setRemoval(null)}>Cancel</button>
          {!removal.lastOne && <button className="btn pc-delete-confirm" disabled={!removal.summary || removal.busy || removal.typed.trim() !== removal.name}>{removal.busy && removal.summary ? "Deleting…" : "Delete"}</button>}
        </div>
      </form></div>)}
      {moveTarget !== null && (<div className="ov" onClick={() => setMoveTarget(null)}><form className="modal project-modal" onClick={(e) => e.stopPropagation()} onSubmit={moveProject}>
        <h2>Move {activeProject?.name}</h2>
        <p className="note">Now in <b>{activeOrganization ? orgLabel(activeOrganization) : "—"}</b>. Its tickets, files, meetings, notes and team move with it; only where it is listed changes.</p>
        <label>Move to<select required value={moveTarget} onChange={(event) => setMoveTarget(event.target.value)}>
          {moveDestinations.filter((item) => item.id !== activeOrganization?.id).map((organization) => <option key={organization.id} value={organization.id}>{organization.parentId ? `${orgLabel(organization)} · ${KIND_LABEL[organization.kind] || "Unit"}` : `${organization.name} (directly under the company)`}</option>)}
        </select></label>
        <div className="acts end"><button type="button" className="btn alt" onClick={() => setMoveTarget(null)}>Cancel</button><button className="btn" disabled={!moveTarget}>Move project</button></div>
      </form></div>)}

      {dt && (<div className="ov" onClick={() => { setDetail(null); setCustomerReply(""); }}><div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2><b className={"id " + dt.type}>{client ? dt.clientRef || dt.id : dt.id}</b> {dt.title}{!client && dt.clientRef && <small className="muted"> (client's {dt.clientRef})</small>}</h2>
        <div className="meta">{!client && <span className={"pill " + dt.priority}>{dt.priority}</span>}<span className={"pill st " + dt.status.replace(" ", "")}>{dt.status}</span>
          <span>Raised {fmt(dt.date)} by {dt.by}</span>{!client && <span>Assignees: {anames(dt.assignees)}</span>}{dt.deadline && <span>Deadline: {fmt(dt.deadline)}</span>}{dt.owner && !client && <span>Worked by: {dt.owner}</span>}</div>
        <h4>Description</h4><p className="desc">{dt.details || "No description."}</p>
        {dt.resolution && <><h4>Resolution</h4><p className="desc">{dt.resolution}</p></>}
        {!client && dt.docutect && <section className="dt-panel" aria-label="DocuTect customer">
          <h4>DocuTect customer</h4>
          <p className="dt-who"><b>{dt.docutect.org || "Organization"}</b>{dt.docutect.user && <> · {dt.docutect.user}</>}{dt.docutect.email && <> · <a href={"mailto:" + dt.docutect.email}>{dt.docutect.email}</a></>}</p>
          <div className="dt-tags">{dt.docutect.label && <span className="dt-label">{dt.docutect.label}</span>}{dt.docutect.blocking && <span className="dt-label block">Blocking</span>}{dt.docutect.priority && <span className="dt-label">DocuTect priority: {dt.docutect.priority}</span>}{dt.docutect.status && <span className="dt-label">DocuTect status: {dt.docutect.status.replace("_", " ")}</span>}</div>
          {dt.docutect.adminNotes && <p className="dd">DocuTect internal note: {dt.docutect.adminNotes}</p>}
          <h4>Conversation with the customer</h4>
          <div className="dt-thread">
            {(dt.notes || []).filter((n) => n.role).map((n) => <div key={n.id} className={"dt-msg " + n.role}><small>{n.by} · {n.time ? new Date(n.time).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : fmt(n.at)}</small><p>{n.text}</p></div>)}
            {!(dt.notes || []).some((n) => n.role) && <small className="muted">No messages yet.</small>}
          </div>
          {canEditTicket(dt) && <div className="dt-reply">
            <textarea rows="3" maxLength={5000} value={customerReply} onChange={(e) => setCustomerReply(e.target.value)} placeholder="Reply to the customer. It appears in their DocuTect ticket and they are emailed." aria-label="Reply to the customer" />
            <button type="button" className="btn" disabled={customerReplyBusy || !customerReply.trim()} onClick={sendCustomerReply}>{customerReplyBusy ? "Sending…" : "Reply to customer"}</button>
          </div>}
        </section>}
        {(dt.notes || []).some((n) => client || !dt.docutect || !n.role) && <><h4>History</h4>{dt.notes.filter((n) => client || !dt.docutect || !n.role).map((n, i) => <p key={n.id || i} className="dd">{fmt(n.at)} - {n.by}: {n.text}</p>)}</>}
        <h4>Attachments</h4>
        {files.filter((x) => x.ticket === dt.id).map((a) => (<div className="att" key={a.id}>{a.url ? <a href={fh(a)} target="_blank" rel="noreferrer"><Ic d={CLIP} /> {a.name}</a> : <button type="button" className="att-link" onClick={() => openFile(a)}><Ic d={CLIP} /> {a.name}</button>}<small>{a.cat}{a.url ? ", link" : ""}</small></div>))}
        {!files.some((x) => x.ticket === dt.id) && <small>No attachments</small>}
        <div className="acts end">{client && dt.status === "Completed" && <button className="btn" onClick={() => reopen(dt)}>Not satisfied? Reopen</button>}<button className="btn alt" onClick={() => { setDetail(null); setCustomerReply(""); }}>Close</button></div>
      </div></div>)}
    </div>
  );
}
