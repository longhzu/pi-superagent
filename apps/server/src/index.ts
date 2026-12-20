import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { loadConfig, defaultRootDir } from "./config.js";
import { Store } from "./store/store.js";
import { PanelAuth } from "./security/auth.js";
import { ModelBroker } from "./broker/model-broker.js";
import { CaopiRouter } from "./router/router.js";
import { RouterCoordinator } from "./router/router-coordinator.js";
import { NamedPipeWorkerClient } from "./worker/worker-client.js";
import { WorkspaceManager } from "./workspace/workspace-manager.js";
import { DeliveryService } from "./delivery/delivery-service.js";
import { Scheduler } from "./scheduler/scheduler.js";
import { AgentSupervisor } from "./agents/agent-supervisor.js";
import { TeamOrchestrator } from "./team/team-orchestrator.js";
import { buildApp } from "./app.js";
import { loadExternalSources } from "./source/external-source-config.js";
import { ExternalSourceRunner } from "./source/external-source-runner.js";
import { ModelSourceSemanticEvaluator } from "./source/source-decision-processor.js";
import { GitHubOutboxDispatcher } from "./source/github-outbox-dispatcher.js";
import { AssistantService } from "./assistant/assistant-service.js";
import { AssistantOrchestrator } from "./assistant/assistant-orchestrator.js";
import { runWorkItemReconciliation } from "./assistant/work-item-backfill.js";
import { StructuredMemoryPort } from "./memory/memory-service.js";
import { MemoryFacade, UnavailableSemanticMemoryPort, type SemanticMemoryPort } from "./memory/semantic-memory.js";
import { HindsightSemanticMemoryPort } from "./memory/hindsight-port.js";
import { SharedMemory } from "./memory/shared-memory.js";

