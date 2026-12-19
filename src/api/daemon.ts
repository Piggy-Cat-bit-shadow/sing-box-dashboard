import type { DescMessage, DescMethodBiDiStreaming } from "@bufbuild/protobuf";
import type { Client, Transport } from "@connectrpc/connect";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcWebTransport } from "@connectrpc/connect-web";

import { MIN_API_VERSION } from "../app/capabilities";
import {
  DeprecatedWarning,
  Group,
  GroupItem,
  LogLevel,
  ServiceStatus,
  ServiceStatus_Type,
  StartedService,
  Status,
  TailscaleEndpointStatus,
  USBIPServerStatus,
  type OpenConnectEndpointStatus,
  type OpenVPNEndpointStatus,
  type SelectOutboundResponse,
} from "../gen/daemon/started_service_pb";
import {
  openBidirectionalStream,
  type BidirectionalStream,
  type BidirectionalStreamHandlers,
} from "./bidirectional";
import { serverConnectUrl, type Server } from "./config";
import { ConnectionEventStore, type ConnectionsData } from "./connectionEvents";
import { StreamStore } from "./stream";

export type { ConnectionRow, ConnectionsData } from "./connectionEvents";

export const STATUS_HISTORY_LENGTH = 30;
const LOG_MAX_ENTRIES = 3000;

export interface ServiceStatusData {
  status: ServiceStatus | null;
  /**
   * Identifies the service instance selection revisions belong to.
   *
   * A selector's revision counter is per Box. It restarts at zero after a reload, and a new
   * daemon process is a new instance as well. Both real boundaries move this counter; reopening
   * the status stream against the same running Box (the visibilitychange/pageshow kick calls
   * reconnectNow) must not: it would throw away a legitimate in-flight attempt and its revision
   * baseline. GetStartedAt() names the Box when the peer supports it.
   */
  instanceEpoch: number;
}

export interface StatusData {
  current: Status | null;
  uplinkHistory: number[];
  downlinkHistory: number[];
}

export interface GroupsData {
  groups: Group[];
  loaded: boolean;
}

export interface ClashModeData {
  modeList: string[];
  currentMode: string;
  loaded: boolean;
}

export interface LogEntry {
  id: number;
  level: LogLevel;
  message: string;
}

export interface LogsData {
  entries: LogEntry[];
  defaultLevel: LogLevel | null;
}

export interface OutboundsData {
  outbounds: GroupItem[];
  loaded: boolean;
}

export interface TailscaleData {
  endpoints: TailscaleEndpointStatus[];
  loaded: boolean;
}

export interface UsbipData {
  servers: USBIPServerStatus[];
  loaded: boolean;
}

export interface OpenConnectData {
  endpoints: OpenConnectEndpointStatus[];
  loaded: boolean;
}

export interface OpenVPNData {
  endpoints: OpenVPNEndpointStatus[];
  loaded: boolean;
}

export interface ServerInfo {
  version: string;
  apiVersion: number;
}

// The configuration RPCs carry JSON on purpose: the kernel can add a domain without forcing this
// client to regenerate every message, and an older kernel without the RPC answers Unimplemented.
export interface ServiceChangeDomainPlan {
  domain: string;
  supported?: boolean;
  currentRevision?: string;
  targetRevision?: string;
  liveRefresh?: boolean;
  liveRefreshReason?: string;
  changes?: string[];
  tags?: string[];
}

export interface ProviderRefreshResult {
  tag: string;
  status: string;
  requestedRevision?: string;
  appliedRevision?: string;
  pendingTags?: string[];
  restartRequired?: boolean;
  reason?: string;
}

export interface ProviderDomainReport {
  domain: string;
  status: string;
  results?: ProviderRefreshResult[];
  restartRequired: boolean;
  reason?: string;
  revision?: string;
}

export interface ServiceChangePlan {
  started: boolean;
  currentRevision?: string;
  targetRevision?: string;
  unchanged: boolean;
  liveOnly: boolean;
  restartRequired: boolean;
  changedDocument: boolean;
  stale?: boolean;
  changedSections?: string[];
  mode?: ServiceChangeDomainPlan;
  dns?: ServiceChangeDomainPlan;
  rule?: ServiceChangeDomainPlan;
  provider?: ServiceChangeDomainPlan;
}

