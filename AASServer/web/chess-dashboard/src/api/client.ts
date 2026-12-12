import { mockCapabilities, mockStatusProfiles } from "../data/mockData";
import { mergeSchedulesByAsset, mergeSequentialWindows } from "../lib/schedule";
import type {
  ChessCapability,
  ChessStatusProfile,
  ChessStatusWindow,
  ConnectionSettings,
  DayAheadPeriod,
  DayAheadRequest,
  DayAheadResult,
  KpiSeries,
  OptimiserRequest,
  OptimiserResponse,
  SubmodelElementRow,
} from "../types";

// Talks to the routes CHESSNetworkController.cs exposes:
//   GET  /chess/1.0/capability/{id}
//   GET  /chess/1.0/status
//   GET  /chess/1.0/status/{id}
//   POST /chess/1.0/status/{id}
//   POST /opt/1.0.0/run
//   POST /run/dayahead
// In "demo" mode (the default - no backend required) every call instead reads
// from / mutates an in-memory copy of src/data/mockData.ts, and runOptimiser /
// runDayAhead reproduce the aggregation CHESSNetworkController.runPost /
// runDayAheadPost perform server-side, so the UI behaves the same either way.

class ApiError extends Error {}

let demoCapabilities: ChessCapability[] = mockCapabilities.map((c) => ({ ...c }));
let demoStatusProfiles: ChessStatusProfile[] = mockStatusProfiles.map((p) => ({
  ...p,
  status: p.status.map((w) => ({ ...w })),
}));

function authHeaders(settings: ConnectionSettings): HeadersInit {
  const headers: HeadersInit = { "Content-Type": "application/json" };
  if (settings.token) headers["Authorization"] = settings.token;
  return headers;
}

