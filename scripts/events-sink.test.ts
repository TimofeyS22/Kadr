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
  const on = buildSite('https://example.org/', 'assets/privacy-consent-test.js');
  expect(off['ru/privacy/index.html']).toContain('Нет телеметрии, уходящей с устройства');
  expect(off['en/privacy/index.html']).toContain('No telemetry leaves the device');
  expect(on['ru/privacy/index.html']).toContain('Обезличенная статистика надёжности выключена по умолчанию');
  expect(on['ru/privacy/index.html']).toContain('45 дней');
  expect(on['en/privacy/index.html']).toContain('Anonymous reliability statistics are off by default');
  expect(on['en/privacy/index.html']).toContain('45 days');
  for (const lang of ['ru', 'en']) {
    const name = `${lang}/privacy/index.html`;
    expect(off[name]).not.toContain('role="switch"');
    expect(off[name]).not.toContain('script-src');
    expect(on[name]).toContain('role="switch"');
    expect(on[name]).toContain("script-src 'self'");
    expect(on[name]).toContain('src="../../assets/privacy-consent-test.js"');
    expect(on[name]).toContain('iPhone, iPad');
  }
  expect(Object.keys(on).filter((f) => on[f] !== off[f])).toEqual(['ru/privacy/index.html', 'en/privacy/index.html']);
});
