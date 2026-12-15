import { randomUUID } from "node:crypto";
import type { SourceEvent } from "@superagent/contracts";
import type { Store } from "../store/store.js";

export interface TaskSource {
  readonly kind: "local_panel";
  receive(): Promise<SourceEvent[]>;
}

export class LocalPanelSource implements TaskSource {
  readonly kind = "local_panel" as const;
  constructor(private readonly store: Store) {}
  async receive(): Promise<SourceEvent[]> { return []; }

  submit(input: {
    projectId: string;
    requestText: string;
    actor: string;
    /** A fixed event id makes a repeated submit answer with the first Ticket instead of creating another. */
    eventId?: string;
    /** Kept with the event, so a Ticket can be recognised later by where it came from. */
    metadata?: Record<string, unknown>;
  }): { event: SourceEvent; ticketId: string } {
    const requestText = input.requestText.trim();
    if (requestText.length < 8 || requestText.length > 4000) throw new Error("Request text must be 8-4000 characters.");
    if (input.eventId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(input.eventId)) {
      throw new Error("Event id must be 1-120 letters, digits, dots, underscores, colons or hyphens.");
    }
    const event: SourceEvent = Object.freeze({
      id: input.eventId ?? randomUUID(),
      sourceKind: "local_panel",
      sourceInstanceId: input.projectId,
      receivedAt: new Date().toISOString(),
      actor: Object.freeze({ id: input.actor, displayName: input.actor }),
      requestText,
      metadata: Object.freeze({ ...input.metadata }),
    });
    const ticket = this.store.receiveEvent(event);
    return { event, ticketId: ticket.id };
  }

  restore(input: { eventId: string; projectId: string; requestText: string; actor: string; receivedAt: string }): string {
    const event: SourceEvent = {
      id: input.eventId,
      sourceKind: "local_panel",
      sourceInstanceId: input.projectId,
      receivedAt: input.receivedAt,
      actor: { id: input.actor, displayName: input.actor },
      requestText: input.requestText,
      metadata: {},
    };
    return this.store.receiveEvent(event).id;
  }
}
