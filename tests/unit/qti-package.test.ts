import { describe, expect, it } from 'vitest';
import { readQtiPackage, sniffQti } from '@/lib/services/imports/qti-package';
import { QTI_FLAGS } from '@/lib/engine';
import { DraftFlag, DraftQuestionRow } from '@/lib/contracts';
import { documentKindOf, validateDocumentUpload } from '@/lib/services/imports/pdf-text';
import {
  QTI_CHOICE_ITEM,
  QTI_ESSAY_ITEM,
  QTI_HOTSPOT_ITEM,
  qtiManifest,
} from '@/tests/fixtures/qti-items';
import {
  billionLaughsQtiPackage,
  manifestlessQtiPackage,
  qtiPackageBytes,
  sampleQtiPackage,
  xxeManifestQtiPackage,
  xxeQtiPackage,
  zipBombQtiPackage,
  zipSlipQtiPackage,
} from '@/tests/fixtures/qti';

/**
 * Reading a QTI content package (Pass 13).
 *
 * The exit check this file exists for: **a malicious package is REFUSED, not
 * processed.** Both named attacks are asserted — an XXE payload and an
 * entity-expansion bomb — and so are the zip-level ones, because a QTI upload is
 * a zip wrapping XML and either layer alone would be a false sense of safety.
 */

const file = (bytes: Uint8Array, name = 'package.zip') => ({ name, bytes });
const messages = (outcome: ReturnType<typeof readQtiPackage>): string =>
  outcome.ok ? '' : outcome.issues.map((issue) => issue.message).join(' | ');

describe('readQtiPackage — an ordinary package', () => {
  it('maps every item it can and flags the one it cannot', () => {
    const outcome = readQtiPackage(file(sampleQtiPackage()));

    expect(outcome.ok, messages(outcome)).toBe(true);
    if (!outcome.ok) return;

    const { rows, notes } = outcome.read;
    expect(notes.manifestFound).toBe(true);
    expect(rows).toHaveLength(8);
    expect(rows.map((row) => row.type)).toEqual([
      'mcq_single',
      'mcq_multi',
      'true_false',
      'numeric',
      'ordering',
      'matching',
      'essay',
      // The hotspot: mapped to a row that says so rather than dropped.
      'mcq_single',
    ]);

    const hotspot = rows[7];
    expect(hotspot?.flags).toContain('qti_unsupported_interaction');
    expect(hotspot?.notes.join(' ')).toMatch(/hotspot/);

    // Ordinals are 1..n in document order, which is what the review screen keys on.
    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('reads a single assessmentItem XML file, which is how one question travels', () => {
    const outcome = readQtiPackage(file(new TextEncoder().encode(QTI_ESSAY_ITEM), 'essay.xml'));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.read.rows).toHaveLength(1);
    expect(outcome.read.rows[0]?.type).toBe('essay');
    expect(outcome.read.notes.manifestFound).toBe(false);
  });

  it('scans every XML file when there is no manifest, and says that it did', () => {
    const outcome = readQtiPackage(file(manifestlessQtiPackage()));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.read.rows).toHaveLength(1);
    expect(outcome.read.issues.map((issue) => issue.message).join(' ')).toMatch(
      /no imsmanifest\.xml/,
    );
  });

  it('reports a file the manifest names but the package does not contain', () => {
    const bytes = qtiPackageBytes([
      {
        path: 'imsmanifest.xml',
        content: qtiManifest([
          { identifier: 'RES-1', href: 'items/present.xml' },
          { identifier: 'RES-2', href: 'items/missing.xml' },
        ]),
      },
      { path: 'items/present.xml', content: QTI_CHOICE_ITEM },
    ]);

    const outcome = readQtiPackage(file(bytes));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.read.rows).toHaveLength(1);
    expect(outcome.read.notes.skipped[0]?.reason).toMatch(/not in the package/);
    expect(messages({ ok: false, kind: 'failed', issues: outcome.read.issues })).toMatch(
      /could not be read as a question/,
    );
  });

  it('says when the package also describes an exam', () => {
    const manifest = qtiManifest([{ identifier: 'RES-1', href: 'items/one.xml' }]).replace(
      '  </resources>',
      '    <resource identifier="TEST-1" type="imsqti_test_xmlv2p1" href="test.xml">\n' +
        '      <file href="test.xml"/>\n' +
        '    </resource>\n  </resources>',
    );

    const outcome = readQtiPackage(
      file(
        qtiPackageBytes([
          { path: 'imsmanifest.xml', content: manifest },
          { path: 'items/one.xml', content: QTI_CHOICE_ITEM },
          { path: 'test.xml', content: '<assessmentTest identifier="T" title="t"/>' },
        ]),
      ),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.read.notes.testFound).toBe(true);
    expect(outcome.read.issues.map((issue) => issue.message).join(' ')).toMatch(
      /Only the QUESTIONS are imported/,
    );
  });

  it('refuses a zip with no assessment items, naming the QTI versions it reads', () => {
    const outcome = readQtiPackage(
      file(qtiPackageBytes([{ path: 'readme.txt', content: 'not a package' }])),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe('unparseable');
    expect(messages(outcome)).toMatch(/QTI 1\.2 and QTI 3\.0 packages are not read/);
  });
});

