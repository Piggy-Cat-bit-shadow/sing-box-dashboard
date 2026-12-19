import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { proxyDisplayType, urlTestResult } from "../api/format";
import { useStream } from "../api/stream";
import { useApi } from "../app/context";
import { showError } from "../app/errorStore";
import { usePendingValue } from "../app/hooks";
import { useI18n } from "../app/i18n";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/PageHeader";
import { StreamStates } from "../components/StreamBanner";
import { Badge, Card, IconButton, MenuItem, Spinner, useContextMenu } from "../components/ui";
import type { Group, GroupItem } from "../gen/daemon/started_service_pb";
import styles from "./GroupsView.module.css";
import { cx } from "../lib/cx";
import { SelectionLedger } from "../lib/selectionLedger";

export function GroupsView() {
  const api = useApi();
  const { t } = useI18n();
  const groups = useStream(api.groups);
  // Every fresh service-status subscription and every transition out of STARTED (a reload passes
  // through STARTING) is a new selection scope: selector revisions and pending answers of the
  // previous Box must not leak into it.
  const serviceStatus = useStream(api.serviceStatus);

  return (
    <div className="page">
      <PageHeader title={t("Groups")} />
      <StreamStates
        snapshot={groups}
        loaded={groups.data.loaded}
        empty={groups.data.groups.length === 0}
        emptyIcon="folder"
        emptyMessage={t("Empty groups")}
      />
      {groups.data.groups.map((group) => (
        <GroupCard key={group.tag} group={group} selectionScope={serviceStatus.data.instanceEpoch} />
      ))}
    </div>
  );
}

