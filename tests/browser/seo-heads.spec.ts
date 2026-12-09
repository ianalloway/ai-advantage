import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

/**
 * The SEO surface, checked against its own source of truth.
 *
 * Two bugs in this area have already shipped. Every route once inherited
 * index.html's `<link rel="canonical">`, so /daily-picks, /leaderboard, /login
 * and /signup each told crawlers they were duplicates of the homepage while
 * sitemap.xml submitted them for indexing — the sitemap and the pages arguing,
 * with the canonical winning. Later the 404 route reintroduced the same thing:
 * `noindex,follow` served together with a canonical pointing at the homepage.
 *
 * Both were invisible to the suite because nothing asserted what is actually
 * served. These tests read the raw HTML over HTTP **without executing
 * JavaScript**, which is what a crawler that does not run JS sees, and compare
 * it against src/data/seo.json rather than against hardcoded copies.
 */

interface SeoRoute {
  path: string;
  title: string;
  description: string;
  robots: string;
  prerender?: boolean;
  sitemap?: { priority: number; changefreq: string };
}

const seo = JSON.parse(
  readFileSync(new URL('../../src/data/seo.json', import.meta.url), 'utf8'),
) as { origin: string; routes: SeoRoute[]; notFound: { robots: string } };

const INDEXABLE = seo.routes.filter((r) => r.robots === 'index,follow');
const NOINDEX = seo.routes.filter((r) => r.robots !== 'index,follow');

/** Pull one tag's attribute out of raw HTML, without a DOM. */
function attr(html: string, pattern: RegExp): string | null {
  return html.match(pattern)?.[1]?.trim() ?? null;
}

const canonicalOf = (html: string) =>
  attr(html, /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) ??
  attr(html, /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i);

const metaOf = (html: string, name: string) =>
  attr(html, new RegExp(`<meta[^>]+name=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i')) ??
  attr(html, new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*name=["']${name}["']`, 'i'));

/**
 * Read the built artifact, not the preview server.
 *
 * `vite preview` resolves `/daily-picks` through the SPA fallback to index.html
 * and only serves the prerendered file for `/daily-picks/`. Netlify resolves the
 * pretty URL to dist/daily-picks/index.html before its catch-all, so the file on
 * disk is what production serves and the preview response is not. Asserting on
 * the file is both deterministic and the more faithful check.
 */
function builtHtml(routePath: string): string {
  const rel = routePath === '/' ? 'index.html' : `${routePath.replace(/^\//, '')}/index.html`;
  return readFileSync(new URL(`../../dist/${rel}`, import.meta.url), 'utf8');
}

test.describe('prerendered SEO heads', () => {
  for (const route of seo.routes.filter((r) => r.prerender)) {
    test(`${route.path} is prerendered with its own canonical and robots`, async () => {
      const html = builtHtml(route.path);

      // A self-referential canonical. The old bug pointed every route at "/".
      expect(canonicalOf(html), `${route.path} canonical is wrong in the prerendered HTML`).toBe(
        `${seo.origin}${route.path}`,
      );
      expect(metaOf(html, 'robots'), `${route.path} robots is wrong in the prerendered HTML`).toBe(
        route.robots,
      );
      // Title and description must be the route's, not the homepage's.
      expect(html, `${route.path} is serving the wrong <title>`).toContain(`<title>${route.title}`);
      expect(metaOf(html, 'description'), `${route.path} description is wrong`).toBe(route.description);
    });
  }

  test('the 404 route claims no canonical once rendered', async ({ page }) => {
    // Served through the SPA fallback as index.html at 200, so the raw head is
    // the homepage's; the correction happens client-side. This is what a
    // JS-executing crawler reads.
    await page.route('**://site.api.espn.com/**', (r) => r.abort());
    await page.goto('/no-such-page-exists-here', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);

    const head = await page.evaluate(() => ({
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null,
      robots: document.querySelector('meta[name="robots"]')?.getAttribute('content') ?? null,
    }));

    expect(head.robots, 'the 404 must stay out of the index').toBe(seo.notFound.robots);
    expect(
      head.canonical,
      'the 404 must not claim a canonical: noindex plus a canonical pointing elsewhere is ' +
        'self-contradictory, and a honoured canonical can carry the noindex to its target',
    ).toBeNull();
  });
});

test.describe('sitemap', () => {
  test('lists exactly the indexable routes', async () => {
    const xml = readFileSync(new URL('../../dist/sitemap.xml', import.meta.url), 'utf8');

    // Scope worth being precise about: both sides derive from seo.json, so this
    // holds the *generator* to the config. It catches the sitemap builder
    // dropping or inventing a route (verified: filtering /signup out of
    // buildSitemapXml fails this). It cannot catch seo.json itself being wrong
    // about which routes should be indexable — that is a judgement, not a drift.
    const listed = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim()).sort();
    const expected = INDEXABLE.map((r) => `${seo.origin}${r.path}`).sort();

    expect(listed, 'sitemap.xml and seo.json disagree about which routes are indexable').toEqual(
      expected,
    );
  });

  test('omits every noindex route', async () => {
    const xml = readFileSync(new URL('../../dist/sitemap.xml', import.meta.url), 'utf8');
    for (const route of NOINDEX) {
      expect(
        xml,
        `${route.path} is ${route.robots} but is submitted for indexing in sitemap.xml`,
      ).not.toContain(`${seo.origin}${route.path}<`);
    }
    // Guard the shape of the assertion above: it only means anything while there
    // is at least one noindex route to exclude.
    expect(NOINDEX.length, 'expected at least one noindex route to check').toBeGreaterThan(0);
  });

  test('robots.txt points at the sitemap', async () => {
    const txt = readFileSync(new URL('../../dist/robots.txt', import.meta.url), 'utf8');
    expect(txt).toContain(`Sitemap: ${seo.origin}/sitemap.xml`);
  });
});
