import type { Page } from "@playwright/test";
import { expect, test } from "../src/fixtures";
import { deleteCard } from "../src/database";
import { boot, createCasualty, readLocalCards } from "../src/app";

// P1-002: the service-worker provider reloaded the page on every `online` event.
// No `reconnect` or `nudge` here: they tolerate a reload, and dispatch `online` themselves.

async function storedLast4(page: Page, id: string): Promise<unknown> {
  return page.evaluate(async (cardId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("tccc");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction("casualties").objectStore("casualties").get(cardId);
        request.onsuccess = () => resolve((request.result as { casualtyLast4?: unknown } | undefined)?.casualtyLast4);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }, id);
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "WebKit in this Playwright build aborts navigations started while offline.");
});

test("P1-002 a reconnect keeps the page, the focus and unsaved input, and still syncs", async ({
  page,
  setOffline: offline,
  serverCounts,
}) => {
  const name = `E2E-P1002-${Date.now().toString(36)}`;
  await boot(page);
  const id = await createCasualty(page, name);
  await expect.poll(async () => (await serverCounts(name)).cards.length, { timeout: 20_000 }).toBe(1);
  try {
    await page.goto(`/casualties/card/edit?id=${encodeURIComponent(id)}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("main[data-hydrated]")).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { sameDocument?: boolean }).sameDocument = true;
    });

    await offline(true);
    await page.getByRole("textbox", { name: "Allergies", exact: true }).fill("LATEX");
    await page.keyboard.press("Tab");
    await expect
      .poll(async () => (await readLocalCards(page)).find((card) => card.id === id)?.allergies)
      .toBe("LATEX");
    // Two digits of a last 4 are held back until all four are typed: they exist only on screen.
    const last4 = page.getByLabel("Last 4", { exact: true }).first();
    await last4.pressSequentially("12");

    await offline(false);
    // The queued edit reaches the server without a reload or a manual sync.
    await expect
      .poll(async () => (await serverCounts(name)).cards.find((card) => card.id === id)?.allergies, { timeout: 20_000 })
      .toBe("LATEX");
    expect(
      await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument === true),
      "the page was reloaded on reconnect",
    ).toBe(true);
    await expect(last4).toHaveValue("12");
    await expect(last4).toBeFocused();
    // The medic keeps typing where they were.
    await page.keyboard.type("34");
    await expect(last4).toHaveValue("1234");
    await page.keyboard.press("Tab");
    await expect.poll(() => storedLast4(page, id)).toBe("1234");
  } finally {
    await offline(false);
    await deleteCard(id);
  }
});

test("P1-002 a new worker drops the page shells an older version stored", async ({ page }) => {
  await boot(page);
  // The cleanup deletes the whole cache, so nothing the app needs offline may live in it.
  const before = await page.evaluate(async () => (await (await caches.open("others")).keys()).map((request) => request.url));
  expect(before, "something the app needs offline is kept in `others`").toEqual([]);
  // What `cacheOnNavigation` left on installed devices. Unregistering makes the reload install the worker again.
  await page.evaluate(async () => {
    await (await caches.open("others")).put("/casualties/new?id=old-card", new Response("<html></html>"));
    for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await expect
    .poll(() => page.evaluate(async () => (await caches.match("/casualties/new?id=old-card", { cacheName: "others" })) != null))
    .toBe(false);
});

test("P1-002 in-app navigation does not store page HTML in the runtime caches", async ({ page }) => {
  await boot(page);
  const id = await createCasualty(page, `E2E-P1002C-${Date.now().toString(36)}`);
  try {
    // Saving the new card put its id in the URL with history.replaceState, which the provider refetched and cached.
    await page.waitForTimeout(3_000);
    const stored = await page.evaluate(async () => {
      const cache = await caches.open("others");
      return (await cache.keys()).map((request) => new URL(request.url).pathname + new URL(request.url).search);
    });
    expect(stored.filter((url) => url.startsWith("/casualties"))).toEqual([]);
  } finally {
    await deleteCard(id);
  }
});
