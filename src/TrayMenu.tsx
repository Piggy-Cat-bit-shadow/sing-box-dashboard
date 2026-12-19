import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";

import { DaemonApi } from "./api/daemon";
import type { Server } from "./api/config";
import { urlTestResult } from "./api/format";
import { useStream } from "./api/stream";
import {
  applyAccent,
  applyTheme,
  loadAccentPreference,
  loadThemePreference,
  watchSystemTheme,
} from "./app/context";
import { useDaemonConnection, useDesktopProfiles } from "./app/desktop";
import type { DesktopHost } from "./app/desktop";
import { dismissError, showError, useCurrentError } from "./app/errorStore";
import { I18nProvider, useI18n } from "./app/i18n";
import { Icon } from "./components/Icon";
import { Spinner, Switch } from "./components/ui";
import { ServiceStatus_Type } from "./gen/daemon/started_service_pb";
import type { Group } from "./gen/daemon/started_service_pb";
import { cx } from "./lib/cx";
import { SelectionLedger } from "./lib/selectionLedger";
import { watchStoredValues } from "./lib/storage";
import styles from "./TrayMenu.module.css";

const TRAY_LOCAL_SERVER: Server = { id: "tray-local", name: "sing-box", url: "", secret: "" };

const HOVER_CLOSE_DELAY = 180;

const GROUPS_SUBMENU = "\0groups";
const PROFILES_SUBMENU = "\0profiles";

function numericStyleValue(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function alignCascadeToParent(root: HTMLElement, level: string) {
  const parent = root.querySelector<HTMLElement>(
    `[data-tray-submenu-parent="${level}"][data-tray-submenu-active="true"]`,
  );
  const cascade = root.querySelector<HTMLElement>(`[data-tray-cascade-level="${level}"]`);
  if (parent === null || cascade === null) {
    return;
  }
  cascade.style.transform = "";
  const content = root.closest<HTMLElement>("[data-tray-content]");
  if (content === null) {
    return;
  }
  const contentBounds = content.getBoundingClientRect();
  const contentStyle = getComputedStyle(content);
  const minimumTop = contentBounds.top + numericStyleValue(contentStyle.paddingTop);
  const maximumBottom = contentBounds.bottom - numericStyleValue(contentStyle.paddingBottom);
  const cascadeBounds = cascade.getBoundingClientRect();
  const maximumTop = Math.max(minimumTop, maximumBottom - cascadeBounds.height);
  const targetTop = Math.min(
    Math.max(parent.getBoundingClientRect().top, minimumTop),
    maximumTop,
  );
  cascade.style.transform = `translateY(${Math.round(targetTop - cascadeBounds.top)}px)`;
}

export function TrayMenu(props: { desktop: DesktopHost }) {
  return (
    <I18nProvider>
      <TrayMenuContent host={props.desktop} />
    </I18nProvider>
  );
}

function useTrayTheme() {
  useEffect(() => {
    const apply = () => {
      applyTheme(loadThemePreference());
      applyAccent(loadAccentPreference());
    };
    apply();
    const unwatchSystem = watchSystemTheme(loadThemePreference);
    const unwatchStored = watchStoredValues(apply);
    return () => {
      unwatchSystem();
      unwatchStored();
    };
  }, []);
}

interface SubmenuController {
  activeKey: string | null;
  open: (key: string) => void;
  scheduleClose: () => void;
  cancelClose: () => void;
  close: () => void;
}

function useSubmenuController(): SubmenuController {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const closeTimer = useRef<number | null>(null);

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const open = (key: string) => {
    cancelClose();
    setActiveKey(() => key);
  };
  const close = () => {
    cancelClose();
    setActiveKey(null);
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(close, HOVER_CLOSE_DELAY);
  };
  useEffect(() => cancelClose, []);
  return { activeKey, open, scheduleClose, cancelClose, close };
}

function useMenuKeyboard(controller: SubmenuController, closeMenu: () => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (controller.activeKey !== null) {
          controller.close();
        } else {
          closeMenu();
        }
        return;
      }
      if (event.key === "ArrowLeft" && controller.activeKey !== null) {
        controller.close();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
        return;
      }
      const focusables = [...document.querySelectorAll<HTMLElement>("button:not(:disabled)")];
      if (focusables.length === 0) {
        return;
      }
      const index = focusables.indexOf(document.activeElement as HTMLElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      focusables[(index + step + focusables.length) % focusables.length].focus();
      event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controller, closeMenu]);
}

