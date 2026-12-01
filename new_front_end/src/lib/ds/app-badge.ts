/**
 * The number on the icon (2026-12-01, operator: "when there's an approval being sent, and the person
 * has kept the website on their screen, can it also show notifications number on icon"): the asks
 * waiting for this person's answer, on the app's icon (the phone's home screen app, or the desk
 * installed as an app — the browser's own badge) and on the browser tab's little icon. Zero clears
 * both. Best-effort: a browser without a badge just shows the tab's.
 */
/** Each tab icon's own file, kept the first time it is drawn on. */
const own = new WeakMap<HTMLLinkElement, string>();
let drawn = -1;

export function showIconCount(n: number): void {
  if (typeof window === "undefined") return;
  try {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (n > 0) void nav.setAppBadge?.(n)?.catch(() => undefined);
    else void nav.clearAppBadge?.()?.catch(() => undefined);
  } catch {
    /* no badge on this browser */
  }
  void drawTabIcon(n);
}

async function drawTabIcon(n: number): Promise<void> {
  const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'));
  if (!links.length) return;
  for (const l of links) if (!own.has(l) && !l.href.startsWith("data:")) own.set(l, l.href);
  if (n === drawn && (n === 0 || links[0].href.startsWith("data:"))) return;
  drawn = n;
  if (n <= 0) {
    for (const l of links) l.href = own.get(l) ?? l.href;
    return;
  }
  // Drawn on the largest file the page names, so the number stays sharp.
  const base = own.get(links[0]) ?? links[0].href;
  try {
    const img = new Image();
    img.src = base;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(img, 0, 0, 64, 64);
    g.fillStyle = "#B3261E";
    g.beginPath();
    g.arc(44, 20, 20, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#ffffff";
    g.font = "bold 26px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(n > 9 ? "9+" : String(n), 44, 21);
    const url = c.toDataURL("image/png");
    for (const l of links) l.href = url;
  } catch {
    /* the tab keeps its icon */
  }
}
