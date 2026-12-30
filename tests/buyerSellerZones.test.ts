import { describe, expect, it } from "vitest";
import { buildBuyerSellerZones } from "../src/lib/market/buyerSellerZones";
import type { OrderBookSnapshot } from "../src/lib/market/orderBookIntelligence";

const now = 1_800_000_000_000;
const depth = (): OrderBookSnapshot[] => [0, 10_000, 20_000].map((offset) => ({
  capturedAt: now - 20_000 + offset,
  quality: "LIVE", levels: 5,
  bids: [{ p: 25_000, q: 900 }, { p: 24_999.95, q: 100 }],
  asks: [{ p: 25_010, q: 100 }, { p: 25_010.05, q: 100 }],
}));

describe("dynamic Buyer/Seller positioning zones", () => {
  it("creates price-local buyer and seller zones from observed flow and repeated depth", () => {
    const zones = buildBuyerSellerZones({
      instrumentKey: "NSE_EQ|TEST", sourceKey: "NSE_EQ|TEST", source: "EQUITY_SPOT",
      spot: 25_005, tickSize: 0.05, atr: 20, momentumPct: 0.08, oiChangePct: null,
      flow: [
        { price: 25_000, buyVolume: 900, sellVolume: 100, unknownVolume: 0, observations: 4, lastObservedAt: now, coveragePct: 100 },
        { price: 25_010, buyVolume: 100, sellVolume: 900, unknownVolume: 0, observations: 4, lastObservedAt: now, coveragePct: 100 },
      ], depth: depth(), now,
    });
    expect(zones.some((z) => z.side === "BUYER")).toBe(true);
    expect(zones.some((z) => z.side === "SELLER")).toBe(true);
    expect(zones.every((z) => z.coverage >= 30 && z.strength >= 0 && z.strength <= 100)).toBe(true);
  });

  it("uses fresh strike-local OI posture as a small price-matched confirmation", () => {
    const base = {
      instrumentKey: "NSE_EQ|TEST", sourceKey: "NSE_EQ|TEST", source: "EQUITY_SPOT" as const,
      spot: 25_000, tickSize: 0.05, atr: 20, momentumPct: 0.08,
      flow: [{ price: 25_000, buyVolume: 700, sellVolume: 100, unknownVolume: 0, observations: 3, lastObservedAt: now, coveragePct: 100 }],
      depth: [], now,
    };
    const withoutOi = buildBuyerSellerZones(base).find((z) => z.side === "BUYER");
    const withOi = buildBuyerSellerZones({ ...base, oiLevels: [{ price: 25_000, bias: 1, detail: "possible put writing with premium confirmation" }] }).find((z) => z.side === "BUYER");
    expect(withoutOi).toBeTruthy();
    expect(withOi).toBeTruthy();
    expect(withOi!.strength).toBeGreaterThan(withoutOi!.strength);
  });

  it("rejects stale flow and stale depth rather than manufacturing zones", () => {
    const zones = buildBuyerSellerZones({
      instrumentKey: "NSE_EQ|TEST", sourceKey: "NSE_EQ|TEST", source: "EQUITY_SPOT",
      spot: 25_005, tickSize: 0.05, atr: 20, momentumPct: null,
      flow: [{ price: 25_000, buyVolume: 1000, sellVolume: 0, unknownVolume: 0, observations: 4, lastObservedAt: now - 120_000, coveragePct: 100 }],
      depth: depth().map((x) => ({ ...x, capturedAt: now - 120_000 })), now,
    });
    expect(zones).toHaveLength(0);
  });

  it("keeps unknown volume out of buyer and seller attribution", () => {
    const zones = buildBuyerSellerZones({
      instrumentKey: "NSE_EQ|TEST", sourceKey: "NSE_EQ|TEST", source: "EQUITY_SPOT",
      spot: 25_000, tickSize: 0.05, atr: 20, momentumPct: null,
      flow: [{ price: 25_000, buyVolume: 0, sellVolume: 0, unknownVolume: 1000, observations: 4, lastObservedAt: now, coveragePct: 0 }],
      depth: [], now,
    });
    expect(zones).toHaveLength(0);
  });

  it("uses previous zone strength to update lifecycle state", () => {
    const base = {
      instrumentKey: "NSE_EQ|TEST", sourceKey: "NSE_EQ|TEST", source: "EQUITY_SPOT" as const,
      spot: 25_000, tickSize: 0.05, atr: 20, momentumPct: 0.1,
      flow: [{ price: 25_000, buyVolume: 1000, sellVolume: 0, unknownVolume: 0, observations: 4, lastObservedAt: now, coveragePct: 100 }],
      depth: depth(), now,
    };
    const first = buildBuyerSellerZones(base);
    const second = buildBuyerSellerZones({ ...base, previous: first, now: now + 10_000 });
    expect(first.some((z) => z.state === "EMERGING")).toBe(true);
    expect(second.some((z) => ["ACTIVE", "STRENGTHENING", "WEAKENING"].includes(z.state))).toBe(true);
  });
});
