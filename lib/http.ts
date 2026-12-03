import { isSolanaError } from "@solana/kit";
import { ReviewError } from "./review-error";

export async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json") || !req.body) {
    throw new ReviewError(415, "Send an application/json body.");
  }
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 3_000) {
        await reader.cancel();
        throw new ReviewError(413, "Request body is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    throw new ReviewError(400, "Invalid JSON request.");
  } finally {
    reader.releaseLock();
  }
}

export function responseError(error: unknown) {
  if (error instanceof ReviewError) {
    const headers = error.retryAfter === undefined ? undefined : { "Retry-After": String(error.retryAfter) };
    return Response.json({ error: error.message }, { status: error.status, headers });
  }
  console.error("Settlement request failed", isSolanaError(error)
    ? { name: error.name, code: error.context.__code }
    : { name: error instanceof Error ? error.name : "UnknownError" });
  return Response.json({ error: "Could not verify the live data. Try again shortly." }, { status: 503 });
}
