// API for live updates ("pulse") and team chat. These run on a lightweight session check instead
// of the full workspace load, because every open browser calls them every few seconds.
import { tenantSuspended } from "./tenant-store";
import { isPlatformAdmin } from "./platform-api";
import { publicErrorMessage } from "./http-error";
import { pushToMembers } from "./push";
import crypto from "crypto";
import path from "path";
import { remote, fileUploadUrl, fileViewUrl, fileStart, delFile } from "./store";
import { fileSignatureOk, taskFileError, taskFileKind } from "./limits";
import {
  ChatSetupError, addMessage, bumpProjectVersion, canSeeChannel, createChannel, deleteChannel, deleteMessage, getChannel,
  getMessage, lightAuth, listChannels, listMessages, listReads, markRead, projectTeam, projectVersion, updateChannel, updateMessage,
} from "./live-store";

const J = (o, s = 200) => Response.json(o, { status: s, headers: { "Cache-Control": "no-store" } });
// Chat files go straight from the browser to storage. A file id carries a signature tied to its
// conversation, so a file can only be attached to, and opened from, the conversation it was uploaded to.
const FILE_SECRET = () => process.env.SUPABASE_SERVICE_KEY || process.env.CRON_SECRET || "loopdesk-local";
const chatFileSig = (channelId, token) => crypto.createHmac("sha256", FILE_SECRET()).update(`chat:${channelId}:${token}`).digest("hex").slice(0, 16);
const chatFileOk = (channelId, fileId) => {
  const parts = String(fileId || "").match(/^chat-([a-f0-9]{24,32})-([a-f0-9]{16})(\.[a-z0-9]{1,9})?$/);
  return !!parts && parts[2] === chatFileSig(channelId, parts[1]);
};
export const REACTIONS = ["👍", "✅", "🎉", "👀", "🙏", "❤️", "😂", "🚀"];
const channelName = (value) => String(value || "").trim().toLowerCase().replace(/^#+/, "").replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const publicChannel = (c) => ({ id: c.id, name: c.name, topic: c.topic, kind: c.kind, isPrivate: c.isPrivate, memberIds: c.memberIds, createdBy: c.createdBy, createdAt: c.createdAt, lastMessageAt: c.lastMessageAt, lastAuthorId: c.lastAuthorId });

// A new project starts with #general (everyone) and #announcements.
async function ensureDefaults(projectId, me) {
  let channels = await listChannels(projectId);
  if (!channels.some((c) => c.kind === "channel" && c.name === "general")) {
    await createChannel({ projectId, name: "general", topic: "Team-wide conversation for this project", kind: "channel", createdBy: me.id });
    if (!channels.some((c) => c.kind === "channel" && c.name === "announcements")) {
      await createChannel({ projectId, name: "announcements", topic: "Releases, deadlines and important updates", kind: "channel", createdBy: me.id });
    }
    channels = await listChannels(projectId);
  }
  return channels;
}

export async function liveRequest(req, resource, method, key, url) {
  try {
    const projectId = url.searchParams.get("project") || "";
    const me = await lightAuth(key, projectId);
    if (!me) return J({ error: "denied" }, 401);
    if (me.organizationId && !isPlatformAdmin(me.email) && await tenantSuspended(me.organizationId)) return J({ error: "This company workspace is suspended. Please contact LoopDesk support.", suspended: true }, 403);

    if (resource === "pulse") {
      const version = await projectVersion(projectId);
      if (me.role === "Client") return J({ v: version });
      let channels = [];
      try {
        channels = (await listChannels(projectId)).filter((c) => canSeeChannel(c, me.id))
          .map((c) => ({ id: c.id, name: c.name, kind: c.kind, lastMessageAt: c.lastMessageAt, lastAuthorId: c.lastAuthorId }));
      } catch (error) {
        if (!(error instanceof ChatSetupError)) throw error;
      }
      return J({ v: version, channels });
    }

    if (me.role === "Client") return J({ error: "Team chat is available to project team members only" }, 403);
    // The team list is only needed to list or create conversations, not to read or send messages.
    let teamPromise;
    const getTeam = () => (teamPromise ||= projectTeam(projectId));

    if (method === "GET") {
      const channelId = url.searchParams.get("channel");
      if (!channelId) {
        const [all, team] = await Promise.all([ensureDefaults(projectId, me), getTeam()]);
        const channels = all.filter((c) => canSeeChannel(c, me.id));
        return J({ channels: channels.map(publicChannel), team, reactions: REACTIONS });
      }
      const channel = await getChannel(projectId, channelId);
      if (!channel || !canSeeChannel(channel, me.id)) return J({ error: "Channel not found" }, 404);
      const fileId = url.searchParams.get("file");
      if (fileId) {
        if (!chatFileOk(channel.id, fileId)) return J({ error: "File not found" }, 404);
        const link = await fileViewUrl(fileId);
        return link ? J({ url: link }) : J({ error: "File not found" }, 404);
      }
      const after = Number(url.searchParams.get("after") || 0), before = Number(url.searchParams.get("before") || 0);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 80)));
      // Messages and read receipts load together, so polling stays a single round trip.
      const [messages, reads] = await Promise.all([listMessages(channel.id, { after, before, limit }), before ? Promise.resolve(null) : listReads(channel.id)]);
      return J({ channel: publicChannel(channel), messages, hasMore: !after && messages.length === limit, ...(reads ? { reads: reads.filter((r) => r.memberId !== me.id) } : {}) });
    }

    const b = await req.json();
    const action = String(b.action || "");
    const loadVisibleChannel = async (id) => {
      const channel = await getChannel(projectId, String(id || ""));
      return channel && canSeeChannel(channel, me.id) ? channel : null;
    };
    const loadOwnMessage = async (id) => {
      const message = await getMessage(String(id || ""));
      const channel = message && await loadVisibleChannel(message.channelId);
      return channel ? { message, channel } : {};
    };

    if (action === "create-channel") {
      const name = channelName(b.name);
      if (!name) return J({ error: "Enter a channel name (letters, numbers and dashes)" }, 400);
      const existing = await listChannels(projectId);
      if (existing.some((c) => c.kind === "channel" && c.name === name)) return J({ error: `#${name} already exists` }, 400);
      const isPrivate = !!b.isPrivate, team = await getTeam();
      const memberIds = isPrivate ? [...new Set([me.id, ...(Array.isArray(b.memberIds) ? b.memberIds : []).filter((id) => team.includes(id))])] : [];
      const channel = await createChannel({ projectId, name, topic: String(b.topic || "").trim().slice(0, 200), kind: "channel", isPrivate, memberIds, createdBy: me.id });
      return J({ ok: true, channel: publicChannel(channel) });
    }
    if (action === "open-dm") {
      const other = String(b.memberId || ""), team = await getTeam();
      if (!team.includes(other) || other === me.id) return J({ error: "Choose a team member" }, 400);
      const pair = [me.id, other].sort();
      const existing = (await listChannels(projectId)).find((c) => c.kind === "dm" && c.memberIds.length === 2 && [...c.memberIds].sort().join() === pair.join());
      const channel = existing || await createChannel({ projectId, name: pair.join("-"), kind: "dm", isPrivate: true, memberIds: pair, createdBy: me.id });
      return J({ ok: true, channel: publicChannel(channel) });
    }
    if (action === "update-channel") {
      const channel = await loadVisibleChannel(b.channelId);
      if (!channel || channel.kind !== "channel") return J({ error: "Channel not found" }, 404);
      if (channel.createdBy !== me.id && me.role !== "Admin") return J({ error: "Only the channel creator or an admin can edit this channel" }, 403);
      const changes = {}, team = await getTeam();
      if (typeof b.topic === "string") changes.topic = b.topic.trim().slice(0, 200);
      if (channel.isPrivate && Array.isArray(b.memberIds)) changes.memberIds = [...new Set([channel.createdBy, me.id, ...b.memberIds.filter((id) => team.includes(id))])].filter(Boolean);
      return J({ ok: true, channel: publicChannel(await updateChannel(channel.id, changes)) });
    }
    if (action === "delete-channel") {
      const channel = await loadVisibleChannel(b.channelId);
      if (!channel || channel.kind !== "channel") return J({ error: "Channel not found" }, 404);
      if (channel.name === "general") return J({ error: "#general cannot be deleted" }, 400);
      if (channel.createdBy !== me.id && me.role !== "Admin") return J({ error: "Only the channel creator or an admin can delete this channel" }, 403);
      await deleteChannel(channel.id);
      return J({ ok: true });
    }
    if (action === "read") {
      const channel = await loadVisibleChannel(b.channelId);
      if (!channel) return J({ error: "Channel not found" }, 404);
      await markRead(channel.id, me.id, Math.min(Number(b.at) || 0, Date.now()));
      return J({ ok: true });
    }
    if (action === "file-start") {
      const channel = await loadVisibleChannel(b.channelId);
      if (!channel) return J({ error: "Channel not found" }, 404);
      const name = String(b.name || "file").slice(0, 200);
      const problem = taskFileError({ name, size: Number(b.size) || 0, type: String(b.type || "").slice(0, 120) });
      if (problem) return J({ error: problem }, 400);
      if (!remote) return J({ error: "Sharing files in chat needs cloud storage (Supabase)." }, 400);
      const token = crypto.randomBytes(12).toString("hex");
      const fileId = `chat-${token}-${chatFileSig(channel.id, token)}${path.extname(name).toLowerCase().slice(0, 10)}`;
      return J({ ok: true, fileId, uploadUrl: await fileUploadUrl(fileId) });
    }
    if (action === "send") {
      const channel = await loadVisibleChannel(b.channelId);
      if (!channel) return J({ error: "Channel not found" }, 404);
      const body = String(b.body || "").replace(/\r\n/g, "\n").trim().slice(0, 4000);
      // Files uploaded for this conversation: each is checked (size, real file type) before it is attached.
      const files = (Array.isArray(b.files) ? b.files : []).slice(0, 10);
      const attachments = [];
      for (const file of files) {
        const id = path.basename(String(file?.fileId || "")), name = String(file?.name || "file").slice(0, 200), type = String(file?.type || "").slice(0, 120);
        if (!chatFileOk(channel.id, id) || path.extname(id) !== path.extname(name).toLowerCase().slice(0, 10)) return J({ error: "This file does not belong to this conversation" }, 400);
        const stored = await fileStart(id);
        if (!stored) return J({ error: `"${name}" did not finish uploading. Try again.` }, 400);
        const problem = taskFileError({ name, size: stored.size, type }) || (fileSignatureOk(name, stored.head) ? "" : `"${name}" content does not match its file type.`);
        if (problem) { await delFile(id).catch(() => {}); return J({ error: problem }, 400); }
        attachments.push({ id, name, size: stored.size, type, kind: taskFileKind(name) });
      }
      if (!body && !attachments.length) return J({ error: "Write a message first" }, 400);
      if (channel.name === "announcements" && channel.kind === "channel" && !["Admin", "Collaborator"].includes(me.role)) {
        return J({ error: "Only admins and collaborators can post in #announcements" }, 403);
      }
      let message;
      try { message = await addMessage(projectId, channel.id, me.id, body, attachments); }
      catch (error) {
        if (attachments.length && /attachments/.test(String(error.message))) return J({ error: "Chat files are not set up yet: an admin must run supabase.sql once in the Supabase SQL Editor." }, 503);
        throw error;
      }
      // Laptop / phone notification for everyone in the conversation except the sender: the other
      // person in a direct message, the members of a private channel, the whole team otherwise.
      const recipients = (channel.kind === "dm" || channel.isPrivate ? channel.memberIds : await getTeam()).filter((id) => id && id !== me.id);
      const preview = (body.replace(/\[\[reply:[^\]]*\]\]\n?/, "").replace(/[*_`>#~]/g, "").replace(/\s+/g, " ") || attachments.map((file) => "📎 " + file.name).join(", ")).slice(0, 140);
      await pushToMembers(recipients, {
        title: channel.kind === "dm" ? me.name : `#${channel.name} · ${me.name}`,
        body: preview,
        url: `/?chat=${encodeURIComponent(channel.id)}&project=${encodeURIComponent(projectId)}`,
        tag: "chat-" + channel.id, kind: "chat",
      });
      return J({ ok: true, message });
    }
    if (action === "edit") {
      const { message } = await loadOwnMessage(b.messageId);
      if (!message || message.deleted) return J({ error: "Message not found" }, 404);
      if (message.authorId !== me.id) return J({ error: "You can only edit your own messages" }, 403);
      const body = String(b.body || "").replace(/\r\n/g, "\n").trim().slice(0, 4000);
      if (!body) return J({ error: "A message cannot be empty" }, 400);
      return J({ ok: true, message: await updateMessage(message.id, { body, editedAt: Date.now() }) });
    }
    if (action === "delete-message") {
      const { message } = await loadOwnMessage(b.messageId);
      if (!message) return J({ error: "Message not found" }, 404);
      if (message.authorId !== me.id && me.role !== "Admin") return J({ error: "You can only delete your own messages" }, 403);
      if ((message.attachments || []).length) {
        await Promise.all(message.attachments.map((file) => delFile(path.basename(file.id)).catch(() => {})));
        await updateMessage(message.id, { attachments: [] });
      }
      return J({ ok: true, message: await deleteMessage(message.id) });
    }
    if (action === "react") {
      const { message } = await loadOwnMessage(b.messageId);
      if (!message || message.deleted) return J({ error: "Message not found" }, 404);
      const emoji = String(b.emoji || "");
      if (!REACTIONS.includes(emoji)) return J({ error: "Unsupported reaction" }, 400);
      const reactions = { ...(message.reactions || {}) };
      const who = new Set(reactions[emoji] || []);
      if (who.has(me.id)) who.delete(me.id); else who.add(me.id);
      if (who.size) reactions[emoji] = [...who]; else delete reactions[emoji];
      return J({ ok: true, message: await updateMessage(message.id, { reactions }) });
    }
    return J({ error: "Unknown chat action" }, 400);
  } catch (error) {
    if (error instanceof ChatSetupError) return J({ error: error.message, setup: true }, 503);
    return J({ error: publicErrorMessage(error, "Live request") }, 500);
  }
}

export { bumpProjectVersion };
