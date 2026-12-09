import { test, expect } from '@playwright/test';

/**
 * No public route may log an uncaught error.
 *
 * The suite checks layout and account flows, but nothing watched the console, so
 * a route that threw during render would still "pass": React swallows the error
 * into an error boundary or an empty subtree, the page keeps a plausible shape,
 * and the only trace is a console message nobody reads. A missing panel is
 * harder to notice in a screenshot than a broken layout is.
 *
 * Upstream market data is blocked here on purpose, so the failures that follow
 * from that are expected and filtered. Everything else fails the test.
 */

const ROUTES = [
  '/',
  '/daily-picks',
  '/leaderboard',
  '/login',
  '/signup',
  '/profile',
  '/no-such-page-exists-here',
];

/** Hosts this test blocks itself, whose load failures are therefore expected. */
const BLOCKED = ['site.api.espn.com', 'api.the-odds-api.com'];

/**
 * A blocked request surfaces as a bare "Failed to load resource" with no URL in
 * the message text, so it cannot be matched on host. These are the shapes a
 * blocked fetch produces; anything else is a real error.
 */
const EXPECTED_FROM_BLOCKING = [
  /Failed to load resource/i,
  /net::ERR_FAILED/i,
  /net::ERR_BLOCKED/i,
  /ERR_TUNNEL_CONNECTION_FAILED/i,
  // The app's own handling of an unreachable market feed.
  /market (feed|data).*(unavailable|failed)/i,
];

for (const route of ROUTES) {
  test(`${route} logs no uncaught errors`, async ({ page }) => {
    const problems: string[] = [];

    page.on('pageerror', (error) => {
      problems.push(`pageerror: ${error.name}: ${error.message}`);
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (EXPECTED_FROM_BLOCKING.some((re) => re.test(text))) return;
      problems.push(`console.error: ${text}`);
    });

    for (const host of BLOCKED) {
      await page.route(`**://${host}/**`, (r) => r.abort());
    }

    await page.goto(route, { waitUntil: 'domcontentloaded' });
    // Panels mount, fetch and settle after hydration; an error thrown in an
    // effect arrives after the initial paint.
    await page.waitForTimeout(1200);

    expect(
      problems,
      `${route} logged ${problems.length} uncaught error(s):\n  ${problems.join('\n  ')}`,
    ).toEqual([]);
  });
}