async function main(): Promise<void> {
  const config = loadConfig({ rootDir: defaultRootDir() });
  for (const directory of [config.controlDir, config.dataDir, config.workDir, config.evidenceDir]) mkdirSync(directory, { recursive: true });
  const store = new Store(path.join(config.dataDir, "control.db"));
  const externalSourceConfig = loadExternalSources(config.rootDir);
  const ownerId = randomUUID();
  store.acquireLease("control-plane", ownerId);
  store.interruptActive();
  const auth = new PanelAuth(path.join(config.controlDir, "panel", "bootstrap.secret"), "Administrator");
  const broker = new ModelBroker({
    store, authFile: config.authFile, auditFile: path.join(config.dataDir, "model-usage.jsonl"),
    port: config.brokerPort,
    upstreamTimeoutMs: config.upstreamTimeoutMs,
    simulated: process.env.PI_SUPERAGENT_SIMULATED === "1",
    ...(process.env.PI_SUPERAGENT_UPSTREAM_URL ? { upstreamUrl: process.env.PI_SUPERAGENT_UPSTREAM_URL } : {}),
  });
  await broker.start();
  let routerCoordinator: RouterCoordinator | undefined;
  const externalSources = new ExternalSourceRunner(
    store,
    externalSourceConfig.config,
    process.env,
    new ModelSourceSemanticEvaluator(broker, config.projects),
    config.projects,
    { notifyRouter: () => routerCoordinator?.notify() },
  );
  const outboxDispatcher = new GitHubOutboxDispatcher(
    store,
    externalSourceConfig.config,
    process.env,
  );
  const worker = new NamedPipeWorkerClient(config.workerPipe);
  const workspaces = new WorkspaceManager(config);
  const agents = new AgentSupervisor(config, store, worker, broker, workspaces, config.workerSlots);
  broker.setAgentRuntime(agents);
  const teams = new TeamOrchestrator(config, store, agents);
  broker.setTeamRuntime(teams);
  const recoveredAgents = await agents.reconcileAllInterrupted();
  if (recoveredAgents.length > 0) {
    console.log(`Agent recovery reconciled ${recoveredAgents.length} interrupted node(s).`);
  }
  // Semantic memory is optional and fail-closed: without a configured address the panel runs on the
  // structured Chain-of-Recall alone, and no caller can mistake "no provider" for "nothing remembered".
  const semanticMemory: SemanticMemoryPort = config.hindsight
    ? new HindsightSemanticMemoryPort(config.hindsight)
    : new UnavailableSemanticMemoryPort("PI_SUPERAGENT_HINDSIGHT_URL is not configured.");
  const memory = new MemoryFacade(semanticMemory);
  // The shared bank is separate from the project bank and gated by the same `hindsight` flag.
  const sharedMemory = config.hindsight
    ? new SharedMemory(
        new HindsightSemanticMemoryPort({ ...config.hindsight, bankId: config.hindsight.sharedBankId }),
        config.hindsight.sharedBankId,
        () => store.getFeatureFlags().hindsight,
      )
    : null;
  const delivery = new DeliveryService(config, store, workspaces, worker, broker, memory, sharedMemory);
  const scheduler = new Scheduler(config, store, worker, broker, workspaces, delivery, agents, config.workerSlots, teams, sharedMemory ?? undefined);
  const router = new CaopiRouter(store, broker, config.projects);
  const coordinator = new RouterCoordinator(store, router, 500, 20, config.projects, config.gitExecutable);
  routerCoordinator = coordinator;
  // Keep the live project array so projects registered through the Panel are accepted without a restart.
  const orchestrator = new AssistantOrchestrator({
    store,
    ...(sharedMemory ? { sharedMemory } : {}),
    notifyRouter: () => coordinator.notify(),
  });
  const assistant = new AssistantService({
    store, broker, projects: config.projects, recall: new StructuredMemoryPort(store),
    semanticMemory: memory,
    ...(sharedMemory ? { sharedMemory } : {}),
    notifyRouter: () => coordinator.notify(),
    notifyOrchestrator: () => orchestrator.notify(),
  });
  // Advancing needs the delivery and scheduler instances, so it runs after they exist and before anything
  // is served. Interrupted Tickets are never polled, so this is the only place a root that completed from a
  // late report can be handed to the normal finalization channel.
  const advanced = await scheduler.advanceInterruptedAfterRecovery();
  const finalized = advanced.filter((outcome) => outcome.advanced);
  if (finalized.length > 0) {
    console.log(`Recovery advanced ${finalized.length} interrupted Ticket(s) to finalization on a verified late report.`);
  }
  const app = await buildApp({
    config,
    store,
    auth,
    router,
    routerCoordinator: coordinator,
    scheduler,
    agents,
    teams,
    externalSources,
    outboxDispatcher,
    assistant,
    memory,
    ...(sharedMemory ? { sharedMemory } : {}),
  });
  scheduler.start();
  coordinator.start();
  orchestrator.start();
  externalSources.start();
  const leaseRenewal = setInterval(() => {
    try { store.acquireLease("control-plane", ownerId); }
    catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      scheduler.stop();
      coordinator.stop();
      orchestrator.stop();
      void app.close().then(() => broker.stop()).finally(() => { process.exitCode = 1; });
    }
  }, 5000);
  leaseRenewal.unref();
  await app.listen({ host: config.host, port: config.port });
  console.log(`Pi SuperAgent listening on http://${config.host}:${config.port}`);
  console.log(`Administrator bootstrap secret: ${path.join(config.controlDir, "panel", "bootstrap.secret")}`);
  // P0-027: resumable startup reconciliation runs in the background after the first listen, so
  // unrelated reads keep serving while the ledger catches up. It never calls a model, the network
  // or the dispatch path, and a failed batch only keeps coverage partial until the next restart.
  void runWorkItemReconciliation(store, { batchSize: 25, yieldMs: 10 })
    .then((result) => {
      console.log(`Work-item reconciliation finished: ${result.batches} batch(es), ${result.created} new item(s), coverage ${result.coverage}.`);
    })
    .catch((error) => {
      console.error(`Work-item reconciliation batch failed; coverage stays partial: ${error instanceof Error ? error.message : String(error)}`);
    });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(leaseRenewal);
    scheduler.stop();
    routerCoordinator.stop();
    orchestrator.stop();
    externalSources.stop();
    await app.close();
    await broker.stop();
    store.releaseLease("control-plane", ownerId);
    store.close();
  };
  process.on("SIGINT", () => { void close().then(() => { process.exitCode = 0; }); });
  process.on("SIGTERM", () => { void close().then(() => { process.exitCode = 0; }); });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
