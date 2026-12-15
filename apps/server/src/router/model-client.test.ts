import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, it } from "vitest";
import { requestModelText, requestModelTextWithFinish } from "./model-client.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

/** A stand-in for the Broker. It answers every request the way `reply` says and keeps what it was asked. */
async function fakeBroker(reply: (response: ServerResponse) => void): Promise<{
  port: number;
  requests: Array<Record<string, unknown>>;
  authorization: Array<string | undefined>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const authorization: Array<string | undefined> = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      authorization.push(request.headers.authorization);
      reply(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in Broker reported no port.");
  return { port: address.port, requests, authorization };
}

function sse(frames: string): (response: ServerResponse) => void {
  return (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(frames);
  };
}

const messages = [{ role: "system" as const, content: "Answer briefly." }, { role: "user" as const, content: "Say hello." }];

describe("model client", () => {
  it("reads a plain JSON answer and reports how it ended", async () => {
    const broker = await fakeBroker((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }));
    });
    assert.deepEqual(await requestModelTextWithFinish({ brokerPort: broker.port, token: "secret", messages }), { text: "hello", finishReason: "stop" });
    assert.equal(await requestModelText({ brokerPort: broker.port, token: "secret", messages }), "hello");
  });

  it("reads a streamed answer and keeps the end reason the broker sent last", async () => {
    // What the Broker writes when it cuts a stream: a normal end of turn whose only mark is finish_reason "length".
    const cut = await fakeBroker(sse('data: {"choices":[{"delta":{"content":"he"}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'));
    assert.deepEqual(await requestModelTextWithFinish({ brokerPort: cut.port, token: "secret", messages }), { text: "hello", finishReason: "length" });
    const whole = await fakeBroker(sse('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    assert.deepEqual(await requestModelTextWithFinish({ brokerPort: whole.port, token: "secret", messages }), { text: "hello", finishReason: "stop" });
    // The plain call still returns the text alone, cut or not.
    assert.equal(await requestModelText({ brokerPort: cut.port, token: "secret", messages }), "hello");
  });

  it("reports no end reason when the stream carried none", async () => {
    const silent = await fakeBroker(sse('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'));
    assert.deepEqual(await requestModelTextWithFinish({ brokerPort: silent.port, token: "secret", messages }), { text: "hello", finishReason: null });
  });

  it("sends the request exactly as requestModelText does", async () => {
    const broker = await fakeBroker(sse('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    await requestModelTextWithFinish({ brokerPort: broker.port, token: "secret", messages, maxTokens: 777 });
    await requestModelTextWithFinish({ brokerPort: broker.port, token: "secret", messages });
    assert.deepEqual(broker.authorization, ["Bearer secret", "Bearer secret"]);
    assert.deepEqual(broker.requests, [
      { messages, max_tokens: 777, temperature: 0 },
      { messages, max_tokens: 4096, temperature: 0 },
    ]);
  });

  it("fails the same way when the broker refuses the call", async () => {
    const broker = await fakeBroker((response) => {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "system_budget_exhausted" }));
    });
    await assert.rejects(requestModelTextWithFinish({ brokerPort: broker.port, token: "secret", messages }), /Model broker returned 429/);
  });
});
