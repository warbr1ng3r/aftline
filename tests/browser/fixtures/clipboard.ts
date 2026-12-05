import type { BrowserContext } from "@playwright/test";

// Chromium answers the Clipboard API only inside a context that holds both permissions. Firefox cannot grant them
// (`grantPermissions` knows geolocation and notifications only) and does not need them: a real click or Enter is
// enough for writeText(), and readText() is answered once a page of that context has been activated.
export async function allowClipboard(context: BrowserContext, browserName: string) {
  if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
}
