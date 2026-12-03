"use client";

import { useRef, useState } from "react";

const AVATAR_COLORS = ["#4f46e5", "#0f9f8f", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#65a30d"];
const avatarColor = (id) => AVATAR_COLORS[[...String(id || "")].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % AVATAR_COLORS.length];
const initials = (name) => String(name || "?").split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();

// The "@word" being typed just before the caret, if any: { start, query }.
const mentionAt = (text, caret) => {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || (at > 0 && !/\s|[(\[{"']/.test(before[at - 1]))) return null;
  const query = before.slice(at + 1);
  if (query.length > 40 || /\n/.test(query) || /\s\s/.test(query)) return null;
  return { start: at, query };
};

/**
 * An input or textarea where typing "@" lists teammates; picking one writes "@Full Name ".
 * `people`: [{ id, name, role }]. Other props go to the field. `onKeyDown` runs only when the list is closed,
 * so Enter picks a person instead of sending.
 */
export default function MentionField({ as = "input", value, onChange, people = [], onKeyDown, className = "", ...rest }) {
  const ref = useRef(null);
  const [match, setMatch] = useState(null);
  const [active, setActive] = useState(0);
  const options = match ? people.filter((person) => {
    const name = String(person.name || "").toLowerCase(), query = match.query.toLowerCase().trim();
    return !query || name.startsWith(query) || name.split(/\s+/).some((part) => part.startsWith(query));
  }).slice(0, 6) : [];
  const open = !!match && options.length > 0;

  const look = (field) => { setMatch(mentionAt(field.value, field.selectionStart ?? field.value.length)); setActive(0); };
  const pick = (person) => {
    const field = ref.current;
    if (!field || !match) return;
    const caret = field.selectionStart ?? value.length;
    const next = value.slice(0, match.start) + "@" + person.name + " " + value.slice(caret);
    const position = match.start + person.name.length + 2;
    onChange({ target: { value: next } });
    setMatch(null);
    requestAnimationFrame(() => { field.focus(); field.setSelectionRange(position, position); });
  };
  const keyDown = (event) => {
    if (open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); pick(options[active]); return; }
      if (event.key === "Escape") { event.preventDefault(); setMatch(null); return; }
    }
    onKeyDown?.(event);
  };
  const Field = as;
  return <span className={"mention-field " + className}>
    <Field ref={ref} value={value} {...rest}
      onChange={(event) => { onChange(event); look(event.target); }}
      onKeyDown={keyDown}
      onClick={(event) => look(event.target)}
      onBlur={() => setTimeout(() => setMatch(null), 150)}
      aria-autocomplete="list" aria-expanded={open} />
    {open && <ul className="mention-list" role="listbox" aria-label="Mention a teammate">
      {options.map((person, index) => <li key={person.id} role="option" aria-selected={index === active}>
        <button type="button" className={index === active ? "on" : ""} onMouseDown={(event) => { event.preventDefault(); pick(person); }} onMouseEnter={() => setActive(index)}>
          <i style={{ "--av": avatarColor(person.id) }}>{initials(person.name)}</i>
          <b>{person.name}</b>
          {person.role && <small>{person.role}</small>}
        </button>
      </li>)}
    </ul>}
  </span>;
}

// Text with each "@Full Name" of a teammate shown highlighted.
export function MentionText({ text, people = [] }) {
  const value = String(text || "");
  const names = people.map((person) => String(person.name || "")).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!value.includes("@") || !names.length) return value;
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`@(${escaped.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  const parts = [];
  let last = 0;
  for (const found of value.matchAll(pattern)) {
    if (found.index > last) parts.push(value.slice(last, found.index));
    parts.push(<b key={found.index} className="mention">{found[0]}</b>);
    last = found.index + found[0].length;
  }
  parts.push(value.slice(last));
  return parts;
}
