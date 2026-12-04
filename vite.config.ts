/// <reference types="vitest/config" />
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA, type ManifestOptions, type VitePWAOptions } from 'vite-plugin-pwa';
import { APP_TITLE, DEFAULT_SITE, appMeta, buildSite } from './seo/render.ts';
import { reliabilityEnabled, withEvents } from './scripts/events-sink.ts';
import { noReservePlugin } from './scripts/no-reserve.ts';
import { oneCopyPlugin } from './scripts/one-copy.ts';

// Dev-only e2e hook: lets browser tests save an exported file into fixtures/ for ffprobe checks.
const e2eUpload: Plugin = {
  name: 'kadr-e2e-upload',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/__e2e/upload', (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const name = String(req.headers['x-file-name'] ?? 'export.bin').replace(/[^\w.-]/g, '');
        writeFileSync(join(import.meta.dirname, 'fixtures', name), Buffer.concat(chunks));
        res.end('ok');
      });
    });
  },
};

// public/ort exists only for the dev server; the production bundle ships its own hashed copy of the WASM. The
// asyncify ONNX Runtime (27 MB) is the build transformers.js would pick; the speech worker loads the plain one
// (asr.worker.ts), so it is never requested and stays out of the site (every deploy keeps old files, docs/12).
let outDir = 'dist';
const dropUnusedOrt: Plugin = {
  name: 'kadr-drop-unused-ort',
  apply: 'build',
  configResolved(c) { outDir = resolve(c.root, c.build.outDir); },
  closeBundle() {
    rmSync(join(outDir, 'ort'), { recursive: true, force: true });
    if (!existsSync(join(outDir, 'assets'))) return;
    for (const f of readdirSync(join(outDir, 'assets'), { withFileTypes: true })) {
      if (f.isFile() && /^ort-wasm-simd-threaded\.asyncify-.*\.wasm$/.test(f.name)) rmSync(join(outDir, 'assets', f.name));
    }
  },
};

// The candidate at /Kadr/next/ (V-234, src/lib/stage.ts): its own cache names, its own worker, and no search engine.
const STAGE = process.env.VITE_STAGE === 'next' ? 'next' : '';
const own = (name: string) => (STAGE ? `${STAGE}:${name}` : name);
const base = process.env.KADR_BASE ?? '/';
const reliability = reliabilityEnabled(process.env.KADR_RELIABILITY, STAGE, base);
/** The candidate's name on the Home Screen: the live one's, marked. */
const stageManifest = (m: Partial<ManifestOptions>): Partial<ManifestOptions> => (STAGE ? { ...m, name: `${m.name ?? ''} · ${STAGE}`, short_name: `${m.short_name ?? ''} ${STAGE}` } : m);
/** The worker's caches under the candidate's own names (the live ones keep theirs, written out for the tests). */
type Caching = NonNullable<NonNullable<VitePWAOptions['workbox']>['runtimeCaching']>;
const ownCaches = (routes: Caching): Caching =>
  routes.map((r) => (r.options?.cacheName ? { ...r, options: { ...r.options, cacheName: own(r.options.cacheName) } } : r));
const stageNoindex: Plugin = {
  name: 'kadr-stage-noindex',
  apply: 'build',
  enforce: 'post',
  transformIndexHtml: (html) => (STAGE ? html.replace('<head>', '<head>\n    <meta name="robots" content="noindex" />') : html),
  // The task pages too; the sitemap and robots.txt are the live site's, and /Kadr/next/robots.txt is read by nobody.
  generateBundle(_options, bundle) {
    if (!STAGE) return;
    for (const [name, file] of Object.entries(bundle)) {
      if (file.type !== 'asset') continue;
      if (name === 'sitemap.xml' || name === 'robots.txt') delete bundle[name];
      else if (name.endsWith('.html') && typeof file.source === 'string' && !file.source.includes('name="robots"')) {
        file.source = file.source.replace('<head>', '<head>\n<meta name="robots" content="noindex" />');
      }
    }
  },
};

// Task pages, sitemap and robots.txt (docs/08 C) next to the app, plus the app's own description and Open Graph.
const site = process.env.KADR_SITE ?? DEFAULT_SITE;
let privacyEntry: string | undefined;
const taskPages: Plugin = {
  name: 'kadr-task-pages',
  apply: 'build',
  transformIndexHtml: (html) => withEvents(html.replace('<title>Chetko</title>', `<title>${APP_TITLE}</title>\n    ${appMeta(site)}`), reliability),
  buildStart() {
    if (reliability) privacyEntry = this.emitFile({ type: 'chunk', id: resolve(import.meta.dirname, 'src/lib/privacy-consent.ts'), name: 'privacy-consent' });
  },
  generateBundle() {
    const script = privacyEntry ? this.getFileName(privacyEntry) : undefined;
    for (const [fileName, source] of Object.entries(buildSite(site, script))) this.emitFile({ type: 'asset', fileName, source });
  },
};

