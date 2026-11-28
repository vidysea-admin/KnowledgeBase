/**
 * D-266 R2: occurrence math of a standing meeting, in its own IANA zone (DST through Intl, never a fixed offset).
 * Run: node --test --import tsx apps/api/src/standing-meetings/occurrence.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { currentOrNextOccurrence, isValidTimeZone, localToUtc } from "./occurrence.js";

const at = (iso: string) => new Date(iso);
const occ = (s: Parameters<typeof currentOrNextOccurrence>[0], now: string) => {
  const o = currentOrNextOccurrence(s, at(now));
  return o ? [o.start.toISOString(), o.end.toISOString()] : null;
};

test("Asia/Kolkata (no DST): 19:00 IST on Tue/Thu is 13:30Z", () => {
  const s = { weekdays: [2, 4], time: "19:00", timeZone: "Asia/Kolkata", lengthMinutes: 60 };
  // 2026-12-01 is a Tuesday.
  assert.deepEqual(occ(s, "2026-12-01T10:00:00.000Z"), ["2026-12-01T13:30:00.000Z", "2026-12-01T14:30:00.000Z"]);
  // during the meeting: still the current one
  assert.deepEqual(occ(s, "2026-12-01T14:00:00.000Z"), ["2026-12-01T13:30:00.000Z", "2026-12-01T14:30:00.000Z"]);
  // after it ended: Thursday
  assert.deepEqual(occ(s, "2026-12-01T14:30:00.000Z"), ["2026-12-03T13:30:00.000Z", "2026-12-03T14:30:00.000Z"]);
});

test("America/New_York across the November DST change: 09:00 local is 13:00Z before, 14:00Z after", () => {
  const s = { weekdays: [0, 1, 2, 3, 4, 5, 6], time: "09:00", timeZone: "America/New_York", lengthMinutes: 30 };
  // 2026-10-31 (Sat) is EDT (UTC-4); DST ends 2026-11-01 02:00 local; 2026-11-01 09:00 is EST (UTC-5).
  assert.deepEqual(occ(s, "2026-10-31T12:00:00.000Z"), ["2026-10-31T13:00:00.000Z", "2026-10-31T13:30:00.000Z"]);
  assert.deepEqual(occ(s, "2026-10-31T13:30:00.000Z"), ["2026-11-01T14:00:00.000Z", "2026-11-01T14:30:00.000Z"]);
});

test("America/New_York across the March DST change: weekly Monday 18:30 keeps its local time", () => {
  const s = { weekdays: [1], time: "18:30", timeZone: "America/New_York", lengthMinutes: 90 };
  // 2027-03-08 Mon is EST (UTC-5); DST starts 2027-03-14; 2027-03-15 Mon is EDT (UTC-4).
  assert.deepEqual(occ(s, "2027-03-08T12:00:00.000Z"), ["2027-03-08T23:30:00.000Z", "2027-03-09T01:00:00.000Z"]);
  assert.deepEqual(occ(s, "2027-03-09T01:00:00.000Z"), ["2027-03-15T22:30:00.000Z", "2027-03-16T00:00:00.000Z"]);
});

test("the local calendar date is the zone's, not UTC's: Sunday 06:00 in Kolkata is Saturday 00:30Z", () => {
  const s = { weekdays: [0], time: "06:00", timeZone: "Asia/Kolkata", lengthMinutes: 60 };
  // 2026-12-05 is Saturday UTC; 2026-12-06 is Sunday.
  assert.deepEqual(occ(s, "2026-12-05T00:00:00.000Z"), ["2026-12-06T00:30:00.000Z", "2026-12-06T01:30:00.000Z"]);
});

test("localToUtc and zone validation", () => {
  assert.equal(new Date(localToUtc(2026, 7, 1, 12, 0, "Europe/London")).toISOString(), "2026-07-01T11:00:00.000Z");
  assert.equal(new Date(localToUtc(2026, 1, 1, 12, 0, "Europe/London")).toISOString(), "2026-01-01T12:00:00.000Z");
  assert.equal(isValidTimeZone("Asia/Kolkata"), true);
  assert.equal(isValidTimeZone("UTC"), true);
  for (const bad of ["", "Mars/Olympus", "Asia/Kolkata\n", "../etc", "x".repeat(80), 5 as unknown as string]) assert.equal(isValidTimeZone(bad), false, String(bad));
});

test("an empty or malformed schedule has no occurrence", () => {
  assert.equal(currentOrNextOccurrence({ weekdays: [], time: "10:00", timeZone: "UTC", lengthMinutes: 30 }, at("2026-12-01T00:00:00Z")), null);
  assert.equal(currentOrNextOccurrence({ weekdays: [1], time: "25:00", timeZone: "UTC", lengthMinutes: 30 }, at("2026-12-01T00:00:00Z")), null);
  assert.equal(currentOrNextOccurrence({ weekdays: [1], time: "10:00", timeZone: "Nope/Zone", lengthMinutes: 30 }, at("2026-12-01T00:00:00Z")), null);
});

test("fix cycle 1: a meeting that crosses local midnight is still the RUNNING occurrence after midnight (yesterday's start)", () => {
  // Monday 23:30 Asia/Kolkata for 120 min = Mon 18:00Z .. Mon 20:00Z. 2026-11-30 is a Monday.
  const s = { weekdays: [1], time: "23:30", timeZone: "Asia/Kolkata", lengthMinutes: 120 };
  // 00:15 IST on Tuesday = 18:45Z Monday: local date is already Tuesday, the Monday occurrence is running.
  assert.deepEqual(occ(s, "2026-11-30T18:45:00.000Z"), ["2026-11-30T18:00:00.000Z", "2026-11-30T20:00:00.000Z"]);
});

test("fix cycle 1: a local time inside a spring-forward gap resolves to the LATER instant (wall clock + the skipped hour)", () => {
  // America/New_York 2027-03-14 02:30 does not exist; 03:30 EDT = 07:30Z.
  assert.equal(new Date(localToUtc(2027, 3, 14, 2, 30, "America/New_York")).toISOString(), "2027-03-14T07:30:00.000Z");
  // America/Los_Angeles 2027-03-14 02:30 -> 03:30 PDT = 10:30Z.
  assert.equal(new Date(localToUtc(2027, 3, 14, 2, 30, "America/Los_Angeles")).toISOString(), "2027-03-14T10:30:00.000Z");
  // Europe/Berlin 2027-03-28 02:30 -> 03:30 CEST = 01:30Z.
  assert.equal(new Date(localToUtc(2027, 3, 28, 2, 30, "Europe/Berlin")).toISOString(), "2027-03-28T01:30:00.000Z");
  // A fall-back overlap takes the EARLIER instant: New York 2026-11-01 01:30 EDT = 05:30Z.
  assert.equal(new Date(localToUtc(2026, 11, 1, 1, 30, "America/New_York")).toISOString(), "2026-11-01T05:30:00.000Z");
  // Ordinary times on both sides of the world.
  assert.equal(new Date(localToUtc(2026, 7, 1, 12, 0, "Europe/Berlin")).toISOString(), "2026-07-01T10:00:00.000Z");
  assert.equal(new Date(localToUtc(2026, 7, 1, 12, 0, "Australia/Sydney")).toISOString(), "2026-07-01T02:00:00.000Z");
  assert.equal(new Date(localToUtc(2026, 12, 1, 12, 0, "Australia/Sydney")).toISOString(), "2026-12-01T01:00:00.000Z");
  assert.equal(new Date(localToUtc(2026, 12, 1, 12, 0, "America/Los_Angeles")).toISOString(), "2026-12-01T20:00:00.000Z");
});
