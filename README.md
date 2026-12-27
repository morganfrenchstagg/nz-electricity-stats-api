# Running locally

Requirements

- wrangler

```
npm install
npm run dev
```

`npm run dev` (and `npm run dev -- --remote`, against the production stores) turns the edge cache off with `--var EDGE_CACHE:off`, so each request runs the code as it is now rather than getting a response cached before a change. Responses still have their `Cache-Control`, so hard-reload the browser after changing what a route returns.

Pull requests must pass the type check, oxlint, oxfmt and the tests:

```
npx tsc
npm run lint          # npm run lint:fix fixes what it can
npm run format:check  # npm run format rewrites files in place
npm test
npm run test:e2e
```

### End-to-end tests

`npm test` runs the unit tests in `src`, which call the worker's handlers in Node with in-memory stand-ins for R2, KV and the cache. `npm run test:e2e` runs the tests in `e2e` against the worker itself: wrangler's [test harness](https://developers.cloudflare.com/workers/testing/) bundles it from `wrangler.json` as it's deployed and runs it in workerd, with local R2 and KV that are emptied after each test. The tests request it over HTTP, connect to `/mcp` with the MCP SDK's client, and run its cron schedules.

The harness sends the requests the worker makes to EMI, em6, Transpower and Slack through the test process's `fetch`, where `e2e/upstreams.ts` answers them with fakes. A request no fake answers fails the test, so they never reach the real services. The worker runs on the real clock, so the fakes return the dispatch for the current interval (see `e2e/fixtures.ts`). When a test fails, the worker's logs leading up to it are printed.

## API docs

`/openapi.json` describes the `/v1` routes in OpenAPI 3.1, and `/docs` renders it with Swagger UI, whose "Try it out" requests whichever deployment (or `npm run dev`) is serving it.

The document is generated from the routes, which are [`@hono/zod-openapi`](https://github.com/honojs/middleware/tree/main/packages/zod-openapi) routes: each is declared with `createRoute`, with zod schemas for its params, query and responses (the shared ones are in `src/api/schemas.ts`), and added with `app.openapi` rather than `app.get`. The params and query are validated against the schemas, with a 400 and the schema's message when they don't match, and the compiler checks what each handler returns against its response schemas. Much of the data is read from R2, KV or JSON files without a type it can check, though, so `src/openapi.test.ts` checks the responses it can build against the document too, and fails if a route isn't in it.

## Data and licensing

The API republishes data from:

- [Electricity Market Information (EMI)](https://www.emi.ea.govt.nz): real-time dispatch, nodal prices and volumes, metered generation, load and HVDC flows, and bids and offers (`/v1/dispatch`, `/v1/offers`, and the curtailment calculated from them, `/v1/curtailment`). Dispatch before 11 September 2020 comes from metered generation and load (see below). © [Electricity Authority](https://www.ea.govt.nz/copyright-disclaimer-transparency/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Transpower open data](https://data-transpower.opendata.arcgis.com/): transmission lines (`/v1/transmission-lines`). © [Transpower New Zealand](https://www.transpower.co.nz), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Transpower's [Planned Outage Coordination Process (POCP)](https://customerportal.transpower.co.nz/pocp/outages): generation outages (`/v1/outages` and `/v1/outages/:date`).
- [em6](https://www.em6.co.nz): the HVDC's flows and transfer limits in each half hour (`hvdc` in `/v1/dispatch/:date` and `/v1/dispatch/aggregates`, see below).
- [MBIE's electricity statistics](https://www.mbie.govt.nz/building-and-energy/energy-and-natural-resources/energy-statistics-and-modelling/energy-statistics/electricity-statistics/): national generation by fuel in each quarter before October 1997 (`/v1/dispatch/aggregates/quarterly`, see below). © Ministry of Business, Innovation and Employment, licensed under [CC BY 3.0 NZ](https://creativecommons.org/licenses/by/3.0/nz/).

`GET /v1/attribution` lists these sources and the credit to give each one, and every `/v1` response links to it with a `Link: </v1/attribution>; rel="license"` header. If you re-use the data, credit its source as listed there. The sources are defined in `src/attribution.ts`.

This API isn't affiliated with or endorsed by the Electricity Authority, Transpower or any other data provider.

## A day's dispatch

`/v1/dispatch/:date` (e.g. `/v1/dispatch/2026-10-14`) has each node's generation less load and price in each 5-minute interval of an NZ day, from EMI's daily dispatch files. EMI publishes each day's file the day after, so until then it's the intervals so far from EMI's real-time dispatch, with `live: true`. The dispatch sync keeps each day's live intervals in a file of its own (`live-dispatch-YYYYMMDD` in R2), already in the shape the route returns, and deletes it once EMI's file has replaced it and been aggregated.

A live day is cached until its next interval is due. To keep today up to date, ask for the intervals `since` the latest one you have. It's a time of day, as the date is already in the path (e.g. `/v1/dispatch/2026-10-14?since=21:55:00`, or `21:55`). The sync also keeps the current day's last hour of intervals to hand (`live-dispatch-tail`), so these requests don't read the whole day. A day's `series` only ever has nodes added to the end, so the rows line up with the ones a client already has. Each new day starts its own `series`.

## Generation and load before the dispatch data

EMI's daily dispatch files start in September 2020, so the dispatch aggregates (`/v1/dispatch/aggregates`) before 11 September 2020 are filled in from EMI's metered generation ([Generation_MD](https://www.emi.ea.govt.nz/Wholesale/Datasets/Generation/Generation_MD)) and what each point of connection took from and injected into the grid ([Grid export](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/Grid_export) and [Grid import](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/Grid_import)), which go back to August 1997. For those days `/v1/dispatch/:date` also returns each unit's average generation and each point of connection's average load (MW) in each half-hour trading period, without prices (including 10 September 2020, as EMI's first daily dispatch file only starts at 9:35am that day).

### Generation

The metered data identifies generators by their point of connection and a generator code (e.g. `HLY2201 huntly_e3p`) rather than the dispatch data's unit code (`HLY2201 HLY5`), so `src/data/meteredGenerationCodes.json` lists the unit each code is attributed to, or why it's excluded. It follows these rules:

- A code is attributed to the node EMI's [dispatched generation plant register](https://www.emi.ea.govt.nz/Wholesale/Datasets/Generation/GenerationFleet/Existing) gave the unit at the time. Where that isn't a node in `generators.json` (e.g. Cobb before it moved to `STK0661`, or plant retired before 2020 like Ōtāhuhu), it's added as a decommissioned unit.
- Where the metered data combines several units (e.g. Pātea's three units, or Huntly's Rankine units before 2000), it's attributed to a unit that `combines` them, whose node is the metered code itself (e.g. `HLY2201 huntly_1_4`), as the split between them isn't known. Where EMI's unit-level generation data has the split (see below), each unit's generation comes from it instead.
- Generation that isn't in the dispatch data (e.g. Ngāwhā's OEC1-3, which aren't dispatched) is excluded, so totals don't jump where the dispatch data takes over.

Generation_MD is missing some generators for part of their history, mostly embedded ones, so codes with a `source` fill those days in from EMI's other metered data, which only has their own codes read from it:

- [Embedded generation](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/Embedded_generation), which Generation_MD takes its embedded generators from, identifies each by its point of connection and loss code (e.g. `STK0661 cobb`). It has Cobb (2015-2019), Mill Creek (from September 2015), Te Ahi O Maui (from October 2018), all of Mangahao (from October 2017, where Generation_MD only has about 0.15x of it), and Rotokawa, Kaimai, Te Rapa, Tararua, Highbank, Paerau and White Hill from April 2008, before they're in Generation_MD from 2009.
- [Grid import](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/Grid_import) has what the Kawerau mill exported to the grid at `KAW0112` (2005-2019), by its network code (`KAW0112 skog`), as its cogeneration isn't metered on its own until 2020. It's about 0.7x what the cogeneration generates, as the mill uses the rest, and nearly all of it until 2013.
- [Unit-level generation](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/Unit_level_generation_IR) has about 25 of the larger stations from 2000, with each unit on its own, by its point of connection and unit code (e.g. `HLY2201 un5`). Generation_MD meters some of their units together, so Huntly's Rankine units come from it from 2000, Stratford's units from May 2003 (it's missing much of the Taranaki Combined Cycle before then), and Te Mihi's units from when they began in 2013. It also fills in what Generation_MD leaves out of Huntly: some of the Rankine units' generation in November 2014 and April 2015, and all of Huntly in September 2020.

A unit's generation only comes from one dataset on any day, which the tests check, so it isn't counted twice.

The sync reports any Generation_MD code that isn't listed to Slack and leaves its generation out until it is. Changing how a code is attributed aggregates every month again on the next sync, and the tests check every code points to a unit in `generators.json`.

### Load

As in the dispatch data, each point of connection's load is a node of its own (e.g. `ABY0111`), for the networks and direct connections (e.g. a smelter or mill) it supplies. It's what Grid export has it take from the grid, less what Grid import has it inject, with the generation attributed to units metered behind it added back. The dispatch data has those units generating at the node rather than netted from its load, so it's added back to match (e.g. Te Uku's wind farm and Te Rapa's cogeneration, behind the Waikato network's connection at `TWH0331`). A unit is behind a point of connection's load when it's from the embedded generation data, or when its point of connection and network have load (e.g. Kinleith's cogeneration, behind the mill's own connection at `KIN0112`, or Mokai, behind the Tuaropaki network's at `WKM2201`). Generation that's excluded (e.g. Teviot, behind `CYD0331`) stays netted from the load, as it is in the dispatch data, so a point of connection's load can be below 0.

- Generators' own connections (e.g. what Benmore draws from the grid while it's idle) are left out, as the dispatch data doesn't have their station load.
- Grid import starts in October 2000, so before then a point of connection's load is only what it took from the grid, and can't be below 0.
- A few direct connections are listed twice in Grid export with the same values, under two retailers (e.g. `BDE0111` in November 2002 and `ASY0111` in November 2004), so they're only counted once.

From 11 to 30 September 2020, which both cover, the total load is within 1% of the dispatch data's each day, though a few points of connection differ by more. Halfway Bush's (`HWB0331`) is lower, as Mahinerangi and Waipori 1A are excluded from the generation (they're metered together, so can't be given a single fuel), and Glenbrook's (`GLN0332`) is higher, as its metered generation includes what's used on site.

## Generation before August 1997

EMI's metered data begins in August 1997, and the dispatch aggregates with it. To go back further, `/v1/dispatch/aggregates/quarterly` has New Zealand's generation by fuel (MWh) in every calendar quarter from January 1974 to today, from two sources:

- Up to September 1997, MBIE's net generation by fuel, from table 1 of its [electricity data tables](https://www.mbie.govt.nz/building-and-energy/energy-and-natural-resources/energy-statistics-and-modelling/energy-statistics/electricity-statistics/), which it updates with each [Energy Quarterly](https://www.mbie.govt.nz/building-and-energy/energy-and-natural-resources/energy-statistics-and-modelling/energy-publications-and-technical-papers/new-zealand-energy-quarterly). MBIE only publishes it by quarter, and EMI's data doesn't go back that far, so a quarter is the finest this gets. `src/data/mbieQuarterlyGeneration.json` has its quarters to June 2015 in MWh, copied from the September 2026 release (`electricity-quarterly-webtable-september-2026.xlsx`).
- From October 1997, the first quarter the metered data has all of, the monthly aggregates summed into quarters by each unit's fuel in `generators.json`. As in the MCP tools, a unit only counts in quarters where its net energy is above 0, so batteries charging and dispatchable loads aren't generation.

Two fuels stay MBIE's after October 1997, until the quarters below, as the metered data has none of them before then:

- `Wind` until June 2004. The wind farms before Te Āpiti (commissioned at the end of June 2004) were embedded in local networks, so MBIE's 3-62 GWh a quarter is all there is. It steps down in July 2004, when the metered data has 24 GWh to MBIE's 86 GWh, as the embedded farms carry on outside it.
- `Solar` until June 2015. MBIE's is distributed (rooftop) solar, which it estimates from the Electricity Authority's installed capacity, 0.8 GWh a quarter in 2007 rising to 6-9 GWh in 2015. From July 2015 `Solar` is only the dispatched solar farms, as it is in the other aggregates (0 until October 2023), and the map adds the solar API's estimate of distributed solar, which begins then with Himawari-8's readings.

The series steps down in October 1997. MBIE counts cogeneration and generation embedded in local networks, which the metered data mostly doesn't, so its totals run 5-8% higher. From October to December 1997 MBIE has 8,850 GWh to the aggregates' 8,108 GWh, and from October to December 2024 it has 10,517 GWh to their 9,857 GWh.

MBIE's fuels are renamed to match `generators.json`, so each series carries on across 1997:

| MBIE                                | Series     |
| ----------------------------------- | ---------- |
| Hydro, Geothermal, Wind, Gas, Solar | the same   |
| Coal                                | `Coal/Gas` |
| Oil                                 | `Diesel`   |
| Biogas, Wood, Waste Heat            | `Other`    |

`Other` is the 1-3% of MBIE's generation the dispatch data doesn't have at all, so it's 0 from October 1997. The match isn't exact for coal and gas. MBIE counts the gas Huntly's Rankine units burnt as `Gas`, where the aggregates have everything those units generate as `Coal/Gas`. So before October 1997 `Coal/Gas` is only coal, and Huntly's gas is in `Gas`. The two add up to within 1-6% of each other in the years both sources cover, but the split only matches when Huntly was mostly burning coal (5,471 GWh of MBIE's coal against 5,868 GWh of `Coal/Gas` in 2005, but 1,445 GWh against 3,187 GWh in 2000).

Each response is built from every year's monthly aggregate, so it's cached until the next day is due to be aggregated, as `/annual` is. MBIE sometimes revises old quarters (in 2021 it revised wood back to 1974, and the workbook's Revisions sheet lists the others). If a release revises anything before July 2015, copy the file again from it.

## The HVDC

Each response from `/v1/dispatch/:date` has the HVDC as `hvdc`, a timeseries with a row for each half hour: its NZ time, then the MW flowing north and south and the north and south transfer limits (em6 gives the south limit as negative). `since` doesn't filter it, as em6 publishes each half hour about half an hour after it ends, by when the dispatch is well past it.

For `/v1/dispatch/:date`, the flows come from EMI's metered [HVDC flows](https://www.emi.ea.govt.nz/Wholesale/Datasets/Metered_data/HVDC_Flows), back to August 1997 as the generation is, with each half hour at the start of its trading period. EMI has no transfer limits, so they come from em6, whose half hours have only been kept for each day since the end of October 2026, so they're null before then. EMI publishes each month about 10 days after it ends, so until then a day's flows come from em6 too.

EMI's meters have changed over the years (each pole, the link as a whole, then each converter station's AC connections), and only the end the HVDC sends from is metered the whole time. So each way's flow is what was sent into the link: at Benmore going north, and at Haywards going south. It's a few percent more than what arrives at the other end, after losses. Since Pole 3 (2013) the HVDC often runs both ways within a half hour at low power, as its flow reverses, so north and south can both be above 0.

The aggregates (`/v1/dispatch/aggregates`) have the MWh the HVDC sent north and south in each period as `hvdc`, a timeseries with `northFlow` and `southFlow` (the `nodes` filter doesn't apply to it). The days since EMI's latest month come from em6 until EMI publishes them, so a period isn't cached as complete until it has. `/v1/dispatch/aggregates` itself returns the last day EMI has published as `latestHvdcDate`, alongside the last day aggregated (`latestDate`).

## Outages

`/v1/outages` has the generation outages going on from 14 days ago to 3 days ahead, by unit, which the sync keeps from POCP every 2 minutes. `/v1/outages/:date` has the ones going on at any time in an NZ day (e.g. `/v1/outages/2024-03-10`), in the same shape, asked for from POCP when requested, as it keeps its outages for years (back to at least 2012). Each outage is mapped to the units in service as that day ends, so a unit that's since moved node (e.g. Pātea) is at the node it was at then.

POCP revises an outage for a few days after it ends (e.g. to when it was completed), so a day is cached for an hour until it's 14 days old, and for a week after that.

## Offers

`/v1/offers/:date` (or `latest`) has each unit's energy offers in each trading period as `data`, a list of tranches with the MW offered in each and its price. Only tranches offering more than 0 MW are included.

Intermittent units (wind, some solar) also give a forecast of generation potential (FOGP) with their offers, which is in `fogp` as the MW forecast by trading period and unit. Only units that give one are included, and a unit's forecast is there even when nothing is offered. A unit's tranches can add up to more than its forecast, as each is what was offered in it. Before 2025 a unit's tranches were often from different submissions, each with the forecast from then, so it's the forecast from the unit's latest submission.

EMI's offers have FOGP from 24 October 2019, so `fogp` is empty before then. The days synced before late October 2026 didn't keep it, so they're being backfilled from EMI's offers files, oldest first, and `fogp` is empty for the ones that haven't been yet.

## Curtailment

`/v1/curtailment/:date` (or `latest`) has how much more each wind and solar unit could have generated than it was dispatched to in each 5-minute interval of an NZ day (MW), and over the day (MWh) by why. `/v1/curtailment?from=&to=&resolution=daily|monthly` has each unit's MWh in each day or month of a range, from the monthly files the sync keeps alongside the days.

What a unit could have generated is what the market system itself took it to be, up to what it offered. EMI publishes a case file for each time RTD was run (`DispatchAndPricing/CaseFiles/RTD`), with each intermittent unit's `IGPOTENTIALMW`: its SCADA output, or while it's curtailed its own forecast of generation potential (FOGP, see above). A unit is curtailed when it's dispatched under that, for one of these reasons:

- **price**: its offers are why. It's dispatched to at least the MW it offered under the nodal price, so it's held at its cheaper tranches (e.g. Kaiwera Downs offers 21 MW at $0-0.01 and the rest at a few dollars, so it sits at 21 MW while the Southland price is under that) or partly dispatched in the tranche setting the price
- **release**: the price has gone back over its offers, and it's being stepped back up to what it can generate. The market system dispatches it 15 MW over what it's generating each interval rather than letting it straight there
- **other**: it's held under what it could generate without its offers being why, e.g. by a constraint, or because it sets the risk that reserves are bought for (Turitea often does)

It's still a forecast: tested on intervals that weren't curtailed, it's about 15% out in any one interval, but only about 2% high overall, so it's much closer over a day or more.

The potentials sync reads each day's case files once its dispatch is synced, latest day first, and saves what they give each unit (`potential-YYYYMMDD` in R2). A day has ~290 case files of ~260KB, so it only downloads the last 80KB of each, which has the file it needs. The curtailment sync then calculates the day again. Until then, and for any interval without a case file, curtailment is estimated: a unit's FOGP is what it could have generated, and it's curtailed when it's dispatched under what it offered and

- its offers are why, as above
- it's dispatched over what it's generating (release)
- it's dispatched under what it's generating, or at about what it's generating straight after being curtailed, as a unit that's held follows its dispatch (other)

Otherwise it's taken to be generating what it can, even when that's under its forecast (wind persistence: RTD dispatches an intermittent unit to exactly what it's generating when it isn't curtailed, or for some, e.g. Turitea, often to exactly 2 MW over it). Over 14 days through 2026 the estimate was 6% over what the case files give.

A unit left out of an interval was at 0 MW, as EMI's files leave out units at 0 MW initial and dispatched, and is priced at its point of connection. EMI's files also leave out a few intervals a day, as RTD isn't always run every 5 minutes, so in the MWh each interval's curtailment lasts until the next interval the day has (up to an hour).

This needs what each unit was dispatched to, not just its initial MW (`g`), so the daily files keep it as `d` where the two differ. Files stored before that are downloaded again, back to 1 August 2023 (when Kaiwera Downs was commissioned), and each day's curtailment is calculated once its file has been and its offers have been synced, so it starts from then.

## MCP server

`/mcp` is an [MCP](https://modelcontextprotocol.io) server, so an agent can answer questions about the market (e.g. "what share of generation was renewable each year since 2000?" or "when did prices spike yesterday?") from the API. To add it to Claude Code:

```
claude mcp add --transport http nz-electricity https://api.electricitymap.frenchsta.gg/mcp
```

or in Claude.ai as a custom connector with the same URL. It has no authentication, as the API it reads from doesn't.

Its tools request the `/v1` routes from the worker itself, rather than over the network, and return what they need summed up rather than the API's per-node timeseries (a day's dispatch is about 1MB), so an agent can answer in a call or two:

- `get_energy`: GWh generated, taken from the grid or sent over the HVDC by year, month, ISO week or day, grouped by fuel, island, operator, station and so on, with the renewable share (from `/v1/dispatch/aggregates`)
- `get_day_profile`: a day's MW through the day, with each group's peak, and optionally the HVDC and prices (from `/v1/dispatch/:date`, which has the live dispatch so far for the days EMI hasn't published)
- `get_prices`: prices at up to 10 nodes over up to 31 days, with each node's mean, percentiles and highest and lowest prices
- `get_current_state`: the latest interval's generation against the capacity in service and out for outages, demand, the HVDC and prices
- `search_generators` and `get_generating_capacity`: stations and units, and the capacity in service on a date (from `generators.json`)
- `get_outages` and `get_offers`: generation outages, and the offer stack as a supply curve
- `get_curtailment`: wind and solar curtailment by station, operator and so on, by cause, and by day or month (from `/v1/curtailment`)

A unit's node is generation while it's above 0, and demand while it's below (e.g. a battery charging, or the dispatchable loads at Kawerau until 2021), along with what's taken at grid exit points, so generation less demand is the grid's losses (about 3-5%). EMI's daily dispatch files leave out nodes with no generation or load, which includes the 220kV reference nodes, so prices for a node a day doesn't have are from the nearest one at its substation (e.g. `OTA0221` for `OTA2201`), and each result says which.

It's stateless (each request gets a server of its own), and uses `@cfworker/json-schema` rather than the SDK's default validator, ajv, as Workers don't allow the code it generates. The server's instructions (in `src/mcp/mcpServer.ts`) tell an agent what the data covers and to credit its sources.