describe('readQtiPackage — malicious packages are refused, not processed', () => {
  it('refuses the WHOLE package when one item carries an XXE payload', () => {
    const outcome = readQtiPackage(file(xxeQtiPackage()));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;

    expect(outcome.kind).toBe('unparseable');
    expect(messages(outcome)).toMatch(/document-type declaration/i);
    expect(messages(outcome)).toMatch(/XXE/);
    // The other item in that package was perfectly good. It is still not imported:
    // an archive carrying a payload is not a question paper with a problem in it.
    expect(messages(outcome)).toMatch(/No question from this package was imported/);
  });

  it('refuses a package whose MANIFEST is the payload', () => {
    const outcome = readQtiPackage(file(xxeManifestQtiPackage()));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(messages(outcome)).toMatch(/manifest was refused/);
    expect(messages(outcome)).toMatch(/Nothing in the package was read/);
  });

  it('refuses an entity-expansion bomb without expanding it', () => {
    const started = Date.now();
    const outcome = readQtiPackage(file(billionLaughsQtiPackage()));
    const elapsed = Date.now() - started;

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(messages(outcome)).toMatch(/entity expansion/i);
    // 2 kB of input would be about a gigabyte expanded. Nothing was expanded.
    expect(elapsed).toBeLessThan(1_000);
  });

  it('refuses a decompression bomb from its declared size', () => {
    const outcome = readQtiPackage(file(zipBombQtiPackage()));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(messages(outcome)).toMatch(/refused/);
    expect(messages(outcome)).toMatch(/limit/);
  });

  it('refuses an archive containing a path that escapes it', () => {
    const outcome = readQtiPackage(file(zipSlipQtiPackage()));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(messages(outcome)).toMatch(/escape/);
    expect(messages(outcome)).toMatch(/Nothing in it was read/);
  });

  it('treats a merely broken item as one bad question, not as an attack', () => {
    const outcome = readQtiPackage(
      file(
        qtiPackageBytes([
          {
            path: 'imsmanifest.xml',
            content: qtiManifest([
              { identifier: 'RES-1', href: 'items/good.xml' },
              { identifier: 'RES-2', href: 'items/broken.xml' },
            ]),
          },
          { path: 'items/good.xml', content: QTI_CHOICE_ITEM },
          { path: 'items/broken.xml', content: '<assessmentItem><itemBody>' },
        ]),
      ),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.read.rows).toHaveLength(1);
    expect(outcome.read.notes.skipped).toHaveLength(1);
    expect(outcome.read.notes.skipped[0]?.file).toBe('items/broken.xml');
  });
});

describe('what the upload endpoint accepts', () => {
  it('recognises a package and a bare item by their bytes', () => {
    expect(sniffQti(file(sampleQtiPackage()))).toBe(true);
    expect(sniffQti(file(new TextEncoder().encode(QTI_HOTSPOT_ITEM), 'item.xml'))).toBe(true);
    expect(sniffQti(file(new TextEncoder().encode('plain text'), 'notes.txt'))).toBe(false);
  });

  it('files a package as kind "qti" so the worker picks the right reader', () => {
    expect(documentKindOf(file(sampleQtiPackage()))).toBe('qti');
    expect(documentKindOf(file(new TextEncoder().encode(QTI_CHOICE_ITEM), 'q.xml'))).toBe('qti');
    expect(documentKindOf(file(new TextEncoder().encode('%PDF-1.7'), 'a.pdf'))).toBe('pdf');
    expect(documentKindOf(file(new TextEncoder().encode('Q1. Hello'), 'a.txt'))).toBe('text');
  });

  it('accepts a .zip upload and still refuses an unrelated binary', () => {
    expect(validateDocumentUpload(file(sampleQtiPackage()))).toEqual([]);

    const issues = validateDocumentUpload(file(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), 'a.out'));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]?.message).toMatch(/not a \.pdf, \.txt, \.zip/);
  });
});

describe('the engine and the contract agree about flags', () => {
  /**
   * Not a formality.
   *
   * `parseRows()` DROPS a draft row that fails `DraftQuestionRow.safeParse()`,
   * so a flag the engine emits and the contract's enum does not accept would
   * make that question vanish from the review screen with no error anywhere —
   * the quietest possible failure in a pass whose whole point is that nothing is
   * dropped quietly.
   */
  it('every flag the engine can emit is one the contract accepts', () => {
    for (const flag of QTI_FLAGS) {
      expect(DraftFlag.options, `"${flag}" is missing from DraftFlag`).toContain(flag);
    }
  });

  it('a row carrying every QTI flag still parses', () => {
    const parsed = DraftQuestionRow.safeParse({
      ordinal: 1,
      stem: 'Anything',
      flags: [...QTI_FLAGS],
    });
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it('a real package round-trips through the contract without losing a row', () => {
    const outcome = readQtiPackage(file(sampleQtiPackage()));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const rows = outcome.read.rows.map((row) => DraftQuestionRow.safeParse(row));
    expect(rows.every((row) => row.success)).toBe(true);
    expect(rows).toHaveLength(8);
  });
});
