export function getAgeOnDate(dateOfBirth: Date, today = new Date()): number | null {
  if (!Number.isFinite(dateOfBirth.getTime()) || !Number.isFinite(today.getTime())) return null;
  if (dateOfBirth.getTime() > today.getTime()) return null;

  let age = today.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const birthdayHasPassed =
    today.getUTCMonth() > dateOfBirth.getUTCMonth() ||
    (today.getUTCMonth() === dateOfBirth.getUTCMonth() && today.getUTCDate() >= dateOfBirth.getUTCDate());
  if (!birthdayHasPassed) age -= 1;
  return age;
}

export function parseBirthDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1, day));
  if (
    result.getUTCFullYear() !== year ||
    result.getUTCMonth() !== month - 1 ||
    result.getUTCDate() !== day
  ) return null;
  return result;
}

export function isAdultOn(value: string, today = new Date()): boolean {
  const dob = parseBirthDate(value);
  const age = dob ? getAgeOnDate(dob, today) : null;
  return age !== null && age >= 18;
}

export function latestEligibleBirthDate(today = new Date()): string {
  const cutoff = new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
  // JavaScript rolls February 29 forward to March 1 in non-leap years, matching
  // the strict calendar-anniversary comparison used by Firestore Rules.
  return cutoff.toISOString().slice(0, 10);
}

export function isCalendarDate(value: string, today = new Date()): boolean {
  const date = parseBirthDate(value);
  if (!date) return false;
  return date.getTime() <= Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
}
