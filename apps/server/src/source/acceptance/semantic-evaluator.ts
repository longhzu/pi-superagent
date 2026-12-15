/**
 * Semantic evaluator selection for the M3.1 acceptance scripts.
 *
 * S41 and S42 are about the two-level filter, and the second level is the Router
 * model. A real run therefore has to drive the production
 * ModelSourceSemanticEvaluator through a live broker. The deterministic evaluator
 * is a fixture-only pre-condition and can never satisfy those gates.
 */
import { existsSync, readFileSync } from "node:fs";
import type { ProjectPolicy } from "@superagent/contracts";
import { ModelBroker } from "../../broker/model-broker.js";
import type { Store } from "../../store/store.js";
import {
  ModelSourceSemanticEvaluator,
  type SourceSemanticDecision,
  type SourceSemanticEvaluationInput,
  type SourceSemanticEvaluator,
} from "../source-decision-processor.js";

export type EvaluatorKind = "model:source-router" | "deterministic-fixture";

/**
 * Fixture pre-condition only. It can satisfy no real gate claim, so the harness
 * reports a deterministic evaluator as simulated for the semantic level.
 */
export class FixtureDeterministicEvaluator implements SourceSemanticEvaluator {
  readonly calls: string[] = [];
  async evaluate(input: SourceSemanticEvaluationInput): Promise<SourceSemanticDecision> {
    this.calls.push(input.event.id);
    return {
      action: input.thread ? "LINK_THREAD" : "PROPOSE_TICKET",
      confidence: 0.9,
      rationale: "Deterministic fixture evaluator.",
      goal: "Handle the accepted source event",
      suggestedReply: null,
      evaluator: "acceptance:deterministic",
    };
  }
}

export interface EvaluatorCompletion {
  sourceEventId: string;
  evaluator: string;
  confidence: number;
  action: string;
}

/** Records what actually ran so the report cannot claim more than it observed. */
export class RecordingSemanticEvaluator implements SourceSemanticEvaluator {
  readonly completions: EvaluatorCompletion[] = [];
  readonly failures: Array<{ sourceEventId: string; message: string }> = [];

  constructor(
    private readonly inner: SourceSemanticEvaluator,
    readonly kind: EvaluatorKind,
  ) {}

  async evaluate(input: SourceSemanticEvaluationInput): Promise<SourceSemanticDecision> {
    try {
      const decision = await this.inner.evaluate(input);
      if (this.kind === "model:source-router" && decision.evaluator !== "model:source-router") {
        throw new Error(`Semantic evaluator reported ${decision.evaluator}, not model:source-router.`);
      }
      // Recorded only after validation, so a rejected decision can never inflate the count.
      this.completions.push({
        sourceEventId: input.event.id,
        evaluator: decision.evaluator,
        confidence: decision.confidence,
        action: decision.action,
      });
      return decision;
    } catch (error) {
      this.failures.push({
        sourceEventId: input.event.id,
        message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      });
      throw error;
    }
  }

  get observedEventIds(): string[] {
    return this.completions.map((item) => item.sourceEventId);
  }
}

export interface SemanticRuntime {
  evaluator: RecordingSemanticEvaluator;
  kind: EvaluatorKind;
  brokerPort: number | null;
  auditPath: string | null;
  /** Populated when a real run could not obtain the model path. */
  problem: string | null;
  close(): Promise<void>;
}

export interface SemanticRuntimeRequest {
  mode: "real" | "fixture-rehearsal";
  store: Store;
  projects: ProjectPolicy[];
  home: string;
  deterministic: SourceSemanticEvaluator;
  env: NodeJS.ProcessEnv;
}

/** Counts broker audit rows that really reached a non-simulated upstream. */
export function realAuditCount(auditPath: string): { total: number; nonSimulated: number; succeeded: number } {
  if (!existsSync(auditPath)) return { total: 0, nonSimulated: 0, succeeded: 0 };
  const rows = readFileSync(auditPath, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
  let nonSimulated = 0;
  let succeeded = 0;
  for (const line of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.simulated === false) {
      nonSimulated += 1;
      if (Number(parsed.status ?? 0) >= 200 && Number(parsed.status ?? 0) < 300) succeeded += 1;
    }
  }
  return { total: rows.length, nonSimulated, succeeded };
}

export async function createSemanticRuntime(request: SemanticRuntimeRequest): Promise<SemanticRuntime> {
  if (request.mode === "fixture-rehearsal") {
    return {
      evaluator: new RecordingSemanticEvaluator(request.deterministic, "deterministic-fixture"),
      kind: "deterministic-fixture",
      brokerPort: null,
      auditPath: null,
      problem: null,
      close: async () => {},
    };
  }

  const authFile = request.env.PI_SUPERAGENT_M3_REAL_AUTH_FILE?.trim() ?? "";
  const problems: string[] = [];
  if (!authFile) problems.push("PI_SUPERAGENT_M3_REAL_AUTH_FILE must name the existing broker credential file for the Router model.");
  else if (!existsSync(authFile)) problems.push(`PI_SUPERAGENT_M3_REAL_AUTH_FILE points at ${authFile}, which does not exist.`);
  if (request.env.PI_SUPERAGENT_SIMULATED === "1") problems.push("PI_SUPERAGENT_SIMULATED=1 forbids a real semantic evaluation; unset it for a real S41/S42 run.");

  if (problems.length > 0) {
    return {
      evaluator: new RecordingSemanticEvaluator(request.deterministic, "deterministic-fixture"),
      kind: "deterministic-fixture",
      brokerPort: null,
      auditPath: null,
      problem: problems.join(" "),
      close: async () => {},
    };
  }

  const auditPath = request.env.PI_SUPERAGENT_M3_MODEL_AUDIT
    ?? `${request.home}/m3-semantic-audit.jsonl`;
  const broker = new ModelBroker({
    store: request.store,
    authFile,
    auditFile: auditPath,
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 180_000,
    simulated: false,
    ...(request.env.PI_SUPERAGENT_UPSTREAM_URL ? { upstreamUrl: request.env.PI_SUPERAGENT_UPSTREAM_URL } : {}),
  });
  try {
    await broker.start();
  } catch (error) {
    return {
      evaluator: new RecordingSemanticEvaluator(request.deterministic, "deterministic-fixture"),
      kind: "deterministic-fixture",
      brokerPort: null,
      auditPath,
      problem: `The Router model broker could not start: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`,
      close: async () => {},
    };
  }
  const inner = new ModelSourceSemanticEvaluator(broker, request.projects);
  return {
    evaluator: new RecordingSemanticEvaluator(inner, "model:source-router"),
    kind: "model:source-router",
    brokerPort: broker.port,
    auditPath,
    problem: null,
    close: async () => { await broker.stop(); },
  };
}
