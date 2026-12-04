const zonedHttpDate = /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4}|[A-Z][a-z]{5,8}, \d{2}-[A-Z][a-z]{2}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/;
const asctimeHttpDate = /^[A-Z][a-z]{2} [A-Z][a-z]{2} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;

export function retryAfterSeconds(header: string | null) {
  const value = header?.trim() ?? "";
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!zonedHttpDate.test(value) && !asctimeHttpDate.test(value)) return;
  const timestamp = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - Date.now()) / 1_000)) : undefined;
}

export function serviceRetryAfter(status: number | undefined, headers: Headers | undefined) {
  if (status === 429 || status === 503) return retryAfterSeconds(headers?.get("Retry-After") ?? null);
}

export function retryMessage(message: string, retryAfter?: number) {
  if (!retryAfter) return message;
  const reason = message.replace(/ Try again in \d+ seconds?\.$/, "");
  return `${reason} Try again in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}.`;
}
