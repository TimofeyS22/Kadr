// The local diagnostic buffer is separate. A count contains only the fields listed in send().
import { own, STAGE } from './stage';

const PATH = '/api/reliability/v2/count';
const CONSENT = own('kadr.reliability.optin.v2');
const PENDING = own('kadr.reliability.pending.v2.');
const PER_LOAD = 200;

const OPERATIONS = ['export', 'captions', 'reel', 'import'] as const;
const DEVICES = ['desktop', 'iphone', 'ipad', 'android'] as const;
type Operation = typeof OPERATIONS[number];
type Device = typeof DEVICES[number];
type Outcome = 'started' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
type Cohort = { day: string; operation: Operation; device: Device };
type Pending = { cohort: Cohort; consent: string };
type Finish = (outcome: 'succeeded' | 'failed' | 'cancelled') => void;
let enrolled = 0;

export function sinkConfig(): boolean {
  return !STAGE && typeof document !== 'undefined'
    && !!document.querySelector('meta[name="kadr-reliability"][content="1"]');
}

function consentToken(): string | null {
  try { return localStorage.getItem(CONSENT); } catch { return null; }
}

export const statsOptedIn = (): boolean => !!consentToken();

function pendingKeys(): string[] {
  return Object.keys(localStorage).filter((key) => key.startsWith(PENDING));
}

/** A short, shared lock orders preference changes with the actual sends in other tabs. */
export async function setStatsOptIn(on: boolean): Promise<boolean> {
  if (!sinkConfig() || !navigator.locks) return statsOptedIn();
  try {
    await navigator.locks.request(CONSENT, () => {
      if (on) {
        if (!consentToken()) localStorage.setItem(CONSENT, crypto.randomUUID());
      } else {
        localStorage.removeItem(CONSENT);
        for (const key of pendingKeys()) localStorage.removeItem(key);
      }
    });
  } catch { /* The Privacy switch reflects the actual persisted setting. */ }
  return statsOptedIn();
}

/** Re-read persisted consent when the Privacy page receives a change from another tab. */
export function isStatsPreferenceChange(event: StorageEvent): boolean {
  return event.key === CONSENT || event.key === null;
}

// Keep the pre-existing setting for the in-memory diagnostic buffer.
export function optedOut(): boolean {
  try { return localStorage.getItem(own('kadr.telemetry.optout')) === '1'; } catch { return false; }
}

function sendingToken(): string | null {
  return sinkConfig() && !navigator.webdriver && navigator.locks ? consentToken() : null;
}

function deviceClass(): Device {
  const { userAgent, platform, maxTouchPoints } = navigator;
  if (/iPhone|iPod/.test(userAgent)) return 'iphone';
  if (/iPad/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)) return 'ipad';
  if (/Android/.test(userAgent)) return 'android';
  return 'desktop';
}

function send({ day, device, operation }: Cohort, outcome: Outcome): void {
  void fetch(PATH, {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
    redirect: 'error', keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day, device, operation, outcome }),
  }).catch(() => undefined);
}

export function startReliability(operation: Operation): Finish {
  const consent = sendingToken();
  if (!consent || enrolled >= PER_LOAD) return () => undefined;
  enrolled++;
  const key = PENDING + crypto.randomUUID(); // Local lock and journal key only.
  const cohort: Cohort = { day: new Date().toISOString().slice(0, 10), device: deviceClass(), operation };
  let finish: Finish = () => {};
  const promise = new Promise<Parameters<Finish>[0]>((resolve) => { finish = resolve; });
  void navigator.locks.request(key, async () => {
    const started = await navigator.locks.request(CONSENT, () => {
      if (sendingToken() !== consent) return false;
      localStorage.setItem(key, JSON.stringify({ cohort, consent } satisfies Pending));
      send(cohort, 'started');
      return true;
    });
    if (!started) return;
    const outcome = await promise;
    await navigator.locks.request(CONSENT, () => {
      const pending = localStorage.getItem(key) !== null;
      localStorage.removeItem(key);
      if (pending && sendingToken() === consent) send(cohort, outcome);
    });
  }).catch(() => undefined);
  return finish;
}

/** A free attempt lock means its original page is gone. Other tabs keep their own attempts. */
export function sendAbandoned(): void {
  if (!sendingToken()) return;
  try {
    for (const key of pendingKeys()) {
      void navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        await navigator.locks.request(CONSENT, () => {
          const consent = sendingToken();
          if (!consent) return;
          const json = localStorage.getItem(key);
          if (!json) return;
          localStorage.removeItem(key);
          const entry = JSON.parse(json) as Pending;
          if (entry.consent === consent && /^\d{4}-\d{2}-\d{2}$/.test(entry.cohort.day)
            && DEVICES.includes(entry.cohort.device) && OPERATIONS.includes(entry.cohort.operation)) {
            send(entry.cohort, 'interrupted');
          }
        });
      }).catch(() => undefined);
    }
  } catch { /* An unavailable journal never blocks startup. */ }
}
