import { describe, expect, it } from "vitest";

import { urlTestDelayTone, urlTestResult } from "./format";

describe("urlTestResult", () => {
  it("shows the delay after a successful probe", () => {
    expect(urlTestResult(123, 1_700_000_000n, "Timeout")).toEqual({
      tested: true,
      timeout: false,
      text: "123ms",
      tone: "good",
    });
  });

  it("shows the timeout label after a failed probe", () => {
    expect(urlTestResult(0, 1_700_000_000n, "Timeout")).toEqual({
      tested: true,
      timeout: true,
      text: "Timeout",
      tone: "bad",
    });
  });

  it("keeps the untested state for a zero delay and zero time", () => {
    expect(urlTestResult(0, 0n, "Timeout")).toEqual({
      tested: false,
      timeout: false,
      text: "",
      tone: "neutral",
    });
  });

  it("treats a positive delay as a success even without a completion time", () => {
    expect(urlTestResult(42, 0n, "Timeout")).toEqual({
      tested: true,
      timeout: false,
      text: "42ms",
      tone: "good",
    });
  });

  it("uses the caller's localized timeout label", () => {
    expect(urlTestResult(0, 1n, "超时").text).toBe("超时");
  });

  it("keeps the delay tone thresholds", () => {
    expect(urlTestResult(799, 1n).tone).toBe("good");
    expect(urlTestResult(800, 1n).tone).toBe("medium");
    expect(urlTestResult(1499, 1n).tone).toBe("medium");
    expect(urlTestResult(1500, 1n).tone).toBe("bad");
  });
});

describe("urlTestDelayTone", () => {
  it("delegates to the complete derivation and keeps a zero delay neutral", () => {
    expect(urlTestDelayTone(0)).toBe("neutral");
    expect(urlTestDelayTone(123)).toBe("good");
    expect(urlTestDelayTone(1500)).toBe("bad");
  });
});

// A `number` where the wire type is a bigint must not throw: the crash would take the whole tree
// down, and the value is unambiguous once normalised.
describe("urlTestResult accepts a numeric completion time", () => {
  it("treats a positive numeric time like the bigint of the same value", () => {
    expect(urlTestResult(0, 1_700_000_000 as unknown as bigint, "Timeout")).toEqual(
      urlTestResult(0, 1_700_000_000n, "Timeout"),
    );
    expect(urlTestResult(0, 1_700_000_000 as unknown as bigint).timeout).toBe(true);
  });

  it("treats a numeric zero as never tested", () => {
    expect(urlTestResult(0, 0 as unknown as bigint).tested).toBe(false);
    expect(urlTestResult(9, 0 as unknown as bigint).tested).toBe(true);
  });
});