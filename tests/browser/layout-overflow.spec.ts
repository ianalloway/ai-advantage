import { test, expect } from '@playwright/test';

/**
 * No public route may scroll sideways.
 *
 * There was already an overflow assertion in the suite, but it lived at the end
 * of one checkout test, so it only ever measured /profile. /leaderboard was
 * shipping 117px of horizontal page scroll at phone width: a grid with no
 * explicit base track became a single `auto` column, which floors at its grid
 * item's min-content width, and a staking-plan table inside the card inflated
 * that track to 491px inside a 358px container.
 *
 * Horizontal page scroll is the kind of defect that reads as "the site is
 * broken on my phone" rather than as a bug report, so it is worth checking on
 * every route rather than on whichever one a feature test happened to end on.
 * This runs under both configured projects, so each route is measured at desktop
 * and at Pixel 7 width.
 */

const ROUTES = [
  '/',
  '/daily-picks',
  '/leaderboard',
  '/login',
  '/signup',
  '/profile',
  // The SPA fallback serves the 404 route, which has its own layout.
  '/no-such-page-exists-here',
];

/** Elements extending past the viewport that no ancestor clips — the real culprits. */
async function overflowReport(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    // documentElement.clientWidth, NOT window.innerWidth. Under Playwright's
    // mobile emulation (isMobile: true) innerWidth *grows to the content width*
    // when a page overflows — 508 instead of 412 on Pixel 7 — so comparing
    // scrollWidth against innerWidth is trivially satisfied and can never fail
    // on a phone. clientWidth stays at the real layout viewport.
    const vw = document.documentElement.clientWidth;
    const culprits: string[] = [];
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.right <= vw + 1) continue;
      if (getComputedStyle(el).position === 'fixed') continue;

      let clipped = false;
      let ancestor = el.parentElement;
      while (ancestor) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(ancestor).overflowX)) {
          clipped = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (clipped) continue;

      const cls = typeof el.className === 'string' ? el.className.slice(0, 80) : '';
      culprits.push(`${el.tagName.toLowerCase()}.${cls} (right=${Math.round(rect.right)} > vw=${vw})`);
      if (culprits.length >= 5) break;
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      viewport: vw,
      innerWidth: window.innerWidth,
      culprits,
    };
  });
}

/**
 * Grid tracks wider than the grid's own box.
 *
 * This catches a quieter version of the same defect. A grid declaring only
 * responsive columns (`md:grid-cols-2`) leaves a single `auto` track on mobile,
 * and an `auto` track floors at its item's min-content width. When the overshoot
 * is smaller than the page gutter the items spill past their container without
 * the page ever scrolling, so the sideways-scroll check above stays green while
 * the section sits visibly misaligned — two homepage grids were overhanging by
 * 11px and 20px, the second leaving a 0px right gutter against a 20px left one.
 *
 * Tailwind's `grid-cols-1` is `repeat(1, minmax(0, 1fr))`, whose 0 floor is what
 * keeps the track inside its container.
 */
async function gridTrackReport(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const offenders: string[] = [];
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const style = getComputedStyle(el);
      if (style.display !== 'grid' && style.display !== 'inline-grid') continue;

      const box = el.getBoundingClientRect().width;
      if (box <= 0) continue;
      const tracks = style.gridTemplateColumns
        .split(' ')
        .map((t) => Number.parseFloat(t))
        .filter((n) => !Number.isNaN(n));
      if (!tracks.length) continue;

      const gap = Number.parseFloat(style.columnGap) || 0;
      const total = tracks.reduce((a, b) => a + b, 0) + gap * (tracks.length - 1);
      if (total <= box + 1.5) continue;

      const cls = typeof el.className === 'string' ? el.className.slice(0, 80) : '';
      offenders.push(
        `div.${cls} — tracks total ${Math.round(total)}px inside a ${Math.round(box)}px box ` +
          `(grid-template-columns: ${style.gridTemplateColumns})`,
      );
      if (offenders.length >= 5) break;
    }
    return offenders;
  });
}

