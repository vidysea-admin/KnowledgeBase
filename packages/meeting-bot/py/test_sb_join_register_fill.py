"""D-266 R1: fill-and-click registration on script-driven provider pages. No browser, no network: the real
sb_join_register.FILL_CLICK_JS runs in jsdom against the local fixture fixtures/registration_fill_zoom.html."""
import json
import os
import pathlib
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import sb_join_register as reg

HERE = pathlib.Path(__file__).parent
NODE = os.environ.get("LKB_NODE") or shutil.which("node")
JSDOM = HERE.parents[2] / "apps" / "web" / "node_modules" / "jsdom"
pytestmark = pytest.mark.skipif(not NODE or not JSDOM.exists(), reason="node + apps/web jsdom required for the DOM harness")
OPERATOR = {"firstName": "Fixture", "lastName": "Bot", "email": "bot@example.org"}
URL = "https://us02web.zoom.us/webinar/register/WN_fixture123"
INSTRUCTIONS = {"url": URL, "allowedHosts": ["us02web.zoom.us"], "operator": OPERATOR, "form": {"mode": "fill-and-click", "provider": "zoom"}}
NAMES = ('<label for="first">First Name*</label><input id="first" name="first_name" required>'
         '<label for="last">Last Name*</label><input id="last" name="last_name" required>')


def page(extra="", name=NAMES, org="", script=""):
    html = (HERE / "fixtures" / "registration_fill_zoom.html").read_text(encoding="utf-8")
    return html.replace("<!--NAME-->", name).replace("<!--ORG-->", org).replace("<!--EXTRA-->", extra).replace("<!--SCRIPT-->", script)


