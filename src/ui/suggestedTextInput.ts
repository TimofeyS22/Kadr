import { useRef, useState, type FocusEvent, type MouseEvent } from 'react';

type TextField = HTMLInputElement | HTMLTextAreaElement;
const TOUCH_INPUT = '(pointer: coarse)';

export function useSuggestedTextInput(value: string, defaultKey?: string, placeholder?: string) {
  const selected = useRef<string | undefined>(undefined);
  const [touchDraft, setTouchDraft] = useState<string | undefined>(undefined);
  const showPlaceholder = defaultKey !== undefined && touchDraft === defaultKey;

  const select = (field: TextField) => {
    if (defaultKey === undefined || selected.current === defaultKey || !field.value) return;
    selected.current = defaultKey;
    field.select();
  };

  return {
    value: showPlaceholder ? '' : value,
    placeholder: showPlaceholder ? value : placeholder,
    onFocus: (e: FocusEvent<TextField>) => {
      if (defaultKey === undefined || !value) return;
      if (matchMedia(TOUCH_INPUT).matches) {
        // iOS can collapse a selected value after touch focus. Start with an empty editable field
        // while leaving the stored suggestion intact unless the person actually types.
        setTouchDraft(defaultKey);
      } else {
        select(e.currentTarget);
      }
    },
    onBlur: () => { if (touchDraft !== undefined) setTouchDraft(undefined); },
    onMouseDown: (e: MouseEvent<TextField>) => {
      if (matchMedia(TOUCH_INPUT).matches || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ||
        defaultKey === undefined || selected.current === defaultKey || !e.currentTarget.value) return;
      // Default mousedown would collapse the focus selection to the click's caret.
      e.preventDefault();
      e.currentTarget.focus();
      select(e.currentTarget);
    },
  };
}
