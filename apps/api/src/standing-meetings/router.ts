/**
 * apps/api/src/standing-meetings/router.ts - D-266 R2. Standing meetings API (scope `send-now`; the admin role holds it
 * since D-265 W1). Tenant ONLY from req.auth; a body naming a tenant (or any unknown field) is a 400.
 *
 *   GET    /calendar/standing-meetings               200 { meetings: StandingMeetingView[] }
 *   POST   /calendar/standing-meetings               201 view   body { title, meetingUrl, weekdays, time, timeZone, lengthMinutes, enabled? }
 *   PUT    /calendar/standing-meetings/:id           200 view   same body; meetingUrl optional (absent keeps the stored link).
 *                                                              A change of link/weekdays/time/zone/length, or enabled:false, cancels the
 *                                                              queued occurrence and bumps rev so the tick queues the corrected one.
 *   POST   /calendar/standing-meetings/:id/pause     200 view   (cancels the queued, unclaimed occurrence; bumps rev)
 *   POST   /calendar/standing-meetings/:id/resume    200 view   (bumps rev: an occurrence inside the lead window is queued again)
 *   DELETE /calendar/standing-meetings/:id           200 { id, deleted: true }   (also cancels the entry's queued occurrence)
 *   400 bad body   403 scope / tenant not served   404 not this tenant's entry   409 50 entries already (POST) or
 *   standing_edit_conflict (PUT/pause/resume: the entry kept changing under the edit)   503 store unavailable
 * Fix cycle 2: edits are compare-and-set on `rev` and cancel only older-revision queued jobs (store.ts editStanding).
 *
 * The link is checked by the SAME rules as hosted send-now (checkHostedLink) and re-checked by the bot's planSendNow
 * before it joins. No response carries the link (B10): platform and host only. Messages never echo the link.
 * Known, accepted: the 50-entry cap is count-then-insert, so concurrent POSTs from one tenant can overshoot it by the
 * number of requests in flight (a soft limit; no unique counter is kept for it).
 */
import { Router, type Request, type Response } from "express";
import { actorId, requireScope } from "../auth.js";
import { checkHostedLink } from "../join-rules/send-now-queue.js";
import { isValidTimeZone } from "./occurrence.js";
import { MAX_STANDING_PER_TENANT, STANDING_ID, StandingEditConflict, editStanding, publicView, type StandingFields, type StandingLink, type StandingMeetingsDepsValue } from "./store.js";

export type StandingMeetingsDeps = StandingMeetingsDepsValue;
export const STANDING_SCOPE = "send-now";
const BASE = "/calendar/standing-meetings";
const FIELDS = ["title", "meetingUrl", "weekdays", "time", "timeZone", "lengthMinutes", "enabled"];
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** A title is shown in the summary mail: it must not be (or carry) a link or an email address. */
const LINKISH = /[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,24}(?![a-z])|@/i;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type Parsed = { ok: true; fields: Partial<StandingFields>; link?: StandingLink } | { ok: false; message: string };

/** Validates a create (all fields) or an update (meetingUrl and enabled optional) body. */
export function parseStandingBody(body: unknown, mode: "create" | "update"): Parsed {
  if (!isObj(body)) return { ok: false, message: "body must be a JSON object" };
  const unknown = Object.keys(body).filter(k => !FIELDS.includes(k));
  if (unknown.length) return { ok: false, message: `unknown field(s): ${unknown.map(k => k.slice(0, 40).replace(CONTROL, "")).join(", ").slice(0, 200)}` };
  const { title, meetingUrl, weekdays, time, timeZone, lengthMinutes, enabled } = body;
  if (typeof title !== "string" || title.trim().length < 1 || title.trim().length > 120 || CONTROL.test(title) || LINKISH.test(title)) {
    return { ok: false, message: "title must be 1-120 characters on one line, and not a link or an email address" };
  }
  if (!Array.isArray(weekdays) || weekdays.length === 0 || weekdays.length > 7 || !weekdays.every(d => Number.isInteger(d) && d >= 0 && d <= 6) || new Set(weekdays).size !== weekdays.length) {
    return { ok: false, message: "weekdays must be a non-empty list of distinct days 0 (Sunday) to 6 (Saturday)" };
  }
  if (typeof time !== "string" || !HHMM.test(time)) return { ok: false, message: "time must be HH:MM (24-hour)" };
  if (!isValidTimeZone(timeZone)) return { ok: false, message: "timeZone must be an IANA time zone such as Asia/Kolkata" };
  if (!Number.isInteger(lengthMinutes) || (lengthMinutes as number) < 5 || (lengthMinutes as number) > 480) return { ok: false, message: "lengthMinutes must be a whole number from 5 to 480" };
  if (enabled !== undefined && typeof enabled !== "boolean") return { ok: false, message: "enabled must be true or false" };
  let link: StandingLink | undefined;
  if (meetingUrl !== undefined || mode === "create") {
    if (typeof meetingUrl !== "string") return { ok: false, message: "meetingUrl must be the meeting's join link" };
    const checked = checkHostedLink(meetingUrl);
    if (!checked.ok) return { ok: false, message: `the join link was refused: ${checked.reason}` };
    link = { meetingUrl: checked.meetingUrl, meetingKey: checked.meetingKey, platform: checked.platform };
  }
  const fields: Partial<StandingFields> = { title: title.trim(), weekdays: [...(weekdays as number[])].sort((a, b) => a - b), time, timeZone, lengthMinutes: lengthMinutes as number,
    ...(enabled !== undefined ? { enabled } : mode === "create" ? { enabled: true } : {}) };
  return { ok: true, fields, ...(link ? { link } : {}) };
}

