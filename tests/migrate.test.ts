import { describe, expect, it } from "vitest";
import { isMissingSchemaError } from "@/db/migrate";

describe("isMissingSchemaError", () => {
  it("matches Postgres undefined column/table by code, message or cause", () => {
    expect(isMissingSchemaError({ code: "42703" })).toBe(true);
    expect(isMissingSchemaError({ code: "42P01" })).toBe(true);
    expect(isMissingSchemaError(new Error('column "lock_owner" does not exist'))).toBe(true);
    expect(isMissingSchemaError(new Error("Failed query", { cause: { code: "42703" } }))).toBe(true);
  });

  it("ignores other errors", () => {
    expect(isMissingSchemaError(new Error("connection refused"))).toBe(false);
    expect(isMissingSchemaError(undefined)).toBe(false);
    expect(isMissingSchemaError({ code: "23505" })).toBe(false);
  });
});
