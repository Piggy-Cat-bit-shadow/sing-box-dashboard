// Connection event recovery for the direct gRPC-Web consumer.
//
// The kernel stamps every batch with the Box instance, a per-subscription sequence, the
// cumulative number of dropped source events, and (for large baselines) snapshotPart(s). This
// module is the TypeScript counterpart of libbox's connectionBatchState / Connections classifier
// (experimental/libbox/connection_batch.go): a batch is applied only when it can be placed in
// order, a stale duplicate changes nothing, and a gap, a rising drop count or a different
// instance makes the stream resubscribe for a fresh baseline. A fragmented snapshot is assembled
// before the classifier sees it, so an interrupted group is never applied as a baseline.
//
// Pure model: no transport and no React, so the whole contract is testable with generated messages.

import { create } from "@bufbuild/protobuf";

import {
  ConnectionEventType,
  ConnectionEventsSchema,
  type Connection,
  type ConnectionEvent,
  type ConnectionEvents,
} from "../gen/daemon/started_service_pb";

export interface ConnectionRow {
  connection: Connection;
  uplinkRate: number;
  downlinkRate: number;
  uplinkTotal: bigint;
  downlinkTotal: bigint;
  closedAt: number | null;
}

export interface ConnectionsData {
  rows: Map<string, ConnectionRow>;
  loaded: boolean;
}

export type ConnectionBatchVerdict = "accepted" | "stale" | "resync" | "assembling";

const CLOSED_CONNECTIONS_MAX = 1000;
// Mirrors libbox's connectionSnapshotMaxParts: a malformed group cannot make us buffer without
// bound. The kernel splits at a 1 MiB budget, so real baselines are far below this.
export const SNAPSHOT_MAX_PARTS = 1024;

interface BatchState {
  hasBaseline: boolean;
  needsResync: boolean;
  instanceId: string;
  sequence: bigint;
  dropped: bigint;
  subscription: number;
}

interface SnapshotAssembly {
  instanceId: string;
  subscription: number;
  parts: number;
  nextPart: number;
  events: ConnectionEvent[];
  dropped: bigint;
  lastSequence: bigint;
}

/**
 * The ordering rules shared by the table and the stream loop.
 *
 * Exported for direct unit tests. `batch` is one complete logical batch (a finished snapshot
 * group has already been assembled); `subscription` is the local id of the stream that carried it.
 */
export function classifyConnectionBatch(
  state: BatchState,
  batch: ConnectionEvents,
  subscription: number,
): "accept" | "stale" | "resync" {
  // A batch from an older subscription can never write state, whatever it carries.
  if (
    subscription !== 0 &&
    state.subscription !== 0 &&
    subscription < state.subscription
  ) {
    return "stale";
  }
  if (batch.reset) {
    // A Reset is a baseline for a new subscription, the first baseline, or an older peer without
    // wire ordering. A Reset on the same subscription that is not newer than the applied batch
    // is a stale duplicate and has no authority to roll the table back.
    if (
      state.hasBaseline &&
      batch.sequence !== 0n &&
      state.sequence !== 0n &&
      subscription !== 0 &&
      subscription === state.subscription &&
      batch.sequence <= state.sequence
    ) {
      return "stale";
    }
    return "accept";
  }
  if (state.needsResync) {
    return "resync";
  }
  if (
    batch.instanceId !== "" &&
    state.instanceId !== "" &&
    batch.instanceId !== state.instanceId
  ) {
    // An increment from a different Box describes rows this consumer never saw a baseline of.
    return "resync";
  }
  if (batch.sequence === 0n) {
    // Older daemons send no ordering fields; Reset and the local subscription id are all that
    // exist, and the previous behaviour is preserved.
    return "accept";
  }
  if (state.hasBaseline && state.sequence !== 0n) {
    if (batch.sequence <= state.sequence) {
      return "stale";
    }
    if (batch.sequence !== state.sequence + 1n) {
      return "resync";
    }
  }
  if (state.hasBaseline && batch.dropped > state.dropped) {
    // The source says events were lost (including the silent-tail case: a batch with no events
    // whose dropped count rose). Applying it as a complete increment would leave ghost rows.
    return "resync";
  }
  return "accept";
}

export class ConnectionEventStore {
  private readonly rows = new Map<string, ConnectionRow>();
  private loaded = false;
  private state: BatchState = {
    hasBaseline: false,
    needsResync: false,
    instanceId: "",
    sequence: 0n,
    dropped: 0n,
    subscription: 0,
  };
  private nextSubscription = 0;
  private currentSubscription = 0;
  private baselinePending = false;
  private assembly: SnapshotAssembly | null = null;

  /** Starts a new subscription. Its first delivered batch is always treated as a baseline. */
  beginSubscription(): number {
    this.nextSubscription += 1;
    this.currentSubscription = this.nextSubscription;
    this.baselinePending = true;
    this.assembly = null;
    return this.currentSubscription;
  }

  snapshot(): ConnectionsData {
    return { rows: new Map(this.rows), loaded: this.loaded };
  }

  /**
   * Drops the visible table when the stream ended (normally: the Box was replaced or stopped).
   * Rows of the retired Box must not stay on screen while the next subscription waits for its
   * baseline. Ordering state is kept only so the next baseline is classified as a fresh one.
   */
  invalidate(): void {
    this.rows.clear();
    this.loaded = false;
  }

  needsResync(): boolean {
    return this.state.needsResync;
  }

  activeInstanceId(): string {
    return this.state.instanceId;
  }

