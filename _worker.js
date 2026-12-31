/**
 * Cloudflare Pages Worker — A/B routing + AffiliateWP tracking + Meta CAPI
 *
 * Four responsibilities:
 *
 * 1. A/B test routing for selected paths (currently /gk-report)
 *    - Sticky 50/50 random assignment via cookie
 *    - Rewrites to variant-b extensionless path for the challenger
 *
 * 2. AffiliateWP cross-domain tracking on ALL pages
 *    - When ?a=<id> is present, calls AffiliateWP REST API server-to-server
 *      to create a visit (so it appears in the affiliate's dashboard)
 *    - Drops affwp_affiliate_id and affwp_visit_id cookies for 365 days
 *    - First-touch wins: existing affiliate cookies are NOT overwritten
 *
 * 3. Meta Conversions API forwarding via /api/meta-capi
 *    - Receives event_name + event_id + custom_data from the browser pixel
 *    - Reads _fbp / _fbc cookies (Meta first-party identifiers) + IP + UA
 *    - Hashes any PII (email, phone) before forwarding
 *    - POSTs to graph.facebook.com so events arrive even when the browser
 *      pixel is blocked (iOS, ad-blockers, cookie-consent rejection)
 *    - event_id is shared with the browser pixel call so Meta dedupes
 *
 * 4. SignalSend tracking (off until SF_TRACKING_TAG is "on")
 *    - Adds SignalSend's tracking script and a "Tracking choices" control to every page
 *    - Puts the checkout ID (sf_checkout) on card payments, so a sale can be linked to its ad
 *
 * Configuration (wrangler.jsonc vars + Cloudflare dashboard secrets):
 *   AFFWP_PARENT_URL         - https://learn.isspf.com (vars)
 *   AFFWP_REF_VAR            - "a" (vars)
 *   AFFWP_COOKIE_DAYS        - "365" (vars)
 *   AFFWP_CREDIT_LAST        - "false" (vars) — first-touch wins
 *   AFFWP_PUBLIC_KEY         - AffiliateWP REST API public key (secret)
 *   AFFWP_TOKEN              - AffiliateWP REST API token (secret)
 *   META_PIXEL_ID            - 856256648998431 (vars)
 *   META_CAPI_ACCESS_TOKEN   - Meta CAPI access token (secret)
 *   META_TEST_EVENT_CODE     - Optional, only set during Events Manager testing (secret)
 *   SF_TRACKING_TAG          - "on" adds SignalSend's tracking script; anything else leaves pages alone (vars)
 */

// ─────────────────────────────────────────────────────────────
// A/B TEST CONFIGURATION
// ─────────────────────────────────────────────────────────────

const AB_TESTS = {
  // path (without trailing slash) → cookie name
  '/gk-report': 'ab_gk_report',
};

const VARIANT_COOKIE_MAX_AGE = 60 * 60 * 24 * 90; // 90 days


