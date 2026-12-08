/**
 * When the bot should tick. The Worker's cron fires every minute; this
 * decides which of those minutes actually call /api/cron/tick.
 *
 * Why split frequency: Neon's free plan gives 100 CU-hours a month and
 * suspends the database after 5 idle minutes. Ticking every minute around
 * the clock keeps it awake 24/7 (~182 CU-h at 0.25 CU) and runs out mid-month.
 * Equities only trade during NYSE regular hours, so off-hours ticks only
 * serve BTC (a 1-hour strategy) and stop checks: every 15 minutes is enough,
 * and lets the database sleep in between.
 */

export const OFF_HOURS_TICK_MINUTES = 15;

interface NyClock {
  weekday: number; // 0 = Sunday … 6 = Saturday
  minutesSinceMidnight: number;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const nyFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Wall-clock time in New York. Intl handles EST/EDT, so this is DST-aware. */
export function nyClock(now: Date): NyClock {
  const parts = Object.fromEntries(
    nyFormatter.formatToParts(now).map((p) => [p.type, p.value]),
  );
  return {
    weekday: WEEKDAYS[parts.weekday],
    minutesSinceMidnight: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/**
 * NYSE regular session: Monday to Friday, 9:30 to 16:00 New York time.
 * Exchange holidays are not modelled: on those days the bot ticks every
 * minute for nothing (the engine asks Alpaca whether the market is open and
 * skips equities). About 10 days a year, so not worth a holiday calendar.
 */
export function isRegularMarketHours(now: Date): boolean {
  const { weekday, minutesSinceMidnight } = nyClock(now);
  if (weekday === 0 || weekday === 6) return false;
  return minutesSinceMidnight >= 9 * 60 + 30 && minutesSinceMidnight < 16 * 60;
}

/** Every minute in market hours; every 15th minute otherwise. */
export function shouldTick(now: Date): boolean {
  if (isRegularMarketHours(now)) return true;
  return now.getUTCMinutes() % OFF_HOURS_TICK_MINUTES === 0;
}
