/// <reference types="node" />

import { create } from "@bufbuild/protobuf";
import { connectNodeAdapter, createGrpcTransport } from "@connectrpc/connect-node";
import { createServer, type Http2Server } from "node:http2";
import { afterEach, describe, expect, it } from "vitest";

import {
  SelectOutboundResponseSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedService,
  StartedAtSchema,
  type ServiceStatus,
} from "../gen/daemon/started_service_pb";
import { DaemonApi } from "./daemon";

function status(type: ServiceStatus_Type, errorMessage = ""): ServiceStatus {
  return create(ServiceStatusSchema, { status: type, errorMessage });
}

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
      throw new Error("timed out waiting for daemon state");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const servers: Http2Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

describe("DaemonApi session identity and selection transport", () => {
  it("moves instanceEpoch on a reload transition and on a fresh subscription", async () => {
    const scripts: ServiceStatus[][] = [
      [
        status(ServiceStatus_Type.STARTED),
        status(ServiceStatus_Type.STARTING),
        status(ServiceStatus_Type.STARTED),
      ],
      [status(ServiceStatus_Type.STARTED)],
    ];
    let subscriptions = 0;
    const server = createServer(
      connectNodeAdapter({
        routes: (router) => {
          router.service(StartedService, {
            async *subscribeServiceStatus(_request, context) {
              const script = scripts[subscriptions] ?? [];
              subscriptions += 1;
              for (const message of script) {
                if (context.signal.aborted) {
                  return;
                }
                yield message;
              }
              await waitForAbort(context.signal);
            },
          });
        },
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test server did not get a TCP port");
    }
    const api = new DaemonApi(
      { id: "test", name: "test", url: "", secret: "" },
      "en",
      createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` }),
    );
    const unsubscribe = api.serviceStatus.subscribe(() => {});

    // First subscription: STARTED -> STARTING bumps once, the new STARTED does not bump again.
    await waitFor(
      () =>
        api.serviceStatus.getSnapshot().data.status?.status === ServiceStatus_Type.STARTED &&
        api.serviceStatus.getSnapshot().data.instanceEpoch === 2,
    );
    expect(api.serviceStatus.getSnapshot().data.instanceEpoch).toBe(2);
    expect(subscriptions).toBe(1);

    // A fresh subscription (reconnect/remote switch) is a new instance scope even when its
    // first status is already STARTED again.
    api.serviceStatus.reconnectNow();
    await waitFor(() => api.serviceStatus.getSnapshot().data.instanceEpoch === 3);
    expect(api.serviceStatus.getSnapshot().data.status?.status).toBe(ServiceStatus_Type.STARTED);
    expect(subscriptions).toBeGreaterThanOrEqual(2);
    unsubscribe();
  });

  it("keeps the Box scope across resubscriptions and only moves it when the Box really changes", async () => {
    let startedAt = 1_700_000_000_000n;
    let subscriptions = 0;
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const scripts: ServiceStatus[][] = [
      [status(ServiceStatus_Type.STARTED)],
      [status(ServiceStatus_Type.STARTED, "reconnected-same-box")],
      [status(ServiceStatus_Type.STARTED, "reloaded-while-disconnected")],
      [],
      [status(ServiceStatus_Type.STARTED, "reloaded-while-disconnected-again")],
      [status(ServiceStatus_Type.STARTED, "same-box-again")],
    ];
    const server = createServer(
      connectNodeAdapter({
        routes: (router) => {
          router.service(StartedService, {
            async *subscribeServiceStatus(_request, context) {
              const index = subscriptions;
              subscriptions += 1;
              if (index === 3) {
                yield status(ServiceStatus_Type.STARTED, "reconnected-same-start");
                yield status(ServiceStatus_Type.STARTING, "reloading");
                await reloadGate;
                if (context.signal.aborted) {
                  return;
                }
                yield status(ServiceStatus_Type.STARTED, "reloaded-observed");
                await waitForAbort(context.signal);
                return;
              }
              const script = scripts[index] ?? [];
              for (const message of script) {
                if (context.signal.aborted) {
                  return;
                }
                yield message;
              }
              await waitForAbort(context.signal);
            },
            async getStartedAt() {
              return create(StartedAtSchema, { startedAt });
            },
          });
        },
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test server did not get a TCP port");
    }
    const api = new DaemonApi(
      { id: "test", name: "test", url: "", secret: "" },
      "en",
      createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` }),
    );
    const unsubscribe = api.serviceStatus.subscribe(() => {});
    const snapshot = () => api.serviceStatus.getSnapshot().data;

    try {
      await waitFor(
        () =>
          snapshot().status?.status === ServiceStatus_Type.STARTED &&
          snapshot().instanceEpoch === 1,
      );
      expect(snapshot().instanceEpoch).toBe(1);

      // The dashboard's visibilitychange/pageshow/online kick calls reconnectNow(). This reopens
      // the status stream against the SAME Box, so it must not invalidate in-flight selections.
      api.serviceStatus.reconnectNow();
      await waitFor(() => snapshot().status?.errorMessage === "reconnected-same-box");
      expect(snapshot().instanceEpoch).toBe(1);

      // A reload that happened while the stream was down is named by the new startedAt.
      startedAt = 1_700_000_001_000n;
      api.serviceStatus.reconnectNow();
      await waitFor(() => snapshot().status?.errorMessage === "reloaded-while-disconnected");
      expect(snapshot().instanceEpoch).toBe(2);

      // Observing the reload through STARTING opens the new scope once. The STARTED that
      // follows names the new Box through startedAt, which must be remembered without opening
      // yet another scope (or the next reload-during-a-disconnect would go unnoticed).
      api.serviceStatus.reconnectNow();
      await waitFor(() => snapshot().status?.errorMessage === "reloading");
      expect(snapshot().instanceEpoch).toBe(3);
      startedAt = 1_700_000_002_000n;
      releaseReload();
      await waitFor(() => snapshot().status?.errorMessage === "reloaded-observed");
      expect(snapshot().instanceEpoch).toBe(3);

      // Another reload while the stream is down is still detected from the changed startedAt.
      startedAt = 1_700_000_003_000n;
      api.serviceStatus.reconnectNow();
      await waitFor(
        () => snapshot().status?.errorMessage === "reloaded-while-disconnected-again",
      );
      expect(snapshot().instanceEpoch).toBe(4);

      // Resubscribing the already-known Box (same startedAt) must not move the scope again.
      api.serviceStatus.reconnectNow();
      await waitFor(() => snapshot().status?.errorMessage === "same-box-again");
      expect(snapshot().instanceEpoch).toBe(4);
    } finally {
      unsubscribe();
    }
  });

  it("sends requestId and expectedRevision on the wire and returns the read-back fields", async () => {
    const seen: { groupTag: string; outboundTag: string; requestId: bigint; expectedRevision: bigint }[] = [];
    const server = createServer(
      connectNodeAdapter({
        routes: (router) => {
          router.service(StartedService, {
            async selectOutbound(request) {
              seen.push({
                groupTag: request.groupTag,
                outboundTag: request.outboundTag,
                requestId: request.requestId,
                expectedRevision: request.expectedRevision,
              });
              return create(SelectOutboundResponseSchema, {
                requestId: request.requestId,
                appliedRevision: 7n,
                appliedOutboundTag: "member-c",
                stale: request.expectedRevision !== 9n,
              });
            },
          });
        },
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test server did not get a TCP port");
    }
    const api = new DaemonApi(
      { id: "test", name: "test", url: "", secret: "" },
      "en",
      createGrpcTransport({ baseUrl: `http://127.0.0.1:${address.port}` }),
    );

    const response = await api.selectOutboundWithRequest("group-a", "member-b", 42n, 9n);
    expect(seen).toEqual([
      { groupTag: "group-a", outboundTag: "member-b", requestId: 42n, expectedRevision: 9n },
    ]);
    expect(response.requestId).toBe(42n);
    expect(response.appliedRevision).toBe(7n);
    expect(response.appliedOutboundTag).toBe("member-c");
    expect(response.stale).toBe(false);

    const stale = await api.selectOutboundWithRequest("group-a", "member-b", 43n, 2n);
    expect(stale.requestId).toBe(43n);
    expect(stale.stale).toBe(true);
  });
});