export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '');
    const cookies = parseCookies(request.headers.get('cookie') || '');

    // ── /api/affwp-convert — fire a lead-conversion referral ──
    // Called from /gk-report/check-inbox/ once the visitor has submitted the form.
    // Reads the affwp_affiliate_id + affwp_visit_id cookies (set by Step 1 below
    // when the affiliate-tagged URL was first hit), and POSTs a zero-amount
    // referral to AffiliateWP so the lead shows up against the affiliate.
    if (url.pathname === '/api/affwp-convert' && request.method === 'POST') {
      return await handleAffiliateConvert(request, env, cookies);
    }
    if (url.pathname === '/api/affwp-convert' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/meta-capi — server-side mirror of a browser pixel event ──
    // Called from every landing page in parallel with the browser fbq() call.
    // Browser sends { event_name, event_id, event_source_url, custom_data,
    // user_data? }; the worker enriches with IP, UA, _fbp/_fbc cookies and
    // POSTs to graph.facebook.com. Meta dedupes browser+server by event_id.
    if (url.pathname === '/api/meta-capi' && request.method === 'POST') {
      return await handleMetaCAPIEvent(request, env, cookies);
    }
    if (url.pathname === '/api/meta-capi' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/create-checkout-session — Stripe Checkout session creator (legacy redirect flow) ──
    if (url.pathname === '/api/create-checkout-session' && request.method === 'POST') {
      return await handleCreateCheckoutSession(request, env);
    }
    if (url.pathname === '/api/create-checkout-session' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/stripe-config — returns publishable key for embedded Stripe Elements ──
    if (url.pathname === '/api/stripe-config' && request.method === 'GET') {
      return jsonResponse({ ok: true, publishable_key: env.STRIPE_PUBLISHABLE_KEY || null, saves_card: env.UPSELL_ENABLED === 'on' });
    }

    // ── /api/paypal-config — returns PayPal client ID + mode for SDK loader ──
    if (url.pathname === '/api/paypal-config' && request.method === 'GET') {
      return jsonResponse({ ok: true, client_id: env.PAYPAL_CLIENT_ID || null, mode: env.PAYPAL_MODE || 'live' });
    }

    // ── /api/paypal-create-order — creates a PayPal order, returns order ID ──
    if (url.pathname === '/api/paypal-create-order' && request.method === 'POST') {
      return await handlePaypalCreateOrder(request, env);
    }
    if (url.pathname === '/api/paypal-create-order' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/paypal-capture-order — captures an approved PayPal order + enrols in WLM ──
    if (url.pathname === '/api/paypal-capture-order' && request.method === 'POST') {
      return await handlePaypalCaptureOrder(request, env);
    }
    if (url.pathname === '/api/paypal-capture-order' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/create-payment-intent — embedded Stripe Elements flow ──
    if (url.pathname === '/api/upsell-offer' && request.method === 'POST') {
      return handleUpsellOffer(request, env);
    }
    if (url.pathname === '/api/upsell-intent' && request.method === 'POST') {
      return handleUpsellIntent(request, env);
    }

    if (url.pathname === '/api/create-payment-intent' && request.method === 'POST') {
      return await handleCreatePaymentIntent(request, env);
    }
    if (url.pathname === '/api/create-payment-intent' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/stripe-webhook — Stripe webhook receiver + WLM enrolment ──
    if (url.pathname === '/api/stripe-webhook' && request.method === 'POST') {
      return await handleStripeWebhook(request, env);
    }

    // ── /api/validate-coupon — Coupon code validator ──
    if (url.pathname === '/api/validate-coupon' && request.method === 'POST') {
      return await handleValidateCoupon(request, env);
    }
    if (url.pathname === '/api/validate-coupon' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── /api/get-order-summary — Order details for thank-you page ──
    if (url.pathname === '/api/get-order-summary' && request.method === 'GET') {
      return await handleGetOrderSummary(url, env);
    }

    // ── /api/affwp-convert-sale — Affiliate sale conversion (post-purchase) ──
    if (url.pathname === '/api/affwp-convert-sale' && request.method === 'POST') {
      return await handleAffwpConvertSale(request, env, cookies);
    }

    // ── /api/fb-click — Meta click-id capture ───────────────
    // The Conversions API can only attribute a sale if it can recognise the person. Hashed
    // email alone matches weakly, so Meta credits fewer conversions than really happened and
    // under-bids the audiences that are working. The strong signal is `fbc`, derived from the
    // fbclid Meta appends to every ad click.
    //
    // The ISSPF dashboard has held the ingest endpoint, the fb_click_ids table and the email
    // join all along. Nothing here ever posted to it: on 2026-10-19 the dashboard reported
    // totalClickIds 0 and 0 of 2 buyers linked to a click, while Urban Sketch — which has the
    // identical mechanism and this same route — reported 38,483 and 83.4%. Every ISSPF
    // Purchase event has gone to Meta on hashed email alone.
    if (url.pathname === '/api/fb-click' && request.method === 'POST') {
      return await relayFbClick(request, env, ctx);
    }
    if (url.pathname === '/api/fb-click' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    // ── LEGACY CHECKOUT SLUG REDIRECTS ──
    // The /smm/ checkout folders were renamed 2026-05-21 from the long
    // *-goalkeeper-coaching slugs to *-checkout. Any ads, emails or bookmarks
    // still pointing at the old slugs land here and get 301'd to the new ones.
    // Query params (utm, affiliate ref, etc.) are preserved.
    const LEGACY_CHECKOUT_SLUGS = {
      '/smm/pro-youth-goalkeeper-coaching':   '/smm/pro-youth-checkout/',
      '/smm/pro-masters-goalkeeper-coaching': '/smm/pro-masters-checkout/',
      // Sales-page slug that was never deployed but was given to the ad team
      // in the 2026-06-18 retargeting handoff. The live page is
      // /pro-youth-goalkeeper-coaching/. Added 2026-09-13.
      '/youth-gk-coaching-course':             '/pro-youth-goalkeeper-coaching/'
    };
    const legacyTarget = LEGACY_CHECKOUT_SLUGS[path];
    if (legacyTarget) {
      const target = new URL(legacyTarget, url.origin);
      url.searchParams.forEach((v, k) => target.searchParams.set(k, v));
      return Response.redirect(target.toString(), 301);
    }


    // ── Step 1: Resolve the response (A/B routing or pass-through) ──
    let response;
    let isNewABAssignment = false;
    let abVariant = null;
    let abCookieName = null;

    abCookieName = AB_TESTS[path];
    if (abCookieName) {
      // Read existing variant from cookie if present
      const cookieMatch = (request.headers.get('cookie') || '')
        .match(new RegExp(`${abCookieName}=([ab])`));
      abVariant = cookieMatch ? cookieMatch[1] : null;

      // Assign new variant 50/50 if no cookie
      if (!abVariant) {
        isNewABAssignment = true;
        abVariant = Math.random() < 0.5 ? 'a' : 'b';
      }

      // Rewrite to variant path. Use canonical extensionless form to avoid
      // Cloudflare Pages 308-redirect loops.
      const targetPath = abVariant === 'b' ? `${path}/variant-b` : `${path}/`;
      const rewriteUrl = new URL(targetPath, url.origin);
      rewriteUrl.search = url.search; // preserve ?a= and other query params
      const rewriteRequest = new Request(rewriteUrl.toString(), request);
      response = await env.ASSETS.fetch(rewriteRequest);
    } else {
      response = await env.ASSETS.fetch(request);
    }

    // ── Step 2: Decide if any post-processing is needed ──
    const refVar = env.AFFWP_REF_VAR || 'a';
    const affiliateId = url.searchParams.get(refVar);
    // Meta sends `utm_campaign`, never a bare `campaign`. Reading only
    // `campaign` is why cached_visits.campaign was empty on 27,941 of 27,941
    // ISSPF visits (measured 2026-09-17, every month since tracking began).
    // The value is Meta's campaign ID, not its name. USC hit the identical
    // bug and fixed it 2026-08-25; this worker never received that fix.
    const campaign = url.searchParams.get('campaign')
      || url.searchParams.get('utm_campaign')
      || '';

    const contentType = response.headers.get('content-type') || '';
    const pathname = url.pathname;
    const isHtmlContent = contentType.includes('text/html');
    const isHtmlPath = pathname.endsWith('/') || pathname.endsWith('.html') || pathname === '';
    const isHtml = isHtmlContent || isHtmlPath;

    const needsAffiliate = affiliateId && isHtml;
    const needsABCookie = isNewABAssignment;

    // Paid traffic carries utm_campaign but NO affiliate ref on the click, so
    // needsAffiliate is false on every Meta click and this handler returned
    // early — meaning affwp_campaign was never set for exactly the traffic we
    // pay for. It matters downstream: the platform falls back to this cookie
    // when the checkout URL itself has no campaign on it (a sale two pages
    // after the landing page), so without it the campaign reaches the VISIT
    // but never the SALE.
    //
    // NO visit is created here: visit creation stays gated on a real affiliate
    // ref below, so affiliate reporting is untouched. Respects
    // AFFWP_CREDIT_LAST the same way the affiliate cookie does — on a
    // first-touch brand an existing campaign cookie is not overwritten.
    const creditLastForCampaign = (env.AFFWP_CREDIT_LAST || 'false') === 'true';
    const needsCampaignCookie =
      campaign && isHtml && !needsAffiliate
      && (creditLastForCampaign || !cookies['affwp_campaign']);

    const needsTracking = isHtmlContent && signalSendIsOn(env);

    if (!needsAffiliate && !needsABCookie && !needsCampaignCookie && !needsTracking) {
      return response;
    }

    // ── Step 3: Build a mutable response so we can attach cookies ──
    const newResponse = new Response(response.body, response);

    // Attach A/B cookie + diagnostic headers
    if (abCookieName) {
      if (needsABCookie) {
        newResponse.headers.append(
          'set-cookie',
          `${abCookieName}=${abVariant}; Path=/; Max-Age=${VARIANT_COOKIE_MAX_AGE}; SameSite=Lax; Secure`
        );
      }
      newResponse.headers.set('x-ab-variant', abVariant);
      newResponse.headers.set('x-ab-test', abCookieName);
    }

    if (needsCampaignCookie) {
      const campaignDays = parseInt(env.AFFWP_COOKIE_DAYS || '365', 10);
      newResponse.headers.append(
        'set-cookie',
        `affwp_campaign=${encodeURIComponent(campaign)}; Path=/; Max-Age=${campaignDays * 86400}; SameSite=Lax; Secure`
      );
    }

    // Attach affiliate cookies + create visit
    if (needsAffiliate) {
      const cookieDays = parseInt(env.AFFWP_COOKIE_DAYS || '365', 10);
      const creditLast = (env.AFFWP_CREDIT_LAST || 'false') === 'true';

      const existingAffiliate = cookies['affwp_affiliate_id'];
      const existingVisit = cookies['affwp_visit_id'];

      // First-touch wins: only track if we have no existing affiliate cookie,
      // or if creditLast is explicitly enabled.
      const shouldTrack = creditLast || !existingAffiliate || !existingVisit;

      if (shouldTrack) {
        const visitId = await createAffiliateVisit(request, url, env, affiliateId, campaign);

        const maxAge = cookieDays * 86400;
        const cookieOpts = `Path=/; Max-Age=${maxAge}; SameSite=Lax`;

        newResponse.headers.append(
          'set-cookie',
          `affwp_affiliate_id=${affiliateId}; ${cookieOpts}`
        );

        if (campaign) {
          newResponse.headers.append(
            'set-cookie',
            `affwp_campaign=${encodeURIComponent(campaign)}; ${cookieOpts}`
          );
        }

        if (visitId) {
          newResponse.headers.append(
            'set-cookie',
            `affwp_visit_id=${visitId}; ${cookieOpts}`
          );
        }

        // Diagnostic header so we can verify in DevTools
        newResponse.headers.set('x-affwp-tracked', `${affiliateId}${visitId ? '/v' + visitId : '/no-visit'}`);
      } else {
        newResponse.headers.set('x-affwp-tracked', `skip-existing-${existingAffiliate}`);
      }
    }

    return needsTracking ? addSignalSend(newResponse, path) : newResponse;
  },
};


// ─────────────────────────────────────────────────────────────
// SIGNALSEND TRACKING (same approach as urban-sketch-landing-pages)
// ─────────────────────────────────────────────────────────────

/** Off unless SF_TRACKING_TAG is exactly "on", so a missing or mistyped setting never starts tracking. */
function signalSendIsOn(env) {
  return String(env.SF_TRACKING_TAG || '').trim().toLowerCase() === 'on';
}

const SF_TAG = '<!-- SignalSend Tracking --><script src="https://signals.isspf.com/static/js/sf-track.js" '
  + 'data-sf-consent="policy" data-sf-consent-cookie="isspf_go_tracking_denied=1" '
  + 'data-sf-attribution="auto" data-sf-attribution-endpoint="https://signals.isspf.com/track/v2/events" '
  + 'data-sf-link-domains="go.isspf.com,learn.isspf.com,www.isspf.com" async></script><!-- End SignalSend -->';

const SF_CHOICES = `<details id="sf-privacy" style="padding:1rem;text-align:center;font-size:13px;background:#0a0a0a;color:#b5b5b5">
  <summary style="cursor:pointer">Tracking choices</summary>
  <label><input type="checkbox" disabled> Don't track my visits to this site</label>
  <p role="status"></p>
  <a href="https://www.isspf.com/privacy/" style="color:inherit">Privacy policy</a>
  <script src="/shared/signalsend-privacy.js" defer></script>
</details>`;

function addSignalSend(response, path) {
  // The page a buyer sees after paying keeps the tracking but not the control, as on Urban Sketch.
  const showChoices = !path.startsWith('/smm/thank-you');
  return new HTMLRewriter()
    .on('head', { element(el) { el.append(SF_TAG, { html: true }); } })
    .on('body', { element(el) { if (showChoices) el.append(SF_CHOICES, { html: true }); } })
    .transform(response);
}

/** SignalSend finds this on the payment and links the sale to the visit. Anything malformed is left off. */
function appendSignalSendCheckout(form, body) {
  const id = body.sf_checkout;
  if (typeof id === 'string' && /^sfc_[0-9a-f]{32}$/.test(id)) form.append('metadata[sf_checkout]', id);
}


// ─────────────────────────────────────────────────────────────
// AFFILIATE CONVERSION HANDLER
// ─────────────────────────────────────────────────────────────

/** Reports other than the goalkeeper one, so their leads are never counted as goalkeeper leads. */
const LEAD_REPORTS = {
  'good-soccer-session': { context: 'coaching-session-lead', description: 'Good Soccer Session opt-in' }
};

/**
 * Convert the current visitor's tracked visit into a referral.
 * Called from /gk-report/check-inbox/ after a successful opt-in.
 *
 * Returns JSON describing the outcome:
 *   { ok: true, referral_id, affiliate_id, visit_id }      — success
 *   { ok: true, skipped: 'no-affiliate' }                  — visitor isn't affiliate-attributed
 *   { ok: false, error: '...' }                            — API call failed
 */
async function handleAffiliateConvert(request, env, cookies) {
  const affiliateId = cookies['affwp_affiliate_id'];
  const visitId = cookies['affwp_visit_id'];

  // No affiliate cookie = visitor wasn't referred. Return ok with skipped reason.
  if (!affiliateId) {
    return jsonResponse({ ok: true, skipped: 'no-affiliate' });
  }

  const parentUrl = (env.AFFWP_PARENT_URL || '').replace(/\/$/, '');
  const publicKey = env.AFFWP_PUBLIC_KEY || '';
  const token = env.AFFWP_TOKEN || '';
  const referralType = env.AFFWP_LEAD_TYPE || 'opt-in';
  // Which report was asked for. Anything unknown counts as the goalkeeper report, as it always has.
  const asked = await request.json().catch(() => null);
  const lead = LEAD_REPORTS[asked && asked.report] || {};
  const referralContext = lead.context || env.AFFWP_LEAD_CONTEXT || 'gk-report-lead';
  const referralDescription = lead.description || env.AFFWP_LEAD_DESCRIPTION || 'Goalkeeper Science Report opt-in';

  if (!parentUrl || !publicKey || !token) {
    return jsonResponse({ ok: false, error: 'missing-config' }, 500);
  }

  try {
    const apiParams = new URLSearchParams({
      affiliate_id: affiliateId,
      amount: '0',
      type: referralType,
      context: referralContext,
      description: referralDescription,
      status: 'unpaid',
    });
    if (visitId) {
      apiParams.set('visit_id', visitId);
    }

    const apiUrl = `${parentUrl}/wp-json/affwp/v1/referrals?${apiParams.toString()}`;
    const authHeader = 'Basic ' + btoa(`${publicKey}:${token}`);

    const apiResponse = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: '',
    });

    const responseText = await apiResponse.text();

    if (!apiResponse.ok) {
      console.error('[AffWP convert] API error:', apiResponse.status, responseText.substring(0, 300));
      return jsonResponse({
        ok: false,
        error: 'api-error',
        status: apiResponse.status,
        body: responseText.substring(0, 300),
      }, 502);
    }

    let referralId = null;
    try {
      const data = JSON.parse(responseText);
      referralId = data.referral_id || data.id || null;
    } catch (parseErr) {
      console.error('[AffWP convert] Failed to parse API response:', parseErr.message);
    }

    return jsonResponse({
      ok: true,
      referral_id: referralId,
      affiliate_id: affiliateId,
      visit_id: visitId || null,
    });
  } catch (err) {
    console.error('[AffWP convert] Request failed:', err.message);
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store',
    },
  });
}


// ─────────────────────────────────────────────────────────────
// AFFILIATE TRACKING HELPER
// ─────────────────────────────────────────────────────────────

/**
 * Create a visit via AffiliateWP REST API. Returns visit_id or null.
 */
async function createAffiliateVisit(request, url, env, affiliateId, campaign) {
  const parentUrl = (env.AFFWP_PARENT_URL || '').replace(/\/$/, '');
  const publicKey = env.AFFWP_PUBLIC_KEY || '';
  const token = env.AFFWP_TOKEN || '';

  if (!parentUrl || !publicKey || !token) {
    console.error('[AffWP] Missing environment variables - cannot track visit');
    return null;
  }

  const visitorIp = request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || '0.0.0.0';

  // KEEP THE QUERY STRING. Dropping it is why only 0.6% of ISSPF visits
  // carried one (159 of 27,941, measured 2026-09-17) — the ad tags were on
  // the click all along; this line removed them before the visit was
  // recorded. USC spent two sessions concluding no ad tag could ever reach
  // the dashboard before finding the same line.
  const landingUrl = url.href;
  const referrer = request.headers.get('referer') || '';

  try {
    const apiParams = new URLSearchParams({
      affiliate_id: affiliateId,
      ip: visitorIp,
      url: landingUrl,
      campaign: campaign,
      referrer: referrer,
    });

    const apiUrl = `${parentUrl}/wp-json/affwp/v1/visits?${apiParams.toString()}`;
    const authHeader = 'Basic ' + btoa(`${publicKey}:${token}`);

    const apiResponse = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: '',
    });

    const responseText = await apiResponse.text();

    if (apiResponse.ok) {
      try {
        const data = JSON.parse(responseText);
        return data.visit_id || data.id || null;
      } catch (parseErr) {
        console.error('[AffWP] Failed to parse API response:', parseErr.message);
      }
    } else {
      console.error('[AffWP] API error:', apiResponse.status, responseText.substring(0, 300));
    }
  } catch (err) {
    console.error('[AffWP] API request failed:', err.message);
  }

  return null;
}


