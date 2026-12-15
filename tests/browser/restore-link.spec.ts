// What a buyer sees when they open the single-use restore link mailed to them.
//
// /profile#restore=<token> strips the token from the address bar before it
// checks it, so every outcome of that check has to say something: otherwise the
// page looks like an ordinary profile and the link is gone from the URL. The
// network-failure case did exactly that until a .catch was added, so it is
// pinned here alongside the two it already handled.
import { expect, test, type Page } from '@playwright/test';

const TOKEN = 'a'.repeat(43);

const SIGNED_IN = {
  user: {
    id: 'user-1',
    email: 'buyer@example.com',
    username: 'buyer',
    displayName: 'Buyer',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
};

/** Serve the app from the preview server and every /api/* call from `api`. */
async function stubApi(page: Page, api: (pathname: string) => { json: unknown } | 'fail' | null) {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:4173') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const reply = api(url.pathname);
    if (reply === 'fail') return route.abort('internetdisconnected');
    return route.fulfill(reply ?? { json: {} });
  });
}

test('tells the visitor when the restore link cannot be checked at all', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await stubApi(page, (pathname) => (pathname === '/api/recover-purchase' ? 'fail' : null));

  await page.goto(`/profile#restore=${TOKEN}`);

  await expect(page.getByText('Could not check that restore link', { exact: true })).toBeVisible();
  // The token is single-use and nothing was redeemed, so the advice to open the
  // emailed link again has to stay true.
  await expect(page.getByText(/open the link from your email again/i).first()).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('tells the visitor when the restore link has already been used', async ({ page }) => {
  await stubApi(page, (pathname) =>
    pathname === '/api/recover-purchase' ? { json: { valid: false } } : null,
  );

  await page.goto(`/profile#restore=${TOKEN}`);

  await expect(page.getByText('Restore link expired', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Restore this purchase|Restore your purchase/ })).toHaveCount(0);
});

test('asks for confirmation before redeeming a live restore link', async ({ page }) => {
  await stubApi(page, (pathname) => {
    if (pathname === '/api/recover-purchase') return { json: { valid: true, account: null } };
    // The confirmation card lives in the signed-in profile panel.
    if (pathname === '/api/auth/me') return { json: SIGNED_IN };
    return null;
  });

  await page.goto(`/profile#restore=${TOKEN}`);

  // Nothing is redeemed on arrival: the visitor is told what confirming does.
  await expect(page.getByText('Restore your purchase', { exact: true })).toBeVisible();
  await expect(page.getByText(/unlocked on this browser only/i)).toBeVisible();
  // And the token is never left in the address bar for history or a screenshot.
  expect(new URL(page.url()).hash).toBe('');
});
