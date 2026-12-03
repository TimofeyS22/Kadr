import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildSite } from '../seo/render';
import { reliabilityEnabled, withEvents } from './events-sink';

const html = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8');

it('enables stats with one meta flag while leaving the CSP and its hosts unchanged', () => {
  expect(withEvents(html, false)).toBe(html);
  expect(withEvents(html, true).replace(/\s*<meta name="kadr-reliability" content="1" \/>/, '')).toBe(html);
});

it('allows only the explicitly enabled production apex build', () => {
  expect(reliabilityEnabled('1', '', '/')).toBe(true);
  expect(reliabilityEnabled(undefined, '', '/')).toBe(false);
  expect(reliabilityEnabled('1', 'next', '/')).toBe(false);
  expect(reliabilityEnabled('1', '', '/next/')).toBe(false);
});

it('the Privacy pages in a statistics build explain consent and retention in both languages', () => {
  const off = buildSite('https://example.org/');
  const on = buildSite('https://example.org/', true);
  expect(off['ru/privacy/index.html']).toContain('Нет телеметрии, уходящей с устройства');
  expect(off['en/privacy/index.html']).toContain('No telemetry leaves the device');
  expect(on['ru/privacy/index.html']).toContain('Обезличенная статистика выключена по умолчанию');
  expect(on['ru/privacy/index.html']).toContain('45 дней');
  expect(on['en/privacy/index.html']).toContain('Anonymous statistics are off by default');
  expect(on['en/privacy/index.html']).toContain('45 days');
  expect(on['en/privacy/index.html']).toContain('Phones and tablets do not send statistics');
  expect(on['ru/privacy/index.html']).toContain('На телефонах и планшетах статистика не собирается');
  expect(Object.keys(on).filter((f) => on[f] !== off[f])).toEqual(['ru/privacy/index.html', 'en/privacy/index.html']);
});
