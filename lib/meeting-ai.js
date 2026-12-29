// Cloud meeting transcription.
//
// 1. While the meeting is being recorded, the browser cuts the audio into ~1-minute WAV parts at natural
//    pauses and sends each one as soon as it is cut (lib/live-transcription.js).
// 2. Each part goes to a large speech model (Whisper Large v3 on Groq, or OpenAI's transcription model),
//    with the team's names as a spelling hint.
// 3. Claude turns each part into clean English, spelling team names exactly as on the roster.
// 4. Every few minutes Claude reads the newest stretch of the English transcript ("window") and writes
//    the shared notes and each member's card for it; the browser shows them during the meeting.
// 5. When the recording ends, Claude merges the windows into the final notes and cards. Only the last
//    window and this small merge are left to do, so the notes are ready seconds after the meeting.
//
// Environment:
//   GROQ_API_KEY or OPENAI_API_KEY   speech recognition (Groq is preferred when both are set;
//                                    OPENAI_BASE_URL can point the OpenAI option at a compatible service)
//   ANTHROPIC_API_KEY                English clean-up and card filling with Claude (optional)
//   GROQ_API_KEY (again)             without Claude, or while Claude cannot be used (no credit, key
//                                    rejected), the same work is done by a free Groq text model
//   GROQ_TRANSLATE_MODEL             the free Groq model that turns each part into English, default
//                                    "openai/gpt-oss-120b"
//   GROQ_NOTES_MODEL                 the free Groq model that writes the notes and cards, default
//                                    "openai/gpt-oss-120b"
//                                    (both use "openai/gpt-oss-20b", which has its own free limits, when
//                                    the first model is over its limit or no longer offered)
//   MEETING_SPEECH_LANGUAGE          language of the speech, default "auto" (detected per part, best for
//                                    meetings that mix English and Urdu); "ur" forces Urdu
// Without a speech key the app keeps using on-device transcription.
import Anthropic from "@anthropic-ai/sdk";
import { tenantSuspended } from "./tenant-store";
import { isPlatformAdmin } from "./platform-api";
import { lightAuth, projectTeam } from "./live-store";
import { publicErrorMessage } from "./http-error";
import { heardText } from "./speech-filter";

const J = (o, s = 200) => Response.json(o, { status: s, headers: { "Cache-Control": "no-store" } });
const MODEL = "claude-opus-5-5";
const MAX_PART_BYTES = 4_000_000;

const speechProvider = () => process.env.GROQ_API_KEY ? "groq" : process.env.OPENAI_API_KEY ? "openai" : "";
const claudeReady = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
// Claude is skipped for a while after it refuses for a reason that will not pass by itself (no credit,
// key rejected); the Groq text model does the work meanwhile.
let claudeDownUntil = 0, claudeDownReason = "";
const claudeUsable = () => claudeReady() && Date.now() > claudeDownUntil;
const groqTextReady = () => !!process.env.GROQ_API_KEY;
const textAiReady = () => claudeUsable() || groqTextReady();
const GROQ_TRANSLATE_MODEL = () => (process.env.GROQ_TRANSLATE_MODEL || "openai/gpt-oss-120b").trim();
const GROQ_SPARE_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
const GROQ_NOTES_MODEL = () => (process.env.GROQ_NOTES_MODEL || "openai/gpt-oss-120b").trim();
function claudeUnavailable(error) {
  const status = error?.status, message = String(error?.message || "");
  const lasting = status === 401 || status === 403 || (status === 400 && /credit|billing|balance/i.test(message));
  if (lasting) {
    claudeDownUntil = Date.now() + 30 * 60_000;
    claudeDownReason = /credit|billing|balance/i.test(message) ? "Claude has no credit" : "the ANTHROPIC_API_KEY was rejected";
  }
  return lasting;
}
let claudeClient = null;
const claude = () => (claudeClient ||= new Anthropic({ maxRetries: 1 }));

// Per-member request budget so one browser cannot run up the speech bill.
const usage = new Map();
function withinBudget(memberId, cost = 1) {
  const now = Date.now(), hour = 3600_000;
  const entry = usage.get(memberId);
  if (!entry || now - entry.start > hour) { usage.set(memberId, { start: now, count: cost }); return true; }
  if (entry.count + cost > 400) return false;
  entry.count += cost;
  return true;
}

