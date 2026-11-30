import { expectTone, probe } from '../../../e2e/qa-media-kit.ts';

const [resumed, suspended, muted] = process.argv.slice(2);
const duration = (file) => Number(probe(file).format.duration);
const start = duration(resumed) - 0.75;
console.log('resumed', JSON.stringify(expectTone(resumed, 'resumed', 440, [start])));
for (const [kind, file, at] of [['suspended Chromium', suspended, duration(suspended) - 0.75], ['muted copy', muted, start]]) {
  const { streams, format } = probe(file);
  console.log(kind, 'streams:', streams.map((stream) => stream.codec_type).join('/'), 'duration:', format.duration, 'start:', at);
  try {
    expectTone(file, kind, 440, [at]);
    throw new Error('silent negative control was not rejected');
  } catch (error) {
    const message = String(error);
    if (!message.includes(`${kind} RMS`) || !message.includes('Received:') || !message.includes('0.03')) throw error;
    console.log(message.replace(/\x1b\[[0-9;]+m/g, ''));
  }
}
