import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

/**
 * Text contrast for the elements axe cannot evaluate.
 *
 * `accessibility.spec.ts` fails on serious and critical axe violations, but axe
 * reports `color-contrast` as *incomplete* — neither pass nor fail — whenever it
 * cannot resolve what is behind the text. On this site that is 143 nodes on the
 * homepage alone, because the page is built on gradients and translucent fills.
 * So the accessibility suite was green on contrast not because contrast was good
 * but because it was unmeasured, and two genuine failures were hiding there:
 * the bankroll slider's $100/$10,000 labels at 1.6:1 (text-slate-700 is a
 * light-background shade) and the hero trust row at 3.8:1.
 *
 * Measuring this correctly took three attempts, and the two wrong ones are worth
 * recording because both are easy to repeat:
 *
 *   1. Sampling the worst pixel in each element's box reported 108/142 failing.
 *      A box contains padding, siblings and the element's own accent fill, none
 *      of which sits behind a glyph.
 *   2. Restricting to glyph pixels but parsing `getComputedStyle().color` still
 *      reported 100/142. Tailwind v4 reports colours as `oklch(...)`, and
 *      reading its first three numbers as RGB turns light emerald into
 *      near-black, so every oklch element measured as invisible.
 *
 * What works is comparing rendered pixels on both sides and parsing no colours
 * at all: screenshot the page, hide the text, screenshot again, and at the
 * pixels that changed — the glyphs — compare the painted text against the
 * backdrop now visible underneath. Two consecutive screenshots of this page
 * differ in 96 of 9.2M pixels, so the diff really does isolate the text.
 */

const ROUTES = ['/', '/daily-picks', '/leaderboard', '/profile'];

/**
 * Floors, deliberately under the WCAG AA thresholds of 4.5 and 3.
 *
 * The tightest legitimately passing text on the homepage measures 4.66:1, so a
 * check pinned at exactly 4.5 would sit 0.16 from the edge and risk failing on
 * nothing but a font-rasterisation difference between machines. These floors
 * keep enough room to be trustworthy while still catching the real failures,
 * which measured 1.6 and 3.8. A check that cries wolf gets switched off, and a
 * switched-off check protects nothing.
 */
const FLOOR_NORMAL = 4.2;
const FLOOR_LARGE = 2.8;

