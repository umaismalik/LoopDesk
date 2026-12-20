// Shared layout and contact details for the public Privacy Policy and Terms pages
// (Google asks for both before an app that uses Google Calendar can be published).
export const LEGAL = {
  app: "LoopDesk",
  operator: "LoopDesk",
  contact: "admin.solexes@gmail.com",
  updated: "20 December 2026",
};

export function LegalPage({ title, children }) {
  return <main style={{ maxWidth: 780, margin: "0 auto", padding: "48px 22px 80px", lineHeight: 1.65, color: "var(--ink, #0f172a)" }}>
    <a href="/" style={{ display: "inline-flex", alignItems: "center", gap: 10, textDecoration: "none", color: "inherit", fontWeight: 800, fontSize: 18 }}>
      <img src="/loopdesk-mark.svg" alt="" width="32" height="32" />{LEGAL.app}
    </a>
    <h1 style={{ margin: "28px 0 4px", fontSize: 32 }}>{title}</h1>
    <p style={{ margin: 0, color: "var(--mut, #64748b)", fontSize: 14 }}>Last updated: {LEGAL.updated}</p>
    <div className="legal-body" style={{ marginTop: 24, display: "grid", gap: 6 }}>{children}</div>
    <p style={{ marginTop: 40, fontSize: 14, color: "var(--mut, #64748b)" }}>
      <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a> · <a href="/">Open {LEGAL.app}</a>
    </p>
  </main>;
}