// ─────────────────────────────────────────────────────────────
// META CONVERSIONS API HANDLER
// ─────────────────────────────────────────────────────────────

/**
 * Forward a single browser-fired pixel event to Meta CAPI server-side.
 * Browser sends a JSON body shaped:
 *   {
 *     event_name:        'PageView' | 'Lead' | 'ViewContent' | 'InitiateCheckout' | ...
 *     event_id:          UUID (must match the eventID passed to fbq for dedupe)
 *     event_source_url:  full URL of the page that fired the event
 *     custom_data:       object — content_name, content_category, content_ids, value, currency, etc.
 *     user_data:         optional — { email, phone, first_name, last_name } in plaintext;
 *                        worker hashes before forwarding
 *   }
 *
 * Returns:
 *   { ok: true, event_name, event_id, fbtrace_id }   — forwarded successfully
 *   { ok: false, error: '...' }                      — config or upstream error
 */
async function handleMetaCAPIEvent(request, env, cookies) {
  const pixelId = env.META_PIXEL_ID || '';
  const accessToken = env.META_CAPI_ACCESS_TOKEN || '';

  if (!pixelId || !accessToken) {
    console.error('[Meta CAPI] Missing META_PIXEL_ID or META_CAPI_ACCESS_TOKEN');
    return jsonResponse({ ok: false, error: 'missing-config' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonResponse({ ok: false, error: 'invalid-json' }, 400);
  }

  const eventName = body.event_name;
  if (!eventName || typeof eventName !== 'string') {
    return jsonResponse({ ok: false, error: 'missing-event-name' }, 400);
  }

  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || '';
  const userAgent = request.headers.get('user-agent') || '';
  const fbp = cookies['_fbp'] || '';
  const fbc = cookies['_fbc'] || '';

  // user_data: required by Meta for matching. fbp/fbc when present give the
  // best match quality; IP+UA is the fallback.
  const ud = {
    client_ip_address: ip,
    client_user_agent: userAgent,
  };
  if (fbp) ud.fbp = fbp;
  if (fbc) ud.fbc = fbc;

  // Hash any PII the browser passed (lowercase + trim before SHA-256).
  if (body.user_data && typeof body.user_data === 'object') {
    const u = body.user_data;
    if (u.email && typeof u.email === 'string') {
      ud.em = [await sha256(u.email.trim().toLowerCase())];
    }
    if (u.phone && typeof u.phone === 'string') {
      ud.ph = [await sha256(u.phone.replace(/[^0-9]/g, ''))];
    }
    if (u.first_name && typeof u.first_name === 'string') {
      ud.fn = [await sha256(u.first_name.trim().toLowerCase())];
    }
    if (u.last_name && typeof u.last_name === 'string') {
      ud.ln = [await sha256(u.last_name.trim().toLowerCase())];
    }
  }

  const eventPayload = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: body.event_id || undefined,
      event_source_url: body.event_source_url || request.headers.get('referer') || '',
      action_source: 'website',
      user_data: ud,
      custom_data: (body.custom_data && typeof body.custom_data === 'object') ? body.custom_data : {},
    }],
  };

  if (env.META_TEST_EVENT_CODE) {
    eventPayload.test_event_code = env.META_TEST_EVENT_CODE;
  }

  try {
    const apiUrl = `https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`;
    const apiResponse = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(eventPayload),
    });
    const responseText = await apiResponse.text();

    if (!apiResponse.ok) {
      console.error('[Meta CAPI] API error:', apiResponse.status, responseText.substring(0, 300));
      return jsonResponse({
        ok: false,
        error: 'api-error',
        status: apiResponse.status,
        body: responseText.substring(0, 300),
      }, 502);
    }

    let fbtraceId = null;
    try {
      const data = JSON.parse(responseText);
      fbtraceId = data.fbtrace_id || null;
    } catch (parseErr) {
      // Ignore — graph API normally returns valid JSON, but missing one is non-fatal
    }

    return jsonResponse({
      ok: true,
      event_name: eventName,
      event_id: body.event_id || null,
      fbtrace_id: fbtraceId,
    });
  } catch (err) {
    console.error('[Meta CAPI] Request failed:', err.message);
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}


// ─────────────────────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────────────────────

function parseCookies(cookieStr) {
  const cookies = {};
  if (!cookieStr) return cookies;
  cookieStr.split(';').forEach(pair => {
    const [name, ...rest] = pair.trim().split('=');
    if (name) {
      cookies[name.trim()] = decodeURIComponent(rest.join('=').trim());
    }
  });
  return cookies;
}


// ─────────────────────────────────────────────────────────────
// CHECKOUT + WISHLIST MEMBER CONFIG
// ─────────────────────────────────────────────────────────────

/**
 * Course → WishlistMember level mapping + Stripe metadata.
 * Neil edits this directly when level IDs are confirmed in WP admin.
 * Stripe doesn't need price IDs because we send the amount inline per-currency
 * (Stripe accepts ad-hoc prices via price_data on Checkout Session creation).
 */
