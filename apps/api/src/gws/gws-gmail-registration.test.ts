/** D-266 R1: the attendance Gmail loader keeps a provider registration invite and its confirmation as candidates (injected
 * CLI responses only; no provider request). Sample text is sanitized; addresses use example.org. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanGmailForMeetingCandidates } from "./gws-gmail.js";

const AUTH = 'mx.google.com; dkim=pass header.i=@zoom.us header.s=sg header.b=fixture; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=zoom.us';
const HOST_AUTH = "mx.google.com; dmarc=pass header.from=organizer.example.org";
const year = new Date().getUTCFullYear() + 1;
async function scan(from: string, auth: string, subject: string, body: string) {
  const [row] = await scanGmailForMeetingCandidates(100, async args => args.includes("list") ? JSON.stringify({messages: [{id: "mail1"}]}) :
    JSON.stringify({id: "mail1", threadId: "thread1", internalDate: String(Date.now() - 1000), payload: {mimeType: "text/plain",
      headers: [{name: "From", value: from}, {name: "Subject", value: subject}, {name: "Authentication-Results", value: auth}],
      body: {data: Buffer.from(body).toString("base64url")}}}), {});
  return row;
}

test("a webinar invite whose only link is a Zoom registration page is a registration-only candidate", async () => {
  const row = await scan("host@organizer.example.org", HOST_AUTH, "Career guidance webinar invitation",
    `Join our webinar on Date: 14 March ${year} Time: 5:00 PM - 6:00 PM IST\nRegister: https://us02web.zoom.us/webinar/register/WN_fixture123`);
  assert.equal(row?.registrationOnly, true); assert.equal(row?.meetingUrl, undefined);
  assert.equal(row?.registrationUrl, "https://us02web.zoom.us/webinar/register/WN_fixture123");
  assert.equal(row?.senderAuthenticated, true); assert.ok(row?.startTime);
});

test("a Zoom confirmation mail (new thread, provider sender) is a direct-join candidate, never registration-only", async () => {
  const row = await scan("Zoom <no-reply@zoom.us>", AUTH, "Career guidance webinar Confirmation",
    `Hi Fixture, thank you for registering for the webinar. Date: 14 March ${year} Time: 5:00 PM - 6:00 PM IST\n` +
    "Join from PC, Mac, iPad, or Android: https://us02web.zoom.us/w/81234567890?tk=fixture-token\n" +
    "You can cancel your registration at any time: https://us02web.zoom.us/webinar/cancel_register/fixture");
  assert.equal(row?.meetingUrl, "https://us02web.zoom.us/w/81234567890?tk=fixture-token");
  assert.equal(row?.registrationOnly, undefined); assert.equal(row?.senderAuthenticated, true);
  assert.equal(row?.senderEmail, "no-reply@zoom.us"); assert.equal(row?.threadId, "thread1"); assert.ok(row?.receivedAt);
});

/** One mail with free MIME parts, read at its own arrival; shapes copied from real mails, content synthetic. */
async function scanParts(subject: string, parts: object[], attachment?: string) {
  const [row] = await scanGmailForMeetingCandidates(100, async args => args.includes("list") ? JSON.stringify({messages: [{id: "mail1"}]}) :
    args.includes("attachments") ? JSON.stringify({data: Buffer.from(attachment ?? "").toString("base64url")}) :
    JSON.stringify({id: "mail1", internalDate: String(Date.now() - 1000), payload: {mimeType: "multipart/mixed", parts,
      headers: [{name: "From", value: "host@organizer.example.org"}, {name: "Subject", value: subject}, {name: "Authentication-Results", value: HOST_AUTH}]}}), {});
  return row;
}
const text = (mimeType: string, body: string) => ({mimeType, body: {data: Buffer.from(body).toString("base64url")}});
const TEAMS = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_fixture%40thread.v2/0?context=%7b%7d", TEAMS_SHORT = "https://teams.microsoft.com/meet/424990000000001?p=Fixture1";
const ics = (lines: string[], method = "REQUEST") => ["BEGIN:VCALENDAR", `METHOD:${method}`, "BEGIN:VTIMEZONE", "TZID:India Standard Time", "BEGIN:STANDARD",
  "DTSTART:16010101T000000", "END:STANDARD", "END:VTIMEZONE", "BEGIN:VEVENT", "UID:fixture", ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const IST = [`DTSTART;TZID=India Standard Time:${year}0317T160000`, `DTEND;TZID=India Standard Time:${year}0317T163000`];
const invitePart = {mimeType: "text/calendar", body: {attachmentId: "att1"}};

test("a register button behind a mail tracker is still a timed registration-only webinar", async () => {
  const row = await scanParts("Find the right summer programme", [text("text/html",
    `<p>Join our webinar</p><p>Sunday, 14 March ${year} | 11:00 AM – 12:00 PM IST</p><a href="https://click.example.org/mk/cl/opaque">Register Now!</a>`)]);
  assert.equal(row?.startTime, `${year}-03-14T05:30:00.000Z`); assert.equal(row?.registrationOnly, true);
  assert.equal(row?.meetingUrl, undefined); assert.equal(row?.evidenceIssue, undefined);
});

test("a Zoom reminder's India time is read; it states no end", async () => {
  for (const zone of ["India", "India Standard Time"]) {
    const row = await scanParts("Reminder: Masterclass starts in 1 day", [text("text/plain", `This is a reminder for your webinar.\nDate & Time: Mar 14, ${year} 11:00 AM ${zone}\nJoin: https://us06web.zoom.us/w/81234567890?tk=fixture`)]);
    assert.equal(row?.startTime, `${year}-03-14T05:30:00.000Z`, zone); assert.equal(row?.endTime, undefined); assert.equal(row?.evidenceIssue, undefined);
  }
});

test("a Teams invite takes its time from the invite file and its two links are one meeting", async () => {
  const row = await scanParts("Migration call", [text("text/plain", `Join: ${TEAMS_SHORT}\nSystem reference ${TEAMS}`), {mimeType: "image/png", body: {attachmentId: "logo"}}, invitePart], ics(IST));
  assert.equal(row?.meetingUrl, TEAMS); assert.equal(row?.startTime, `${year}-03-17T10:30:00.000Z`); assert.equal(row?.endTime, `${year}-03-17T11:00:00.000Z`);
  assert.equal(row?.evidenceIssue, undefined); assert.equal(row?.senderAuthenticated, true);
});

test("a cancelled, repeating, zoneless or disputed invite file never yields a schedulable time; an answer is no invite", async () => {
  const body = text("text/plain", `Join ${TEAMS}`);
  const cancelled = await scanParts("Cancelled: call", [body, invitePart], ics(IST, "CANCEL"));
  assert.equal(cancelled?.evidenceIssue, "unresolved-body"); assert.equal(cancelled?.startTime, `${year}-03-17T10:30:00.000Z`, "kept so that it blocks the original invite");
  for (const lines of [[...IST, "RRULE:FREQ=WEEKLY"], [`DTSTART:${year}0317T160000`], [`DTSTART;TZID=Nowhere:${year}0317T160000`], [`DTSTART;VALUE=DATE:${year}0317`]]) {
    const row = await scanParts("Call", [body, invitePart], ics(lines)); assert.equal(row?.evidenceIssue, "unresolved-body", lines.join()); assert.equal(row?.startTime, undefined);
  }
  const disputed = await scanParts("Call", [text("text/plain", `Date: 18 March ${year} Time: 5:00 PM IST ${TEAMS}`), invitePart], ics(IST));
  assert.equal(disputed?.evidenceIssue, "unresolved-body"); assert.equal(disputed?.startTime, undefined);
  const unread = await scanParts("Call", [text("text/plain", `Date: 17 March ${year} Time: 5:00 PM CST ${TEAMS}`), invitePart], ics(IST));
  assert.equal(unread?.evidenceIssue, "unresolved-body", "a stated time we cannot read is not agreement"); assert.equal(unread?.startTime, undefined);
  assert.equal(await scanParts("Accepted: call", [body, invitePart], ics(IST, "REPLY")), undefined);
});

test("without an invite file, a /meet/ link and a thread link may be two meetings: neither is chosen", async () => {
  const row = await scanParts("Webinar invitation", [text("text/plain", `Join today ${TEAMS_SHORT} and next week ${TEAMS} Date: 14 March ${year} Time: 5:00 PM IST`)]);
  assert.equal(row?.meetingUrl, undefined); assert.equal(row?.meetingLinkIssue, "ambiguous");
});

test("one unreadable mail costs only itself, while a provider failure still fails the scan", async () => {
  const run = (attachmentFails: boolean) => async (args: string[]) => {
    const id = JSON.parse(args[args.indexOf("--params") + 1]!).id;
    if (args.includes("list")) return JSON.stringify({messages: [{id: "bad"}, {id: "good"}]});
    if (args.includes("attachments")) { if (attachmentFails) throw new Error("network"); return JSON.stringify({data: "%%%"}); }
    return JSON.stringify({id, payload: {mimeType: "multipart/mixed", parts: [id === "bad" ? {mimeType: "text/plain", body: {attachmentId: "a"}} :
      text("text/plain", `Webinar invitation Date: 14 March ${year} Time: 5:00 PM IST https://meet.google.com/abc-defg-hij`)], headers: [{name: "From", value: "host@example.org"}, {name: "Subject", value: "Hello"}]}});
  };
  let summary: any;
  const rows = await scanGmailForMeetingCandidates(100, run(false), {onSummary: value => {summary = value;}});
  assert.deepEqual(rows.map(row => row.messageId), ["good"]); assert.equal(summary.incompleteMessages, 1); assert.equal(summary.complete, true);
  await assert.rejects(scanGmailForMeetingCandidates(100, run(true), {}), /unavailable/);
});