for (const route of ROUTES) {
  test(`${route} text that axe cannot evaluate still has real contrast`, async ({ page }) => {
    await page.route('**://site.api.espn.com/**', (r) => r.abort());
    await page.route('**://api.the-odds-api.com/**', (r) => r.abort());
    await page.goto(route, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);

    const axe = await new AxeBuilder({ page }).withTags(['wcag2aa']).analyze();
    const unresolved = (axe.incomplete.find((i) => i.id === 'color-contrast')?.nodes ?? [])
      .map((n) => n.target.join(' '));
    test.skip(unresolved.length === 0, 'axe resolved every contrast check on this route');

    const meta = await page.evaluate((selectors) => {
      const found: Array<Record<string, unknown>> = [];
      selectors.forEach((selector, index) => {
        let el: Element | null;
        try {
          el = document.querySelector(selector);
        } catch {
          return; // axe's escaped selectors are not always re-queryable
        }
        if (!el) return;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (!(el.textContent || '').trim() || rect.width < 2 || rect.height < 2) return;
        el.setAttribute('data-contrast-probe', String(index));
        found.push({
          selector,
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
          fontSize: Number.parseFloat(style.fontSize),
          fontWeight: style.fontWeight,
          x: rect.x,
          y: rect.y,
          w: rect.width,
          h: rect.height,
        });
      });
      return found;
    }, unresolved);

    const withText = (await page.screenshot({ fullPage: true })).toString('base64');
    await page.addStyleTag({
      content:
        '[data-contrast-probe],[data-contrast-probe] *{color:transparent !important;' +
        'text-shadow:none !important;-webkit-text-fill-color:transparent !important;}',
    });
    await page.waitForTimeout(250);
    const withoutText = (await page.screenshot({ fullPage: true })).toString('base64');

    const measured = await page.evaluate(
      async ({ withText, withoutText, meta, FLOOR_NORMAL, FLOOR_LARGE }) => {
        const toCanvas = async (base64: string) => {
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = `data:image/png;base64,${base64}`;
          });
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext('2d')!.drawImage(img, 0, 0);
          return canvas;
        };
        const a = await toCanvas(withText);
        const b = await toCanvas(withoutText);
        const ctxA = a.getContext('2d')!;
        const ctxB = b.getContext('2d')!;
        const scale = a.width / document.documentElement.clientWidth;

        const luminance = (r: number, g: number, bl: number) => {
          const channel = (c: number) => {
            const v = c / 255;
            return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(bl);
        };
        const contrast = (l1: number, l2: number) =>
          (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

        const failures: string[] = [];
        let checked = 0;

        for (const m of meta as Array<Record<string, number | string>>) {
          const px = Math.round((m.x as number) * scale);
          const py = Math.round(((m.y as number) + window.scrollY) * scale);
          const pw = Math.max(1, Math.round((m.w as number) * scale));
          const ph = Math.max(1, Math.round((m.h as number) * scale));
          if (px < 0 || py < 0 || px + pw > a.width || py + ph > a.height) continue;

          const withGlyphs = ctxA.getImageData(px, py, pw, ph).data;
          const without = ctxB.getImageData(px, py, pw, ph).data;

          let maxDelta = 0;
          for (let p = 0; p < withGlyphs.length; p += 4) {
            const delta =
              Math.abs(withGlyphs[p] - without[p]) +
              Math.abs(withGlyphs[p + 1] - without[p + 1]) +
              Math.abs(withGlyphs[p + 2] - without[p + 2]);
            if (delta > maxDelta) maxDelta = delta;
          }
          if (maxDelta < 40) continue; // nothing identifiable was painted here
          const glyphCore = maxDelta * 0.75; // past the antialiased edges

          const ratios: number[] = [];
          for (let p = 0; p < withGlyphs.length; p += 4) {
            const delta =
              Math.abs(withGlyphs[p] - without[p]) +
              Math.abs(withGlyphs[p + 1] - without[p + 1]) +
              Math.abs(withGlyphs[p + 2] - without[p + 2]);
            if (delta < glyphCore) continue;
            ratios.push(
              contrast(
                luminance(withGlyphs[p], withGlyphs[p + 1], withGlyphs[p + 2]),
                luminance(without[p], without[p + 1], without[p + 2]),
              ),
            );
          }
          if (ratios.length < 6) continue; // too little ink to judge

          ratios.sort((x, y) => x - y);
          const ratio = ratios[Math.floor(ratios.length / 2)];
          const isLarge =
            (m.fontSize as number) >= 24 ||
            ((m.fontSize as number) >= 18.66 && Number(m.fontWeight) >= 700);
          const floor = isLarge ? FLOOR_LARGE : FLOOR_NORMAL;
          checked += 1;
          if (ratio < floor) {
            failures.push(
              `"${m.text}" — ${ratio.toFixed(2)}:1 at ${m.fontSize}px ` +
                `(needs ${isLarge ? 3 : 4.5} for WCAG AA; this check fails under ${floor})\n      ${m.selector}`,
            );
          }
        }
        return { checked, failures };
      },
      { withText, withoutText, meta, FLOOR_NORMAL, FLOOR_LARGE },
    );

    expect(
      measured.failures,
      `${route}: ${measured.failures.length} of ${measured.checked} measured text nodes are below ` +
        `the contrast floor. axe could not evaluate these, so nothing else catches them:\n  ` +
        measured.failures.join('\n  '),
    ).toEqual([]);

    // Guard the guard: if the measurement stops finding ink, it silently passes.
    expect(
      measured.checked,
      `${route}: measured 0 text nodes out of ${unresolved.length} that axe left unresolved, so ` +
        `this check proved nothing. The glyph-diff probably stopped working — see the header comment.`,
    ).toBeGreaterThan(0);
  });
}