const COURSE_CONFIG = {
  'pro-youth-gk': {
    name: 'Pro-Youth Goalkeeper Coaching Science',
    description: 'Professional Certificate in Goalkeeper Coaching Science (Pro-Youth Level) — 10 modules, 9 faculty.',
    wlm_level_env: 'WLM_LEVEL_PRO_YOUTH',
    statement_descriptor: 'ISSPF-GKYSMM', // appears on buyer's bank statement (max 22 chars)
    prices: {
      // currency: amount in smallest unit (pence/cents). Coupon (e.g. GKSCIENCE25)
      // discounts this server-side before sending to Stripe.
      gbp: 24900,
      usd: 29900,
      eur: 29900,
      aud: 47900,
      cad: 47900,
      myr: 129900,
      zar: 459900
    },
    workbook: {
      name: 'Pro-Youth Goalkeeper Science Workbook',
      description: 'Printed companion to the Pro-Youth course — shipped to your door. Chapter summaries, training prompts, weekly planning, reflection questions.',
      wlm_level_env: 'WLM_LEVEL_WORKBOOK_YOUTH',
      statement_descriptor: 'ISSPF-GKYW', // for future standalone workbook checkout; bundled bumps use the course descriptor
      // Prices in smallest currency unit. Confirmed against WLM Edit Forms 2026-05-20.
      // UK £39.99 / US $49.99 / EUR €44.99 / AU $74.99 / CA $74.99 / MY RM199 / ZA R799
      prices: { gbp: 3999, usd: 4999, eur: 4499, aud: 7499, cad: 7499, myr: 19900, zar: 79900 }
    }
  },
  'senior-pro-masters-gk': {
    name: 'Senior Pro Masters Goalkeeper Coaching Science',
    description: 'Professional Certificate in Goalkeeper Coaching Science (Senior Pro Masters Level) — 19 modules, 14 faculty.',
    wlm_level_env: 'WLM_LEVEL_SENIOR',
    statement_descriptor: 'ISSPF-GKSSMM', // appears on buyer's bank statement (max 22 chars)
    prices: {
      gbp: 32900,
      usd: 44900,
      eur: 35900,
      aud: 65900,
      cad: 65900,
      myr: 169900,
      zar: 699900
    },
    workbook: {
      name: 'Senior Pro Masters Goalkeeper Science Workbook',
      description: 'Printed companion to the Senior Pro Masters course — shipped to your door. Chapter summaries, match-day prompts, weekly planning, reflection questions.',
      wlm_level_env: 'WLM_LEVEL_WORKBOOK_SENIOR',
      statement_descriptor: 'ISSPF-GKSW', // for future standalone workbook checkout; bundled bumps use the course descriptor
      // Confirmed against WLM Edit Forms 2026-05-20.
      // UK £49.99 / US $69.99 / EUR €59.99 / AU $94.99 / CA $94.99 / MY RM259 / ZA R999
      prices: { gbp: 4999, usd: 6999, eur: 5999, aud: 9499, cad: 9499, myr: 25900, zar: 99900 }
    }
  },
  // Added 2026-12-30. No workbook and no discount codes on this course.
  // The LMS must know the key 'modern-soccer-coaching' (EXTERNAL_PRODUCTS) before this goes live.
  'modern-soccer-coaching': {
    name: 'Certificate in Modern Soccer Coaching',
    description: 'Certificate in Modern Soccer Coaching: six online modules.',
    sales_switch: 'COACHING_SALES', // no payment is taken until this is 'on' in wrangler.jsonc
    statement_descriptor: 'ISSPF-FMCSMM', // SMM marks an ad sale
    prices: { gbp: 9900, usd: 12900, eur: 11900, aud: 18900, cad: 18900, myr: 53900, zar: 214900 },
    workbook: {
      name: 'The Ultimate Soccer Coaching Manual',
      description: 'Printed workbook for the Certificate in Modern Soccer Coaching, posted to your door.',
      statement_descriptor: 'ISSPF-FMCW',
      prices: { gbp: 3999, usd: 4999, eur: 4499, aud: 7499, cad: 7499, myr: 19900, zar: 79900 }
    }
  },
  // Offered only on /smm/add-game-model/, straight after another course is paid for.
  // upsell_only: refused by every endpoint unless a paid order is shown first.
  // The LMS must know the key 'game-model-upsell' (EXTERNAL_PRODUCTS) before UPSELL_ENABLED is set.
  'game-model-upsell': {
    name: 'Foundation Certificate in Soccer Coaching, Periodisation and Game Model Development',
    description: 'Foundation Certificate in Soccer Coaching, Periodisation and Game Model Development.',
    statement_descriptor: 'ISSPF-FCPSMM',
    upsell_only: true,
    prices: { gbp: 9900, usd: 12900, eur: 11900, aud: 18900, cad: 18900, myr: 53900, zar: 214900 },
    workbook: {
      name: 'Game Model course workbook',
      description: 'Printed workbook for the Foundation Certificate, posted to your door.',
      statement_descriptor: 'ISSPF-FCPW',
      prices: { gbp: 3999, usd: 4999, eur: 4499, aud: 7499, cad: 7499, myr: 19900, zar: 79900 }
    }
  }
};

/** Which course is offered after which. Switched on by UPSELL_ENABLED = 'on'. */
const UPSELL_AFTER = {
  'pro-youth-gk': 'game-model-upsell',
  'senior-pro-masters-gk': 'game-model-upsell',
  'modern-soccer-coaching': 'game-model-upsell'
};
const UPSELL_WINDOW_SECONDS = 2 * 60 * 60;

function upsellFor(env, courseId) {
  return env.UPSELL_ENABLED === 'on' ? (UPSELL_AFTER[courseId] || null) : null;
}

async function stripeCall(env, method, path, params, idempotencyKey) {
  const headers = { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const resp = await fetch('https://api.stripe.com/v1/' + path, {
    method, headers, body: params ? new URLSearchParams(params).toString() : undefined
  });
  return { ok: resp.ok, data: await resp.json() };
}

/**
 * The order the buyer has just paid for, checked with Stripe or PayPal.
 * The browser must hold the first payment's client secret (card) or the PayPal
 * order id, so nobody can charge a card by guessing a payment id.
 * Returns null unless it is paid, recent, and has an offer after it.
 */
async function paidOrder(env, body) {
  const now = Math.floor(Date.now() / 1000);
  if (body.payment_intent) {
    const id = String(body.payment_intent);
    if (!/^pi_[A-Za-z0-9]+$/.test(id)) return null;
    const { ok, data } = await stripeCall(env, 'GET', 'payment_intents/' + id + '?expand[]=payment_method');
    if (!ok || data.status !== 'succeeded') return null;
    if (!constantTimeEquals(String(data.client_secret || ''), String(body.client_secret || ''))) return null;
    if (now - data.created > UPSELL_WINDOW_SECONDS) return null;
    const md = data.metadata || {};
    const offer = upsellFor(env, md.course_id);
    if (!offer) return null;
    return { method: 'card', id, offer, currency: data.currency, email: md.email, md,
             customer: data.customer, payment_method: data.payment_method, shipping: data.shipping };
  }
  if (body.paypal_order) {
    const id = String(body.paypal_order);
    if (!/^[A-Z0-9]{10,32}$/.test(id)) return null;
    const token = await paypalAccessToken(env);
    const resp = await fetch(paypalBase(env) + '/v2/checkout/orders/' + id, { headers: { 'Authorization': 'Bearer ' + token } });
    if (!resp.ok) return null;
    const data = await resp.json();
    const unit = data.purchase_units?.[0];
    const capture = unit?.payments?.captures?.[0];
    if (data.status !== 'COMPLETED' || capture?.status !== 'COMPLETED') return null;
    if (now - Date.parse(capture.create_time) / 1000 > UPSELL_WINDOW_SECONDS) return null;
    const custom = (capture.custom_id || unit.custom_id || '').split('|');
    const offer = upsellFor(env, custom[0]);
    if (!offer) return null;
    return { method: 'paypal', id, offer, currency: String(capture.amount?.currency_code || '').toLowerCase(),
             email: custom[3] || data.payer?.email_address || '', md: { course_id: custom[0], bump: custom[1] } };
  }
  return null;
}

/** What to show on the offer page: prices in the currency they paid in, and the card to be charged. */
async function handleUpsellOffer(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }
  const order = await paidOrder(env, body);
  if (!order) return jsonResponse({ ok: false, error: 'no-offer' }, 404);
  const course = COURSE_CONFIG[order.offer];
  const card = order.payment_method?.card;
  return jsonResponse({
    ok: true, method: order.method, bought: order.md.course_id, bought_book: order.md.bump === '1',
    has_address: !!(order.shipping?.address?.line1 || order.payment_method?.billing_details?.address?.line1), course_id: order.offer, currency: order.currency,
    price: course.prices[order.currency], workbook: course.workbook.prices[order.currency],
    one_click: !!(order.customer && card), card: card ? { brand: card.brand, last4: card.last4 } : null
  });
}

/**
 * Card buyers: prepare one payment for the add-on on the card they just used.
 * One payment per first order (idempotency key), so two clicks can't charge twice.
 * The page then confirms it, which lets the bank ask for its own check if it wants one.
 */
