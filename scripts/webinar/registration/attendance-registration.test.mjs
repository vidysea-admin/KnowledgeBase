// D-266 R1: attendance-mode auto-registration through the real runPipelineTick (fake Calendar/Gmail transport, fake browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {ATTENDANCE_ACCOUNT, mailSessionKey} from '../calendar-attendance-policy.mjs';
import {configureCalendarAttendance} from '../calendar-attendance-source.mjs';
import {runPipelineTick} from '../run-pipeline.mjs';
import {attendanceRegistration} from '../run-pipeline-deps.mjs';
const {listUpcomingGwsMeetings} = await import('../../../apps/api/src/gws/gws-calendar.ts');
const {createAttendanceRegistrationConfig} = await import('../../../packages/meeting-bot/src/calendar/registration-settings.ts');

const NOW = new Date().toISOString(), START = new Date(Date.parse(NOW) + 60000).toISOString(), END = new Date(Date.parse(NOW) + 3600000).toISOString();
const ZOOM = 'https://us02web.zoom.us/webinar/register/WN_fixture123', PERSONAL = 'https://us02web.zoom.us/w/81234567890?tk=fixture-token';
const IDENTITY = JSON.stringify({firstName: 'Fixture', lastName: 'Bot', email: 'bot@example.org'});
const invite = {messageId: 'invite', threadId: 'thread', subject: 'Career guidance webinar', senderEmail: 'host@organizer.example',
  senderDomain: 'organizer.example', senderAuthenticated: true, receivedAt: new Date(Date.parse(NOW) - 3600000).toISOString(),
  registrationUrl: ZOOM, registrationOnly: true, meetingLinkIssue: 'registration-only', startTime: START, endTime: END, kind: 'upcoming'};
const confirmation = {messageId: 'zoom-confirmation', threadId: 'zoom-thread', subject: 'Career guidance webinar Confirmation', senderEmail: 'no-reply@zoom.us',
  senderDomain: 'zoom.us', senderAuthenticated: true, receivedAt: NOW, meetingUrl: PERSONAL, startTime: START, endTime: END, kind: 'upcoming'};

async function fixture(body, env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lkb-attendance-registration-')), stateDir = join(root, 'data/webinar-release');
  const calls = [], registrations = [], mails = {rows: [invite]}, rules = {mode: 'all', deny: false, checks: 0};
  const run = async args => {
    if (args[0] === 'gmail') return JSON.stringify({emailAddress: ATTENDANCE_ACCOUNT});
    if (args[1] === 'calendars') return JSON.stringify({kind: 'calendar#calendar', id: ATTENDANCE_ACCOUNT});
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    return JSON.stringify({kind: 'calendar#events', items: [], ...(params.singleEvents === false ? {nextSyncToken: 'fixture-sync'} : {})});
  };
  mkdirSync(stateDir, {recursive: true}); writeFileSync(join(root, 'sample.webm'), 'ISOLATED UNIT TEST DOUBLE; NOT LIVE PROOF');
  writeFileSync(join(stateDir, 'live-proof.json'), JSON.stringify({status: 'passed', backend: 'tab', platform: process.platform, audio: true, video: true,
    sessionId: 'sample', verifiedAt: NOW, recording: 'sample.webm'}));
  const original = {root, stateDir, env: {LKB_TENANT_ID: 'fixture', MONGO_WORK_DB: 'lkb_work_sample', ...env}, now: () => NOW,
    validateTenant: async () => {}, log: () => {}, loadCandidates: async () => [], notifyOperation: async () => 'sent',
    launch: async (args) => { calls.push(args); throw new Error('Controlled downstream failure; no real browser or media'); },
    registerWebinar: async input => { registrations.push(input); return {status: 'submitted', reason: 'awaiting_confirmation', webinarId: '81234567890'}; },
    attendanceRegistrationConfig: createAttendanceRegistrationConfig({identity: IDENTITY, runtime: () => ({python: resolve(root, 'python'), profileDir: resolve(root, 'profile')})}),
    applyJoinRules: async (selection, {selectWithRules} = {}) => {
      rules.checks++;
      const chosen = selectWithRules ? selectWithRules({document: {stored: {ruleSet: {version: 1, ownDomains: [], rules: [], ...(rules.mode ? {attendanceMode: rules.mode} : {})}}}}) : selection;
      return rules.deny ? {toSchedule: [], skipped: chosen.toSchedule.map(row => ({...row, reason: 'rule-denied'}))} : chosen;
    }};
  try {
    const deps = await configureCalendarAttendance(original, ATTENDANCE_ACCOUNT, {transport: {runGws: run, listUpcomingGwsMeetings},
      gmail: {scanGmailForMeetingCandidates: async () => mails.rows},
      probe: async () => ({streams: [{codec_type: 'audio', channels: 2}, {codec_type: 'video', width: 100, height: 100}], format: {duration: '1'}})});
    await body({deps, calls, registrations, mails, rules, state: () => JSON.parse(readFileSync(join(stateDir, 'operations.json'), 'utf8'))});
  } finally { rmSync(root, {recursive: true, force: true}); }
}
const registrationRow = state => Object.values(state.operations).find(row => row.registration) ??
  Object.values(state.operations).find(row => row.title === invite.subject && !row.attempts);

