// Laptop and phone notifications (Web Push). They arrive even when LoopDesk is not open: the browser's
// service worker (public/sw.js) shows them. Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY on the server;
// without them nothing is sent and the app hides the "turn on" button.
import webpush from "web-push";
import { loadPushSubscriptions, removePushSubscriptions } from "./store";

export const pushPublicKey = () => (process.env.VAPID_PUBLIC_KEY || "").trim();
const pushConfigured = () => !!(pushPublicKey() && (process.env.VAPID_PRIVATE_KEY || "").trim());
let configuredWith = "";
function setup() {
  const publicKey = pushPublicKey(), privateKey = process.env.VAPID_PRIVATE_KEY.trim();
  if (configuredWith === publicKey + privateKey) return;
  const subject = (process.env.VAPID_SUBJECT || "").trim() || "mailto:notifications@loopdesk.app";
  webpush.setVapidDetails(subject, publicKey, privateKey);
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
  if (!pushConfigured() || !ids.length) return { sent: 0 };
  try {
    setup();
    const devices = await loadPushSubscriptions(ids);
    const body = JSON.stringify({ title: String(payload.title || "LoopDesk").slice(0, 120), body: String(payload.body || "").slice(0, 300), url: payload.url || "/", tag: payload.tag || "", kind: payload.kind || "" });
    const expired = new Map();
    let sent = 0;
    await Promise.all([...devices].flatMap(([memberId, subscriptions]) => subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(subscription, body, { TTL: 24 * 60 * 60, urgency: "high" });
        sent += 1;
      } catch (error) {
        // The browser dropped this subscription (uninstalled, notifications turned off): forget it.
        if ([404, 410].includes(error?.statusCode)) expired.set(memberId, [...(expired.get(memberId) || []), subscription.endpoint]);
        else console.warn("Push notification failed:", error?.statusCode || "", error?.body || error?.message || error);
      }
    })));
    for (const [memberId, endpoints] of expired) await removePushSubscriptions([memberId], endpoints).catch(() => {});
    return { sent };
  } catch (error) {
    console.warn("Push notifications unavailable:", error?.message || error);
    return { sent: 0 };
  }
}
