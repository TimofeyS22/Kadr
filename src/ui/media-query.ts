import { useSyncExternalStore } from 'react';

/** A phone held upright: the editor's sheets rise from the bottom over the timeline and the ribbon (editor.css). */
export const PHONE_UPRIGHT = '(max-width: 899px) and (orientation: portrait)';
export const DESKTOP_EDITOR = '(min-width: 900px) and (min-height: 521px)';
export const DESKTOP_POINTER = '(pointer: fine) and (min-width: 900px)';
/** Whether `query` matches now, and a new render when that changes. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore((changed) => {
    const m = matchMedia(query);
    m.addEventListener('change', changed);
    return () => m.removeEventListener('change', changed);
  }, () => matchMedia(query).matches, () => false);
}
