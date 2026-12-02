// Browser side of laptop / phone notifications (see lib/push.js and public/sw.js).
const toKey = (base64) => {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
};
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;

// "unsupported" | "ios-install" (iPhone: add to Home Screen first) | "blocked" | "off" | "on"
export async function pushState() {
  if (typeof window === "undefined") return "unsupported";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") return isIos() && !isStandalone() ? "ios-install" : "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ? "on" : "off";
}

export async function registerWorker() {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return null;
  try { return await navigator.serviceWorker.register("/sw.js", { scope: "/" }); } catch { return null; }
}

// Asks for permission (only from a click), subscribes and tells the server. Returns the new state.
export async function enablePush(publicKey, saveOnServer) {
  if (!publicKey) throw new Error("Notifications are not set up on the server yet");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  return subscribe(publicKey, saveOnServer);
}

// Keeps the server in step with this browser (a new sign-in, or a key change), without asking again.
export async function syncPush(publicKey, saveOnServer) {
  if (!publicKey || typeof Notification === "undefined" || Notification.permission !== "granted" || !("serviceWorker" in navigator)) return pushState();
  return subscribe(publicKey, saveOnServer);
}

async function subscribe(publicKey, saveOnServer) {
  const registration = (await registerWorker()) || (await navigator.serviceWorker.ready);
  await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  const key = toKey(publicKey);
  const sameKey = (sub) => { try { const current = new Uint8Array(sub.options.applicationServerKey || []); return current.length === key.length && current.every((byte, index) => byte === key[index]); } catch { return true; } };
  if (subscription && !sameKey(subscription)) { await subscription.unsubscribe(); subscription = null; }
  if (!subscription) subscription = await subscribeWithRetry(registration, key);
  const result = await saveOnServer(subscription.toJSON());
  if (!result?.ok) throw new Error(result?.error || "Could not turn on notifications");
  return "on";
}

// The browser asks its push service (Google's on Android Chrome) for an address. That can fail once
// and work on a second try; if it keeps failing, the phone or its network is blocking that service.
async function subscribeWithRetry(registration, key) {
  try {
    return await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  } catch (first) {
    if (first?.name !== "AbortError" && !/push service/i.test(String(first?.message || ""))) throw first;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      return await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch {
      throw new Error("This phone could not reach its notification service. Try: turn off Private DNS, VPN or ad-blocker; switch between Wi-Fi and mobile data; update Chrome and Google Play services and let them use background data; then tap Turn on again. In Brave, enable “Use Google services for push messaging”.");
    }
  }
}

// On sign-out: this browser stops getting the member's notifications.
export async function disablePush(removeOnServer) {
  try {
    const registration = await navigator.serviceWorker?.getRegistration("/");
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    await removeOnServer(subscription.endpoint).catch(() => {});
    await subscription.unsubscribe();
  } catch {}
}
