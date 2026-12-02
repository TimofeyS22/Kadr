import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TASK_IDS } from '../src/core/taskIds';
import { APP_TITLE, LANGS, appMeta, buildSite } from './render';
import { PAGES } from './tasks';

const SITE = 'https://example.test/Kadr/';
const files = buildSite(SITE);
const all = Object.entries(files).filter(([f]) => f.endsWith('.html'));
const isLegal = (f: string) => /\/(privacy|licenses)\/index\.html$/.test(f);
const html = all.filter(([f]) => !isLegal(f));
const legal = all.filter(([f]) => isLegal(f));
const tag = (s: string, re: RegExp) => re.exec(s)?.[1] ?? '';
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

describe('task pages (docs/08 C)', () => {
  it('cover every app task once, in both languages: 10 × 2 pages plus two hubs', () => {
    expect(PAGES.map((p) => p.task).sort()).toEqual([...TASK_IDS].sort());
    expect(html.length).toBe(PAGES.length * LANGS.length + LANGS.length);
  });

  it('shows the localized public brand while links keep the existing site address', () => {
    expect(APP_TITLE).toMatch(/^Chetko — /);
    expect(appMeta(SITE)).toContain('<meta property="og:site_name" content="Chetko">');
    expect(appMeta(SITE)).toContain(`<link rel="canonical" href="${SITE}">`);
    for (const [file, text] of all) {
      const brand = file.startsWith('ru/') ? 'Чётко' : 'Chetko';
      expect(text, file).toContain(`<meta property="og:site_name" content="${brand}">`);
      expect(text, file).toMatch(new RegExp(`<a class="brand" href="[^"]+">${brand}</a>`));
    }
  });

  it('every page fits the limits: title ≤ 60, description ≤ 160, 3–5 steps, 3–4 questions, ≤ 20 KB', () => {
    for (const [f, s] of html) {
      expect(decode(tag(s, /<title>(.*?)<\/title>/)).length, f).toBeLessThanOrEqual(60);
      expect(decode(tag(s, /<meta name="description" content="(.*?)">/)).length, f).toBeLessThanOrEqual(160);
      expect(Buffer.byteLength(s), f).toBeLessThanOrEqual(20_000);
      expect(s, f).toMatch(/<h1>.+<\/h1>/);
    }
    for (const p of PAGES) for (const l of LANGS) {
      expect(p.steps[l].length).toBeGreaterThanOrEqual(3);
      expect(p.steps[l].length).toBeLessThanOrEqual(5);
      expect(p.faq[l].length).toBeGreaterThanOrEqual(3);
      expect(p.faq[l].length).toBeLessThanOrEqual(4);
    }
  });

  it('titles, descriptions and H1s are unique', () => {
    for (const re of [/<title>(.*?)<\/title>/, /<meta name="description" content="(.*?)">/, /<h1>(.*?)<\/h1>/]) {
      const all = html.map(([, s]) => tag(s, re));
      expect(new Set(all).size).toBe(all.length);
    }
  });

  it('JSON-LD parses, with SoftwareApplication, HowTo and FAQPage on task pages', () => {
    for (const [f, s] of html) {
      const ld = JSON.parse(tag(s, /<script type="application\/ld\+json">(.*?)<\/script>/s)) as { '@graph'?: { '@type': string }[]; '@type'?: string };
      const types = ld['@graph']?.map((x) => x['@type']) ?? [ld['@type']];
      if (f.split('/').length === 3) expect(types, f).toEqual(['SoftwareApplication', 'HowTo', 'FAQPage']);
      else expect(types, f).toEqual(['SoftwareApplication']);
    }
  });

  it('has no scripts or third-party requests, and links only to pages that exist or to app tasks', () => {
    for (const [f, s] of html) {
      expect(s.match(/<script(?! type="application\/ld\+json")/g), f).toBeNull();
      expect(s.match(/(?:src|href)="https?:\/\/(?!example\.test\/Kadr\/)/g), f).toBeNull();
      for (const href of [...s.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1])) {
        const url = new URL(href, SITE + f);
        expect(url.href.startsWith(SITE), `${f} → ${href}`).toBe(true);
        const rel = url.pathname.slice(new URL(SITE).pathname.length);
        if (url.hash) {
          expect(rel, `${f} → ${href}`).toBe('');
          expect(TASK_IDS as readonly string[], `${f} → ${href}`).toContain(url.hash.replace('#/start/', ''));
        } else if (rel) expect(files[`${rel}index.html`], `${f} → ${href}`).toBeDefined();
      }
    }
  });

  it('the hub says how a video gets in on an iPhone: from Photos or Files, not the Share menu, which Safari keeps from sites (V-148, docs/16 §8)', () => {
    const said: Record<string, RegExp[]> = {
      ru: [/<h2>Как добавить видео<\/h2>/, /На iPhone — из «Фото» или «Файлов»/, /в меню «Поделиться» «Чётко» не появится/],
      en: [/<h2>How to add a video<\/h2>/, /On an iPhone, from Photos or Files/, /Chetko won’t appear in its Share menu/],
    };
    for (const l of LANGS) for (const re of said[l]) expect(decode(files[`${l}/index.html`]), `${l}: ${re}`).toMatch(re);
  });

  it('canonical and hreflang are absolute; the sitemap lists every page', () => {
    for (const [f, s] of html) {
      expect(tag(s, /<link rel="canonical" href="(.*?)">/), f).toBe(SITE + f.replace(/index\.html$/, ''));
      for (const l of LANGS) expect(s, f).toMatch(new RegExp(`hreflang="${l}" href="${SITE.replace(/\./g, '\\.')}${l}/`));
    }
    const locs = [...files['sitemap.xml'].matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
    expect(locs.length).toBe(all.length + 1);
    expect(files['robots.txt']).toContain(`Sitemap: ${SITE}sitemap.xml`);
  });
});

describe('privacy and licenses (docs/12 stage 6)', () => {
  it('exist in both languages with a title, a description, an H1 and no scripts', () => {
    expect(legal.map(([f]) => f).sort()).toEqual(['en/licenses/index.html', 'en/privacy/index.html', 'ru/licenses/index.html', 'ru/privacy/index.html']);
    for (const [f, s] of legal) {
      expect(decode(tag(s, /<title>(.*?)<\/title>/)).length, f).toBeLessThanOrEqual(60);
      expect(decode(tag(s, /<meta name="description" content="(.*?)">/)).length, f).toBeLessThanOrEqual(160);
      expect(s, f).toMatch(/<h1>.+<\/h1>/);
      expect(s.match(/<script(?! type="application\/ld\+json")/g), f).toBeNull();
      expect(s.match(/src="https?:/g), f).toBeNull(); // links out, never loads anything from elsewhere
    }
  });
  it('give the attributions the licenses ask for: SOVA (CC BY 4.0) with changes, MPL source, every model', () => {
    for (const lang of LANGS) {
      const s = files[`${lang}/licenses/index.html`];
      expect(s).toContain('href="https://huggingface.co/datasets/bond005/sova_rudevices"');
      expect(s).toContain('href="https://creativecommons.org/licenses/by/4.0/"');
      expect(s).toContain('href="https://github.com/Vanilagy/mediabunny"');
      expect(s).toContain('scripts/no-reserve.ts');
      for (const m of ['GigaAM v3', 'FastConformer', 'Whisper', 'Silero VAD', 'Selfie Segmenter', 'BlazeFace', 'RNNoise', 'SIL Open Font License', 'CC0 1.0']) expect(s, `${lang}: ${m}`).toContain(m);
    }
  });
  it('name every bundled font family, each one under the OFL (CLAUDE.md §4)', () => {
    const deps = Object.keys((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> }).dependencies);
    const fonts = deps.filter((d) => /^@fontsource(?:-variable)?\//.test(d)); // the variable faces too (Geologica, docs/17)
    expect(fonts.length).toBeGreaterThan(30);
    for (const f of fonts) {
      const dir = new URL(`../node_modules/${f}/`, import.meta.url);
      const family = (JSON.parse(readFileSync(new URL('metadata.json', dir), 'utf8')) as { family: string }).family;
      expect((JSON.parse(readFileSync(new URL('package.json', dir), 'utf8')) as { license: string }).license, f).toBe('OFL-1.1');
      for (const lang of LANGS) expect(files[`${lang}/licenses/index.html`], `${lang}: ${family}`).toContain(family);
    }
  });
});
