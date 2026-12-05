import windows from "@/app/evidence/btc-windows-2026-12-05.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(windows);
}
