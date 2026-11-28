/**
 * apps/api/src/standing-meetings/occurrence.ts - D-266 R2. When does a standing meeting next happen?
 *
 * A standing meeting is "weekdays + HH:MM local time + IANA zone + length". The local wall time is turned into a UTC
 * instant through Intl (the zone's own offset on that date), never a fixed offset, so a weekly 09:00 New York meeting
 * stays at 09:00 New York across a daylight-saving change. Weekdays are 0 = Sunday .. 6 = Saturday, of the zone's date.
 * A local time that does not exist (inside a spring-forward gap) resolves to the instant one offset-step later.
 */
export interface StandingSchedule { weekdays: readonly number[]; time: string; timeZone: string; lengthMinutes: number }
export interface Occurrence { start: Date; end: Date }

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ZONE_SHAPE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2})$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** A zone this runtime's Intl knows, of a plain IANA shape (bounded length, no control characters or dots). */
export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64 || !ZONE_SHAPE.test(zone)) return false;
  try { formatter(zone); return true; } catch { return false; }
}

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(zone, f);
  }
  return f;
}

/** The zone's wall clock at instant `t`, as numbers. */
function wallClock(t: number, zone: string): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(t))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { y: parts.year!, m: parts.month!, d: parts.day!, h: parts.hour! % 24, mi: parts.minute!, s: parts.second! };
}

/** Offset of the zone at instant `t`, in ms (local minus UTC). */
function offsetAt(t: number, zone: string): number {
  const w = wallClock(t, zone);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
}

/**
 * The UTC instant of local `y-m-d h:mi` (month 1-12) in `zone`. The two candidate offsets are the zone's offsets a day
 * either side (at most one transition lies between). A candidate is real when the zone shows that offset at it.
 * Both real (fall-back overlap): the EARLIER instant. Neither real (spring-forward gap): the LATER one, i.e. the wall
 * time moved forward by the skipped hour (02:30 that does not exist in New York becomes 03:30 EDT).
 */
export function localToUtc(y: number, m: number, d: number, h: number, mi: number, zone: string): number {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  const candidates = [...new Set([offsetAt(wall - 86_400_000, zone), offsetAt(wall + 86_400_000, zone)])].map(off => ({ t: wall - off, off }));
  const real = candidates.filter(c => offsetAt(c.t, zone) === c.off).map(c => c.t);
  return real.length ? Math.min(...real) : Math.max(...candidates.map(c => c.t));
}

/** The occurrence that is running now (start <= now < end) or, failing that, the next one; null for a malformed schedule. */
export function currentOrNextOccurrence(s: StandingSchedule, now: Date): Occurrence | null {
  const hm = HHMM.exec(s.time);
  if (!hm || !isValidTimeZone(s.timeZone) || !Number.isInteger(s.lengthMinutes) || s.lengthMinutes <= 0) return null;
  const days = new Set(s.weekdays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6));
  if (days.size === 0) return null;
  const t = now.getTime(), lengthMs = s.lengthMinutes * 60_000;
  const today = wallClock(t, s.timeZone);
  // Walk zone calendar dates arithmetically (never by adding 24 h, which skips or repeats a date across DST).
  for (let k = -1; k <= 8; k++) {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.d + k));
    if (!days.has(date.getUTCDay())) continue;
    const start = localToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Number(hm[1]), Number(hm[2]), s.timeZone);
    if (start + lengthMs > t) return { start: new Date(start), end: new Date(start + lengthMs) };
  }
  return null;
}
