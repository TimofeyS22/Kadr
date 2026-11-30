import { preview } from 'vite';
import { resolve } from 'node:path';

const holdWorker = process.env.PRIVACY_HOLD_SW === '1';
const server = await preview({
  build: { outDir: resolve(process.env.PRIVACY_DIST ?? 'dist') },
  preview: { host: '127.0.0.1', port: 4682, strictPort: true },
  plugins: [{
    name: 'privacy-test-observe-http',
    configurePreviewServer(previewServer) {
      previewServer.middlewares.use((req, res, next) => {
        const requestUrl = req.url ?? '/';
        const parsed = new URL(requestUrl, 'http://127.0.0.1:4682');
        if (parsed.pathname === '/sw.js' || /^[?][txw]=/.test(parsed.search) || parsed.pathname.startsWith('/.kadr-privacy-')) {
          const chunks = [];
          req.on('data', bytes => chunks.push(bytes));
          req.on('end', () => console.log(JSON.stringify({
            method: req.method,
            request: requestUrl,
            cookie: req.headers.cookie ?? null,
            serviceWorker: req.headers['service-worker'] ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          })));
          if (holdWorker && parsed.pathname === '/sw.js') return;
        }
        next();
      });
    },
  }],
});
server.printUrls();
