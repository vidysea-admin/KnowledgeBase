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