class FakeSB:
    """Stands in for SeleniumBase: one jsdom page per attempt (a local node process); sleep() advances the page's
    virtual clock, so settle waits and late setTimeout fields run instantly and deterministically."""
    def __init__(self, html, instructions=INSTRUCTIONS, page_url=None):
        self.instructions, self.actions, self.driver, self.last, self.t = instructions, [], self, None, 0.0
        self.proc = subprocess.Popen([NODE, str(HERE / "fixtures" / "registration_fill_harness.mjs")], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        self._send({"html": html, "url": page_url or instructions["url"]})

    def _send(self, message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        assert line, self.proc.stderr.read()
        return json.loads(line)

    def execute_script(self, script, instructions, action):
        assert script is reg.FILL_CLICK_JS and instructions == self.instructions
        self.actions.append(action)
        self.last = self._send({"script": script, "instructions": instructions, "action": action})
        assert not (isinstance(self.last["result"], dict) and "harnessError" in self.last["result"]), self.last
        return self.last["result"]

    def sleep(self, seconds):
        self.t += seconds
        self._send({"sleep": seconds})

    def clock(self):
        return self.t

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=30)


def attempt(html, instructions=INSTRUCTIONS, polls=2, page_url=None):
    sb = FakeSB(html, instructions, page_url)
    try:
        return reg.fill_and_click(sb, instructions, sleep=sb.sleep, polls=polls, clock=sb.clock), sb
    finally:
        sb.close()


def test_plain_name_email_form_is_filled_clicked_and_reads_the_webinar_id():
    result, sb = attempt(page())
    assert result == {"status": "submitted", "reason": "awaiting_confirmation", "webinarId": "81234567890"}
    assert sb.last["clicks"] == 1
    assert sb.last["posted"] == {"first": "Fixture", "last": "Bot", "email": "bot@example.org", "confirm": "bot@example.org", "phone": ""}


def test_single_full_name_and_optional_organisation():
    org = '<label for="org">Organization</label><input id="org" name="organization">'
    ident = dict(INSTRUCTIONS, operator=dict(OPERATOR, organization="Fixture Org"))
    result, sb = attempt(page(name='<label for="full">Name*</label><input id="full" name="name" required>', org=org), ident)
    assert result["status"] == "submitted"
    assert sb.last["posted"]["full"] == "Fixture Bot" and sb.last["posted"]["org"] == "Fixture Org"
    result, sb = attempt(page(org=org))
    assert result["status"] == "submitted" and sb.last["posted"]["org"] == "", "an optional organisation stays empty without one"


@pytest.mark.parametrize("extra,reason", [
    ('<label for="p2">Mobile Number*</label><input id="p2" name="mobile" required>', "phone"),
    ('<iframe src="https://www.google.com/recaptcha/api2/anchor?k=fixture"></iframe>', "captcha_challenge"),
    ('<div class="cf-turnstile" data-sitekey="fixture"></div>', "captcha_challenge"),
    ('<p>Registration fee: pay now to confirm your seat</p>', "payment"),
    ('<label for="cc">Card number</label><input id="cc" name="cc" autocomplete="cc-number">', "payment"),
    ('<label for="pw">Password</label><input id="pw" type="password">', "login"),
    ('<p>Please sign in to register for this webinar</p>', "login"),
    ('<label><input id="agree" type="checkbox" required> I agree to the privacy statement</label>', "required_consent"),
    ('<label><input id="pre" type="checkbox" checked> Share my details with sponsors</label>', "unconfigured_consent"),
    ('<label for="job">Job Title*</label><input id="job" name="job_title" required>', "unknown_field"),
    ('<label for="country">Country</label><select id="country" required><option>India</option></select>', "unknown_field"),
    ('<label for="q">Questions</label><textarea id="q" required></textarea>', "unknown_field"),
    ('<p>Registration is closed for this webinar.</p>', "closed"),
    ('<button type="button">Register now</button>', "submit_mismatch"),
    ('<label for="org2">Company*</label><input id="org2" name="company" required>', "field_mismatch"),
])
def test_every_stop_happens_before_any_click(extra, reason):
    result, sb = attempt(page(extra))
    assert result == {"status": "action_required", "reason": reason, "submissionDisposition": "not-attempted"}
    assert sb.last["clicks"] == 0 and sb.last["posted"] is None


def test_hidden_optional_fields_are_ignored_but_a_field_appearing_on_input_stops_before_click():
    hidden = '<div style="display:none"><label for="h">Phone*</label><input id="h" required></div>'
    assert attempt(page(hidden))[0]["status"] == "submitted"
    grow = ("<script>document.getElementById('email').addEventListener('input', () => { if (!document.getElementById('late'))"
            " document.getElementById('reg').insertAdjacentHTML('afterbegin', '<label for=\"late\">Designation*</label><input id=\"late\" required>'); });</script>")
    result, sb = attempt(page(script=grow))
    assert result["status"] == "action_required" and result["reason"] == "unknown_field"
    assert sb.last["clicks"] == 0


def test_no_success_page_is_uncertain_and_no_id_is_kept_when_absent():
    result, _ = attempt(page(script="<script>window.__noSuccess = true;</script>"))
    assert result == {"status": "uncertain", "reason": "submission_not_confirmed"}
    result, _ = attempt(page(script="<script>window.__successHtml = '<h2>You are registered</h2>';</script>"))
    assert result == {"status": "submitted", "reason": "awaiting_confirmation"}
    result, _ = attempt(page(script="<script>window.__successHtml = '<h2>You are registered</h2><p>Webinar ID: 812 3456 7890</p>"
                                    "<a href=\"https://zoom.us/j/89999999999\">x</a>';</script>"))
    assert "webinarId" not in result, "two different ids are ambiguous"


@pytest.mark.parametrize("change", [
    {"allowedHosts": ["us02web.zoom.us", "evil.example"]}, {"allowedHosts": ["evil.example"]},
    {"url": "http://us02web.zoom.us/webinar/register/WN_x"}, {"form": {"mode": "native-html", "provider": "zoom"}},
    {"form": {"mode": "fill-and-click", "provider": "webex"}}, {"operator": dict(OPERATOR, phone="1")},
    {"operator": dict(OPERATOR, email="not-an-email")},
])
def test_instructions_outside_settings_are_refused_without_touching_the_page(change):
    sb = FakeSB(page(), dict(INSTRUCTIONS, **change))
    result = reg.fill_and_click(sb, dict(INSTRUCTIONS, **change), sleep=lambda _s: None)
    sb.close()
    assert result["reason"] == "request_policy_refused" and sb.actions == []


def test_zoho_webinar_id_comes_from_the_registration_url():
    url = "https://meeting.zoho.in/meeting/register?sessionId=1234567890"
    ident = dict(INSTRUCTIONS, url=url, allowedHosts=["meeting.zoho.in"], form={"mode": "fill-and-click", "provider": "zoho"})
    result, _ = attempt(page(), ident)
    assert result == {"status": "submitted", "reason": "awaiting_confirmation", "webinarId": "1234567890"}


# ---- D-268 R1 fix cycle 1 (local fixture pages only; never a real site) ----
def stopped(result, sb, reason, clicks=0):
    assert result == {"status": "action_required", "reason": reason, "submissionDisposition": "not-attempted"}, result
    assert sb.last["clicks"] == clicks


@pytest.mark.parametrize("text", ["Registration cost: $49", "Ticket: USD 25", "This is a paid event.", "Fee: €20",
                                  "Rs. 500 registration", "Amount due: 30", "Price: 10", "Buy tickets", "Purchase a seat",
                                  "£15 per person", "₹999 only", "INR 250", "EUR 5", "GBP 7",
                                  # Chosen: fail closed. "no fee" still names a fee, so the page stops for a human.
                                  "Free webinar, no fee"])
def test_payment_wording_stops_before_any_click(text):
    stopped(*attempt(page(f"<p>{text}</p>")), "payment")


def test_a_free_webinar_page_registers():
    result, sb = attempt(page("<p>Free webinar. Seats are limited to 500 people.</p>"))
    assert result["status"] == "submitted" and sb.last["clicks"] == 1


def test_path_is_pinned_after_load_and_right_before_the_click():
    stopped(*attempt(page(), page_url="https://us02web.zoom.us/signin"), "path_refused")
    moved = "<script>document.getElementById('email').addEventListener('input', () => history.pushState({}, '', '/account/profile'));</script>"
    stopped(*attempt(page(script=moved)), "path_refused")
    result, _ = attempt(page(), dict(INSTRUCTIONS, url="https://us02web.zoom.us/profile/setting"))
    assert result["reason"] == "request_policy_refused", "the instruction URL itself must be a registration path"


def test_bare_submit_or_sign_up_counts_only_inside_the_name_and_email_form():
    register = '<button id="submit" type="button">Register</button>'
    result, sb = attempt(page().replace(register, '<button id="submit" type="button">Submit</button>'))
    assert result["status"] == "submitted" and sb.last["clicks"] == 1
    outside = page().replace(register, "").replace("</form>", '</form><button id="submit" type="button">Sign up</button>')
    stopped(*attempt(outside), "submit_mismatch")


def test_settle_wait_catches_fields_added_late_by_timers():
    at_load = ("<script>setTimeout(() => document.getElementById('reg').insertAdjacentHTML('afterbegin',"
               " '<label for=\"late\">Designation*</label><input id=\"late\" required>'), 1500);</script>")
    stopped(*attempt(page(script=at_load)), "unknown_field")
    after_fill = ("<script>document.getElementById('email').addEventListener('input', () => setTimeout(() => {"
                  " if (!document.getElementById('late')) document.getElementById('reg').insertAdjacentHTML('afterbegin',"
                  " '<label for=\"late\">Designation*</label><input id=\"late\" required>'); }, 500));</script>")
    stopped(*attempt(page(script=after_fill)), "unknown_field")
    never = "<script>let n = 0; setInterval(() => { document.getElementById('phone').name = 'phone' + (n++); }, 1000);</script>"
    stopped(*attempt(page(script=never)), "page_not_settled")


def test_foreign_frames_in_or_over_the_form_stop():
    stopped(*attempt(page('<iframe src="https://widgets.example.org/frame"></iframe>')), "unknown_frame")
    stopped(*attempt(page().replace("</form>", '</form><iframe src="https://widgets.example.org/frame"></iframe>')), "unknown_frame")
    stopped(*attempt(page('<iframe src="https://client-api.arkoselabs.com/fc/gc/?token=fixture"></iframe>')), "captcha_challenge")
    away = page().replace("</form>", '</form><iframe src="https://widgets.example.org/frame" data-rect="600,600,50,50"></iframe>')
    assert attempt(away)[0]["status"] == "submitted", "a third-party frame away from the form is not a stop"


BADGE = ('<div class="grecaptcha-badge" data-rect="900,700,256,60"><iframe title="reCAPTCHA" data-rect="900,700,256,60"'
         ' src="https://www.google.com/recaptcha/api2/anchor?k=fixture&size=invisible"></iframe></div>'
         '<div class="g-recaptcha" data-size="invisible" data-sitekey="fixture"></div>')
CHALLENGE = '<iframe title="recaptcha challenge" src="https://www.google.com/recaptcha/api2/bframe?k=fixture" data-rect="300,100,400,580"></iframe>'


def test_r1b_an_invisible_score_captcha_is_filled_and_clicked():
    result, sb = attempt(page().replace("</body>", BADGE + "</body>"))
    assert result == {"status": "submitted", "reason": "awaiting_confirmation", "webinarId": "81234567890"}
    assert sb.last["clicks"] == 1
    hidden = CHALLENGE.replace('data-rect="300,100,400,580"', 'data-rect="-10000,-10000,400,580"')
    assert attempt(page().replace("</body>", BADGE + hidden + "</body>"))[0]["status"] == "submitted", "an offscreen challenge frame is not shown"


@pytest.mark.parametrize("extra", [CHALLENGE, '<div class="h-captcha" data-sitekey="fixture"></div>',
                                   '<iframe src="https://newassets.hcaptcha.com/captcha/v1/fixture"></iframe>',
                                   '<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/fixture"></iframe>',
                                   '<div class="g-recaptcha" data-sitekey="fixture"></div>',
                                   '<p>Verify you are human to continue</p>'])
def test_r1b_a_visible_challenge_before_the_click_stops_with_no_click(extra):
    stopped(*attempt(page().replace("</body>", BADGE + extra + "</body>")), "captcha_challenge")


@pytest.mark.parametrize("after", [CHALLENGE, "<p>Captcha check failed, please try again.</p>"])
def test_r1b_a_challenge_after_the_click_stops_and_never_clicks_again(after):
    script = "<script>window.__successHtml = " + json.dumps(after) + ";</script>"
    result, sb = attempt(page(script=script).replace("</body>", BADGE + "</body>"), polls=5)
    assert result == {"status": "action_required", "reason": "captcha_challenge"}, "clicked once: never reported as not-attempted"
    assert sb.last["clicks"] == 1


def test_no_captcha_solving_code_exists():
    source = (HERE / "sb_join_register.py").read_text(encoding="utf-8").lower()
    for word in ("2captcha", "anti-captcha", "anticaptcha", "capsolver", "capmonster", "deathbycaptcha", "solve_captcha", "solvecaptcha"):
        assert word not in source, word
