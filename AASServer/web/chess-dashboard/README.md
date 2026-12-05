# CHESS Flexibility Dashboard

A React + TypeScript single-page app that visualises a FlexCHESS network's registered
assets, their capabilities, and their flexibility (force-charge/force-discharge/curtail)
schedules, and lets a user select which flexibility windows to offer and preview the
resulting cost/carbon outcome before saving.

It talks to the routes `CHESSNetworkController.cs` exposes in the AAS Server:

| Route | Used for |
|---|---|
| `GET /chess/1.0/capability/{id}` | Capability record per asset (Network & capabilities tab) |
| `GET /chess/1.0/status` | Flexibility status profile for every asset (Flexibility schedule tab) |
| `POST /chess/1.0/status/{id}` | Save an edited set of flexibility windows (Preferences tab) |
| `POST /opt/1.0.0/run` | Preview the cost/carbon-minimising KPI outcome for a proposed set of windows |
| `POST /run/dayahead` | Compute (and optionally dispatch) a next-day cost-minimising schedule (Day-ahead tab) |

## Running

```
npm install
npm run dev
```

Opens on the port Vite chooses (see terminal output). `npm run build` produces a
static `dist/` bundle that can be served from anywhere (e.g. alongside the AAS
Server, or any static host) - it makes no assumption about being co-hosted with
the API.

## Demo vs live data

Settings (top right) has two modes:

- **Demo data** (default) - no backend required. Reads/writes an in-memory copy of
  `src/data/mockData.ts`, and the "Preview optimised outcome" button runs a
  client-side reproduction of the per-priority-level KPI aggregation
  `CHESSNetworkController.runPost` performs server-side, so the UI behaves the
  same either way.
- **Live AAS server** - set the API base URL and an `Authorization` bearer token
  (needs the `saFlexibilityProvider` scope). Because the real API has no "list all
  capabilities" route (only `/status` does), you also list the CHESS ids you want
  the Network tab to show.

Settings persist to `localStorage`.

## Structure

- `src/types.ts` - TypeScript mirrors of the `IoT.Services.Chess*` / `OptionIn`
  digital-twin models.
- `src/api/client.ts` - fetch wrapper for live mode + the demo-mode simulation
  (including the day-ahead shave/replenish allocator, mirroring
  `CHESSNetworkController.AllocateDayAhead`).
- `src/api/carbonIntensity.ts` - National Grid ESO day-ahead carbon intensity
  forecast, by postcode (used for "Minimise carbon"/"Minimise risk").
- `src/api/utilityPrices.ts` - UtilityPrices.co.uk Ofgem price cap unit rate, by
  GB region (the "Static" tariff source under "Minimise cost").
- `src/api/tariffInteroperability.ts` + `src/api/mockTariffServer.ts` - client
  for the Retail Energy Code's Tariff Interoperability API (the "Tariff
  Interoperability API (preview, mocked)" tariff source) and a local mock
  server shaped to its exact schema, since no GB supplier has a live endpoint
  yet - see "Tariff Interoperability preview" below.
- `src/data/mockData.ts` - the demo CHESS network (battery, EV charger, heat pump).
  The battery and heat pump use `ForceCharge`/`ForceDischarge` windows; the EV
  charger uses `ForceCharge` plus `Curtail` (it curtails charging rather than
  discharging back to the grid).
