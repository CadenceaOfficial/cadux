import { describe, expect, it } from "vitest";
import { getAgeOnDate, isAdultOn, isCalendarDate, latestEligibleBirthDate, parseBirthDate } from "../../src/domain/age";

describe("adult date checks", () => {
  const today = new Date(Date.UTC(2026, 11, 7, 12));

  it("accepts the exact eighteenth birthday and rejects the day before", () => {
    expect(isAdultOn("2008-12-07", today)).toBe(true);
    expect(isAdultOn("2008-12-08", today)).toBe(false);
  });

  it("rejects impossible, malformed, and future dates", () => {
    expect(parseBirthDate("2008-02-30")).toBeNull();
    expect(parseBirthDate("08-12-07")).toBeNull();
    expect(isAdultOn("2027-01-01", today)).toBe(false);
    expect(isCalendarDate("2026-12-08", today)).toBe(false);
  });

  it("uses UTC calendar dates consistently", () => {
    expect(isCalendarDate("2026-12-07", today)).toBe(true);
    expect(getAgeOnDate(new Date(Date.UTC(2008, 11, 8)), today)).toBe(17);
    expect(latestEligibleBirthDate(today)).toBe("2008-12-07");
  });
});
