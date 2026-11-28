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
    """Stands in for SeleniumBase: every execute_script replays the actions so far on a fresh jsdom page."""
    def __init__(self, html, instructions=INSTRUCTIONS):
        self.html, self.instructions, self.actions, self.driver, self.last = html, instructions, [], self, None

    def execute_script(self, script, instructions, action):
        assert script is reg.FILL_CLICK_JS and instructions == self.instructions
        self.actions.append(action)
        payload = {"script": script, "instructions": instructions, "actions": self.actions, "html": self.html}
        done = subprocess.run([NODE, str(HERE / "fixtures" / "registration_fill_harness.mjs")], input=json.dumps(payload),
                              capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        self.last = json.loads(done.stdout)
        return self.last["results"][-1]


def attempt(html, instructions=INSTRUCTIONS, polls=2):
    sb = FakeSB(html, instructions)
    return reg.fill_and_click(sb, instructions, sleep=lambda _s: None, polls=polls), sb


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
    ('<iframe src="https://www.google.com/recaptcha/api2/anchor?k=fixture"></iframe>', "captcha"),
    ('<div class="cf-turnstile" data-sitekey="fixture"></div>', "captcha"),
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
    assert result["reason"] == "request_policy_refused" and sb.actions == []


def test_zoho_webinar_id_comes_from_the_registration_url():
    url = "https://meeting.zoho.in/meeting/register?sessionId=1234567890"
    ident = dict(INSTRUCTIONS, url=url, allowedHosts=["meeting.zoho.in"], form={"mode": "fill-and-click", "provider": "zoho"})
    result, _ = attempt(page(), ident)
    assert result == {"status": "submitted", "reason": "awaiting_confirmation", "webinarId": "1234567890"}
