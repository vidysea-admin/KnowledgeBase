/**
 * apps/api/src/standing-meetings/store.ts - D-266 R2. Standing meetings: recurring meetings the bot has no invite for
 * (e.g. a weekly group session at a fixed link), entered by an admin on the meeting-bot page.
 *
 * Collection `standing_meetings` in the API's database, one row per entry, `tenantId` on every row and in EVERY query
 * filter (reads, updates, deletes): a caller can never address another tenant's entry, even by id. The join link is
 * stored as given (the bot needs it to join) and never leaves this module except to the standing tick
 * (scripts/webinar/send-now/standing-tick.ts); `publicView` is the only shape an API response carries (B10: links can
 * carry passcodes, so a response shows the platform and the link's host only).
 * Revision (fix cycle 1): `rev` grows on every edit that changes WHEN or WHERE the bot goes (link, weekdays, time, zone,
 * length) and on every pause or resume. The tick's occurrence key carries it, so a corrected occurrence gets a fresh key
 * and a resumed entry gets its occurrence back, while an unchanged entry still never gets a second job. Such an edit
 * also cancels the entry's queued (unclaimed) job; a job already claimed is left to run (cancel it by hand).
 */
import { randomBytes } from "node:crypto";
import type { Collection, Db } from "mongodb";
import { CaptureJobQueue } from "../join-rules/capture-job-queue.js";
import { currentOrNextOccurrence } from "./occurrence.js";

export const STANDING_MEETINGS = "standing_meetings";
export const STANDING_ID = /^standing-[0-9a-f]{12}$/;
export const MAX_STANDING_PER_TENANT = 50;

export interface StandingFields { title: string; weekdays: number[]; time: string; timeZone: string; lengthMinutes: number; enabled: boolean }
export interface StandingLink { meetingUrl: string; meetingKey: string; platform: string }
export interface StandingMeetingDoc extends StandingFields, StandingLink {
  _id: string; tenantId: string; createdAt: string; updatedAt: string; createdBy?: string; updatedBy?: string;
  /** Absent on rows written before fix cycle 1: read as 0. */
  rev?: number;
}
export interface StandingMeetingView extends StandingFields {
  id: string; platform: string; linkHost: string; createdAt: string; updatedAt: string; nextStart?: string; nextEnd?: string;
}

/** The response shape: no link, no meeting code, no passcode; only the host the link points at. */
export function publicView(doc: StandingMeetingDoc, now: Date): StandingMeetingView {
  let host = "";
  try { host = new URL(doc.meetingUrl).hostname; } catch { /* stored links were validated; a broken one shows no host */ }
  const next = doc.enabled ? currentOrNextOccurrence(doc, now) : null;
  return { id: doc._id, title: doc.title, platform: doc.platform, linkHost: /^[a-z0-9.-]{1,253}$/.test(host) ? host : "",
    weekdays: [...doc.weekdays], time: doc.time, timeZone: doc.timeZone, lengthMinutes: doc.lengthMinutes, enabled: doc.enabled,
    createdAt: doc.createdAt, updatedAt: doc.updatedAt, ...(next ? { nextStart: next.start.toISOString(), nextEnd: next.end.toISOString() } : {}) };
}

export class StandingMeetingStore {
  constructor(private readonly db: Db, readonly now: () => Date = () => new Date()) {}
  private get rows(): Collection<StandingMeetingDoc> { return this.db.collection<StandingMeetingDoc>(STANDING_MEETINGS); }

