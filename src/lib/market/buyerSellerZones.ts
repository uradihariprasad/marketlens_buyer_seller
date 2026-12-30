import type { FlowTracker } from "./orderflow";
import type { OrderBookSnapshot } from "./orderBookIntelligence";

export type PositionSide = "BUYER" | "SELLER";
export type PositionState = "EMERGING" | "ACTIVE" | "STRENGTHENING" | "WEAKENING" | "BROKEN";
export interface BuyerSellerZone {
  id: string;
  side: PositionSide;
  lower: number;
  upper: number;
  mid: number;
  strength: number;
  opposingStrength: number;
  coverage: number;
  state: PositionState;
  momentum: "BULLISH" | "BEARISH" | "NEUTRAL";
  momentumPct: number | null;
  source: "INDEX_FUTURES_MAPPED" | "EQUITY_SPOT";
  sourceKey: string;
  updatedAt: number;
  lastEvidenceAt: number;
  evidence: { key: string; value: number | null; detail: string }[];
}
export interface BuyerSellerInput {
  instrumentKey: string;
  sourceKey: string;
  source: BuyerSellerZone["source"];
  spot: number;
  tickSize: number;
  atr: number | null;
  flow: ReturnType<FlowTracker["levelSummary"]>;
  depth: OrderBookSnapshot[];
  momentumPct: number | null;
  oiChangePct?: number | null;
  oiContext?: string | null;
  oiLevels?: { price: number; bias: -1 | 1; detail: string }[];
  previous?: BuyerSellerZone[];
  now?: number;
}
const clamp = (v: number) => Math.max(0, Math.min(100, v));
const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Builds intraday participation zones from observed price-clustered volume and
 * repeated displayed depth. This is an ESTIMATED positioning model, not an
 * exchange participant/order identity feed. Fresh strike-local option OI+premium
 * postures (or index-futures OI paired with price momentum) are confirmation,
 * never proof of participant identity.
 */
