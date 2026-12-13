import { describe, expect, it } from "vitest";
import { errorText } from "@/lib/log";
import { isMissingSchemaError, mentionsMissingSchema } from "@/db/migrate";

describe("isMissingSchemaError", () => {
  it("matches Postgres undefined column/table by code, message or cause", () => {
    expect(isMissingSchemaError({ code: "42703" })).toBe(true);
    expect(isMissingSchemaError({ code: "42P01" })).toBe(true);
    expect(isMissingSchemaError(new Error('column "lock_owner" does not exist'))).toBe(true);
    expect(isMissingSchemaError(new Error("Failed query", { cause: { code: "42703" } }))).toBe(true);
  });

  it("spots missing-schema text in collected error strings", () => {
    expect(mentionsMissingSchema(['reset: column "baseline_time" does not exist'])).toBe(true);
    expect(mentionsMissingSchema(["SPY: order rejected"])).toBe(false);
  });

  it("sees the real reason behind a drizzle-style wrapped error", () => {
    const wrapped = new Error("Failed query: select ...", { cause: new Error('column "baseline_time" does not exist') });
    expect(mentionsMissingSchema([errorText(wrapped)])).toBe(true);
  });

  it("trusts the error code over message text", () => {
    expect(isMissingSchemaError({ code: "23505", message: 'relation "x" does not exist' })).toBe(false);
  });

  it("ignores other errors", () => {
    expect(isMissingSchemaError(new Error("connection refused"))).toBe(false);
    expect(isMissingSchemaError(undefined)).toBe(false);
    expect(isMissingSchemaError({ code: "23505" })).toBe(false);
  });
});
