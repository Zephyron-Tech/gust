// Sign in with the break-glass account, open the projects, and add and delete
// a variable on a service's environment page. The project and service come
// from GUST_E2E_PROJECT / GUST_E2E_SERVICE (default: the seeded demo/hello).
import { expect, type Page, test } from '@playwright/test';

const email = process.env.BREAK_GLASS_EMAIL;
const password = process.env.BREAK_GLASS_PASSWORD;
const project = process.env.GUST_E2E_PROJECT ?? 'demo';
const service = process.env.GUST_E2E_SERVICE ?? 'hello';

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByText('Authentik is down? Use the break-glass account').click();
  await page.getByLabel('Email').fill(email ?? '');
  await page.getByLabel('Password').fill(password ?? '');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

test.beforeEach(() => {
  test.skip(!email || !password, 'Set BREAK_GLASS_EMAIL and BREAK_GLASS_PASSWORD (apps/web/.env.local)');
});

test('signs in and lists the projects', async ({ page }) => {
  await signIn(page);
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: new RegExp(project) }).first()).toBeVisible();
});

test('adds and deletes a variable on the environment page', async ({ page }) => {
  const key = `E2E_${Date.now().toString(36).toUpperCase()}`;
  await signIn(page);
  await page.goto(`/projects/${project}/${service}/environment`);

  await page.getByPlaceholder('DATABASE_URL').first().fill(key);
  await page.getByLabel(`Value for ${key}`).fill('e2e-value');
  await page.getByRole('button', { name: /^Add/ }).click();
  const row = page.getByRole('row').filter({ hasText: key });
  await expect(row).toBeVisible();

  await page.getByRole('button', { name: `Delete ${key}` }).click();
  await page.getByRole('button', { name: `Confirm deleting ${key}` }).click();
  await expect(row).toHaveCount(0);
});
