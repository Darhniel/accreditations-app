# Store Asset Brief — Accredit Interactive

Send this file to the graphic designer.

**Project:** Accredit Interactive — App Store & Google Play asset production
**Bundle / package:** `vip.accredit.app`
**What the app does:** staff-only event accreditation. Staff scan guest QR codes to verify accreditation, record gift collection, and see live headcount across event nights.
**Audience:** event staff and ambassadors, not consumers. Tone should feel fast, precise, professional, high-trust — an operations tool, not a consumer lifestyle app.
**Brand:** primary emerald `#00BC8A`; ink `#111827`; background `#F3F4F6`; white surfaces; muted text `#6B7280`; success `#22C55E`; danger `#B91C1C`. Clean sans-serif, heavy weights for headlines.
**Current icon:** white interlocking geometric mark on solid emerald. Keep the mark; refine spacing/optics only unless asked.

## Non-negotiable rules

- Show the **real app UI**. Do not invent screens or features.
- **No real personal data.** Use fictional guest/staff names, and no real emails, phone numbers, or scannable QR codes. Fictional example: "Adaeze Okafor", "Tunde Bello".
- Clean status bars: full battery, full signal, **no notifications**, no carrier name, no personal information. Use 9:41 if possible.
- **Light mode only. Portrait only.** The app is locked to portrait.
- No Apple/Google badges, no device-brand logos, no "Download now", "#1", awards, testimonials, or pricing.
- No transparent backgrounds on Apple assets or the Play feature graphic.
- Keep critical text clear of the **top 120 px and bottom 100 px** on iPhone (Dynamic Island and home indicator).
- Text must stay legible at thumbnail size; contrast at least 4.5:1.

## Deliverable 1 — Apple App Store (blocks iOS submission)

**A. iPhone screenshots — 6 images**

- **1179 x 2556 px**, portrait, PNG or JPEG, sRGB, **no alpha/transparency**
- This is Apple's required "iPhone with Dynamic Island (medium display)" size. The iPhone 16 captures are exactly this resolution, so use them as the base.
- Apple allows 1-10 per size; **6 is the target**.
- If designing at the larger size instead: 1320 x 2868 is accepted, but every image must match.

**B. App icon**

- **1024 x 1024 px**, PNG, **no alpha**, flattened, square
- **No rounded corners** (Apple applies the mask), no text, no transparency
- This file replaces `assets/images/icon.png`

## Deliverable 2 — Google Play (blocks Play listing)

**A. App icon**

- **512 x 512 px**, **32-bit PNG with alpha**, max **1 MB**
- No ranking/price/category badges

**B. Feature graphic**

- **1024 x 500 px**, JPEG or **24-bit PNG with no alpha**
- Focal point centered; keep logo, app name, and primary visual at least **10% from every edge** (Google crops this in some placements)
- No device frames, no pure white/black background, no call-to-action text

**C. Phone screenshots — 6 images**

- **1080 x 1920 px** (9:16), PNG or JPEG, no alpha, max 8 MB each
- Google accepts each side from 320-3840 px and a max ratio of 2.3:1. The Nokia G10 captures (720 x 1600) are technically valid, but upscaling will look soft — use them as layout reference and rebuild at 1080 x 1920, or recapture on a 1080p Android emulator.
- 9:16 is deliberate: it qualifies for Google's promotional/recommendation surfaces, which want at least four 1080 px screenshots in 9:16.

## Screenshot shot list — same story on both stores

Use this order; the first three carry almost all the weight.

| # | Screen | Headline idea |
|---|---|---|
| 1 | **My Events** dashboard | "Every event in one place" |
| 2 | **QR scanner** | "Scan. Verify. Accredit." |
| 3 | **Guest verification result** (green success state) | "Instant guest verification" |
| 4 | **Event detail / Today's check-ins** | "See every check-in as it happens" |
| 5 | **Gift collection state** | "Track gifts collected" |
| 6 | **Headcount gate tools** | "Live headcount, every night" |

Rules for this set:

- **Do not make the login screen screenshot #1.** It undersells a staff tool and can read as "no functionality" to App Review.
- Keep the app name off every image; it already sits next to the listing.
- Google Play: taglines must occupy **no more than 20%** of the image. Apple: one short headline plus at most one subline.
- Suggested captions are all under 45 characters, so they'll work on both stores.

## File delivery

```text
store-assets/
  apple/
    iphone-6.1/
      01-events-1179x2556.png
      02-scanner-1179x2556.png
      03-verification-1179x2556.png
      04-checkins-1179x2556.png
      05-gifts-1179x2556.png
      06-headcount-1179x2556.png
    app-icon-1024.png
  google-play/
    app-icon-512.png
    feature-graphic-1024x500.png
    phone/
      01-events-1080x1920.png
      ... 06-headcount-1080x1920.png
    alt-text.txt
  source/
    accredit-store-assets.fig   (or .psd/.ai)
  contact-sheet.pdf
```

- Exact pixel dimensions — no scaling at upload.
- sRGB, 8-bit, flattened. Google icon must be **32-bit RGBA**.
- `alt-text.txt`: one line per Play asset, **140 characters max**, describing the screen. Example: "Event dashboard listing assigned events with a live headcount shortcut."
- Include the editable source file and the contact sheet so I can review everything in one pass.

## Priority order

1. **Apple icon + 6 iPhone screenshots** — unblocks iOS review.
2. **Play icon + feature graphic + 2 phone screenshots minimum** — unblocks the Play listing.
3. Remaining Play screenshots, alt text, source files.

## Do not deliver

- iPad screenshots — the app is iPhone-only.
- Landscape screenshots.
- App preview video — optional and not needed.
- Tablet, Chromebook, Wear OS, TV, or Android XR assets.

## References

- Apple: https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications
- Google Play: https://support.google.com/googleplay/android-developer/answer/9866151

## Internal note — do not send to the designer

- The app icon is compiled into the binary. If it changes, both platforms must be rebuilt before submission.
- Screenshot captures must not show real guest/staff personal data.
- App Store Connect needs demo credentials in App Review Information because the app is login-gated.
- Google Play also requires the store listing text, Data safety form, content rating, privacy policy URL, and support email before publishing.