function TrayMenuContent(props: { host: DesktopHost }) {
  const host = props.host;
  const { t, language } = useI18n();
  const closeMenu = () => host.application.closeTrayMenu();
  useTrayTheme();
  const controller = useSubmenuController();
  useMenuKeyboard(controller, closeMenu);
  const api = useMemo(
    () => new DaemonApi(TRAY_LOCAL_SERVER, language, host.transport),
    [host, language],
  );
  const connection = useDaemonConnection(host);
  const serviceStatus = useStream(api.serviceStatus);
  const groups = useStream(api.groups);
  const { selectedId, profiles } = useDesktopProfiles(host);
  const errorMessage = useCurrentError();
  const [busy, setBusy] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (contentRef.current !== null) {
      alignCascadeToParent(contentRef.current, "1");
    }
  });

  const connected = connection.phase === "connected";
  const statusType = serviceStatus.data.status?.status ?? ServiceStatus_Type.IDLE;
  const started = statusType === ServiceStatus_Type.STARTED;
  const switchOn =
    started ||
    statusType === ServiceStatus_Type.STARTING ||
    statusType === ServiceStatus_Type.STOPPING;
  const transitioning =
    statusType === ServiceStatus_Type.STARTING || statusType === ServiceStatus_Type.STOPPING;

  useEffect(() => {
    if (started) {
      api.groups.retryNow();
    }
  }, [started, api]);

  const toggleService = (value: boolean) => {
    setBusy(true);
    (value ? host.service.start() : host.service.stop())
      .catch(showError)
      .finally(() => {
        api.serviceStatus.reconnectNow();
        setBusy(false);
      });
  };

  const selectableGroups = groups.data.groups.filter((group) => group.selectable);
  const running = connected && started;

  const dismissOnBackground = (event: MouseEvent) => {
    if (event.target === event.currentTarget) {
      closeMenu();
    }
  };

  const cascade =
    controller.activeKey === null ? null : (
      controller.activeKey === PROFILES_SUBMENU ? (
        <div
          className={styles.submenu}
          data-tray-cascade-level="1"
          onMouseEnter={controller.cancelClose}
          onMouseLeave={controller.scheduleClose}
        >
          <ProfilesSubmenu
            profiles={profiles}
            selectedId={selectedId}
            onSelect={(id) => host.profiles.select(id).then(closeMenu).catch(showError)}
          />
        </div>
      ) : (
        <GroupsCascade
          groups={selectableGroups}
          api={api}
          selectionScope={serviceStatus.data.instanceEpoch}
          onMouseEnter={controller.cancelClose}
          onMouseLeave={controller.scheduleClose}
        />
      )
    );

  return (
    <div
      className={styles.viewport}
      role="presentation"
      onMouseLeave={controller.scheduleClose}
      onMouseDown={dismissOnBackground}
    >
      <div
        ref={contentRef}
        className={styles.content}
        role="presentation"
        data-tray-content
        onMouseDown={dismissOnBackground}
      >
        <div className={styles.panel} data-tray-panel>
          <div className={styles.header}>
            <span className={styles.title}>sing-box</span>
            {connected ? (
              <Switch
                label={t("Service")}
                value={switchOn}
                disabled={busy || transitioning || (!switchOn && profiles.length === 0)}
                onChange={toggleService}
              />
            ) : (
              <Spinner />
            )}
          </div>
          {errorMessage !== null && (
            <div className={styles.error}>
              <span className={styles.errorText}>{errorMessage}</span>
              <button type="button" className={styles.errorDismiss} aria-label={t("Ok")} onClick={dismissError}>
                <Icon name="close" size={14} />
              </button>
            </div>
          )}
          {running && selectableGroups.length > 0 && (
            <div className={styles.section}>
              <ParentRow
                menuKey={GROUPS_SUBMENU}
                label={t("Groups")}
                detail=""
                controller={controller}
              />
            </div>
          )}
          <div className={styles.section}>
            <ParentRow
              menuKey={PROFILES_SUBMENU}
              label={t("Profiles")}
              detail={profiles.find((profile) => profile.id === selectedId)?.name ?? ""}
              controller={controller}
            />
          </div>
          <div className={styles.section}>
            <button
              type="button"
              className={styles.row}
              onMouseEnter={controller.close}
              onClick={() => {
                host.application.showMainWindow();
                closeMenu();
              }}
            >
              <span className={styles.rowIcon}>
                <Icon name="open_in_new" size={16} />
              </span>
              <span className={styles.rowLabel}>{t("Open")}</span>
            </button>
            <button
              type="button"
              className={styles.row}
              onMouseEnter={controller.close}
              onClick={host.application.quit}
            >
              <span className={styles.rowIcon}>
                <Icon name="power_settings_new" size={16} />
              </span>
              <span className={styles.rowLabel}>{t("Quit")}</span>
            </button>
          </div>
        </div>
        {cascade}
      </div>
    </div>
  );
}

