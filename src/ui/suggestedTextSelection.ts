import { useRef, type FocusEvent, type MouseEvent, type PointerEvent } from 'react';

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** Select generated text on first focus. Later gestures keep normal caret and word selection. */
export function useSuggestedTextSelection(defaultKey?: string) {
  const selected = useRef<string | undefined>(undefined);
  const touch = useRef<TextField | null>(null);
  const ready = (field: TextField) => defaultKey !== undefined && selected.current !== defaultKey && field.value !== '';
  const select = (field: TextField) => {
    if (!ready(field)) return;
    selected.current = defaultKey;
    field.select();
  };

  return {
    onFocus: (e: FocusEvent<TextField>) => select(e.currentTarget),
    onMouseDown: (e: MouseEvent<TextField>) => {
      if (touch.current || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || !ready(e.currentTarget)) return;
      // Default mousedown would collapse the focus selection to the click's caret.
      e.preventDefault();
      e.currentTarget.focus();
      select(e.currentTarget);
    },
    onPointerDown: (e: PointerEvent<TextField>) => {
      // Let the browser open the software keyboard from the native touch/pen gesture.
      touch.current = e.pointerType !== 'mouse' && ready(e.currentTarget) ? e.currentTarget : null;
    },
    onPointerCancel: () => { touch.current = null; },
    onClick: (e: MouseEvent<TextField>) => {
      const field = touch.current;
      touch.current = null;
      if (field !== e.currentTarget || document.activeElement !== field || defaultKey === undefined) return;
      // The tap can place a caret after focus. Restore the selection only for this first gesture.
      selected.current = defaultKey;
      field.select();
    },
  };
}