- `src/components/` - `NetworkOverview`/`AssetDetail` (capabilities),
  `FlexibilityTimeline` (24h Gantt-style schedule view),
  `KpiBreakdownChart` (Recharts bar chart of the optimiser's per-priority-level
  cost/carbon/capacity KPIs), `PreferencesPanel` (the flexibility-selection form),
  `DayAheadPanel` (the day-ahead cost estimate tab), `PostcodeModal`/`RegionModal`
  (the postcode/region pickers the Day-ahead tab's tariff/carbon sources use).

## Day-ahead tab

Runs the same greedy peak-shaving/replenishment algorithm as
`CHESSNetworkController.runDayAheadPost` + `AllocateDayAhead` against a demand
forecast, a day-ahead tariff curve, and a max site import (`maxpower`) limit:

1. Pick an **Objective** (minimise cost, carbon, or risk), a **maxpower** limit,
   then **Run day-ahead schedule**. This calls `POST /run/dayahead` with
   `Dispatch` set from the "Dispatch to assets" checkbox.
   - **Demand forecast**: summed from every registered CHESS asset's own
     `dayahead` forecast where available; in demo mode, if none supply one yet,
     a choice of illustrative preset curves (`src/lib/dayAheadPresets.ts`) is
     offered instead - these presets are hidden in live mode, where there's
     always a real (if currently empty) fleet forecast to fall back to.
   - **"Minimise cost"** sources its tariff from either the static Ofgem price
     cap unit rate for a chosen GB region, or the Tariff Interoperability API
     preview (see below); any other objective instead uses the day-ahead
     regional carbon intensity forecast for a chosen postcode.
   - **"Minimise risk"** additionally offers an **overprovision factor**
     (100-400% of the demand forecast - schedules against an inflated curve to
     hedge against the forecast itself being wrong) and, once a result exists,
     an **asset-unavailability impact** tool: tick one or more assets the
     result actually allocated capacity to, and their Wh contribution is
     removed period-by-period and cost/unserved-energy recomputed instantly -
     entirely client-side, from the one computed result, with no extra API
     calls. Unserved energy/cost are judged against the real (un-inflated)
     demand, not the overprovisioned curve the schedule was actually run
     against.
   - **"Balance charge/discharge per asset"** (any objective) constrains each
     asset's net charge and net discharge over the day to be equal - its own
     charge capacity must repay its own discharge, rather than any charge
     capacity across the fleet. See `DayAheadRequest.BalanceAssets` below.
2. Results show predicted vs baseline cost/carbon and savings, a
   demand-vs-grid-import chart (with the limit as a reference line, and the
   real demand curve even when "Minimise risk" scheduled against an inflated
   one), predicted cost/carbon per hour, and the concrete per-asset schedule
   the algorithm produced (merged by asset id, since the backend can emit one
   schedule entry per allocated resource).
3. **Run /opt/1.0.0/run on this schedule** feeds that resulting schedule back
   through the per-priority-level KPI optimiser (one call per asset, aggregated
   client-side) to cross-check the day-ahead plan's cost/carbon/capacity
   breakdown - tying the two endpoints together.

In demo mode this reads/writes the same in-memory CHESS network as the
Preferences tab, so a dispatched day-ahead schedule immediately shows up in the
Flexibility schedule and Network tabs.

![Alt text](../../../doc/dayahead.png)

### Tariff Interoperability preview

The Retail Energy Code's [Tariff Interoperability](https://retailenergycode.co.uk/our-programmes/tariff-interoperability-project/)
(TI) API is the standardised, multi-supplier successor to one-off tariff APIs
like Octopus's now-retired Agile endpoint - but as of writing, TI Phase 1a
(public tariff pricing, including dynamic/day-ahead rates) isn't mandatory for
GB electricity suppliers until 18 February 2027, and no supplier has a live,
registered endpoint yet. There's also no public sandbox to call instead - the
example hostnames in REC's own documentation 404 at the gateway. So the
"Tariff Interoperability API (preview, mocked)" tariff source
(`src/api/tariffInteroperability.ts`) talks to a local mock
(`src/api/mockTariffServer.ts`) built to the real spec's exact schema -
repointing `TI_MOCK_SOURCE` in `DayAheadPanel.tsx` at a real supplier's
`{ supplierMpid, baseUrl }` once one goes live needs no other code changes.

## Not yet wired up

The Piclo Flex marketplace routes (`PicloMarketController.cs`) aren't surfaced
in this dashboard - it focuses on capability/flexibility visualisation and
per-asset preference selection.