  async ensureIndexes(): Promise<void> {
    await this.rows.createIndex({ tenantId: 1, createdAt: 1 }, { name: "tenant_entries" });
    await this.rows.createIndex({ enabled: 1, tenantId: 1 }, { name: "enabled_entries" });
  }
  list(tenantId: string): Promise<StandingMeetingDoc[]> {
    return this.rows.find({ tenantId }).sort({ createdAt: 1 }).limit(MAX_STANDING_PER_TENANT * 2).toArray();
  }
  count(tenantId: string): Promise<number> { return this.rows.countDocuments({ tenantId }); }
  get(tenantId: string, id: string): Promise<StandingMeetingDoc | null> {
    return STANDING_ID.test(id) ? this.rows.findOne({ _id: id, tenantId }) : Promise.resolve(null);
  }
  async create(tenantId: string, fields: StandingFields, link: StandingLink, actor?: string): Promise<StandingMeetingDoc> {
    const at = this.now().toISOString();
    const doc: StandingMeetingDoc = { _id: `standing-${randomBytes(6).toString("hex")}`, tenantId, ...fields, ...link, createdAt: at, updatedAt: at, ...(actor ? { createdBy: actor } : {}) };
    await this.rows.insertOne(doc);
    return doc;
  }
  /** Replaces the schedule fields; the link only when a new one is given. Null when the entry is not this tenant's. */
  async update(tenantId: string, id: string, fields: Partial<StandingFields>, link: StandingLink | undefined, actor?: string, bumpRev = false): Promise<StandingMeetingDoc | null> {
    if (!STANDING_ID.test(id)) return null;
    return this.rows.findOneAndUpdate({ _id: id, tenantId },
      { $set: { ...fields, ...(link ?? {}), updatedAt: this.now().toISOString(), ...(actor ? { updatedBy: actor } : {}) }, ...(bumpRev ? { $inc: { rev: 1 } } : {}) },
      { returnDocument: "after" });
  }
  async remove(tenantId: string, id: string): Promise<boolean> {
    if (!STANDING_ID.test(id)) return false;
    return (await this.rows.deleteOne({ _id: id, tenantId })).deletedCount === 1;
  }
  /** The standing tick's read: enabled entries of the served tenants only. */
  listEnabled(tenants: readonly string[]): Promise<StandingMeetingDoc[]> {
    return this.rows.find({ enabled: true, tenantId: { $in: [...tenants] } }).limit(MAX_STANDING_PER_TENANT * Math.max(1, tenants.length)).toArray();
  }
}

/** True when the edit changes when or where the bot goes, or switches the entry on or off. A title alone is not. */
export function materialChange(doc: StandingMeetingDoc, fields: Partial<StandingFields>, link: StandingLink | undefined): boolean {
  const days = (v: readonly number[]) => [...v].sort((a, b) => a - b).join(",");
  return (link !== undefined && link.meetingUrl !== doc.meetingUrl) ||
    (fields.time !== undefined && fields.time !== doc.time) || (fields.timeZone !== undefined && fields.timeZone !== doc.timeZone) ||
    (fields.lengthMinutes !== undefined && fields.lengthMinutes !== doc.lengthMinutes) ||
    (fields.weekdays !== undefined && days(fields.weekdays) !== days(doc.weekdays)) ||
    (fields.enabled !== undefined && fields.enabled !== doc.enabled);
}

/** The one edit path (PUT, pause, resume): a material change bumps `rev` and takes back the queued occurrence. Null when not this tenant's. */
export async function editStanding(deps: Pick<StandingMeetingsDepsValue, "store" | "queue">, tenantId: string, id: string,
  fields: Partial<StandingFields>, link: StandingLink | undefined, actor?: string): Promise<StandingMeetingDoc | null> {
  const before = await deps.store.get(tenantId, id);
  if (!before) return null;
  const material = materialChange(before, fields, link);
  const doc = await deps.store.update(tenantId, id, fields, link, actor, material);
  if (doc && material) await deps.queue.cancelQueuedStanding(tenantId, id, actor);
  return doc;
}

export interface StandingMeetingsDepsValue {
  /** Tenants this host serves (the send-now tenants); any other tenant is 403. */
  tenants: readonly string[];
  store: StandingMeetingStore;
  /** Pausing or deleting an entry takes back its queued occurrence. */
  queue: Pick<CaptureJobQueue, "cancelQueuedStanding">;
  now: () => Date;
}

export function createStandingMeetingsDeps(o: { db: Db; tenants: readonly string[]; now?: () => Date }): StandingMeetingsDepsValue {
  const now = o.now ?? (() => new Date());
  return { tenants: [...o.tenants], store: new StandingMeetingStore(o.db, now), queue: new CaptureJobQueue(o.db, now), now };
}