export interface ServiceChangeReport {
  plan: ServiceChangePlan;
  status: string;
  restartRequired: boolean;
  retained: boolean;
  activeRevision?: string;
  persistence?: string;
  persistenceWarning?: string;
  reason?: string;
  time: string;
  applied?: unknown[];
  provider?: ProviderDomainReport;
}

export interface ConfigRecoveryInfo {
  time: string;
  failedRevision: string;
  activeRevision: string;
  error: string;
}

export function decodeJSONDocument<T>(json: string): T | null {
  const value: unknown = JSON.parse(json);
  if (value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("configuration document is not an object");
  }
  // Unknown fields are deliberately kept: the kernel may add one before this client knows it.
  return value as T;
}

export function isConfigurationRPCAvailable(error: unknown): boolean {
  return error instanceof ConnectError && error.code === Code.Unimplemented;
}

const SUBSCRIPTION_INTERVAL = 1_000_000_000n;

export class DaemonApi {
  readonly config: Server;
  readonly client: Client<typeof StartedService>;
  private readonly bidirectionalTransport: Transport | undefined;
  private readonly language: string;

  readonly serviceStatus: StreamStore<ServiceStatusData>;
  readonly status: StreamStore<StatusData>;
  readonly groups: StreamStore<GroupsData>;
  readonly clashMode: StreamStore<ClashModeData>;
  readonly logs: StreamStore<LogsData>;
  readonly connections: StreamStore<ConnectionsData>;
  readonly outbounds: StreamStore<OutboundsData>;
  readonly tailscale: StreamStore<TailscaleData>;
  readonly usbip: StreamStore<UsbipData>;
  readonly openConnect: StreamStore<OpenConnectData>;
  readonly openVPN: StreamStore<OpenVPNData>;

  private logSequence = 0;
  private versionCache: ServerInfo | null = null;
  /** GetStartedAt() of the Box that last set `instanceEpoch`. Null until a subscription names it. */
  private statusInstanceStartedAt: bigint | null = null;

