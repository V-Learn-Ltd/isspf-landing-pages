# ISSPF Landing Pages

Static landing pages for ISSPF (International Soccer Science & Performance Federation) paid-traffic campaigns. Hosted on Cloudflare Pages, auto-deployed from this repo, with a Cloudflare Worker handling A/B test routing.

## Live domain

`go.isspf.com` (Cloudflare Pages, account: `neil@digitalsea.io`)

## Campaigns

| Slug | Live URL | Status | A/B test |
|---|---|---|---|
| `gk-report` | https://go.isspf.com/gk-report/ | LIVE | Active — A/B on H1 hammer |

The `/gk-report/thanks/` page delivers the report as a flipbook (see below), with
the PDF download kept as a secondary link.

## Flipbooks (`/book/<slug>/`)

Any ISSPF PDF or folder of page exports can be published as a page-curl flipbook,
so a report reads like a book in the browser instead of arriving as a 24MB
download. Built with [StPageFlip](https://github.com/Nodlik/StPageFlip) (MIT),
vendored locally — no CDN, no runtime dependency on anyone else's uptime.

| Slug | Live URL | Source | Pages |
|---|---|---|---|
| `gk-science-report` | https://go.isspf.com/book/gk-science-report/ | GK Science Campaign PDF | 23 |

### Add books in bulk (the inbox)

Drop PDFs into `~/V-Learn Dropbox/ISSPF/Flipbooks-Inbox/` and run:

```bash
./tools/build-all.sh
```

Each PDF becomes a book. The filename sets the slug and title, so
`Soccer Load Management.pdf` becomes `/book/soccer-load-management/` titled
"Soccer Load Management". Books already built are skipped unless the PDF is
newer, so re-running is cheap; `--force` rebuilds everything. It builds and
reports, it does not push — review the diff, then push.

Per-book overrides go in a sidecar `.conf` with the same basename
(`title`, `subtitle`, `slug`, `cta_text`, `cta_url`, `pdf_url`). The folder
contains a plain-English README explaining all of this.

Note: most ISSPF PDFs in Dropbox are online-only and stat as 0 bytes. The builder
refuses those by name rather than producing an empty book; make them available
offline in Finder first.

### Add one book by hand

```bash
# from a PDF
./tools/build-flipbook.sh \
  --pdf "/path/to/Report.pdf" \
  --slug my-report \
  --title "My Report" \
  --subtitle "ISSPF · 40 pages" \
  --pdf-url "https://www.isspf.com/wp-content/uploads/.../Report.pdf" \
  --cta-text "See The Courses" \
  --cta-url "https://go.isspf.com/smm/pro-youth-checkout/"

# or from a folder of page exports (most of the Dropbox PDF library is
# online-only, and some titles only exist as images)
./tools/build-flipbook.sh --images "/path/to/Page exports/" --slug my-report --title "My Report"
```

Then `git push`. Cloudflare Pages picks it up like any other page.

Requires `brew install poppler webp`.

### How it works

- Pages render to WebP at three tiers: 900px (mobile), 1600px (desktop flip view)
  and 2400px (read mode). Only the first few load up front; the rest are lazy and
  warmed one spread ahead of the reader, and the 2400px tier is only ever fetched
  when someone opens read mode.
- **Read mode is where the book is actually read.** A whole A4 spread fitted to a
  laptop screen puts body text at roughly 9px, which is a property of the paper
  size, not of the viewer — enlarging the book cannot fix it. The "Read Full Size"
  button (or Enter) opens the current page on its own, full width and scrollable,
  which puts the same text at roughly 24px. Zoom steps go to 3x, arrows change
  page, Esc closes and returns the book to the page you stopped on.
- **Hyperlinks in the PDF stay clickable.** Pages are flat images, so any link
  baked into the source would be a dead picture. The build script pulls each link
  annotation's rectangle out of the PDF with `pypdf`, stores it as a fraction of
  the page in `links.json`, and the runtime lays real `<a>` elements over the top.
  Because the coordinates are fractional they scale with the book at any size, and
  the same hotspots are used in read mode and in the fallback view. They open in a
  new tab (`rel="noopener noreferrer"`), and swallow their own click events so a
  link does not also turn the page. The GK Science Report carries three of its own
  course CTAs this way; without this they did nothing.
- **Clicking a page turns it, and only that.** An earlier version opened read mode
  on any non-drag click, which stole StPageFlip's own click-to-turn: clicking
  magnified instead of turning, and because the handler was always live, closing
  the reader and clicking again just reopened it. Read mode is reached from the
  button, never from the page.
- The **aspect ratio is read from the source**, never hardcoded. A4 guidebooks
  (1:1.414) and US-Letter reports (1:1.294) both appear in this library, so a
  fixed ratio would letterbox or stretch half the catalogue.
- Cover and back cover are `data-density="hard"` so they behave as rigid boards.
- The book is sized to fit the viewport height, so the controls are never pushed
  below the fold.
- **If the library fails to load, the page falls back to a plain vertical scroll
  of the same images.** A reader who came for the report still gets it.

The PDF is deliberately *not* copied into this repo: git is a poor home for a
24MB binary and Cloudflare Pages caps one asset at 25MB. `--pdf-url` points the
download button at wherever the file already lives. `--host-pdf` overrides that
for small files.

### Shared runtime

`book/_lib/` holds `page-flip.browser.js` (vendored StPageFlip 2.0.7),
`stpageflip.css`, `flipbook.css` and `flipbook.js`. Every book loads the same
four files and differs only by the `window.BOOK_CONFIG` object the build script
writes into its `index.html`, so adding a title is a script run, not a code change.

## Repo structure

```
/
├── _worker.js               ← Cloudflare Worker (A/B routing)
├── wrangler.jsonc           ← Cloudflare config (build output, compat date)
├── .assetsignore            ← Files NOT served as public assets
├── .gitignore
├── README.md
└── gk-report/               ← Campaign folder, served at /gk-report/
    ├── index.html           ← Variant A (control)
    ├── variant-b.html       ← Variant B (challenger)
    ├── logo.jpg
    ├── partner-logos.png
    └── report-cover.png
```

## How A/B routing works

When a visitor hits `/gk-report/`:
1. Worker checks for cookie `ab_gk_report` (sticky variant assignment)
2. If no cookie, assigns A or B 50/50 and sets cookie for 90 days
3. Serves `index.html` (A) or `variant-b.html` (B) accordingly
4. Adds response headers `X-AB-Variant` and `X-AB-Test` for verification

The visitor sees the **same URL** in both cases — clean, no `?variant=B` in the address bar, no analytics fragmentation.

## Current A/B test (gk-report)

| Variant | H1 hammer | Descriptive headline |
|---|---|---|
| **A (control)** | The Goalkeeper Science Report | The science of goalkeeping that almost no coaching course teaches. |
| **B (challenger)** | 76% Of Goals Are Unsaveable. | So what are we actually training your goalkeepers to do? |

Test isolates a single variable: above-fold headline angle (product-name-led vs. stat-led).

### To verify which variant you got

Open DevTools → Network → click the page request → Response Headers. Look for:
- `X-AB-Variant: a` or `X-AB-Variant: b`

Or inspect the cookie `ab_gk_report` in Application → Cookies.

### To call a winner

1. Edit `_worker.js` and remove `'/gk-report'` from `AB_TESTS`
2. Optionally rename the winner: `mv gk-report/variant-b.html gk-report/index.html` (if B won)
3. Push

## SignalSend tracking (on since 28 December 2026)

Links report sign-ups and card sales to the ad that brought them. `_worker.js` adds SignalSend's script and a
"Tracking choices" control to every page, but only when `SF_TRACKING_TAG` in `wrangler.jsonc` is exactly `on`.

- **Report forms:** `shared/signalsend.js` adds a hidden `sf_signup` ID as the form is sent.
- **Card payments:** the same file gets one ID per order, and the Worker puts it on the Stripe payment as `sf_checkout`.
- **If anything is missing, slow or blocked**, the form or payment goes through without an ID. The longest wait is 1.5 seconds.
- **PayPal sales** are not linked. AffiliateWP tracking carries on as before.

**It relies on:** go.isspf.com being registered as a website in ISSPF's SignalSend, SignalSend accepting `sf_signup` on
its own forms, and the ads dashboard feed being on. All three were in place when it was switched on.

**To turn it off:** set `SF_TRACKING_TAG` back to `off`, change the same word in the test below, and deploy.

Test it with `node scripts/test-signalsend-tracking.mjs` (no packages needed; nothing is sent).

## Deployment

Pushing to `main` triggers a Cloudflare Pages deploy automatically. The Worker (`_worker.js`) is bundled into the deployment and runs at the edge before serving any asset.

`wrangler.jsonc` declares `pages_build_output_dir: "./"` — meaning the repo root IS the deployment root. Cloudflare Pages should not have any "Build output directory" set in the dashboard (or it should be empty).

## Forms

Every form on `gk-report` asks who the reader coaches. A script then posts to arpReach: young keepers go to `https://email.isspf.com/a.php/sub/61/5wcypm` (GK Youth Follow Up, autoresponder 90) and adult keepers to `https://email.isspf.com/a.php/sub/60/ctfdr9` (GK Senior Follow Up, 89). Without JavaScript, the form falls back to the Senior form. Routing changed 1 Oct 2026; before that, both choices went to autoresponder 88. The list captures email only (no first name yet).

Migration to **SignalFlux** is planned — when it happens, every `<form action>` URL needs updating across all variants.

## Sibling repo

[`urban-sketch-landing-pages`](https://github.com/V-Learn-Ltd/urban-sketch-landing-pages) — same architectural pattern, different brand, different Cloudflare account.
