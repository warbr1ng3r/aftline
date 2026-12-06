export type PositionAmounts = [jupiterShares: string, jupiterCost: string, polymarketShares: string, polymarketCost: string];

const scale = 1_000_000n;

function microUnits(input: string) {
  const amount = /^(\d{0,8})(?:\.(\d{0,6}))?$/.exec(input);
  if (!amount || !(amount[1] || amount[2])) return;
  const [, whole, decimal = ""] = amount;
  return BigInt(whole || "0") * scale + BigInt(decimal.padEnd(6, "0"));
}

export function positionRisk(amounts: PositionAmounts) {
  const [jupiterShares, jupiterCost, polymarketShares, polymarketCost] = amounts.map(microUnits);
  if (jupiterShares === undefined || jupiterShares === 0n || jupiterCost === undefined ||
    polymarketShares === undefined || polymarketShares === 0n || polymarketCost === undefined) return;

  const totalCost = jupiterCost + polymarketCost;
  // One winning share redeems for $1 on each of the two supported contracts.
  return [0n, jupiterShares, polymarketShares, jupiterShares + polymarketShares]
    .map(payout => ({ payout, net: payout - totalCost }));
}

export function positionDollars(amount: bigint, showGain = false) {
  const sign = amount < 0n ? "−" : showGain && amount > 0n ? "+" : "";
  const absolute = amount < 0n ? -amount : amount;
  const whole = (absolute / scale).toLocaleString("en-US");
  const fraction = (absolute % scale).toString().padStart(6, "0").replace(/0{1,4}$/, "");
  return `${sign}$${whole}.${fraction}`;
}
