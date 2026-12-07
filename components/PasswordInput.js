"use client";

import { useState } from "react";

const EYE = "M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12zM12 15a3 3 0 100-6 3 3 0 000 6z";
const EYE_OFF = "M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19M14.12 14.12a3 3 0 11-4.24-4.24M1 1l22 22";

/** The eye that shows or hides a password. */
export function EyeIcon({ open }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={open ? EYE_OFF : EYE} /></svg>;
}

/** A password field with an eye button to show or hide what was typed. Takes the same props as <input>. */
export default function PasswordInput(props) {
  const [shown, setShown] = useState(false);
  return <span className="pw-field">
    <input {...props} type={shown ? "text" : "password"} />
    <button type="button" className="pw-eye" onClick={() => setShown((value) => !value)} aria-label={shown ? "Hide password" : "Show password"} title={shown ? "Hide password" : "Show password"} aria-pressed={shown}><EyeIcon open={shown} /></button>
  </span>;
}
