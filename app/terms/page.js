import { LEGAL, LegalPage } from "../legal";

export const metadata = { title: `Terms of Service | ${LEGAL.app}` };

export default function Terms() {
  const mail = <a href={`mailto:${LEGAL.contact}`}>{LEGAL.contact}</a>;
  return <LegalPage title="Terms of Service">
    <p>These terms apply to your use of {LEGAL.app}, operated by {LEGAL.operator}. By using {LEGAL.app} you agree to them.</p>

    <h2>Your account</h2>
    <p>Keep your password safe and do not share your account. You are responsible for what is done with it. Admins of a company or project decide who has access and what role they have.</p>

    <h2>Your content</h2>
    <p>You and your organisation own the content you put into {LEGAL.app}. You give us permission to store and process it only to provide the service. Do not upload content that is illegal, harmful or that you do not have the right to share.</p>

    <h2>Google Calendar</h2>
    <p>If you connect a Google account, {LEGAL.app} creates, updates and cancels the meetings you schedule on that calendar, as described in the <a href="/privacy">Privacy Policy</a>. You can disconnect at any time.</p>

    <h2>Acceptable use</h2>
    <p>Do not try to break, overload or get around the security of {LEGAL.app}, or access data you are not allowed to see.</p>

    <h2>Availability</h2>
    <p>We work to keep {LEGAL.app} running and your data safe, but the service is provided &quot;as is&quot;, without guarantees that it will always be available or error-free. Keep your own copies of important files.</p>

    <h2>Changes and ending</h2>
    <p>We may change these terms or the service; the date above shows the latest version. Access can be removed for accounts that break these terms.</p>

    <h2>Contact</h2>
    <p>Questions: {mail}.</p>
  </LegalPage>;
}
