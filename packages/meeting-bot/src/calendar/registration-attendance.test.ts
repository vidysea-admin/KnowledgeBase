/** D-266 R1: attendance-mode auto-registration (settings identity, provider profiles, provider confirmation binding). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { reconcileWebinarSources } from "./calendar-client.js";
import { confirmWebinarRegistration, validateWebinarRegistration, prepareWebinarSourceState } from "./state/schedule-state.js";
import { reconcileWebinarRegistrationState } from "./auto-record-policy.js";
import { runWebinarRegistrations, registrationResultReason, REGISTRATION_REASONS } from "./registration-workflow.js";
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
  assert.equal(confirmWebinarRegistration(attempt, "fixture", twice, LATER), undefined, "two candidates stay awaiting confirmation");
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
