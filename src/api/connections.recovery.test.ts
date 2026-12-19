/// <reference types="node" />

import { create } from "@bufbuild/protobuf";
import { connectNodeAdapter, createGrpcTransport } from "@connectrpc/connect-node";
import { createServer, type Http2Server } from "node:http2";
import { afterEach, describe, expect, it } from "vitest";

import {
  ConnectionEventSchema,
  ConnectionEventType,
  ConnectionEventsSchema,
  ConnectionSchema,
  StartedService,
  type ConnectionEvent,
  type ConnectionEvents,
} from "../gen/daemon/started_service_pb";
import { DaemonApi } from "./daemon";

function connection(id: string, uplinkTotal = 0n, downlinkTotal = 0n) {
  return create(ConnectionSchema, {
    id,
    inbound: "mixed-in",
    network: "tcp",
    uplinkTotal,
    downlinkTotal,
  });
}

function newEvent(id: string, uplinkTotal = 0n, downlinkTotal = 0n) {
  return create(ConnectionEventSchema, {
    type: ConnectionEventType.CONNECTION_EVENT_NEW,
    id,
    connection: connection(id, uplinkTotal, downlinkTotal),
  });
}

function updateEvent(id: string, uplinkDelta: bigint, downlinkDelta: bigint) {
  return create(ConnectionEventSchema, {
    type: ConnectionEventType.CONNECTION_EVENT_UPDATE,
    id,
    uplinkDelta,
    downlinkDelta,
  });
}

function closedEvent(id: string, closedAt: bigint): ConnectionEvent {
  return create(ConnectionEventSchema, {
    type: ConnectionEventType.CONNECTION_EVENT_CLOSED,
    id,
    closedAt,
  });
}

function batch(input: {
  instanceId?: string;
  sequence?: bigint;
  dropped?: bigint;
  reset?: boolean;
  events?: ConnectionEvent[];
  snapshotPart?: number;
  snapshotParts?: number;
}): ConnectionEvents {
  return create(ConnectionEventsSchema, {
    instanceId: input.instanceId ?? "box-1",
    sequence: input.sequence ?? 0n,
    dropped: input.dropped ?? 0n,
    reset: input.reset ?? false,
    events: input.events ?? [],
    snapshotPart: input.snapshotPart ?? 0,
    snapshotParts: input.snapshotParts ?? 0,
  });
}

interface Script {
  messages: ConnectionEvents[];
  /** Keep the subscription open after the scripted messages instead of ending the RPC. */
  hold?: boolean;
  /** Yield only this many messages, then keep the RPC open (lets a test pause mid-group). */
  pauseAfter?: number;
}

