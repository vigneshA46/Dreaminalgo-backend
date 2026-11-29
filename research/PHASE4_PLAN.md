# Phase 4 plan (written BEFORE running; do not edit after results are seen)

Goal: find settings of pivot_cumulative_option_buying that keep their profit when execution is not perfect.

Scenarios every candidate is run under (training days only, i.e. before 2025-11-28):
- A  nominal        : production bar path, no slippage
- B  cost           : production bar path, 0.5 point lost per fill
- C  adverse path   : worst-case path inside every 1-min bar (adverse move first), no slippage
- D  heavy cost     : production bar path, 1 point lost per fill

Ranking rule (fixed): robust score = mean(net in B, net in C).
A finalist must also have net > 0 in B and in C and profit factor >= 1.05 in B.
Finalists = top 3 by robust score. Production is always shown next to them.

Hold-out (2025-11-28 .. 2026-11-27) is opened ONCE, for the finalists + production, under A-D.
Nothing is changed after that look. If the finalists fail on the hold-out, that is the result.

Candidate families (all built on the Phase 3 findings that held up):
1. structure : production, tick-only + no candle stop ("TOCS"), 5-min candles, tick-only with candle stop
2. sizing    : TOCS with flat 2 / flat 3 lots
3. day limit : TOCS with day stop 20,000 and off
4. whipsaw   : TOCS with re-entry cooldown 5 / 10 min, max 4 / 6 entries per side per day
5. selectivity: TOCS with entry +16 / +20, stop buffer 12
6. let winners run: TOCS with a trailing exit (20/10, 30/15, 15/8 points)
7. three pre-declared combinations of the above
Not used: tighter stop / tighter entry (fragile in Phase 3), time windows, expiry skipping, target step changes (no support).
