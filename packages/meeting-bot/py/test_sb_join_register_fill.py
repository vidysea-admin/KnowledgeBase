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
                                  "£15 per person", "₹999 only", "INR 250", "EUR 5", "GBP 7"])
def test_payment_wording_stops_before_any_click(text):
    # D-271: amounts and payment phrases stop anywhere on the page, so these sit OUTSIDE the registration form.
    # ("Free webinar, no fee" moved to test_d271_bare_fee_words_outside_the_form_register: it now registers.)
    stopped(*attempt(outside(text)), "payment")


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
    stopped(*attempt(away), "unknown_frame")  # D-268 cycle 2: any shown foreign frame anywhere on the page stops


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


# ---- D-268 R1 fix cycle 2 (local fixture pages only; never a real site) ----
PAY_PHRASES = [
    # review r1c
    "Cost: 50 dollars", "USD500", "CAD 20", "Tuition: 5000 rupees", "Pay 20 euros", "pr​ice 10 dollars",
    "Registration costs fifty dollars", "Admission: A$ 50",
    "Please pay via UPI to 98xx", "Early bird 20 bucks", "CHF 100", "Fee: 30",
    # review r1d
    "usd99", "USD99.00", "INR500", "INR 500", "Rs500 per seat", "rs.500", "100usd", "99 dollars", "five hundred rupees", "US$5",
    "20 euro", "rupees 500", "cost: 49", "Pay with PayPal", "Rp 5000", "AUD 10", "registration ($10)", "¥1000",
    "Contribution: 25", "Charged at checkout", "Payment on arrival", "500 yen",
    # NFKC: full-width letters and digits, a soft hyphen inside a word
    "ＵＳＤ９９", "tu­ition 100",
]
# D-271: bare fee words (no amount, no payment phrase) stop only inside the registration form.
FORM_ONLY_PHRASES = ["Fees apply", "Donation required: please contribute", "This session is chargeable", "Free for members, others pay",
                     "Payable at the venue", "no cost to attend", "Free webinar, no fee"]


def outside(text):
    return page().replace("</form>", f"</form><p>{text}</p>")


@pytest.mark.parametrize("text", PAY_PHRASES)
def test_cycle2_payment_wording_in_any_form_stops_before_any_click(text):
    # D-271: every review phrase with an amount or a payment phrase stops even OUTSIDE the registration form.
    stopped(*attempt(outside(text)), "payment")


@pytest.mark.parametrize("extra", ['<img alt="Registration fee $50" src="x.png">', '<span aria-label="Price: fifty dollars"></span>',
                                   '<span title="USD 20 per seat">i</span>'])
def test_cycle2_payment_wording_in_alt_aria_label_or_title_stops(extra):
    stopped(*attempt(page().replace("</form>", "</form>" + extra)), "payment")


@pytest.mark.parametrize("text", FORM_ONLY_PHRASES)
def test_d271_bare_fee_words_inside_the_form_stop(text):
    stopped(*attempt(page(f"<p>{text}</p>")), "payment")


@pytest.mark.parametrize("extra", ['<label for="tt">Ticket type</label><input id="tt" name="ticket_type">',
                                   '<span title="Tuition details">i</span>', '<img alt="Donation" src="d.png">'])
def test_d271_fee_words_in_form_labels_and_attributes_stop(extra):
    stopped(*attempt(page(extra)), "payment")


@pytest.mark.parametrize("html", [
    page().replace("</form>", "</form><p>Learn about tuition fees and scholarships at top colleges</p>"),
    page().replace('<main id="page">', '<header><h2>Cost of studying abroad explained</h2></header><main id="page">'),
    page().replace("</form>", '</form><img alt="Tuition and fees guide" src="g.png">'),
] + [outside(text) for text in FORM_ONLY_PHRASES])
def test_d271_bare_fee_words_outside_the_form_register(html):
    result, sb = attempt(html)
    assert result["status"] == "submitted" and sb.last["clicks"] == 1, result


def test_d271_an_amount_in_the_description_still_stops_by_design():
    stopped(*attempt(outside("Tuition: $50,000 per year")), "payment")
    stopped(*attempt(outside("Typical fees are around 20 lakh for two years")), "payment")


def test_cycle2_payment_wording_appearing_after_fill_stops_before_the_click():
    late = ("<script>document.getElementById('email').addEventListener('input', () => {"
            " document.getElementById('page').insertAdjacentHTML('beforeend', '<p>Fee: $50</p>'); });</script>")
    stopped(*attempt(page(script=late)), "payment")


