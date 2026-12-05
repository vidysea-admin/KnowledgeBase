"""sb_join: the registration submit script and register_form guard chain (moved verbatim from sb_join.py)."""


# ISS-373/ISS-374: validation, snapshot and submission run in ONE synchronous script (no
# event can interleave), the body is built from the validated snapshot (no FormData, no
# form.submit(): neither 'formdata' nor 'submit' listeners run), and the POST is sent with
# redirect:'error' so a 3xx can never forward the operator values to a second host.
REGISTRATION_JS = r"""
const i = arguments[0], action = arguments[1], done = arguments[arguments.length - 1];
const blocked = reason => ({status:'action_required', reason});
const port = url => url.port || (url.protocol === 'https:' ? '443' : '80');
const valueOf = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
const gather = () => {
  const expected = new URL(i.url), current = new URL(location.href);
  if (!i.allowedHosts.includes(current.hostname) || current.protocol !== expected.protocol
    || port(current) !== port(expected)) return blocked('redirect_host');
  if (document.querySelector('input[type=password],iframe[src*="captcha"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],[data-sitekey],input[autocomplete^="cc-"]')) return blocked('challenge_payment_login');
  const text = document.body.innerText.toLowerCase();
  if (/captcha|payment required|credit card|sign in to register|log in to register/.test(text)) return blocked('challenge_payment_login');
  const forms = document.querySelectorAll(i.form.formSelector);
  if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return blocked('form_mismatch');
  const form = forms[0], mapped = [];
  for (const [key, selector] of Object.entries(i.form.fields)) {
    const controls = form.querySelectorAll(selector);
    if (controls.length !== 1 || !(controls[0] instanceof HTMLInputElement)
      || !['text','email','tel'].includes(controls[0].type) || controls[0].disabled
      || controls[0].readOnly || !controls[0].getClientRects().length) return blocked('field_mismatch');
    mapped.push(controls[0]);
  }
  const controlsNow = Array.from(form.elements);
  for (const control of controlsNow) {
    if (control.type === 'checkbox' && control.required) return blocked('required_consent');
    if (['checkbox','radio'].includes(control.type) && control.checked && !control.disabled) return blocked('unconfigured_consent');
    if (control.required && !mapped.includes(control)) return blocked('unknown_required');
  }
  const submits = form.querySelectorAll(i.form.submitSelector);
  if (submits.length !== 1 || submits[0].type !== 'submit' || submits[0].disabled) return blocked('submit_mismatch');
  const submit = submits[0], target = new URL(submit.getAttribute('formaction') || form.action, location.href);
  const method = (submit.getAttribute('formmethod') || form.method).toLowerCase();
  const encoding = (submit.getAttribute('formenctype') || form.enctype).toLowerCase();
  if (!i.allowedHosts.includes(target.hostname) || target.protocol !== expected.protocol
    || port(target) !== port(expected)
    || target.username || target.password || (submit.formTarget || form.target)) return blocked('redirect_host');
  if (method !== 'post' || encoding !== 'application/x-www-form-urlencoded') return blocked('unsupported_form');
  const entries = [];
  for (const control of controlsNow) {
    if (control === submit) { if (control.name) entries.push([control.name, control.value]); continue; }
    if (control.disabled || ['FIELDSET','OUTPUT','OBJECT'].includes(control.tagName)) continue;
    if (control.tagName === 'BUTTON' || (control.tagName === 'INPUT' && ['submit','button','reset','image'].includes(control.type))) continue;
    if (['checkbox','radio'].includes(control.type)) continue;
    if (!(control instanceof HTMLInputElement) || !['text','email','tel','hidden'].includes(control.type)) return blocked('unsupported_form');
    if (control.name) entries.push([control.name, valueOf.get.call(control)]);
  }
  for (const [key, selector] of Object.entries(i.form.fields)) {
    const element = form.querySelector(selector);
    if (!element.name) return blocked('field_mismatch');
  }
  return {form, target, entries, mapped};
};
const first = gather();
if (!first.form) { done(first); return; }
if (action === 'inspect') { done({status:'ready',reason:'ready'}); return; }
for (const [key, selector] of Object.entries(i.form.fields)) {
  valueOf.set.call(first.form.querySelector(selector), i.operator[key]);
}
const before = gather();
if (!before.form) { done(before); return; }
if (!before.form.checkValidity()) { done(blocked('invalid_values')); return; }
const final = gather();
if (!final.form) { done(final); return; }
const body = new URLSearchParams(final.entries).toString();
const values = {};
for (const [key, selector] of Object.entries(i.form.fields)) values[key] = valueOf.get.call(final.form.querySelector(selector));
if (final.form !== first.form || final.target.href !== before.target.href
  || body !== new URLSearchParams(before.entries).toString()) { done(blocked('changed_after_validation')); return; }
fetch(final.target.href, {method:'POST', body, headers:{'Content-Type':'application/x-www-form-urlencoded'},
  redirect:i.redirectMode === 'follow' ? 'follow' : 'error', credentials:'include', mode:'no-cors', cache:'no-store'})
  .then(() => done({status:'submitted', reason:'awaiting_confirmation', target:final.target.href, body, values}),
        () => done({status:'uncertain', reason:'submission_not_confirmed'}));
"""


