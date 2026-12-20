import { useEffect, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && (el.offsetParent !== null || el === document.activeElement),
  );
}

function isCloseButton(el: HTMLElement): boolean {
  if (el.classList.contains('modal__close') || el.classList.contains('app-settings__close') || el.classList.contains('viewer__close')) {
    return true;
  }
  const aria = el.getAttribute('aria-label')?.toLowerCase() ?? '';
  return aria === 'close' || aria.startsWith('close ');
}

function isTopmostDialog(container: HTMLElement): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  if (!dialogs.length) return true;
  return dialogs[dialogs.length - 1] === container;
}

/**
 * Traps keyboard Tab/Shift+Tab focus inside a modal dialog container,
 * moves initial focus to `[data-autofocus]` / `[autofocus]` or the first non-close interactive control,
 * and restores focus to the previously focused element on unmount.
 */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    if (!active) return;
    const prev = document.activeElement as HTMLElement | null;

    const timer = window.setTimeout(() => {
      const container = containerRef.current;
      if (!container) return;
      if (container.contains(document.activeElement) && document.activeElement !== container) return;
      const explicit = container.querySelector<HTMLElement>('[data-autofocus], [autofocus]');
      if (explicit && explicit.offsetParent !== null && !(explicit as HTMLButtonElement).disabled) {
        explicit.focus();
        return;
      }
      const focusables = getFocusable(container);
      const preferred = focusables.find((el) => !isCloseButton(el)) ?? focusables[0];
      if (preferred) {
        preferred.focus();
      } else {
        if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
        container.focus();
      }
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container || !isTopmostDialog(container)) return;
      const focusables = getFocusable(container);
      if (!focusables.length) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!current || !container.contains(current) || current === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!current || !container.contains(current) || current === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown, true);
      if (prev && prev.isConnected) {
        try { prev.focus(); } catch { /* ignore */ }
      }
    };
  }, [containerRef, active]);
}
