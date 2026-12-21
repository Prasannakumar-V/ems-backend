const IST_TZ = 'Asia/Kolkata';

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Returns YYYY-MM-DD in Asia/Kolkata timezone for a given Date.
 */
export function getIstDateString(date = new Date()) {
  return istFormatter.format(date);
}

/**
 * Converts a YYYY-MM-DD string to a UTC midnight Date object for Prisma @db.Date columns.
 */
export function toDateOnly(dateStr) {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

/**
 * Returns today's Asia/Kolkata calendar date as a UTC midnight Date object.
 */
export function getTodayIstDateOnly(now = new Date()) {
  return toDateOnly(getIstDateString(now));
}

/**
 * Returns inclusive number of calendar days between two YYYY-MM-DD dates.
 */
export function countDaysInclusive(startStr, endStr) {
  const start = toDateOnly(startStr);
  const end = toDateOnly(endStr);
  const diffMs = end.getTime() - start.getTime();
  return Math.floor(diffMs / 86_400_000) + 1;
}
