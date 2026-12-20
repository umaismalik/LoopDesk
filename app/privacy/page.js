import { LEGAL, LegalPage } from "../legal";

export const metadata = { title: `Privacy Policy | ${LEGAL.app}` };

export default function Privacy() {
  const mail = <a href={`mailto:${LEGAL.contact}`}>{LEGAL.contact}</a>;
  return <LegalPage title="Privacy Policy">
    <p>{LEGAL.app} is a team and project management workspace (tickets, files, team chat, meetings and team tasks), operated by {LEGAL.operator}. This policy explains what information {LEGAL.app} collects, how it is used and the choices you have.</p>

    <h2>Information we collect</h2>
    <ul>
      <li><b>Account details:</b> your name, email address, phone number (if you add one), role and the projects you belong to. Passwords are stored only as secure hashes.</li>
      <li><b>Workspace content:</b> what you and your team put into {LEGAL.app}: tickets, comments, files, chat messages, meetings, meeting notes, transcripts, recordings and tasks.</li>
      <li><b>Technical data:</b> sign-in sessions, an activity log of changes in a project, and (if you turn them on) browser push notification subscriptions.</li>
    </ul>

    <h2>Google user data</h2>
    <p>A project admin can connect a Google account so that {LEGAL.app} can put team meetings on Google Calendar and create Google Meet links. When you connect, {LEGAL.app} asks for:</p>
    <ul>
      <li><b>Your email address</b> (openid, userinfo.email), to show which Google account is connected.</li>
      <li><b>Google Calendar events</b> (calendar.events), to create, update and cancel the meetings you schedule in {LEGAL.app}, with their invitees and Google Meet link, on that account&apos;s calendar.</li>
    </ul>
    <p>{LEGAL.app} does not read, store or analyse your other calendar events. It stores only the connected account&apos;s email address, an encrypted access token and the IDs of the events it created, so it can update or cancel them later.</p>
    <p>{LEGAL.app}&apos;s use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements. Google user data is used only to provide the calendar features described above. It is not sold, not used for advertising, not used to train AI models, and not shared with anyone except as needed to provide these features or as required by law.</p>
    <p>You can disconnect Google Calendar in {LEGAL.app} at any time, and you can remove {LEGAL.app}&apos;s access from your Google account at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>. Disconnecting in {LEGAL.app} deletes the stored token; removing access from your Google account makes it stop working at once.</p>

    <h2>How we use information</h2>
    <ul>
      <li>To run the workspace: show your team&apos;s work, send meeting invitations, task assignments, reminders and notifications by email and push.</li>
      <li>To keep accounts and data secure, and to fix problems.</li>
    </ul>
    <p>We do not sell personal information and do not use it for advertising.</p>

    <h2>Service providers</h2>
    <p>{LEGAL.app} uses trusted providers to run: Vercel (hosting), Supabase (database and file storage), an email provider to send emails, and Google APIs for calendar features when connected. Meeting audio may be sent to a speech-to-text service to create a transcript when your team uses that feature. These providers process data only to provide their service to us.</p>

    <h2>Who can see your data</h2>
    <p>Content in a project is visible to the members of that project according to their role. Team members see the tasks assigned to them; Admins and Collaborators manage the project.</p>

    <h2>Keeping and deleting data</h2>
    <p>Data is kept while your workspace uses {LEGAL.app}. Admins can delete projects, with their tickets, files, meetings and tasks. To delete your account or ask for a copy of your data, contact {mail}.</p>

    <h2>Security</h2>
    <p>Connections use HTTPS, passwords are hashed, Google tokens are encrypted, and files are served through short-lived private links.</p>

    <h2>Changes and contact</h2>
    <p>We may update this policy; the date above shows the latest version. Questions: {mail}.</p>
  </LegalPage>;
}