export function GroupCard(props: { group: Group; selectionScope?: number }) {
  const api = useApi();
  const { t } = useI18n();
  const group = props.group;
  const scope = String(props.selectionScope ?? 0);
  const [testing, setTesting] = useState(false);
  const [expanded, setExpandOverride] = usePendingValue(group.isExpand);
  // The latest selection attempt for this group. A tag cannot tell two attempts apart, so the
  // answer is settled by the request id the daemon echoes.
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
    // The stream caught up with the member the user picked: the optimistic overlay can go.
    if (pendingSelection !== null && group.selected === pendingSelection) {
      setPendingSelection(null);
    }
  }, [group.selected, pendingSelection]);

  useEffect(() => {
    if (lastStreamSelection.current === group.selected) {
      return;
    }
    lastStreamSelection.current = group.selected;
    // An applied answer keeps its read-back as the overlay until the stream catches up. If the
    // stream has now moved to a DIFFERENT member (another client selected, or the Box changed),
    // that read-back is stale: the stream is the truth and must not stay pinned under the old
    // member forever.
    if (pendingSelection !== null && selectionLedger.current.pendingSelection(group.tag) === null) {
      setPendingSelection(null);
    }
  }, [group.selected, group.tag, pendingSelection]);

  const itemsPanel = useRef<HTMLDivElement>(null);
  const [itemsMounted, setItemsMounted] = useState(expanded);
  if (expanded && !itemsMounted) {
    setItemsMounted(true);
  }

  useLayoutEffect(() => {
    if (expanded || !itemsMounted || !itemsPanel.current) {
      return;
    }
    let cancelled = false;
    const transitions = itemsPanel.current.getAnimations();
    void Promise.allSettled(transitions.map((transition) => transition.finished)).then(() => {
      if (!cancelled) {
        setItemsMounted(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, itemsMounted]);

  const toggleExpand = () => {
    const next = !expanded;
    setExpandOverride(next);
    api.setGroupExpand(group.tag, next).catch(() => setExpandOverride(null));
  };

  const runURLTest = () => {
    setTesting(true);
    api
      .urlTest(group.tag)
      .catch(showError)
      .finally(() => setTesting(false));
  };

  const selectItem = (item: GroupItem) => {
    if (!group.selectable || item.tag === selected) {
      return;
    }
    if (selectionLedger.current.adoptScope(scope)) {
      setPendingSelection(null);
    }
    const snapshot = selectionLedger.current.begin(group.tag, item.tag, scope);
    setPendingSelection(item.tag);
    api
      .selectOutboundWithRequest(group.tag, item.tag, snapshot.requestId, snapshot.expectedRevision)
      .then((response) => {
        const settlement = selectionLedger.current.settle(snapshot, {
          requestId: response.requestId,
          appliedOutboundTag: response.appliedOutboundTag,
          appliedRevision: response.appliedRevision,
          stale: response.stale,
        });
        if (settlement.kind === "applied") {
          // Follow the member the group HOLDS, not the one that was requested.
          setPendingSelection(settlement.outboundTag);
        } else if (
          settlement.kind === "unconfirmed" ||
          settlement.kind === "failed" ||
          settlement.kind === "ignored-older-revision"
        ) {
          // The ledger dropped the pending entry without applying the answer (revision epoch
          // restarted); the groups stream is the truth, so the overlay must release it.
          setPendingSelection(null);
        }
        // ignored-older-request: a newer attempt (or a newer service instance) owns this group,
        // so leave its pending value alone.
      })
      .catch((error: unknown) => {
        const settlement = selectionLedger.current.fail(snapshot, String(error));
        // A replaced attempt, or an attempt from a retired service instance, has no authority
        // over the overlay or the error banner. Only a failure that still owns the row settles it.
        if (settlement.kind === "failed") {
          setPendingSelection(null);
          showError(error);
        }
      });
  };

  return (
    <div className={cx(styles.groupCard, itemsMounted && styles.expanded)}>
      <Card
        title={
          <>
            {group.tag}
            <span style={{ marginLeft: 8, color: "var(--text-faint)", fontWeight: 500 }}>
              {proxyDisplayType(group.type)}
            </span>
          </>
        }
        actions={
          <>
            <Badge>{group.items.length}</Badge>
            <IconButton
              className={styles.groupTest}
              title={t("URL test")}
              onClick={runURLTest}
              disabled={testing}
            >
              {testing ? <Spinner /> : <Icon name="speed" />}
            </IconButton>
            <IconButton
              className={styles.groupToggle}
              title={expanded ? t("Collapse") : t("Expand")}
              aria-expanded={expanded}
              onClick={toggleExpand}
            >
              <Icon name="expand_more" />
            </IconButton>
          </>
        }
      >
        <div className={styles.groupPanel} inert={expanded}>
          <button
            type="button"
            className={styles.groupDots}
            aria-label={t("Expand")}
            onClick={toggleExpand}
          >
            {group.items.map((item) => {
              const result = urlTestResult(item.urlTestDelay, item.urlTestTime, t("Timeout"));
              return (
                <span
                  key={item.tag}
                  className={cx(
                    styles.groupDot,
                    result.tested && styles[result.tone],
                    item.tag === selected && styles.selected,
                  )}
                  title={result.tested ? `${item.tag} (${result.text})` : item.tag}
                />
              );
            })}
          </button>
        </div>
        <div ref={itemsPanel} className={styles.groupPanel} inert={!expanded}>
          <div className={styles.groupItems}>
            {itemsMounted && group.items.map((item) => (
              <GroupItemCard
                key={item.tag}
                item={item}
                selected={item.tag === selected}
                onSelect={() => selectItem(item)}
              />
            ))}
          </div>
        </div>
      </Card>
    </div>
  );
}

function GroupItemCard(props: { item: GroupItem; selected: boolean; onSelect: () => void }) {
  const api = useApi();
  const { t } = useI18n();
  const item = props.item;
  const result = urlTestResult(item.urlTestDelay, item.urlTestTime, t("Timeout"));
  const menu = useContextMenu(
    <>
      <div className={styles.itemMenuTag}>{item.tag}</div>
      <MenuItem icon="speed" onSelect={() => api.urlTest(item.tag).catch(showError)}>
        {t("URL test")}
      </MenuItem>
    </>,
  );

  return (
    <>
      <button
        type="button"
        className={cx(styles.groupItem, props.selected && styles.selected)}
        title={item.tag}
        aria-pressed={props.selected}
        onClick={props.onSelect}
        {...menu.triggerProps}
      >
        <span className={styles.itemTag}>{item.tag}</span>
        <span className={styles.itemMeta}>
          <span>{proxyDisplayType(item.type)}</span>
          {result.tested && (
            <span className={cx(styles.delayText, styles[result.tone])}>{result.text}</span>
          )}
        </span>
      </button>
      {menu.element}
    </>
  );
}
