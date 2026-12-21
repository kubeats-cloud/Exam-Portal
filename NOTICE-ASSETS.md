# Asset provenance notice

This file records every image in this repository, where it came from, and what
(if anything) has to replace it.

It exists because an image placed "temporarily" is indistinguishable from one
placed deliberately once the commit is a year old. Anything listed under
**Pending replacement** is a decision that has not been made yet, not a decision
that was made.

---

## Shipped — the deployed KU Exam360 prototype's own bytes

Five raster files in `public/assets/brand/` are the **original, unmodified bytes
from the deployed Karnavati University KU Exam360 portal**, taken from the
prototype source package extracted to `docs/design/prototype/`. They are
Karnavati University's own photography and artwork, not stand-ins, and nothing
here is pending replacement.

None has been decoded, resized, recompressed, re-encoded or cropped; the SHA-256
digest beside each one is the digest recorded in the prototype package's
`deployment/SOURCE_MANIFEST.json`, so provenance is checkable with
`sha256sum public/assets/brand/*`.

| File | Format and size | Used on | SHA-256 |
| --- | --- | --- | --- |
| `ku-naac.webp` | WEBP, 1036×367, 18,524 B | The brand lockup — sign-in, every workspace header, the exam runner. Combined KU emblem + wordmark + NAAC Grade A+ badge. | `bde404e37bda72d3a00e3604dc2346a1ad1fdb8aaa50184af404d1c4fb1bb495` |
| `campus-evening.webp` | WEBP, 1171×579, 95,066 B | Sign-in, full-height left photograph. The red/orange/gold ribbons over it are CSS, not pixels. | `925e73391649734ef0424220b9ace35f78bc56ade3bb7969e6576c1882382b3a` |
| `campus-aerial.webp` | WEBP, 842×625, 119,242 B | Student dashboard, next-examination hero. The crimson gradient and golden corner curves are CSS overlays. | `02cb05db7dce19c4446cf57356f2adce3955149c1d617ac717c24ece3c75d334` |
| `campus-day.webp` | WEBP, 1000×600, 147,810 B | Help centre banner, shared by student and invigilator. | `11990e918ee095cefd14ef935101985f65d5f5b6157d8444eecb554900fbc73c` |
| `campus-collage.png` | PNG, 1672×941, 2,465,970 B | Examination readiness, step 1. Already carries KU and NAAC A+ branding. | `68abdf5ca86e67d9ce348b8612f2425b9b500d184de73bdf2a05ba8ba0d27f2c` |

### The marks are one composite image, by design

There is no separate logo file and no separate NAAC badge file. The deployed
portal ships the emblem, the wordmark and the accreditation badge as the single
`ku-naac.webp` lockup and renders that one image at every brand position; the
application does the same, through `BRAND_ASSETS.naac`. Two hand-drawn
approximations (`ku-flame-logo.svg`, `naac-a-plus-badge.svg`) stood in for it
until the official artwork arrived and have been deleted.

A stand-in *logo* misrepresents the institution and the accreditation body,
which is worse than under-representing a campus — so if these files are ever
swapped, they are swapped for other official artwork, never for an
approximation. `tests/unit/brand-asset-guards.test.ts` keeps the folder free of
drawn substitutes.

---

## Everything else

No third-party asset ships in this repository. There is no stock photography,
no icon package, no webfont file and no CDN-hosted resource: the icon set in
`app/_components/icons.tsx` is the prototype's own hand-written SVG path data,
and the Content-Security-Policy in `lib/security/headers.ts` would block an
external stylesheet, font or image in any case.