@pytest.mark.parametrize("extra,reason", [
    ('<label for="job">Job title (required)</label><input id="job" name="job_title">', "unknown_field"),
    ('<label for="job">* Job title</label><input id="job" name="job_title">', "unknown_field"),
    ('<label for="job">Job title</label><span>*</span><input id="job" name="job_title">', "unknown_field"),
    ('<input id="job" placeholder="Job title *">', "unknown_field"),
    ('<div role="combobox" aria-required="true">Country</div>', "unknown_field"),
    ('<div role="textbox" aria-required="true"></div>', "unknown_field"),
    ('<div contenteditable="true">Job</div>', "unknown_field"),
    ('<div role="checkbox" aria-required="true" aria-checked="false" tabindex="0">I agree to terms</div>', "required_consent"),
    ('<label><input id="agree" type="checkbox" required style="display:none"><span>I agree to share my data</span></label>', "required_consent"),
    ('<label><input id="agree" type="checkbox" required style="opacity:0"> I agree</label>', "required_consent"),
    ('<label><input id="pre" type="checkbox" checked style="display:none"><span>Share my details with sponsors</span></label>', "unconfigured_consent"),
])
def test_cycle2_more_required_markers_and_hidden_consent_boxes_stop(extra, reason):
    stopped(*attempt(page(extra)), reason)


@pytest.mark.parametrize("widget", [
    '<iframe src="https://www.google.com/recaptcha/api2/anchor?k=fixture&size=normal" data-rect="0,3000,300,80"></iframe>',
    '<div class="g-recaptcha" data-sitekey="fixture" data-rect="0,3000,300,80"></div>',
    '<div class="h-captcha" data-sitekey="fixture" data-rect="100,3000,300,80"></div>',
    '<iframe src="https://assets.hcaptcha.com/fixture" data-rect="0,3000,300,80"></iframe>',
])
def test_cycle2_a_visible_captcha_below_the_fold_stops_before_the_click(widget):
    stopped(*attempt(page().replace("</main>", widget + "</main>")), "captcha_challenge")


def test_cycle2_any_shown_foreign_frame_anywhere_stops_unless_it_is_the_invisible_badge():
    far = page().replace("</form>", '</form><iframe src="https://js.stripe.com/v3/fixture.html" data-rect="0,900,300,80"></iframe>')
    stopped(*attempt(far), "unknown_frame")
    late = ("<script>document.getElementById('email').addEventListener('input', () => { if (!document.querySelector('iframe'))"
            " document.getElementById('page').insertAdjacentHTML('beforeend', '<iframe src=\"https://pay.example.org/x\"></iframe>'); });</script>")
    stopped(*attempt(page(script=late)), "unknown_frame")
    hidden = page().replace("</main>", '<iframe src="https://widgets.example.org/frame" style="display:none"></iframe></main>')
    assert attempt(hidden)[0]["status"] == "submitted", "a frame that is not shown is not a stop"
    own = page().replace("</main>", '<iframe src="https://us02web.zoom.us/static/frame"></iframe></main>')
    assert attempt(own)[0]["status"] == "submitted", "a same-host frame outside the form is not foreign"
    assert attempt(page().replace("</body>", BADGE + "</body>"))[0]["status"] == "submitted", "the invisible badge is allowed"


# ---- D-271 fix cycle 1: both review probe sets (scratchpad d271a probe_a..d, d271b p.js), local fixtures only ----
def outside_html(html):
    return page().replace("</form>", "</form>" + html)