  /**
   * Feeds one received message. `accepted` means the table changed and the caller should publish
   * `snapshot()`; `stale` changes nothing; `assembling` buffered an incomplete snapshot;
   * `resync` means the caller must abandon this subscription and subscribe again immediately.
   */
  ingest(message: ConnectionEvents, subscription: number): ConnectionBatchVerdict {
    if (subscription !== this.currentSubscription) {
      return subscription < this.currentSubscription ? "stale" : "resync";
    }

    let batch: ConnectionEvents = message;
    if (this.assembly !== null || message.snapshotParts > 1) {
      if (message.snapshotParts > 1) {
        if (message.snapshotPart === 1) {
          if (message.snapshotParts > SNAPSHOT_MAX_PARTS) {
            return this.refuse();
          }
          this.assembly = {
            instanceId: message.instanceId,
            subscription,
            parts: message.snapshotParts,
            nextPart: 2,
            events: [...message.events],
            dropped: message.dropped,
            lastSequence: message.sequence,
          };
          return "assembling";
        }
        if (!this.addSnapshotPart(message, subscription)) {
          return this.refuse();
        }
      } else {
        // A non-fragment arrived in the middle of a group: the stream cannot be ordered.
        return this.refuse();
      }
      const complete = this.assembly;
      if (complete === null) {
        return this.refuse();
      }
      if (complete.nextPart !== complete.parts + 1) {
        return "assembling";
      }
      if (complete.events.length === 0) {
        // A group that delivered every part but no rows is not a usable baseline.
        return this.refuse();
      }
      this.assembly = null;
      batch = create(ConnectionEventsSchema, {
        events: complete.events,
        reset: true,
        instanceId: complete.instanceId,
        sequence: complete.lastSequence,
        dropped: complete.dropped,
      });
    }

    if (this.baselinePending && !batch.reset) {
      // Every subscription starts from a baseline whatever the peer sent. The server's first
      // message IS its snapshot; forcing Reset also covers an older daemon that never set it.
      batch = create(ConnectionEventsSchema, {
        events: batch.events,
        reset: true,
        instanceId: batch.instanceId,
        sequence: batch.sequence,
        dropped: batch.dropped,
      });
    }

    const verdict = classifyConnectionBatch(this.state, batch, subscription);
    if (verdict === "stale") {
      return "stale";
    }
    if (verdict === "resync") {
      return this.refuse();
    }

    this.state = {
      hasBaseline: true,
      needsResync: false,
      instanceId: batch.instanceId,
      sequence: batch.sequence,
      dropped: batch.dropped,
      subscription,
    };
    this.baselinePending = false;
    this.applyEvents(batch);
    return "accepted";
  }

  private addSnapshotPart(message: ConnectionEvents, subscription: number): boolean {
    const assembly = this.assembly;
    if (assembly === null) {
      return false;
    }
    if (
      message.snapshotParts !== assembly.parts ||
      message.snapshotPart !== assembly.nextPart ||
      message.instanceId !== assembly.instanceId ||
      subscription !== assembly.subscription
    ) {
      return false;
    }
    assembly.events.push(...message.events);
    assembly.lastSequence = message.sequence;
    assembly.nextPart += 1;
    return true;
  }

  private refuse(): "resync" {
    this.state = { ...this.state, needsResync: true };
    return "resync";
  }

  private applyEvents(batch: ConnectionEvents): void {
    if (batch.reset) {
      this.rows.clear();
    }
    for (const event of batch.events) {
      switch (event.type) {
        case ConnectionEventType.CONNECTION_EVENT_NEW: {
          if (!event.connection) {
            break;
          }
          this.rows.set(event.id, {
            connection: event.connection,
            uplinkRate: 0,
            downlinkRate: 0,
            uplinkTotal: event.connection.uplinkTotal,
            downlinkTotal: event.connection.downlinkTotal,
            closedAt:
              event.connection.closedAt > 0n ? Number(event.connection.closedAt) : null,
          });
          break;
        }
        case ConnectionEventType.CONNECTION_EVENT_UPDATE: {
          const row = this.rows.get(event.id);
          if (!row) {
            break;
          }
          this.rows.set(event.id, {
            ...row,
            uplinkRate: Number(event.uplinkDelta),
            downlinkRate: Number(event.downlinkDelta),
            uplinkTotal: row.uplinkTotal + event.uplinkDelta,
            downlinkTotal: row.downlinkTotal + event.downlinkDelta,
          });
          break;
        }
        case ConnectionEventType.CONNECTION_EVENT_CLOSED: {
          const row = this.rows.get(event.id);
          const closedAt = event.closedAt > 0n ? Number(event.closedAt) : Date.now();
          if (event.connection) {
            this.rows.set(event.id, {
              connection: event.connection,
              uplinkRate: 0,
              downlinkRate: 0,
              uplinkTotal: event.connection.uplinkTotal,
              downlinkTotal: event.connection.downlinkTotal,
              closedAt,
            });
          } else if (row) {
            this.rows.set(event.id, {
              ...row,
              uplinkRate: 0,
              downlinkRate: 0,
              closedAt,
            });
          }
          break;
        }
      }
    }
    pruneClosedRows(this.rows);
    this.loaded = true;
  }
}

function pruneClosedRows(rows: Map<string, ConnectionRow>) {
  let closedCount = 0;
  for (const row of rows.values()) {
    if (row.closedAt !== null) {
      closedCount += 1;
    }
  }
  if (closedCount <= CLOSED_CONNECTIONS_MAX) {
    return;
  }
  const closedRows: { id: string; closedAt: number }[] = [];
  for (const [id, row] of rows) {
    if (row.closedAt !== null) {
      closedRows.push({ id, closedAt: row.closedAt });
    }
  }
  closedRows.sort((left, right) => left.closedAt - right.closedAt);
  for (let i = 0; i < closedRows.length - CLOSED_CONNECTIONS_MAX; i++) {
    rows.delete(closedRows[i].id);
  }
}
