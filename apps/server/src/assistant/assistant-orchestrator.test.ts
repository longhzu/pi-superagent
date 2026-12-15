import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProjectPolicy, SourceEvent, TaskProposal } from "@superagent/contracts";
import { afterEach, describe, it } from "vitest";
import { AssistantService, type AssistantModelCaller, type AssistantModelRequest } from "./assistant-service.js";
import { AssistantOrchestrator, stepStatusForTicketState } from "./assistant-orchestrator.js";
import { RouterCoordinator } from "../router/router-coordinator.js";
import type { ProposalRouter } from "../router/router.js";
import { Store } from "../store/store.js";
import type { SharedMemoryLike, SharedMemoryRetainInput } from "../memory/shared-memory.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function gitSource(): string {
  const source = mkdtempSync(path.join(tmpdir(), "superagent-plan-git-"));
  execFileSync("git", ["init", "-q"], { cwd: source });
  execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--allow-empty", "-q", "-m", "init"], { cwd: source });
  return source;
}

function policy(id: string, sourcePath: string): ProjectPolicy {
  return {
    id, name: id, sourcePath, policyVersion: "v1", allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    activeMinutes: 30, repairRounds: 2, tokenLimit: 200000,
  };
}

function fixture(options: { sharedMemory?: SharedMemoryLike; modelTexts?: string[] } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "superagent-orchestrator-"));
  const store = new Store(path.join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const source = gitSource();
  const projects = [policy("demo", source)];
  const calls: AssistantModelRequest[] = [];
  const texts = [...(options.modelTexts ?? [])];
  const modelCaller: AssistantModelCaller = {
    async call(request) {
      calls.push(request);
      const text = texts.shift();
      if (text === undefined) throw new Error("Unexpected model call.");
      return { text, usage: null };
    },
  };
  const service = new AssistantService({
    store, projects, modelCaller,
    ...(options.sharedMemory ? { sharedMemory: options.sharedMemory } : {}),
  });
  const orchestrator = new AssistantOrchestrator({
    store, ...(options.sharedMemory ? { sharedMemory: options.sharedMemory } : {}), tickMs: 60000,
  });
  return { store, service, orchestrator, calls, projects, source };
}

function planJson(steps: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    title: "Ship the assistant feature", summary: "A short plan.", steps, ...extra,
  });
}

const goodSteps = [
  { key: "implement", title: "Implement", instruction: "Implement the requested assistant feature.", purpose: "implementation", dependsOn: [] },
  { key: "verify", title: "Verify", instruction: "Verify the assistant feature with the checks.", purpose: "verification", dependsOn: ["implement"] },
];

async function createPlan(fx: ReturnType<typeof fixture>, options: { projectId?: string } = {}) {
  fx.store.setFeatureFlag("assistant", true);
  fx.store.setFeatureFlag("assistantOrchestrator", true);
  const session = fx.service.openSession({ actor: "Administrator", scope: "global" });
  const reply = await fx.service.postMessage({
    sessionId: session.id, actor: "Administrator",
    content: `/plan ${options.projectId ?? "demo"} Build the assistant orchestration feature`,
  });
  const plan = fx.store.listAssistantPlans("Administrator")[0];
  if (plan) return { plan, reply, sessionId: session.id };
  return { plan: null as never, reply, sessionId: session.id };
}

function submittedEvent(store: Store, ticketId: string): SourceEvent {
  return store.getSourceEvent(ticketId);
}

function setState(store: Store, ticketId: string, state: Parameters<Store["updateTask"]>[1]["state"] & string) {
  store.updateTask(ticketId, { state });
}