async function handleUpsellIntent(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }
  const order = await paidOrder(env, body);
  if (!order || order.method !== 'card') return jsonResponse({ ok: false, error: 'no-offer' }, 404);
  if (!order.customer || !order.payment_method?.id) return jsonResponse({ ok: false, error: 'card-not-saved' }, 409);

  const course = COURSE_CONFIG[order.offer];
  const price = course.prices[order.currency];
  const book = course.workbook.prices[order.currency];
  if (!price || !book) return jsonResponse({ ok: false, error: 'unsupported-currency' }, 400);
  // A printed book needs somewhere to go: the address given at the checkout, or one typed on the offer page.
  // It goes on this payment too, because that's the one the team's workbook email is made from.
  const bump = body.bump === true;
  const typed = {};
  const given = order.shipping?.address;
  if (bump && (given?.line1 || !order.payment_method.billing_details?.address?.line1)) {
    const a = given?.line1 ? given : body.address || {}, clean = v => String(v || '').trim().substring(0, 200);
    if (!clean(a.line1) || !clean(a.city) || !/^[A-Z]{2}$/.test(clean(a.country))) return jsonResponse({ ok: false, error: 'missing-address' }, 400);
    typed['shipping[name]'] = (given?.line1 && order.shipping.name) || [order.md.first_name, order.md.last_name].filter(Boolean).join(' ').trim() || order.email;
    for (const k of ['line1', 'city', 'postal_code', 'country']) if (clean(a[k])) typed['shipping[address][' + k + ']'] = clean(a[k]);
  }
  const customer = typeof order.customer === 'string' ? order.customer : order.customer.id;

  const made = await stripeCall(env, 'POST', 'payment_intents', {
    amount: String(price), currency: order.currency, customer,
    'payment_method_types[]': 'card', description: course.name,
    'metadata[upsell_of]': order.id
  }, 'upsell-' + order.id);
  if (!made.ok) {
    console.error('[Upsell] create failed', JSON.stringify(made.data).substring(0, 400));
    return jsonResponse({ ok: false, error: 'stripe-error' }, 502);
  }

  const current = await stripeCall(env, 'GET', 'payment_intents/' + made.data.id);
  if (current.data.status === 'succeeded') return jsonResponse({ ok: true, already_paid: true });
  const md = order.md;
  const set = await stripeCall(env, 'POST', 'payment_intents/' + made.data.id, {
    amount: String(price + (bump ? book : 0)),
    payment_method: order.payment_method.id,
    receipt_email: order.email,
    description: course.name + (bump ? ' + Workbook' : ''),
    statement_descriptor_suffix: 'FCPSMM',
    'metadata[course_id]': order.offer,
    'metadata[Statement Descriptor]': course.statement_descriptor,
    'metadata[bump]': bump ? '1' : '0',
    'metadata[currency]': order.currency,
    'metadata[email]': order.email,
    'metadata[first_name]': md.first_name || '',
    'metadata[last_name]': md.last_name || '',
    'metadata[unit_amount]': String(price),
    'metadata[bump_amount]': String(bump ? book : 0),
    ...typed
  });
  if (!set.ok) {
    console.error('[Upsell] update failed', JSON.stringify(set.data).substring(0, 400));
    return jsonResponse({ ok: false, error: 'stripe-error' }, 502);
  }
  return jsonResponse({ ok: true, client_secret: set.data.client_secret, payment_method: order.payment_method.id });
}

/**
 * Discount codes live in the ISSPF LMS console (Console > Discount codes), not
 * here (3 Dec 2026). Every check asks the LMS: POST {LMS_COUPON_URL} with the
 * same bearer key as the enrolment call. The LMS says whether the code is in
 * date, not used up and good for this product, and gives the percent.
 * The answer is never cached, so a code staff stop or end in the console stops
 * working here straight away. If the LMS cannot be reached the code is refused
 * (the buyer can still pay full price, or try again): there is no second list
 * here to drift out of step with the console.
 *
 * Returns { ok: true, percent, code } or { ok: false, message }.
 */
async function resolveCoupon(env, code, courseId) {
  code = String(code || '').trim().toUpperCase();
  if (!code) return { ok: false, message: 'No code provided' };
  const url = env.LMS_COUPON_URL ||
    (env.LMS_SALE_URL || '').replace(/external-sale\/?$/, 'external-coupon/');
  const key = env.LMS_SALE_KEY || '';
  if (!url || !key || !COURSE_CONFIG[courseId]) {
    return { ok: false, message: 'Code not valid for this course' };
  }
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json',
                 'Accept': 'application/json' },
      body: JSON.stringify({ code: code, product: courseId }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error('lms ' + resp.status);
    if (data.ok && Number(data.percent) > 0 && Number(data.percent) <= 100) {
      return { ok: true, percent: Number(data.percent), code: String(data.code || code).toUpperCase() };
    }
    return { ok: false, message: data.message || 'Code not recognised' };
  } catch (err) {
    console.error('[Coupon] LMS check failed:', err.message);
    return { ok: false, message: "We couldn't check that code just now. Please try again in a minute." };
  }
}


// ─────────────────────────────────────────────────────────────
// STRIPE CHECKOUT SESSION CREATION
// ─────────────────────────────────────────────────────────────

