// Text QA imports the source renderer. Resolve Fontsource through shared dependency links without allowing their parent workspace.
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = dirname(dirname(realpathSync(new URL('../node_modules/@fontsource/inter', import.meta.url))));
const server = await createServer({
  root,
  server: {
    host: '127.0.0.1',
    port: Number(process.env.KADR_TEXT_QA_PORT ?? 4232),
    strictPort: true,
    fs: { allow: [root, modules] },
  },
});
await server.listen();
server.printUrls();
