# Brand assets

Five files. All five are the **original, unmodified bytes** from the deployed
Karnavati University KU Exam360 portal (source package in
`docs/design/prototype/`). Provenance, dimensions and SHA-256 digests are
recorded in `NOTICE-ASSETS.md` at the repository root.

| File | Slot in `BRAND_ASSETS` | Surface |
| --- | --- | --- |
| `ku-naac.webp` | `naac` | The brand lockup: sign-in, every workspace header, the exam runner |
| `campus-evening.webp` | `campusEvening` | Sign-in, full-height left photograph |
| `campus-aerial.webp` | `campusAerial` | Student dashboard hero |
| `campus-day.webp` | `campusDay` | Help centre banner |
| `campus-collage.png` | `campusCollage` | Examination readiness, step 1 |

## The rules

**One lockup, not two marks.** The emblem, the wordmark and the NAAC Grade A+
badge are a single composite raster. The portal renders that one image wherever
the prototype does. Do not try to compose a lockup from separate files — there
are none, and the deployed portal has none either.

**Never substitute artwork for the marks.** A stand-in campus photograph
under-represents the university; a stand-in *logo* misrepresents it and the
accreditation body. If `ku-naac.webp` is ever replaced, it is replaced with other
official artwork.

**Campus surfaces show photographs.** `tests/unit/brand-asset-guards.test.ts`
fails the build if a campus slot names a vector file, if a file is missing, or
if one does not begin with image magic bytes. It is the cheap half of the rule;
`NOTICE-ASSETS.md` is where the human half is recorded.

## Changing one

Replace the file in place, keeping the filename and roughly the aspect ratio.
Every surface sizes its image by one dimension with `object-fit: cover`, so a
different ratio will not distort. If an extension changes, edit the one string
in `app/_components/brand.tsx` and the digest table in `NOTICE-ASSETS.md`.

Brand **colour** is not here: it lives in the token block at the top of
`app/globals.css`.
