import { createHash } from "node:crypto";
import type { Mandate, TaskContract } from "./index.js";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite numbers cannot be canonicalized.");
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) throw new Error(`Undefined field cannot be canonicalized: ${key}`);
      result[key] = normalize(item);
    }
    return result;
  }
  throw new Error(`Unsupported canonical JSON value: ${typeof value}`);
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function contractHash(contract: TaskContract): string {
  return sha256(canonicalJson(contract));
}

export function createMandate(input: {
  mandateId: string;
  contract: TaskContract;
  confirmedBy: string;
  confirmedAt: string;
}): Mandate {
  const hash = contractHash(input.contract);
  const approval = {
    contractHash: hash,
    confirmedBy: input.confirmedBy,
    confirmedAt: input.confirmedAt,
    mandateId: input.mandateId,
    policyVersion: input.contract.policyVersion,
    baseCommit: input.contract.baseCommit,
  };
  return {
    schemaVersion: "0.1",
    mandateId: input.mandateId,
    ticketId: input.contract.ticketId,
    contractHash: hash,
    approvalHash: sha256(canonicalJson(approval)),
    contract: input.contract,
    confirmedBy: input.confirmedBy,
    confirmedAt: input.confirmedAt,
    policyVersion: input.contract.policyVersion,
  };
}

export function verifyMandate(mandate: Mandate): boolean {
  if (mandate.contractHash !== contractHash(mandate.contract)) return false;
  const expected = createMandate({
    mandateId: mandate.mandateId,
    contract: mandate.contract,
    confirmedBy: mandate.confirmedBy,
    confirmedAt: mandate.confirmedAt,
  });
  return expected.approvalHash === mandate.approvalHash &&
    mandate.ticketId === mandate.contract.ticketId &&
    mandate.policyVersion === mandate.contract.policyVersion;
}
