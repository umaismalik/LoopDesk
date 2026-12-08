"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

// Pick one or more team members (same look as the ticket "Assignees" picker): a button with the chosen
// names that opens a list of checkboxes.
export default function MemberPicker({ value = [], members = [], onChange, disabled = false, emptyLabel = "Unassigned", label = "Choose team members" }) {
  const [open, setOpen] = useState(null);
  const chosen = value.filter(Boolean);
  const names = chosen.map((id) => members.find((member) => member.id === id)?.name.split(" ")[0]).filter(Boolean);
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event) => { if (event.key === "Escape") setOpen(null); };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [open]);
  const toggle = (id) => onChange(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id]);
  return <div className="ms mn-picker">
    <button type="button" className="msb" disabled={disabled} aria-label={label} aria-expanded={!!open} onClick={(event) => {
      if (open) return setOpen(null);
      const rect = event.currentTarget.getBoundingClientRect();
      setOpen({ x: Math.max(8, Math.min(rect.left, window.innerWidth - 250)), y: Math.min(rect.bottom + 4, window.innerHeight - 280) });
    }}>{names.length ? names.join(", ") : emptyLabel} &#9662;</button>
    {open && typeof document !== "undefined" && createPortal(<>
      <div className="msv" onMouseDown={() => setOpen(null)} />
      <div className="msp" style={{ left: open.x, top: open.y }} onMouseDown={(event) => event.stopPropagation()} role="group" aria-label={label}>
        {members.map((member) => <label key={member.id} className="mo"><input type="checkbox" checked={chosen.includes(member.id)} onChange={() => toggle(member.id)} />{member.name} <em>{member.role}</em></label>)}
        {!members.length && <small>No team members yet</small>}
      </div>
    </>, document.body)}
  </div>;
}
