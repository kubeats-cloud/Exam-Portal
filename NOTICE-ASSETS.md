# Third-party assets — attribution and replacement notice

This file records every asset in this repository that did not originate with
Karnavati University, what licence it ships under, and what has to replace it.

It exists because an image placed "temporarily" is indistinguishable from one
placed deliberately once the commit is a year old. Anything listed under
**Pending replacement** is a decision that has not been made yet, not a decision
that was made.

---

## Pending replacement — TEMPORARY stock photography

The three campus photographs in `public/assets/brand/` are **stock images of
other institutions**. They are placeholders standing in for official Karnavati
University photography and **must be replaced before launch**.

They are safe to ship in the interim: all three are published under the
[Unsplash License](https://unsplash.com/license), which permits commercial use,
free of charge, with no attribution required and no permission needed. The
attribution below is recorded as a courtesy to the photographers and so that
each file's provenance is auditable — not because the licence demands it.

| File | Used on | Source | Photographer |
| --- | --- | --- | --- |
| `campus-login.jpg`<br>1200×1600 (3:4) | Login panel, left half | <https://unsplash.com/photos/brown-building-with-green-grass-field-k4vFDPJoDZk> | Camilo Botia ([@camesbot](https://unsplash.com/@camesbot)) |
| `campus-aerial.jpg`<br>2400×900 (8:3) | Student dashboard hero | <https://unsplash.com/photos/an-aerial-view-of-a-college-campus-and-parking-lot-FwztwUUc8N8> | Lukas Souza ([@lukassouza](https://unsplash.com/@lukassouza)) |
| `campus-help.jpg`<br>1600×1200 (4:3) | Help banner | <https://unsplash.com/photos/brown-and-white-concrete-building-MZxqc6n9qCw> | Erika Fletcher ([@joyshotsphotography](https://unsplash.com/@joyshotsphotography)) |

**To replace:** drop KU's own photography in at the same three paths, keeping
roughly the same aspect ratios, and delete this section. No code change is
needed — `BRAND_ASSETS` in `app/_components/brand.tsx` already points at these
filenames, and every surface sizes its image by one dimension with `width:
auto` / `object-fit: cover`, so a different aspect ratio will not distort.

### Why these three and not others

Several otherwise-good campus photographs were rejected during selection
because they carried a **third party's identity**, which a placeholder must
not: one showed a Starbucks storefront and another university's open-day
banners, one was dominated by the Culinary Institute of America's name and
crest. A generic building is an obvious stand-in; a building wearing someone
else's branding reads as a claim about who we are.

---

## Pending replacement — the KU and NAAC marks

| File | Status |
| --- | --- |
| `public/assets/brand/ku-flame-logo.svg` | Hand-drawn approximation. **Not** the real Karnavati University logo. |
| `public/assets/brand/naac-a-plus-badge.svg` | Hand-drawn approximation. **Not** the real NAAC Grade A+ badge. |

These are deliberately **not** stock images, and must not be replaced with any.
A stand-in photograph under-represents the campus; a stand-in *logo*
misrepresents the institution and the accreditation body, which is a different
and worse kind of wrong. They stay as marked approximations until KU supplies
the official artwork.

**To replace:** put the official files in `public/assets/brand/` and update the
`logo` / `naac` paths in `app/_components/brand.tsx`. Both are rendered at a
fixed height with `width: auto`, so any aspect ratio works. If the real files
are not SVG, only the extension in that one string changes.

---

## Everything else

No other third-party asset ships in this repository. There is no icon package,
no webfont file and no CDN-hosted resource: the icon set in
`app/_components/icons.tsx` is hand-written SVG, and the Content-Security-Policy
in `lib/security/headers.ts` would block an external stylesheet, font or image
in any case.