def register_form(sb, instructions, script_isolated=False, policy_check=None, cdp_connect=None):
    """One submit attempt; positive result is awaiting confirmation, never registration proof."""
    def not_attempted(reason):
        return {"status": "action_required", "reason": reason, "submissionDisposition": "not-attempted"}

    if not script_isolated:
        return not_attempted("script_isolation_unproved")
    import re
    from urllib.parse import urlsplit
    hosts = instructions.get("allowedHosts")
    raw_url = instructions.get("url", "")
    if not isinstance(raw_url, str) or not raw_url or len(raw_url) > 8192:
        return not_attempted("request_policy_refused")
    try:
        parsed = urlsplit(raw_url)
        origin_port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return not_attempted("request_policy_refused")
    local = instructions.get("localFixture") is True and parsed.hostname in ("127.0.0.1", "localhost")
    if (not isinstance(hosts, list) or not 1 <= len(hosts) <= 20
            or any(not isinstance(host, str) or not re.fullmatch(r"[a-z0-9.-]{1,253}", host)
                   or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                          for label in (host[:-1] if host.endswith(".") else host).split(".")) for host in hosts)
            or parsed.username or parsed.password or parsed.fragment
            or any(ord(char) < 32 or ord(char) == 127 for char in raw_url)
            or not 1 <= origin_port <= 65535
            or parsed.scheme == "http" and any(host not in ("127.0.0.1", "localhost") for host in hosts)
            or parsed.scheme != "https" and not (local and parsed.scheme == "http")):
        return not_attempted("request_policy_refused")
    if parsed.hostname not in hosts:
        return not_attempted("redirect_host")
    sources = [parsed.scheme + "://" + host + ":" + str(origin_port) for host in hosts]
    policy = "form-action " + " ".join(sources)
    script = REGISTRATION_JS
    try:
        driver = getattr(sb, "driver", sb)
        for command, arguments in (("Network.enable", {}), ("Network.setBypassServiceWorker", {"bypass": True})):
            if not isinstance(driver.execute_cdp_cmd(command, arguments), dict):
                return not_attempted("request_policy_unproved")
        if not callable(policy_check) or policy_check() is not True:
            return not_attempted("persistent_policy_unproved")
        result = driver.execute_async_script(script, instructions, "inspect")  # selenium driver: SB's own wrapper takes (script, timeout)
        if result.get("status") != "ready":
            return not_attempted(result["reason"]) if result.get("status") == "action_required" else {"status": "uncertain", "reason": "browser_failure"}
        installed = sb.execute_script(r"""
        if (!document.head) return false;
        const policy = document.createElement('meta');
        policy.httpEquiv = 'Content-Security-Policy'; policy.content = arguments[0];
        document.head.appendChild(policy);
        return policy.isConnected && policy.content === arguments[0];
        """, policy)
        if installed is not True:
            return not_attempted("request_policy_unproved")
        for command, arguments in (("Network.enable", {}), ("Network.setBypassServiceWorker", {"bypass": True})):
            if not isinstance(driver.execute_cdp_cmd(command, arguments), dict):
                return not_attempted("request_policy_unproved")
        if policy_check() is not True:
            return not_attempted("persistent_policy_unproved")
        import registration_cdp  # T-052: optional CDP redirect policy; cdp_connect=None keeps redirect:'error'
        result = registration_cdp.submit_with_redirects(sb, script, instructions, hosts, raw_url, cdp_connect)
        if not isinstance(result, dict):
            return {"status": "uncertain", "reason": "navigation_during_submit"}
        result.pop("submissionDisposition", None)  # Post-entry evidence is never a proof of no attempt.
        if result.get("status") == "submitted":
            # What was sent must be exactly what was validated: approved target, operator values.
            try:
                from urllib.parse import parse_qs
                sent = urlsplit(result.get("target"))
                same = (sent.hostname in hosts and sent.scheme == parsed.scheme
                        and (sent.port or (443 if sent.scheme == "https" else 80)) == origin_port
                        and result.get("values") == instructions["operator"]
                        and isinstance(parse_qs(result.get("body"), keep_blank_values=True), dict))
            except (ValueError, TypeError, AttributeError, KeyError):
                same = False
            if not same:
                return {"status": "uncertain", "reason": "submitted_mismatch"}
        return result
    except Exception:
        return {"status": "uncertain", "reason": "browser_failure"}