  constructor(config: Server, language: string, transport?: Transport) {
    this.config = config;
    this.language = language;
    this.bidirectionalTransport = transport ? withLanguageHeader(transport, language) : undefined;
    this.client = createClient(
      StartedService,
      this.bidirectionalTransport ??
        createGrpcWebTransport({
          baseUrl: serverConnectUrl(config.url),
          interceptors: [
            (next) => (request) => {
              request.header.set("Accept-Language", language);
              if (config.secret) {
                request.header.set("Authorization", `Bearer ${config.secret}`);
              }
              return next(request);
            },
          ],
        }),
    );
    this.serviceStatus = new StreamStore<ServiceStatusData>(
      () => ({ status: null, instanceEpoch: 0 }),
      async ({ signal, update }) => {
        let freshSubscription = true;
        for await (const message of this.client.subscribeServiceStatus({}, { signal })) {
          let startedAt: bigint | undefined;
          const needsInstance =
            freshSubscription ||
            (message.status === ServiceStatus_Type.STARTED &&
              this.statusInstanceStartedAt === null);
          if (needsInstance) {
            try {
              startedAt = (await this.client.getStartedAt({}, { signal })).startedAt;
            } catch {
              if (signal.aborted) {
                return;
              }
              // A peer that predates GetStartedAt cannot name its Box. Keep the conservative
              // behaviour for it: a reopened subscription may be a different instance.
              startedAt = undefined;
            }
            if (signal.aborted) {
              return;
            }
          }
          update((data) => {
            const previous = data.status?.status;
            const leftStarted =
              previous === ServiceStatus_Type.STARTED &&
              message.status !== ServiceStatus_Type.STARTED;
            let bump = data.instanceEpoch === 0 || leftStarted;
            if (freshSubscription) {
              if (startedAt === undefined) {
                bump = true;
              } else if (
                message.status === ServiceStatus_Type.STARTED &&
                startedAt > 0n
              ) {
                bump =
                  bump ||
                  (this.statusInstanceStartedAt !== null &&
                    startedAt !== this.statusInstanceStartedAt);
              }
            }
            if (leftStarted) {
              // The next Box has a new start stamp; the transition already opened its scope.
              this.statusInstanceStartedAt = null;
            } else if (message.status === ServiceStatus_Type.STARTED) {
              if (startedAt !== undefined && startedAt > 0n) {
                this.statusInstanceStartedAt = startedAt;
              }
            } else {
              // A failed reload keeps the previous stamp; no Box is running while not STARTED.
              this.statusInstanceStartedAt = null;
            }
            freshSubscription = false;
            return {
              ...data,
              status: message,
              instanceEpoch: data.instanceEpoch + (bump ? 1 : 0),
            };
          });
        }
      },
    );

    this.status = new StreamStore<StatusData>(
      () => ({ current: null, uplinkHistory: [], downlinkHistory: [] }),
      async ({ signal, update }) => {
        for await (const message of this.client.subscribeStatus(
          { interval: SUBSCRIPTION_INTERVAL },
          { signal },
        )) {
          update((data) => ({
            current: message,
            uplinkHistory: appendHistory(data.uplinkHistory, Number(message.uplink)),
            downlinkHistory: appendHistory(data.downlinkHistory, Number(message.downlink)),
          }));
        }
      },
    );

    this.groups = new StreamStore<GroupsData>(
      () => ({ groups: [], loaded: false }),
      async ({ signal, update }) => {
        for await (const message of this.client.subscribeGroups({}, { signal })) {
          update(() => ({ groups: message.group, loaded: true }));
        }
      },
    );

    this.clashMode = new StreamStore<ClashModeData>(
      () => ({ modeList: [], currentMode: "", loaded: false }),
      async ({ signal, update }) => {
        const initial = await this.client.getClashModeStatus({}, { signal });
        update(() => ({
          modeList: initial.modeList,
          currentMode: initial.currentMode,
          loaded: true,
        }));
        for await (const message of this.client.subscribeClashMode({}, { signal })) {
          update((data) => ({ ...data, currentMode: message.mode }));
        }
      },
    );

    this.logs = new StreamStore<LogsData>(
      () => ({ entries: [], defaultLevel: null }),
      async ({ signal, update }) => {

        let levelFetched = false;
        const fetchDefaultLevel = () => {
          const statusType = this.serviceStatus.getSnapshot().data.status?.status;
          if (
            levelFetched ||
            (statusType !== ServiceStatus_Type.STARTING &&
              statusType !== ServiceStatus_Type.STARTED)
          ) {
            return;
          }
          levelFetched = true;
          void this.client.getDefaultLogLevel({}, { signal }).then(
            (defaultLevel) => update((data) => ({ ...data, defaultLevel: defaultLevel.level })),
            () => {
              levelFetched = false;
            },
          );
        };
        const unsubscribeStatus = this.serviceStatus.subscribe(fetchDefaultLevel);
        try {
          for await (const message of this.client.subscribeLog({}, { signal })) {
            if (message.reset) {
              levelFetched = false;
              fetchDefaultLevel();
            }
            update((data) => {
              let entries = message.reset ? [] : data.entries;
              const appended = message.messages.map((logMessage) => ({
                id: this.logSequence++,
                level: logMessage.level,
                message: logMessage.message,
              }));
              entries = entries.concat(appended);
              if (entries.length > LOG_MAX_ENTRIES) {
                entries = entries.slice(entries.length - LOG_MAX_ENTRIES);
              }
              return { ...data, entries };
            });
          }
        } finally {
          unsubscribeStatus();
        }
      },
    );

    this.connections = new StreamStore<ConnectionsData>(
      () => ({ rows: new Map(), loaded: false }),
      async ({ signal, update }) => {
        const table = new ConnectionEventStore();
        let consecutiveResyncs = 0;
        while (!signal.aborted) {
          const subscription = table.beginSubscription();
          const streamController = new AbortController();
          const abortStream = () => streamController.abort();
          signal.addEventListener("abort", abortStream, { once: true });
          let resync = false;
          try {
            for await (const message of this.client.subscribeConnections(
              { interval: SUBSCRIPTION_INTERVAL },
              { signal: streamController.signal },
            )) {
              if (signal.aborted) {
                return;
              }
              const verdict = table.ingest(message, subscription);
              if (verdict === "resync") {
                // Do not apply the incomplete batch: drop this subscription and open a new one,
                // whose first message is the kernel's fresh snapshot.
                resync = true;
                break;
              }
              if (verdict === "accepted") {
                update(() => table.snapshot());
              }
              // "stale" (a duplicate) and "assembling" (a partial snapshot group) change nothing.
            }
          } catch (error) {
            if (signal.aborted) {
              return;
            }
            // A transport failure keeps StreamStore's error/backoff policy; swallowing it here
            // would pretend the list is healthy while no stream exists.
            throw error;
          } finally {
            signal.removeEventListener("abort", abortStream);
            streamController.abort();
          }
          if (signal.aborted) {
            return;
          }
          if (resync) {
            consecutiveResyncs += 1;
            if (consecutiveResyncs > CONNECTION_RESYNC_ATTEMPTS) {
              throw new Error(
                "connection events could not be resynchronised after repeated incomplete batches",
              );
            }
            await delayAbortable(20 * consecutiveResyncs, signal);
          } else {
            // A normal EOF happens when the kernel replaces the Box (the subscription's traffic
            // manager ends). Subscribe again promptly; the first batch is a baseline and applies
            // atomically, so the previous rows are replaced rather than merged with a new Box.
            table.invalidate();
            update(() => table.snapshot());
            await delayAbortable(50, signal);
          }
        }
      },
      true,
    );

    this.outbounds = new StreamStore<OutboundsData>(
      () => ({ outbounds: [], loaded: false }),
      async ({ signal, update }) => {
        for await (const message of this.client.subscribeOutbounds({}, { signal })) {
          update(() => ({ outbounds: message.outbounds, loaded: true }));
        }
      },
    );

    this.tailscale = new StreamStore<TailscaleData>(
      () => ({ endpoints: [], loaded: false }),
      async ({ signal, update }) => {
        for await (const message of this.client.subscribeTailscaleStatus({}, { signal })) {
          update(() => ({ endpoints: message.endpoints, loaded: true }));
        }
      },
    );

    this.usbip = new StreamStore<UsbipData>(
      () => ({ servers: [], loaded: false }),
      async ({ signal, update }) => {
        const { apiVersion } = await this.serverInfo();
        if (apiVersion < MIN_API_VERSION.usbip) {
          throw new ConnectError(
            `requires server API version ${MIN_API_VERSION.usbip}`,
            Code.Unimplemented,
          );
        }
        for await (const message of this.client.subscribeUSBIPServerStatus({}, { signal })) {
          update(() => ({ servers: message.servers, loaded: true }));
        }
      },
    );

    this.openConnect = new StreamStore<OpenConnectData>(
      () => ({ endpoints: [], loaded: false }),
      async ({ signal, update }) => {
        await this.requireApiVersion(MIN_API_VERSION.openVpnAndOpenConnect);
        for await (const message of this.client.subscribeOpenConnectStatus({}, { signal })) {
          update(() => ({ endpoints: message.endpoints, loaded: true }));
        }
      },
      true,
    );

    this.openVPN = new StreamStore<OpenVPNData>(
      () => ({ endpoints: [], loaded: false }),
      async ({ signal, update }) => {
        await this.requireApiVersion(MIN_API_VERSION.openVpnAndOpenConnect);
        for await (const message of this.client.subscribeOpenVPNStatus({}, { signal })) {
          update(() => ({ endpoints: message.endpoints, loaded: true }));
        }
      },
      true,
    );
  }

