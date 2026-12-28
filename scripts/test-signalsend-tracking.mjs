// Checks the SignalSend tracking: node scripts/test-signalsend-tracking.mjs   (no packages needed, nothing is sent)
// Runs the REAL _worker.js and the REAL shared/signalsend.js; only the network and the browser are stood in for.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

let appended = [], sent = [];
globalThis.HTMLRewriter = class {
  constructor() { this.handlers = []; }
  on(selector, h) { this.handlers.push([selector, h]); return this; }
  transform(r) { for (const [sel, h] of this.handlers) h.element({ append: (html) => appended.push([sel, html]) }); return r; }
};
globalThis.fetch = async (url, init = {}) => {
  sent.push([String(url?.url || url), String(init.body || '')]);
  return new Response(JSON.stringify({ id: 'pi_test', client_secret: 'cs_test' }), { status: 200 });
};
const worker = (await import(pathToFileURL(path.resolve('_worker.js')).href)).default;
const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };
const asset = (type) => ({ fetch: async () => new Response('<html><head></head><body></body></html>', { headers: { 'content-type': type } }) });
const get = (url, env = {}, cookie = '', type = 'text/html; charset=utf-8') =>
  worker.fetch(new Request('https://go.isspf.com' + url, { headers: cookie ? { cookie } : {} }), { ASSETS: asset(type), ...env }, ctx);
const tags = () => appended.filter(([s, h]) => s === 'head' && h.includes('/static/js/sf-track.js'));
const panels = () => appended.filter(([s, h]) => s === 'body' && h.includes('id="sf-privacy"'));
const ON = { SF_TRACKING_TAG: 'on' };
const PAGES = ['/gk-report/', '/gk-report/try-again/', '/gk-report/thanks/', '/smm/pro-youth-checkout/', '/smm/pro-masters-checkout/'];

let passed = 0, failed = 0;
async function check(name, fn) {
  appended = []; sent = [];
  try { await fn(); passed++; console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name + ': ' + e.message); }
}

// ── The script on the pages ──────────────────────────────────
await check('off by default: missing, "off" and mistyped settings add nothing to any page', async () => {
  for (const env of [{}, { SF_TRACKING_TAG: 'off' }, { SF_TRACKING_TAG: '' }, { SF_TRACKING_TAG: 'true' }]) for (const p of PAGES) await get(p, env);
  assert.deepEqual(appended, []);
});
await check('the setting that ships in wrangler.jsonc is off', () => {
  assert.match(readFileSync('wrangler.jsonc', 'utf8'), /^\s*"SF_TRACKING_TAG": "off",$/m);
});
await check('on: every page gets the script once, with ISSPF addresses, and the choices control once', async () => {
  for (const p of PAGES) {
    appended = [];
    await get(p, ON);
    assert.equal(tags().length, 1, p); assert.equal(panels().length, 1, p);
    for (const part of ['src="https://signals.isspf.com/static/js/sf-track.js"', 'data-sf-consent="policy"', 'data-sf-attribution="auto"',
      'data-sf-attribution-endpoint="https://signals.isspf.com/track/v2/events"', 'data-sf-consent-cookie="isspf_go_tracking_denied=1"',
      'data-sf-link-domains="go.isspf.com,learn.isspf.com,www.isspf.com"']) assert.ok(tags()[0][1].includes(part), part);
  }
});
await check('on: both versions of the report page get it, for new and returning visitors and ad links', async () => {
  for (const [url, cookie] of [['/gk-report/', 'ab_gk_report=a'], ['/gk-report/', 'ab_gk_report=b'], ['/gk-report/?utm_source=fb&a=1', ''], ['/gk-report/?variant=b', '']]) {
    appended = [];
    await get(url, ON, cookie);
    assert.equal(tags().length, 1, url + cookie);
  }
});
await check('on: the page after paying has the script but not the control', async () => {
  await get('/smm/thank-you/?ref=1', ON);
  assert.equal(tags().length, 1); assert.equal(panels().length, 0);
});
await check('on: pictures and scripts are left alone', async () => {
  await get('/shared/fb-click.js', ON, '', 'application/javascript'); await get('/a.jpg', ON, '', 'image/jpeg');
  assert.deepEqual(appended, []);
});

// ── The ID on the Stripe payment ─────────────────────────────
const ID = 'sfc_' + 'a'.repeat(32);
async function pay(extra) {
  sent = [];
  const r = await worker.fetch(new Request('https://go.isspf.com/api/create-payment-intent', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://go.isspf.com' },
    body: JSON.stringify({ course_id: COURSE, currency: 'GBP', bump: false, email: 'buyer@example.test', first_name: 'A', last_name: 'B', ...extra })
  }), { ASSETS: asset('text/html'), STRIPE_SECRET_KEY: 'sk_test_x' }, ctx);
  const stripe = sent.filter(([u]) => u.startsWith('https://api.stripe.com/'));
  assert.equal((await r.json()).client_secret, 'cs_test'); assert.equal(stripe.length, 1);
  return new URLSearchParams(stripe[0][1]);
}
const COURSE = readFileSync('smm/pro-youth-checkout/index.html', 'utf8').match(/course_id:\s*'([^']+)'/)[1];
await check('a payment carries the checkout ID, and nothing else about the order changes', async () => {
  const plain = await pay({}), marked = await pay({ sf_checkout: ID });
  assert.equal(marked.get('metadata[sf_checkout]'), ID);
  marked.delete('metadata[sf_checkout]');
  assert.equal(marked.toString(), plain.toString());
});
await check('a missing or malformed ID is left off and the payment still starts', async () => {
  for (const bad of [null, '', 'sfc_123', ID + 'a', 'sfs_' + 'a'.repeat(32), { a: 1 }, [ID], 7, ID + '\n']) assert.equal((await pay({ sf_checkout: bad })).get('metadata[sf_checkout]'), null, JSON.stringify(bad));
});

