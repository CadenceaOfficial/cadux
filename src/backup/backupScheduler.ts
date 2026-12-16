import type { BackupScheduleConfig } from "./backupTypes";

export function detectDeviceTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim() ? tz.trim() : "UTC";
  } catch {
    return "UTC";
  }
}

export function createDefaultBackupSchedule(): BackupScheduleConfig {
  return {
    enabled: false,
    frequency: "daily",
    hour: 2,
    minute: 0,
    weekday: 0,
    dayOfMonth: 1,
    month: 1,
    timezone: detectDeviceTimezone(),
    autoArchiveEnabled: false,
  };
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month1To12: number): number {
  const safeMonth = Math.max(1, Math.min(12, Math.floor(month1To12)));
  if (safeMonth === 2) return isLeapYear(year) ? 29 : 28;
  if (safeMonth === 4 || safeMonth === 6 || safeMonth === 9 || safeMonth === 11) return 30;
  return 31;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Extracts local wall-clock parts in an optional IANA timezone so schedule
 * computation honors both explicit timezones and the device's local clock.
 */
function getZonedWallClock(utcMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(new Date(utcMs));
    const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const weekdayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    return {
      year: Number(lookup.year),
      month: Number(lookup.month),
      day: Number(lookup.day),
      hour: Number(lookup.hour) % 24,
      minute: Number(lookup.minute),
      weekday: weekdayMap[lookup.weekday] ?? new Date(utcMs).getDay(),
    };
  } catch {
    const d = new Date(utcMs);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      weekday: d.getDay(),
    };
  }
}

/**
 * Converts a target wall-clock date/time in the given IANA timezone back to UTC epoch ms,
 * shifting cleanly across DST transitions.
 */
export function zonedWallClockToUtcMs(
  year: number,
  month1To12: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const safeDay = Math.min(day, daysInMonth(year, month1To12));
  const initialUtc = Date.UTC(year, month1To12 - 1, safeDay, hour, minute, 0, 0);
  const resolved = getZonedWallClock(initialUtc, timeZone);
  const resolvedAsUtc = Date.UTC(
    resolved.year,
    resolved.month - 1,
    resolved.day,
    resolved.hour,
    resolved.minute,
    0,
    0,
  );
  const desiredAsUtc = Date.UTC(year, month1To12 - 1, safeDay, hour, minute, 0, 0);
  const adjusted = initialUtc + (desiredAsUtc - resolvedAsUtc);
  const verify = getZonedWallClock(adjusted, timeZone);
  const verifyAsUtc = Date.UTC(
    verify.year,
    verify.month - 1,
    verify.day,
    verify.hour,
    verify.minute,
    0,
    0,
  );
  // Second refinement handles DST fall-back / spring-forward 1h boundaries cleanly.
  if (verifyAsUtc !== desiredAsUtc) {
    return adjusted + (desiredAsUtc - verifyAsUtc);
  }
  return adjusted;
}

/**
 * Computes the next scheduled UTC timestamp strictly after `fromMs` in the user's
 * selected or current device timezone, properly clamping Feb 29 and 30/31-day months.
 */
export function computeNextBackupMs(
  schedule: BackupScheduleConfig,
  fromMs: number = Date.now(),
): number | null {
  if (!schedule.enabled) return null;

  const tz = schedule.timezone?.trim() || detectDeviceTimezone();
  const hour = clampInt(schedule.hour, 0, 23);
  const minute = clampInt(schedule.minute, 0, 59);
  const weekday = clampInt(schedule.weekday, 0, 6);
  const dayOfMonth = clampInt(schedule.dayOfMonth, 1, 31);
  const month = clampInt(schedule.month, 1, 12);

  const nowWall = getZonedWallClock(fromMs, tz);

  if (schedule.frequency === "daily") {
    let candidate = zonedWallClockToUtcMs(nowWall.year, nowWall.month, nowWall.day, hour, minute, tz);
    if (candidate <= fromMs) {
      const nextDate = new Date(Date.UTC(nowWall.year, nowWall.month - 1, nowWall.day + 1, 12, 0, 0));
      candidate = zonedWallClockToUtcMs(
        nextDate.getUTCFullYear(),
        nextDate.getUTCMonth() + 1,
        nextDate.getUTCDate(),
        hour,
        minute,
        tz,
      );
    }
    return candidate;
  }

  if (schedule.frequency === "weekly") {
    let deltaDays = (weekday - nowWall.weekday + 7) % 7;
    let targetDate = new Date(Date.UTC(nowWall.year, nowWall.month - 1, nowWall.day + deltaDays, 12, 0, 0));
    let candidate = zonedWallClockToUtcMs(
      targetDate.getUTCFullYear(),
      targetDate.getUTCMonth() + 1,
      targetDate.getUTCDate(),
      hour,
      minute,
      tz,
    );
    if (candidate <= fromMs) {
      deltaDays += 7;
      targetDate = new Date(Date.UTC(nowWall.year, nowWall.month - 1, nowWall.day + deltaDays, 12, 0, 0));
      candidate = zonedWallClockToUtcMs(
        targetDate.getUTCFullYear(),
        targetDate.getUTCMonth() + 1,
        targetDate.getUTCDate(),
        hour,
        minute,
        tz,
      );
    }
    return candidate;
  }

  if (schedule.frequency === "monthly") {
    let targetYear = nowWall.year;
    let targetMonth = nowWall.month;
    let candidate = zonedWallClockToUtcMs(
      targetYear,
      targetMonth,
      Math.min(dayOfMonth, daysInMonth(targetYear, targetMonth)),
      hour,
      minute,
      tz,
    );
    if (candidate <= fromMs) {
      targetMonth += 1;
      if (targetMonth > 12) {
        targetMonth = 1;
        targetYear += 1;
      }
      candidate = zonedWallClockToUtcMs(
        targetYear,
        targetMonth,
        Math.min(dayOfMonth, daysInMonth(targetYear, targetMonth)),
        hour,
        minute,
        tz,
      );
    }
    return candidate;
  }

  // Yearly: clamps Feb 29 to Feb 28 in non-leap years so yearly backups never skip 4 years unintentionally.
  let targetYear = nowWall.year;
  let candidate = zonedWallClockToUtcMs(
    targetYear,
    month,
    Math.min(dayOfMonth, daysInMonth(targetYear, month)),
    hour,
    minute,
    tz,
  );
  if (candidate <= fromMs) {
    targetYear += 1;
    candidate = zonedWallClockToUtcMs(
      targetYear,
      month,
      Math.min(dayOfMonth, daysInMonth(targetYear, month)),
      hour,
      minute,
      tz,
    );
  }
  return candidate;
}

export function formatBackupDateFolder(timestampMs: number, timeZone: string = detectDeviceTimezone()): string {
  const wall = getZonedWallClock(timestampMs, timeZone);
  return `${String(wall.year).padStart(4, "0")}-${String(wall.month).padStart(2, "0")}-${String(wall.day).padStart(2, "0")}`;
}

export function formatBackupTimestamp(timestampMs: number | null | undefined, timeZone?: string): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "Never";
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toLocaleString();
  }
}

export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "Unavailable";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}
