/** D-266 R1: attendance-mode auto-registration (settings identity, provider profiles, provider confirmation binding). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { reconcileWebinarSources } from "./calendar-client.js";
import { confirmWebinarRegistration, validateWebinarRegistration, prepareWebinarSourceState } from "./state/schedule-state.js";
import { reconcileWebinarRegistrationState } from "./auto-record-policy.js";
import { runWebinarRegistrations, registrationResultReason, REGISTRATION_REASONS, REGISTRATION_IN_PROGRESS_REASONS } from "./registration-workflow.js";
import { REGISTRATION_LIMITS, registrableDomain } from "./registration-limits.js";
import { parseRegistrationIdentity, registrationProviderFor, providerMeetingId, providerMailDomain,
  createAttendanceRegistrationConfig } from "./registration-settings.js";
import { describeRegistrationReason, REGISTRATION_SKIP_LABEL } from "./state/skip-describe.js";
import type { AutoRecordCandidateInput } from "@lkb/core";

const NOW = "2026-10-14T10:00:00.000Z", LATER = "2026-10-14T10:20:00.000Z";
const IDENTITY = JSON.stringify({firstName: "Fixture", lastName: "Bot", email: "bot@example.org"});
const ZOOM = "https://us02web.zoom.us/webinar/register/WN_fixture123";
const invite: AutoRecordCandidateInput = {id: "invite", title: "Career guidance webinar", status: "pending",
  senderEmail: "host@organizer.example", senderDomain: "organizer.example", senderAuthenticated: true,
  registrationOnly: true, registrationUrl: ZOOM, messageId: "original", threadId: "thread",
  startTime: "2026-10-14T11:00:00.000Z", endTime: "2026-10-14T12:00:00.000Z", receivedAt: "2026-10-14T09:00:00.000Z"};
const runtime = () => ({python: resolve("fixture-python"), profileDir: resolve("fixture-profile")});
const confirmation = {...invite, id: "zoom-mail", messageId: "zoom-message", threadId: "zoom-thread", status: "pending",
  senderEmail: "no-reply@zoom.us", senderDomain: "zoom.us", registrationOnly: false, registrationUrl: undefined,
  meetingUrl: "https://us02web.zoom.us/w/81234567890?tk=fixture-token", receivedAt: LATER} as AutoRecordCandidateInput;

function fixture(candidate = invite, result: Record<string, unknown> = {status: "submitted", reason: "awaiting_confirmation", webinarId: "81234567890"}) {
  const state = {operations: {} as Record<string, Record<string, any>>};
  const acquisition = reconcileWebinarSources({tenantId: "fixture", checkedAt: NOW,
    calendarEvents: [], candidates: [candidate], acquisition: {complete: true, historyComplete: true}});
  const calls: any[] = [];
  return {state, calls, input: {state, tenantId: "fixture", candidates: [candidate], acquisition, now: () => NOW,
    config: createAttendanceRegistrationConfig({identity: IDENTITY, runtime}), attendanceApproved: () => true,
    register: async (input: unknown) => {calls.push(input); return result;},
    update: async (id: string, changes: Record<string, any>) => {state.operations[id] = {...state.operations[id], ...changes, tenantId: "fixture", updatedAt: NOW};},
    validate: validateWebinarRegistration, confirm: confirmWebinarRegistration, createUUID: randomUUID}};
}
const row = (f: ReturnType<typeof fixture>) => Object.values(f.state.operations)[0]!;

test("bot identity from settings is validated, bounded and never echoed", () => {
  assert.deepEqual(parseRegistrationIdentity(IDENTITY), {firstName: "Fixture", lastName: "Bot", email: "bot@example.org"});
  assert.equal(parseRegistrationIdentity(JSON.stringify({firstName: "A", lastName: "B", email: "a@example.org", organization: "Org"})).organization, "Org");
  assert.throws(() => parseRegistrationIdentity(undefined), (e: any) => e.code === "unapproved");
  for (const raw of ["{", "[]", JSON.stringify({firstName: "A", lastName: "B", email: "secret-not-an-email"}),
    JSON.stringify({firstName: "A", lastName: "B", email: "a@example.org", phone: "123"}), JSON.stringify({firstName: "A\n", lastName: "B", email: "a@example.org"}),
    JSON.stringify({firstName: "x".repeat(101), lastName: "B", email: "a@example.org"}), "x".repeat(3000)])
    assert.throws(() => parseRegistrationIdentity(raw), (e: any) => e.code === "invalid" && !String(e.message).includes("secret"));
});

test("provider profiles accept only the fixed provider hosts and paths", () => {
  assert.equal(registrationProviderFor(ZOOM), "zoom");
  assert.equal(registrationProviderFor("https://zoom.us/meeting/register/tZ0kfixture"), "zoom");
  assert.equal(registrationProviderFor("https://meeting.zoho.in/meeting/register?sessionId=1234567890"), "zoho");
  for (const url of ["https://zoom.us.evil.example/webinar/register/WN_x", "http://zoom.us/webinar/register/WN_x", "https://zoom.us/j/81234567890",
    "https://zoom.us:8443/webinar/register/WN_x", "https://meeting.zoho.in/meeting/register", "https://organizer.example/register", "not a url"])
    assert.equal(registrationProviderFor(url), undefined, url);
  assert.equal(providerMeetingId("zoom", confirmation.meetingUrl), "81234567890");
  assert.equal(providerMeetingId("zoom", "https://zoom.us.evil.example/w/81234567890"), undefined);
  assert.equal(providerMailDomain("zoom", "no-reply@zoom.us"), true);
  assert.equal(providerMailDomain("zoom", "no-reply@zoom.us.evil.example"), false);
  assert.equal(providerMailDomain("zoho", "noreply@zohowebinar.com"), true);
});

test("attendance registration: authenticated pending invite registers with the bot identity and a fill-and-click profile", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], {url: ZOOM, allowedHosts: ["us02web.zoom.us"], operator: JSON.parse(IDENTITY), form: {mode: "fill-and-click", provider: "zoom"}});
  const attempt = row(f).registration;
  assert.equal(attempt.phase, "awaiting-confirmation"); assert.equal(attempt.provider, "zoom"); assert.equal(attempt.webinarId, "81234567890");
  assert.equal(row(f).registrationReason, "confirmation-pending");
  for (const [change, approved] of [[{}, false], [{senderAuthenticated: false}, true], [{status: "rejected"}, true]] as const) {
    const g = fixture({...invite, ...change} as AutoRecordCandidateInput); g.input.attendanceApproved = () => approved;
    await runWebinarRegistrations(g.input); assert.equal(g.calls.length, 0, JSON.stringify(change));
  }
});

test("watch links, unknown hosts and missing identity stop before any browser with a public reason", async () => {
  for (const [change, reason] of [[{registrationUrl: "https://www.youtube.com/watch?v=fixture&register=1"}, "not-a-meeting"],
    [{registrationUrl: "https://organizer.example/register"}, "unsupported-form"]] as const) {
    const f = fixture({...invite, ...change}); await runWebinarRegistrations(f.input);
    assert.equal(f.calls.length, 0); assert.equal(row(f).registrationReason, reason); assert.equal(row(f).registration, undefined);
  }
  const f = fixture(); f.input.config = createAttendanceRegistrationConfig({identity: undefined, runtime});
  await runWebinarRegistrations(f.input); assert.equal(row(f).registrationReason, "profile-required"); assert.equal(f.calls.length, 0);
});

test("browser stops map to precise reasons and keep the no-repeat pre-submit marker", async () => {
  for (const [code, reason] of [["phone", "phone-required"], ["login", "login-required"], ["captcha", "captcha-required"], ["payment", "payment-required"],
    ["unknown_field", "unknown-field"], ["closed", "registration-closed"], ["required_consent", "consent-required"]] as const) {
    const f = fixture(invite, {status: "action_required", reason: code, submissionDisposition: "not-attempted"});
    await runWebinarRegistrations(f.input);
    assert.equal(row(f).registrationReason, reason); assert.equal(row(f).registration.phase, "action_required");
    assert.equal(row(f).registration.webinarId, undefined); assert.ok(row(f).registration.preSubmitEvidence);
    await runWebinarRegistrations(f.input); assert.equal(f.calls.length, 1, "unchanged settings never resubmit");
    assert.equal(registrationResultReason({status: "action_required", reason: code}), reason);
    assert.match(describeRegistrationReason(reason)!, /^(registration-|not-a-meeting)/);
  }
  for (const label of Object.keys(REGISTRATION_SKIP_LABEL)) assert.ok((REGISTRATION_REASONS as readonly string[]).includes(label), label);
});

test("provider confirmation in another thread binds only by authenticated provider domain and the recorded webinar id", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input); const attempt = row(f).registration;
  const bound = confirmWebinarRegistration(attempt, "fixture", [invite, confirmation], LATER);
  assert.equal(bound?.phase, "confirmed"); assert.equal(bound?.confirmationMessageId, "zoom-message"); assert.equal(bound?.meetingUrl, confirmation.meetingUrl);
  for (const change of [{senderAuthenticated: false}, {senderEmail: "no-reply@zoom.us.evil.example"}, {meetingUrl: "https://us02web.zoom.us/w/89999999999?tk=x"},
    {receivedAt: "2026-10-14T09:59:00.000Z"}, {status: "rejected"}, {registrationOnly: true}, {startTime: "2026-10-15T11:00:00.000Z"}, {messageId: "original"}])
    assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, {...confirmation, ...change} as AutoRecordCandidateInput], LATER), undefined, JSON.stringify(change));
  const twice = [invite, confirmation, {...confirmation, id: "zoom-mail-2", messageId: "zoom-message-2"}];
  assert.equal(confirmWebinarRegistration(attempt, "fixture", twice, LATER)?.confirmationMessageId, "zoom-message", "two agreeing provider mails bind the earliest (D-268 cycle 2)");
  const noId = {...attempt}; delete noId.webinarId;
  assert.equal(confirmWebinarRegistration(noId, "fixture", [invite, confirmation], LATER), undefined, "no recorded id never binds a foreign thread");
});

test("rows written before provider fields load unchanged; invented provider fields are refused", () => {
  const legacy = {tenantId: "fixture", sourceId: "invite", sourceMessageId: "original", threadId: "thread", baselineMessageIds: ["original"],
    registrationUrl: "https://organizer.example/register", organizerEmail: "host@organizer.example", startTime: invite.startTime, endTime: invite.endTime,
    attemptId: randomUUID(), attemptedAt: NOW, phase: "awaiting-confirmation"};
  assert.deepEqual(validateWebinarRegistration(JSON.parse(JSON.stringify(legacy)), "fixture", LATER), legacy);
  const sameThread = {...invite, id: "c", messageId: "new", status: "approved", senderEmail: "host@organizer.example", registrationOnly: false,
    registrationUrl: undefined, meetingUrl: "https://meet.google.com/abc-defg-hij", receivedAt: LATER} as AutoRecordCandidateInput;
  assert.equal(confirmWebinarRegistration(legacy as any, "fixture", [sameThread], LATER)?.phase, "confirmed");
  for (const change of [{provider: "webex"}, {webinarId: "81234567890"}, {provider: "zoom", webinarId: "8123?tk=x"}])
    assert.throws(() => validateWebinarRegistration({...legacy, ...change}, "fixture", LATER), JSON.stringify(change));
});

test("no confirmation within 24h or by the start ends as registration-unconfirmed, only when asked", async () => {
  for (const [checkedAt, expire, phase] of [["2026-10-14T10:30:00.000Z", true, "awaiting-confirmation"], ["2026-10-14T11:00:00.000Z", true, "action_required"],
    ["2026-10-14T11:00:00.000Z", false, "awaiting-confirmation"]] as const) {
    const f = fixture(); await runWebinarRegistrations(f.input);
    await runWebinarRegistrations({...f.input, acquisition: undefined, now: () => checkedAt, expireUnconfirmed: expire});
    assert.equal(row(f).registration.phase, phase, `${checkedAt} ${expire}`);
    if (phase === "action_required") {
      assert.equal(row(f).registrationReason, "registration-unconfirmed");
      validateWebinarRegistration(row(f).registration, "fixture", checkedAt);
      await runWebinarRegistrations(f.input); assert.equal(f.calls.length, 1, "an unconfirmed attempt is never resubmitted");
    }
  }
});

test("reconciliation binds the provider confirmation, resolves the invite to the personal link and drops the separate mail", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input);
  const state = {...f.state, tenantId: "fixture", version: 1 as const};
  const prepared = await reconcileWebinarRegistrationState({state, tenantId: "fixture", candidates: [invite, confirmation],
    now: () => LATER, checkedAt: LATER, createUUID: randomUUID, validate: validateWebinarRegistration, confirm: confirmWebinarRegistration,
    value: {version: 1, tenantId: "fixture", scope: "available-connected-source-state", complete: true,
      mode: "baseline", checkedAt: LATER, syncToken: "fixture-sync", sourceEvents: [], meetings: []},
    prepare: prepareWebinarSourceState, persistSync: () => undefined});
  const resolved = prepared.candidates.filter(c => c.id === invite.id);
  assert.equal(resolved.length, 1); assert.equal(resolved[0]!.meetingUrl, confirmation.meetingUrl); assert.equal(resolved[0]!.registrationOnly, false);
  assert.equal(prepared.candidates.some(c => c.id === confirmation.id), false);
  assert.equal(Object.values(prepared.state.operations).find(r => r.registration)?.registration.phase, "confirmed");
});

// ---- D-268 R1 fix cycle 1 ----
function many(rows: AutoRecordCandidateInput[]) {
  const f = fixture(rows[0]);
  f.input.candidates = rows;
  f.input.acquisition = reconcileWebinarSources({tenantId: "fixture", checkedAt: NOW, calendarEvents: [], candidates: rows,
    acquisition: {complete: true, historyComplete: true}});
  return f;
}
const nth = (n: number, change: Partial<AutoRecordCandidateInput> = {}) => ({...invite, id: `invite-${n}`, messageId: `original-${n}`,
  threadId: `thread-${n}`, registrationUrl: `https://us02web.zoom.us/webinar/register/WN_fixture${n}`,
  senderEmail: `host@organizer${n}.example`, senderDomain: `organizer${n}.example`, ...change}) as AutoRecordCandidateInput;
const wide = {perTick: 10, perSenderDomainPerDay: 2, perProviderPerDay: 100};

test("registrations are capped per tick, per sender domain and per provider per day, before any browser", async () => {
  const sixty = many(Array.from({length: 60}, (_, n) => nth(n)));
  await runWebinarRegistrations(sixty.input);
  assert.ok(sixty.calls.length <= 3, `60 candidates => ${sixty.calls.length} register calls`);
  assert.equal(sixty.calls.length, 2, "the provider bound (2 per day) holds first for Zoom");
  const capped = Object.values(sixty.state.operations).filter(r => r.registrationReason === "registration-capped");
  assert.equal(capped.length, 58); assert.ok(capped.every(r => r.registration === undefined), "a capped candidate has no attempt and stays retryable");
  const tick = many(Array.from({length: 10}, (_, n) => nth(n)));
  await runWebinarRegistrations({...tick.input, limits: {perTick: 3, perSenderDomainPerDay: 100, perProviderPerDay: 100}});
  assert.equal(tick.calls.length, 3, "per-tick bound");
  const domain = many(Array.from({length: 5}, (_, n) => nth(n, {senderEmail: "host@same.example", senderDomain: "same.example"})));
  await runWebinarRegistrations({...domain.input, limits: wide});
  assert.equal(domain.calls.length, 2, "per sender domain per day");
  await runWebinarRegistrations({...domain.input, limits: wide});
  assert.equal(domain.calls.length, 2, "same day, read back from the persisted state: still bounded");
  const later = domain.input.candidates.map(c => ({...c, startTime: "2026-10-15T11:00:00.000Z", endTime: "2026-10-15T12:00:00.000Z"}));
  const g = many(later); g.state.operations = domain.state.operations; g.input.state = g.state;
  await runWebinarRegistrations({...g.input, now: () => "2026-10-15T10:00:01.000Z", limits: wide});
  assert.equal(g.calls.length, 2, "a new day allows two more for that domain");
});

test("a reminder or forward with the same registration page never registers again (any phase)", async () => {
  const reminder = {...invite, id: "reminder", messageId: "reminder-message", threadId: "reminder-thread",
    registrationUrl: `${ZOOM}?utm_source=reminder`, receivedAt: "2026-10-14T09:30:00.000Z"} as AutoRecordCandidateInput;
  const both = many([invite, reminder]); await runWebinarRegistrations(both.input);
  assert.equal(both.calls.length, 1, "two mails, one registration page => one register call");
  const rows = Object.values(both.state.operations);
  assert.equal(rows.filter(r => r.registration).length, 1);
  assert.equal(rows.find(r => !r.registration)?.registrationReason, "registration-in-progress");
  for (const phase of ["submitting", "awaiting-confirmation", "uncertain", "action_required", "confirmed"]) {
    const f = fixture(); await runWebinarRegistrations(f.input);
    row(f).registration.phase = phase;
    const later = many([reminder]); later.state.operations = f.state.operations; later.input.state = later.state;
    later.input.register = f.input.register;
    await runWebinarRegistrations(later.input); assert.equal(f.calls.length, 1, phase);
  }
});

test("a later provider reminder never unbinds the confirmation nor becomes a second capture", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input);
  const value = (checkedAt: string, sync = checkedAt !== LATER) => ({version: 1 as const, tenantId: "fixture", scope: "available-connected-source-state" as const,
    complete: true as const, mode: sync ? "sync" as const : "baseline" as const, checkedAt, syncToken: "fixture-sync",
    ...(sync ? {requestedSyncToken: "fixture-sync"} : {}), sourceEvents: [], meetings: []});
  const state = {...f.state, tenantId: "fixture", version: 1 as const};
  const run = (candidates: AutoRecordCandidateInput[], at: string) => reconcileWebinarRegistrationState({state, tenantId: "fixture", candidates,
    now: () => at, checkedAt: at, createUUID: randomUUID, validate: validateWebinarRegistration, confirm: confirmWebinarRegistration,
    value: value(at), prepare: prepareWebinarSourceState, persistSync: () => undefined});
  await run([invite, confirmation], LATER);
  const reminder = {...confirmation, id: "zoom-reminder", messageId: "zoom-reminder-message", threadId: "zoom-reminder-thread",
    meetingUrl: "https://us02web.zoom.us/w/81234567890?tk=reminder-token", receivedAt: "2026-10-14T10:40:00.000Z"} as AutoRecordCandidateInput;
  const prepared = await run([invite, confirmation, reminder], "2026-10-14T10:45:00.000Z");
  const attempt = Object.values(prepared.state.operations).find(r => r.registration)!.registration;
  assert.equal(attempt.phase, "confirmed"); assert.equal(attempt.confirmationMessageId, "zoom-message");
  const resolved = prepared.candidates.filter(c => c.id === invite.id);
  assert.equal(resolved.length, 1); assert.equal(resolved[0]!.meetingUrl, confirmation.meetingUrl, "still bound to the stored confirmation");
  assert.equal(prepared.candidates.some(c => c.id === reminder.id), false, "the reminder is absorbed, not a second capture");
});

test("Zoho registration is held before any browser with a clear reason", async () => {
  const f = fixture({...invite, registrationUrl: "https://meeting.zoho.in/meeting/register?sessionId=1234567890"});
  await runWebinarRegistrations(f.input);
  assert.equal(f.calls.length, 0); assert.equal(row(f).registrationReason, "provider-not-supported");
  assert.match(describeRegistrationReason("provider-not-supported")!, /zoho/i);
});

test("a success page without an id is reported as registered, awaiting the confirmation mail", async () => {
  const f = fixture(invite, {status: "submitted", reason: "awaiting_confirmation"}); await runWebinarRegistrations(f.input);
  assert.equal(row(f).registrationReason, "registered-awaiting-confirmation-mail");
  await runWebinarRegistrations({...f.input, acquisition: undefined, now: () => "2026-10-14T11:00:00.000Z", expireUnconfirmed: true});
  assert.equal(row(f).registration.phase, "action_required");
  assert.equal(row(f).registrationReason, "registered-awaiting-confirmation-mail", "never the misleading registration-unconfirmed");
  assert.match(describeRegistrationReason("registered-awaiting-confirmation-mail")!, /registered/);
});

test("captcha challenge and the new guard stops map to precise public reasons", () => {
  for (const [code, reason] of [["captcha_challenge", "captcha-challenge"], ["unknown_frame", "unknown-frame"],
    ["page_not_settled", "form-changed"], ["path_refused", "redirect-refused"]] as const) {
    assert.equal(registrationResultReason({status: "action_required", reason: code}), reason);
    assert.ok((REGISTRATION_REASONS as readonly string[]).includes(reason));
  }
  assert.equal(registrationResultReason({status: "action_required", reason: "captcha_challenge"}), "captcha-challenge");
  assert.match(describeRegistrationReason("captcha-challenge")!, /human check.*register by hand/);
});

test("a provider confirmation without a start time, or more than 3 h away, never binds", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input); const attempt = row(f).registration;
  const noStart = {...confirmation} as AutoRecordCandidateInput; delete (noStart as any).startTime;
  assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, noStart], LATER), undefined);
  assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, {...confirmation, startTime: "2026-10-14T14:00:01.000Z"}], LATER), undefined);
});

test("the pre-submit configuration hash does not depend on the bot identity", async () => {
  const stop = {status: "action_required", reason: "phone", submissionDisposition: "not-attempted"};
  const a = fixture(invite, stop); await runWebinarRegistrations(a.input);
  const b = fixture(invite, stop);
  b.input.config = createAttendanceRegistrationConfig({identity: JSON.stringify({firstName: "Other", lastName: "Name", email: "other@example.org"}), runtime});
  await runWebinarRegistrations(b.input);
  assert.equal(row(a).registration.preSubmitEvidence.configurationHash, row(b).registration.preSubmitEvidence.configurationHash);
});

// ---- D-268 R1 fix cycle 2 ----
test("only a same-occurrence provider reminder is absorbed; a later occurrence or a reschedule of the same webinar id stays a capture", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input);
  const state = {...f.state, tenantId: "fixture", version: 1 as const};
  const value = (checkedAt: string, sync: boolean) => ({version: 1 as const, tenantId: "fixture", scope: "available-connected-source-state" as const,
    complete: true as const, mode: sync ? "sync" as const : "baseline" as const, checkedAt, syncToken: "fixture-sync",
    ...(sync ? {requestedSyncToken: "fixture-sync"} : {}), sourceEvents: [], meetings: []});
  const run = (candidates: AutoRecordCandidateInput[], at: string, sync: boolean) => reconcileWebinarRegistrationState({state, tenantId: "fixture", candidates,
    now: () => at, checkedAt: at, createUUID: randomUUID, validate: validateWebinarRegistration, confirm: confirmWebinarRegistration,
    value: value(at, sync), prepare: prepareWebinarSourceState, persistSync: () => undefined});
  await run([invite, confirmation], LATER, false);
  const mail = (id: string, startTime: string, endTime: string) => ({...confirmation, id, messageId: `${id}-message`, threadId: `${id}-thread`,
    startTime, endTime, receivedAt: "2026-10-14T10:40:00.000Z"}) as AutoRecordCandidateInput;
  const next = mail("zoom-next", "2026-10-21T11:00:00.000Z", "2026-10-21T12:00:00.000Z");
  const moved = mail("zoom-moved", "2026-10-14T15:00:00.000Z", "2026-10-14T16:00:00.000Z");
  const same = mail("zoom-same", invite.startTime!, invite.endTime!);
  const prepared = await run([invite, confirmation, next, moved, same], "2026-10-14T10:45:00.000Z", true);
  assert.equal(prepared.candidates.some(c => c.id === next.id), true, "next occurrence (+7 d) is its own capture");
  assert.equal(prepared.candidates.some(c => c.id === moved.id), true, "a reschedule (+4 h) is its own capture");
  assert.equal(prepared.candidates.some(c => c.id === same.id), false, "the same-occurrence reminder is still absorbed");
  assert.equal(prepared.candidates.filter(c => c.id === invite.id)[0]?.meetingUrl, confirmation.meetingUrl);
});

test("confirmation and reminder in one tick bind to the earliest when they agree, and refuse when they disagree", async () => {
  const f = fixture(); await runWebinarRegistrations(f.input); const attempt = row(f).registration;
  const reminder = {...confirmation, id: "zoom-reminder", messageId: "zoom-reminder-message", threadId: "zoom-reminder-thread",
    receivedAt: "2026-10-14T10:25:00.000Z"} as AutoRecordCandidateInput;
  const at = "2026-10-14T10:30:00.000Z";
  assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, reminder, confirmation], at)?.confirmationMessageId, "zoom-message");
  assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, confirmation, reminder], at)?.confirmationMessageId, "zoom-message");
  for (const change of [{meetingUrl: "https://us02web.zoom.us/w/81234567890?tk=other-token"}, {startTime: "2026-10-14T12:00:00.000Z"}])
    assert.equal(confirmWebinarRegistration(attempt, "fixture", [invite, confirmation, {...reminder, ...change} as AutoRecordCandidateInput], at), undefined, JSON.stringify(change));
});

test("a capped candidate whose start is within 30 min, or has passed, ends as registration-capped-missed and never registers", async () => {
  const tight = {perTick: 2, perSenderDomainPerDay: 10, perProviderPerDay: 10}, open = {perTick: 10, perSenderDomainPerDay: 10, perProviderPerDay: 10};
  const soon = many([nth(1), nth(2), nth(3, {startTime: "2026-10-14T10:29:00.000Z", endTime: "2026-10-14T11:30:00.000Z"})]);
  await runWebinarRegistrations({...soon.input, limits: tight});
  assert.equal(soon.calls.length, 2);
  assert.equal(Object.values(soon.state.operations).find(r => !r.registration)?.registrationReason, "registration-capped-missed");
  const later = many([nth(1), nth(2), nth(3)]);
  await runWebinarRegistrations({...later.input, limits: tight});
  const waiting = () => Object.values(later.state.operations).find(r => !r.registration)?.registrationReason;
  assert.equal(waiting(), "registration-capped");
  await runWebinarRegistrations({...later.input, now: () => "2026-10-14T10:31:00.000Z", limits: open});
  assert.equal(waiting(), "registration-capped-missed", "start within 30 min: final, even though the cap has room again");
  await runWebinarRegistrations({...later.input, now: () => "2026-10-14T10:40:00.000Z", limits: open});
  assert.equal(later.calls.length, 2, "a missed row never registers");
  assert.equal(describeRegistrationReason("registration-capped-missed"), "registration-capped-missed — not registered: daily registration limit reached");
  assert.ok(!(REGISTRATION_IN_PROGRESS_REASONS as readonly string[]).includes("registration-capped-missed"));
});

test("stops before submit do not use the provider or domain caps, but count toward 6 browser launches a day", async () => {
  const stop = {status: "action_required", reason: "phone", submissionDisposition: "not-attempted"};
  const limits = {perTick: 10, perSenderDomainPerDay: 2, perProviderPerDay: 2};
  const three = many([1, 2, 3].map(n => nth(n, {senderEmail: "host@same.example", senderDomain: "same.example"})));
  three.input.register = async (i: unknown) => {three.calls.push(i); return stop;};
  await runWebinarRegistrations({...three.input, limits});
  assert.equal(three.calls.length, 3, "not-attempted stops leave the provider and domain caps alone");
  const eight = many(Array.from({length: 8}, (_, n) => nth(n)));
  eight.input.register = async (i: unknown) => {eight.calls.push(i); return stop;};
  await runWebinarRegistrations({...eight.input, limits});
  assert.equal(eight.calls.length, 6, "6 browser launches per day in total");
  assert.equal(REGISTRATION_LIMITS.launchesPerDay, 6);
});

test("the sender-domain cap uses the registrable domain", async () => {
  assert.equal(registrableDomain("h@s1.same.example"), "same.example");
  assert.equal(registrableDomain("h@a.b.example.co.uk"), "example.co.uk");
  assert.equal(registrableDomain("h@mail.example.co.in"), "example.co.in");
  assert.equal(registrableDomain("h@news.example.com.au"), "example.com.au");
  assert.equal(registrableDomain("h@Example.ORG"), "example.org");
  assert.equal(registrableDomain("not-an-email"), undefined);
  const subs = many([1, 2, 3].map(n => nth(n, {senderEmail: `host@s${n}.same.example`, senderDomain: `s${n}.same.example`})));
  await runWebinarRegistrations({...subs.input, limits: wide});
  assert.equal(subs.calls.length, 2, "subdomains of one sender share the domain cap");
  const uk = many([1, 2, 3].map(n => nth(n, {senderEmail: `host@org${n}.co.uk`, senderDomain: `org${n}.co.uk`})));
  await runWebinarRegistrations({...uk.input, limits: wide});
  assert.equal(uk.calls.length, 3, "different organisations under co.uk are different domains");
});

test("identity stops tell the operator to fix the registration identity, then clear the row", () => {
  for (const reason of ["invalid-profile-values", "missing-required-data"])
    assert.match(describeRegistrationReason(reason)!, /fix the registration identity, then clear this row to retry$/, reason);
});

test("the per-tick browser budget and an aborted cycle stop new launches; started work is kept and retried next tick", async () => {
  const five = many(Array.from({length: 5}, (_, n) => nth(n)));
  let clock = Date.parse(NOW);
  five.input.now = () => new Date(clock).toISOString();
  five.input.register = async (i: unknown) => {five.calls.push(i); clock += 100000; return {status: "submitted", reason: "awaiting_confirmation", webinarId: "81234567890"};};
  await runWebinarRegistrations({...five.input, limits: {perTick: 10, perSenderDomainPerDay: 10, perProviderPerDay: 10}, deadline: Date.parse(NOW) + 180000});
  assert.equal(five.calls.length, 2, "launches at t+0 and t+100 s; none at t+200 s");
  assert.equal(Object.values(five.state.operations).filter(r => r.registration).length, 2);
  assert.ok(Object.values(five.state.operations).every(r => r.registration || r.registrationReason === undefined), "untouched rows retry next tick");
  const stop = new AbortController(); stop.abort();
  const aborted = many([nth(1)]);
  await runWebinarRegistrations({...aborted.input, signal: stop.signal});
  assert.equal(aborted.calls.length, 0);
});
