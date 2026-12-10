import { describe, expect, it } from "vitest";
import { latestAssistantError } from "@hq/shared";

const at = (min: number) => new Date(Date.UTC(2026, 11, 10, 10, min));
const failed = (min: number, code = "INVALID_REQUEST") => ({ status: "failed", error: { code }, queuedAt: at(min) });
const ok = (min: number) => ({ status: "succeeded", error: null, queuedAt: at(min) });

describe("assistant lastError", () => {
  it("clears a historical failure once a later request succeeds", () => {
    expect(latestAssistantError([failed(1), ok(2)])).toBeNull();
    // Order of rows must not matter, and an old timeout is superseded too.
    expect(latestAssistantError([ok(5), { status: "timed_out", error: null, queuedAt: at(3) }, failed(1)])).toBeNull();
  });

  it("reports a genuine failure of the latest request with a friendly message", () => {
    const e = latestAssistantError([ok(1), failed(2)]);
    expect(e).toMatchObject({ code: "INVALID_REQUEST" });
    expect(e!.message).not.toMatch(/invalid_json_schema|[{}]/);
    expect(latestAssistantError([ok(1), { status: "timed_out", error: null, queuedAt: at(2) }])).toMatchObject({ code: "TIMEOUT" });
  });

  it("shows no error while the latest request is pending, running or was cancelled", () => {
    for (const status of ["queued", "running", "cancelled"]) {
      expect(latestAssistantError([failed(1), { status, error: null, queuedAt: at(2) }])).toBeNull();
    }
    expect(latestAssistantError([])).toBeNull();
  });

  it("uses the newest request when executions overlap (retry/concurrency)", () => {
    // An older request finishing late with a failure does not override a newer success.
    expect(latestAssistantError([ok(4), { ...failed(3), finishedAt: at(9) } as never])).toBeNull();
    expect(latestAssistantError([failed(4), ok(3)])).toMatchObject({ code: "INVALID_REQUEST" });
  });
});
