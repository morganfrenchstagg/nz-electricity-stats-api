# NZ Electricity Stats

An API that republishes New Zealand's electricity market data (dispatch, prices, metered generation, offers, outages
and the HVDC) for maps, charts and agents.

## Language

### Dispatch days

**Dispatch day**:
An NZ day's generation, load and price at each node, from whichever source has it for that day.
_Avoid_: historical dispatch, published day, daily dispatch, timeseries (for a day)

**EMI daily file**:
EMI's published dispatch for one NZ day, by interval, available from the day after. The source of a dispatch day from
11 September 2020.
_Avoid_: daily dispatch file, published day

**Metered day**:
A day's metered generation and load by trading period, without prices. The source of a dispatch day before
11 September 2020, back to August 1997.
_Avoid_: metered generation file

**Live day**:
The real-time dispatch's intervals so far on a day EMI hasn't published yet: today, and yesterday until EMI does.
_Avoid_: RTD day, live dispatch (for a day)

**Live tail**:
The latest hour of today's live day.

**Interval**:
A 5-minute period of the dispatch.

**Trading period**:
A half-hour period of the market, which metered data is measured over.

### Day states

**Published**:
A day whose EMI daily file has been stored.

**Synced through**:
The latest day up to which every EMI daily file is final, so nothing reads a file that is about to be replaced.

**Aggregated through**:
The latest day up to which the dispatch aggregates include every day.

**Dispatched through**:
The latest day up to which every EMI daily file has what each unit was dispatched to, as well as its initial MW.

### Curtailment

**Curtailment**:
How much more an intermittent unit (wind, some solar) could have generated in an interval than it was dispatched to.
_Avoid_: spill (that's water a hydro station lets past its turbines), constrained off

**Generation potential**:
What an intermittent unit could have generated: its own forecast of generation potential (FOGP) for the trading period,
up to what it offered. It's what the market system takes it to be while the unit is curtailed.
_Avoid_: available capacity

**Curtailment cause**:
Why a unit was curtailed: _price_ (held at the offers it priced under the nodal price), _release_ (being stepped back
up 15MW an interval once the price is over its offers again) or _other_ (dispatched under what it was generating for
some other reason, e.g. a constraint).

**Curtailed through**:
The latest day up to which every day that has its dispatch and offers has had its curtailment calculated.
