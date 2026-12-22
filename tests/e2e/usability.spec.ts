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

  const stem = `Which of these statements about ${'the transport layer of a network '.repeat(6)}is correct?`;
  await page.getByTestId('import-file').setInputFiles({
    name: 'long.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      `type,stem,optionA,optionB,correct,marks\nmcq_single,"${stem}",First,Second,A,1\n`,
    ),
  });
  await page.getByTestId('import-preview').click();

  const cell = page.locator('td.cell-text', { hasText: 'transport layer' });
  await expect(cell).toBeVisible();
  // The TEXT must fit its cell; a cell's own box never shows the overflow.
  const overflow = await cell.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
