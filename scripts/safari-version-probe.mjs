// V-245: open the built app in the selected iOS Simulator's Mobile Safari and collect its startup result.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const [requested, dist] = process.argv.slice(2);
const evidence = { environment: 'iOS Simulator', requested, runnerImage: process.env.ImageVersion ?? null };
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', timeout: 180_000 });
const matches = (version) => typeof version === 'string' && (version === requested || version.startsWith(`${requested}.`));

const contentTypes = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const probeScript = `
  const readyBy = performance.now() + 15000;
  const check = () => {
    const appReady = !!document.querySelector('.home-foot');
    if (!appReady && performance.now() < readyBy) { setTimeout(check, 250); return; }
    fetch('/__kadr_safari_result', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appReady, ua: navigator.userAgent, secure: isSecureContext,
        videoDecoder: typeof VideoDecoder === 'function', videoEncoder: typeof VideoEncoder === 'function',
        imageDecoder: typeof ImageDecoder === 'function' }),
    });
  };
  setTimeout(check, 0);
`;

function serveBuild(root, index, received) {
  const token = randomUUID();
  const scriptPath = `/__kadr_safari_${token}.js`;
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST' && path === `/__kadr_safari_${token}`) {
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) throw new Error('Probe result too large');
        }
        received(JSON.parse(body));
        res.writeHead(204).end();
      } catch { res.writeHead(400).end(); }
    } else if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(index.replace('</head>', `<script type="module" src="${scriptPath}"></script></head>`));
    } else if (req.method === 'GET' && path === scriptPath) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(probeScript.replace('/__kadr_safari_result', `/__kadr_safari_${token}`));
    } else if (req.method === 'GET') {
      const file = resolve(root, `.${path}`);
      if (!file.startsWith(`${root}${sep}`)) { res.writeHead(404).end(); return; }
      const stream = createReadStream(file);
      stream.on('open', () => {
        res.writeHead(200, { 'Content-Type': contentTypes[extname(file)] ?? 'application/octet-stream' });
        stream.pipe(res);
      });
      stream.on('error', () => { if (!res.headersSent) res.statusCode = 404; res.end(); });
    } else res.writeHead(405).end();
  });
}

let server, timer, bootedHere;
try {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(requested ?? '') || !dist) throw new Error('Usage: safari-version-probe.mjs <iOS version> <dist directory>');
  const root = resolve(dist);
  const index = await readFile(resolve(root, 'index.html'), 'utf8');
  if (!index.includes('</head>')) throw new Error('Production index is missing its head');
  const { runtimes, devices } = JSON.parse(simctl('list', '-j'));
  const ios = runtimes.filter((item) => item.isAvailable && item.identifier.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'));
  const runtime = ios.find((item) => matches(item.version));
  if (!runtime) throw new Error(`iOS ${requested} unavailable. Installed iOS runtimes: ${ios.map((item) => item.version).join(', ') || 'none'}`);
  const phones = (devices[runtime.identifier] ?? []).filter((item) => item.isAvailable && item.deviceTypeIdentifier?.startsWith('com.apple.CoreSimulator.SimDeviceType.iPhone-'));
  const phone = phones.find((item) => item.name === 'iPhone 17') ?? phones[0];
  if (!phone) throw new Error(`No available iPhone Simulator for iOS ${runtime.version}`);
  evidence.commit = process.env.KADR_BUILD_REVISION ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  evidence.runtime = { version: runtime.version, build: runtime.buildversion, device: phone.name };
  if (phone.state === 'Shutdown') {
    simctl('boot', phone.udid);
    bootedHere = phone.udid;
  }
  simctl('bootstatus', phone.udid, '-b');

  const { promise: result, resolve: received } = Promise.withResolvers();
  server = serveBuild(root, index, received);
  await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
  simctl('openurl', phone.udid, `http://127.0.0.1:${server.address().port}/`);
  const expired = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('Mobile Safari reported no startup result within 45 seconds')), 45_000); });
  evidence.page = await Promise.race([result, expired]);
  const ua = evidence.page.ua ?? '';
  evidence.safari = { version: ua.match(/\bVersion\/(\d+(?:\.\d+)+)/)?.[1] };
  if (!/\biPhone\b.*\bMobile\/.*\bSafari\//.test(ua) || !matches(evidence.safari.version)) {
    throw new Error(`Unexpected browser for iOS ${requested}: ${ua}`);
  }
  if (!evidence.page.appReady || !evidence.page.secure) throw new Error('Kadr home did not load in a secure context in Mobile Safari');
  evidence.status = 'passed';
} catch (error) {
  evidence.status = 'failed';
  evidence.error = error.message;
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  server?.close();
  server?.closeAllConnections();
  if (bootedHere) {
    try { simctl('shutdown', bootedHere); }
    catch (error) { console.warn(`Could not shut down the simulator: ${error.message}`); }
  }
  console.log(JSON.stringify(evidence, null, 2));
}
