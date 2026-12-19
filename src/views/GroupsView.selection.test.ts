// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DaemonApi } from "../api/daemon";
import { ApiContext } from "../app/context";
import { dismissError, useCurrentError } from "../app/errorStore";
import { I18nProvider } from "../app/i18n";
import {
  GroupItemSchema,
  GroupSchema,
  type Group,
  type SelectOutboundResponse,
} from "../gen/daemon/started_service_pb";
import { GroupCard } from "./GroupsView";

interface SelectionCall {
  groupTag: string;
  outboundTag: string;
  requestId: bigint;
  expectedRevision: bigint;
  resolve: (response: SelectOutboundResponse) => void;
  reject: (error: unknown) => void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeApi(calls: SelectionCall[]): DaemonApi {
  return {
    selectOutboundWithRequest: (
      groupTag: string,
      outboundTag: string,
      requestId: bigint,
      expectedRevision: bigint,
    ) => {
      const pending = deferred<SelectOutboundResponse>();
      calls.push({
        groupTag,
        outboundTag,
        requestId,
        expectedRevision,
        resolve: pending.resolve,
        reject: pending.reject,
      });
      return pending.promise;
    },
    setGroupExpand: async () => {},
    urlTest: async () => {},
  } as unknown as DaemonApi;
}

function response(
  requestId: bigint,
  appliedOutboundTag: string,
  appliedRevision: bigint,
  stale = false,
): SelectOutboundResponse {
  return { requestId, appliedOutboundTag, appliedRevision, stale } as SelectOutboundResponse;
}

function group(selected = "x"): Group {
  return create(GroupSchema, {
    tag: "group-a",
    selectable: true,
    selected,
    isExpand: true,
    items: ["a", "b", "c", "x"].map((tag) => create(GroupItemSchema, { tag, type: "Selector" })),
  });
}

function ErrorProbe() {
  const error = useCurrentError();
  return createElement("div", { "data-test-error": error ?? "" });
}

describe("GroupCard selection settlement", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      for (let index = 0; index < 4; index += 1) {
        dismissError();
      }
    });
    container.remove();
  });

  async function render(
    api: DaemonApi,
    currentGroup: Group,
    selectionScope: number,
  ): Promise<void> {
    await act(async () => {
      root.render(
        createElement(
          ApiContext.Provider,
          { value: api },
          createElement(
            I18nProvider,
            null,
            createElement(GroupCard, { group: currentGroup, selectionScope }),
            createElement(ErrorProbe),
          ),
        ),
      );
    });
  }

  function itemButton(tag: string): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>(`button[title="${tag}"]`);
    if (button === null) {
      throw new Error(`no button for ${tag}`);
    }
    return button;
  }

  function selectedItems(): string[] {
    return [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed='true']")].map(
      (button) => button.title,
    );
  }

  function shownError(): string | null {
    return container.querySelector<HTMLElement>("[data-test-error]")?.dataset.testError || null;
  }

  async function click(tag: string): Promise<void> {
    await act(async () => {
      itemButton(tag).click();
    });
  }

  async function settle(call: SelectionCall, result: SelectOutboundResponse | Error): Promise<void> {
    await act(async () => {
      if (result instanceof Error) {
        call.reject(result);
      } else {
        call.resolve(result);
      }
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("keeps B pending and hides A's error when the older attempt fails slowly", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group(), 1);

    await click("a");
    await click("b");
    expect(calls.map((call) => call.outboundTag)).toEqual(["a", "b"]);
    expect(selectedItems()).toEqual(["b"]);

    await settle(calls[0], new Error("old attempt failed"));

    expect(selectedItems()).toEqual(["b"]);
    expect(shownError()).toBeNull();

    await settle(calls[1], response(calls[1].requestId, "b", 7n));
    expect(selectedItems()).toEqual(["b"]);
    expect(shownError()).toBeNull();
  });

  it("shows the member the daemon holds and releases the overlay on an unconfirmed answer", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group(), 1);

    await click("a");
    await settle(calls[0], response(calls[0].requestId, "c", 2n, true));
    expect(calls[0].expectedRevision).toBe(0n);
    expect(selectedItems()).toEqual(["c"]);

    await click("b");
    await settle(calls[1], response(0n, "", 0n));
    expect(selectedItems()).toEqual(["x"]);
    expect(shownError()).toBeNull();
  });

  it("shows the error and clears the overlay only when the current attempt fails", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group(), 1);

    await click("a");
    await settle(calls[0], new Error("timeout"));
    expect(selectedItems()).toEqual(["x"]);
    expect(shownError()).toBe("timeout");
  });

  it("keeps the newest attempt across a rapid A -> B -> A and ignores the two older answers", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group(), 1);

    await click("a");
    await click("b");
    await click("a");
    expect(calls.map((call) => call.outboundTag)).toEqual(["a", "b", "a"]);
    expect(new Set(calls.map((call) => call.requestId)).size).toBe(3);
    expect(selectedItems()).toEqual(["a"]);

    await settle(calls[0], response(calls[0].requestId, "a", 1n));
    await settle(calls[1], response(calls[1].requestId, "b", 2n));
    expect(selectedItems()).toEqual(["a"]);

    await settle(calls[1], new Error("late failure from the replaced B"));
    expect(selectedItems()).toEqual(["a"]);
    expect(shownError()).toBeNull();

    await settle(calls[2], response(calls[2].requestId, "a", 3n));
    expect(selectedItems()).toEqual(["a"]);
    expect(shownError()).toBeNull();
  });

  it("releases the overlay after ignored-older-revision and rebases the next attempt on the new Box", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group("x"), 1);

    await click("b");
    await settle(calls[0], response(calls[0].requestId, "b", 9n));
    expect(selectedItems()).toEqual(["b"]);

    // A rebuilt Box starts its revision counter again at zero. The live answer is older than the
    // high-water mark; the overlay belongs to the stream now and the next attempt starts at 0.
    await click("a");
    expect(selectedItems()).toEqual(["a"]);
    await settle(calls[1], response(calls[1].requestId, "a", 1n));
    expect(selectedItems()).toEqual(["x"]);
    expect(shownError()).toBeNull();

    await click("a");
    expect(calls[2].expectedRevision).toBe(0n);
    await settle(calls[2], response(calls[2].requestId, "a", 2n));
    expect(selectedItems()).toEqual(["a"]);
  });

  it("drops the old instance's pending and late failure when the service scope moves", async () => {
    const calls: SelectionCall[] = [];
    const api = fakeApi(calls);
    await render(api, group("x"), 1);

    await click("a");
    await click("b");
    expect(selectedItems()).toEqual(["b"]);

    // The service status moved out of STARTED (reload / reconnect): the pending row and every
    // revision of the previous instance are obsolete.
    await render(api, group("x"), 2);
    expect(selectedItems()).toEqual(["x"]);

    await settle(calls[0], response(calls[0].requestId, "a", 1n));
    await settle(calls[1], new Error("aborted by reload"));
    expect(selectedItems()).toEqual(["x"]);
    expect(shownError()).toBeNull();

    await click("b");
    expect(calls[2].expectedRevision).toBe(0n);
    await settle(calls[2], response(calls[2].requestId, "b", 1n));
    expect(selectedItems()).toEqual(["b"]);
  });

  it("releases an applied overlay when the stream moves to a different member", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group("x"), 1);

    await click("b");
    await settle(calls[0], response(calls[0].requestId, "b", 3n));
    expect(selectedItems()).toEqual(["b"]);

    // Another client selected c after our answer was applied. The stream is the truth: the
    // accepted read-back must not pin the old member over it indefinitely.
    await render(fakeApi(calls), group("c"), 1);
    expect(selectedItems()).toEqual(["c"]);
  });
});