function ParentRow(props: {
  menuKey: string;
  label: string;
  detail: string;
  controller: SubmenuController;
}) {
  const { menuKey, label, detail, controller } = props;
  const active = controller.activeKey === menuKey;
  return (
    <button
      type="button"
      className={cx(styles.row, active && styles.rowActive)}
      aria-haspopup="menu"
      aria-expanded={active}
      data-tray-submenu-parent="1"
      data-tray-submenu-active={active}
      onMouseEnter={() => controller.open(menuKey)}
      onClick={() => controller.open(menuKey)}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "Enter") {
          event.preventDefault();
          controller.open(menuKey);
        }
      }}
    >
      <span className={styles.rowLabel}>{label}</span>
      {detail !== "" && <span className={styles.rowDetail}>{detail}</span>}
      <Icon name="keyboard_arrow_right" size={16} />
    </button>
  );
}

function GroupsCascade(props: {
  groups: Group[];
  api: DaemonApi;
  selectionScope: number;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const closeTimer = useRef<number | null>(null);
  const cascadeRef = useRef<HTMLDivElement>(null);
  const activeGroup = props.groups.find((group) => group.tag === activeTag) ?? null;
  const largestGroup = props.groups.reduce<Group | null>(
    (largest, group) => largest === null || group.items.length > largest.items.length ? group : largest,
    null,
  );

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const close = () => {
    cancelClose();
    setActiveTag(null);
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(close, HOVER_CLOSE_DELAY);
  };
  const open = (tag: string) => {
    cancelClose();
    setActiveTag(() => tag);
  };

  useLayoutEffect(() => {
    if (cascadeRef.current !== null) {
      alignCascadeToParent(cascadeRef.current, "2");
    }
  });

  useEffect(() => cancelClose, []);
  return (
    <div
      ref={cascadeRef}
      className={styles.cascade}
      data-tray-cascade-level="1"
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
    >
      <div className={styles.submenu}>
        <GroupsSubmenu
          groups={props.groups}
          api={props.api}
          activeTag={activeTag}
          onOpen={open}
          onClose={close}
        />
      </div>
      <div
        className={cx(styles.nodeSlot, activeGroup === null && styles.nodeSlotInactive)}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
      >
        {largestGroup !== null && <GroupNodesPlaceholder group={largestGroup} />}
        {activeGroup !== null && (
          <div className={styles.submenu} data-tray-cascade-level="2">
            <GroupNodes
              group={activeGroup}
              api={props.api}
              selectionScope={props.selectionScope}
              onClose={close}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function GroupsSubmenu(props: {
  groups: Group[];
  api: DaemonApi;
  activeTag: string | null;
  onOpen: (tag: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [testingAll, setTestingAll] = useState(false);

  return (
    <>
      <button
        type="button"
        className={styles.row}
        disabled={testingAll}
        onMouseEnter={props.onClose}
        onClick={() => {
          setTestingAll(true);
          Promise.all(props.groups.map((group) => props.api.urlTest(group.tag)))
            .catch(showError)
            .finally(() => setTestingAll(false));
        }}
      >
        <span className={styles.rowIcon}>
          {testingAll ? <Spinner /> : <Icon name="speed" size={16} />}
        </span>
        <span className={styles.rowLabel}>{t("URLTest All")}</span>
      </button>
      <button
        type="button"
        className={styles.row}
        onMouseEnter={props.onClose}
        onClick={() => props.api.closeAllConnections().catch(showError)}
      >
        <span className={styles.rowIcon}>
          <Icon name="close" size={16} />
        </span>
        <span className={styles.rowLabel}>{t("Close All Connections")}</span>
      </button>
      <div className={styles.section}>
        {props.groups.map((group) => (
          <button
            type="button"
            key={group.tag}
            className={cx(styles.row, props.activeTag === group.tag && styles.rowActive)}
            aria-haspopup="menu"
            aria-expanded={props.activeTag === group.tag}
            data-tray-submenu-parent="2"
            data-tray-submenu-active={props.activeTag === group.tag}
            onMouseEnter={() => props.onOpen(group.tag)}
            onClick={() => props.onOpen(group.tag)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "Enter") {
                event.preventDefault();
                props.onOpen(group.tag);
              }
            }}
          >
            <span className={styles.rowLabel}>{group.tag}</span>
            {group.selected !== "" && <span className={styles.rowDetail}>{group.selected}</span>}
            <Icon name="keyboard_arrow_right" size={16} />
          </button>
        ))}
      </div>
    </>
  );
}

export function GroupNodes(props: {
  group: Group;
  api: DaemonApi;
  selectionScope?: number;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const group = props.group;
  const scope = String(props.selectionScope ?? 0);
  const [testing, setTesting] = useState(false);
  // The latest selection attempt for this group, settled by the request identity the daemon
  // echoes. The menu is rebuilt from the groups stream, so this only has to keep the radio on the
  // attempt that is still in flight.
  const selectionLedger = useRef(new SelectionLedger());
  const [pendingSelection, setPendingSelection] = useState<string | null>(null);
  const selected = pendingSelection ?? group.selected;
  const lastStreamSelection = useRef(group.selected);

  useEffect(() => {
    if (selectionLedger.current.adoptScope(scope)) {
      setPendingSelection(null);
    }
  }, [scope]);

  useEffect(() => {
    if (pendingSelection !== null && group.selected === pendingSelection) {
      setPendingSelection(null);
    }
  }, [group.selected, pendingSelection]);

  useEffect(() => {
    if (lastStreamSelection.current === group.selected) {
      return;
    }
    lastStreamSelection.current = group.selected;
    // See GroupsView: an applied read-back may only hold the radio until the stream catches up.
    // A stream that moved to a different member is newer than the accepted answer.
    if (pendingSelection !== null && selectionLedger.current.pendingSelection(group.tag) === null) {
      setPendingSelection(null);
    }
  }, [group.selected, group.tag, pendingSelection]);

  const runURLTest = () => {
    setTesting(true);
    props.api
      .urlTest(group.tag)
      .catch(showError)
      .finally(() => setTesting(false));
  };

  const selectItem = (tag: string) => {
    if (tag === selected) {
      return;
    }
    if (selectionLedger.current.adoptScope(scope)) {
      setPendingSelection(null);
    }
    const snapshot = selectionLedger.current.begin(group.tag, tag, scope);
    setPendingSelection(tag);
    props.api
      .selectOutboundWithRequest(group.tag, tag, snapshot.requestId, snapshot.expectedRevision)
      .then((response) => {
        const settlement = selectionLedger.current.settle(snapshot, {
          requestId: response.requestId,
          appliedOutboundTag: response.appliedOutboundTag,
          appliedRevision: response.appliedRevision,
          stale: response.stale,
        });
        if (settlement.kind === "applied") {
          setPendingSelection(settlement.outboundTag);
        } else if (
          settlement.kind === "unconfirmed" ||
          settlement.kind === "failed" ||
          settlement.kind === "ignored-older-revision"
        ) {
          setPendingSelection(null);
        }
        // ignored-older-request: the newer attempt owns the overlay.
      })
      .catch((error: unknown) => {
        const settlement = selectionLedger.current.fail(snapshot, String(error));
        if (settlement.kind === "failed") {
          setPendingSelection(null);
          showError(error);
        }
      });
  };

  return (
    <>
      <button
        type="button"
        className={styles.row}
        disabled={testing}
        onClick={runURLTest}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }
        }}
      >
        <span className={styles.rowIcon}>
          {testing ? <Spinner /> : <Icon name="speed" size={16} />}
        </span>
        <span className={styles.rowLabel}>{t("URLTest")}</span>
      </button>
      <div className={styles.submenuList}>
        {group.items.map((item) => {
          const result = urlTestResult(item.urlTestDelay, item.urlTestTime, t("Timeout"));
          return (
            <button
              type="button"
              key={item.tag}
              className={styles.row}
              title={item.tag}
              aria-pressed={item.tag === selected}
              onClick={() => selectItem(item.tag)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  event.stopPropagation();
                  props.onClose();
                }
              }}
            >
              <span className={styles.rowIcon}>
                {item.tag === selected && <Icon name="check" size={16} />}
              </span>
              <span className={styles.rowLabel}>{item.tag}</span>
              {result.tested && (
                <span className={cx(styles.delay, styles[result.tone])}>{result.text}</span>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}

function GroupNodesPlaceholder(props: { group: Group }) {
  const { t } = useI18n();
  return (
    <div className={cx(styles.submenu, styles.submenuPlaceholder)} aria-hidden="true">
      <div className={styles.row}>
        <span className={styles.rowIcon} />
        <span className={styles.rowLabel}>URLTest</span>
      </div>
      <div className={styles.submenuList}>
        {props.group.items.map((item) => {
          const result = urlTestResult(item.urlTestDelay, item.urlTestTime, t("Timeout"));
          return (
            <div key={item.tag} className={styles.row}>
              <span className={styles.rowIcon} />
              <span className={styles.rowLabel}>{item.tag}</span>
              {result.tested && <span className={styles.delay}>{result.text}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ProfilesSubmenu(props: {
  profiles: { id: string; name: string }[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  if (props.profiles.length === 0) {
    return <div className={styles.emptyRow}>{t("Empty profiles")}</div>;
  }
  return (
    <div className={styles.submenuList}>
      {props.profiles.map((profile) => (
        <button type="button" key={profile.id} className={styles.row} onClick={() => props.onSelect(profile.id)}>
          <span className={styles.rowIcon}>
            {profile.id === props.selectedId && <Icon name="check" size={16} />}
          </span>
          <span className={styles.rowLabel}>{profile.name}</span>
        </button>
      ))}
    </div>
  );
}