async function handleCreateCheckoutSession(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }

  const courseId = String(body.course_id || '').trim();
  const currency = String(body.currency || '').trim().toLowerCase();
  const bump = !!body.bump;
  const couponCode = body.coupon ? String(body.coupon).trim().toUpperCase() : null;

  const course = COURSE_CONFIG[courseId];
  if (!course || course.upsell_only) return jsonResponse({ ok: false, error: 'unknown-course' }, 400);
  if (course.sales_switch && env[course.sales_switch] !== 'on') return jsonResponse({ ok: false, error: 'not-on-sale-yet' }, 403);

  const priceRow = course.prices[currency];
  if (!priceRow) return jsonResponse({ ok: false, error: 'unsupported-currency' }, 400);

  // Apply coupon if valid
  let unitAmount = priceRow.unit;
  let appliedCoupon = null;
  if (couponCode) {
    const coupon = await resolveCoupon(env, couponCode, courseId);
    if (coupon.ok) {
      unitAmount = Math.round(unitAmount * (1 - coupon.percent / 100));
      appliedCoupon = coupon.code;
    }
  }

  const lineItems = [
    {
      price_data: {
        currency: currency,
        product_data: {
          name: course.name,
          description: course.description
        },
        unit_amount: unitAmount
      },
      quantity: 1
    }
  ];

  if (bump && course.workbook && course.workbook.prices[currency]) {
    lineItems.push({
      price_data: {
        currency: currency,
        product_data: {
          name: course.workbook.name,
          description: course.workbook.description
        },
        unit_amount: course.workbook.prices[currency]
      },
      quantity: 1
    });
  }

  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!stripeSecret) return jsonResponse({ ok: false, error: 'stripe-not-configured' }, 500);

  const origin = new URL(request.url).origin;
  // After payment: our thank-you page (the LMS enrols the buyer from the webhook)
  const successUrl = `${origin}/smm/thank-you/?session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = `${origin}/smm/${courseIdToSlug(courseId)}/`;

  // Build Stripe Checkout Session via API
  const form = new URLSearchParams();
  form.append('mode', 'payment');
  form.append('payment_method_types[]', 'card');
  form.append('success_url', successUrl);
  form.append('cancel_url', cancelUrl);
  form.append('customer_creation', 'always');
  form.append('billing_address_collection', 'required');
  form.append('allow_promotion_codes', 'false');
  form.append('metadata[course_id]', courseId);
  if (course.statement_descriptor) form.append('metadata[Statement Descriptor]', course.statement_descriptor);
  form.append('metadata[bump]', bump ? '1' : '0');
  form.append('metadata[coupon]', appliedCoupon || '');
  form.append('metadata[currency]', currency);

  // When workbook bump is in cart, collect shipping address (physical product, shipped).
  // Country list mirrors the geoip-supported markets in the checkout page.
  if (bump) {
    const SHIPPING_COUNTRIES = [
      'GB','IM','JE','GG','US','AU','CA',
      'AT','BE','CY','DE','DK','EE','FI','FR','GR','IS','IE','IT',
      'LV','LT','LU','NL','NO','PT','SK','SI','ES',
      'MY','ZA'
    ];
    SHIPPING_COUNTRIES.forEach(c => form.append('shipping_address_collection[allowed_countries][]', c));
  }
  if (body.affwp_affiliate_id) form.append('metadata[affwp_affiliate_id]', String(body.affwp_affiliate_id));
  if (body.affwp_visit_id) form.append('metadata[affwp_visit_id]', String(body.affwp_visit_id));
  if (body.fbp) form.append('metadata[fbp]', String(body.fbp));
  if (body.fbc) form.append('metadata[fbc]', String(body.fbc));

  lineItems.forEach((li, idx) => {
    form.append(`line_items[${idx}][quantity]`, String(li.quantity));
    form.append(`line_items[${idx}][price_data][currency]`, li.price_data.currency);
    form.append(`line_items[${idx}][price_data][product_data][name]`, li.price_data.product_data.name);
    form.append(`line_items[${idx}][price_data][product_data][description]`, li.price_data.product_data.description);
    form.append(`line_items[${idx}][price_data][unit_amount]`, String(li.price_data.unit_amount));
  });

  try {
    const stripeResp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + stripeSecret,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    const stripeData = await stripeResp.json();
    if (!stripeResp.ok || !stripeData.url) {
      console.error('[Stripe] Session creation failed:', JSON.stringify(stripeData).substring(0, 500));
      return jsonResponse({ ok: false, error: stripeData.error?.message || 'stripe-error' }, 502);
    }
    return jsonResponse({ ok: true, url: stripeData.url, session_id: stripeData.id });
  } catch (err) {
    console.error('[Stripe] Request failed:', err.message);
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}

function courseIdToSlug(courseId) {
  const map = {
    'pro-youth-gk': 'pro-youth-checkout',
    'senior-pro-masters-gk': 'pro-masters-checkout',
    'modern-soccer-coaching': 'modern-soccer-coaching-checkout'
  };
  return map[courseId] || 'pro-youth-checkout';
}



// ─────────────────────────────────────────────────────────────
// STRIPE PAYMENT INTENT (embedded Elements flow)
// ─────────────────────────────────────────────────────────────

async function handleCreatePaymentIntent(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }

  const courseId = String(body.course_id || '').trim();
  const currency = String(body.currency || '').trim().toLowerCase();
  const bump = !!body.bump;
  const couponCode = body.coupon ? String(body.coupon).trim().toUpperCase() : null;
  const email = String(body.email || '').trim();
  const firstName = String(body.first_name || '').trim();
  const lastName = String(body.last_name || '').trim();

  if (!email) return jsonResponse({ ok: false, error: 'missing-email' }, 400);

  const course = COURSE_CONFIG[courseId];
  if (!course || course.upsell_only) return jsonResponse({ ok: false, error: 'unknown-course' }, 400);
  if (course.sales_switch && env[course.sales_switch] !== 'on') return jsonResponse({ ok: false, error: 'not-on-sale-yet' }, 403);
  const basePrice = course.prices[currency];
  if (!basePrice) return jsonResponse({ ok: false, error: 'unsupported-currency' }, 400);

  // Apply coupon
  let unitAmount = basePrice;
  let appliedCoupon = null;
  if (couponCode) {
    const coupon = await resolveCoupon(env, couponCode, courseId);
    if (coupon.ok) {
      unitAmount = Math.round(unitAmount * (1 - coupon.percent / 100));
      appliedCoupon = coupon.code;
    }
  }

  // Add bump
  let total = unitAmount;
  let bumpAmount = 0;
  if (bump && course.workbook && course.workbook.prices[currency]) {
    bumpAmount = course.workbook.prices[currency];
    total += bumpAmount;
  }

  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!stripeSecret) return jsonResponse({ ok: false, error: 'stripe-not-configured' }, 500);

  // Build PaymentIntent request
  const form = new URLSearchParams();
  form.append('amount', String(total));
  form.append('currency', currency);
  form.append('receipt_email', email);
  form.append('description', course.name + (bump ? ' + Workbook' : ''));
  form.append('automatic_payment_methods[enabled]', 'true');
  form.append('automatic_payment_methods[allow_redirects]', 'never');
  if (course.statement_descriptor) {
    form.append('statement_descriptor', course.statement_descriptor);
  }

  // Where another course is offered next, keep the card so it can be added in one click.
  // If Stripe can't make the customer the sale still goes ahead, just without the offer.
  let offerNext = false;
  if (upsellFor(env, courseId)) {
    try {
      const made = await stripeCall(env, 'POST', 'customers', {
        email, name: (firstName + ' ' + lastName).trim(), 'metadata[source]': 'go.isspf.com'
      });
      if (made.ok && made.data.id) {
        form.append('customer', made.data.id);
        form.append('setup_future_usage', 'on_session');
        offerNext = true;
      }
    } catch (e) { console.error('[Upsell] customer not made', e.message); }
  }

  // Metadata — read by the webhook to enrol the buyer in WLM
  form.append('metadata[course_id]', courseId);
  if (course.statement_descriptor) form.append('metadata[Statement Descriptor]', course.statement_descriptor);
  form.append('metadata[bump]', bump ? '1' : '0');
  form.append('metadata[coupon]', appliedCoupon || '');
  form.append('metadata[currency]', currency);
  form.append('metadata[email]', email);
  form.append('metadata[first_name]', firstName);
  form.append('metadata[last_name]', lastName);
  form.append('metadata[unit_amount]', String(unitAmount));
  form.append('metadata[bump_amount]', String(bumpAmount));
  appendSignalSendCheckout(form, body);
  if (body.affwp_affiliate_id) form.append('metadata[affwp_affiliate_id]', String(body.affwp_affiliate_id));
  if (body.affwp_visit_id) form.append('metadata[affwp_visit_id]', String(body.affwp_visit_id));
  if (body.fbp) form.append('metadata[fbp]', String(body.fbp));
  if (body.fbc) form.append('metadata[fbc]', String(body.fbc));

  try {
    const resp = await fetch('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + stripeSecret,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    const data = await resp.json();
    if (!resp.ok || !data.client_secret) {
      console.error('[Stripe PI] Create failed:', JSON.stringify(data).substring(0, 500));
      return jsonResponse({ ok: false, error: data.error?.message || 'stripe-error' }, 502);
    }
    return jsonResponse({
      ok: true,
      client_secret: data.client_secret,
      payment_intent_id: data.id,
      offer_next: offerNext,
      amount: total,
      currency: currency
    });
  } catch (err) {
    console.error('[Stripe PI] Request failed:', err.message);
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}


// ─────────────────────────────────────────────────────────────
// PAYPAL (Smart Buttons — create + capture)
// ─────────────────────────────────────────────────────────────

/**
 * PayPal API base. Switch by env.PAYPAL_MODE = 'sandbox' | 'live' (default live).
 */
function paypalBase(env) {
  return (env.PAYPAL_MODE === 'sandbox')
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com';
}

/**
 * Fetch a fresh OAuth access token (valid ~9h, but we don't cache — Worker reqs are short-lived).
 */
async function paypalAccessToken(env) {
  const clientId = env.PAYPAL_CLIENT_ID;
  const clientSecret = env.PAYPAL_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('paypal-not-configured');
  const resp = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + btoa(`${clientId}:${clientSecret}`),
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) throw new Error('paypal-auth-failed: ' + JSON.stringify(data).substring(0, 200));
  return data.access_token;
}

/**
 * Build the amount string PayPal expects ("49.00" not 4900 cents).
 * PayPal accepts decimal amounts for currencies it supports.
 */
function paypalAmount(amountSmallestUnit, currency) {
  // For zero-decimal currencies (JPY etc) PayPal doesn't use decimals.
  // The currencies we support (gbp, usd, eur, aud, cad, myr, zar) are all 2-decimal.
  return (amountSmallestUnit / 100).toFixed(2);
}

async function handlePaypalCreateOrder(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }

  const courseId = String(body.course_id || '').trim();
  const currency = String(body.currency || '').trim().toLowerCase();
  const bump = !!body.bump;
  const couponCode = body.coupon ? String(body.coupon).trim().toUpperCase() : null;
  let email = String(body.email || '').trim();
  const firstName = String(body.first_name || '').trim();
  const lastName = String(body.last_name || '').trim();

  if (!email && !body.upsell_of) return jsonResponse({ ok: false, error: 'missing-email' }, 400);

  const course = COURSE_CONFIG[courseId];
  if (!course) return jsonResponse({ ok: false, error: 'unknown-course' }, 400);
  if (course.sales_switch && env[course.sales_switch] !== 'on') return jsonResponse({ ok: false, error: 'not-on-sale-yet' }, 403);
  if (course.upsell_only) {
    const first = await paidOrder(env, { paypal_order: body.upsell_of }).catch(() => null);
    if (!first || first.offer !== courseId || first.currency !== currency) return jsonResponse({ ok: false, error: 'no-offer' }, 403);
    email = first.email;
  }
  const basePrice = course.prices[currency];
  if (!basePrice) return jsonResponse({ ok: false, error: 'unsupported-currency' }, 400);

  // Apply coupon
  let unitAmount = basePrice;
  let appliedCoupon = null;
  if (couponCode) {
    const coupon = await resolveCoupon(env, couponCode, courseId);
    if (coupon.ok) {
      unitAmount = Math.round(unitAmount * (1 - coupon.percent / 100));
      appliedCoupon = coupon.code;
    }
  }

  // Build line items
  // sku = product code. PayPal's reporting API returns it as item_code, which is
  // how the sales ledger names the product and spots an ad sale (the SMM suffix).
  // soft_descriptor below only reaches the buyer's bank statement, not reporting.
  const items = [{
    name: course.name,
    sku: course.statement_descriptor,
    quantity: '1',
    unit_amount: { currency_code: currency.toUpperCase(), value: paypalAmount(unitAmount, currency) },
    category: 'DIGITAL_GOODS'
  }];

  let bumpAmount = 0;
  if (bump && course.workbook && course.workbook.prices[currency]) {
    bumpAmount = course.workbook.prices[currency];
    items.push({
      name: course.workbook.name,
      sku: course.workbook.statement_descriptor,
      quantity: '1',
      unit_amount: { currency_code: currency.toUpperCase(), value: paypalAmount(bumpAmount, currency) },
      category: 'PHYSICAL_GOODS'
    });
  }

  const total = unitAmount + bumpAmount;

  // Build order request
  const purchaseUnit = {
    reference_id: courseId,
    description: course.name + (bump ? ' + Workbook' : ''),
    soft_descriptor: course.statement_descriptor || undefined, // appears on buyer's bank statement (max 22 chars)
    amount: {
      currency_code: currency.toUpperCase(),
      value: paypalAmount(total, currency),
      breakdown: {
        item_total: { currency_code: currency.toUpperCase(), value: paypalAmount(total, currency) }
      }
    },
    items: items,
    custom_id: [courseId, bump ? '1' : '0', appliedCoupon || '', email].join('|').substring(0, 127)
  };

  const orderRequest = {
    intent: 'CAPTURE',
    purchase_units: [purchaseUnit],
    payment_source: {
      paypal: {
        experience_context: {
          brand_name: 'ISSPF',
          // Always take the address on the buyer's PayPal account: ISSPF keeps it as
          // location evidence for VAT, not only for posting a workbook. PayPal shows it
          // as a delivery address, and the buyer can change it there.
          shipping_preference: 'GET_FROM_FILE',
          user_action: 'PAY_NOW',
          return_url: 'https://go.isspf.com/smm/thank-you/',
          cancel_url: 'https://go.isspf.com/smm/' + courseIdToSlug(courseId) + '/'
        }
      }
    }
  };

  try {
    const token = await paypalAccessToken(env);
    const resp = await fetch(`${paypalBase(env)}/v2/checkout/orders`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(orderRequest)
    });
    const data = await resp.json();
    if (!resp.ok || !data.id) {
      console.error('[PayPal create] failed:', JSON.stringify(data).substring(0, 500));
      return jsonResponse({ ok: false, error: data.message || 'paypal-create-failed', details: data }, 502);
    }
    return jsonResponse({ ok: true, order_id: data.id, amount: total, currency: currency });
  } catch (err) {
    console.error('[PayPal create] error:', err.message);
    return jsonResponse({ ok: false, error: err.message }, 502);
  }
}

async function handlePaypalCaptureOrder(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }
  const orderId = String(body.order_id || '').trim();
  if (!orderId) return jsonResponse({ ok: false, error: 'missing-order-id' }, 400);

  try {
    const token = await paypalAccessToken(env);
    const resp = await fetch(`${paypalBase(env)}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation'
      }
    });
    const data = await resp.json();
    if (!resp.ok) {
      console.error('[PayPal capture] failed:', JSON.stringify(data).substring(0, 500));
      return jsonResponse({ ok: false, error: data.message || 'paypal-capture-failed', details: data }, 502);
    }
    if (data.status !== 'COMPLETED') {
      console.error('[PayPal capture] status not completed:', data.status);
      return jsonResponse({ ok: false, error: 'capture-not-completed', status: data.status }, 502);
    }

    // Parse the custom_id back to metadata
    const unit = data.purchase_units?.[0];
    const custom = (unit?.payments?.captures?.[0]?.custom_id || unit?.custom_id || '').split('|');
    const courseId = custom[0] || '';
    const bump = custom[1] === '1';
    const coupon = custom[2] || '';
    const email = custom[3] || data.payer?.email_address || '';
    const firstName = data.payer?.name?.given_name || '';
    const lastName = data.payer?.name?.surname || '';
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();

    // Enrol on the ISSPF LMS (same path as the Stripe webhook)
    const captured = unit?.payments?.captures || [];
    const paidMinor = captured.reduce((sum, c) => sum + Math.round(parseFloat(c?.amount?.value || '0') * 100), 0)
      || Math.round(parseFloat(unit?.amount?.value || '0') * 100);
    const enrolResp = await processEnrolment(env, {
      reference_id: orderId,
      course_id: courseId,
      bump: bump,
      email: email,
      name: name,
      provider: 'paypal',
      coupon: coupon,
      amount_minor: paidMinor,
      currency: (captured[0]?.amount?.currency_code || unit?.amount?.currency_code || '').toLowerCase(),
      // Every PayPal order now carries the buyer's address (see create order), but
      // only a workbook order needs posting, so only then send it on to the LMS.
      shipping: bump ? shippingText(unit?.shipping) : ''
    });
    // processEnrolment already returns a JSON response; we want to add the order details too.
    const enrolJson = await enrolResp.json();
    if (enrolJson.ok === false) {
      // The money IS taken. Never tell the buyer their payment failed: send them
      // to the thank-you page and leave the enrolment for the team (logged here,
      // and the order is in PayPal with the buyer's email).
      console.error('[PayPal capture] PAID but enrolment failed', orderId, email, JSON.stringify(enrolJson));
    }

    return jsonResponse({
      ok: true,
      enrolled: enrolJson.ok !== false,
      offer_next: !!upsellFor(env, courseId),
      order_id: orderId,
      capture_id: unit?.payments?.captures?.[0]?.id || null,
      course_id: courseId,
      currency: (unit?.amount?.currency_code || '').toLowerCase(),
      amount: parseFloat(unit?.amount?.value || '0'),
      enrolment: enrolJson
    });
  } catch (err) {
    console.error('[PayPal capture] error:', err.message);
    return jsonResponse({ ok: false, error: err.message }, 502);
  }
}


