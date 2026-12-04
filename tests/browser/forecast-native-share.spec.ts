import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 } });

test("keeps a focused native share link until the hydrated keyboard user leaves it", async ({ page }) => {
  const scripts = Promise.withResolvers<void>();
  await page.route("**/_next/static/**/*.js", async route => {
    await scripts.promise;
    await route.continue();
  });
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  const native = strip.getByRole("link", { name: "Open receipt link", exact: true });
  try {
    await page.goto("/compare?example=reverse&side=DOWN", { waitUntil: "commit" });
    await expect(native).toHaveAttribute("href", "/compare?example=reverse");
    await native.focus();
  } finally {
    scripts.resolve();
  }
  await expect(page.getByRole("button", { name: "Jupiter UP", exact: true })).toBeEnabled();
  await expect(native).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(strip.getByRole("link", { name: "Open receipt JSON" })).toBeFocused();
  await expect(strip.getByRole("button", { name: "Copy receipt link", exact: true })).toBeVisible();
  await expect(native).toHaveCount(0);
});
