import { isStatsPreferenceChange, setStatsOptIn, sinkConfig, statsOptedIn } from './events';

const panel = document.querySelector<HTMLElement>('#reliability-consent');
const toggle = panel?.querySelector<HTMLInputElement>('input');
const error = panel?.querySelector<HTMLElement>('[role="status"]');

if (sinkConfig() && panel && toggle && error && navigator.locks) {
  const refresh = () => { toggle.checked = statsOptedIn(); };
  refresh();
  panel.hidden = false;
  window.addEventListener('pageshow', refresh);
  window.addEventListener('storage', (event) => { if (isStatsPreferenceChange(event)) refresh(); });
  toggle.addEventListener('change', async () => {
    const requested = toggle.checked;
    const focused = document.activeElement === toggle;
    toggle.disabled = true;
    const saved = await setStatsOptIn(requested);
    refresh();
    toggle.disabled = false;
    if (focused && document.activeElement === document.body) toggle.focus();
    error.hidden = saved === requested;
  });
}
