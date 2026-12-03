// Laptop and phone notifications (Web Push). They arrive even when LoopDesk is not open: the browser's
// service worker (public/sw.js) shows them. Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY on the server;
// without them nothing is sent and the app hides the "turn on" button.
import webpush from "web-push";
import { loadPushSubscriptions, removePushSubscriptions } from "./store";

// Settings pasted into a dashboard often carry quotes or spaces; a subject must be a mailto: or https: URL.
const setting = (name) => String(process.env[name] || "").trim().replace(/^["']|["']$/g, "").trim();
export const pushPublicKey = () => setting("VAPID_PUBLIC_KEY");
const pushPrivateKey = () => setting("VAPID_PRIVATE_KEY");
const pushSubject = () => {
  const value = setting("VAPID_SUBJECT");
  if (/^(mailto:|https:\/\/)/i.test(value)) return value;
  if (/^[^\s@]+@[^\s@]+$/.test(value)) return "mailto:" + value;
  return "mailto:notifications@loopdesk.app";
};
const pushConfigured = () => !!(pushPublicKey() && pushPrivateKey());
let configuredWith = "";
function setup() {
  const publicKey = pushPublicKey(), privateKey = pushPrivateKey();
  if (configuredWith === publicKey + privateKey) return;
  webpush.setVapidDetails(pushSubject(), publicKey, privateKey);
  configuredWith = publicKey + privateKey;
}

// A subscription as the browser created it: only an https endpoint and its two keys are kept.
export function cleanSubscription(value) {
  const endpoint = String(value?.endpoint || "");
  const p256dh = String(value?.keys?.p256dh || ""), auth = String(value?.keys?.auth || "");
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint, keys: { p256dh, auth }, addedAt: new Date().toISOString() };
}

// payload: { title, body, url, tag }. Never throws: a failed notification must not fail the request.
export async function pushToMembers(memberIds, payload) {
  const ids = [...new Set((memberIds || []).filter(Boolean))];
  if (!pushConfigured()) return { sent: 0, devices: 0, errors: ["Notifications are not set up on the server: VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY is missing"] };
  if (!ids.length) return { sent: 0, devices: 0, errors: [] };
  try {
    setup();
    const devices = await loadPushSubscriptions(ids);
    const body = JSON.stringify({ title: String(payload.title || "LoopDesk").slice(0, 120), body: String(payload.body || "").slice(0, 300), url: payload.url || "/", tag: payload.tag || "", kind: payload.kind || "" });
    const expired = new Map(), errors = [];
    let sent = 0, count = 0;
    await Promise.all([...devices].flatMap(([memberId, subscriptions]) => subscriptions.map(async (subscription) => {
      count += 1;
      try {
        await webpush.sendNotification(subscription, body, { TTL: 24 * 60 * 60, urgency: "high" });
        sent += 1;
      } catch (error) {
        // The browser dropped this subscription (uninstalled, notifications turned off): forget it.
        if ([404, 410].includes(error?.statusCode)) expired.set(memberId, [...(expired.get(memberId) || []), subscription.endpoint]);
        else {
          console.warn("Push notification failed:", error?.statusCode || "", error?.body || error?.message || error);
          errors.push(`${new URL(subscription.endpoint).hostname} answered ${error?.statusCode || ""} ${String(error?.body || error?.message || "").slice(0, 160)}`.trim());
        }
        if ([404, 410].includes(error?.statusCode)) errors.push("A device had turned notifications off and was removed");
      }
    })));
    for (const [memberId, endpoints] of expired) await removePushSubscriptions([memberId], endpoints).catch(() => {});
    return { sent, devices: count, errors };
  } catch (error) {
    console.warn("Push notifications unavailable:", error?.message || error);
    return { sent: 0, devices: 0, errors: [String(error?.message || error)] };
  }
}