/**
 * Widths measured on top of whatever the project supplies.
 *
 * The configured `mobile` project is Pixel 7, which is 412px wide — wider than
 * the 390px of every current baseline iPhone, and wider than the 360px that is
 * still the most common Android width. That gap is not academic: the two
 * homepage grids fixed alongside this test overhung their container at 390px and
 * fitted at 412px, so the suite's own mobile project could not see them. Pinning
 * the narrow widths here keeps the check independent of project config.
 */
const NARROW_WIDTHS = [360, 390];

for (const route of ROUTES) {
  test(`${route} does not scroll sideways`, async ({ page }) => {
    // The desk calls ESPN on mount. Block it so layout is measured against the
    // deterministic empty state rather than whatever games exist today — and so
    // the test does not depend on network access in CI.
    await page.route('**://site.api.espn.com/**', (r) => r.abort());
    await page.route('**://api.the-odds-api.com/**', (r) => r.abort());

    await page.goto(route, { waitUntil: 'domcontentloaded' });
    // Panels mount and measure after hydration; settle before asserting.
    await page.waitForTimeout(700);

    const projectViewport = page.viewportSize();
    const widths = [
      ...(projectViewport ? [projectViewport.width] : []),
      ...NARROW_WIDTHS.filter((w) => w !== projectViewport?.width),
    ];

    for (const width of widths) {
      if (width !== projectViewport?.width) {
        await page.setViewportSize({ width, height: projectViewport?.height ?? 900 });
        await page.waitForTimeout(250);
      }

      const report = await overflowReport(page);
      expect(
        report.scrollWidth,
        `${route} at ${width}px overflows horizontally (scrollWidth ${report.scrollWidth} > ` +
          `layout viewport ${report.viewport}; window.innerWidth reports ${report.innerWidth}). ` +
          `Unclipped elements past the edge:\n  ${report.culprits.join('\n  ') || '(none identified)'}`,
      ).toBeLessThanOrEqual(report.viewport + 1);

      const gridOffenders = await gridTrackReport(page);
      expect(
        gridOffenders,
        `${route} at ${width}px has grid tracks wider than their container, so items overhang ` +
          `their section even though the page itself does not scroll. Add a base \`grid-cols-1\` ` +
          `to each:\n  ${gridOffenders.join('\n  ')}`,
      ).toEqual([]);
    }
  });
}

test('a populated daily picks board keeps game details inside the viewport', async ({ page }) => {
  const date = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
  const games = Array.from({ length: 4 }, (_, index) => ({
    id: String(index + 1),
    sport: 'nba', sportLabel: 'NBA', date, displayTime: '10:00 PM EST',
    status: { state: 'pre', shortDetail: '11/20 - 10:00 PM EST', detail: 'Scheduled', completed: false },
    homeTeam: 'Boston Celtics', awayTeam: 'New York Knicks', homeAbbr: 'BOS', awayAbbr: 'NYK',
    bookmaker: 'DraftKings',
    marketAudit: { source: 'espn-fallback', stale: false, matchConfidence: 1 },
    odds: { homeMoneyline: -120, awayMoneyline: 100 },
  }));
  await page.route('**/api/sports-lines?**', (route) => route.fulfill({ json: { games } }));
  await page.goto('/daily-picks');
  await expect(page.getByRole('heading', { name: 'Premium board' })).toBeVisible();

  const sourceLabel = page.getByText('vs ESPN PickCenter', { exact: true }).first();
  await expect(sourceLabel).toBeVisible();
  const metrics = await sourceLabel.evaluate((element) => ({
    labelRight: element.getBoundingClientRect().right,
    cardRight: element.closest('.overflow-hidden')!.getBoundingClientRect().right,
  }));
  expect(metrics.labelRight).toBeLessThanOrEqual(metrics.cardRight + 1);
  const report = await overflowReport(page);
  expect(report.scrollWidth).toBeLessThanOrEqual(report.viewport + 1);
});
