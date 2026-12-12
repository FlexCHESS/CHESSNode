# CHESS Flexibility Dashboard

A React + TypeScript single-page app that visualises a FlexCHESS network's registered
assets, their capabilities, and their flexibility (force-charge/force-discharge/curtail)
schedules, and lets a user select which flexibility windows to offer and preview the
resulting cost/carbon outcome before saving.

It talks to the routes `CHESSNetworkController.cs` exposes in the AAS Server, plus (for the
Network tab's per-submodel drill-down only) the raw AAS Part 2 submodel-elements API:

| Route | Used for |
|---|---|
| `GET /chess/1.0/capability/{id}` | Capability record per asset (Network & capabilities tab) |
| `GET /chess/1.0/status` | Flexibility status profile for every asset (Flexibility schedule tab) |
| `POST /chess/1.0/status/{id}` | Save an edited set of flexibility windows (Preferences tab) |
| `POST /opt/1.0.0/run` | Preview the cost/carbon-minimising KPI outcome for a proposed set of windows |
| `POST /run/dayahead` | Compute (and optionally dispatch) a next-day cost-minimising schedule (Day-ahead tab) |
| `GET {baseUrl}/aas/3.0/aas/submodels/{chessId}{submodel}/submodel-elements/$value` | Per-submodel "ValueOnly" data elements - expand a submodel under an asset's Capability card (Network & capabilities tab) |

The submodel-elements route is the AAS Part 2 spec's own API (`AssetAdministrationShellAPIApi.
GetAllSubmodelElementsValueOnlyAAS`), not a `CHESSNetworkController` route, and it's published
through its own gateway context/version (`/aas`, `3.0`) rather than the `/chess/1.0`,
`/opt/1.0.0`, `/run` contexts everything else above uses - confirm the exact published path
against your own gateway before relying on it. The id segment is the submodel twin's own dtId,
the asset's CHESS id and the submodel name concatenated with **no separator** (e.g.
`it-bess-blg1-chess1-simEnergyEntity`). The response is a bare JSON array of
`{ Id, Value, Unit, DataType, Symbol, LevelType, ValueFormat }` objects (PascalCase, hand-built
by that controller rather than passed through the app's usual camelCase serialization) -
normalised client-side into `SubmodelElementRow` (see `src/api/client.ts`).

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
  forecast, by postcode (used for "Minimise carbon" only - "Minimise risk" no
  longer sources this, see below).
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
  `SubmodelDrilldown` (per-submodel "ValueOnly" data elements, expandable under
  an asset's Capability card - see the submodel-elements route above),
  `FlexibilityTimeline` (24h Gantt-style schedule view),
  `KpiBreakdownChart` (Recharts bar chart of the optimiser's per-priority-level
  cost/carbon/capacity KPIs), `PreferencesPanel` (the flexibility-selection form),
  `DayAheadPanel` (the day-ahead cost estimate tab), `PostcodeModal`/`RegionModal`
  (the postcode/region pickers the Day-ahead tab's tariff/carbon sources use).

## Day-ahead tab

Runs the same greedy peak-shaving/replenishment algorithm as
`CHESSNetworkController.runDayAheadPost` + `AllocateDayAhead` against a demand
forecast, a day-ahead tariff curve, and a max site import (`maxpower`) limit.

Period 0 is anchored to the current time, not always midnight (see
`DayAheadRequest.PlanStart`/`DayAheadResult.PlanStart`) - every chart's hour
labels (the 24h forecast preview, demand vs grid import, cost/carbon/risk per
hour) are computed relative to that anchor rather than the raw period index,
and the "Minimise risk" asset-unavailability impact tool's period-index
recovery from each window's "HH:mm" start/endtime does the same. When an
asset's own status window is currently part way through, the backend only
treats what's left of it (from now to its end) as available capacity, not
the full window - see the top-level README's day-ahead section for the full
rationale (entirely server-side; nothing here needs to account for it).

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
     preview (see below); **"Minimise carbon"** instead uses the day-ahead
     regional carbon intensity forecast for a chosen postcode.
   - **"Minimise risk"** doesn't optimise against cost or carbon at all - the
     backend's shave phase already covers demand above the limit
     unconditionally, regardless of tariff, so this objective submits a
     flat/neutral tariff and skips the carbon-intensity fetch entirely. It
     offers an **overprovision factor** (100-400% of the demand forecast -
     schedules against an inflated curve to hedge against the forecast itself
     being wrong), and the graphs/stat tiles that show "Carbon" under the
     other objectives instead show **risk**: unserved demand as a fraction of
     that overprovision buffer (the extra demand the margin added), i.e. how
     much of the safety margin still wasn't enough - computed client-side from
     the result (`result.periods[]` + the real, un-inflated demand snapshot),
     not returned by the backend. Once a result exists, an
     **asset-unavailability impact** tool is also offered: tick one or more
     assets the result actually allocated capacity to, and their Wh
     contribution is removed period-by-period and risk/unserved-energy
     recomputed instantly - entirely client-side, from the one computed
     result, with no extra API calls. Unserved energy/risk are judged against
     the real (un-inflated) demand, not the overprovisioned curve the schedule
     was actually run against.
   - **"Balance charge/discharge per asset"** (any objective) constrains each
     asset's net charge and net discharge over the day to be equal - its own
     charge capacity must repay its own discharge, rather than any charge
     capacity across the fleet. See `DayAheadRequest.BalanceAssets` below.
2. Results show predicted vs baseline cost/carbon/risk and savings, a
   demand-vs-grid-import chart (with the limit as a reference line, and the
   real demand curve even when "Minimise risk" scheduled against an inflated
   one), predicted cost/carbon/risk per hour, and the concrete per-asset
   schedule the algorithm produced (merged by asset id, since the backend can
   emit one schedule entry per allocated resource).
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
