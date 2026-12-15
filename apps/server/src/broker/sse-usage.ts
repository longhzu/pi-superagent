import { StringDecoder } from "node:string_decoder";
import { inspectUsage, type UsageDiagnostics } from "../domain/usage.js";

export interface SseUsageEventDiagnostics extends UsageDiagnostics {
  location: "top_level" | "choice";
}

export interface SseUsageSelectionDiagnostics {
  selectedEventIndex: number | null;
  finalEventIndex: number | null;
  fallbackReason: "identical_components_inconsistent_total" | null;
}

export interface SseUsageDiagnostics {
  eventCount: number;
  usageEventCount: number;
  usageLocations: string[];
  usageKeys: string[];
  usageDetailKeys: string[];
  usageEvents: SseUsageEventDiagnostics[];
  usageSelection: SseUsageSelectionDiagnostics;
  finishReasons: string[];
  errorCodes: string[];
  errorTypes: string[];
  responseId: string | null;
  done: boolean;
  malformedEvents: number;
}

export class SseUsageObserver {
  private readonly decoder = new StringDecoder("utf8");
  private buffered = "";
  private dataLines: string[] = [];
  private usageValue: unknown = null;
  private selectedUsage: { value: unknown; components: Record<string, number>; eventIndex: number } | null = null;
  // Tracked while the stream is still arriving, so the broker can enforce an output cap inside the call
  // rather than only noticing the breach afterwards.
  private outputChars = 0;
  private completionTokensSeen: number | null = null;
  private readonly diagnosticsValue: SseUsageDiagnostics = {
    eventCount: 0,
    usageEventCount: 0,
    usageLocations: [],
    usageKeys: [],
    usageDetailKeys: [],
    usageEvents: [],
    usageSelection: { selectedEventIndex: null, finalEventIndex: null, fallbackReason: null },
    finishReasons: [],
    errorCodes: [],
    errorTypes: [],
    responseId: null,
    done: false,
    malformedEvents: 0,
  };

  push(chunk: Buffer | string): void {
    this.buffered += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let index = this.buffered.indexOf("\n");
    while (index >= 0) {
      this.consumeLine(this.buffered.slice(0, index).replace(/\r$/, ""));
      this.buffered = this.buffered.slice(index + 1);
      index = this.buffered.indexOf("\n");
    }
  }

  finish(): void {
    this.buffered += this.decoder.end();
    if (this.buffered) {
      this.consumeLine(this.buffered.replace(/\r$/, ""));
      this.buffered = "";
    }
    this.dispatchEvent();
  }

  get usage(): unknown {
    return this.usageValue;
  }

  /** Characters of assistant content plus reasoning delivered so far, counted as the stream arrives. */
  get outputCharacterCount(): number {
    return this.outputChars;
  }

  /** The output token count from the most recent credible usage frame, if the provider has sent one yet. */
  get outputTokensReported(): number | null {
    return this.completionTokensSeen;
  }

  diagnostics(): SseUsageDiagnostics {
    return {
      ...this.diagnosticsValue,
      usageLocations: [...this.diagnosticsValue.usageLocations],
      usageKeys: [...this.diagnosticsValue.usageKeys],
      usageDetailKeys: [...this.diagnosticsValue.usageDetailKeys],
      usageEvents: this.diagnosticsValue.usageEvents.map((event) => ({ ...event, raw: { ...event.raw }, computed: { ...event.computed } })),
      usageSelection: { ...this.diagnosticsValue.usageSelection },
      finishReasons: [...this.diagnosticsValue.finishReasons],
      errorCodes: [...this.diagnosticsValue.errorCodes],
      errorTypes: [...this.diagnosticsValue.errorTypes],
    };
  }

