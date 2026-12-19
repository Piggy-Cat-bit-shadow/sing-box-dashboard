// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DaemonApi } from "./api/daemon";
import { dismissError, useCurrentError } from "./app/errorStore";
import { I18nProvider } from "./app/i18n";
import {
  GroupItemSchema,
  GroupSchema,
  type Group,
  type SelectOutboundResponse,
} from "./gen/daemon/started_service_pb";
import { GroupNodes } from "./TrayMenu";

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
    urlTest: async () => {},
  } as unknown as DaemonApi;
}

function response(
  requestId: bigint,
  appliedOutboundTag: string,
  appliedRevision: bigint,
): SelectOutboundResponse {
  return { requestId, appliedOutboundTag, appliedRevision, stale: false } as SelectOutboundResponse;
}

function group(selected = "x"): Group {
  return create(GroupSchema, {
    tag: "group-a",
    selectable: true,
    selected,
    items: ["a", "b", "c", "x"].map((tag) => create(GroupItemSchema, { tag, type: "Selector" })),
  });
}

function ErrorProbe() {
  const error = useCurrentError();
  return createElement("div", { "data-test-error": error ?? "" });
}

describe("TrayMenu GroupNodes selection settlement", () => {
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
          I18nProvider,
          null,
          createElement(GroupNodes, {
            group: currentGroup,
            api,
            selectionScope,
            onClose: () => {},
          }),
          createElement(ErrorProbe),
        ),
      );
    });
  }

  function itemButtons(): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")];
  }

  function itemButton(tag: string): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>(`button[title="${tag}"]`);
    if (button === null) {
      throw new Error(`no tray item button for ${tag}`);
    }
    return button;
  }

  function selectedItems(): string[] {
    return itemButtons()
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.title);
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

  it("keeps the newer tray pending when an older attempt fails late", async () => {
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
  });

  it("releases the tray overlay after a revision reset and uses the new revision baseline", async () => {
    const calls: SelectionCall[] = [];
    await render(fakeApi(calls), group(), 1);

    await click("b");
    await settle(calls[0], response(calls[0].requestId, "b", 9n));
    expect(selectedItems()).toEqual(["b"]);

    await click("a");
    await settle(calls[1], response(calls[1].requestId, "a", 1n));
    expect(selectedItems()).toEqual(["x"]);

    await click("a");
    expect(calls[2].expectedRevision).toBe(0n);
    await settle(calls[2], response(calls[2].requestId, "a", 2n));
    expect(selectedItems()).toEqual(["a"]);
  });

  it("drops old-instance pending and late errors when the selection scope moves", async () => {
    const calls: SelectionCall[] = [];
    const api = fakeApi(calls);
    await render(api, group(), 1);

    await click("a");
    expect(selectedItems()).toEqual(["a"]);

    await render(api, group(), 2);
    expect(selectedItems()).toEqual(["x"]);

    await settle(calls[0], new Error("aborted by reload"));
    expect(selectedItems()).toEqual(["x"]);
    expect(shownError()).toBeNull();

    await click("b");
    expect(calls[1].expectedRevision).toBe(0n);
    await settle(calls[1], response(calls[1].requestId, "b", 1n));
    expect(selectedItems()).toEqual(["b"]);
  });

  it("releases an applied overlay when the stream moves to a different member", async () => {
    const calls: SelectionCall[] = [];
    const api = fakeApi(calls);
    await render(api, group(), 1);

    await click("b");
    await settle(calls[0], response(calls[0].requestId, "b", 3n));
    expect(selectedItems()).toEqual(["b"]);

    await render(api, group("c"), 1);
    expect(selectedItems()).toEqual(["c"]);
  });
});