# D-266 R1 / D-268: fill-and-click for script-driven provider pages (Zoom, Zoho). The page keeps its own scripts (they submit
# the form), so the guard is what this script refuses to touch: it fills only first/last/full name, email, confirm email and
# organisation on the provider's registration path, and stops BEFORE any click on payment/price wording, a sign-in wall, a
# required phone, a consent checkbox, closed registration, any other visible required field, a foreign frame in or over the
# form, or a VISIBLE captcha challenge. R1b: an invisible score-based captcha (reCAPTCHA badge, no challenge shown) is left to
# decide by itself; a challenge is never solved and no solving service is ever used. The first stop wins.
FILL_CLICK_JS = r"""
const i = arguments[0], action = arguments[1];
const stop = reason => ({status:'action_required', reason, submissionDisposition:'not-attempted'});
const norm = v => String(v || '').normalize('NFKC').replace(/[\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]/g, '').toLowerCase();
const low = v => norm(v).replace(/\s+/g, ' ').trim();
const shown = el => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
  if (n.hidden || n.getAttribute('aria-hidden') === 'true') return false;
  const s = getComputedStyle(n); if (s.display === 'none' || s.visibility === 'hidden') return false; }
  return el.getClientRects().length > 0; };
const box = el => { const r = el.getBoundingClientRect(); return {l: r.left, t: r.top, r: r.left + r.width, b: r.top + r.height}; };
const meets = (a, b) => a.r > a.l && a.b > a.t && b.r > b.l && b.b > b.t && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const seen = el => shown(el) && getComputedStyle(el).opacity !== '0' && meets(box(el), {l: 0, t: 0, r: innerWidth, b: innerHeight});
const sized = el => { const b = box(el); return shown(el) && b.r > b.l && b.b > b.t; };
const labelOf = el => low([...(el.labels || [])].map(l => l.textContent).join(' ') + ' ' + (el.getAttribute('aria-label') || '') + ' ' +
  (el.getAttribute('placeholder') || '') + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('autocomplete') || ''));
const star = n => Boolean(n) && /^\s*\*\s*$/.test(n.textContent);
const marked = t => /\*\s*$|^\s*\*|\(required\)/.test(low(t));
const required = el => el.required || el.getAttribute('aria-required') === 'true' || ['', 'true', 'plaintext-only'].includes(el.getAttribute('contenteditable')) ||
  [...(el.labels || [])].some(l => marked(l.textContent) || star(l.previousElementSibling) || star(l.nextElementSibling)) ||
  marked(el.getAttribute('aria-label')) || /\*\s*$/.test(low(el.getAttribute('placeholder'))) || star(el.previousElementSibling) || star(el.nextElementSibling);
const kind = el => {
  const t = low(el.type), ac = low(el.getAttribute('autocomplete')), l = labelOf(el);
  if (t === 'password') return 'password';
  if (/^cc-/.test(ac) || /card ?number|credit card|debit card|\bcvv\b|\bcvc\b|expiry|expiration/.test(l)) return 'payment';
  if (t === 'tel' || /^tel/.test(ac) || /phone|mobile|\btel\b|whatsapp/.test(l)) return 'phone';
  if (t === 'email' || ac === 'email' || /e-?mail/.test(l)) return /confirm|re-?enter|repeat|verify|again/.test(l) ? 'confirmEmail' : 'email';
  if (ac === 'given-name' || /first[ _-]?name|given[ _-]?name|\bfname\b/.test(l)) return 'firstName';
  if (ac === 'family-name' || /last[ _-]?name|surname|family[ _-]?name|\blname\b/.test(l)) return 'lastName';
  if (ac === 'organization' || /organi[sz]ation|company|institution|employer|school|college|university/.test(l)) return 'organization';
  if (ac === 'name' || /full[ _-]?name|your name|\bname\b/.test(l)) return 'fullName';
  return 'other';
};
const text = () => low(document.body ? document.body.innerText || document.body.textContent : '');
const hostOk = () => i.allowedHosts.includes(location.hostname) && (location.protocol === 'https:' || (i.localFixture === true && location.protocol === 'http:'));
const PATHS = {zoom: /^\/(?:webinar|meeting)\/register\/[A-Za-z0-9_-]{1,128}\/?$/, zoho: /\/register(?:\/|$)/};
const pathOk = () => Boolean(PATHS[i.form.provider]) && PATHS[i.form.provider].test(location.pathname);
const CAPTCHA = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|arkoselabs|funcaptcha|captcha/;
const badge = el => el.closest('.grecaptcha-badge') !== null || (el.tagName === 'IFRAME' && /recaptcha/.test(el.src) && /[?&]size=invisible(?:&|$)/.test(el.src));
// D-268 cycle 2: a captcha widget counts wherever it is on the page (shown, with a box); only the reCAPTCHA bframe popup,
// which an invisible captcha keeps parked offscreen until it opens, is judged by the viewport.
const bframe = el => /recaptcha\/(?:api2|enterprise)\/bframe/.test(low(el.src));
const challenge = () => [...document.querySelectorAll('iframe')].some(el => CAPTCHA.test(low(el.src)) && !badge(el) && (bframe(el) ? seen(el) : sized(el))) ||
  [...document.querySelectorAll('.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey]')].some(el => !badge(el) && el.getAttribute('data-size') !== 'invisible' && sized(el)) ||
  /captcha (?:check |verification |validation )?(?:failed|error|invalid|expired)|(?:failed|invalid|incorrect) captcha|please (?:complete|solve|verify) the (?:captcha|security check|challenge)|verify (?:that )?you(?:'re| are) (?:a )?human|are you a robot|unusual traffic/.test(text());
// D-271 (fix cycle 1). Page text keeps its line breaks (norm) so list markers can be told apart. money() stops ANYWHERE:
//  PAY on the raw text: payment phrases and processors, and an amount next to a currency symbol, code or word;
//  SHAPE after unnoise() strips dates, times, years, ordinals, list markers and counts: 49/-, 1.5k, 20 lakh, 1,000, or a
//  2+ digit number within 40 characters of a pay word ("total", "subtotal", "due": any digit).
// Also anywhere: a table holding a pay word and a number, a data-price attribute, a buy/pay button, a second form with a
// card/amount/UPI input. FORM_PAY (bare fee words) stops only inside the registration form (formText).
const CUR = 'usd|inr|eur|gbp|cad|aud|nzd|chf|jpy|cny|sgd|hkd|aed|zar|myr|idr|rs|rp|kr|sek|nok|dkk|pln|brl|mxn|php|thb|ngn|bdt|pkr|lkr|npr';
const NUMW = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|lakh|crore';
const MONEYW = 'dollars?|euros?|rupees?|yen|bucks';
const PAYW = 'pay|paid|fees?|prices?|costs?|charges?|tuition|tickets?|book|seats?|enrol(?:l)?(?:ment)?s?|admissions?|registration|entry|total|subtotal|due|order|rate|only|donations?|contributions?|early bird';
const MONTHS = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
const COUNTS = 'seats|spots|universities|colleges|countries|years|months|weeks|days|minutes|mins|hours|hrs|speakers|students|attendees|people|participants|sessions|members|schools|courses|experts';
const PAYPH = String.raw`(?:credit|debit) card|card number|pay now|proceed to (?:pay|checkout)|checkout|paid event|amount due|buy tickets?|purchase|\bpayments?\b|\bpaypal\b|\bupi\b|\bstripe\b|razorpay|\bpaytm\b|phonepe|\bgpay\b|google pay|apple pay|bank transfer|\binvoic\w*|\bbilled\b|\bbilling\b|\bsubscriptions?\b|\bpaid (?:webinar|session|seminar|workshop|course|class|masterclass)|\bnot free\b|(?:processing|handling|convenience) fees?|\bpay (?:on arrival|at (?:the )?(?:door|venue))|(?:register|enrol\w*|book|sign up) (?:&|and) pay\b|\bpay(?:-what\b| what (?:you|u) (?:want|can|wish))|\bcharges? (?:apply|applicable)\b|\bsponsor an? (?:seat|ticket|student)`;
const AMTS = String.raw`[$€£₹¥₩₱฿৳₦₫₺₴₽₲₵]\s?\d|(?:^|[^a-z])(?:${CUR})\.?\s?\d|\d\s?(?:[$€£₹¥]|(?:${CUR})(?![a-z]))|(?:\d|\b(?:${NUMW}))\s?(?:${MONEYW})\b|\b(?:${MONEYW})\s?\d`;
const PAY = new RegExp(PAYPH + '|' + AMTS);
const SHAPE = new RegExp(String.raw`\d\s?\/-|\b\d+(?:\.\d+)?\s?(?:k|lakhs?|lacs?|crores?|cr)\b|\b\d{1,3}(?:,\d{3})+\b|\b(?:${PAYW})\b[^\d]{0,40}\d(?:[.,]?\d)+|\d(?:[.,]?\d)+[^\d]{0,40}\b(?:${PAYW})\b|\b(?:total|subtotal|due)\b[^\d]{0,10}\d`);
// D-271 cycle 2: a 19xx/20xx is a year (stripped) in a date context; otherwise a pay word before it in the same sentence,
// or "only/per/each" after it, keeps it as a price ("Fee is 2000", "Join for 1999 only"); with neither it is a year.
const DATE_BEFORE = new RegExp(String.raw`(?:${MONTHS}\s*(?:\d{1,2}(?:st|nd|rd|th)?\s*,?\s*)?|\b\d{1,2}\s*[\/.-]\s*\d{1,2}\s*[\/.-]\s*|\b(?:class of|batch of|intake|fall|spring|summer|winter|session|edition|top|rank(?:ed)?|since|in|by|admissions)\s*[:,-]?\s*)$`);
const DATE_AFTER = /^\s*[-\u2013]?\s*(?:intake|batch|admissions|ranking|cohort|session|graduates)\b/;
const YEAR_PAY_BEFORE = new RegExp(String.raw`\b(?:${PAYW}|amount)\b[^.!?;|]*$`);
const YEAR_PAY_AFTER = /^\s*(?:only|per\b|each|onwards|\/-)/;
const unnoise = t => t.replace(/^\s*\d+[.)](?=\s)/gm, ' ')
  .replace(/\b\d{1,2}:\d{2}(?:\s*(?:am|pm)\b)?|\b\d{1,2}(?:\.\d{2})?\s*(?:am|pm)\b/g, ' ')
  .replace(/\b(?:19|20)\d\d\b/g, (y, o, t) => { const b = t.slice(Math.max(0, o - 40), o), a = t.slice(o + 4, o + 44);
    return DATE_BEFORE.test(b) || DATE_AFTER.test(a) || !(YEAR_PAY_BEFORE.test(b) || YEAR_PAY_AFTER.test(a)) ? ' ' : y; })
  .replace(new RegExp(String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?${MONTHS}|\b${MONTHS}\s*\d{1,2}(?:st|nd|rd|th)?\b`, 'g'), ' ')
  .replace(/\b(?:session|part|week|day|module|step|lesson|chapter|round|batch|phase)\s*#?\d{1,3}\b|\b\d+\s*of\s*\d+\b|\btop\s+\d+\b/g, ' ')
  .replace(new RegExp(String.raw`\b\d[\d,.]*\+?\s*(?:k\s*)?(?:${COUNTS})\b`, 'g'), ' ');
const flat = t => t.replace(/\s+/g, ' ').trim();
// D-271 cycle 2: an amount that only informs (salary, scholarship, package, funding, "worth", "up to", "raised") is masked
// unless a pay word or payment phrase is within 40 characters of it ("Fee waiver worth $100 - pay $49" still stops).
const AMT = new RegExp(String.raw`(?:[$€£₹¥₩₱฿৳₦₫₺₴₽₲₵]|\b(?:${CUR})\.?)\s?\d[\d,.]*(?:\s?(?:k|m|mn|million|bn|billion|lakhs?|lacs?|crores?|cr|lpa)\b)?|\b\d[\d,.]*\s?(?:k|m|mn|million|bn|billion|lakhs?|lacs?|crores?|cr|lpa|${CUR}|${MONEYW})\b`, 'g');
const INFO_BEFORE = /\b(?:scholarships?|salary|salaries|stipends?|grants?|packages?|earn(?:ing)?s?|average|median|worth|up to|funding|aid|raised|roi)\b/;
const INFO_AFTER = /^\s*(?:(?:in|of)\s+)?(?:scholarships?|salary|salaries|packages?|funding|raised|stipends?|grants?)\b/;
const NEAR = new RegExp(String.raw`\b(?:pay|paid|fees?|prices?|costs?|charges?|tuition|tickets?|book|seats?|enrol\w*|admissions?|registration|entry|total|due|order)\b|` + PAYPH);
const inform = t => t.replace(AMT, (m, o) => {
  if (!INFO_BEFORE.test(t.slice(Math.max(0, o - 25), o)) && !INFO_AFTER.test(t.slice(o + m.length, o + m.length + 30))) return m;
  return NEAR.test(t.slice(Math.max(0, o - 40), o) + ' ' + t.slice(o + m.length, o + m.length + 40)) ? m : ' '; });
const money = t => { const u = inform(t); return PAY.test(flat(u)) || SHAPE.test(flat(unnoise(u))); };
const FORM_PAY = /\b(?:fees?|tuition|costs?|costing|prices?|priced|pricing|charges?|charged|chargeable|payable|pay|paid|donations?|donate|contributions?|tickets?|premium|subscri\w*|upgrade\w*|membership|admissions?|enrol\w*|billing|invoic\w*|total)\b/;
const attrs = el => [el.getAttribute('alt'), el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'),
  el.tagName === 'INPUT' && /^(?:submit|button)$/i.test(el.type) ? el.value : ''].filter(Boolean).map(norm).join('\n');
const own = v => [i.operator.firstName, i.operator.lastName, i.operator.firstName + ' ' + i.operator.lastName, i.operator.email, i.operator.organization].includes(v);
const payText = () => [norm(document.body ? document.body.innerText || document.body.textContent : ''),
  ...[...document.querySelectorAll('[alt],[aria-label],[title],[placeholder],input[type=submit],input[type=button]')].filter(shown).map(attrs),
  ...[...document.querySelectorAll('input:not([type]),input[type=text],input[type=number],input[type=search]')]
    .filter(el => shown(el) && el.value && !own(el.value)).map(el => norm(el.value))].join('\n');
const payWord = new RegExp(String.raw`\b(?:${PAYW})\b`);
const elsewhere = form => [...document.querySelectorAll('table')].filter(shown).some(tb => {
    const t = flat(unnoise(norm(tb.innerText || tb.textContent))); return payWord.test(t) && /\d(?:[.,]?\d)+/.test(t); }) ||
  [...document.querySelectorAll('[data-price],[data-amount],[data-cost],[data-fee]')].some(el =>
    [...el.attributes].some(a => /^data-(?:price|amount|cost|fee)$/.test(a.name) && /\d/.test(a.value))) ||
  [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')].some(b => shown(b) &&
    /\b(?:buy|pay|purchase|checkout|add to cart)\b/.test(low(b.tagName === 'INPUT' ? b.value : b.textContent))) ||
  [...document.querySelectorAll('form')].some(f => f !== form && [...f.querySelectorAll('input, select, textarea')].some(el =>
    /card|cc-|cvv|cvc|amount|upi/.test(low([el.name, el.id, el.getAttribute('autocomplete')].join(' ')))));
// The registration form: the <form> holding the email field, else the nearest element holding every filled field and the
// button. Option text and privacy/footer/terms blocks are not scanned; a scope that would be the whole page narrows to the
// labels, legends and placeholders of the filled fields and the button.
const SKIP = /privacy|footer|terms/;
const skipped = (el, scope) => { for (let n = el; n && n !== scope.parentElement; n = n.parentElement)
  if (['OPTION', 'SCRIPT', 'STYLE'].includes(n.tagName) || SKIP.test(low(String(n.getAttribute('class') || '') + ' ' + n.id))) return true;
  return false; };
const formText = (form, map, button) => {
  let scope = form;
  if (!scope) { scope = button.parentElement; while (scope && !Object.values(map).every(el => scope.contains(el))) scope = scope.parentElement; }
  const fields = Object.values(map), legend = el => { const f = el.closest('fieldset'), l = f && f.querySelector('legend'); return l ? l.textContent : ''; };
  const parts = [...fields.flatMap(el => [...(el.labels || [])].map(l => l.textContent)), ...fields.map(el => el.getAttribute('placeholder')),
    ...fields.map(legend), button.textContent || button.value];
  if (!scope || scope === document.body || scope === document.documentElement) return parts.map(low).join(' | ');
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.parentElement && shown(n.parentElement) && !skipped(n.parentElement, scope)) parts.push(n.data);
  for (const el of [scope, ...scope.querySelectorAll('*')]) if (shown(el) && !skipped(el, scope)) parts.push(attrs(el));
  for (const el of scope.querySelectorAll('input, select, textarea')) parts.push(...[...(el.labels || [])].map(l => l.textContent));
  return parts.map(low).join(' | ');
};
const STRONG = /^(?:register(?: now)?|reserve (?:my |your )?(?:spot|seat)|complete registration|confirm registration|register for (?:this|the) (?:webinar|meeting|event))$/;
const WEAK = /^(?:submit|sign up)$/;
const gather = () => {
  if (!hostOk()) return stop('redirect_host');
  if (!pathOk()) return stop('path_refused');
  const page = text();
  if (/registration (?:is |has )?(?:closed|ended)|no longer accepting registrations?|registration is full|this (?:webinar|meeting|event) has (?:ended|expired)/.test(page)) return stop('closed');
  if ([...document.querySelectorAll('input[type=password]')].some(shown) || /(?:sign|log) ?in to (?:register|continue|join)|please (?:sign|log) ?in/.test(page)) return stop('login');
  if (challenge()) return stop('captcha_challenge');
  if (document.querySelector('input[autocomplete^="cc-"]') || money(payText())) return stop('payment');
  const map = {};
  // D-268 cycle 2: consent boxes count even when the input itself is hidden behind a styled label; custom widgets and
  // contenteditable fields the bot cannot fill stop as unknown fields when required.
  for (const el of document.querySelectorAll('input[type=checkbox]')) {
    if (el.disabled) continue;
    if (required(el)) return stop('required_consent'); if (el.checked) return stop('unconfigured_consent');
  }
  for (const el of document.querySelectorAll('[role=checkbox],[role=switch]')) if (shown(el) && required(el)) return stop('required_consent');
  for (const el of document.querySelectorAll('[role=combobox],[role=textbox],[role=listbox],[role=radiogroup],[role=spinbutton],[contenteditable]'))
    if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) && shown(el) && required(el)) return stop('unknown_field');
  for (const el of document.querySelectorAll('input, select, textarea')) {
    const t = low(el.type);
    if (['hidden', 'submit', 'button', 'reset', 'image', 'checkbox'].includes(t) || el.disabled || !shown(el)) continue;
    if (t === 'radio' || el.tagName !== 'INPUT') { if (required(el)) return stop('unknown_field'); continue; }
    const k = kind(el);
    if (k === 'password') return stop('login');
    if (k === 'payment') return stop('payment');
    if (k === 'phone') { if (required(el)) return stop('phone'); continue; }
    if (k === 'other') { if (required(el)) return stop('unknown_field'); continue; }
    if (k === 'organization' && !i.operator.organization) { if (required(el)) return stop('field_mismatch'); continue; }
    if (map[k] || el.readOnly) return stop('form_mismatch');
    map[k] = el;
  }
  if (!map.email || !(map.fullName || (map.firstName && map.lastName)) || (map.fullName && (map.firstName || map.lastName))) return stop('form_mismatch');
  const form = map.email.closest('form'), sameForm = Boolean(form) && Object.values(map).every(el => form.contains(el));
  const buttons = [...document.querySelectorAll('button, input[type=submit], [role=button]')].filter(b => {
    if (!shown(b) || b.disabled) return false;
    const label = low(b.tagName === 'INPUT' ? b.value : b.textContent).replace(/[.!>→]+$/, '').trim();
    return STRONG.test(label) || (WEAK.test(label) && sameForm && form.contains(b)); });
  if (buttons.length !== 1) return stop('submit_mismatch');
  if (elsewhere(form) || FORM_PAY.test(formText(form, map, buttons[0]))) return stop('payment');
  // D-268 cycle 2: any shown foreign frame anywhere on the page stops; only the invisible reCAPTCHA badge / size=invisible
  // frames, and the bframe popup (judged by challenge() above), are allowed.
  for (const f of document.querySelectorAll('iframe')) {
    if (badge(f) || bframe(f)) continue;
    let host = '?'; try { host = new URL(f.src || 'about:blank', location.href).hostname; } catch (e) { /* unparsable: foreign */ }
    if ((form && form.contains(f)) || (host !== location.hostname && shown(f))) return stop('unknown_frame');
  }
  return {map, button: buttons[0]};
};
const value = k => k === 'fullName' ? i.operator.firstName + ' ' + i.operator.lastName : k === 'confirmEmail' ? i.operator.email : i.operator[k];
if (action === 'settle') {
  if (!hostOk()) return stop('redirect_host');
  if (!pathOk()) return stop('path_refused');
  return {status:'settling', signature: [...document.querySelectorAll('input, select, textarea, button, iframe, [role=button]')].filter(shown)
    .map(el => [el.tagName, el.type || '', el.name || '', el.id || '', required(el) ? 1 : 0, el.disabled ? 1 : 0, el.tagName === 'IFRAME' ? el.src : ''].join(':')).join('|')};
}
if (action === 'inspect') { const g = gather(); return g.map ? {status:'ready', fields:Object.keys(g.map).sort()} : g; }
if (action === 'fill') {
  const g = gather(); if (!g.map) return g;
  for (const [k, el] of Object.entries(g.map)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value(k));
    for (const name of ['input', 'change', 'blur']) el.dispatchEvent(new Event(name, {bubbles:true}));
  }
  const again = gather(); if (!again.map) return again;
  if (Object.keys(again.map).sort().join() !== Object.keys(g.map).sort().join() || again.button !== g.button ||
    Object.entries(again.map).some(([k, el]) => el !== g.map[k] || el.value !== value(k))) return stop('changed_after_validation');
  return {status:'filled'};
}
if (action === 'click') {
  const g = gather(); if (!g.map) return g;
  if (Object.entries(g.map).some(([k, el]) => el.value !== value(k))) return stop('changed_after_validation');
  g.button.click();
  return {status:'clicked'};
}
if (!hostOk()) return {state:'redirect_host'};
if (challenge()) return {state:'captcha_challenge'};
const page = text();
if (/thank you for registering|you(?:'|’)re registered|you are registered|you have (?:been |successfully )?registered|registration (?:is )?(?:confirmed|successful|complete)|successfully registered|pending (?:host )?approval|awaiting (?:host )?approval/.test(page)) {
  const ids = new Set();
  for (const m of page.matchAll(/(?:webinar|meeting) id\s*[:#]?\s*(\d[\d ]{7,14}\d)/g)) ids.add(m[1].replace(/ /g, ''));
  for (const a of document.querySelectorAll('a[href]')) { const m = /^https:\/\/(?:[a-z0-9-]+\.)?zoom\.us\/[jw]\/(\d{9,12})(?:[/?#]|$)/.exec(a.href); if (m) ids.add(m[1]); }
  return {state:'success', webinarId: ids.size === 1 ? [...ids][0] : undefined};
}
return {state:'waiting'};
"""
REGISTRATION_PATHS = {"zoom": r"/(?:webinar|meeting)/register/[A-Za-z0-9_-]{1,128}/?", "zoho": r".*/register(?:/.*)?"}


