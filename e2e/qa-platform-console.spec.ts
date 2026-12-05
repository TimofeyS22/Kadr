// Q-2 walks the named project and clip settings, four export formats, Home, sample, and template in both languages.
// Device capture and model inference have their own scenarios. The shared audit fails on unexplained console errors.
import { expect, test, type Page } from '@playwright/test';
import { TASK_IDS } from '../src/core/taskIds';
import { RU } from '../src/lib/locale-ru';
import { audits, exportAs, fx, importFiles, selectClip, sheet } from './qa-platform-kit';

const VIDEO = ['Adjust', 'Filters', 'Effects', 'Crop', 'Transform', 'Mask', 'Chroma key', 'Speed', 'Volume', 'Voice', 'Captions', 'Hide faces', 'Remove pauses'];
const PROJECT = ['Captions', 'Text', 'Stickers', 'Music', 'Sounds', 'Canvas', 'Reel in 1 tap', 'Record'];

async function openAndCloseSheet(page: Page, name: string) {
  await page.locator('.toolbar').getByRole('button', { name, exact: true }).click();
  await expect(sheet(page), `${name} opens its sheet`).toBeVisible();
  await page.waitForTimeout(500); // Observe effects started on opening before dismissing the sheet.
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
}

for (const locale of ['en', 'ru'] as const) {
  test.describe(() => {
    audits({ locale });
    const tr = (text: string) => locale === 'ru' ? RU[text] ?? text : text;
    test(`the console stays clean (${locale}) through project and clip sheets, four exports, sample and template (Q-2)`, async ({ page }, info) => {
      test.setTimeout(600_000);
      await page.goto('./');
      await page.getByRole('button', { name: tr('New project') }).click();
      await page.locator('.aspect-card', { hasText: '9:16' }).click();
      await expect(page.locator('.preview-canvas')).toBeVisible();
      await importFiles(page, tr('Media'), ['landscape.mp4', 'photo.png']);
      const main = page.locator('.tl-row.main .clip');
      await expect(main).toHaveCount(2);
      const leaveSelection = async () => {
        const back = page.locator('.toolbar .tool-back');
        if (await back.isVisible()) await back.click();
      };
      await leaveSelection();
      await importFiles(page, tr('Audio'), ['music.m4a']);
      const audio = page.locator('.tl-row.audio .clip');
      await expect(audio).toHaveCount(1);
      await leaveSelection();
      await importFiles(page, tr('Overlay'), ['landscape.mp4']);
      const overlay = page.locator('.tl-row.overlay .clip');
      await expect(overlay).toHaveCount(1);

      for (const name of VIDEO) {
        await selectClip(page, main.first());
        await openAndCloseSheet(page, tr(name));
      }
      await selectClip(page, audio.first());
      await openAndCloseSheet(page, tr('Beat'));
      await selectClip(page, overlay.first());
      await openAndCloseSheet(page, tr('Layers'));
      for (const name of PROJECT) {
        await leaveSelection();
        await openAndCloseSheet(page, tr(name));
      }
      await leaveSelection();
      for (const format of ['Photo', 'GIF', 'Audio', 'Video'] as const) await exportAs(page, info, format, { locale });

      await page.getByRole('button', { name: tr('Back to projects') }).first().click();
      await page.getByRole('button', { name: tr('Try a sample') }).click();
      await expect(main.first()).toBeVisible({ timeout: 60_000 });
      await page.getByRole('button', { name: tr('Play'), exact: true }).click();
      await page.waitForTimeout(1500);
      await page.getByRole('button', { name: tr('Pause'), exact: true }).click();
      await page.getByRole('button', { name: tr('Back to projects') }).first().click();
      const chooser = page.waitForEvent('filechooser');
      await page.locator('.template-card').first().click();
      await (await chooser).setFiles([fx('photo.png'), fx('person.jpg')]);
      await expect(page.locator('.tl-row .clip').first()).toBeVisible({ timeout: 60_000 });
    });
  });
}

test.describe(() => {
  audits();
  test('every task page leads into Kadr at a task it knows, whose banner it shows; an unknown task opens Home (Q-32)', async ({ page, request }) => {
    test.setTimeout(240_000);
    const pages = new Set<string>();
    for (const lang of ['en', 'ru']) {
      const index = await (await request.get(`./${lang}/`)).text();
      for (const m of index.matchAll(/href="([\w-]+)\/"/g)) if (!['licenses', 'privacy'].includes(m[1])) pages.add(`${lang}/${m[1]}/`);
    }
    expect(pages.size, `task pages found: ${[...pages].join(' ')}`).toBeGreaterThanOrEqual(10);
    const seen = new Set<string>();
    for (const p of pages) {
      const html = await (await request.get(`./${p}`)).text();
      const task = /#\/start\/([\w-]+)/.exec(html)?.[1];
      expect(task, `${p} links into a task`).toBeTruthy();
      expect(TASK_IDS as readonly string[], `${p}: «${task}» is a task Kadr knows`).toContain(task);
      seen.add(task!);
    }
    for (const task of seen) {
      await page.goto(`./#/start/${task}`);
      await expect(page.locator('.task-banner'), `#/start/${task}`).toBeVisible();
      expect((await page.locator('.task-banner').textContent())?.trim().length, `#/start/${task} names its task`).toBeGreaterThan(10);
    }
    await page.goto('./#/start/no-such-task');
    await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
    await expect(page.locator('.task-banner')).toHaveCount(0);
  });
});