// ── The report form and the Pay button ───────────────────────
class El extends EventTarget {
  constructor() { super(); this.kids = []; this.sent = []; }
  getAttribute() { return this.action; }
  querySelector() { return this.kids.find((k) => k.name === 'sf_signup') || null; }
  appendChild(k) { k.remove = () => { this.kids = this.kids.filter((x) => x !== k); }; this.kids.push(k); }
}
function browser(attribution) {
  const doc = new EventTarget(); doc.createElement = () => ({});
  const win = attribution === undefined ? {} : { sfTrack: { attribution } };
  const timers = [];
  function HTMLFormElement() {}
  HTMLFormElement.prototype.submit = function () { this.sent.push(this.kids.map((k) => k.value)); };
  vm.runInNewContext(readFileSync('shared/signalsend.js', 'utf8'), { window: win, document: doc, Promise, HTMLFormElement, setTimeout: (f, ms) => timers.push([f, ms]) });
  const form = Object.assign(new El(), { tagName: 'FORM', action: 'https://email.isspf.com/a.php/sub/61/5wcypm' });
  const press = (prevented) => {
    const ev = new Event('submit', { cancelable: true }); Object.defineProperty(ev, 'target', { value: form });
    if (prevented) ev.preventDefault();
    doc.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  return { win, form, press, timers };
}
const settle = () => new Promise((r) => setImmediate(r));
const SID = 'sfs_' + 'b'.repeat(32), forever = () => new Promise(() => {});

await check('no tracking script, tracking refused, or a broken one: the form goes at once, untouched', async () => {
  for (const a of [undefined, {}, { signup: () => { throw new Error('x'); } }, { visitorId: () => null, signup: forever }, { visitorId: () => { throw new Error('x'); }, signup: forever }]) {
    const b = browser(a);
    assert.equal(b.press(), false); assert.equal(b.form.kids.length, 0); assert.equal(b.timers.length, 0);
  }
});
await check('the form is sent once with the sign-up ID, even when pressed three times', async () => {
  let asked = 0;
  const b = browser({ visitorId: () => 'v', signup: async () => { asked++; return SID; } });
  assert.deepEqual([b.press(), b.press(), b.press()], [true, true, true]);
  await settle();
  assert.deepEqual(b.form.sent, [[SID]]); assert.equal(asked, 1);
  b.press(); await settle();
  assert.deepEqual(b.form.sent, [[SID], [SID]], 'after Back it can be sent again, with one ID');
});
await check('a failed, junk or empty answer still sends the form, without an ID', async () => {
  for (const signup of [async () => { throw new Error('x'); }, async () => 'junk', async () => null, () => undefined]) {
    const b = browser({ signup }); b.press(); await settle();
    assert.deepEqual(b.form.sent, [[]]);
  }
});
await check('an answer that never comes: the form goes after 1.5 seconds', async () => {
  const b = browser({ signup: forever });
  b.press(); await settle(); assert.deepEqual(b.form.sent, []);
  assert.equal(b.timers.length, 1); assert.equal(b.timers[0][1], 1500);
  b.timers[0][0](); await settle(); assert.deepEqual(b.form.sent, [[]]);
});
await check('the page\'s own "Who do you coach?" stop is respected, and other forms are left alone', async () => {
  const b = browser({ signup: async () => SID });
  b.press(true); await settle(); assert.deepEqual(b.form.sent, []);
  b.form.action = 'https://example.test/'; assert.equal(b.press(), false);
});
await check('the Pay button keeps one ID per order and never gets stuck', async () => {
  let n = 0;
  const good = browser({ checkout: async () => (n++, ID) });
  assert.equal(await good.win.vlCheckoutId(), ID); assert.equal(await good.win.vlCheckoutId(), ID); assert.equal(n, 1);
  for (const a of [undefined, {}, { checkout: () => { throw new Error('x'); } }, { checkout: async () => { throw new Error('x'); } }, { checkout: async () => null }, { checkout: async () => 'junk' }])
    assert.equal(await browser(a).win.vlCheckoutId(), null);
  const slow = browser({ checkout: forever }), waiting = slow.win.vlCheckoutId();
  slow.timers[0][0](); assert.equal(await waiting, null);
});
await check('every page with a report form or card payment loads the file and uses it', () => {
  for (const p of ['gk-report/index.html', 'gk-report/variant-b.html', 'gk-report/try-again/index.html', 'smm/pro-youth-checkout/index.html', 'smm/pro-masters-checkout/index.html']) {
    const html = readFileSync(p, 'utf8');
    assert.equal(html.split('src="/shared/signalsend.js"').length, 2, p);
    if (p.startsWith('smm/')) assert.ok(html.includes('sf_checkout: sfCheckout') && html.includes("typeof window.vlCheckoutId === 'function' ?"), p);
  }
});

console.log(`${passed} passed, ${failed} failed`);
if (failed || passed !== 15) process.exit(1);
