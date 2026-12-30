import { expect, test } from '@playwright/test';

test('theme choice survives reload and overrides the system preference', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?room=theme-check');
  const root = page.locator('html');
  const dark = page.getByRole('button', { name: 'Switch to dark theme' });
  const light = page.getByRole('button', { name: 'Switch to light theme' });

  await dark.click();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(light).toBeVisible();
  await expect(root).toHaveAttribute('data-theme', 'dark');

  await light.click();
  await expect(root).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(dark).toBeVisible();
  await expect(root).toHaveAttribute('data-theme', 'light');
});

test('Markdown preview renders new blocks as the document changes', async ({ page }) => {
  await page.goto('/?room=preview-check');
  const preview = page.locator('.preview-content');
  await page.locator('.cm-content').click();
  await page.keyboard.insertText('# Notes\n\n- First\n- Second\n\n');
  await expect(preview.getByRole('heading', { level: 1 })).toHaveText('Notes');
  await expect(preview.getByRole('listitem')).toHaveText(['First', 'Second']);

  await page.keyboard.insertText('```\nconst x = 1;\n```\n\n[Details](https://example.org/notes)');
  await expect(preview.locator('pre code')).toHaveText('const x = 1;');
  await expect(preview.getByRole('link', { name: 'Details' })).toHaveAttribute('href', 'https://example.org/notes');
});