// ─────────────────────────────────────────────────────────────
// COUPON VALIDATION
// ─────────────────────────────────────────────────────────────

async function handleValidateCoupon(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, message: 'Invalid request' }, 400); }
  const code = String(body.code || '').trim();
  const courseId = String(body.course_id || '').trim();
  if (!code) return jsonResponse({ ok: false, message: 'No code provided' }, 400);
  const coupon = await resolveCoupon(env, code, courseId);
  if (!coupon.ok) return jsonResponse({ ok: false, message: coupon.message });
  return jsonResponse({ ok: true, percent: coupon.percent, code: coupon.code });
}


// ─────────────────────────────────────────────────────────────
// STRIPE WEBHOOK HANDLER (verifies signature + enrols in WLM)
// ─────────────────────────────────────────────────────────────

async function handleStripeWebhook(request, env) {
  const signatureHeader = request.headers.get('stripe-signature') || '';
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('[Stripe webhook] STRIPE_WEBHOOK_SECRET not configured');
    return jsonResponse({ ok: false, error: 'webhook-not-configured' }, 500);
  }

  const rawBody = await request.text();
  const verified = await verifyStripeSignature(signatureHeader, rawBody, webhookSecret);
  if (!verified) {
    console.error('[Stripe webhook] Signature verification failed');
    return new Response('Signature verification failed', { status: 400 });
  }

  let event;
  try { event = JSON.parse(rawBody); } catch (e) {
    return new Response('Invalid JSON', { status: 400 });
  }

  // Handle both flows: Checkout Session (legacy redirect) + PaymentIntent (embedded Elements)
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    return await processEnrolment(env, {
      reference_id: session.id,
      course_id: session.metadata?.course_id,
      bump: session.metadata?.bump === '1',
      email: session.customer_details?.email || session.customer_email,
      name: session.customer_details?.name || '',
      provider: 'stripe',
      coupon: session.metadata?.coupon || '',
      amount_minor: session.amount_total || 0,
      currency: session.currency || ''
    });
  }

  if (event.type === 'payment_intent.succeeded') {
    const intent = event.data.object;
    const md = intent.metadata || {};
    const name = [md.first_name, md.last_name].filter(Boolean).join(' ').trim();
    return await processEnrolment(env, {
      reference_id: intent.id,
      course_id: md.course_id,
      bump: md.bump === '1',
      email: md.email || intent.receipt_email || '',
      name: name,
      provider: 'stripe',
      coupon: md.coupon || '',
      amount_minor: intent.amount_received || intent.amount || 0,
      currency: intent.currency || '',
      // A printed workbook needs posting: send the team the address typed at the checkout.
      shipping: md.bump === '1' ? (stripeShippingText(intent.shipping) || await cardAddress(env, intent.payment_method, name)) : ''
    });
  }

  return jsonResponse({ ok: true, ignored: event.type });
}

/**
 * Shared enrolment handler — used for both Checkout Sessions and PaymentIntents.
 */
async function processEnrolment(env, opts) {
  if (!opts.course_id || !opts.email) {
    console.error('[Stripe webhook] Missing course_id or email', opts.reference_id);
    return jsonResponse({ ok: false, error: 'missing-data' }, 400);
  }

  const course = COURSE_CONFIG[opts.course_id];
  if (!course) {
    console.error('[Stripe webhook] Unknown course_id', opts.course_id);
    return jsonResponse({ ok: false, error: 'unknown-course' }, 400);
  }

  // Since the ISSPF cutover (Nov 2026) the old WordPress / WishList Member API
  // is gone, so buyers are enrolled on the ISSPF LMS (learn.isspf.com). The LMS
  // creates or finds the learner, enrols them, emails a new buyer a link to set
  // their password, and emails the ISSPF team when a printed workbook needs an
  // address. Calling it twice with the same reference does nothing twice.
  const enrolment = await enrollOnLms(env, {
    product: opts.course_id,
    reference: opts.reference_id,
    provider: opts.provider || '',
    email: opts.email,
    name: opts.name,
    amount_minor: opts.amount_minor || 0,
    currency: opts.currency || '',
    workbook: !!opts.bump,
    shipping: opts.shipping || '',
    // the code used, so the console counts the use against it
    coupon: opts.coupon || ''
  });

  if (!enrolment.ok) {
    console.error('[Enrol] LMS enrolment failed for', opts.reference_id, opts.email, JSON.stringify(enrolment));
    // 500 so Stripe retries the webhook (safe: the LMS ignores a repeated reference).
    return jsonResponse({ ok: false, error: 'lms-enrolment-failed', reference_id: opts.reference_id, detail: enrolment }, 500);
  }

  return jsonResponse({ ok: true, reference_id: opts.reference_id, lms: enrolment });
}

async function verifyStripeSignature(signatureHeader, rawBody, secret) {
  if (!signatureHeader) return false;
  // Format: t=<timestamp>,v1=<signature>[,v1=<signature2>...]
  const parts = signatureHeader.split(',');
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const [key, value] = part.split('=');
    if (key === 't') timestamp = value;
    if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return false;

  // Check timestamp within 5 minutes (replay protection)
  const tsNum = parseInt(timestamp, 10);
  if (Math.abs(Date.now() / 1000 - tsNum) > 300) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = await hmacSha256Hex(secret, signedPayload);

  // Constant-time compare
  for (const sig of signatures) {
    if (constantTimeEquals(sig, expected)) return true;
  }
  return false;
}