const cleanNames = (value) => (Array.isArray(value) ? value : [])
  .map((name) => String(name || "").replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 40)).filter(Boolean).slice(0, 40);

// ---------------------------------------------------------------------------------------------
// Speech recognition
// ---------------------------------------------------------------------------------------------

async function recognise(file, names, english) {
  const provider = speechProvider();
  const language = (process.env.MEETING_SPEECH_LANGUAGE || "auto").trim();
  const prompt = names.length ? `Software team meeting with ${names.join(", ")}.` : "Software team meeting.";
  const form = new FormData();
  form.append("file", file, "part.wav");
  form.append("prompt", prompt);
  form.append("temperature", "0");
  let url;
  if (provider === "groq") {
    form.append("model", "whisper-large-v3");
    url = `https://api.groq.com/openai/v1/audio/${english ? "translations" : "transcriptions"}`;
  } else {
    form.append("model", english ? "whisper-1" : "gpt-4o-transcribe");
    url = `${(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "")}/audio/${english ? "translations" : "transcriptions"}`;
  }
  // The detailed answer says how sure the model is of each segment; gpt-4o-transcribe has no such answer.
  form.append("response_format", provider === "groq" || english ? "verbose_json" : "json");
  if (!english && language && language !== "auto") form.append("language", language);
  const key = provider === "groq" ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY;
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(45_000) }).catch((error) => ({ ok: false, status: 0, error }));
    if (response.ok) return heardText(await response.json(), names);
    lastError = response.status ? `speech service returned ${response.status}` : "speech service unreachable";
    if (response.status === 401 || response.status === 403) throw Object.assign(new Error(`The ${provider === "groq" ? "GROQ_API_KEY" : "OPENAI_API_KEY"} was rejected by the speech service. Check the key in the hosting settings and redeploy.`), { keyRejected: true });
    if (response.status && response.status !== 429 && response.status < 500) break;
    await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
  }
  throw new Error(`Speech recognition failed (${lastError}).`);
}

// ---------------------------------------------------------------------------------------------
// Claude: English clean-up and card filling
// ---------------------------------------------------------------------------------------------

function textOf(message) {
  if (message.stop_reason === "refusal") throw new Error("The AI declined to process this part.");
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
}

const TRANSLATE_SYSTEM = `You convert raw speech-recognition output from a software company's team meeting into accurate written English.

The speakers mix Urdu and English. The raw text may be in Urdu script, Roman Urdu, Hindi (Devanagari) script, English, or a mix, and it contains recognition mistakes.

Rules:
- Translate faithfully and completely, sentence by sentence. Do not summarise, shorten, or add anything that was not said.
- Spell every team member's name exactly as it appears in the roster, even when the raw text spells it differently or in another script. Names are often misheard: when a word is used as a person's name and sounds like a roster name ("Omes" or "Umair" for Umais, "Hider" for Haider), write the roster name it sounds most like. Keep a name that sounds like nobody on the roster as it is, and never replace it with a roster name by guessing.
- Keep technical terms, product and feature names, ticket IDs (such as ISS-01 or FTR-12), numbers, dates and deadlines exactly.
- When someone is addressed ("Adil, what is your update?") or names themselves, keep the name in the sentence so it is clear who is speaking or being asked.
- Drop filler words, false starts and obvious recognition noise (repeated phrases, "thank you for watching", "Q&A", subtitles credits, a list of roster names that nobody is being addressed by).
- Output only the English text as plain sentences. If nothing meaningful was said, output nothing.`;

/**
 * One answer from a free Groq text model. With `json` it returns the parsed JSON object. When `model`
 * is over its limit, withdrawn by Groq or failing, the spare models are tried.
 */
async function groqChat(system, content, { model, ...options } = {}) {
  let lastError;
  for (const candidate of new Set([model, ...GROQ_SPARE_MODELS])) {
    try { return await groqAnswer(system, content, { model: candidate, ...options }); }
    catch (error) {
      if (error.keyRejected) throw error;
      console.error(`Groq model ${candidate}: ${error.message}`);
      lastError = error;
    }
  }
  throw lastError;
}