  openBidirectionalStream<I extends DescMessage, O extends DescMessage>(
    method: DescMethodBiDiStreaming<I, O>,
    handlers: BidirectionalStreamHandlers<O>,
  ): BidirectionalStream<I> {
    return openBidirectionalStream(
      this.config,
      this.language,
      method,
      handlers,
      this.bidirectionalTransport,
    );
  }

  retryNow(): void {
    this.serviceStatus.retryNow();
    this.status.retryNow();
    this.groups.retryNow();
    this.clashMode.retryNow();
    this.logs.retryNow();
    this.connections.retryNow();
    this.outbounds.retryNow();
    this.tailscale.retryNow();
    this.usbip.retryNow();
    this.openConnect.retryNow();
    this.openVPN.retryNow();
  }

  reconnectNow(): void {
    this.serviceStatus.reconnectNow();
    this.status.reconnectNow();
    this.groups.reconnectNow();
    this.clashMode.reconnectNow();
    this.logs.reconnectNow();
    this.connections.reconnectNow();
    this.outbounds.reconnectNow();
    this.tailscale.reconnectNow();
    this.usbip.reconnectNow();
  }

  async urlTest(outboundTag: string): Promise<void> {
    await this.client.uRLTest({ outboundTag });
  }

  async selectOutbound(groupTag: string, outboundTag: string): Promise<void> {
    await this.client.selectOutbound({ groupTag, outboundTag });
  }

