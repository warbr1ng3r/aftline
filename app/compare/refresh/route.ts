export function GET(request: Request) {
  const input = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const name of ["market", "example", "recheck", "jupiter", "polymarket", "receipt", "side", "amounts"]) {
    for (const value of input.getAll(name)) query.append(name, value);
  }
  const [side, duplicate] = query.getAll("side");
  const anchor = duplicate === undefined && (side === "UP" || side === "DOWN") ? "#opposing-positions" : "";
  // An exact link with a fragment can stay in the current document. Redirect a fresh GET instead.
  return new Response(null, {
    status: 303,
    headers: {
      "Cache-Control": "no-store",
      Location: `/compare${query.size ? `?${query}` : ""}${anchor}`,
    },
  });
}