export function createStandingMeetingsRouter(deps: StandingMeetingsDeps | undefined): Router {
  const router = Router();
  const scope = requireScope(STANDING_SCOPE);
  if (!deps) {
    router.all([BASE, `${BASE}/*splat`], scope, (_req, res) => { res.status(503).json({ error: "standing_unavailable", message: "standing meetings are served by the hosted bot API only" }); });
    return router;
  }
  const d = deps;
  /** Tenant guard + id guard; answers and returns null when the request cannot go on. */
  const tenantOf = (req: Request, res: Response): string | null => {
    const tenantId = req.auth!.tenantId;
    if (!d.tenants.includes(tenantId)) { res.status(403).json({ error: "standing_forbidden", message: "the server bot does not capture for your tenant" }); return null; }
    return tenantId;
  };
  const idOf = (req: Request, res: Response): string | null => {
    const id = req.params.id;
    if (typeof id !== "string" || !STANDING_ID.test(id)) { res.status(400).json({ error: "bad_request", message: "not a standing meeting id" }); return null; }
    return id;
  };
  const unavailable = (res: Response) => res.status(503).json({ error: "standing_unavailable", message: "standing meetings are unavailable" });
  const editFailed = (res: Response, error: unknown) => error instanceof StandingEditConflict
    ? res.status(409).json({ error: error.code, message: "the entry changed during the edit; reload and try again" }) : unavailable(res);
  const notFound = (res: Response) => res.status(404).json({ error: "standing_not_found" });
  let indexes: Promise<void> | undefined;
  const ready = () => (indexes ??= d.store.ensureIndexes().catch(error => { indexes = undefined; throw error; }));

  router.get(BASE, scope, async (req, res) => {
    const tenantId = tenantOf(req, res); if (!tenantId) return;
    try { const now = d.now(); res.json({ meetings: (await d.store.list(tenantId)).map(doc => publicView(doc, now)) }); } catch { unavailable(res); }
  });
  router.post(BASE, scope, async (req, res) => {
    const tenantId = tenantOf(req, res); if (!tenantId) return;
    const parsed = parseStandingBody(req.body, "create");
    if (!parsed.ok) { res.status(400).json({ error: "bad_request", message: parsed.message }); return; }
    try {
      await ready();
      if (await d.store.count(tenantId) >= MAX_STANDING_PER_TENANT) { res.status(409).json({ error: "standing_limit", message: `at most ${MAX_STANDING_PER_TENANT} standing meetings per tenant` }); return; }
      const doc = await d.store.create(tenantId, parsed.fields as StandingFields, parsed.link!, actorId(req.auth));
      res.status(201).json(publicView(doc, d.now()));
    } catch { unavailable(res); }
  });
  router.put(`${BASE}/:id`, scope, async (req, res) => {
    const tenantId = tenantOf(req, res); if (!tenantId) return;
    const id = idOf(req, res); if (!id) return;
    const parsed = parseStandingBody(req.body, "update");
    if (!parsed.ok) { res.status(400).json({ error: "bad_request", message: parsed.message }); return; }
    try {
      const doc = await editStanding(d, tenantId, id, parsed.fields, parsed.link, actorId(req.auth));
      if (!doc) { notFound(res); return; }
      res.json(publicView(doc, d.now()));
    } catch (error) { editFailed(res, error); }
  });
  for (const [action, enabled] of [["pause", false], ["resume", true]] as const) {
    router.post(`${BASE}/:id/${action}`, scope, async (req, res) => {
      const tenantId = tenantOf(req, res); if (!tenantId) return;
      const id = idOf(req, res); if (!id) return;
      if (!isObj(req.body) || Object.keys(req.body).length) { res.status(400).json({ error: "bad_request", message: "body must be {}" }); return; }
      try {
        const doc = await editStanding(d, tenantId, id, { enabled }, undefined, actorId(req.auth));
        if (!doc) { notFound(res); return; }
        res.json(publicView(doc, d.now()));
      } catch (error) { editFailed(res, error); }
    });
  }
  router.delete(`${BASE}/:id`, scope, async (req, res) => {
    const tenantId = tenantOf(req, res); if (!tenantId) return;
    const id = idOf(req, res); if (!id) return;
    try {
      if (!await d.store.remove(tenantId, id)) { notFound(res); return; }
      await d.queue.cancelQueuedStanding(tenantId, id, actorId(req.auth));
      res.status(200).json({ id, deleted: true });   // a body, not 204: apps/web apiFetch always parses JSON
    } catch { unavailable(res); }
  });
  return router;
}
