import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Mechanical guard: campus imagery is REAL PHOTOGRAPHY, never drawn.
 *
 * ## Why this test exists
 *
 * The portal shipped a hand-drawn SVG "campus" illustration for two passes. It
 * was never a decision anyone made — it was a placeholder that stopped looking
 * like one, because a vector file sitting in an asset slot is indistinguishable
 * from a real asset until somebody opens it. The rule is now explicit: a campus
 * surface shows a photograph of a campus, and if there is no photograph to
 * show, the work stops and somebody is told. Drawing a stand-in is not an
 * option available to a future pass under deadline.
 *
 * This is the cheap half of that rule — the half a reviewer gets for free. The
 * dear half (is this photograph actually of Karnavati University?) is a human
 * judgement, and `NOTICE-ASSETS.md` is where it is recorded and tracked.
 *
 * ## What it does NOT check
 *
 * It says nothing about the two BRAND MARKS. `ku-flame-logo.svg` and
 * `naac-a-plus-badge.svg` are vector on purpose and will stay vector when the
 * official artwork arrives — a logo is line art, and the failure mode there is
 * the opposite one: a *photographic* stand-in for a logo would be worse than a
 * drawn one, because it would look authentic. Those two are tracked by the
 * NOTICE file and by the README's "never substitute artwork for the marks",
 * not by a file-extension check that cannot tell a real mark from a drawn one.
 */

const ROOT = process.cwd();
const BRAND_DIR = join(ROOT, 'public', 'assets', 'brand');
const BRAND_MODULE = join(ROOT, 'app', '_components', 'brand.tsx');

/** Extensions a browser will decode as a raster photograph. */
const RASTER = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif']);

/**
 * Vector files permitted in the brand folder.
 *
 * There are none. The deployed portal's emblem, wordmark and NAAC badge are a
 * single composite RASTER (`ku-naac.webp`) — that is the official artwork, not
 * a stand-in for it — so the folder holds no line art at all and the drawn-SVG
 * exemption this set used to carry is gone.
 */
const VECTOR_ALLOWED = new Set<string>();

function brandFiles(): string[] {
  return readdirSync(BRAND_DIR).filter((name) => statSync(join(BRAND_DIR, name)).isFile());
}

/** Every `key: '/assets/...'` pair declared in BRAND_ASSETS. */
function brandAssetPaths(): Record<string, string> {
  const source = readFileSync(BRAND_MODULE, 'utf8');
  const start = source.indexOf('export const BRAND_ASSETS');
  expect(start, 'BRAND_ASSETS is no longer declared in app/_components/brand.tsx').toBeGreaterThan(
    -1,
  );

  const end = source.indexOf('} as const;', start);
  expect(end, 'BRAND_ASSETS is no longer a closed `as const` object').toBeGreaterThan(start);

  const block = source.slice(start, end);
  const found: Record<string, string> = {};
  for (const match of block.matchAll(/(\w+)\s*:\s*'(\/assets\/[^']+)'/gu)) {
    found[match[1]!] = match[2]!;
  }
  return found;
}

describe('brand assets · campus imagery is photography', () => {
  it('no campus artwork is a vector file', () => {
    const drawn = brandFiles().filter(
      (name) => extname(name).toLowerCase() === '.svg' && !VECTOR_ALLOWED.has(name),
    );

    expect(
      drawn,
      'a campus surface shows a photograph; see NOTICE-ASSETS.md rather than drawing one',
    ).toEqual([]);
  });

  it('every campus slot in BRAND_ASSETS points at a raster file', () => {
    const paths = brandAssetPaths();
    const campusKeys = Object.keys(paths).filter((key) => key.toLowerCase().startsWith('campus'));

    // A positive control: if the keys are ever renamed, this test must fail
    // loudly rather than quietly assert nothing. Four surfaces use campus
    // imagery — the sign-in panel, the dashboard hero, the help banner and the
    // readiness collage.
    expect(campusKeys.length, 'BRAND_ASSETS declares no campus* slots any more').toBe(4);

    const nonRaster = campusKeys.filter((key) => !RASTER.has(extname(paths[key]!).toLowerCase()));
    expect(nonRaster, 'campus slots must name a .jpg/.png/.webp/.avif, never a drawing').toEqual(
      [],
    );
  });

  it('every campus slot resolves to a file that is actually present', () => {
    const paths = brandAssetPaths();
    const missing = Object.entries(paths)
      .filter(([key]) => key.toLowerCase().startsWith('campus'))
      .filter(([, path]) => {
        try {
          return !statSync(join(ROOT, 'public', path.replace(/^\//u, ''))).isFile();
        } catch {
          return true;
        }
      })
      .map(([key, path]) => `${key} -> ${path}`);

    expect(missing, 'a brand slot naming a file that does not exist renders a broken image').toEqual(
      [],
    );
  });

  it('each campus file carries real image bytes, not a renamed drawing', () => {
    /*
      Decide from the BYTES, not the extension — the Pass 7 rule about uploaded
      media, applied to our own repository. An SVG saved as `campus-login.jpg`
      would pass every check above and still be a cartoon on the login screen.
    */
    const MAGIC: ReadonlyArray<readonly [string, readonly number[]]> = [
      ['jpeg', [0xff, 0xd8, 0xff]],
      ['png', [0x89, 0x50, 0x4e, 0x47]],
      // RIFF....WEBP — the first four bytes are enough to exclude text.
      ['webp', [0x52, 0x49, 0x46, 0x46]],
    ];

    const wrong: string[] = [];
    for (const name of brandFiles()) {
      if (!RASTER.has(extname(name).toLowerCase())) continue;
      const head = readFileSync(join(BRAND_DIR, name)).subarray(0, 12);
      const ok = MAGIC.some(([, bytes]) => bytes.every((byte, index) => head[index] === byte));
      if (!ok) wrong.push(name);
    }

    expect(wrong, 'these files do not begin with image magic bytes').toEqual([]);
  });

  it('every shipped image is recorded in NOTICE-ASSETS.md', () => {
    /*
      Provenance has to be written down somewhere a release checklist will find
      it — a comment in a TSX file is not that place. This asserts the NOTICE
      still names every raster file in the folder, so deleting the record is as
      hard as deleting the images.
    */
    const notice = readFileSync(join(ROOT, 'NOTICE-ASSETS.md'), 'utf8');
    const campusFiles = brandFiles().filter((name) => RASTER.has(extname(name).toLowerCase()));

    expect(campusFiles.length, 'no campus photographs are installed').toBeGreaterThan(0);

    const unrecorded = campusFiles.filter((name) => !notice.includes(name));
    expect(unrecorded, 'every shipped photograph needs its source recorded').toEqual([]);
  });
});
