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
  type ServiceStatus,
} from "../gen/daemon/started_service_pb";
import { DaemonApi } from "./daemon";

function status(type: ServiceStatus_Type): ServiceStatus {
  return create(ServiceStatusSchema, { status: type });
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