async function groqAnswer(system, content, { model, json = false, maxTokens = 4000 }) {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, temperature: 0.2, max_tokens: maxTokens,
        ...(model.startsWith("openai/gpt-oss") ? { reasoning_effort: json ? "medium" : "low" } : {}),
        ...(json ? { response_format: { type: "json_object" } } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content }],
      }),
      signal: AbortSignal.timeout(25_000),
    }).catch((error) => ({ ok: false, status: 0, error }));
    if (response.ok) {
      const choice = (await response.json()).choices?.[0];
      const text = String(choice?.message?.content || "").trim();
      if (choice?.finish_reason === "length") { lastError = "the AI answer was cut short"; break; }
      if (!json) return text;
      try { return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); }
      catch { lastError = "the AI answer was not valid JSON"; continue; }
    }
    lastError = response.status ? `Groq returned ${response.status}` : "Groq unreachable";
    if (response.status === 401 || response.status === 403) throw Object.assign(new Error("The GROQ_API_KEY was rejected by Groq. Check the key in the hosting settings and redeploy."), { keyRejected: true });
    if (response.status && response.status !== 429 && response.status < 500) break;
    const wait = Number(response.headers?.get?.("retry-after")) || 2;
    if (attempt || wait > 5) break; // another model answers sooner
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
  throw new Error(`AI notes failed (${lastError}).`);
}

const GROQ_JSON_SHAPE = (roster) => `

Reply with only one JSON object, no other text, in exactly this shape:
{"notes":{"decisions":["..."],"progress":["..."],"blockers":["..."],"nextSteps":["..."]},"cards":[{"memberId":"<one of: ${roster.map((member) => member.id).join(", ")}>","points":["..."],"tasks":["..."],"priority":"High|Medium|Low"}]}
Use empty lists when there is nothing. Write everything in English.`;

async function toEnglish(raw, names, previous) {
  if (!raw) return "";
  const content = `Team roster: ${names.join(", ") || "(not given)"}\n\n${previous ? `End of the previous part, for context only (do not repeat it):\n<previous>${previous}</previous>\n\n` : ""}Raw speech recognition of this part:\n<raw>${raw}</raw>`;
  if (!claudeUsable()) return groqChat(TRANSLATE_SYSTEM, content, { model: GROQ_TRANSLATE_MODEL(), maxTokens: 2500 });
  try { return await claudeEnglish(content); }
  catch (error) {
    if (!claudeUnavailable(error) || !groqTextReady()) throw error;
    return groqChat(TRANSLATE_SYSTEM, content, { model: GROQ_TRANSLATE_MODEL(), maxTokens: 2500 });
  }
}

async function claudeEnglish(content) {
  const message = await claude().beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    system: TRANSLATE_SYSTEM,
    messages: [{ role: "user", content }],
  }, { timeout: 45_000 });
  return textOf(message);
}

