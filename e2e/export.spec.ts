import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('exports the document as .md and .txt, named after the room', async ({ page }) => {
  await page.goto('/?room=team/notes');
  await page.locator('.cm-content').click();
  await page.keyboard.insertText('# Café 👋\n\n- **bold**\n');
  await expect(page.locator('.preview-content')).toContainText('bold');

  const exportButton = page.getByRole('button', { name: 'Export', exact: true });
  for (const extension of ['md', 'txt']) {
    const downloadPromise = page.waitForEvent('download');
    await exportButton.click();
    const button = (await exportButton.boundingBox())!;
    const menu = (await page.locator('#export-menu').boundingBox())!;
    expect(menu.x).toBeCloseTo(button.x, 0);
    expect(menu.y).toBeGreaterThanOrEqual(button.y + button.height);
    await page.getByRole('menuitem', { name: `(.${extension})` }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`team_notes.${extension}`);
    expect(await readFile(await download.path(), 'utf8')).toBe('# Café 👋\n\n- **bold**\n');
  }
});
