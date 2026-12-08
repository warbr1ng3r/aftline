const usdScale = 10n ** 18n;

export function exactUsd(amount: bigint) {
  const dollars = (amount / usdScale).toLocaleString("en-US");
  const fraction = (amount % usdScale).toString().padStart(18, "0").replace(/0+$/, "");
  return `$${dollars}${fraction ? `.${fraction}` : ""}`;
}

// Round to cents before converting to text so an exact half cent rounds up.
export function centsUsd(amount: bigint) {
  const cents = (amount + usdScale / 200n) / (usdScale / 100n);
  return `$${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
}