const STRUCTURE_SYSTEM = `You write the minutes of a software team's meeting from its English transcript, and fill one card per team member with what concerns them. You may be given one stretch of a longer meeting; write notes only for that stretch, using the earlier context only to understand it.

The transcript was produced by speech recognition and translation, so it can contain mistakes, fragments and noise. Ignore fragments that carry no meaning. Never copy broken sentences into the notes: write each item as a clear, complete sentence that states what was actually meant. If you cannot tell what a passage means, leave it out rather than guess.

Lines like [Card selected: NAME] are not speech: they mark the moment the person recording clicked that member's card, which means that member's update or tasks were being discussed from that point until someone else is addressed or another card is selected.

The meeting is usually a stand-up or review: a lead asks each member for their update ("Adil, what did you do?") and the member answers, then the next member is asked. Use the conversation to decide who said or owns what:
- A member's points are THEIR updates: work done, work in progress, blockers, and decisions that concern them. Write each point as one short, specific sentence in third person or neutral form ("Finished the login API and deployed it to staging").
- A member's tasks are action items assigned to or promised by them ("Fix the payment bug by Friday"). Start each with a verb; keep deadlines, ticket IDs and names exactly. A task must be a concrete piece of work that was clearly given to or taken on by that member. Opinions, advice, discussion, personal goals ("improve my English"), questions, general ideas and things already finished are never tasks. When in doubt, leave it out: every task is assigned to the member and emailed to them, so a missing task is cheap and a wrong one is costly. Usually a member gets 0-5 tasks per meeting.
- Names in the transcript may be misspelled by speech recognition: match them to the roster member whose name sounds most like it, and write that member's name in the notes. If it sounds like nobody on the roster, or equally like two members, do not give the item to anyone.
- Only create a card for a roster member who was actually discussed. Never invent facts, members, dates or tickets. If the owner of an item is unclear, leave it out of the cards and keep it only in the shared notes.
- Speech to the whole team is never a member's point or task: instructions or questions for everyone ("each team member should define their top 3 priorities", "does any team member need resources?"), and everything after the lead starts closing the meeting once the last member is done ("before we close the meeting…", "everyone, thank you for your updates"). Put what matters from it in the shared notes only.
- Questions put to a member ("what did you complete this week?") are not notes; only their answers are.
- priority is High when the member's items include an urgent issue, a blocker or a near deadline, Low for minor items, otherwise Medium.
- Shared notes are a short summary of what matters, each item one sentence: decisions made, overall progress, blockers/risks, and in nextSteps (shown under the heading "General") the instructions and action items for the whole team. Leave out greetings, agenda talk ("in today's meeting we will review…"), hand-overs, thanks and questions. Use empty lists when there is nothing.`;

const MERGE_SYSTEM = `You are given the minutes of consecutive stretches of one software team meeting, in order, each with shared notes and per-member cards. Merge them into the minutes of the whole meeting.

- Combine items that describe the same thing into one item; keep the most specific wording (names, ticket IDs, numbers, dates, deadlines).
- When a later stretch updates or reverses an earlier item (a new deadline, a changed decision), keep only the final version.
- Keep everything else; do not add facts that are not in the input. Keep each item one clear sentence.
- One card per member: merge that member's points and tasks from every stretch. Use the highest priority any stretch gave them unless a later stretch clearly lowered it.`;

const STRUCTURE_SCHEMA = (memberIds) => ({
  type: "object",
  additionalProperties: false,
  required: ["notes", "cards"],
  properties: {
    notes: {
      type: "object",
      additionalProperties: false,
      required: ["decisions", "progress", "blockers", "nextSteps"],
      properties: {
        decisions: { type: "array", items: { type: "string" } },
        progress: { type: "array", items: { type: "string" } },
        blockers: { type: "array", items: { type: "string" } },
        nextSteps: { type: "array", items: { type: "string" } },
      },
    },
    cards: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["memberId", "points", "tasks", "priority"],
        properties: {
          memberId: { type: "string", enum: memberIds },
          points: { type: "array", items: { type: "string" } },
          tasks: { type: "array", items: { type: "string" } },
          priority: { type: "string", enum: ["High", "Medium", "Low"] },
        },
      },
    },
  },
});

async function askForMinutes(system, content, roster, effort) {
  const viaGroq = async () => tidyMinutes(await groqChat(system + GROQ_JSON_SHAPE(roster), content, { model: GROQ_NOTES_MODEL(), json: true, maxTokens: 4500 }), roster);
  if (!claudeUsable()) return viaGroq();
  try { return await claudeMinutes(system, content, roster, effort); }
  catch (error) {
    if (!claudeUnavailable(error) || !groqTextReady()) throw error;
    return viaGroq();
  }
}

async function claudeMinutes(system, content, roster, effort) {
  const stream = claude().beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort, format: { type: "json_schema", schema: STRUCTURE_SCHEMA(roster.map((member) => member.id)) } },
    system,
    messages: [{ role: "user", content }],
  }, { timeout: 55_000 });
  const message = await stream.finalMessage();
  if (message.stop_reason === "max_tokens") throw new Error("The AI notes were cut short.");
  return tidyMinutes(JSON.parse(textOf(message)), roster);
}

