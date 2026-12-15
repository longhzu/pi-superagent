import { z } from "zod";

const chatSchema = z.object({
  messages: z.array(z.object({ role: z.enum(["system", "user"]), content: z.string() })),
  max_tokens: z.number().int().positive().max(8192),
  temperature: z.number().min(0).max(2).optional(),
});

export async function requestModelText(input: {
  brokerPort: number;
  token: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  maxTokens?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const payload = chatSchema.parse({ messages: input.messages, max_tokens: input.maxTokens ?? 4096, temperature: 0 });
  const response = await fetch(`http://127.0.0.1:${input.brokerPort}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(payload),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Model broker returned ${response.status}: ${body.slice(0, 500)}`);
  if ((response.headers.get("content-type") ?? "").includes("application/json")) {
    const value = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
    return value.choices?.[0]?.message?.content ?? "";
  }
  let text = "";
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const event = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }> };
    text += event.choices?.[0]?.delta?.content ?? event.choices?.[0]?.message?.content ?? "";
  }
  return text;
}

/** The end of one model turn as the broker reported it. `null` when no end reason was seen. */
export type ModelFinishReason = "stop" | "length" | "content_filter" | "tool_calls" | null;

/**
 * The same request as requestModelText, for a caller that must know how the answer ended. The broker ends a
 * stream it had to cut with finish_reason "length", and that is the only signal that an answer is truncated:
 * a cut stream carries no usage event, so nothing else in the reply says so. requestModelText itself is
 * unchanged and still returns the text alone.
 */
export async function requestModelTextWithFinish(input: {
  brokerPort: number;
  token: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  maxTokens?: number;
  signal?: AbortSignal;
}): Promise<{ text: string; finishReason: ModelFinishReason }> {
  const payload = chatSchema.parse({ messages: input.messages, max_tokens: input.maxTokens ?? 4096, temperature: 0 });
  const response = await fetch(`http://127.0.0.1:${input.brokerPort}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(payload),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Model broker returned ${response.status}: ${body.slice(0, 500)}`);
  const finishReasons: ModelFinishReason[] = [];
  if ((response.headers.get("content-type") ?? "").includes("application/json")) {
    const value = JSON.parse(body) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }> };
    const choice = value.choices?.[0];
    if (choice?.finish_reason) finishReasons.push(choice.finish_reason as ModelFinishReason);
    return { text: choice?.message?.content ?? "", finishReason: finishReasons[0] ?? null };
  }
  let text = "";
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const event = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string }; message?: { content?: string }; finish_reason?: string | null }>;
    };
    const choice = event.choices?.[0];
    text += choice?.delta?.content ?? choice?.message?.content ?? "";
    if (choice?.finish_reason) finishReasons.push(choice.finish_reason as ModelFinishReason);
  }
  return { text, finishReason: finishReasons.at(-1) ?? null };
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(trimmed); }
  catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("Model response did not contain a JSON object.");
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}
