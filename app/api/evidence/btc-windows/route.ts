import windows from "@/app/evidence/btc-windows.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(windows);
}
