import { apiFetch } from "../../api/client.js";

/**
 * apps/web/src/pages/meeting-bot/standing-api.ts. (Kept beside its section, not in src/api/, which is at its 30-file budget.)
 * D-266 R2 standing meetings (scope `send-now`; admins hold it). The server never returns the join link (it can carry a
 * passcode): an entry shows its platform and the link's host only. Replies of the wrong shape are refused.
 */
export interface StandingMeeting {
  id: string; title: string; platform: string; linkHost: string; weekdays: number[]; time: string; timeZone: string; lengthMinutes: number;
  enabled: boolean; createdAt: string; updatedAt: string; nextStart?: string; nextEnd?: string;
}
export interface StandingMeetingInput { title: string; meetingUrl?: string; weekdays: number[]; time: string; timeZone: string; lengthMinutes: number }
export const STANDING_ID = /^standing-[0-9a-f]{12}$/;
const BASE = "/calendar/standing-meetings";
const iso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

function standing(value: unknown): StandingMeeting {
  const v = value as StandingMeeting;
  if (!v || !STANDING_ID.test(v.id) || typeof v.title !== "string" || v.title.length > 120 || !/^[a-z-]{1,32}$/.test(v.platform) ||
    typeof v.linkHost !== "string" || !/^[a-z0-9.-]{0,253}$/.test(v.linkHost) || !Array.isArray(v.weekdays) || !v.weekdays.every(d => Number.isInteger(d) && d >= 0 && d <= 6) ||
    typeof v.time !== "string" || !/^\d\d:\d\d$/.test(v.time) || typeof v.timeZone !== "string" || v.timeZone.length > 64 || !Number.isInteger(v.lengthMinutes) ||
    typeof v.enabled !== "boolean" || !iso(v.createdAt) || !iso(v.updatedAt)) throw new Error("invalid standing meeting response");
  return { id: v.id, title: v.title, platform: v.platform, linkHost: v.linkHost, weekdays: [...v.weekdays], time: v.time, timeZone: v.timeZone,
    lengthMinutes: v.lengthMinutes, enabled: v.enabled, createdAt: v.createdAt, updatedAt: v.updatedAt,
    ...(iso(v.nextStart) && iso(v.nextEnd) ? { nextStart: v.nextStart, nextEnd: v.nextEnd } : {}) };
}
const path = (id: string, action = "") => {
  if (!STANDING_ID.test(id)) throw new Error("invalid standing meeting id");
  return `${BASE}/${id}${action ? `/${action}` : ""}`;
};

export async function listStandingMeetings(apiKey: string | null): Promise<StandingMeeting[]> {
  const v = await apiFetch<{ meetings: unknown[] }>(BASE, apiKey);
  if (!v || !Array.isArray(v.meetings) || v.meetings.length > 100) throw new Error("invalid standing meetings response");
  return v.meetings.map(standing);
}
export async function createStandingMeeting(apiKey: string | null, input: StandingMeetingInput): Promise<StandingMeeting> {
  return standing(await apiFetch(BASE, apiKey, { method: "POST", body: input }));
}
export async function updateStandingMeeting(apiKey: string | null, id: string, input: StandingMeetingInput): Promise<StandingMeeting> {
  return standing(await apiFetch(path(id), apiKey, { method: "PUT", body: input }));
}
export async function setStandingMeetingEnabled(apiKey: string | null, id: string, enabled: boolean): Promise<StandingMeeting> {
  const v = standing(await apiFetch(path(id, enabled ? "resume" : "pause"), apiKey, { method: "POST", body: {} }));
  if (v.id !== id) throw new Error("mismatched standing meeting response");
  return v;
}
export async function deleteStandingMeeting(apiKey: string | null, id: string): Promise<void> {
  const v = await apiFetch<{ id?: unknown; deleted?: unknown }>(path(id), apiKey, { method: "DELETE" });
  if (!v || v.id !== id || v.deleted !== true) throw new Error("invalid standing meeting delete response");
}
