"use client";

import { useEffect } from "react";

/**
 * A double-click on a row that opens on one click (2026-12-01, operator: "sometimes say i clicked on
 * a booking in departures and closing … usually its double clicks, the next page it shows, shows it
 * with everything selected"). The first press opens the booking; the second lands on the new page,
 * and the browser takes it as the second half of a double-click begun on a page that is gone and
 * selects the whole page. For a moment after a press that changed the page, a second press starts no
 * selection, and any selection it made is cleared. A double-click on the same page still selects a
 * word as ever (to copy a booking number), and nothing in a box being typed in is touched.
 */
export function useNoSelectAfterOpen(): void {
  useEffect(() => {
    let last = { at: 0, where: "" };
    const here = () => `${window.location.pathname}${window.location.search}`;
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.isContentEditable || t.closest("input, textarea, select, [contenteditable='true']") !== null);
    const onDown = (e: MouseEvent) => {
      if (e.detail <= 1) {
        last = { at: Date.now(), where: here() };
        return;
      }
      if (Date.now() - last.at < 1000 && here() !== last.where && !typing(e.target)) {
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, []);
}