/** The app version shown in the home footer: package.json is the one place it is set. */
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * The notices the licenses of what ships ask to be kept with it (MIT, BSD, ISC, Apache, OFL; audit V-115): every package
 * in the bundle, from the bundle itself, so the list cannot fall behind. The Licenses page links to it.
 */
const thirdPartyLicenses: Plugin = {
  name: 'kadr-third-party-licenses',
  apply: 'build',
  generateBundle(_options, bundle) {
    const pkgName = /node_modules\/((?:@[^/]+\/)?[^/]+)\//g;
    const names = new Set<string>(Object.keys((JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> }).dependencies).filter((n) => n.startsWith('@fontsource/')));
    for (const item of Object.values(bundle)) {
      if (item.type !== 'chunk') continue;
      for (const id of item.moduleIds) for (const m of id.matchAll(pkgName)) names.add(m[1]);
    }
    const out: string[] = ['Open-source software in Chetko, and the notices its licenses ask to be kept with it.', ''];
    for (const name of [...names].sort()) {
      const dir = join('node_modules', name);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string; license?: string };
      const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f));
      out.push('='.repeat(72), `${name} ${meta.version ?? ''} (${meta.license ?? 'see the package'})`, '='.repeat(72), file ? readFileSync(join(dir, file), 'utf8').trim() : '(the package carries no license file)', '');
    }
    this.emitFile({ type: 'asset', fileName: 'third-party-licenses.txt', source: out.join('\n') });
  },
};

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  // One React however node_modules is reached: in a session's git worktree it is a symlink into the main checkout, and
  // React came in by both paths, two copies and a blank page (S-1-11; scripts/one-copy.ts fails the build on that).
  resolve: { dedupe: ['react', 'react-dom'] },
  // GitHub Pages serves the app from /<repo>/; CI sets KADR_BASE=/Kadr/.
  base,
  // A chunk named after a dot-folder (@soundtouchjs/core's "dist" → ".dist-*.js") is skipped by the precache glob:
  // voice effects and pitch-kept speed then fail offline. Chunk names never start with a dot.
  build: {
    rollupOptions: {
      output: {
        chunkFileNames: (c) => `assets/${c.name.replace(/^\.+/, '') || 'chunk'}-[hash].js`,
      },
    },
  },
  plugins: [
    react(),
    thirdPartyLicenses,
    oneCopyPlugin, // one copy of each package: two Reacts are a blank page (S-1-11)
    noReservePlugin, // mediabunny reserves no 4 GiB of address space per output (docs/12 §1.3 item 14)
    e2eUpload,
    dropUnusedOrt,
    taskPages,
    stageNoindex,
    VitePWA({
      registerType: 'prompt', // the app decides when a new version takes over (src/main.tsx)
      includeAssets: ['icon.svg', 'apple-touch-icon.png'], // the iPhone's Home Screen takes a PNG, not the SVG
      manifest: stageManifest({
        name: 'Chetko — video editor',
        short_name: 'Chetko',
        description: 'Private video editor with on-device editing and optional server captions.',
        theme_color: '#161616',
        background_color: '#161616',
        display: 'standalone',
        orientation: 'portrait',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
        // Android: "Share → Chetko" from the gallery (installed PWA). Handled by public/share-target.js (docs/08 B).
        share_target: {
          action: 'share-target', method: 'POST', enctype: 'multipart/form-data',
          params: { files: [{ name: 'media', accept: ['video/*', 'image/*', 'audio/*'] }] },
        },
      }),
      workbox: {
        importScripts: ['share-target.js'],
        // Workbox's legacy cache cleanup matches scopes by substring, so activating /Kadr/ deletes the
        // /Kadr/next/ precache (V-234). Each worker still prunes obsolete entries from its own precache.
        cleanupOutdatedCaches: false,
        // Every font from the first visit: the interface's, and every face a text or caption style can pick, so a style
        // never used before is drawn with its own face offline, in the preview and the file (D-16, owner's choice
        // 2026-11-11: 2.5 MB more on the first visit, in the background, once; hashed names are not fetched again).
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // On-device AI (speech model runtime, noise reduction) is large: cache it on first use instead of up front.
        globIgnores: ['**/rnnoise-*.js', '**/asr.worker-*.js', '**/vision.worker-*.js', '**/vision_bundle-*.js', '**/vision_wasm_internal-*.js', '**/vision_wasm_module_internal-*.js', 'ru/**', 'en/**'],
        // Task pages are plain pages from the network, never the app shell. Nor is the candidate (V-234): its pages
        // are another build under another worker, and the live site's shell in their place would run the live code.
        navigateFallbackDenylist: [/^\/api\//, /\/(ru|en)\//, ...(STAGE ? [] : [new RegExp(`^${base}next/`)])],
        maximumFileSizeToCacheInBytes: 4_000_000,
        runtimeCaching: ownCaches([
          // Private job results must never enter a service-worker cache.
          { urlPattern: ({ url }) => url.pathname.startsWith('/api/'), handler: 'NetworkOnly' },
          {
            // Model files from Hugging Face are fetched by the service worker itself: when WebKit lets a request of a
            // controlled page go past the worker, it drops the Range header (FACT, 2026-10-28), and the model would
            // come whole instead of in resumable parts (src/engine/modelFiles.ts).
            urlPattern: ({ url }) => /(^|\.)(huggingface\.co|hf\.co)$/.test(url.hostname),
            handler: 'NetworkOnly',
          },
          {
            // Each pattern below leaves the candidate's files to its own worker (V-234): its scope is inside this one's.
            // Written out in each function, which workbox copies into the worker as text.
            urlPattern: ({ url }) => /\/assets\/(rnnoise|asr\.worker|vision\.worker|vision_bundle|vision_wasm_internal|vision_wasm_module_internal|ort-wasm|selfie_segmenter|deeplab_v3|blaze_face_short_range)[-.]/.test(url.pathname)
              && !url.pathname.startsWith(new URL('next/', (self as unknown as { registration: { scope: string } }).registration.scope).pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'kadr-ai', expiration: { maxEntries: 32 } }, // two generations of the speech runtime fit
          },
          {
            // Music library: the list refreshes in the background; tracks are kept once heard or added. Range
            // requests (audio preview streaming) go to the network: a cached full response can't answer them.
            urlPattern: ({ url }) => /\/music\/music\.json$/.test(url.pathname) && !url.pathname.startsWith(new URL('next/', (self as unknown as { registration: { scope: string } }).registration.scope).pathname),
            handler: 'StaleWhileRevalidate',
            // No list kept and no network: the page gets an answer marked so, which it says as «the server did not answer»
            // (S-1-6), not a refusal of the whole request, which WebKit also reported as an unhandled page error (SW-D-7).
            options: { cacheName: 'kadr-music-list', plugins: [{ handlerDidError: async () => new Response(null, { status: 503, statusText: 'Offline', headers: { 'x-kadr-no-network': '1' } }) }] },
          },
          {
            urlPattern: ({ url, request }) => /\/music\/tracks\//.test(url.pathname) && !request.headers.has('range') && !url.pathname.startsWith(new URL('next/', (self as unknown as { registration: { scope: string } }).registration.scope).pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'kadr-music', expiration: { maxEntries: 60 } },
          },
          {
            // The precache answers for this version's fonts. This keeps the faces a tab of another version asks for
            // (deploy skew), once used, with room for every face: one let go would draw with a fallback face offline.
            // 191 faces with the fonts of docs/18; src/engine/fontFiles.test.ts keeps the count under this limit.
            urlPattern: ({ url }) => /\.woff2$/.test(url.pathname) && !url.pathname.startsWith(new URL('next/', (self as unknown as { registration: { scope: string } }).registration.scope).pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'kadr-fonts', expiration: { maxEntries: 300 } },
          },
        ]),
      },
    }),
  ],
  // Builds with VITE_MODEL_HOST=/hf/ (simulator and device tests, asr.worker.ts) fetch models from their own origin;
  // the preview server relays to Hugging Face and follows its redirects to the file CDN itself.
  preview: { proxy: { '/hf/': { target: 'https://huggingface.co', changeOrigin: true, followRedirects: true, rewrite: (p) => p.replace(/^\/hf/, '') } } },
  // Pre-bundle lazily imported packages so the dev server doesn't reload the page when they are first used.
  optimizeDeps: {
    include: ['@huggingface/transformers', '@soundtouchjs/core', '@mediapipe/tasks-vision', '@shiguredo/rnnoise-wasm', 'fflate'],
    rolldownOptions: { plugins: [noReservePlugin] },
  },
  worker: { plugins: () => [noReservePlugin] },
  // e2e/*.unit.ts: the e2e tests' own arithmetic (Playwright runs only *.spec.ts and *.test.ts there).
  test: { include: ['src/**/*.test.ts', 'seo/**/*.test.ts', 'scripts/**/*.test.ts', 'e2e/**/*.unit.ts'] },
});