interface Harness {
  api: DaemonApi;
  snapshots: string[][];
  subscriptionCount: () => number;
  unsubscribe: () => void;
  close: () => Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    harness.unsubscribe();
    await harness.close();
  }
});

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for the connection event store");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startHarness(scripts: Script[]): Promise<Harness> {
  let subscriptionCount = 0;
  const server: Http2Server = createServer(
    connectNodeAdapter({
      routes: (router) => {
        router.service(StartedService, {
          async *subscribeConnections(_request, context) {
            const index = subscriptionCount;
            subscriptionCount += 1;
            const script = scripts[index];
            if (script === undefined) {
              await waitForAbort(context.signal);
              return;
            }
            for (const [messageIndex, message] of script.messages.entries()) {
              if (context.signal.aborted) {
                return;
              }
              yield message;
              if (script.pauseAfter !== undefined && messageIndex + 1 >= script.pauseAfter) {
                await waitForAbort(context.signal);
                return;
              }
            }
            if (script.hold !== false) {
              await waitForAbort(context.signal);
            }
          },
        });
      },
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the test server did not get a TCP port");
  }
  const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` });
  const api = new DaemonApi({ id: "test", name: "test", url: "", secret: "" }, "en", transport);
  const snapshots: string[][] = [];
  const unsubscribe = api.connections.subscribe(() => {
    const snapshot = api.connections.getSnapshot();
    snapshots.push([...snapshot.data.rows.keys()].sort());
  });
  const harness: Harness = {
    api,
    snapshots,
    subscriptionCount: () => subscriptionCount,
    unsubscribe,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  harnesses.push(harness);
  return harness;
}

function rows(api: DaemonApi) {
  return api.connections.getSnapshot().data.rows;
}

describe("connections StreamStore recovery contract", () => {
  it("recovers from a sequence gap by resubscribing and applying the fresh baseline", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({ sequence: 1n, reset: true, events: [newEvent("a")] }),
          batch({ sequence: 2n, events: [updateEvent("a", 10n, 20n)] }),
          // Sequence 3 is missing: this increment cannot be placed on the current table.
          batch({ sequence: 4n, events: [newEvent("ghost")] }),
        ],
      },
      {
        messages: [
          batch({
            sequence: 1n,
            reset: true,
            events: [newEvent("a", 10n, 20n), newEvent("c")],
          }),
        ],
      },
    ]);

    await waitFor(() => rows(harness.api).has("c"));
    expect([...rows(harness.api).keys()].sort()).toEqual(["a", "c"]);
    expect(harness.subscriptionCount()).toBeGreaterThanOrEqual(2);
    // The gap batch was refused, never rendered even briefly.
    expect(harness.snapshots.some((ids) => ids.includes("ghost"))).toBe(false);
    expect(rows(harness.api).get("a")?.uplinkTotal).toBe(10n);
    expect(rows(harness.api).get("a")?.downlinkTotal).toBe(20n);
  });

  it("ignores a stale duplicate Reset without rolling the table back or creating a false gap", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({ sequence: 1n, reset: true, events: [newEvent("a")] }),
          batch({ sequence: 2n, events: [newEvent("b")] }),
          // The same subscription re-sends an older baseline: stale, not a resync.
          batch({ sequence: 1n, reset: true, events: [newEvent("a")] }),
          batch({ sequence: 3n, events: [newEvent("c")] }),
        ],
      },
    ]);

    await waitFor(() => rows(harness.api).has("c"));
    expect([...rows(harness.api).keys()].sort()).toEqual(["a", "b", "c"]);
    expect(harness.subscriptionCount()).toBe(1);
  });

  it("recovers from a dropped-only silent-tail batch with no events", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({ sequence: 1n, reset: true, events: [newEvent("a")] }),
          // Contiguous sequence, zero events, but the cumulative loss counter rose.
          batch({ sequence: 2n, dropped: 2n }),
        ],
      },
      {
        messages: [
          batch({
            sequence: 1n,
            reset: true,
            events: [newEvent("a"), newEvent("b"), newEvent("c")],
          }),
        ],
      },
    ]);

    await waitFor(() => rows(harness.api).has("c"));
    expect([...rows(harness.api).keys()].sort()).toEqual(["a", "b", "c"]);
    expect(harness.subscriptionCount()).toBeGreaterThanOrEqual(2);
  });

  it("refuses an increment from a replaced Box instance until the new baseline arrives", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({ instanceId: "box-1", sequence: 1n, reset: true, events: [newEvent("a")] }),
          batch({ instanceId: "box-1", sequence: 2n, events: [newEvent("b")] }),
          // A late batch from the new Box on the old subscription: its rows were never baselined.
          batch({ instanceId: "box-2", sequence: 3n, events: [newEvent("x")] }),
        ],
      },
      {
        messages: [
          batch({
            instanceId: "box-2",
            sequence: 1n,
            reset: true,
            events: [newEvent("x"), newEvent("y")],
          }),
        ],
      },
    ]);

    await waitFor(
      () => rows(harness.api).has("y") && harness.snapshots.at(-1)?.join(",") === "x,y",
    );
    expect([...rows(harness.api).keys()].sort()).toEqual(["x", "y"]);
    // x was never merged into box-1's rows: the mismatched increment was refused whole.
    expect(harness.snapshots.some((ids) => ids.includes("a") && ids.includes("x"))).toBe(false);
    for (const ids of harness.snapshots) {
      if (ids.includes("x")) {
        expect(ids).toEqual(["x", "y"]);
      }
    }
    expect(harness.snapshots[harness.snapshots.length - 1]).toEqual(["x", "y"]);
  });

  it("assembles a fragmented snapshot atomically and recovers after an interrupted group", async () => {
    const harness = await startHarness([
      {
        hold: false,
        messages: [
          batch({
            sequence: 1n,
            reset: true,
            events: [newEvent("a")],
            snapshotPart: 1,
            snapshotParts: 3,
          }),
          batch({
            sequence: 2n,
            events: [newEvent("b")],
            snapshotPart: 2,
            snapshotParts: 3,
          }),
          // The group is interrupted by EOF: part 1/2 must never become the table.
        ],
      },
      {
        messages: [
          batch({
            sequence: 1n,
            reset: true,
            events: [newEvent("a")],
            snapshotPart: 1,
            snapshotParts: 2,
          }),
          batch({
            sequence: 2n,
            events: [newEvent("b"), newEvent("c")],
            snapshotPart: 2,
            snapshotParts: 2,
          }),
          batch({ sequence: 3n, events: [newEvent("d")] }),
        ],
      },
    ]);

    await waitFor(
      () => rows(harness.api).has("d") && harness.snapshots.at(-1)?.join(",") === "a,b,c,d",
    );
    expect([...rows(harness.api).keys()].sort()).toEqual(["a", "b", "c", "d"]);
    // No snapshot ever exposed the incomplete group.
    expect(harness.snapshots.some((ids) => ids.includes("a") && !ids.includes("c"))).toBe(false);
    expect(harness.snapshots[harness.snapshots.length - 1]).toEqual(["a", "b", "c", "d"]);
  });

  it("refuses a missing/out-of-order snapshot part and recovers from a complete baseline", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({
            sequence: 1n,
            reset: true,
            events: [newEvent("a")],
            snapshotPart: 1,
            snapshotParts: 3,
          }),
          // Part 2 is missing: this continuation cannot complete the group.
          batch({
            sequence: 2n,
            events: [newEvent("c")],
            snapshotPart: 3,
            snapshotParts: 3,
          }),
        ],
      },
      {
        messages: [
          batch({ sequence: 1n, reset: true, events: [newEvent("a"), newEvent("b"), newEvent("c")] }),
        ],
      },
    ]);

    await waitFor(
      () => rows(harness.api).has("c") && harness.snapshots.at(-1)?.join(",") === "a,b,c",
    );
    expect([...rows(harness.api).keys()].sort()).toEqual(["a", "b", "c"]);
    expect(harness.snapshots.filter((ids) => ids.length > 0)).toEqual([["a", "b", "c"]]);
  });

  it("keeps applying plain ordered batches from an older daemon without ordering fields", async () => {
    const harness = await startHarness([
      {
        messages: [
          batch({ instanceId: "", sequence: 0n, reset: true, events: [newEvent("a")] }),
          batch({ instanceId: "", sequence: 0n, events: [updateEvent("a", 5n, 7n)] }),
          batch({ instanceId: "", sequence: 0n, events: [closedEvent("a", 1234n)] }),
        ],
      },
    ]);

    await waitFor(() => rows(harness.api).get("a")?.closedAt === 1234);
    expect(harness.subscriptionCount()).toBe(1);
    expect(rows(harness.api).get("a")?.uplinkTotal).toBe(5n);
    expect(rows(harness.api).get("a")?.downlinkTotal).toBe(7n);
  });

  it("surfaces an error after the resync budget instead of resubscribing forever", async () => {
    // Every subscription starts with a good baseline and then loses its next increment. The
    // fresh baseline must not reset the repair budget: otherwise this loops (20ms per
    // subscription) forever, never reports the stream unhealthy and keeps the stale rows.
    const scripts = Array.from({ length: 12 }, () => ({
      messages: [
        batch({ sequence: 1n, reset: true, events: [newEvent("a")] }),
        batch({ sequence: 3n, events: [newEvent("ghost")] }),
      ],
    }));
    const harness = await startHarness(scripts);

    await waitFor(() => harness.api.connections.getSnapshot().phase === "error");
    expect(harness.api.connections.getSnapshot().error ?? "").toContain("resynchron");
    // Initial subscription + four repairs = five subscriptions; the fifth lost increment is the
    // one that reports the error.
    expect(harness.subscriptionCount()).toBe(5);
    // The error stops the hot loop until StreamStore's own backoff retry.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(harness.subscriptionCount()).toBe(5);
  });
});