  /**
   * A selection that carries the caller's attempt identity and the group revision it last saw.
   *
   * The answer is the group's state after the selection, so the page can settle only the attempt
   * that still owns the row. An old daemon answers without the identity fields (requestId 0); that
   * is a capability answer, not a confirmation.
   */
  async selectOutboundWithRequest(
    groupTag: string,
    outboundTag: string,
    requestId: bigint,
    expectedRevision: bigint,
  ): Promise<SelectOutboundResponse> {
    return await this.client.selectOutbound({ groupTag, outboundTag, requestId, expectedRevision });
  }

  async setGroupExpand(groupTag: string, isExpand: boolean): Promise<void> {
    await this.client.setGroupExpand({ groupTag, isExpand });
  }

  async setClashMode(mode: string): Promise<void> {
    await this.client.setClashMode({ mode });
  }

  async closeConnection(id: string): Promise<void> {
    await this.client.closeConnection({ id });
  }

  async closeAllConnections(): Promise<void> {
    await this.client.closeAllConnections({});
  }

  async clearLogs(): Promise<void> {
    await this.client.clearLogs({});
  }

  async serverInfo(): Promise<ServerInfo> {
    if (!this.versionCache) {
      const response = await this.client.getVersion({});
      this.versionCache = { version: response.version, apiVersion: response.apiVersion };
    }
    return this.versionCache;
  }

  private async requireApiVersion(min: number): Promise<void> {
    const { apiVersion } = await this.serverInfo();
    if (apiVersion < min) {
      throw new ConnectError(`requires server API version ${min}`, Code.Unimplemented);
    }
  }

  async getStartedAt(): Promise<number> {
    const response = await this.client.getStartedAt({});
    return Number(response.startedAt);
  }

  async previewServiceChange(configContent: string): Promise<ServiceChangePlan | null> {
    try {
      const response = await this.client.previewServiceChange({ configContent });
      return decodeJSONDocument<ServiceChangePlan>(response.json);
    } catch (error) {
      if (isConfigurationRPCAvailable(error)) {
        return null;
      }
      throw error;
    }
  }

  async lastServiceChange(): Promise<ServiceChangeReport | null> {
    try {
      const response = await this.client.getLastServiceChange({});
      return decodeJSONDocument<ServiceChangeReport>(response.json);
    } catch (error) {
      if (isConfigurationRPCAvailable(error)) {
        return null;
      }
      throw error;
    }
  }

  async lastConfigRecovery(): Promise<ConfigRecoveryInfo | null> {
    try {
      const response = await this.client.getLastConfigRecovery({});
      return decodeJSONDocument<ConfigRecoveryInfo>(response.json);
    } catch (error) {
      if (isConfigurationRPCAvailable(error)) {
        return null;
      }
      throw error;
    }
  }

  async getDeprecatedWarnings(): Promise<DeprecatedWarning[]> {
    const response = await this.client.getDeprecatedWarnings({});
    return response.warnings;
  }

  async setTailscaleExitNode(endpointTag: string, stableID: string): Promise<void> {
    await this.client.setTailscaleExitNode({ endpointTag, stableID });
  }

  async tailscaleLogout(endpointTag: string): Promise<void> {
    await this.client.tailscaleLogout({ endpointTag });
  }
}

function withLanguageHeader(transport: Transport, language: string): Transport {
  const addLanguage = (header: HeadersInit | undefined) => {
    const result = new Headers(header);
    result.set("Accept-Language", language);
    return result;
  };
  return {
    unary: (method, signal, timeoutMs, header, input, contextValues) =>
      transport.unary(method, signal, timeoutMs, addLanguage(header), input, contextValues),
    stream: (method, signal, timeoutMs, header, input, contextValues) =>
      transport.stream(method, signal, timeoutMs, addLanguage(header), input, contextValues),
  };
}

function appendHistory(history: number[], value: number): number[] {
  const next = history.concat(value);
  if (next.length > STATUS_HISTORY_LENGTH) {
    return next.slice(next.length - STATUS_HISTORY_LENGTH);
  }
  return next;
}

const CONNECTION_RESYNC_ATTEMPTS = 4;

function delayAbortable(durationMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, durationMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}
