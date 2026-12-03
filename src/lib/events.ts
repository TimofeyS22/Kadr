// The local telemetry buffer supplies only operation boundaries. The wire message never includes its props.
import { IOS } from './device';
import { own, STAGE } from './stage';

const PATH = '/api/reliability/v1/count';
const CONSENT = own('kadr.reliability.optin');
const PENDING = own('kadr.reliability.pending.');
const PER_LOAD = 200;

const OPERATIONS = ['export', 'captions', 'reel', 'import'] as const;
type Operation = typeof OPERATIONS[number];
type Outcome = 'started' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
type Cohort = { day: string; operation: Operation; device: 'desktop' };
type Finish = (outcome: 'succeeded' | 'failed' | 'cancelled') => void;
let enrolled = 0;

export function sinkConfig(): boolean {
  return !STAGE && !IOS && !/Android|Mobile/.test(navigator.userAgent)
    && typeof matchMedia !== 'undefined' && matchMedia('(pointer: fine)').matches
    && typeof document !== 'undefined' && !!document.querySelector('meta[name="kadr-reliability"][content="1"]');
}

export function statsOptedIn(): boolean {
  try { return localStorage.getItem(CONSENT) === '1'; } catch { return false; }
}

function pendingKeys(): string[] {
  return Object.keys(localStorage).filter((key) => key.startsWith(PENDING));
}

export function setStatsOptIn(on: boolean): boolean {
  try {
    if (on) localStorage.setItem(CONSENT, '1');
    else {
      localStorage.removeItem(CONSENT);
      for (const key of pendingKeys()) localStorage.removeItem(key);
    }
  } catch { /* An unavailable preference store fails closed. */ }
  return statsOptedIn();
}

// Keep the pre-existing setting for the in-memory diagnostic buffer.
export function optedOut(): boolean {
  try { return localStorage.getItem(own('kadr.telemetry.optout')) === '1'; } catch { return false; }
}

function enabled(): boolean {
  return sinkConfig() && !navigator.webdriver && !!navigator.locks && statsOptedIn();
}

function send(cohort: Cohort, outcome: Outcome): void {
  if (!enabled()) return;
  const { day, device, operation } = cohort;
  void fetch(PATH, {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
    redirect: 'error', keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day, device, operation, outcome }),
  }).catch(() => undefined);
}

export function startReliability(operation: Operation): Finish {
  if (!enabled() || enrolled >= PER_LOAD) return () => undefined;
  enrolled++;
  const key = PENDING + crypto.randomUUID(); // Local lock and journal key only.
  const cohort: Cohort = {
    day: new Date().toISOString().slice(0, 10),
    device: 'desktop',
    operation,
  };
  let finish: Finish = () => {};
  const promise = new Promise<Parameters<Finish>[0]>((resolve) => { finish = resolve; });
  void navigator.locks.request(key, async () => {
    if (!enabled()) return;
    localStorage.setItem(key, JSON.stringify(cohort));
    send(cohort, 'started');
    const outcome = await promise;
    const pending = localStorage.getItem(key) !== null;
    localStorage.removeItem(key);
    if (pending) send(cohort, outcome);
  }).catch(() => undefined);
  return finish;
}

/** A free lock means the page that started this attempt is gone. Other tabs keep their own attempts. */
export function sendAbandoned(): void {
  if (!enabled()) return;
  try {
    for (const key of pendingKeys()) {
      void navigator.locks.request(key, { ifAvailable: true }, (lock) => {
        if (!lock || !enabled()) return;
        const json = localStorage.getItem(key);
        if (!json) return;
        localStorage.removeItem(key);
        const cohort = JSON.parse(json) as Cohort;
        if (/^\d{4}-\d{2}-\d{2}$/.test(cohort.day) && cohort.device === 'desktop' && OPERATIONS.includes(cohort.operation)) {
          send(cohort, 'interrupted');
        }
      }).catch(() => undefined);
    }
  } catch { /* An unavailable journal never blocks startup. */ }
}