const rosterText = (roster) => `Roster (use these ids for memberId):\n${roster.map((member) => `- ${member.id}: ${member.name}`).join("\n")}`;

/** Notes and cards for one stretch of the meeting. `context` is the end of the transcript before it. */
function structure(transcript, roster, selected, context = "") {
  return askForMinutes(STRUCTURE_SYSTEM, `${rosterText(roster)}\n${selected ? `\nWhen this stretch starts, ${selected.name}'s card is selected, so speech before anyone is addressed most likely belongs to ${selected.name}.\n` : ""}${context ? `\nEnd of the meeting before this stretch, for context only (do not take notes from it):\n<earlier>${context}</earlier>\n` : ""}\nTranscript${context ? " of this stretch" : ""}:\n<transcript>${transcript}</transcript>`, roster, "medium");
}

/** The whole meeting's notes and cards from the notes of its stretches. */
function mergeMinutes(windows, roster) {
  const names = new Map(roster.map((member) => [member.id, member.name]));
  const stretches = windows.map((window, index) => ({
    stretch: index + 1,
    notes: window.notes,
    cards: window.cards.map((card) => ({ memberId: card.memberId, member: names.get(card.memberId), points: card.points, tasks: card.tasks, priority: card.priority })),
  }));
  return askForMinutes(MERGE_SYSTEM, `${rosterText(roster)}\n\nMinutes of each stretch, in order:\n<stretches>${JSON.stringify(stretches)}</stretches>`, roster, "low");
}

function tidyMinutes(parsed, roster) {
  const lines = (value, limit) => [...new Set((Array.isArray(value) ? value : []).map((line) => String(line).trim().slice(0, 500)).filter(Boolean))].slice(0, limit);
  const byId = new Map();
  for (const card of Array.isArray(parsed.cards) ? parsed.cards : []) {
    const member = roster.find((item) => item.id === card.memberId);
    if (!member) continue;
    const earlier = byId.get(member.id) || { memberId: member.id, name: member.name, points: [], tasks: [], priority: "Medium" };
    byId.set(member.id, {
      ...earlier,
      points: lines([...earlier.points, ...(Array.isArray(card.points) ? card.points : [])], 15),
      tasks: lines([...earlier.tasks, ...(Array.isArray(card.tasks) ? card.tasks : [])], 15),
      priority: ["High", "Medium", "Low"].includes(card.priority) ? card.priority : earlier.priority,
    });
  }
  const notes = parsed.notes || {};
  return {
    notes: { decisions: lines(notes.decisions, 12), progress: lines(notes.progress, 15), blockers: lines(notes.blockers, 12), nextSteps: lines(notes.nextSteps, 15) },
    cards: [...byId.values()].filter((card) => card.points.length || card.tasks.length),
  };
}

// ---------------------------------------------------------------------------------------------
// Key check: a wrong or expired key is reported to the admin before a meeting is recorded
// ---------------------------------------------------------------------------------------------

let keyCheck = null;
function checkKeys() {
  if (keyCheck && Date.now() - keyCheck.at < 10 * 60_000) return keyCheck.result;
  const rejected = (status) => status === 401 || status === 403;
  const speech = async () => {
    const provider = speechProvider();
    if (!provider) return "";
    const url = provider === "groq" ? "https://api.groq.com/openai/v1/models" : `${(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "")}/models`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${provider === "groq" ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY}` }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    return response && rejected(response.status) ? `The ${provider === "groq" ? "GROQ_API_KEY" : "OPENAI_API_KEY"} is not valid (the speech service rejected it).` : "";
  };
  const ai = async () => {
    if (!claudeReady()) return "";
    try { await claude().models.retrieve(MODEL, {}, { timeout: 8000 }); return ""; }
    catch (error) { return error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError ? "The ANTHROPIC_API_KEY is not valid (Anthropic rejected it)." : ""; }
  };
  const result = Promise.all([speech(), ai()]).then(([speechError, aiError]) => ({ speechError, aiError }));
  keyCheck = { at: Date.now(), result };
  return result;
}

// ---------------------------------------------------------------------------------------------
// HTTP handler: /api/meeting-ai
// ---------------------------------------------------------------------------------------------

export async function meetingAiRequest(req, method, key, url) {
  try {
    const projectId = url.searchParams.get("project") || "";
    const me = await lightAuth(key, projectId);
    if (!me) return J({ error: "denied" }, 401);
    if (me.role === "Client") return J({ error: "Team access required" }, 403);
    if (me.organizationId && !isPlatformAdmin(me.email) && await tenantSuspended(me.organizationId)) return J({ error: "This company workspace is suspended.", suspended: true }, 403);

    if (method === "GET") {
      const { speechError, aiError } = await checkKeys();
      const claudeOk = claudeUsable() && !aiError;
      return J({ ok: true, speech: !!speechProvider() && !speechError, ai: claudeOk || groqTextReady(), aiModel: claudeOk ? "claude" : groqTextReady() ? "groq" : "", speechError, aiError: groqTextReady() ? "" : aiError || (claudeReady() && claudeDownReason ? `AI notes are off because ${claudeDownReason}.` : "") });
    }

    const type = req.headers.get("content-type") || "";
    if (type.startsWith("multipart/form-data")) {
      if (!speechProvider()) return J({ error: "Cloud transcription is not configured" }, 501);
      // One part of the recording: speech recognition, then English.
      const form = await req.formData();
      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function" || file.size < 1 || file.size > MAX_PART_BYTES) return J({ error: "Recording part is missing or too large" }, 400);
      if (!withinBudget(me.id)) return J({ error: "Too many transcription requests. Please wait a few minutes." }, 429);
      let names = [];
      try { names = cleanNames(JSON.parse(String(form.get("names") || "[]"))); } catch {}
      const previous = String(form.get("previous") || "").slice(-600);
      if (!textAiReady()) return J({ ok: true, english: await recognise(file, names, true), cleaned: false });
      const raw = await recognise(file, names, false);
      if (!raw) return J({ ok: true, english: "", cleaned: true });
      let english = "", cleaned = true;
      try { english = await toEnglish(raw, names, previous); }
      catch (error) {
        if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) keyCheck = null;
        if (error.keyRejected) throw error;
        console.error("Meeting text clean-up failed:", error.message);
        english = await recognise(file, names, true);
        cleaned = false;
      }
      return J({ ok: true, english, cleaned });
    }

    const body = await req.json().catch(() => ({}));
    if (body.action === "structure" || body.action === "merge") {
      if (!textAiReady()) return J({ error: "AI notes are not configured" }, 501);
      if (!withinBudget(me.id, 2)) return J({ error: "Too many requests. Please wait a few minutes." }, 429);
      const team = new Set(await projectTeam(projectId));
      const roster = (Array.isArray(body.attendees) ? body.attendees : [])
        .map((member) => ({ id: String(member?.id || ""), name: cleanNames([member?.name])[0] || "" }))
        .filter((member) => member.id && member.name && team.has(member.id)).slice(0, 60);
      if (!roster.length) return J({ ok: true, notes: null, cards: [] });
      if (body.action === "merge") {
        // Minutes of the meeting's stretches, already checked against the roster on the way in.
        const windows = (Array.isArray(body.windows) ? body.windows : []).slice(0, 40).map((window) => tidyMinutes(window || {}, roster));
        if (!windows.length) return J({ error: "Nothing to merge" }, 400);
        if (windows.length === 1) return J({ ok: true, ...windows[0] });
        return J({ ok: true, ...(await mergeMinutes(windows, roster)) });
      }
      const transcript = String(body.transcript || "").trim().slice(0, 120_000);
      if (!transcript) return J({ error: "Transcript is empty" }, 400);
      const selected = roster.find((member) => member.id === String(body.selectedMemberId || "")) || null;
      return J({ ok: true, ...(await structure(transcript, roster, selected, String(body.context || "").slice(-3000))) });
    }
    return J({ error: "Unknown action" }, 400);
  } catch (error) {
    if (error.keyRejected) { keyCheck = null; return J({ error: error.message, keyRejected: true }, 503); }
    return J({ error: publicErrorMessage(error, "Meeting transcription") }, 500);
  }
}