describe("assistant plan validation through /plan", () => {
  it("accepts a well-formed plan, persists it and calls the model once", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan, reply, sessionId } = await createPlan(fx);
    assert.ok(plan, `plan, reply=${JSON.stringify(reply)}`);
    assert.equal(fx.calls.length, 1);
    assert.equal(plan.status, "ACTIVE");
    assert.equal(plan.sessionId, sessionId);
    assert.equal(plan.projectId, "demo");
    assert.equal(reply.reply.kind, "text");
    assert.match(reply.reply.content, new RegExp(plan.id));
    assert.deepEqual(fx.store.listAssistantPlanSteps(plan.id).map((step) => [step.stepKey, step.status]), [
      ["implement", "PENDING"], ["verify", "PENDING"],
    ]);
  });

  it("rejects model-injected fields, extra keys, cycles, unknown dependencies, >7 steps and bad keys", async () => {
    const badOutputs = [
      planJson(goodSteps, { projectId: "other" }),
      planJson([{ ...goodSteps[0], capability: "shell" }]),
      planJson([{ ...goodSteps[0], dependsOn: ["implement"] }]),
      planJson([goodSteps[0]!, { ...goodSteps[1]!, dependsOn: ["missing"] }]),
      planJson([
        { key: "a", title: "A", instruction: "First step of the cycle.", purpose: "analysis", dependsOn: ["b"] },
        { key: "b", title: "B", instruction: "Second step of the cycle.", purpose: "analysis", dependsOn: ["a"] },
      ]),
      planJson(Array.from({ length: 8 }, (_, index) => ({
        key: `s${index}`, title: "Step", instruction: "Do the requested step correctly.", purpose: "implementation", dependsOn: [],
      }))),
      planJson([{ ...goodSteps[0], key: "Bad Key" }]),
      planJson([{ ...goodSteps[0], purpose: "execute" }]),
    ];
    for (const output of badOutputs) {
      const fx = fixture({ modelTexts: [output] });
      const { plan, reply } = await createPlan(fx);
      assert.equal(plan, null, `unexpected plan for ${output}`);
      assert.equal(reply.reply.kind, "error");
      assert.equal(fx.calls.length, 1);
      assert.equal(fx.store.listAssistantPlans("Administrator").length, 0);
    }
  });
});

