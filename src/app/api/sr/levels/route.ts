/**
 * Lightweight refresh for the EXISTING unified chart S/R levels.
 * Re-scores cached structural levels using the latest already-ingested quote,
 * option-chain and depth snapshots. This route never calls Upstox directly.
 */
import { NextResponse } from "next/server";
import { ensureBoot } from "@/lib/market/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const key = searchParams.get("instrumentKey") ?? "";
  if (!key) return NextResponse.json({ ok: false, error: "instrumentKey required" }, { status: 400 });

  const e = await ensureBoot();
  // Ensure real 5m candles/structure are loaded before candidate-level scoring.
  await e.getAnalysis(key, 5).catch(() => null);
  const unifiedSR = e.getUnifiedSR(key);
  const buyerSellerZones = e.getBuyerSellerZones(key);
  if (!unifiedSR && buyerSellerZones.length === 0) {
    return NextResponse.json({ ok: false, error: "Neither structural levels nor buyer/seller zones are ready yet", asOf: Date.now() }, { status: 202 });
  }

  return NextResponse.json({ ok: true, unifiedSR, buyerSellerZones, asOf: Date.now() }, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
