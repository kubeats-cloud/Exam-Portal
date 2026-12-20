# Brand asset slots — Karnavati University / KU Exam360

Every file here is a **slot**. The application references these exact paths and
nothing else, so swapping Karnavati University's official artwork in is a file
replacement — no code change, no rebuild of any component.

The paths are declared once, in `app/_components/brand.tsx` (`BRAND_ASSETS`).
If a filename must change, change it there and nowhere else.

| Slot file | Used for | Replace with | Notes |
|---|---|---|---|
| `ku-flame-logo.svg` | Header mark on every console; the login panel | Official KU flame logo | Rendered by HEIGHT with `width: auto`, so any aspect ratio works. SVG preferred; a transparent PNG ≥256 px tall also works. Must stay legible at 44 px tall. |
| `naac-a-plus-badge.svg` | "NAAC Grade A+" badge beside the wordmark | Official NAAC accreditation badge | Same: sized by height, any aspect ratio. Rendered at 38 px in the header, 58 px on the login panel. |
| `campus-login.jpg` | Left half of the login panel | KU campus photograph | Portrait, ~3:4, ≥1200 px wide. |
| `campus-aerial.jpg` | Student dashboard hero banner | KU campus aerial | Wide, ~8:3, ≥2000 px wide. An OBLIQUE aerial, not a straight-down one — top-down reads as a map, not a campus. |
| `campus-help.jpg` | Help banner | KU campus photograph | Landscape, ~4:3, ≥1400 px wide. |

Every image is laid out with `object-fit: cover` against a container whose
shape is fixed, so a replacement of a different aspect ratio crops rather than
distorts. Match the ratios above and nothing moves.

## Current contents are PLACEHOLDERS — of two different kinds

**The three `campus*.jpg` files are real photographs of OTHER institutions.**
They are stock images under the Unsplash License (commercial use, no
attribution required) standing in until KU's own photography is supplied. Each
one's source URL and photographer are recorded in `NOTICE-ASSETS.md` in the
repository root, which is also where the replacement checklist lives.

**The two marks are hand-drawn approximations** built from the KU palette
tokens — deliberately plain, so they can be laid out and contrast-checked
without being mistaken for the real thing.

The distinction matters when you are tempted to "just grab something": a stock
photograph of a campus under-represents KU, which is tolerable for a few weeks.
A stock or invented *logo* misrepresents the university and the accreditation
body, which is not tolerable at all. Never substitute artwork for the marks —
leave them visibly approximate until the official files arrive.

## Changing a file extension

`BRAND_ASSETS` in `app/_components/brand.tsx` holds the full path including the
extension. Dropping in `campus-login.webp` means editing that one string.
Keeping the same extension means editing nothing at all.

## Why these are not inlined

A logo pasted into a component is a logo that has to be found again in six
months, in however many files it reached. Held as files behind one constant,
the brand is swappable by someone who does not read TypeScript.

## Colour, not artwork

Nothing here carries the brand's *colour*. Every KU colour lives as a CSS custom
property in `app/globals.css` (`--ku-red`, `--ku-navy`, `--ku-gold`, …). Artwork
is in this folder; colour is in the tokens; the two are swappable
independently.
