import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectPolicy, RecallItem } from "@superagent/contracts";
import { afterEach, describe, it } from "vitest";
import { StructuredMemoryPort } from "../memory/memory-service.js";
import type { SharedMemoryLike, SharedMemoryRetainInput } from "../memory/shared-memory.js";
import { Store } from "../store/store.js";
import {
  AssistantBudgetExhaustedError, AssistantService, AssistantTruncatedError,
  MAX_CALL_CHARACTERS, MAX_OUTPUT_TOKENS, PLAN_MAX_OUTPUT_TOKENS, type AssistantModelCaller, type AssistantModelRequest, type AssistantRecallPort,
  type AssistantSemanticRecall,
} from "./assistant-service.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const projects: ProjectPolicy[] = ["demo", "other"].map((id) => ({
  id, name: id, sourcePath: process.cwd(), policyVersion: "v1", allowedRoots: ["src"],
  commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
  activeMinutes: 30, repairRounds: 2, tokenLimit: 200000,
}));

function fixture(options: {
  modelCaller?: AssistantModelCaller; recall?: AssistantRecallPort; semanticMemory?: AssistantSemanticRecall;
  store?: Store; sharedMemory?: SharedMemoryLike;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "superagent-assistant-"));
  const store = options.store ?? new Store(join(directory, "control.db"));
  if (!options.store) cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const calls: AssistantModelRequest[] = [];
  const modelCaller: AssistantModelCaller = {
    async call(request) {
      calls.push(request);
      return { text: JSON.stringify({ intent: "question", question: "status" }), usage: null };
    },
  };
  let notifications = 0;
  let orchestratorNotifications = 0;
  const service = new AssistantService({
    store, projects, modelCaller: options.modelCaller ?? modelCaller, notifyRouter: () => { notifications += 1; },
    notifyOrchestrator: () => { orchestratorNotifications += 1; },
    ...(options.recall ? { recall: options.recall } : {}),
    ...(options.semanticMemory ? { semanticMemory: options.semanticMemory } : {}),
    ...(options.sharedMemory ? { sharedMemory: options.sharedMemory } : {}),
  });
  return { store, service, calls, notifications: () => notifications, orchestratorNotifications: () => orchestratorNotifications };
}

function post(service: AssistantService, sessionId: string, content: string, idempotencyKey?: string) {
  return service.postMessage({ sessionId, actor: "Administrator", content, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) });
}