async function hmacSha256Hex(key, message) {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEquals(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}


// ─────────────────────────────────────────────────────────────
// LMS ENROLMENT (learn.isspf.com)
// ─────────────────────────────────────────────────────────────

/**
 * Enrol a buyer on the ISSPF LMS: POST {LMS_SALE_URL} with a bearer key.
 * The LMS maps the product key (pro-youth-gk / senior-pro-masters-gk) to its
 * own courses, so this file never needs course ids from the LMS.
 *
 * Env vars required:
 *   LMS_SALE_URL — https://learn.isspf.com/api/external-sale/ (wrangler.jsonc)
 *   LMS_SALE_KEY — SECRET, same value as VL_EXTERNAL_SALE_KEY on the LMS
 */
/**
 * The billing address a card buyer typed at the checkout, for posting a printed book.
 * It lives on the Stripe payment method, not on the webhook event. If Stripe can't be
 * reached the buyer is still enrolled, and the address can be read in Stripe.
 */
async function cardAddress(env, paymentMethod, name) {
  const id = typeof paymentMethod === 'string' ? paymentMethod : paymentMethod?.id;
  if (!id) return '';
  try {
    const { ok, data } = await stripeCall(env, 'GET', 'payment_methods/' + id);
    const b = ok && data.billing_details, a = b && b.address;
    if (!a || !a.line1) { console.error('[Workbook] no billing address on', id); return ''; }
    return [b.name || name, a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).join(', ');
  } catch (e) { console.error('[Workbook] address lookup failed', id, e.message); return ''; }
}

/** The posting address typed at the checkout or on the offer page, saved on the Stripe payment itself. */
function stripeShippingText(s) {
  const a = s && s.address;
  if (!a || !a.line1) return '';
  return [s.name, a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).join(', ');
}

/** A PayPal shipping block as plain lines, for the team's workbook email. */
function shippingText(shipping) {
  if (!shipping || !shipping.address) return '';
  const a = shipping.address;
  return [shipping.name?.full_name, a.address_line_1, a.address_line_2, a.admin_area_2,
          a.admin_area_1, a.postal_code, a.country_code].filter(Boolean).join(', ');
}

async function enrollOnLms(env, opts) {
  const url = env.LMS_SALE_URL || '';
  const key = env.LMS_SALE_KEY || '';
  if (!url || !key) return { ok: false, error: 'lms-not-configured' };

  const nameParts = (opts.name || '').trim().split(/\s+/);
  const body = {
    product: opts.product,
    reference: opts.reference,
    provider: opts.provider,
    email: opts.email,
    first_name: nameParts[0] || '',
    last_name: nameParts.slice(1).join(' ') || '',
    amount_minor: opts.amount_minor,
    currency: opts.currency,
    workbook: opts.workbook,
    shipping: opts.shipping,
    coupon: opts.coupon || ''
  };
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(body)
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* not JSON: an error page */ }
    if (!resp.ok || !data || data.ok === false) {
      return { ok: false, error: 'lms-api-error', status: resp.status, body: text.substring(0, 300) };
    }
    return data;
  } catch (err) {
    return { ok: false, error: 'lms-request-failed', message: err.message };
  }
}

// ─────────────────────────────────────────────────────────────
// ORDER SUMMARY (for thank-you page)
// ─────────────────────────────────────────────────────────────

async function handleGetOrderSummary(url, env) {
  const sessionId = url.searchParams.get('session_id') || '';
  if (!sessionId.startsWith('cs_')) return jsonResponse({ ok: false, error: 'invalid-session-id' }, 400);
  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!stripeSecret) return jsonResponse({ ok: false, error: 'stripe-not-configured' }, 500);

  try {
    const resp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { 'Authorization': 'Bearer ' + stripeSecret }
    });
    if (!resp.ok) {
      const body = await resp.text();
      return jsonResponse({ ok: false, error: 'stripe-fetch-failed', status: resp.status, body: body.substring(0, 200) }, 502);
    }
    const session = await resp.json();
    const courseId = session.metadata?.course_id || '';
    const course = COURSE_CONFIG[courseId];

    return jsonResponse({
      ok: true,
      session_id: session.id,
      amount: (session.amount_total || 0) / 100,
      currency: session.currency || '',
      course_id: courseId,
      course_name: course?.name || '',
      user_data: session.customer_details?.email ? {
        email: session.customer_details.email,
        first_name: (session.customer_details.name || '').split(' ')[0] || undefined,
        last_name: (session.customer_details.name || '').split(' ').slice(1).join(' ') || undefined
      } : null
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}


// ─────────────────────────────────────────────────────────────
// AFFILIATEWP CONVERSION FOR PURCHASES
// ─────────────────────────────────────────────────────────────

/**
 * Convert an affiliate-tracked visit into a SALE (not opt-in) referral.
 * Called from the thank-you page once Stripe redirects back.
 * Uses the Stripe session amount as the referral amount.
 */
async function handleAffwpConvertSale(request, env, cookies) {
  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ ok: false, error: 'invalid-json' }, 400); }
  const sessionId = String(body.session_id || '');
  if (!sessionId.startsWith('cs_')) return jsonResponse({ ok: false, error: 'invalid-session-id' }, 400);

  const affiliateId = cookies['affwp_affiliate_id'];
  const visitId = cookies['affwp_visit_id'];
  if (!affiliateId) return jsonResponse({ ok: true, skipped: 'no-affiliate' });

  const stripeSecret = env.STRIPE_SECRET_KEY;
  if (!stripeSecret) return jsonResponse({ ok: false, error: 'stripe-not-configured' }, 500);

  // Fetch session to get amount
  let amount = 0;
  try {
    const sessionResp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { 'Authorization': 'Bearer ' + stripeSecret }
    });
    if (sessionResp.ok) {
      const session = await sessionResp.json();
      amount = (session.amount_total || 0) / 100;
    }
  } catch (e) { /* continue with amount 0 */ }

  const parentUrl = (env.AFFWP_PARENT_URL || '').replace(/\/$/, '');
  const publicKey = env.AFFWP_PUBLIC_KEY || '';
  const token = env.AFFWP_TOKEN || '';
  if (!parentUrl || !publicKey || !token) return jsonResponse({ ok: false, error: 'affwp-not-configured' }, 500);

  try {
    const apiParams = new URLSearchParams({
      affiliate_id: affiliateId,
      amount: String(amount),
      type: 'sale',
      context: 'gk-course-purchase',
      description: 'GK course purchase via Stripe (' + sessionId + ')',
      status: 'unpaid'
    });
    if (visitId) apiParams.set('visit_id', visitId);

    const apiUrl = `${parentUrl}/wp-json/affwp/v1/referrals?${apiParams.toString()}`;
    const authHeader = 'Basic ' + btoa(`${publicKey}:${token}`);
    const apiResp = await fetch(apiUrl, { method: 'POST', headers: { 'Authorization': authHeader, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    const text = await apiResp.text();
    if (!apiResp.ok) return jsonResponse({ ok: false, error: 'affwp-api-error', status: apiResp.status, body: text.substring(0, 200) }, 502);
    return jsonResponse({ ok: true, amount: amount });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'request-failed', message: err.message }, 502);
  }
}


// ─────────────────────────────────────────────────────────────
// META CLICK-ID RELAY
// ─────────────────────────────────────────────────────────────

/**
 * Relay a click-id capture from shared/fb-click.js to the ISSPF ads dashboard.
 *
 * Ported from urban-sketch-landing-pages/_worker.js:relayFbClick. Three things matter:
 *
 * 1. X-Client-IP and X-Client-UA. Behind this worker the dashboard sees the WORKER's ip and
 *    the worker's fetch user-agent. Sending those to Meta as the buyer's details would
 *    actively DAMAGE match quality, which is the opposite of the point. The dashboard's
 *    server/index.js reads these two headers for exactly this reason, so the real values are
 *    forwarded here.
 *
 * 2. The response is 204 whatever happens downstream, and the relay is fire-and-forget via
 *    waitUntil. An ad-tracking call must never be the reason a landing page stalls, and the
 *    opt-in capture fires while the page is already navigating away. The x-fb-click response
 *    header says what happened, so a failure is still diagnosable in DevTools.
 *
 * 3. NO HARDCODED KEY. The dashboard's POST /api/fb-click is NOT open: server/index.js
 *    requires X-API-Key to equal VARIANT_INGEST_KEY (which falls back to FB_REFRESH_API_KEY)
 *    for any non-loopback request. Urban Sketch carries its key as a literal fallback in
 *    _worker.js, which is tolerable only because that repository is private. THIS
 *    REPOSITORY IS PUBLIC, so the key is read from an encrypted Cloudflare variable and
 *    there is no fallback. Set it once:
 *
 *      Cloudflare dashboard → Workers & Pages → isspf-landing-pages → Settings →
 *      Variables and Secrets → Add → FB_CLICK_INGEST_KEY → Encrypt → paste the value of
 *      FB_REFRESH_API_KEY from the isspf-ads-dashboard Railway service → Save → redeploy.
 *
 *    Until that is set every relay is dropped with x-fb-click: no-key and the dashboard will
 *    keep reporting totalClickIds 0. That is the whole deployment, so verify it rather than
 *    assuming it.
 */
async function relayFbClick(request, env, ctx) {
  try {
    const body = await request.json().catch(() => null);
    // fbclid is the whole point; without it there is nothing to record.
    if (!body || !body.fbclid) {
      return new Response(JSON.stringify({ ok: false }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }

    const key = env.FB_CLICK_INGEST_KEY || env.VARIANT_INGEST_KEY || '';
    if (!key) {
      console.error('[fb-click] FB_CLICK_INGEST_KEY is not set — capture is dropped');
      return new Response(null, { status: 204, headers: { 'x-fb-click': 'no-key' } });
    }

    const target = env.FB_CLICK_INGEST_URL
      || 'https://isspf-ads-dashboard-production.up.railway.app/api/fb-click';

    // Caps mirror the dashboard's server/fb-click.js so nothing is truncated differently at
    // each end.
    const payload = JSON.stringify({
      fbclid:  String(body.fbclid || '').slice(0, 512),
      fbc:     String(body.fbc || '').slice(0, 256),
      fbp:     String(body.fbp || '').slice(0, 128),
      email:   String(body.email || '').slice(0, 254),
      url:     String(body.url || '').slice(0, 500),
      funnel:  String(body.funnel || '').slice(0, 64),
      variant: String(body.variant || '').slice(0, 32),
    });

    const relay = fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': key,
        'X-Client-IP': request.headers.get('CF-Connecting-IP') || '',
        'X-Client-UA': request.headers.get('User-Agent') || '',
      },
      body: payload,
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(relay);

    return new Response(null, { status: 204, headers: { 'x-fb-click': 'relayed' } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
}