# Paid pages: stop with 0 clicks even OUTSIDE the registration form.
D271_STOP_OUTSIDE = [
    "<p>Pay 499 to join</p>", "<p>Entry 49/-</p>", "<p>Book your seat for 499</p>", "<p>Seat 1.5k</p>", "<p>Enrollment: 499 only</p>",
    "<p>Rs. 1,000</p>", "<p>₹ 499/-</p>", "<p>FREE* (*₹99 processing)</p>", "<div>$</div><div>49</div>", "<span>$</span><span>49</span>",
    "<p>49<br>USD</p>", "<input type=text value='$49' readonly>", "<div data-price='499'>Seat</div>",
    "<button type=button>Register &amp; Pay</button>", "<p>This is a paid webinar</p>", "<p>Premium paid webinar for members</p>",
    "<p>Not free: members only</p>", "<p>Free for 7 days, then billed monthly</p>", "<p>Plan: nine nine nine rupees</p>", "<p>Rp 50.000</p>",
    "<p>৳500</p>", "<p>₦500</p>", "<p>₨ 500</p>", "<p>₫500</p>", "<p>500 kr</p>", "<p>＄４９</p>",
    "<p>Processing fee applies</p>", "<p>Convenience fee extra</p>", "<p>Apple Pay accepted</p>", "<p>Powered by Razorpay</p>",
    "<p>Secured by Stripe</p>", "<p>GPay / PhonePe accepted</p>", "<p>Paytm and Google Pay</p>", "<p>Bank transfer details: acct 1234</p>",
    "<p>Invoice will be sent</p>", "<p>Monthly subscription</p>", "<p>A paid masterclass</p>", "<p>Then pay on arrival</p>",
    "<p>Tuition fee applies, pay at door</p>", "<p>Order total 5</p>", "<p>Only 9.99</p>", "<p>Fee: 2000</p>",
    "<table><tr><th>Ticket</th><th>Price</th></tr><tr><td>Standard</td><td>499</td></tr></table>",
    "<select><option>VIP $99</option></select>", "<p>Pay 20 percent</p>", "<p>fee: 500</p>", "<p>tuition fees are 12,000 per year</p>",
    # ("Scholarships worth up to $50,000 available" moved to D271D_REGISTER: D-271 fix cycle 2 masks informational amounts.)
]


@pytest.mark.parametrize("html", D271_STOP_OUTSIDE)
def test_d271c_paid_pages_stop_outside_the_form(html):
    stopped(*attempt(outside_html(html)), "payment")


# Inside the registration form: in-form words and controls stop with 0 clicks.
D271_STOP_IN_FORM = [
    '<label for=s>Choose</label><select id=s><option>Standard</option><option>VIP $99</option></select>',
    '<label><input type=radio name=t> Standard</label><label><input type=radio name=t> VIP</label><p>Ticket</p>',
    "<p>Admission: general</p>", "<p>Premium membership required</p>", "<p>Subscribe for monthly plan</p>", "<p>Upgrade to VIP seat</p>",
    "<p>Ticket</p>", "<input type=radio name=t><p>Ticket</p>", "<span>Standard</span><p>Ticket</p>", "<p>Standard</p><p>Ticket</p>",
    "<p>Ticket</p><p>Standard</p>", '<label for=s>Ticket type</label><select id=s><option>Standard</option><option>VIP</option></select>',
    "<label><input type=radio name=t> Ticket Standard</label>", "<p>Total due 99</p>", "<p>Order total</p>",
    "<fieldset><legend>Billing</legend></fieldset>", "<p>Enrolment closes soon</p>", "<p>Invoice to your company</p>",
    "<button type=button>Buy</button>", "<button type=button>Proceed to checkout</button>",
]


@pytest.mark.parametrize("extra", D271_STOP_IN_FORM)
def test_d271c_in_form_payment_signals_stop(extra):
    stopped(*attempt(page(extra)), "payment")


def _no_form(html):
    return html.replace("<form", "<div").replace("</form>", "</div>").replace('onsubmit="return false"', "")


@pytest.mark.parametrize("html", [
    page().replace("</main>", "<form><label for=c>Card</label><input id=c name=cardnum></form></main>"),
    page().replace("</main>", "<form><input name=upi_id></form></main>"),
    page().replace("</main>", "<form><input id=amount></form></main>"),
    page().replace("</main>", "<form><label for=c>Card</label><input id=c name=cardnum><p>Order total 5</p></form></main>"),
    page().replace("<main", "<form id=pay><p>Total due: 99</p><input name=q></form><main"),
    _no_form(page("<p>Fees apply</p>")),
    _no_form(page()).replace("</main>", "<p>Tuition fee applies, pay at door</p></main>"),
])
def test_d271c_second_payment_form_and_formless_pages_stop(html):
    stopped(*attempt(html), "payment")


