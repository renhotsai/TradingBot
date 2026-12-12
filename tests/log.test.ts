import { afterEach, describe, expect, it, vi } from "vitest";
import { logError } from "@/lib/log";

afterEach(() => vi.restoreAllMocks());

describe("logError", () => {
  it("writes one JSON line with level, message, stack and fields", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("tick_failed", new Error("boom"), { ms: 12 });
    const line = JSON.parse(spy.mock.calls[0][0] as string);
    expect(line).toMatchObject({ level: "error", event: "tick_failed", ms: 12, error: "boom" });
    expect(line.stack).toContain("boom");
  });

  it("handles non-Error throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("x", "plain string");
    expect(JSON.parse(spy.mock.calls[0][0] as string).error).toBe("plain string");
  });
});