  private consumeLine(line: string): void {
    if (line === "") {
      this.dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
  }

  private dispatchEvent(): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    if (!data) return;
    if (data === "[DONE]") {
      this.diagnosticsValue.done = true;
      return;
    }
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid SSE event.");
      event = parsed as Record<string, unknown>;
    } catch {
      this.diagnosticsValue.malformedEvents += 1;
      return;
    }
    this.diagnosticsValue.eventCount += 1;
    if (typeof event.id === "string" && !this.diagnosticsValue.responseId) {
      this.diagnosticsValue.responseId = event.id.slice(0, 200);
    }
    const choices = Array.isArray(event.choices) ? event.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    if (firstChoice && typeof firstChoice.finish_reason === "string") {
      addUnique(this.diagnosticsValue.finishReasons, firstChoice.finish_reason.slice(0, 120));
    }
    // Content and reasoning both bill as output, and on the upstream measured on 2026-11-30 reasoning is what
    // escapes a max_tokens the caller asked for. Counting them here gives the broker something to enforce on
    // before the response has finished arriving.
    const delta = firstChoice?.delta as Record<string, unknown> | undefined;
    if (delta) {
      for (const field of ["content", "reasoning_content"]) {
        const piece = delta[field];
        if (typeof piece === "string") this.outputChars += piece.length;
      }
    }
    const error = event.error as Record<string, unknown> | undefined;
    if (error && typeof error === "object") {
      if (typeof error.code === "string") addUnique(this.diagnosticsValue.errorCodes, error.code.slice(0, 120));
      if (typeof error.type === "string") addUnique(this.diagnosticsValue.errorTypes, error.type.slice(0, 120));
    }
    let location: "top_level" | "choice" | null = null;
    let candidate: unknown = null;
    if (event.usage) {
      location = "top_level";
      candidate = event.usage;
    } else if (firstChoice?.usage) {
      location = "choice";
      candidate = firstChoice.usage;
    }
    if (!location) return;
    const eventIndex = ++this.diagnosticsValue.usageEventCount;
    addUnique(this.diagnosticsValue.usageLocations, location);
    const inspection = inspectUsage(candidate);
    this.diagnosticsValue.usageSelection.finalEventIndex = eventIndex;
    if (inspection.usage) {
      this.selectedUsage = { value: candidate, components: inspection.diagnostics.computed, eventIndex };
      this.usageValue = candidate;
      this.diagnosticsValue.usageSelection.selectedEventIndex = eventIndex;
      this.diagnosticsValue.usageSelection.fallbackReason = null;
      this.completionTokensSeen = inspection.diagnostics.computed.output ?? this.completionTokensSeen;
    } else if (
      this.selectedUsage
      && inspection.diagnostics.rejectionReason === "total_mismatch"
      && sameUsageComponents(this.selectedUsage.components, inspection.diagnostics.computed)
    ) {
      // Some gateways append a final total that double-counts reasoning while
      // repeating identical token components. Keep the earlier trusted frame.
      this.diagnosticsValue.usageSelection.selectedEventIndex = this.selectedUsage.eventIndex;
      this.diagnosticsValue.usageSelection.fallbackReason = "identical_components_inconsistent_total";
    } else {
      this.selectedUsage = null;
      this.usageValue = candidate;
      this.diagnosticsValue.usageSelection.selectedEventIndex = null;
      this.diagnosticsValue.usageSelection.fallbackReason = null;
    }
    if (this.diagnosticsValue.usageEvents.length < 16) {
      this.diagnosticsValue.usageEvents.push({ location, ...inspection.diagnostics });
    }
    if (candidate && typeof candidate === "object") {
      for (const key of Object.keys(candidate)) addUnique(this.diagnosticsValue.usageKeys, key.slice(0, 120));
      for (const detailField of ["prompt_tokens_details", "completion_tokens_details"] as const) {
        const details = (candidate as Record<string, unknown>)[detailField];
        if (details && typeof details === "object") {
          for (const key of Object.keys(details)) {
            addUnique(this.diagnosticsValue.usageDetailKeys, `${detailField}.${key}`.slice(0, 160));
          }
        }
      }
    }
  }
}

function addUnique(values: string[], value: string): void {
  if (value && values.length < 32 && !values.includes(value)) values.push(value);
}

function sameUsageComponents(left: Record<string, number>, right: Record<string, number>): boolean {
  return (["input", "output", "cacheRead", "cacheWrite"] as const).every((field) =>
    typeof left[field] === "number" && typeof right[field] === "number" && left[field] === right[field]);
}
