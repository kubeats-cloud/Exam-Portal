# Brand asset slots — Karnavati University / KU Exam360

Every file here is a **slot**. The application references these exact paths and
nothing else, so swapping Karnavati University's official artwork in is a file
replacement — no code change, no rebuild of any component.

The paths are declared once, in `app/_components/brand.tsx` (`BRAND_ASSETS`).
If a filename must change, change it there and nowhere else.

| Slot file | Used for | Replace with | Notes |
|---|---|---|---|
| `ku-flame-logo.svg` | Header mark on every console and the student portal; the login hero | Official KU flame logo | Square-ish viewBox. SVG preferred; a transparent PNG at 256×256 or larger also works. Must read at 28 px tall. |
| `naac-a-plus-badge.svg` | "NAAC Grade A+" badge beside the wordmark in the app header | Official NAAC accreditation badge | Wide aspect (~3.3:1). Rendered at 34 px tall. |
| `campus-hero.svg` | Hero banner behind the student dashboard greeting and the login panel | KU campus photograph | Landscape, ≥1600 px wide. A `.jpg`/`.webp` is expected here eventually — see "Changing a file extension" below. |

## Current contents are PLACEHOLDERS

The three files shipped with Pass 14 are hand-drawn SVG stand-ins built from the
KU palette tokens. They are deliberately plain: they exist so every surface can
be laid out, measured and contrast-checked against artwork of the right shape,
not so they can be mistaken for the real thing.

## Changing a file extension

`BRAND_ASSETS` in `app/_components/brand.tsx` holds the full path including the
extension. Dropping in `campus-hero.jpg` means editing that one string. Keeping
the same extension means editing nothing at all.

## Why these are not inlined

A logo pasted into a component is a logo that has to be found again in six
months, in however many files it reached. Held as files behind one constant,
the brand is swappable by someone who does not read TypeScript.

## Colour, not artwork

Nothing here carries the brand's *colour*. Every KU colour lives as a CSS custom
property in `app/globals.css` (`--ku-red`, `--ku-navy`, `--ku-gold`, …). Artwork
is in this folder; colour is in the tokens; the two are swappable
independently.