describe("assistant orchestrator", () => {
  it("does nothing while either flag is off", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    fx.store.setFeatureFlag("assistantOrchestrator", false);
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "PENDING");
    assert.equal(fx.store.listTasks().length, 0);
    fx.store.setFeatureFlag("assistantOrchestrator", true);
    fx.store.setFeatureFlag("assistant", false);
    await fx.orchestrator.tick();
    assert.equal(fx.store.listTasks().length, 0);
  });

  it("dispatches step 1 only, waits for approval with zero model calls, and dispatches step 2 after delivery", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    assert.equal(fx.calls.length, 1);
    await fx.orchestrator.tick();
    await fx.orchestrator.tick();
    assert.equal(fx.calls.length, 1, "orchestration ticks never call a model");
    const firstSteps = fx.store.listAssistantPlanSteps(plan.id);
    assert.equal(firstSteps[0]!.status, "AWAITING_APPROVAL");
    assert.ok(firstSteps[0]!.ticketId);
    assert.equal(firstSteps[1]!.status, "PENDING");
    assert.equal(firstSteps[1]!.ticketId, null);
    const tickets = fx.store.listTasks();
    assert.equal(tickets.length, 1);
    const ticketId = firstSteps[0]!.ticketId!;
    assert.equal(tickets[0]!.state, "DRAFT");
    const event = submittedEvent(fx.store, ticketId);
    assert.deepEqual(event.metadata, {
      createdBy: "assistant", sessionId: plan.sessionId, planId: plan.id, stepId: firstSteps[0]!.id, stepKey: "implement",
    });
    assert.equal(event.id, `assistant-plan-${plan.id}-implement`);
    // Waiting on a Ticket (its normal DRAFT/AWAITING_CONFIRMATION lifecycle) costs no model call and no retry.
    for (let index = 0; index < 3; index += 1) await fx.orchestrator.tick();
    assert.equal(fx.store.listTasks().length, 1);
    assert.equal(fx.calls.length, 1);

    setState(fx.store, ticketId, "AWAITING_CONFIRMATION");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "AWAITING_APPROVAL");
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[1]!.status, "PENDING");

    setState(fx.store, ticketId, "RUNNING");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "RUNNING");
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[1]!.status, "PENDING");

    setState(fx.store, ticketId, "DELIVERED");
    await fx.orchestrator.tick();
    const afterDelivery = fx.store.listAssistantPlanSteps(plan.id);
    assert.equal(afterDelivery[0]!.status, "SUCCEEDED");
    assert.equal(afterDelivery[1]!.status, "AWAITING_APPROVAL");
    assert.ok(afterDelivery[1]!.ticketId);
    assert.notEqual(afterDelivery[1]!.ticketId, ticketId);
    assert.equal(fx.store.listTasks().length, 2);
    assert.equal(fx.store.getSourceEvent(afterDelivery[1]!.ticketId!).id, `assistant-plan-${plan.id}-verify`);

    // Step 2 delivered finishes the plan with all its events in order.
    setState(fx.store, afterDelivery[1]!.ticketId!, "DELIVERED");
    await fx.orchestrator.tick();
    assert.equal(fx.store.getAssistantPlan(plan.id)!.status, "COMPLETED");
    const types = fx.store.listAssistantPlanEvents(plan.id).map((event) => event.type);
    assert.equal(types[0], "plan_created");
    for (const expected of ["step_ready", "step_dispatched", "step_status_changed", "plan_completed"]) {
      assert.ok(types.includes(expected), `missing plan event ${expected}`);
    }
    assert.equal(types.at(-1), "plan_completed");
    assert.equal(fx.calls.length, 1, "the whole plan ran without another model call");
  });

  it("is idempotent across a crash between submit and local update (fixed event id)", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    await fx.orchestrator.tick();
    const [first] = fx.store.listAssistantPlanSteps(plan.id);
    assert.ok(first?.ticketId);
    // Simulate a crash after the Ticket existed but before the step row recorded it.
    fx.store.updateAssistantPlanStep(first.id, { ticketId: null, status: "READY" });
    await fx.orchestrator.tick();
    assert.equal(fx.store.listTasks().length, 1, "the retry got the same Ticket back instead of creating a second");
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.ticketId, first.ticketId);
  });

  it("maps ticket states monotonically and never moves a step backwards", async () => {
    assert.equal(stepStatusForTicketState("DRAFT"), "AWAITING_APPROVAL");
    assert.equal(stepStatusForTicketState("AWAITING_CONFIRMATION"), "AWAITING_APPROVAL");
    assert.equal(stepStatusForTicketState("NEEDS_CLARIFICATION"), "WAITING_CLARIFICATION");
    assert.equal(stepStatusForTicketState("QUEUED"), "RUNNING");
    assert.equal(stepStatusForTicketState("RUNNING"), "RUNNING");
    assert.equal(stepStatusForTicketState("DELIVERED"), "SUCCEEDED");
    assert.equal(stepStatusForTicketState("FAILED"), "FAILED");
    assert.equal(stepStatusForTicketState("CANCELLED"), "FAILED");
    assert.equal(stepStatusForTicketState("BUDGET_EXHAUSTED"), "FAILED");

    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    await fx.orchestrator.tick();
    const ticketId = fx.store.listAssistantPlanSteps(plan.id)[0]!.ticketId!;
    setState(fx.store, ticketId, "NEEDS_CLARIFICATION");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "WAITING_CLARIFICATION");
    setState(fx.store, ticketId, "RUNNING");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "RUNNING");
    // A late stale read of an earlier state must not regress the step.
    setState(fx.store, ticketId, "AWAITING_CONFIRMATION");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "RUNNING");
  });

  it("propagates failure to dependent steps and fails the plan, retaining one shared-memory conclusion", async () => {
    const retained: SharedMemoryRetainInput[] = [];
    const sharedMemory: SharedMemoryLike = {
      async retain(input) {
        retained.push(input);
        return { record: null, available: true, reason: null };
      },
      async recall() { return { records: [], available: true, reason: null }; },
    };
    const fx = fixture({ modelTexts: [planJson(goodSteps)], sharedMemory });
    const { plan } = await createPlan(fx);
    await fx.orchestrator.tick();
    const ticketId = fx.store.listAssistantPlanSteps(plan.id)[0]!.ticketId!;
    setState(fx.store, ticketId, "FAILED");
    await fx.orchestrator.tick();
    assert.equal(fx.store.getAssistantPlan(plan.id)!.status, "FAILED");
    assert.deepEqual(fx.store.listAssistantPlanSteps(plan.id).map((step) => step.status), ["FAILED", "SKIPPED"]);
    assert.equal(fx.store.listTasks().length, 1, "a failed step never retries automatically");
    const events = fx.store.listAssistantPlanEvents(plan.id);
    assert.ok(events.some((event) => event.type === "step_skipped"));
    assert.ok(events.some((event) => event.type === "plan_failed"));
    assert.ok(events.some((event) => event.type === "shared_memory_retained"));
    const conclusions = () => retained.filter((input) => input.sourceRefId === `plan-conclusion-${plan.id}`);
    assert.equal(conclusions().length, 1);
    assert.equal(conclusions()[0]!.role, "assistant");
    // Further ticks keep the terminal plan terminal and never write the conclusion again.
    await fx.orchestrator.tick();
    assert.equal(conclusions().length, 1);
  });

  it("cancels undispatched steps without touching in-flight Tickets", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    await fx.orchestrator.tick();
    const ticketId = fx.store.listAssistantPlanSteps(plan.id)[0]!.ticketId!;
    fx.store.cancelAssistantPlan(plan.id, "Administrator");
    await fx.orchestrator.tick();
    assert.equal(fx.store.getAssistantPlan(plan.id)!.status, "CANCELLED");
    assert.deepEqual(fx.store.listAssistantPlanSteps(plan.id).map((step) => [step.status, step.ticketId]), [
      ["AWAITING_APPROVAL", ticketId], ["SKIPPED", null],
    ]);
    assert.equal(fx.store.getTask(ticketId).state, "DRAFT");
    assert.equal(fx.store.listTasks().length, 1);
  });

  it("keeps full-access auto-start capped at three starts per epoch when dispatching a four-step plan", async () => {
    const fourSteps = Array.from({ length: 4 }, (_, index) => ({
      key: `step-${index}`, title: `Step ${index}`, instruction: `Implement independent step number ${index} of the feature.`,
      purpose: "implementation", dependsOn: [],
    }));
    const fx = fixture({ modelTexts: [planJson(fourSteps)] });
    const { plan } = await createPlan(fx);
    fx.store.setFeatureFlag("persistentRouter", true);
    fx.store.setFullAccessGrant("demo", true, "Administrator");
    await fx.orchestrator.tick();
    assert.equal(fx.store.listTasks().length, 4);
    class StubRouter implements ProposalRouter {
      async route(ticketId: string): Promise<TaskProposal> {
        return this.propose(ticketId);
      }
      async propose(ticketId: string): Promise<TaskProposal> {
        return {
          goal: `Complete ${ticketId}`, audience: "Operators", includedScope: ["src"], excludedScope: [],
          allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }],
          risks: [], ambiguities: [], steps: ["Edit", "Check"],
        };
      }
    }
    const coordinator = new RouterCoordinator(fx.store, new StubRouter(), 60000, 20, fx.projects);
    const result = await coordinator.tick();
    assert.equal(result.processed, 4);
    // tryAutoStart is fire-and-forget (it shells out to git), so wait for the epoch cap to settle and for the
    // refused fourth start to finish, otherwise its late catch block touches a closed store after cleanup.
    const stepIds = fx.store.listAssistantPlanSteps(plan.id).map((step) => step.ticketId!);
    const states = () => stepIds.map((ticketId) => fx.store.getTask(ticketId).state);
    const refused = () => fx.store.listFullAccessAudit("demo").filter((entry) => entry.action === "AUTO_START_REFUSED").length;
    for (let attempt = 0; attempt < 200 && (fx.store.getFullAccessGrant("demo").autoStartCount < 3 || refused() < 1); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(states().filter((state) => state === "QUEUED").length, 3, "three auto-started, the fourth waits for a person");
    assert.equal(states().filter((state) => state === "AWAITING_CONFIRMATION").length, 1);
    assert.equal(fx.store.getFullAccessGrant("demo").autoStartCount, 3);
    for (const step of fx.store.listAssistantPlanSteps(plan.id)) {
      const task = fx.store.getTask(step.ticketId!);
      assert.ok(task.state === "QUEUED" || task.state === "AWAITING_CONFIRMATION", `unexpected state ${task.state}`);
    }
  });

  it("marks a step FAILED when dispatch is refused, fusing rather than retrying", async () => {
    const fx = fixture({ modelTexts: [planJson(goodSteps)] });
    const { plan } = await createPlan(fx);
    // A step whose instruction became too short is refused by the source; the step fuses as FAILED.
    const step = fx.store.listAssistantPlanSteps(plan.id)[0]!;
    fx.store.db.prepare("UPDATE assistant_plan_steps SET instruction='too' WHERE id=?").run(step.id);
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "FAILED");
    assert.equal(fx.store.listTasks().length, 0);
    assert.ok(fx.store.listAssistantPlanEvents(plan.id).some((event) => event.type === "step_dispatch_failed"));
    await fx.orchestrator.tick();
    assert.equal(fx.store.listAssistantPlanSteps(plan.id)[0]!.status, "FAILED");
  });
});