test('flag off (default): attendance mode never registers and writes no registration state', () => fixture(async f => {
  assert.equal(attendanceRegistration(f.deps), undefined);
  for (const value of ['0', 'true', ' 1']) assert.equal(attendanceRegistration({...f.deps, env: {...f.deps.env, LKB_ATTENDANCE_REGISTRATION: value}}), undefined, value);
  assert.equal(attendanceRegistration({env: {LKB_ATTENDANCE_REGISTRATION: '1'}}), undefined, 'never outside attendance mode');
  await runPipelineTick(f.deps, true);
  assert.equal(f.registrations.length, 0); assert.equal(f.calls.length, 0);
  const row = registrationRow(f.state());
  assert.equal(row.status, 'action_required'); assert.equal(row.registration, undefined); assert.equal(row.registrationReason, undefined);
}));

test('flag on: registers with the bot identity, then joins the personal link from the provider confirmation', () => fixture(async f => {
  await runPipelineTick(f.deps, true);
  assert.equal(f.registrations.length, 1);
  assert.deepEqual(f.registrations[0], {url: ZOOM, allowedHosts: ['us02web.zoom.us'], operator: JSON.parse(IDENTITY), form: {mode: 'fill-and-click', provider: 'zoom'}});
  let row = registrationRow(f.state());
  assert.equal(row.registration.phase, 'awaiting-confirmation'); assert.equal(row.registration.webinarId, '81234567890'); assert.equal(f.calls.length, 0);
  assert.ok(!JSON.stringify(f.state()).includes('bot@example.org'), 'the bot identity is never stored in operation state');
  f.mails.rows = [invite, confirmation];
  await runPipelineTick(f.deps, true);
  row = registrationRow(f.state());
  assert.equal(row.registration.phase, 'confirmed'); assert.equal(row.registration.confirmationMessageId, 'zoom-confirmation');
  assert.equal(f.registrations.length, 1, 'never registers twice');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], 'record'); assert.equal(f.calls[0][1], PERSONAL);
  // The registration-only invite (no link) and the bound confirmation never act as a cancelling barrier for the capture.
  const pending = {...invite, id: invite.messageId, status: 'pending'}, resolved = {...pending, meetingUrl: PERSONAL, registrationOnly: false};
  assert.equal(f.deps.calendarAttendance.activeStopReason(mailSessionKey(PERSONAL, START), {calendarEvents: [],
    candidates: [resolved, pending, {...confirmation, id: confirmation.messageId, status: 'pending'}]}), undefined);
}, {LKB_ATTENDANCE_REGISTRATION: '1'}));

test('flag on: deny rules or a mode other than all stop registration before any browser', async () => {
  for (const change of [{deny: true}, {mode: 'rules'}, {mode: undefined}]) await fixture(async f => {
    Object.assign(f.rules, change);
    await runPipelineTick(f.deps, true);
    assert.equal(f.registrations.length, 0, JSON.stringify(change));
    const row = registrationRow(f.state());
    assert.equal(row.registrationReason, 'scope-denied'); assert.equal(row.registration, undefined);
  }, {LKB_ATTENDANCE_REGISTRATION: '1'});
});

test('D-268: a forward with the same registration page (other message, other thread) registers once, across ticks', () => fixture(async f => {
  const forward = {...invite, messageId: 'forward', threadId: 'forward-thread', registrationUrl: `${ZOOM}?utm_source=forward`};
  f.mails.rows = [invite, forward];
  await runPipelineTick(f.deps, true); await runPipelineTick(f.deps, true);
  assert.equal(f.registrations.length, 1);
  const rows = Object.values(f.state().operations).filter(row => row.reason === 'needs-registration');
  assert.equal(rows.filter(row => row.registration).length, 1);
  assert.ok(rows.filter(row => !row.registration).every(row => row.registrationReason === 'registration-in-progress'), JSON.stringify(rows.map(r => r.registrationReason)));
}, {LKB_ATTENDANCE_REGISTRATION: '1'}));
