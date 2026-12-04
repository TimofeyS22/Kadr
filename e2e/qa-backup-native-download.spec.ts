import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { newProject, withKadr } from './qa-media-kit';

test('a later pack cannot cancel the first pending native backup download', async ({ playwright }, info) => {
  await withKadr(playwright, info, async (page) => {
    await newProject(page);
    await page.getByRole('button', { name: 'Back to projects' }).click();
    const pack = page.getByRole('button', { name: 'Save a backup of Project 1', exact: true });
    const firstOffer = await page.evaluateHandle(() => {
      const state = { anchor: null as HTMLAnchorElement | null };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (!state.anchor && this.download.endsWith('.kadr')) {
          state.anchor = this;
          HTMLAnchorElement.prototype.click = click;
          return;
        }
        click.call(this);
      };
      return state;
    });
    await pack.click();
    await expect.poll(() => firstOffer.evaluate(({ anchor }) => anchor?.href), {
      message: 'the first pack created a URL before native download starts',
    }).toMatch(/^blob:/);
    expect(await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) if (name.startsWith('backup-')) return true;
      return false;
    }), 'the pending offer is backed by OPFS').toBe(true);

    const second = page.waitForEvent('download');
    await pack.click();
    const secondPath = info.outputPath('second.kadr');
    await (await second).saveAs(secondPath);
    execFileSync('unzip', ['-tq', secondPath]);

    // Let the browser consume the original URL directly, without reading or copying the Blob first.
    const first = page.waitForEvent('download');
    await firstOffer.evaluate(({ anchor }) => anchor!.click());
    const firstPath = info.outputPath('first.kadr');
    const download = await first;
    await download.saveAs(firstPath);
    expect(await download.failure()).toBeNull();
    execFileSync('unzip', ['-tq', firstPath]);
    expect(execFileSync('unzip', ['-p', firstPath, 'project.json']))
      .toEqual(execFileSync('unzip', ['-p', secondPath, 'project.json']));
  });
});