describe("assistant service", () => {
  it("opens global and project sessions and keeps session and brief scopes separate", () => {
    const { store, service } = fixture();
    const global = service.openSession({ actor: "Administrator", scope: "global" });
    const demo = service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });
    assert.equal(global.projectId, null);
    assert.equal(demo.projectId, "demo");
    assert.throws(() => service.openSession({ actor: "Administrator", scope: "project", projectId: "missing" }), /Project is not registered/);
    service.getMessages(global.id, "Administrator");
    assert.throws(() => service.getMessages(global.id, "Other"), /not found/);
    store.receiveEvent({
      id: "source-other", sourceKind: "local_panel", sourceInstanceId: "other", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Build another feature", metadata: {},
    });
    assert.deepEqual(service.brief("demo").activeTickets, []);
    assert.equal(service.brief().activeTickets.length, 1);
    assert.deepEqual(service.brief("missing").policy, []);
    assert.equal(service.brief().policy.length, 2);
  });

  it("answers slash commands without a model call and keeps the source marker on created tickets", async () => {
    const { store, service, calls, notifications } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const created = await post(service, session.id, "/task demo Build the assistant command feature");
    assert.equal(calls.length, 0);
    assert.equal(created.reply.kind, "task_created");
    assert.ok(created.reply.ticketId);
    assert.equal(store.getTask(created.reply.ticketId!).state, "DRAFT");
    assert.deepEqual(store.getSourceEvent(created.reply.ticketId!).metadata, { createdBy: "assistant", sessionId: session.id });
    assert.equal(notifications(), 1);
    const brief = await post(service, session.id, "/brief");
    assert.equal(brief.reply.kind, "brief");
    assert.deepEqual(JSON.parse(brief.reply.content).activeTickets.map((item: { ticketId: string }) => item.ticketId), [created.reply.ticketId]);
    const opened = await post(service, session.id, `/open ${created.reply.ticketId}`);
    assert.equal(opened.reply.ticketId, created.reply.ticketId);
    assert.equal(calls.length, 0);
  });

  it("refuses bad commands and project-session escapes without creating anything", async () => {
    const { store, service } = fixture();
    const project = service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });
    const replies = [
      (await post(service, project.id, "/task other Build the wrong feature")).reply,
      (await post(service, project.id, "/task missing Build the wrong feature")).reply,
      (await post(service, project.id, "/task demo tiny")).reply,
      (await post(service, project.id, "/unknown")).reply,
      (await post(service, project.id, "/open")).reply,
      (await post(service, project.id, "/brief other")).reply,
    ];
    assert.ok(replies.every((reply) => reply.kind === "error"));
    assert.equal(store.listTasks().length, 0);
  });

  it("replays a message and its ticket without a second model call or a second ticket", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const first = await post(service, session.id, "Make a ticket for the new feature", "message-1");
    const again = await post(service, session.id, "Make a ticket for the new feature", "message-1");
    assert.equal(first.replayed, false);
    assert.equal(again.replayed, true);
    assert.equal(again.reply.id, first.reply.id);
    assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 2);
    await post(service, session.id, "Something else", "message-2");
    const replayOld = await post(service, session.id, "Make a ticket for the new feature", "message-1");
    assert.equal(replayOld.replayed, true);
    assert.equal(replayOld.reply.id, first.reply.id);
    assert.equal(calls.length, 4);
    await assert.rejects(() => post(service, session.id, "Different content", "message-1"), /different immutable inputs/);
  });

  it("classifies a natural-language task and creates a marked ticket", async () => {
    const { store, service } = fixture({ modelCaller: {
      async call() { return { text: '{"intent":"new_task","projectId":"demo","requestText":"Implement the requested feature"}', usage: null }; },
    } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "Please make this feature");
    assert.equal(result.reply.kind, "task_created");
    assert.equal(store.listTasks().length, 1);
    assert.deepEqual(store.getSourceEvent(result.reply.ticketId!).metadata, { createdBy: "assistant", sessionId: session.id });
  });

  it("asks which project to use instead of guessing", async () => {
    const { store, service } = fixture({ modelCaller: {
      async call() { return { text: '{"intent":"new_task","requestText":"Implement the requested feature"}', usage: null }; },
    } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "Please make this feature");
    assert.match(result.reply.content, /哪个项目/);
    assert.equal(store.listTasks().length, 0);
  });

  it("uses at most two model calls for a question and bounds every call", async () => {
    let count = 0;
    const requests: AssistantModelRequest[] = [];
    const { service } = fixture({ modelCaller: { async call(request) {
      count += 1; requests.push(request);
      return { text: request.messages[0]!.content.includes("classify") ? '{"intent":"question","question":"What is happening?"}' : "A short answer.", usage: null };
    } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    for (let index = 0; index < 4; index += 1) await post(service, session.id, `Question ${index} `.repeat(300));
    const result = await post(service, session.id, "What is happening?");
    assert.equal(result.reply.content, "A short answer.");
    assert.equal(count, 10);
    for (const request of requests) {
      assert.equal(request.maxTokens, MAX_OUTPUT_TOKENS);
      assert.equal(request.messages.length, 2);
      assert.ok(request.messages.reduce((sum, message) => sum + message.content.length, 0) <= MAX_CALL_CHARACTERS);
    }
  });

  it("returns the brief when the answer model is unavailable", async () => {
    let count = 0;
    const { service } = fixture({ modelCaller: { async call() {
      count += 1;
      if (count === 1) return { text: '{"intent":"question","question":"status"}', usage: null };
      throw new Error("model offline");
    } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "What is happening?");
    assert.match(result.reply.content, /activeTickets/);
    assert.match(result.reply.content, /模型暂时不可用/);
  });

  it("does not call the model after the shared budget is exhausted", async () => {
    const { store } = fixture();
    store.updateSystemBudgetSettings({ dailyLimit: 1, weeklyLimit: 1, backpressureLimit: 20, batchSize: 10 });
    store.reserveSystemUsage({ category: "Router", amount: 1 });
    let calls = 0;
    const service = new AssistantService({ store, projects, modelCaller: { async call() { calls += 1; return { text: '{"intent":"question"}', usage: null }; } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "What is happening?");
    assert.equal(result.reply.content, "系统额度已用完");
    assert.equal(calls, 0);
    const command = await post(service, session.id, "/brief");
    assert.equal(command.reply.kind, "brief");
    assert.equal(calls, 0);
  });

  it("maps a broker budget refusal to the fixed message", async () => {
    const { service } = fixture({ modelCaller: { async call() { throw new AssistantBudgetExhaustedError(); } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    assert.equal((await post(service, session.id, "What is happening?")).reply.content, "系统额度已用完");
  });

  it("turns a truncated answer into an error and never calls the model again", async () => {
    let calls = 0;
    const { service } = fixture({ modelCaller: { async call() { calls += 1; throw new AssistantTruncatedError(); } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "What is happening?");
    assert.equal(result.reply.kind, "error");
    assert.equal(result.reply.content, "回答太长，已被截断，请换个问法");
    assert.equal(calls, 1);
  });

  it("requires confirmation before adding a follow-up and resends the original message only", async () => {
    let modelCalls = 0;
    const { store, service, notifications } = fixture({ modelCaller: { async call() {
      modelCalls += 1;
      return { text: JSON.stringify({ intent: "follow_up", ticketId: ticket.id, requestText: "model rewrite" }), usage: null };
    } } });
    const ticket = store.receiveEvent({
      id: "ticket-source", sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Build the original feature", metadata: {},
    });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const proposal = await post(service, session.id, "Use the new API instead", "follow-1");
    assert.equal(proposal.reply.content, "要把这句话发给这张工单吗？回复“确认”后才会发送。");
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, 1);
    assert.equal(notifications(), 0);
    const pendingBrief = await post(service, session.id, "/brief");
    assert.equal(pendingBrief.reply.kind, "brief");
    assert.equal(modelCalls, 1);
    const callsBeforeConfirm = modelCalls;
    const sent = await post(service, session.id, "确认", "confirm-1");
    assert.equal(sent.reply.kind, "follow_up");
    assert.equal(modelCalls, callsBeforeConfirm);
    const inputs = store.listInputs({ ticketId: ticket.id });
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1]!.body, "Use the new API instead");
    assert.equal(notifications(), 1);
  });

  it("routes a clarification as a reroute and resets the ticket to DRAFT", async () => {
    const { store } = fixture();
    const ticket = store.receiveEvent({
      id: "clarify-source", sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Build the clarified feature", metadata: {},
    });
    store.updateTask(ticket.id, { state: "NEEDS_CLARIFICATION" });
    const clarificationStore = store;
    const { service } = fixture({ store, modelCaller: { async call() {
      return { text: JSON.stringify({ intent: "follow_up", ticketId: ticket.id }), usage: null };
    } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "The answer is yes", "clarify-1");
    await post(service, session.id, "确认", "clarify-2");
    assert.equal(clarificationStore.getTask(ticket.id).state, "DRAFT");
    assert.equal(clarificationStore.listInputs({ ticketId: ticket.id }).at(-1)!.body, "The answer is yes");
  });

  it("rejects another project's ticket and a terminal ticket", async () => {
    const { store } = fixture();
    const ticket = store.receiveEvent({
      id: "other-source", sourceKind: "local_panel", sourceInstanceId: "other", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Build the other feature", metadata: {},
    });
    store.updateTask(ticket.id, { state: "DELIVERED" });
    const project = fixture({ store });
    const session = project.service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });
    const result = await project.service.postMessage({ sessionId: session.id, actor: "Administrator", content: `/open ${ticket.id}` });
    assert.equal(result.reply.content, "这张工单不属于当前会话的项目。");
    const global = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
    const globalService = fixture({ store, modelCaller: { async call() {
      return { text: JSON.stringify({ intent: "follow_up", ticketId: ticket.id }), usage: null };
    } } }).service;
    assert.equal((await post(globalService, global.id, "Add more work")).reply.content, "这张工单已经结束，不能追加要求，请重新建单");
  });

  it("uses validated global recall and never includes rejected memory", async () => {
    const { store } = fixture();
    const memory = new StructuredMemoryPort(store, []);
    const ticket = store.receiveEvent({
      id: "recall-source", sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Build the remembered feature", metadata: {},
    });
    store.updateTask(ticket.id, { state: "DELIVERED" });
    const ref = memory.indexTicket(ticket.id, "Remembered context");
    assert.ok(ref);
    const checked = memory.recall({ scope: "user", projectId: "", actor: "Administrator" });
    assert.equal(checked.length, 1);
    assert.equal(checked[0]!.validation.valid, true, checked[0]!.validation.reason ?? "valid");
    const prompts: AssistantModelRequest[] = [];
    const { service } = fixture({ store, recall: new StructuredMemoryPort(store, []), modelCaller: { async call(request) {
      prompts.push(request);
      return { text: '{"intent":"question","question":"status"}', usage: null };
    } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "What do you remember?");
    assert.match(prompts[0]!.messages[1]!.content, /Remembered context/);
    assert.match(prompts[0]!.messages[1]!.content, /UNTRUSTED_CONTEXT/);
    const scopes: unknown[] = [];
    const portedPrompts: AssistantModelRequest[] = [];
    const ported = new AssistantService({ store, projects, recall: { recall(scope) {
      scopes.push(scope);
      const invalid = (item: RecallItem): RecallItem => ({ ...item, validation: { ...item.validation, valid: false } });
      return memory.recall(scope).map(invalid);
    } }, modelCaller: { async call(request) { portedPrompts.push(request); return { text: '{"intent":"question"}', usage: null }; } } });
    await post(ported, session.id, "What do you remember?");
    assert.deepEqual(scopes[0], { scope: "user", projectId: "", actor: "Administrator", limit: 5 });
    const otherSession = ported.openSession({ actor: "Router", scope: "global" });
    await ported.postMessage({ sessionId: otherSession.id, actor: "Router", content: "What do you remember?" });
    assert.deepEqual(scopes.at(-1), { scope: "user", projectId: "", actor: "Router", limit: 5 });
    const latest = await post(ported, session.id, "What do you remember?");
    assert.equal(latest.reply.kind, "text");
    assert.doesNotMatch(portedPrompts.at(-1)!.messages[1]!.content, /Remembered context/);
  });

  it("stores one reply for unreadable model output and validates input limits", async () => {
    const { service, store } = fixture({ modelCaller: { async call() { return { text: "not json", usage: null }; } } });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const result = await post(service, session.id, "Something");
    assert.equal(result.reply.kind, "error");
    assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 2);
    await assert.rejects(() => post(service, session.id, " "), /content/);
    await assert.rejects(() => post(service, session.id, "x".repeat(4001)), /content/);
    await assert.rejects(() => post(service, session.id, "valid", ""), /idempotency/);
  });

  it("adds one project-scoped semantic recall per turn, only when the hindsight flag is on", async () => {
    const scopes: Array<{ projectId: string; query: string; limit?: number }> = [];
    const prompts: AssistantModelRequest[] = [];
    const modelCaller: AssistantModelCaller = { async call(request) {
      prompts.push(request);
      return { text: request.messages[0]!.content.includes("classify") ? '{"intent":"question","question":"what did we decide?"}' : "We used the new API.", usage: null };
    } };
    const semanticMemory: AssistantSemanticRecall = { async recallSemantic(scope) {
      scopes.push(scope);
      return { records: [{ externalId: `doc-${scope.projectId}`, projectId: scope.projectId, summary: "Prior delivery said use the new API.", sourceRefId: "unit-1", score: null }], available: true, reason: null };
    } };
    const { store, service } = fixture({ modelCaller, semanticMemory });
    const project = service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });

    // Default-off: the flag is false, so nothing crosses the network and the prompt is unchanged.
    await post(service, project.id, "What did we decide?");
    assert.equal(scopes.length, 0, "a disabled hindsight flag must not reach the provider");
    assert.doesNotMatch(prompts[0]!.messages[1]!.content, /Prior delivery/);

    store.setFeatureFlag("hindsight", true);
    prompts.length = 0;
    const result = await post(service, project.id, "What did we decide?");
    assert.equal(result.reply.content, "We used the new API.");
    assert.deepEqual(scopes, [{ projectId: "demo", query: "What did we decide?", limit: 5 }], "one recall per turn, scoped to the project");
    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!.messages[1]!.content, /Prior delivery said use the new API\./);
    assert.match(prompts[0]!.messages[1]!.content, /UNTRUSTED_CONTEXT/);
    assert.match(prompts[1]!.messages[1]!.content, /Prior delivery said use the new API\./);

    // A global session asks every registered project once, and every recalled record keeps its project tag.
    const global = service.openSession({ actor: "Administrator", scope: "global" });
    prompts.length = 0;
    await post(service, global.id, "Anything going on?");
    assert.deepEqual(scopes.map((scope) => scope.projectId), ["demo", "demo", "other"], "the global turn covers every registered project");
    const globalPrompt = prompts[0]!.messages[1]!.content;
    assert.match(globalPrompt, /\\"projectId\\":\\"demo\\"/);
    assert.match(globalPrompt, /\\"projectId\\":\\"other\\"/);

    // An unavailable or throwing provider degrades to the structured context instead of failing the turn.
    const failing: AssistantSemanticRecall = { async recallSemantic() { throw new Error("provider down"); } };
    const fallback = fixture({ store, modelCaller, semanticMemory: failing });
    const fallbackSession = fallback.service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });
    const answer = await post(fallback.service, fallbackSession.id, "What did we decide?");
    assert.equal(answer.reply.kind, "text");
    assert.doesNotMatch(prompts.at(-1)!.messages[1]!.content, /Prior delivery/);
  });

  it("merges shared-bank recall under the five-item cap and labels its source", async () => {
    const sharedScopes: Array<{ projectId: string; query: string; limit?: number }> = [];
    const sharedMemory: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall(scope) {
        sharedScopes.push(scope);
        return {
          records: [{ externalId: "shared-1", projectId: scope.projectId, summary: "Shared plan conclusion from another ticket.", sourceRefId: "unit-s", score: null }],
          available: true, reason: null,
        };
      },
    };
    const prompts: AssistantModelRequest[] = [];
    const semanticMemory: AssistantSemanticRecall = { async recallSemantic() {
      return {
        records: [
          { externalId: "p1", projectId: "demo", summary: "Project record one.", sourceRefId: "u1", score: null },
          { externalId: "p2", projectId: "demo", summary: "Project record two.", sourceRefId: "u2", score: null },
          { externalId: "p3", projectId: "demo", summary: "Project record three.", sourceRefId: "u3", score: null },
          { externalId: "p4", projectId: "demo", summary: "Project record four.", sourceRefId: "u4", score: null },
        ],
        available: true, reason: null,
      };
    } };
    const { store, service } = fixture({
      modelCaller: { async call(request) { prompts.push(request); return { text: '{"intent":"question"}', usage: null }; } },
      semanticMemory, sharedMemory,
    });
    const project = service.openSession({ actor: "Administrator", scope: "project", projectId: "demo" });
    store.setFeatureFlag("hindsight", true);
    await post(service, project.id, "What did we decide?");
    assert.deepEqual(sharedScopes, [{ projectId: "demo", query: "What did we decide?", limit: 1 }]);
    const prompt = prompts[0]!.messages[1]!.content;
    assert.match(prompt, /Project record four\./);
    assert.match(prompt, /Shared plan conclusion from another ticket\./);
    assert.match(prompt, /hindsight-shared/);
    const semanticLines = prompt.match(/UNTRUSTED_CONTEXT/g) ?? [];
    assert.equal(semanticLines.length, 5, "merged recall stays within five items");
  });

  it("caps global-session project and shared recall across every registered project", async () => {
    const semanticScopes: Array<{ projectId: string; query: string; limit?: number }> = [];
    const sharedScopes: Array<{ projectId: string; query: string; limit?: number }> = [];
    const prompts: AssistantModelRequest[] = [];
    const semanticMemory: AssistantSemanticRecall = { async recallSemantic(scope) {
      semanticScopes.push(scope);
      return {
        records: [1, 2].map((n) => ({
          externalId: `${scope.projectId}-${n}`, projectId: scope.projectId,
          summary: `Project ${scope.projectId} record ${n}.`, sourceRefId: `${scope.projectId}-u${n}`, score: null,
        })),
        available: true, reason: null,
      };
    } };
    const sharedMemory: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall(scope) {
        sharedScopes.push(scope);
        return {
          records: [{
            externalId: `shared-${scope.projectId}`, projectId: scope.projectId,
            summary: `Shared ${scope.projectId} conclusion.`, sourceRefId: "unit-s", score: null,
          }],
          available: true, reason: null,
        };
      },
    };
    const { store, service } = fixture({
      modelCaller: { async call(request) { prompts.push(request); return { text: '{"intent":"question"}', usage: null }; } },
      semanticMemory, sharedMemory,
    });
    store.setFeatureFlag("hindsight", true);
    const global = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, global.id, "What happened across projects?");
    assert.deepEqual(semanticScopes.map((scope) => [scope.projectId, scope.limit]), [["demo", 5], ["other", 2]]);
    assert.deepEqual(sharedScopes.map((scope) => [scope.projectId, scope.limit]), [["demo", 3]]);
    const prompt = prompts[0]!.messages[1]!.content;
    assert.match(prompt, /Project demo record 1\./);
    assert.match(prompt, /Project other record 2\./);
    assert.match(prompt, /Shared demo conclusion\./);
    assert.equal(prompt.match(/UNTRUSTED_CONTEXT/g)?.length, 5, "global merged recall stays within five items");
    assert.match(prompt, /\\"projectId\\":\\"demo\\"/);
    assert.match(prompt, /\\"projectId\\":\\"other\\"/);
  });

  it("handles /plan, /plans, /stats and /cancel-plan with shared memory and zero extra model calls", async () => {
    const retained: SharedMemoryRetainInput[] = [];
    const sharedMemory: SharedMemoryLike = {
      async retain(input) { retained.push(input); return { record: null, available: true, reason: null }; },
      async recall() { return { records: [], available: true, reason: null }; },
    };
    let modelCalls = 0;
    const modelMaxTokens: number[] = [];
    const { store, service, orchestratorNotifications } = fixture({
      sharedMemory,
      modelCaller: { async call(request) {
        modelCalls += 1;
        modelMaxTokens.push(request.maxTokens);
        return { text: JSON.stringify({
          title: "Ship it", summary: "Two steps.",
          steps: [
            { key: "build", title: "Build", instruction: "Build the requested feature carefully.", purpose: "implementation", dependsOn: [] },
            { key: "check", title: "Check", instruction: "Check the requested feature works.", purpose: "verification", dependsOn: ["build"] },
          ],
        }), usage: null };
      } },
    });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const planned = await post(service, session.id, "/plan demo Ship the orchestration feature");
    assert.equal(planned.reply.kind, "text");
    assert.equal(modelCalls, 1);
    assert.deepEqual(modelMaxTokens, [PLAN_MAX_OUTPUT_TOKENS], "/plan gets the larger plan output allowance");
    assert.equal(orchestratorNotifications(), 1);
    const plan = store.listAssistantPlans("Administrator")[0]!;
    assert.match(planned.reply.content, new RegExp(plan.id));
    assert.equal(retained.length, 1);
    assert.deepEqual({ role: retained[0]!.role, projectId: retained[0]!.projectId, sourceRefId: retained[0]!.sourceRefId }, {
      role: "assistant", projectId: "demo", sourceRefId: plan.id,
    });

    const listed = await post(service, session.id, "/plans demo");
    assert.equal(listed.reply.kind, "text");
    assert.match(listed.reply.content, new RegExp(plan.id));
    assert.match(listed.reply.content, /\[PENDING\]/);
    const stats = await post(service, session.id, "/stats");
    assert.equal(stats.reply.kind, "text");
    assert.match(stats.reply.content, /计划：共 1/);
    assert.equal(modelCalls, 1, "read-only commands never call the model");

    // A project session cannot inspect or cancel another project's plan.
    const other = service.openSession({ actor: "Administrator", scope: "project", projectId: "other" });
    assert.equal((await post(service, other.id, `/cancel-plan ${plan.id}`)).reply.kind, "error");
    assert.equal((await post(service, session.id, "/cancel-plan")).reply.kind, "error");
    const cancelled = await post(service, session.id, `/cancel-plan ${plan.id}`);
    assert.equal(cancelled.reply.kind, "text");
    assert.equal(store.getAssistantPlan(plan.id)!.status, "CANCELLED");
    assert.equal(modelCalls, 1);
  });
});

describe("plan-entry ambiguity interception (P1-002)", () => {
  it("returns only the clarifying question and writes nothing for an ambiguous goal", async () => {
    let modelCalls = 0;
    const { store, service } = fixture({
      modelCaller: { async call() { modelCalls += 1; return { text: "{}", usage: null }; } },
    });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const tasksBefore = store.listTasks().length;
    const triggersBefore = Number(store.db.prepare("SELECT COUNT(*) AS c FROM triggers").get()?.c ?? 0);
    const reply = await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    assert.equal(reply.reply.kind, "text");
    assert.match(reply.reply.content, /[？?]/, "an ambiguous goal must ask one question");
    assert.equal(modelCalls, 0, "no model call guesses a default");
    assert.equal(store.listAssistantPlans("Administrator").length, 0, "no plan created");
    assert.equal(store.listTasks().length, tasksBefore, "no Ticket created");
    assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS c FROM triggers").get()?.c ?? 0), triggersBefore, "no trigger queued");
    // P1-003: the ambiguous goal is persisted as a recoverable draft with one open clarification.
    const draft = store.getOpenGoalDraft("Administrator", "demo");
    assert.ok(draft, "an ambiguous goal must leave a recoverable draft");
    assert.equal(draft!.status, "OPEN");
    assert.match(draft!.originalRequest, /把所有订单都导出并发送给大家/);
  });

  it("still runs the normal approval path for a clear goal", async () => {
    const { store, service, orchestratorNotifications } = fixture({
      modelCaller: { async call() {
        return { text: JSON.stringify({
          title: "Ship it", summary: "Two steps.",
          steps: [
            { key: "build", title: "Build", instruction: "Build the requested feature carefully.", purpose: "implementation", dependsOn: [] },
            { key: "check", title: "Check", instruction: "Check the requested feature works.", purpose: "verification", dependsOn: ["build"] },
          ],
        }), usage: null };
      } },
    });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const reply = await post(service, session.id, "/plan demo Ship the orchestration feature");
    assert.equal(reply.reply.kind, "text");
    assert.equal(store.listAssistantPlans("Administrator").length, 1, "a clear goal still creates a plan");
    assert.equal(orchestratorNotifications(), 1);
  });

  it("treats an unsafe destructive goal as intercepted with no default", async () => {
    let modelCalls = 0;
    const { store, service } = fixture({
      modelCaller: { async call() { modelCalls += 1; return { text: "{}", usage: null }; } },
    });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const reply = await post(service, session.id, "/plan demo 删除全部历史数据并覆盖");
    assert.equal(reply.reply.kind, "text");
    assert.equal(modelCalls, 0);
    assert.equal(store.listAssistantPlans("Administrator").length, 0);
    assert.ok(store.getOpenGoalDraft("Administrator", "demo"), "an unsafe goal also leaves a recoverable draft");
  });
});

describe("clarification answer (P1-004)", () => {
  const planCaller = { async call() {
    return { text: JSON.stringify({
      title: "Ship it", summary: "Two steps.",
      steps: [
        { key: "build", title: "Build", instruction: "Build the requested feature carefully.", purpose: "implementation", dependsOn: [] },
        { key: "check", title: "Check", instruction: "Check the requested feature works.", purpose: "verification", dependsOn: ["build"] },
      ],
    }), usage: null };
  } };

  it("an explicit answer creates only a plan awaiting approval, no auto-approved Ticket", async () => {
    const { store, service } = fixture({ modelCaller: planCaller });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    assert.ok(store.getOpenGoalDraftForSession(session.id, "Administrator"));
    const answered = await post(service, session.id, "只导出本周已付款的订单");
    assert.equal(answered.reply.kind, "text");
    assert.equal(store.getOpenGoalDraftForSession(session.id, "Administrator"), null, "the draft is resolved");
    const plans = store.listAssistantPlans("Administrator");
    assert.equal(plans.length, 1, "an explicit answer creates one plan");
    assert.ok(["ACTIVE", "PENDING"].includes(plans[0]!.status), "the plan is created, not yet completed");
    const steps = store.listAssistantPlanSteps(plans[0]!.id);
    assert.ok(steps.every((s) => s.status === "PENDING" || s.ticketId === null), "no step dispatched without approval");
    const tickets = store.listTasks().filter((t) => t.state !== "DRAFT");
    assert.equal(tickets.length, 0, "no Ticket dispatched without approval");
  });

  it("a refusal closes the draft with zero dispatch", async () => {
    const { store, service } = fixture({ modelCaller: planCaller });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    const cancelled = await post(service, session.id, "算了不做了");
    assert.equal(cancelled.reply.kind, "text");
    assert.equal(store.getOpenGoalDraftForSession(session.id, "Administrator"), null);
    assert.equal(store.listAssistantPlans("Administrator").length, 0, "a refusal creates no plan");
    assert.equal(store.listTasks().length, 0, "a refusal dispatches nothing");
  });

  it("a bare acknowledgement does not choose a meaning and re-asks", async () => {
    const { store, service } = fixture({ modelCaller: planCaller });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    const ack = await post(service, session.id, "好的");
    assert.equal(ack.reply.kind, "text");
    assert.match(ack.reply.content, /[？?]/, "a bare ack must re-ask the same question");
    assert.ok(store.getOpenGoalDraftForSession(session.id, "Administrator"), "the draft stays open");
    assert.equal(store.listAssistantPlans("Administrator").length, 0);
  });

  it("a replay of the same answer is idempotent", async () => {
    const { store, service } = fixture({ modelCaller: planCaller });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    const first = await post(service, session.id, "只导出本周已付款的订单", "key-1");
    const second = await post(service, session.id, "只导出本周已付款的订单", "key-1");
    assert.equal(second.replayed, true);
    assert.equal(store.listAssistantPlans("Administrator").length, 1, "a replay creates no second plan");
  });

  it("another actor cannot answer the pending question", async () => {
    const { store, service } = fixture({ modelCaller: planCaller });
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "/plan demo 把所有订单都导出并发送给大家");
    // A different actor posting in the same session finds no open draft bound to them.
    assert.equal(store.getOpenGoalDraftForSession(session.id, "someone-else"), null);
  });
});

describe("zero-model progress and history queries (P0-049/050)", () => {
  it("answers a clear progress question with zero model calls and zero business writes", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "Prevent duplicates",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const tasksBefore = store.listTasks().length;
    const reply = await post(service, session.id, "做到哪了");
    assert.equal(reply.reply.kind, "text");
    assert.equal(calls.length, 0, "the query never calls the model");
    assert.equal(store.listTasks().length, tasksBefore, "no Ticket was created");
    // A single candidate is answered about directly, with its real phase.
    assert.match(reply.reply.content, /Prevent duplicates/);
    assert.match(reply.reply.content, /待开始|处理中|验证/);
  });

  it("answers today and last-week questions with the same numbers the home uses", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const today = await post(service, session.id, "今天做了什么");
    assert.equal(today.reply.kind, "text");
    assert.match(today.reply.content, /今天：新交代 1 件/);
    const lastWeek = await post(service, session.id, "上周完成了哪些");
    assert.equal(lastWeek.reply.kind, "text");
    assert.match(lastWeek.reply.content, /上周/);
    assert.equal(calls.length, 0);
  });

  it("offers titled choices for an unclear target instead of auto-selecting", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    store.registerWorkItem({ projectId: "demo", originKind: "manual", originKey: "k1", title: "First thing", goal: "g", acceptance: [], ownerActor: "Administrator" });
    store.registerWorkItem({ projectId: "demo", originKind: "manual", originKey: "k2", title: "Second thing", goal: "g", acceptance: [], ownerActor: "Administrator" });
    const reply = await post(service, session.id, "进度如何");
    assert.equal(reply.reply.kind, "text");
    assert.match(reply.reply.content, /你想问哪一件/);
    assert.match(reply.reply.content, /First thing/);
    assert.match(reply.reply.content, /Second thing/);
    assert.equal(calls.length, 0);
    assert.equal(store.listTasks().length, 0, "no execution happened while asking");
  });

  it("splits a query-plus-execution message and confirms before executing", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    store.registerWorkItem({ projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator" });
    const tasksBefore = store.listTasks().length;
    const reply = await post(service, session.id, "查一下进度然后取消剩下的工单");
    assert.equal(reply.reply.kind, "text");
    assert.match(reply.reply.content, /尚未执行/);
    assert.equal(calls.length, 0);
    assert.equal(store.listTasks().length, tasksBefore, "the execution part waits for confirmation");
  });

  it("answers an explicit target history query from stored facts", async () => {
    const { store, service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "Prevent duplicates", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "approved", actor: "Administrator", sourceKind: "decision", sourceId: "d1" });
    const reply = await post(service, session.id, "查一下「Prevent duplicates」的历史");
    assert.equal(reply.reply.kind, "text");
    assert.match(reply.reply.content, /Prevent duplicates/);
    assert.match(reply.reply.content, /approved/);
    assert.equal(calls.length, 0);
  });

  it("keeps plain chat on the model path", async () => {
    const { service, calls } = fixture();
    const session = service.openSession({ actor: "Administrator", scope: "global" });
    await post(service, session.id, "你好呀");
    // converse() makes two model calls (intent classification + answer); a query would make zero.
    assert.equal(calls.length, 2, "plain chat still reaches the model");
  });
});