def check_fill_instructions(instructions):
    """Bounded settings-only instructions; returns a refusal code or None."""
    import re
    from urllib.parse import urlsplit
    try:
        url, hosts, operator, form = (instructions.get(k) for k in ("url", "allowedHosts", "operator", "form"))
        parsed = urlsplit(url)
        local = instructions.get("localFixture") is True and parsed.hostname in ("127.0.0.1", "localhost")
        ok_url = (parsed.scheme == "https" or (local and parsed.scheme == "http")) and not (parsed.username or parsed.password or parsed.fragment)
        ok_form = form == {"mode": "fill-and-click", "provider": form.get("provider")} and form.get("provider") in ("zoom", "zoho")
        ok_url = ok_url and ok_form and re.fullmatch(REGISTRATION_PATHS[form["provider"]], parsed.path) is not None
        ok_operator = (isinstance(operator, dict) and {"firstName", "lastName", "email"} <= set(operator) <= {"firstName", "lastName", "email", "organization"}
                       and all(isinstance(v, str) and v.strip() and len(v) <= 256 and all(ord(c) >= 32 and ord(c) != 127 for c in v) for v in operator.values())
                       and re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", operator["email"]))
        ok_hosts = isinstance(hosts, list) and hosts == [parsed.hostname]
    except (AttributeError, TypeError, ValueError, KeyError):
        return "request_policy_refused"
    return None if ok_url and ok_form and ok_operator and ok_hosts else "request_policy_refused"


def fill_and_click(sb, instructions, sleep=None, polls=30, clock=None, quiet=2.0, settle_limit=15.0):
    """One attempt. A positive result means 'awaiting the confirmation mail', never registration proof. The page must hold
    still (same field set for `quiet` s) before inspect and again after fill; the click is re-checked right before it."""
    import time
    from urllib.parse import parse_qs, urlsplit
    sleep, clock = sleep or time.sleep, clock or time.monotonic
    halt = lambda reason: {"status": "action_required", "reason": str(reason), "submissionDisposition": "not-attempted"}  # noqa: E731
    failure = {"status": "uncertain", "reason": "browser_failure"}
    refused = check_fill_instructions(instructions)
    if refused:
        return halt(refused)
    driver = getattr(sb, "driver", sb)
    run = lambda action: driver.execute_script(FILL_CLICK_JS, instructions, action)  # noqa: E731

    def settled():
        start = since = clock()
        last = None
        while True:
            state = run("settle")
            if not isinstance(state, dict):
                return failure
            if state.get("status") == "action_required":
                return halt(state.get("reason"))
            now = clock()
            if state.get("signature") != last:
                last, since = state.get("signature"), now
            elif now - since >= quiet:
                return None
            if now - start >= settle_limit:
                return halt("page_not_settled")
            sleep(0.5)
    try:
        for step in ("settle", "inspect", "fill", "settle", "click"):
            result = settled() if step == "settle" else run(step)
            if step == "settle":
                if result is not None:
                    return result
                continue
            if not isinstance(result, dict):
                return failure
            if result.get("status") == "action_required":
                return halt(result.get("reason"))
        if result.get("status") != "clicked":
            return failure
        for _ in range(polls):
            sleep(1)
            try:
                state = run("result")
            except Exception:  # navigation in progress: read again
                continue
            name = state.get("state") if isinstance(state, dict) else None
            if name == "success":
                webinar_id = state.get("webinarId")
                if instructions["form"]["provider"] == "zoho":
                    webinar_id = (parse_qs(urlsplit(instructions["url"]).query).get("sessionId") or [None])[0]
                out = {"status": "submitted", "reason": "awaiting_confirmation"}
                if isinstance(webinar_id, str) and webinar_id.isdigit() and 6 <= len(webinar_id) <= 20:
                    out["webinarId"] = webinar_id
                return out
            if name == "captcha_challenge":  # R1b: clicked once already, so never "not-attempted"; nothing more is clicked
                return {"status": "action_required", "reason": "captcha_challenge"}
            if name == "redirect_host":
                return {"status": "uncertain", "reason": name}
        return {"status": "uncertain", "reason": "submission_not_confirmed"}
    except Exception:
        return failure


def main(argv=None):
    """`sb_join_register.py --fill-and-click-stdin --profile DIR [--browser-executable X]`: own browser session, page scripts on."""
    import argparse
    import json
    import os
    import sys
    ap = argparse.ArgumentParser()
    ap.add_argument("--fill-and-click-stdin", action="store_true", required=True)
    ap.add_argument("--profile", required=True)
    ap.add_argument("--browser-executable", default=None)
    a = ap.parse_args(argv)
    raw = sys.stdin.read(16385)
    if len(raw) > 16384:
        raise RuntimeError("Registration instructions refused")
    instructions = json.loads(raw)
    import sb_join  # same profile ownership, pinned driver and event output as the join path
    if check_fill_instructions(instructions) or not os.path.isabs(a.profile):
        sb_join.emit("registration-result", status="action_required", reason="request_policy_refused", submissionDisposition="not-attempted")
        return
    profile_directory = sb_join.existing_profile_directory(a.profile, None)
    sb_join.validate_uc_profile_support(profile_directory)
    driver_version = sb_join.managed_driver(a, sb_join.emit)
    if os.name != "nt":
        os.makedirs(a.profile, exist_ok=True)
    extra = {"profile_directory": profile_directory} if profile_directory is not None else {}
    ownership = sb_join.kill_orphans(a.profile, launch=os.name == "nt", expected_exe=a.browser_executable, **extra)
    args = "--deny-permission-prompts,--start-maximized"
    if os.environ.get("LKB_CHROME_NO_SANDBOX") == "1":
        args += ",--no-sandbox"
    if profile_directory is not None:
        args += ",--profile-directory=" + profile_directory
    with sb_join.selected_uc_profile(profile_directory), sb_join.SB(uc=True, headed=True, user_data_dir=a.profile, chromium_arg=args,
            binary_location=a.browser_executable, driver_version=driver_version.split(".")[0] if driver_version else None) as sb:
        if ownership:
            ownership["verify"](getattr(sb.driver, "browser_pid", None))
        sb.driver.set_page_load_timeout(30)
        sb.driver.set_script_timeout(10)
        sb.driver.get(instructions["url"])
        sb_join.emit("registration-result", **fill_and_click(sb, instructions))


if __name__ == "__main__":
    import json as _json
    import sys as _sys
    try:
        main()
    except Exception:
        print(_json.dumps({"event": "fatal", "error": "Registration browser failed"}), flush=True)
        _sys.exit(1)