# Free pages: register (one click).
D271_REGISTER_OUTSIDE = [
    "Dec 12, 2026 07:00 PM India", "Topics: tuition fees, scholarships, cost of living in Canada",
    "Session 2 of 4: fee waiver deadline 15 March", "fee waiver deadline 15 March", "Class of 2027 tuition", "Top 10 universities and tuition",
    "Study in Canada 2027: tuition and costs, Dec 12, 2026", "Cost of living in Canada 12 Dec 2026", "Join us on 12 December to learn about tuition",
    "Agenda: 1. Intro 2. Scholarships 3. Tuition fees 4. Q&amp;A", "Free ticket", "Free webinar. Tickets are limited to 500 seats",
    "Learn about the cost of studying in the UK. 7:00 PM IST", "Free webinar, no fee", "no cost to attend, 100 seats",
    "Registration is free. Hosted by Dr. Rao, 15 years experience; tuition planning", "contribute 5 minutes", "Zoom privacy statement. Costs ... 2026",
    "Registration fee applies", "Then pay attention to deadlines",
    "The registration fee applies to all attendees of the session on the 12th... " + "x" * 50 + " 5",
    "Join 1,000 students from 25 countries; tuition guidance",
]
# Deliberately left registering (no money-shaped number, no payment phrase, nothing the guard can see):
D271_REGISTER_KNOWN = [
    outside_html("<table><tr><td>Standard</td><td>499</td></tr></table>"),  # bare number, table has no pay word
    outside_html("<p class=x>Join today</p><style>.x::after{content:' $49'}</style>"),  # CSS-generated text is not page text
    outside_html("<img src=price499.png>"),  # a file name is not text
    outside_html("<select><option>Standard 499</option></select>"),  # bare number, no pay word
    page('<label for=s>Choose</label><select id=s><option>Standard</option><option>VIP</option></select>'),  # no price anywhere
    page('<label><input type=radio name=t> Standard</label><label><input type=radio name=t> VIP</label>'),  # no price anywhere
    page('<label for=s>Choose</label><select id=s><option>Ticket Standard</option></select>'),  # option text is not scanned in-form (D-271 E)
    page().replace(">Register</button>", ">Register</button><button type=button>Proceed</button>"),  # "Proceed" alone is not payment
    outside_html("<p>Four ninety nine only</p>"),  # number words without a currency
    outside_html("<p style='display:none'>$49</p>"),  # hidden text; the re-check before the click catches it if it appears
    page().replace('<main id="page">', '<aside>Tickets: Standard / VIP</aside><main id="page">'),  # bare word outside the form
    page('<div class="privacy-terms">Fees and charges per our terms</div>'),  # privacy/terms block inside the form is not scanned
    _no_form(page()).replace("</main>", "<p>x</p></main>"),
]


@pytest.mark.parametrize("html", [outside(text) for text in D271_REGISTER_OUTSIDE] + D271_REGISTER_KNOWN)
def test_d271c_free_pages_register(html):
    result, sb = attempt(html)
    assert result["status"] == "submitted" and sb.last["clicks"] == 1, result


# ---- D-271 fix cycle 2: date-only year stripping, more payment phrases, informational amounts (scratchpad d271c/p.js) ----
D271D_STOP = [
    # 1. a 19xx/20xx next to a pay word is a price, not a year
    "Fee is 2000", "Fee of 2000", "Fee — 2027", "Fee – 2000", "Price: only 2000", "Registration: 1999", "Tickets: 2000",
    "Contribution of 2000 per head", "fee (2000)", "Join for 1999 only", "Early bird 1999", "Admission 1999", "Pay 1999",
    "Only 1999 for first 100", "Course fee for 2026 batch 2000", "Total 2027", "Fees<br>2000", "Pay 2000 later",
    # 2. payment phrases anywhere
    "Pay what you want", "Pay what u can", "pay what you wish", "Pay-what-you-can pricing", "Charges apply", "Charge applicable",
    "Sponsor a seat", "Sponsor a ticket for a friend", "Sponsor a student", "Registration charges apply",
    # 3. an amount near a pay word or payment phrase is still money
    "Tuition: $50,000 per year", "Fee waiver worth $100 — pay $49", "Scholarship test fee ₹500",
]


@pytest.mark.parametrize("text", D271D_STOP)
def test_d271d_prices_and_payment_phrases_stop(text):
    stopped(*attempt(outside(text)), "payment")


D271D_REGISTER = [
    # 1. years in a date context
    "Ivy League admissions 2027", "Batch of 2028", "Fall 2027 intake deadline 15 Jan 2027", "Class of 2027 tuition",
    "Free webinar 12 December 2026 at 7 PM IST",
    # 3. informational amounts with no pay word or payment phrase within 40 characters
    "Average salary after MBA: $120,000", "Scholarships worth up to $50,000", "Scholarships worth up to $50,000 available",
    "Median package of 25 LPA", "$2M raised", "scholarships of up to ₹5 lakh",
]


@pytest.mark.parametrize("text", D271D_REGISTER)
def test_d271d_dates_and_informational_amounts_register(text):
    result, sb = attempt(outside(text))
    assert result["status"] == "submitted" and sb.last["clicks"] == 1, result
