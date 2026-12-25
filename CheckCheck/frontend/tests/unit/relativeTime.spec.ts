import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relativeTime } from "@/utils/relativeTime";

describe("relativeTime", () => {
  const zone = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "Europe/Berlin";
    vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("reads a server time without a zone as UTC", () => {
    expect(new Date().getTimezoneOffset()).toBe(-60);
    expect(relativeTime("2026-12-24T09:59:50.123456")).toBe("just now");
    expect(relativeTime("2026-12-24T09:55:00")).toBe("5m ago");
    expect(relativeTime("2026-12-24T07:00:00")).toBe("3h ago");
    expect(relativeTime("2026-12-22T10:00:00")).toBe("2d ago");
  });

  it("keeps the zone of a time that has one, and shows nothing for a broken one", () => {
    expect(relativeTime("2026-12-24T09:55:00Z")).toBe("5m ago");
    expect(relativeTime("nonsense")).toBe("");
  });
});
