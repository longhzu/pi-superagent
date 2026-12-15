import { randomUUID } from "node:crypto";
import { canonicalJson, sha256, type SourceInboxEvent } from "@superagent/contracts";
import { LARK_CHAT_ID, LARK_MESSAGE_ID, type LarkMessage } from "./lark-client.js";

// Turns a Feishu message into a SourceInbox event, following the discipline the GitHub normalizer uses:
// a stable dedup identity, an explicit thread key, clipped untrusted text, and a payload digest bound to
// the exact bytes that were read.
const MAX_TITLE_LENGTH = 500;
const MAX_BODY_LENGTH = 100_000;
const BOT_SENDER_TYPES = new Set(["app", "bot"]);

export interface LarkNormalizeContext {
  instanceId: string;
  receivedAt: string;
  /** The Source application's own identity; its messages must never become events (donor feishuTrigger). */
  botOpenId?: string | null;
  botAppId?: string | null;
}

function clip(value: string | null | undefined, maximum: number): string {
  return (value ?? "").slice(0, maximum);
}

/** Message time arrives as epoch-milliseconds text or a date string; both must yield an ISO instant. */
export function larkTime(value: string): string {
  const epoch = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(epoch)) throw new Error(`Unreadable Feishu message time: ${value.slice(0, 40)}`);
  return new Date(epoch).toISOString();
}

function readContent(message: LarkMessage): string | null {
  const raw = message.body?.content;
  if (typeof raw !== "string" || raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // An unreadable payload must not be dropped silently: the raw text stays the body so a human can see
    // exactly what arrived, and it stays flagged as untrusted.
    return raw;
  }
  if (parsed === null || typeof parsed !== "object") return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
  const record = parsed as Record<string, unknown>;
  if (message.msg_type === "text" && typeof record.text === "string") return withMentionNames(record.text, message.mentions);
  if (message.msg_type === "post") return flattenPost(record);
  const descriptive = typeof record.text === "string" ? record.text : null;
  return descriptive ?? `[${message.msg_type} message]`;
}

function flattenPost(post: Record<string, unknown>): string {
  // Two shapes occur: the documented body.content form carries title/content at the top level, while a
  // delivered card nests them under a "post" key and then per language. Read whichever is present.
  const nested = post.post;
  const candidates: unknown[] = [
    post,
    post.zh_cn,
    post.en_us,
    typeof nested === "object" && nested !== null ? (nested as Record<string, unknown>).zh_cn : null,
    typeof nested === "object" && nested !== null ? (nested as Record<string, unknown>).en_us : null,
  ];
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== "object") continue;
    const value = candidate as Record<string, unknown>;
    if (typeof value.title !== "string" && !Array.isArray(value.content)) continue;
    const lines: string[] = [];
    if (typeof value.title === "string" && value.title !== "") lines.push(value.title);
    if (Array.isArray(value.content)) {
      for (const paragraph of value.content) {
        if (!Array.isArray(paragraph)) continue;
        const text = paragraph
          .map((part) => (part !== null && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string"
            ? String((part as Record<string, unknown>).text)
            : ""))
          .join("");
        if (text !== "") lines.push(text);
      }
    }
    if (lines.length > 0) return lines.join("\n");
  }
  return "[post message]";
}

/** Replaces @_user_N placeholders with names, mirroring the donor's withMentionNames. */
function withMentionNames(text: string, mentions: LarkMessage["mentions"]): string {
  if (!Array.isArray(mentions) || mentions.length === 0) return text;
  let output = text;
  for (const mention of mentions) {
    if (typeof mention.key !== "string" || mention.key === "") continue;
    const name = typeof mention.name === "string" && mention.name.trim() !== "" ? mention.name.trim() : mention.id ?? mention.key;
    output = output.split(mention.key).join(`@${name}`);
  }
  return output;
}

function isBotMessage(message: LarkMessage, context: LarkNormalizeContext): boolean {
  const sender = message.sender;
  if (BOT_SENDER_TYPES.has((sender.sender_type ?? "").toLowerCase())) return true;
  if (context.botOpenId && sender.id === context.botOpenId) return true;
  if (context.botAppId && (sender.open_bot_id === context.botAppId || sender.id === context.botAppId)) return true;
  return false;
}

export function normalizeLarkMessage(
  message: LarkMessage,
  context: LarkNormalizeContext,
): SourceInboxEvent | null {
  if (!LARK_MESSAGE_ID.test(message.message_id) || !LARK_CHAT_ID.test(message.chat_id)) return null;
  if (isBotMessage(message, context)) return null;

  const threadKey = typeof message.thread_id === "string" && message.thread_id !== ""
    ? `thread:${message.thread_id}`
    : `chat:${message.chat_id}`;
  const revision = message.update_time ?? message.create_time;
  const eventType = message.deleted === true
    ? "message.deleted"
    : message.update_time && message.update_time !== message.create_time
      ? "message.updated"
      : "message.created";
  const externalEventId = `message:${message.message_id}:${eventType}:${revision}`;
  const occurredAt = larkTime(revision);
  const text = readContent(message);
  const digest = sha256(canonicalJson({ message, instanceId: context.instanceId }));

  return {
    id: randomUUID(),
    sourceKind: "feishu",
    sourceInstanceId: context.instanceId,
    externalEventId,
    externalThreadKey: threadKey,
    eventType,
    dedupKey: sha256(canonicalJson({
      instanceId: context.instanceId,
      externalEventId,
      eventType,
    })),
    receivedAt: context.receivedAt,
    actor: {
      id: message.sender.id,
      displayName: clip(message.sender.name ?? message.sender.id, 200),
    },
    title: clip(text === null ? `[${message.msg_type} message]` : text.split("\n")[0] ?? "", MAX_TITLE_LENGTH),
    body: clip(text, MAX_BODY_LENGTH),
    repositoryHint: message.chat_id,
    metadata: {
      chatId: message.chat_id,
      messageId: message.message_id,
      msgType: message.msg_type,
      threadId: message.thread_id ?? null,
      rootId: message.root_id ?? null,
      parentId: message.parent_id ?? null,
      senderType: message.sender.sender_type ?? "user",
      createdAt: larkTime(message.create_time),
      updatedAt: larkTime(revision),
      deleted: message.deleted === true,
      mentions: (message.mentions ?? []).map((mention) => ({ key: mention.key, name: mention.name ?? null, id: mention.id ?? null })),
      payloadDigest: digest,
      untrustedSourceText: true,
    },
    payloadDigest: digest,
  };
}