export function buildBuyerSellerZones(input: BuyerSellerInput): BuyerSellerZone[] {
  const now = input.now ?? Date.now();
  if (!valid(input.spot) || input.spot <= 0 || !valid(input.tickSize) || input.tickSize <= 0) return [];
  const freshFlow = input.flow.filter((x) => x.lastObservedAt !== null && now - x.lastObservedAt >= -2_000 && now - x.lastObservedAt <= 90_000);
  const freshDepth = input.depth.filter((s) => s.quality === "LIVE" && s.levels > 0 && now - s.capturedAt >= -2_000 && now - s.capturedAt <= 35_000 && s.bids.length > 0 && s.asks.length > 0).sort((a,b) => a.capturedAt-b.capturedAt).slice(-8);
  const momentumPct = valid(input.momentumPct) ? input.momentumPct : null;
  const momentum: BuyerSellerZone["momentum"] = momentumPct === null || Math.abs(momentumPct) < 0.015 ? "NEUTRAL" : momentumPct > 0 ? "BULLISH" : "BEARISH";
  const band = Math.max(input.tickSize * 3, (valid(input.atr) && input.atr > 0 ? input.atr * 0.10 : input.spot * 0.00025));
  const candidates = new Map<number, { buy: number; sell: number; unknown: number; obs: number; last: number; bid: number; ask: number; bidSeen: number; askSeen: number }>();
  const add = (price: number) => {
    const key = Math.round(price / band) * band;
    const k = Number(key.toFixed(4));
    if (!candidates.has(k)) candidates.set(k, { buy:0,sell:0,unknown:0,obs:0,last:0,bid:0,ask:0,bidSeen:0,askSeen:0 });
    return candidates.get(k)!;
  };
  for (const f of freshFlow) {
    const row = add(f.price);
    row.buy += f.buyVolume; row.sell += f.sellVolume; row.unknown += f.unknownVolume;
    row.obs += f.observations; row.last = Math.max(row.last, f.lastObservedAt ?? 0);
  }
  for (const snap of freshDepth) {
    for (const l of snap.bids) if (valid(l.p) && valid(l.q) && l.p > 0 && l.q > 0) { const row=add(l.p); row.bid += l.q; row.bidSeen++; }
    for (const l of snap.asks) if (valid(l.p) && valid(l.q) && l.p > 0 && l.q > 0) { const row=add(l.p); row.ask += l.q; row.askSeen++; }
  }
  const rows = [...candidates.entries()].map(([mid,r]) => {
    const classified = r.buy+r.sell;
    const total = classified+r.unknown;
    const flowCoverage = total > 0 ? classified/total*100 : 0;
    const buyShare = classified > 0 ? r.buy/classified : null;
    const sellShare = classified > 0 ? r.sell/classified : null;
    const depthCoverage = freshDepth.length ? Math.max(r.bidSeen,r.askSeen)/freshDepth.length*100 : 0;
    // Local depth is normalized against all visible depth in the same snapshots;
    // it is not interpreted as an order queue or a count of participants.
    const bidTotal = freshDepth.reduce((s,x)=>s+x.bids.reduce((a,l)=>a+(valid(l.q)&&l.q>0?l.q:0),0),0);
    const askTotal = freshDepth.reduce((s,x)=>s+x.asks.reduce((a,l)=>a+(valid(l.q)&&l.q>0?l.q:0),0),0);
    const bidShare = bidTotal > 0 ? Math.min(1,(r.bid/freshDepth.length)/ (bidTotal/Math.max(1,freshDepth.length))) : null;
    const askShare = askTotal > 0 ? Math.min(1,(r.ask/freshDepth.length)/(askTotal/Math.max(1,freshDepth.length))) : null;
    return { mid,r,classified,total,flowCoverage,buyShare,sellShare,depthCoverage,bidShare,askShare };
  }).filter(x => Math.abs(x.mid-input.spot) <= Math.max(input.spot*0.015, valid(input.atr)?input.atr*8:0));

  const out: BuyerSellerZone[] = [];
  for (const side of ["BUYER","SELLER"] as const) {
    const scored = rows.map(x => {
      const directional = side === "BUYER" ? x.buyShare : x.sellShare;
      const liquidity = side === "BUYER" ? x.bidShare : x.askShare;
      const persistence = side === "BUYER" ? x.r.bidSeen : x.r.askSeen;
      const flowScore = directional === null || x.flowCoverage < 35 ? null : clamp(directional*100);
      const averageDepthLevels = freshDepth.length ? freshDepth.reduce((sum, snap) => sum + snap.levels, 0) / freshDepth.length : 0;
      const depthQualityFactor = 0.5 + 0.5 * Math.min(averageDepthLevels / 5, 1);
      const liquidityScore = freshDepth.length >= 2 && persistence >= 2 && liquidity !== null ? clamp(liquidity*100*5*depthQualityFactor) : null;
      const momentumAligned = momentumPct === null || Math.abs(momentumPct) < 0.015 ? null : side === "BUYER" ? momentumPct > 0 : momentumPct < 0;
      const momentumScore = momentumAligned === null || momentumPct === null ? null : momentumAligned ? clamp(50+Math.abs(momentumPct)*2500) : clamp(50-Math.abs(momentumPct)*1500);
      // Futures OI is directional only when paired with the same-window price
      // move: rising OI supports the prevailing direction; falling OI is treated
      // as position reduction, not as fresh buyer/seller accumulation.
      const localOi = (input.oiLevels ?? []).filter((level) => Math.abs(level.price - x.mid) <= band * 2)
        .sort((a, b) => Math.abs(a.price - x.mid) - Math.abs(b.price - x.mid))[0] ?? null;
      const oiScore = localOi
        ? (side === "BUYER" ? localOi.bias > 0 : localOi.bias < 0) ? 100 : 0
        : valid(input.oiChangePct) && momentumAligned !== null
          ? input.oiChangePct > 0 && momentumAligned === true ? 100
            : input.oiChangePct > 0 && momentumAligned === false ? 0
            : input.oiChangePct < 0 ? 35 : 50
          : null;
      const components = [
        {v:flowScore,w:0.45}, {v:liquidityScore,w:0.25}, {v:momentumScore,w:0.20}, {v:oiScore,w:0.10},
      ].filter((x): x is {v:number;w:number} => x.v !== null);
      const weight = components.reduce((s,x)=>s+x.w,0);
      const score = weight > 0 ? components.reduce((s,x)=>s+x.v*x.w,0)/weight : null;
      const coverage = Math.round(weight*100);
      return { ...x, score, coverage, momentumAligned, localOi };
    }).filter(x => x.score !== null && x.score >= 40 && x.coverage >= 25 && (x.r.obs >= 2 || (freshDepth.length >= 3 && (side === "BUYER" ? x.r.bidSeen : x.r.askSeen) >= 3)))
      .sort((a,b)=>(b.score??0)-(a.score??0)).slice(0,3);
    for (const x of scored) {
      const previous = input.previous?.find(p => p.side===side && Math.abs(p.mid-x.mid) <= band*1.5);
      const score = Math.round(x.score ?? 0);
      const acceptedThrough = side === "BUYER" ? input.spot < x.mid-band && momentum === "BEARISH" : input.spot > x.mid+band && momentum === "BULLISH";
      const state: PositionState = acceptedThrough ? "BROKEN" : !previous ? "EMERGING" : score >= previous.strength+5 ? "STRENGTHENING" : score <= previous.strength-7 ? "WEAKENING" : "ACTIVE";
      const half = Math.max(input.tickSize*2, band*0.5);
      out.push({
        id: `${input.instrumentKey}:${side}:${Math.round(x.mid/input.tickSize)}`,
        side, lower: Number((x.mid-half).toFixed(4)), upper: Number((x.mid+half).toFixed(4)), mid:Number(x.mid.toFixed(4)),
        strength:score, opposingStrength:Math.round(side==="BUYER"?(x.sellShare??0)*100:(x.buyShare??0)*100),
        coverage:x.coverage, state, momentum, momentumPct, source:input.source, sourceKey:input.sourceKey, updatedAt:now, lastEvidenceAt:now,
        evidence:[
          {key:"EXECUTED_FLOW_ESTIMATE",value:side==="BUYER"?x.r.buy:x.r.sell,detail:`${x.r.obs} poll increments; classified-volume coverage ${x.flowCoverage.toFixed(1)}%; estimated quote/tick-rule attribution`},
          {key:"RESTING_LIQUIDITY",value:side==="BUYER"?x.r.bid:x.r.ask,detail:`Observed in ${side==="BUYER"?x.r.bidSeen:x.r.askSeen}/${freshDepth.length} fresh depth snapshots; displayed quantity can be cancelled or modified`},
          {key:"MOMENTUM",value:momentumPct,detail:momentumPct===null?"Unavailable":`${momentum} underlying price momentum; context only, not proof of buyer/seller identity`},
          {key:"OPEN_INTEREST",value:x.localOi ? x.localOi.price : valid(input.oiChangePct) ? input.oiChangePct : null,detail:x.localOi ? x.localOi.detail : valid(input.oiChangePct) ? "Same-window index futures OI change paired with price momentum; not participant identity" : input.oiContext ?? "No fresh OI confirmation available; excluded from score"},
        ],
      });
    }
  }
  // Preserve recently observed zones briefly so a single missed poll does not
  // make them flicker out. Their strength decays and they cannot be refreshed
  // without new evidence. A directional acceptance beyond the zone marks it
  // BROKEN; otherwise the zone is WEAKENING until it naturally expires.
  for (const prior of input.previous ?? []) {
    if (out.some((z) => z.side === prior.side && Math.abs(z.mid-prior.mid) <= band*1.5)) continue;
    const lastEvidenceAt = prior.lastEvidenceAt ?? prior.updatedAt;
    const age = now - lastEvidenceAt;
    if (age < 0 || age > 60_000) continue;
    const broken = prior.side === "BUYER"
      ? input.spot < prior.lower - band && momentum === "BEARISH"
      : input.spot > prior.upper + band && momentum === "BULLISH";
    out.push({ ...prior, strength: Math.max(0, prior.strength - Math.max(5, Math.round(age/10_000)*4)), state: broken ? "BROKEN" : "WEAKENING", momentum, momentumPct, updatedAt: now, lastEvidenceAt,
      evidence: [...prior.evidence, { key:"ZONE_REFRESH", value:null, detail:broken ? "Price accepted beyond the zone with aligned momentum; previous defence is invalidated" : "No fresh local participation confirmation; retained briefly with decaying strength" }] });
  }
  return out.sort((a,b)=>Math.abs(a.mid-input.spot)-Math.abs(b.mid-input.spot)).slice(0,8);
}
