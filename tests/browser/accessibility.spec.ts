import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

/**
 * Automated accessibility checks.
 *
 * There were none. Earlier rounds audited accessibility by hand — contrast
 * ratios walked from computed styles, tab order driven by keyboard — and that
 * approach produced a false positive (a gradient CTA measured 1.05:1 because a
 * `backgroundColor` walker cannot see `background-image`) and one finding that
 * could not be reproduced at all. axe-core evaluates the rendered accessibility
 * tree instead of re-deriving it, so it does not make those mistakes.
 *
 * Scope is deliberately narrow: WCAG 2 A and AA, failing only on `serious` and
 * `critical`. `minor` and `moderate` are reported in the failure message when
 * something else already failed, but do not themselves fail the build — a
 * blocking check that fires on cosmetic findings gets disabled, and a disabled
 * check protects nothing.
 */

const ROUTES = ['/', '/daily-picks', '/leaderboard', '/login', '/signup', '/profile'];

const BLOCKING_IMPACTS = new Set(['serious', 'critical']);

for (const route of ROUTES) {
  test(`${route} has no serious accessibility violations`, async ({ page }) => {
    // Same blocking as the other specs: audit the deterministic empty state
    // rather than whatever games happen to be on today's slate.
    await page.route('**://site.api.espn.com/**', (r) => r.abort());
    await page.route('**://api.the-odds-api.com/**', (r) => r.abort());

    await page.goto(route, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();

    const blocking = results.violations.filter((v) => BLOCKING_IMPACTS.has(v.impact ?? ''));

    const describe = (list: typeof results.violations) =>
      list
        .map((v) => {
          const where = v.nodes
            .slice(0, 3)
            .map((n) => `        ${n.target.join(' ')}`)
            .join('\n');
          return `    [${v.impact}] ${v.id}: ${v.help}\n      ${v.helpUrl}\n${where}`;
        })
        .join('\n');

    const advisory = results.violations.filter((v) => !BLOCKING_IMPACTS.has(v.impact ?? ''));

    expect(
      blocking,
      `${route} has ${blocking.length} serious/critical accessibility violation(s):\n` +
        `${describe(blocking)}\n` +
        (advisory.length
          ? `\n  Also present but not failing this test (minor/moderate):\n${describe(advisory)}\n`
          : ''),
    ).toEqual([]);
  });
}