async function liveFetch<T>(settings: ConnectionSettings, path: string, init?: RequestInit): Promise<T> {
  const url = settings.baseUrl.replace(/\/$/, "") + path;
  const res = await fetch(url, { ...init, headers: { ...authHeaders(settings), ...(init?.headers ?? {}) } });
  if (!res.ok) {
    throw new ApiError(`${init?.method ?? "GET"} ${path} failed: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

// CapabilityCHESSGet (CHESSNetworkController.cs) adds "submodels" (and,
// optionally, "status") to the digital twin's `Contents` dictionary -
// Azure.DigitalTwins.Core.BasicDigitalTwin.Contents is marked with
// System.Text.Json's [JsonExtensionData], which System.Text.Json flattens
// onto the parent object, but Newtonsoft (what Startup.cs actually
// configures for MVC) doesn't recognise that attribute and serializes
// Contents as an ordinary nested `contents` object instead. So on the wire
// it's `twin.contents.submodels`, not a top-level `twin.submodels`.
interface RawChessCapability extends ChessCapability {
  contents?: { submodels?: string };
}

function normalizeCapability(raw: RawChessCapability): ChessCapability {
  const { contents, ...capability } = raw;
  return { ...capability, submodels: capability.submodels ?? contents?.submodels };
}

export async function fetchCapabilities(settings: ConnectionSettings, knownIds: string[]): Promise<ChessCapability[]> {
  if (settings.mode === "demo") return demoCapabilities;

  // The real API has no "list all" capability route - each asset id must be
  // requested individually (see Settings: "Known CHESS ids").
  const results = await Promise.all(
    knownIds.map((id) => liveFetch<RawChessCapability[]>(settings, `/chess/1.0/capability/${encodeURIComponent(id)}`))
  );
  return results.flat().map(normalizeCapability);
}

export async function fetchAllStatusProfiles(settings: ConnectionSettings): Promise<ChessStatusProfile[]> {
  if (settings.mode === "demo") return demoStatusProfiles;
  return liveFetch<ChessStatusProfile[]>(settings, "/chess/1.0/status");
}

export async function saveStatusProfile(
  settings: ConnectionSettings,
  id: string,
  windows: ChessStatusWindow[]
): Promise<ChessStatusWindow[]> {
  if (settings.mode === "demo") {
    demoStatusProfiles = demoStatusProfiles.map((p) => (p.id === id ? { ...p, status: windows } : p));
    return windows;
  }
  const body = { status: windows };
  return liveFetch<ChessStatusWindow[]>(settings, `/chess/1.0/status/${encodeURIComponent(id)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// Reproduces CHESSNetworkController.runPost's KPI aggregation for demo mode:
// for every window with priority < 10, bucket capacity/cost/carbon/risk by
// priority level, split into "in" (charging) vs "out" (discharging). Risk is
// the probability-weighted capacity - a stand-in for "likelihood of this
// window's commitment not being honoured", combined the same way cost and
// carbon are (summed per priority level).
function simulateOptimiser(request: OptimiserRequest): OptimiserResponse {
  return request.Options.map((option) => {
    const costForLevel = Array.from({ length: 10 }, () => [0, 0]); // [out, in]
    const capacityForLevel = Array.from({ length: 10 }, () => [0, 0]);
    const carbonForLevel = Array.from({ length: 10 }, () => [0, 0]);
    const riskForLevel = Array.from({ length: 10 }, () => [0, 0]);
    let costUnit = "";
    let carbonUnit = "";

    for (const w of option.status) {
      if (w.priority >= 10) continue;
      const factor = w.cycleCostUnit?.toLowerCase().includes("k") === false ? 1 : 1000;
      if (w.cycleCarbonUnit) {
        carbonUnit = w.cycleCarbonUnit[0];
        costUnit = w.cycleCostUnit[0];
      }
      const col = w.status.toLowerCase().includes("discharge") ? 0 : 1;
      capacityForLevel[w.priority][col] += w.capacityEnd;
      costForLevel[w.priority][col] += (w.cycleCost * w.capacityEnd) / factor;
      carbonForLevel[w.priority][col] += (w.cycleCarbon * w.capacityEnd) / factor;
      riskForLevel[w.priority][col] += (w.probability * w.capacityEnd) / factor;
    }

    const series = (
      name: KpiSeries["name"],
      unit: string,
      col: 0 | 1,
      table: number[][]
    ): KpiSeries => ({ name, unit, value: table.map((row) => row[col]) });

    const KPI: KpiSeries[] = [
      series("costin", costUnit, 1, costForLevel),
      series("carbonin", carbonUnit, 1, carbonForLevel),
      series("capacityin", "Wh", 1, capacityForLevel),
      series("riskin", "score", 1, riskForLevel),
      series("costout", costUnit, 0, costForLevel),
      series("carbonout", carbonUnit, 0, carbonForLevel),
      series("capacityout", "Wh", 0, capacityForLevel),
      series("riskout", "score", 0, riskForLevel),
    ];

    const chess = demoStatusProfiles.filter((p) => p.id === option.option);

    return { Objective: option.objective, Option: option.option, KPI, CHESS: chess };
  });
}

export async function runOptimiser(settings: ConnectionSettings, request: OptimiserRequest): Promise<OptimiserResponse> {
  if (settings.mode === "demo") return simulateOptimiser(request);
  return liveFetch<OptimiserResponse>(settings, "/opt/1.0.0/run", {
    method: "POST",
    body: JSON.stringify(request.Options.map((o) => ({ Options: [o], Limits: request.Limits }))),
  });
}

// --- Day-ahead (POST /run/dayahead) -----------------------------------------
// Reproduces CHESSNetworkController.runDayAheadPost + AllocateDayAhead +
// BuildSchedules for demo mode: flatten every asset's non-Idle windows into
// per-Wh-priced discharge/charge resources (cheapest first), greedily shave
// every period where forecast demand exceeds the limit using the cheapest
// discharge capacity, then replenish the energy used during the
// cheapest-tariff periods that still have headroom under the limit.

interface DemoFlexResource {
  chessId: string;
  entry: ChessStatusWindow;
  remaining: number;
  used: number;
  costPerWh: number;
  powerMax: number;
  allocations: { period: number; wh: number }[];
}

function costPerWh(entry: ChessStatusWindow): number {
  const factor = entry.cycleCostUnit && !entry.cycleCostUnit.toLowerCase().includes("k") ? 1 : 1000;
  return entry.cycleCost / factor;
}

function buildDemoResources(
  profiles: ChessStatusProfile[]
): { discharge: DemoFlexResource[]; charge: DemoFlexResource[]; curtail: DemoFlexResource[] } {
  const discharge: DemoFlexResource[] = [];
  const charge: DemoFlexResource[] = [];
  const curtail: DemoFlexResource[] = [];
  for (const profile of profiles) {
    for (const entry of profile.status) {
      if (entry.priority >= 10 || entry.capacityEnd <= 0) continue;
      const resource: DemoFlexResource = {
        chessId: profile.id,
        entry,
        remaining: entry.capacityEnd,
        used: 0,
        costPerWh: costPerWh(entry),
        powerMax: entry.powerMax,
        allocations: [],
      };
      const statusLower = entry.status.toLowerCase();
      // Curtailment (e.g. an EV charger slowing/pausing its own load) directly reduces demand,
      // the same way discharge does - but unlike discharge it isn't drawn from any stored energy,
      // so it's kept out of the charge/discharge balance entirely and only brought in as a last
      // resort, after shave+replenish, for whatever's still unserved.
      if (statusLower.includes("curtail")) curtail.push(resource);
      else (statusLower.includes("discharge") ? discharge : charge).push(resource);
    }
  }
  discharge.sort((a, b) => a.costPerWh - b.costPerWh);
  charge.sort((a, b) => a.costPerWh - b.costPerWh);
  curtail.sort((a, b) => a.costPerWh - b.costPerWh);
  return { discharge, charge, curtail };
}

// Mirrors CHESSNetworkController.AllocateDayAhead (see its comment for the full rationale).
// By default (balanceAssets false), only the aggregate total discharged across every asset is
// guaranteed to be recharged. When true, each asset's charge resources only ever recharge that
// same asset's own discharge, and its discharge usage is iteratively capped (see
// runAllocationPass's `perAssetDischargeCap`) until every asset's net charge and net discharge
// over the day come out exactly equal - capping at capacity alone isn't enough, since limited
// grid headroom in cheap-tariff periods can leave some of that capacity practically unreachable.
function allocateDayAhead(
  demand: number[],
  tariff: number[],
  periodHours: number,
  limit: number,
  dischargeResources: DemoFlexResource[],
  chargeResources: DemoFlexResource[],
  curtailResources: DemoFlexResource[],
  balanceAssets = false
) {
  if (!balanceAssets)
    return runAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, null);

  // An asset with discharge capacity but no charge resources at all (or vice versa) has nothing
  // to balance against - capping it at min(X, 0) = 0 would silently drop a perfectly available,
  // one-directional asset from consideration entirely. So only bidirectional assets get capped
  // here; a one-directional asset's discharge is left uncapped by the balance mechanism
  // (Infinity), same as if it weren't balanced.
  const dischargeCapByAsset = new Map<string, number>();
  for (const r of dischargeResources) dischargeCapByAsset.set(r.chessId, (dischargeCapByAsset.get(r.chessId) ?? 0) + r.remaining);
  const chargeCapByAsset = new Map<string, number>();
  for (const r of chargeResources) chargeCapByAsset.set(r.chessId, (chargeCapByAsset.get(r.chessId) ?? 0) + r.remaining);
  const cap = new Map<string, number>();
  for (const [chessId, dischargeCap] of dischargeCapByAsset) {
    cap.set(chessId, chargeCapByAsset.has(chessId) ? Math.min(dischargeCap, chargeCapByAsset.get(chessId)!) : Infinity);
  }

  const epsilonWh = 0.01;
  let pass = runAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, cap);
  for (let iteration = 0; iteration < 20; iteration++) {
    const usedDischargeByAsset = new Map<string, number>();
    for (const r of dischargeResources) usedDischargeByAsset.set(r.chessId, (usedDischargeByAsset.get(r.chessId) ?? 0) + r.used);
    const usedChargeByAsset = new Map<string, number>();
    for (const r of chargeResources) usedChargeByAsset.set(r.chessId, (usedChargeByAsset.get(r.chessId) ?? 0) + r.used);

    let anyShortfall = false;
    for (const [chessId, usedDischarge] of usedDischargeByAsset) {
      // No charge capability at all - balance is inapplicable (see cap's construction above), so
      // leave it uncapped rather than let a "shortfall" of exactly its own full discharge (it has
      // nowhere to recharge it) tighten the cap back down to zero on the next iteration.
      if (!chargeCapByAsset.has(chessId)) continue;
      const usedCharge = usedChargeByAsset.get(chessId) ?? 0;
      if (usedDischarge - usedCharge > epsilonWh) {
        cap.set(chessId, usedCharge);
        anyShortfall = true;
      }
    }
    if (!anyShortfall) break;

    // DemoFlexResource has no separate original-capacity field - but remaining + used always
    // equals it, since both only ever move by the same `use` amount during a pass.
    for (const r of [...dischargeResources, ...chargeResources, ...curtailResources]) {
      r.remaining += r.used;
      r.used = 0;
      r.allocations = [];
    }
    pass = runAllocationPass(demand, tariff, periodHours, limit, dischargeResources, chargeResources, curtailResources, cap);
  }

  return pass;
}

// Caps a single period's incremental allocation to a resource so the energy already committed to
// it *in that same period* plus this new amount never implies a power draw/injection above the
// asset's own powerMax (W) rating - a constraint on rate, independent of (and tighter in a single
// period than) its total energy capacity. A resource can gather more than one allocation for the
// same period across the shave and arbitrage phases below, so this re-sums whatever's already
// been recorded for period t rather than assuming at most one prior allocation. A powerMax of 0
// (not supplied) is treated as unconstrained. Mirrors CHESSNetworkController.PowerHeadroomWh.
function powerHeadroomWh(r: DemoFlexResource, t: number, periodHours: number): number {
  if (r.powerMax <= 0) return Infinity;
  const usedThisPeriod = r.allocations.filter((a) => a.period === t).reduce((sum, a) => sum + a.wh, 0);
  return Math.max(0, r.powerMax * periodHours - usedThisPeriod);
}

// A single shave-then-replenish-then-curtail pass. `perAssetDischargeCap` is null for the default
// (unbalanced) aggregate-pool behaviour; otherwise it caps each asset's discharge usage and its
// charge resources only ever recharge that same asset's own discharge. The cap map itself is
// read-only here (a working copy is decremented instead) so the same instance can be reused, and
// re-inspected, across repeated calls by the balancing loop above. Curtailment resources are
// unaffected by balancing - they're a last-resort, one-way demand reduction, not energy storage
// with a recharge obligation.
function runAllocationPass(
  demand: number[],
  tariff: number[],
  periodHours: number,
  limit: number,
  dischargeResources: DemoFlexResource[],
  chargeResources: DemoFlexResource[],
  curtailResources: DemoFlexResource[],
  perAssetDischargeCap: Map<string, number> | null
) {
  const balanced = perAssetDischargeCap !== null;
  const remainingBalancedDischargeCap = new Map(perAssetDischargeCap ?? []);

  const periods = demand.length;
  const gridImport = new Array<number>(periods).fill(0);
  const unserved = new Array<number>(periods).fill(0);
  const chargedThisPeriod = new Array<number>(periods).fill(0);
  let totalCost = 0;
  let baselineCost = 0;

  for (let t = 0; t < periods; t++) {
    const baselineWh = demand[t] * periodHours;
    baselineCost += (tariff[t] / 1000) * baselineWh;

    let deficitWh = Math.max(0, demand[t] - limit) * periodHours;
    let servedWh = 0;
    for (const r of dischargeResources) {
      if (deficitWh <= 0) break;
      if (r.remaining <= 0) continue;
      let use = Math.min(deficitWh, r.remaining);
      use = Math.min(use, powerHeadroomWh(r, t, periodHours));
      if (use <= 0) continue;
      if (balanced) {
        const cap = remainingBalancedDischargeCap.get(r.chessId) ?? 0;
        use = Math.min(use, cap);
        if (use <= 0) continue;
      }
      r.remaining -= use;
      r.used += use;
      r.allocations.push({ period: t, wh: use });
      deficitWh -= use;
      servedWh += use;
      totalCost += use * r.costPerWh;
      if (balanced) remainingBalancedDischargeCap.set(r.chessId, (remainingBalancedDischargeCap.get(r.chessId) ?? 0) - use);
    }

    const importWh = baselineWh - servedWh;
    gridImport[t] = importWh;
    unserved[t] = Math.max(0, importWh - limit * periodHours);
    totalCost += (tariff[t] / 1000) * importWh;
  }

  // Arbitrage: the shave above only covers genuine deficit (demand over the limit) - but any
  // period where demand is already under the limit, or a deficit period already shaved down to
  // it, can still have import displaced further whenever a resource is cheaper than that period's
  // tariff (currency/kWh, or gCO2/kWh for "Minimise carbon" - the comparison holds either way).
  // That's a real saving beyond what the hard limit strictly requires, so it's always worth
  // taking. Process periods priciest-tariff-first (maximise savings per Wh of scarce resource) and
  // resources cheapest-first (as elsewhere) - dischargeResources is already sorted ascending by
  // costPerWh, so once one resource isn't profitable in a period, no later (pricier) one will be
  // either.
  const priciestPeriodsFirst = Array.from({ length: periods }, (_, t) => t).sort((a, b) => tariff[b] - tariff[a]);
  for (const t of priciestPeriodsFirst) {
    for (const r of dischargeResources) {
      if (gridImport[t] <= 0) break;
      if (r.remaining <= 0) continue;
      if (r.costPerWh >= tariff[t] / 1000) break;
      let use = Math.min(gridImport[t], r.remaining);
      use = Math.min(use, powerHeadroomWh(r, t, periodHours));
      if (use <= 0) continue;
      if (balanced) {
        const cap = remainingBalancedDischargeCap.get(r.chessId) ?? 0;
        use = Math.min(use, cap);
        if (use <= 0) continue;
      }
      r.remaining -= use;
      r.used += use;
      r.allocations.push({ period: t, wh: use });
      gridImport[t] -= use;
      totalCost -= (tariff[t] / 1000) * use;
      totalCost += use * r.costPerWh;
      if (balanced) remainingBalancedDischargeCap.set(r.chessId, (remainingBalancedDischargeCap.get(r.chessId) ?? 0) - use);
    }
  }

  const remainingToReplenishByAsset = new Map<string, number>();
  if (balanced) {
    for (const r of dischargeResources) remainingToReplenishByAsset.set(r.chessId, (remainingToReplenishByAsset.get(r.chessId) ?? 0) + r.used);
  }
  let toReplenish = balanced
    ? Array.from(remainingToReplenishByAsset.values()).reduce((sum, v) => sum + v, 0)
    : dischargeResources.reduce((sum, r) => sum + r.used, 0);

  // Groups resources for the temporal ordering check below: per-asset when balanced (each asset's
  // own charge must not run ahead of its own discharge), or a single shared "" bucket when not (the
  // whole fleet's collective charge must not run ahead of the fleet's collective discharge) - same
  // physical constraint either way, just pooled at a different granularity.
  const groupKey = (r: DemoFlexResource) => (balanced ? r.chessId : "");

  // Per-group, per-period discharge Wh from the shave phase above (fixed - phase 1 ran
  // chronologically, and in balanced mode already bounded each discharge by that asset's remaining
  // soc-like balance cap, so this is a valid "starts full, discharges down" trajectory on its own)
  // and the charge Wh committed so far in this phase (grows as the loop below commits charges, in
  // cheapest-tariff order rather than chronological order). Used to keep cumulative charge from
  // ever running ahead of cumulative discharge at any period - not just by the end of the day -
  // which is what "can't charge more than the available capacity before a discharge" requires.
  const dischargeByPeriod = new Map<string, number[]>();
  for (const r of dischargeResources) {
    const key = groupKey(r);
    if (!dischargeByPeriod.has(key)) dischargeByPeriod.set(key, new Array<number>(periods).fill(0));
    const arr = dischargeByPeriod.get(key)!;
    for (const a of r.allocations) arr[a.period] += a.wh;
  }
  const chargeByPeriod = new Map<string, number[]>();

  const cheapestPeriodsFirst = Array.from({ length: periods }, (_, t) => t)
    .filter((t) => demand[t] < limit)
    .sort((a, b) => tariff[a] - tariff[b]);

  for (const t of cheapestPeriodsFirst) {
    if (toReplenish <= 0) break;
    let headroomWh = (limit - demand[t]) * periodHours - chargedThisPeriod[t];
    for (const r of chargeResources) {
      if (toReplenish <= 0 || headroomWh <= 0) break;
      if (r.remaining <= 0) continue;
      // A charge-only asset (no discharge resources of its own at all) never appears in
      // remainingToReplenishByAsset, since that's built from dischargeResources - rather than
      // block its charge capacity entirely for having nothing of its own to repay, let it draw
      // from the shared leftover pool like it would unbalanced.
      const assetCap = balanced ? remainingToReplenishByAsset.get(r.chessId) ?? toReplenish : toReplenish;
      let use = Math.min(headroomWh, r.remaining, toReplenish, assetCap, powerHeadroomWh(r, t, periodHours));
      if (use > 0) {
        const key = groupKey(r);
        const groupDischarge = dischargeByPeriod.get(key) ?? new Array<number>(periods).fill(0);
        if (!chargeByPeriod.has(key)) chargeByPeriod.set(key, new Array<number>(periods).fill(0));
        const groupCharge = chargeByPeriod.get(key)!;
        let cumDischarge = 0;
        let cumChargeExisting = 0;
        for (let tt = 0; tt < periods; tt++) {
          cumDischarge += groupDischarge[tt];
          cumChargeExisting += groupCharge[tt];
          if (tt >= t) {
            const slack = cumDischarge - (cumChargeExisting + use);
            if (slack < 0) use += slack;
          }
        }
        use = Math.max(0, use);
      }
      if (use <= 0) continue;
      r.remaining -= use;
      r.used += use;
      r.allocations.push({ period: t, wh: use });
      headroomWh -= use;
      toReplenish -= use;
      if (balanced) remainingToReplenishByAsset.set(r.chessId, (remainingToReplenishByAsset.get(r.chessId) ?? 0) - use);
      chargeByPeriod.get(groupKey(r))![t] += use;
      chargedThisPeriod[t] += use;
      gridImport[t] += use;
      totalCost += use * r.costPerWh;
      totalCost += (tariff[t] / 1000) * use;
    }
  }

  // Last resort: whatever's still unserved after shave+replenish, bring in curtailment capacity
  // (cheapest first) to cut it directly - it reduces demand the same way discharge reduces
  // import, but with no storage behind it there's nothing to recharge afterwards, so it's
  // independent of the balance logic above.
  for (const r of curtailResources) {
    for (let t = 0; t < periods; t++) {
      if (unserved[t] <= 0) continue;
      if (r.remaining <= 0) continue;
      let use = Math.min(unserved[t], r.remaining);
      use = Math.min(use, powerHeadroomWh(r, t, periodHours));
      if (use <= 0) continue;
      r.remaining -= use;
      r.used += use;
      r.allocations.push({ period: t, wh: use });
      gridImport[t] -= use;
      unserved[t] -= use;
      totalCost -= (tariff[t] / 1000) * use;
      totalCost += use * r.costPerWh;
    }
  }

  return { gridImport, unserved, totalCost, baselineCost, toReplenish };
}

function wrap24(hour: number): number {
  const wrapped = hour % 24;
  return wrapped < 0 ? wrapped + 24 : wrapped;
}

function formatHourString(hour: number): string {
  let hh = Math.floor(hour);
  let mm = Math.round((hour - hh) * 60);
  if (mm === 60) {
    mm = 0;
    hh += 1;
  }
  hh = ((hh % 24) + 24) % 24;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

// `anchorHour` is the hour-of-day (0-24) period 0 corresponds to (see simulateDayAhead's
// planStart) - mirrors CHESSNetworkController.BuildWindow. A window can legitimately end up with
// starttime > endtime where the period range crosses midnight (e.g. "23:30"-"01:30").
function buildWindow(
  template: ChessStatusWindow,
  startPeriod: number,
  endPeriod: number,
  wh: number,
  periodHours: number,
  recurrence: string,
  anchorHour: number
): ChessStatusWindow {
  const startHour = wrap24(anchorHour + startPeriod * periodHours);
  const spanHours = (endPeriod + 1 - startPeriod) * periodHours;
  // A window spanning the full horizon wraps all the way back around to its own start - represent
  // that as one minute before it started, rather than a zero-width window (same convention as the
  // old midnight-anchored "runs to 23:59").
  const endHour = spanHours >= 24 ? wrap24(startHour - 1 / 60) : wrap24(anchorHour + (endPeriod + 1) * periodHours);
  return {
    status: template.status,
    service: template.service,
    starttime: formatHourString(startHour),
    endtime: formatHourString(endHour),
    capacity: String(wh),
    recurrence,
    priority: template.priority,
    efficiency: template.efficiency,
    probability: template.probability,
    capacityStart: 0,
    capacityEnd: wh,
    capacityMax: template.capacityMax,
    powerMax: template.powerMax,
    cycleCost: template.cycleCost,
    cycleCarbon: template.cycleCarbon,
    cycleCostUnit: template.cycleCostUnit,
    cycleCarbonUnit: template.cycleCarbonUnit,
  };
}

// Builds the concrete per-CHESS schedule from each resource's allocations, merging consecutive
// periods allocated to the same resource into a single window, then consolidating across
// resources: an asset can be backed by more than one underlying resource, which otherwise
// surfaces as several separate, sometimes time-overlapping, schedule entries for the same asset.
// mergeSequentialWindows folds any windows for the same asset and status that are sequential or
// overlapping in time into a single window. Mirrors CHESSNetworkController.BuildSchedules.
function buildDemoSchedules(
  resources: DemoFlexResource[],
  periodHours: number,
  recurrence: string,
  anchorHour: number
): ChessStatusProfile[] {
  const windowsByAsset = new Map<string, ChessStatusWindow[]>();
  for (const r of resources) {
    if (r.used <= 0) continue;
    r.allocations.sort((a, b) => a.period - b.period);

    if (!windowsByAsset.has(r.chessId)) windowsByAsset.set(r.chessId, []);
    const windows = windowsByAsset.get(r.chessId)!;
    let runStart = r.allocations[0].period;
    let runEnd = runStart;
    let runWh = r.allocations[0].wh;
    for (let i = 1; i < r.allocations.length; i++) {
      const a = r.allocations[i];
      if (a.period === runEnd + 1) {
        runEnd = a.period;
        runWh += a.wh;
        continue;
      }
      windows.push(buildWindow(r.entry, runStart, runEnd, runWh, periodHours, recurrence, anchorHour));
      runStart = a.period;
      runEnd = a.period;
      runWh = a.wh;
    }
    windows.push(buildWindow(r.entry, runStart, runEnd, runWh, periodHours, recurrence, anchorHour));
  }

  const schedules: ChessStatusProfile[] = [];
  for (const [chessId, windows] of windowsByAsset) {
    schedules.push({ identifier: chessId, location: "", id: chessId, status: mergeSequentialWindows(windows) });
  }
  return schedules;
}

function simulateDayAhead(request: DayAheadRequest): DayAheadResult {
  const periods = request.Demand.length;
  const periodHours = request.PeriodHours > 0 ? request.PeriodHours : 1;
  const limit = request.Limits.find((l) => l.Name?.toLowerCase() === "maxpower")?.Value ?? 0;
  const recurrence = request.Recurrence || "daily";
  const objective = request.Options?.[0]?.objective || "mincost";

  // Period 0 is anchored to right now (or the caller-supplied PlanStart) rather than always
  // midnight - mirrors CHESSNetworkController.runDayAheadPost.
  const planStart = request.PlanStart ? new Date(request.PlanStart) : new Date();
  const anchorHour = planStart.getUTCHours() + planStart.getUTCMinutes() / 60 + planStart.getUTCSeconds() / 3600;

  const unavailable = new Set((request.UnavailableChessIds ?? []).map((id) => id.toLowerCase()));
  const availableProfiles = unavailable.size
    ? demoStatusProfiles.filter((p) => !unavailable.has(p.id.toLowerCase()))
    : demoStatusProfiles;
  const { discharge, charge, curtail } = buildDemoResources(availableProfiles);
  const alloc = allocateDayAhead(request.Demand, request.Tariff, periodHours, limit, discharge, charge, curtail, request.BalanceAssets);
  const schedules = buildDemoSchedules([...discharge, ...charge, ...curtail], periodHours, recurrence, anchorHour);

  if (request.Dispatch) {
    const merged = mergeSchedulesByAsset(schedules);
    for (const m of merged) {
      demoStatusProfiles = demoStatusProfiles.map((p) => (p.id === m.id ? { ...p, status: m.status } : p));
    }
  }

  const periodsOut: DayAheadPeriod[] = Array.from({ length: periods }, (_, t) => ({
    period: t,
    demand: request.Demand[t],
    gridImport: alloc.gridImport[t] / periodHours,
    unserved: alloc.unserved[t] / periodHours,
    tariff: request.Tariff[t],
    cost: (request.Tariff[t] / 1000) * alloc.gridImport[t],
  }));

  return {
    objective,
    limit,
    predictedCost: alloc.totalCost,
    baselineCost: alloc.baselineCost,
    unservedEnergy: alloc.unserved.reduce((a, b) => a + b, 0),
    unreplenishedEnergy: Math.max(0, alloc.toReplenish),
    periodHours,
    periods: periodsOut,
    schedules,
    planStart: planStart.toISOString(),
  };
}

export async function runDayAhead(settings: ConnectionSettings, request: DayAheadRequest): Promise<DayAheadResult> {
  if (settings.mode === "demo") return simulateDayAhead(request);
  return liveFetch<DayAheadResult>(settings, "/run/dayahead", {
    method: "POST",
    body: JSON.stringify(request),
  });
}

// --- Submodel elements drill-down (Network & capabilities tab) -------------------------------
// GET {baseUrl}/aas/3.0/aas/submodels/{chessId}{submodel}/submodel-elements/$value - the AAS
// "ValueOnly" representation (AssetAdministrationShellAPIApi.GetAllSubmodelElementsValueOnlyAAS),
// published through the gateway under its own "/aas" context + "3.0" version (confirmed against
// the live server - distinct from the "/chess/1.0" and "/opt/1.0.0" contexts the rest of this
// file talks to, and from that controller's own `/api/v3.0/...` source-level route, which isn't
// published at all). The id path segment is the submodel twin's own dtId, "{chessId}{submodel}"
// concatenated with NO separator (confirmed live, e.g. "it-bess-blg1-chess1-simEnergyEntity").
//
// The response is a bare JSON array (no wrapper object), and - because the controller builds it
// by hand-concatenating a JSON string server-side rather than serializing a model through the
// app's usual camelCase contract resolver - each element keeps the PascalCase keys it was
// written with: Id (the submodel *element* twin's own dtId, not a short display name - the
// server doesn't return idShort/displayName/semanticId in this representation), DataType,
// LevelType, ValueFormat, Symbol, Unit, Value.

interface RawSubmodelElementValue {
  Id?: string;
  DataType?: string;
  LevelType?: string;
  ValueFormat?: string;
  Symbol?: string;
  Unit?: string;
  Value?: string | number | null;
}

function normalizeSubmodelElement(raw: RawSubmodelElementValue): SubmodelElementRow {
  return {
    id: raw.Id,
    value: raw.Value === null || raw.Value === undefined ? undefined : String(raw.Value),
    unit: raw.Unit,
    dataType: raw.DataType,
    symbol: raw.Symbol,
    levelType: raw.LevelType,
    valueFormat: raw.ValueFormat,
  };
}

// Demo-mode stand-in - there's no digital twin behind a mock asset to query, so this returns a
// small illustrative set keyed by submodel name, enough to exercise the drill-down UI without a
// live AAS server. Falls back to an empty list for any submodel name not listed here.
const DEMO_SUBMODEL_ELEMENTS: Record<string, SubmodelElementRow[]> = {
  Nameplate: [
    { id: "ManufacturerName", value: "Demo Energy Systems", dataType: "STRING" },
    { id: "YearOfConstruction", value: "2023", dataType: "STRING" },
  ],
  Operational: [{ id: "OperatingHours", value: "8214", unit: "h", dataType: "INTEGER_MEASURE" }],
  EnergyStorage: [
    { id: "RatedCapacity", value: "60000", unit: "Wh", dataType: "INTEGER_MEASURE" },
    { id: "RatedPower", value: "2000", unit: "W", dataType: "INTEGER_MEASURE" },
  ],
  ChargingPoint: [
    { id: "MaxChargePower", value: "7400", unit: "W", dataType: "INTEGER_MEASURE" },
    { id: "ConnectorType", value: "Type2", dataType: "STRING" },
  ],
  HVAC: [{ id: "RatedThermalPower", value: "9000", unit: "W", dataType: "INTEGER_MEASURE" }],
};

export async function fetchSubmodelElements(
  settings: ConnectionSettings,
  chessId: string,
  submodel: string
): Promise<SubmodelElementRow[]> {
  if (settings.mode === "demo") return DEMO_SUBMODEL_ELEMENTS[submodel] ?? [];
  const id = `${chessId}${submodel}`;
  const res = await liveFetch<RawSubmodelElementValue[]>(
    settings,
    `/aas/3.0/aas/submodels/${encodeURIComponent(id)}/submodel-elements/$value`
  );
  return (res ?? []).map(normalizeSubmodelElement);
}
