import { expect, test, type Page } from '@playwright/test';
import { PASSWORD, signInAsExaminer } from './fixtures';

/**
 * Two defects a tester could see and no other suite could.
 *
 *  * Every dialog stole the focus from its own inputs after one keystroke:
 *    `Modal`'s effect depended on an inline `onClose`, so it re-ran on every
 *    render. `fill()` sets a value in one go and passes regardless, which is why
 *    this TYPES, one key at a time.
 *  * The import preview painted a long question over the answer column: the cell
 *    had a max-width and inherited `white-space: nowrap`. Asserted from the
 *    rendered geometry, because the markup was always right.
 */

const ADMIN_EMAIL = `admin@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`;

async function signInAsAdmin(page: Page) {
  await page.goto('/login');
  await page.fill('#email', ADMIN_EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/admin', { timeout: 30_000 });
}

test('a dialog field keeps the focus while somebody types in it', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto('/admin/students');
  await page.getByTestId('add-candidate').click();

  const name = page.getByTestId('candidate-name');
  await name.click();
  await page.keyboard.type('Asha Patel', { delay: 20 });
  await expect(name).toHaveValue('Asha Patel');
  await expect(name).toBeFocused();

  const email = page.getByTestId('candidate-email');
  await email.click();
  await page.keyboard.type('asha@example.test', { delay: 20 });
  await expect(email).toHaveValue('asha@example.test');

  // Tab goes round inside the dialog, in both directions, and never behind it.
  const dialog = page.getByRole('dialog');
  for (const key of [...Array<string>(12).fill('Tab'), ...Array<string>(12).fill('Shift+Tab')]) {
    await page.keyboard.press(key);
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  }

  // Selecting text and letting go outside the dialog is not a request to close it.
  const box = (await name.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await expect(name).toHaveValue('Asha Patel');

  // On a phone the whole dialog is on the screen, not running off its right edge.
  await page.setViewportSize({ width: 390, height: 844 });
  const frame = (await dialog.boundingBox())!;
  expect(frame.x).toBeGreaterThanOrEqual(0);
  expect(frame.x + frame.width).toBeLessThanOrEqual(390);

  // The behaviour the effect exists for still works: Escape closes, focus returns.
  await page.keyboard.press('Escape');
  await expect(name).toHaveCount(0);
  await expect(page.getByTestId('add-candidate')).toBeFocused();
});

test('a long question wraps in the import preview instead of covering the answer', async ({
  page,
}) => {
  await signInAsExaminer(page);
  await page.goto('/examiner/import');

  // One of words, and one with nowhere to break: a pasted link or a formula.
  const unbroken = `https://example.test/${'segment'.repeat(30)}`;
  const stem = `Which of these statements about ${'the transport layer of a network '.repeat(6)}is correct?`;
  await page.getByTestId('import-file').setInputFiles({
    name: 'long.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      `type,stem,optionA,optionB,correct,marks\nmcq_single,"${stem}",First,Second,A,1\nmcq_single,"${unbroken}",First,Second,B,1\n`,
    ),
  });
  await page.getByTestId('import-preview').click();

  const cell = page.locator('td.cell-text', { hasText: 'transport layer' });
  await expect(cell).toBeVisible();
  // The TEXT must fit its cell; a cell's own box never shows the overflow.
  const overflow = await cell.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // And the words of one column must never touch the words of the next, measured
  // from the text itself: two cells can sit side by side while their text overlaps.
  for (const width of [1440, 1100, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const rows = await page
      .locator('tr', { has: page.locator('td.cell-text') })
      .evaluateAll((nodes) =>
        nodes.map((row) =>
          [...row.children].flatMap((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const { left, right, width: inked } = range.getBoundingClientRect();
            return inked > 0 ? [{ text: node.textContent ?? '', left, right }] : [];
          }),
        ),
      );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const cells of rows) {
      expect(cells.length).toBeGreaterThan(2);
      for (const [index, next] of cells.entries()) {
        const previous = cells[index - 1];
        if (!previous) continue;
        expect(
          next.left - previous.right,
          `"${previous.text.slice(0, 30)}" and "${next.text.slice(0, 30)}" at ${width}px`,
        ).toBeGreaterThanOrEqual(8);
      }
    }
  }
});

test('a long exam name wraps on the review screen, clear of its label', async ({ page }) => {
  await signInAsExaminer(page);
  await page.goto('/examiner/exams/new');
  const title = `Molecular Therapeutics End Semester Examination ${'Longword'.repeat(8)}`;
  await page.fill('#w-title', title);
  for (let screen = 1; screen < 4; screen += 1) await page.getByTestId('wizard-next').click();

  const row = page.locator('.check-row', { hasText: title });
  await expect(row).toBeVisible();
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const measured = await row.evaluate((node) => {
      const [label, value] = [node.children[0]!, node.children[1]!].map((child) =>
        child.getBoundingClientRect(),
      );
      return {
        gap: value!.left - label!.right,
        spill: node.scrollWidth - node.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(measured.gap, `at ${width}px`).toBeGreaterThanOrEqual(8);
    expect(measured.spill, `at ${width}px`).toBeLessThanOrEqual(1);
    expect(measured.page, `at ${width}px`).toBeLessThanOrEqual(1);
  }
});
