import { useEffect, useState } from 'react';

/** Keep view filters through detail navigation without storing item drafts. */
export function useViewState<T extends string | boolean>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored: unknown = JSON.parse(sessionStorage.getItem(`navmark.view.${key}`) ?? 'null');
      return typeof stored === typeof initial ? (stored as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(`navmark.view.${key}`, JSON.stringify(value));
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [key, value]);
  return [value, setValue] as const;
}
