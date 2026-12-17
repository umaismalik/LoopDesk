import "./globals.css";
import "./workspace.css";
import "./chat-bubbles.css";
import "./refinements.css";
import "./dark-auto.css";
import "./dark.css";
import "./sidebar-glass.css";
import "./top-tools.css";

// Sets the saved theme (or the device setting) before the page paints, so it never flashes the wrong one.
const THEME_SCRIPT = `try{var t=localStorage.getItem("rw-theme");if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t;}catch(e){}`;

export const metadata = {
  applicationName: "LoopDesk",
  title: "LoopDesk | Team & Project Management",
  description: "One workspace for organizations, projects, teams, meetings, and client requests.",
  icons: { icon: "/loopdesk-mark.svg", apple: "/icon-192.png" },
  // Installable app: on iPhone, notifications work once LoopDesk is added to the Home Screen.
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "LoopDesk", statusBarStyle: "black-translucent" },
};
export const viewport = { width: "device-width", initialScale: 1, themeColor: "#0f1530" };
export default function RootLayout({ children }) {
  return (<html lang="en" suppressHydrationWarning>
    <head>
      <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      {/* Plus Jakarta Sans is loaded by the browser from Google Fonts, so the build never has to download it.
          If it cannot load, the page falls back to Segoe UI / system fonts without breaking layout. */}
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" />
    </head>
    <body>{children}</body>
  </html>);
}
