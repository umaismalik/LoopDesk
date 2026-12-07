// The audio a meeting recording listens to: the manager's microphone, and for an online meeting also the
// meeting's browser tab (Google Meet, Zoom or Teams on the web, Jitsi), so the other members' voices are
// recorded straight from the call, clearly, even when the manager wears headphones. Both are mixed into
// one stream that the recorder, the transcription and the notes use.

const MIC_ONLY = { channelCount: { ideal: 1 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
// With the call's own audio in the mix, the microphone must not pick the call up again from the
// speakers (it would be heard twice, slightly apart): the browser's echo cancellation removes it.
const MIC_WITH_TAB = { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true };

export const canShareTabAudio = () => typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia &&
  !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");

export class TabAudioError extends Error {}

/**
 * Starts the microphone and, when `withTab`, asks which tab to share and takes its audio.
 * Returns { stream, tabShared, stop() }. `onMicLost` runs if the microphone stops;
 * `onTabEnded` runs if the tab stops being shared (the microphone keeps recording).
 */
export async function captureMeetingAudio({ withTab = false, onMicLost = () => {}, onTabEnded = () => {} } = {}) {
  let tab = null;
  if (withTab) {
    // Ask for the tab first: the browser shows its "Choose a tab" window while the click still counts.
    try {
      tab = await navigator.mediaDevices.getDisplayMedia({
        video: true, // browsers share audio only together with a picture; the picture is dropped at once
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        preferCurrentTab: false, selfBrowserSurface: "include", systemAudio: "include", surfaceSwitching: "include",
      });
    } catch (error) {
      if (error.name === "NotAllowedError" || error.name === "AbortError") throw new TabAudioError("The meeting tab was not shared. Press the button again, choose the Google Meet tab and turn on \"Also share tab audio\", or untick \"Record the online meeting's audio\" to record only the microphone.");
      throw error;
    }
    tab.getVideoTracks().forEach((track) => track.stop());
    if (!tab.getAudioTracks().length) {
      tab.getTracks().forEach((track) => track.stop());
      throw new TabAudioError("The shared tab has no sound. Choose the Google Meet tab (a tab, not a window or the whole screen) and turn on \"Also share tab audio\".");
    }
  }

  let mic;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: tab ? MIC_WITH_TAB : MIC_ONLY });
  } catch (error) {
    tab?.getTracks().forEach((track) => track.stop());
    throw error;
  }
  if (!tab) return { stream: mic, tabShared: false, stop: () => mic.getTracks().forEach((track) => track.stop()) };

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  const context = new AudioContextClass();
  const out = context.createMediaStreamDestination();
  out.channelCount = 1;
  const micIn = context.createMediaStreamSource(mic), tabIn = context.createMediaStreamSource(tab);
  micIn.connect(out);
  tabIn.connect(out);
  await context.resume();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    [mic, tab, out.stream].forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    context.close().catch(() => {});
  };
  mic.getAudioTracks().forEach((track) => { track.onended = () => { if (!stopped) onMicLost(); }; });
  tab.getAudioTracks().forEach((track) => { track.onended = () => { if (!stopped) { tabIn.disconnect(); onTabEnded(); } }; });
  return { stream: out.stream, tabShared: true, stop };
}
