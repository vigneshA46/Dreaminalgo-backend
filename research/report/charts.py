"""Charts for the pivot_cumulative_option_buying report. Reads research/out/*.json + research/cache; writes research/report/charts/*.png"""
import gzip, json, os, glob
from collections import defaultdict
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.dates as mdates
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, "out")
CACHE = os.path.join(ROOT, "cache")
CH = os.path.join(HERE, "charts")
os.makedirs(CH, exist_ok=True)

BLUE, ORANGE, AQUA, YELLOW, MAGENTA, GREEN, VIOLET, RED = "#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"
INK, INK2, MUTED, GRID, SURF = "#0b0b0b", "#52514e", "#8a8984", "#e6e5e1", "#ffffff"
HOLD = "2025-11-28"

plt.rcParams.update({
    "font.family": "DejaVu Sans", "font.size": 8.5, "axes.edgecolor": GRID, "axes.labelcolor": INK2, "text.color": INK,
    "xtick.color": INK2, "ytick.color": INK2, "axes.spines.top": False, "axes.spines.right": False, "axes.grid": True,
    "grid.color": GRID, "grid.linewidth": 0.6, "axes.axisbelow": True, "figure.facecolor": SURF, "axes.facecolor": SURF,
    "axes.titlesize": 9.5, "axes.titleweight": "bold", "axes.titlelocation": "left", "legend.frameon": False,
})

def lk(x, signed=True):
    """rupees -> compact lakh / thousand text"""
    s = "-" if x < 0 else ("+" if signed and x > 0 else "")
    a = abs(x)
    if a >= 100000: return f"{s}₹{a/100000:.1f}L" if a < 1e7 else f"{s}₹{a/1e5:.0f}L"
    if a >= 1000: return f"{s}₹{a/1000:.0f}k"
    return f"{s}₹{a:.0f}"

rl = lambda v: f"{'-' if v < 0 else ''}₹{abs(v):.1f}L"
rl2 = lambda v: f"{'-' if v < 0 else ''}₹{abs(v):.2f}L"
NICE = {"production": "Production", "TOCS": "Tick-only, no candle stop", "TOCS flat3": "Tick-only, flat 3 lots", "TOCS flat2": "Tick-only, flat 2 lots",
        "COMBO2 TOCS flat3 cd5": "Tick-only, flat 3 lots, 5-min cooldown", "COMBO1 TOCS cd5 daySL20k": "Tick-only, 5-min cooldown, day stop 20k",
        "TOCS day SL off": "Tick-only, no day stop", "TOCS cooldown 5": "Tick-only, 5-min cooldown", "COMBO3 TOCS trail20/10 cd5": "Tick-only, trailing exit, cooldown",
        "TOCS day SL 20k": "Tick-only, day stop 20k", "tf5": "5-min candles"}
nice = lambda n: NICE.get(n, n)

def lk1(v):
    a = abs(v); s_ = "-" if v < 0 else ""
    return f"{s_}₹{a:.0f}" if a < 1000 else f"{s_}₹{a/1000:.1f}k"

def save(fig, name):
    p = os.path.join(CH, name + ".png")
    fig.savefig(p, dpi=200, bbox_inches="tight", facecolor=SURF)
    plt.close(fig)
    return p

def posneg(vals): return [BLUE if v >= 0 else ORANGE for v in vals]

def bars(ax, labels, vals, fmt=lk, horizontal=False, colors=None, pad=0.012):
    colors = colors or posneg(vals)
    if horizontal:
        b = ax.barh(labels, vals, color=colors, height=0.62)
        m = max(abs(v) for v in vals) or 1
        for r, v in zip(b, vals):
            ax.text(v + (m * pad if v >= 0 else -m * pad), r.get_y() + r.get_height() / 2, fmt(v), va="center", ha="left" if v >= 0 else "right", fontsize=8, color=INK)
        ax.invert_yaxis()
    else:
        b = ax.bar(labels, vals, color=colors, width=0.62)
        m = max(abs(v) for v in vals) or 1
        for r, v in zip(b, vals):
            ax.text(r.get_x() + r.get_width() / 2, v + (m * pad if v >= 0 else -m * pad), fmt(v), ha="center", va="bottom" if v >= 0 else "top", fontsize=8, color=INK)
    ax.axhline(0, color=INK2, lw=0.8) if not horizontal else ax.axvline(0, color=INK2, lw=0.8)
    return b

def load(name): return json.load(open(os.path.join(OUT, name)))
def sweep(exp):
    j = load(f"sweep_{exp}.json")
    return j, {r["label"]: r for r in j["results"]}

def minutes(hhmm): h, m = hhmm.split(":"); return int(h) * 60 + int(m)

def load_day_raw(date, code=1):
    with gzip.open(os.path.join(CACHE, f"opt_{date}_c{code}.json.gz"), "rt") as f:
        return json.load(f)

# ---------------------------------------------------------------- data
base = load("baseline_2024-07-04_2026-11-27_tf1_clean.json")
days = [d for d in base["days"] if d["status"] == "ok"]
dates = [d["date"] for d in days]
pnl = np.array([d["dayPnl"] for d in days])
cum = np.cumsum(pnl)
S = base["summary"]
T = json.load(open(os.path.join(OUT, "diagnosis_trades.json")))
facts = {"days": len(days), "net": S["netPnl"], "dd": S["maxDrawdown"], "pf": S["profitFactor"], "win": S["winRatePct"], "trades": S["totalTrades"],
         "slDays": S["mtmStopDays"], "from": dates[0], "to": dates[-1], "green": round(100 * S["winDays"] / len(days))}
dt = [datetime.strptime(d, "%Y-%m-%d") for d in dates]
hold_i = next(i for i, d in enumerate(dates) if d >= HOLD)
paths = {}

# ---------------------------------------------------------------- 1 equity + drawdown
fig, (a1, a2) = plt.subplots(2, 1, figsize=(6.9, 4.2), sharex=True, gridspec_kw={"height_ratios": [3, 1.3], "hspace": 0.08})
a1.plot(dt, cum / 1e5, color=BLUE, lw=1.6)
a1.axvspan(dt[hold_i], dt[-1], color="#f1f0ec", zorder=0)
a1.text(dt[hold_i], cum.max() / 1e5 * 0.08, "  last 12 months", color=INK2, fontsize=8)
a1.set_ylabel("Cumulative P&L (₹ lakh)")
a1.set_title("Production setup, nominal fills")
peak = np.maximum.accumulate(cum); dd = cum - peak
a2.fill_between(dt, dd / 1e5, 0, color=ORANGE, alpha=0.85, lw=0)
a2.axvspan(dt[hold_i], dt[-1], color="#f1f0ec", zorder=0)
a2.set_ylabel("Drawdown (₹L)")
a2.xaxis.set_major_formatter(mdates.DateFormatter("%b %y"))
i = int(np.argmin(dd)); a2.annotate(lk(dd[i]), (dt[i], dd[i] / 1e5), xytext=(8, -2), textcoords="offset points", fontsize=8, color=INK)
paths["equity"] = save(fig, "01_equity")

# ---------------------------------------------------------------- 2 monthly
mon = defaultdict(float)
for d, p in zip(dates, pnl): mon[d[:7]] += p
ml = list(mon); mv = [mon[k] for k in ml]
fig, ax = plt.subplots(figsize=(6.9, 2.5))
ax.bar(range(len(ml)), [v / 1e5 for v in mv], color=posneg(mv), width=0.7)
ax.set_xticks(range(len(ml))); ax.set_xticklabels([datetime.strptime(k, "%Y-%m").strftime("%b\n%y") if (i % 2 == 0) else "" for i, k in enumerate(ml)], fontsize=7.5)
ax.set_ylabel("₹ lakh"); ax.set_title("Net P&L by month"); ax.axhline(0, color=INK2, lw=0.8)
ax.axvline(ml.index(HOLD[:7]) - 0.5 + (0 if True else 0), color=INK2, lw=0.8, ls=":")
ax.text(ml.index(HOLD[:7]) - 0.4, ax.get_ylim()[1] * 0.9, "last 12 months →", fontsize=7.5, color=INK2)
paths["monthly"] = save(fig, "02_monthly")
facts["negMonths"] = sum(v < 0 for v in mv); facts["months"] = len(mv)

# ---------------------------------------------------------------- 3 phantom bar
raw = load_day_raw("2025-08-08")
bars_ = raw["CE"]["24350"]
ks = sorted(k for k in bars_ if "13:20" <= k <= "13:36")
x = [minutes(k) for k in ks]; cl = [bars_[k][3] for k in ks]; vol = [bars_[k][4] for k in ks]
fig, (a1, a2) = plt.subplots(2, 1, figsize=(6.9, 2.9), sharex=True, gridspec_kw={"height_ratios": [3, 1], "hspace": 0.1})
a1.plot(x, cl, color=BLUE, lw=1.4, marker="o", ms=3)
j = ks.index("13:29"); a1.scatter([x[j]], [cl[j]], s=80, facecolors="none", edgecolors=ORANGE, lw=2, zorder=5)
a1.annotate("13:29 bar: O=H=L=C=223.25, volume 0\n(no trade; price far from the market)", (x[j], cl[j]), xytext=(-175, -8), textcoords="offset points", fontsize=8, color=INK, arrowprops=dict(arrowstyle="-", color=ORANGE))
a1.set_ylabel("Option price"); a1.set_title("A fake price print in the Dhan data (NIFTY 24350 CE, 8 Aug 2025)")
a2.bar(x, [v / 1e3 for v in vol], color=[ORANGE if v == 0 else BLUE for v in vol], width=0.7); a2.set_ylabel("Volume (k)")
a2.set_xticks(x[::2]); a2.set_xticklabels(ks[::2], fontsize=7.5)
paths["phantom"] = save(fig, "03_phantom")

# ---------------------------------------------------------------- 4 real trade example
def example():
    best = None
    for d in days:
        if not d["date"].startswith("2025"): continue
        for side, key in (("PE", "pe"), ("CE", "ce")):
            leg = d[key]
            if not leg["strikes"] or not leg["firstPivots"]: continue
            st = leg["strikes"][0]
            tr = [t for t in d["trades"] if t["side"] == side and t["strike"] == st]
            tg = [t for t in tr if t["exitType"] == "TARGET" and minutes(t["exitTime"]) - minutes(t["entryTime"]) >= 12]
            sl = [t for t in tr if t["exitType"] == "SL"]
            if tg and sl and 3 <= len(tr) <= 6:
                score = abs(tg[0]["pnl"])
                if best is None or score > best[0]: best = (score, d, side, key, st, tr)
    return best
_, ed, eside, ekey, est, etr = example()
bars_ = load_day_raw(ed["date"])[eside][str(est)]
bk = sorted(k for k in bars_ if "09:15" <= k <= "15:14" and bars_[k][4] > 0)
xs = [minutes(k) for k in bk]; ys = [bars_[k][3] for k in bk]
lv = ed[ekey]["firstPivots"]
t0 = min(minutes(t["entryTime"]) for t in etr) - 25; t1 = max(minutes(t["exitTime"]) for t in etr) + 30
sel = [(x, y) for x, y in zip(xs, ys) if t0 <= x <= t1]
fig, ax = plt.subplots(figsize=(6.9, 3.4))
ax.plot([x for x, _ in sel], [y for _, y in sel], color=INK2, lw=1.0)
yv = [y for _, y in sel] + [t["entryPrice"] for t in etr] + [t["exitPrice"] for t in etr]
lo, hi = min(yv) - 6, max(yv) + 6
for name, v in lv.items():
    if lo <= v <= hi:
        ax.axhline(v, color=MUTED, lw=0.7, ls="--"); ax.text(t1 + 1, v, f" {name} {v:.0f}", ha="left", va="center", fontsize=7.5, color=INK2)
for k, t in enumerate(etr):
    c = BLUE if t["pnl"] > 0 else ORANGE
    ax.plot([minutes(t["entryTime"]), minutes(t["exitTime"])], [t["entryPrice"], t["exitPrice"]], color=c, lw=2.2, zorder=4)
    ax.scatter(minutes(t["entryTime"]), t["entryPrice"], marker="^", s=55, color=BLUE, zorder=5)
    ax.scatter(minutes(t["exitTime"]), t["exitPrice"], marker="v", s=55, color=c, zorder=5)
    up = t["pnl"] > 0
    off = (6, 10) if up else ((8, -24) if k % 2 == 0 else (8, 14))
    ax.annotate(f"{'target' if t['exitType']=='TARGET' else 'stop'} {lk(t['pnl'])} · {t['lot']} lots", (minutes(t["exitTime"]), t["exitPrice"]),
                xytext=off, textcoords="offset points", fontsize=7.5, color=INK)
ax.set_ylim(lo, hi); ax.set_xlim(t0, t1 + 14)
tk = list(range((t0 // 15 + 1) * 15, t1, 15))
ax.set_xticks(tk); ax.set_xticklabels([f"{m // 60:02d}:{m % 60:02d}" for m in tk]); ax.grid(axis="x", alpha=0)
ax.set_title(f"A real sequence: NIFTY {est} {eside}, {datetime.strptime(ed['date'], '%Y-%m-%d').strftime('%d %b %Y')}  (▲ entry  ▼ exit)")
ax.set_ylabel("Option price")
paths["example"] = save(fig, "04_example")

# ---------------------------------------------------------------- 5 entry type, hold, lots, time
def grp(key, order=None):
    g = defaultdict(lambda: [0, 0, 0.0, 0.0, 0.0])
    for t in T:
        k = key(t); r = g[k]; r[0] += 1; r[1] += t["pnl"] > 0; r[2] += t["pnl"]
        if t["pnl"] > 0: r[3] += t["pnl"]
        else: r[4] -= t["pnl"]
    ks = order or sorted(g)
    return ks, {k: dict(n=g[k][0], win=100 * g[k][1] / max(g[k][0], 1), net=g[k][2], pf=(g[k][3] / g[k][4] if g[k][4] else 0)) for k in ks}

ks, g = grp(lambda t: t["kind"], ["candle close", "tick +12"])
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.3), gridspec_kw={"width_ratios": [1.2, 1]})
bars(a1, ["Candle-close\nentry", "Tick entry\n(pivot + 12)"], [g[k]["net"] / 1e5 for k in ks], fmt=rl)
a1.set_title("Net P&L by entry type"); a1.set_ylabel("₹ lakh")
a2.axis("off")
for i, k in enumerate(ks):
    y = 0.78 - i * 0.5
    a2.text(0, y, ["Candle-close", "Tick entry"][i], fontsize=9, fontweight="bold", transform=a2.transAxes)
    a2.text(0, y - 0.14, f"{g[k]['n']:,} trades  ·  win {g[k]['win']:.0f}%\nper trade ₹{g[k]['net']/g[k]['n']:.0f}  ·  PF {g[k]['pf']:.2f}", fontsize=8.5, color=INK2, transform=a2.transAxes, va="top")
paths["entry"] = save(fig, "05_entry")
facts["tickShare"] = round(100 * g["tick +12"]["n"] / len(T)); facts["tickNet"] = g["tick +12"]["net"]; facts["candleNet"] = g["candle close"]["net"]

def hb(t):
    h = t["hold"]; return "0-2 min" if h <= 2 else "3-5 min" if h <= 5 else "6-15 min" if h <= 15 else "16-60 min" if h <= 60 else "60+ min"
hord = ["0-2 min", "3-5 min", "6-15 min", "16-60 min", "60+ min"]
ks, g = grp(hb, hord)
fig, ax = plt.subplots(figsize=(6.9, 2.7))
bars(ax, [f"{k}\n{g[k]['n']:,} trades\nwin {g[k]['win']:.0f}%" for k in ks], [g[k]["net"] / 1e5 for k in ks], fmt=rl)
ax.set_title("Net P&L by how long the trade lasted"); ax.set_ylabel("₹ lakh")
paths["hold"] = save(fig, "06_hold")
facts["fast"] = sum(g[k]["n"] for k in hord[:2]); facts["fastShare"] = round(100 * facts["fast"] / len(T)); facts["fastNet"] = sum(g[k]["net"] for k in hord[:2])

ks, g = grp(lambda t: t["lot"], [2, 3, 4, 5, 6, 7])
fig, ax = plt.subplots(figsize=(6.9, 2.4))
bars(ax, [f"{k} lots\n{g[k]['n']:,} trades" for k in ks], [g[k]["net"] / 1e5 for k in ks], fmt=rl)
ax.set_title("Net P&L by lot size at entry"); ax.set_ylabel("₹ lakh")
paths["lots"] = save(fig, "07_lots")

def half(t):
    h, m = t["entryTime"].split(":"); return f"{h}:{'00' if int(m) < 30 else '30'}"
ks, g = grp(half)
fig, ax = plt.subplots(figsize=(6.9, 2.5))
bars(ax, ks, [g[k]["net"] / 1e5 for k in ks], fmt=lambda v: f"{v:.1f}")
ax.set_title("Net P&L by entry time (30-minute slots, ₹ lakh)"); ax.set_ylabel("₹ lakh"); ax.tick_params(axis="x", labelsize=7.5)
paths["tod"] = save(fig, "08_tod")

# ---------------------------------------------------------------- 6 market conditions
rng, eff, mv_ = [], [], []
for d in days:
    try: sp = load_day_raw(d["date"])["spot"]
    except Exception: rng.append(None); eff.append(None); continue
    ks_ = sorted(k for k in sp if "09:15" <= k <= "15:29"); v = [sp[k] for k in ks_]
    hi_, lo_ = max(v), min(v); rng.append(100 * (hi_ - lo_) / v[0]); eff.append(abs(v[-1] - v[0]) / max(hi_ - lo_, 1e-9))
def quint(vals):
    idx = [i for i, v in enumerate(vals) if v is not None]; order = sorted(idx, key=lambda i: vals[i]); n = len(order)
    return [[pnl[i] for i in order[int(q * n / 5):int((q + 1) * n / 5)]] for q in range(5)], [(vals[order[int(q * n / 5)]], vals[order[min(int((q + 1) * n / 5), n - 1)]]) for q in range(5)]
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.6))
for ax, vals, ttl, fm in ((a1, rng, "By day range (volatility)", lambda a, b: f"{a:.1f}-{b:.1f}%"), (a2, eff, "By trendiness (0 = chop, 1 = straight)", lambda a, b: f"{a:.1f}-{b:.1f}")):
    q, ed_ = quint(vals); av = [np.mean(x) for x in q]
    bars(ax, [f"Q{i+1}" for i in range(5)], av, fmt=lk1)
    ax.set_yticks(ax.get_yticks()); ax.set_yticklabels([lk1(t) for t in ax.get_yticks()])
    ax.set_title(ttl, fontsize=8.5)
    if ax is a1: ax.set_ylabel("Avg P&L per day")
    for i, (lo_, hi_) in enumerate(ed_): ax.text(i, -0.04, fm(lo_, hi_), ha="center", va="top", fontsize=6.5, color=INK2, transform=ax.get_xaxis_transform())
    ax.tick_params(axis="x", pad=14)
paths["regime"] = save(fig, "09_regime")
q, _ = quint(rng); facts["calmAvg"] = float(np.mean(q[0])); facts["volAvg"] = float(np.mean(q[4])); facts["calmNet"] = float(np.sum(q[0])); facts["volNet"] = float(np.sum(q[4]))

# ---------------------------------------------------------------- 7 concentration + day stop days
srt = np.sort(pnl)[::-1]; tot = pnl.sum()
labs = ["All days", "Without\nbest 5", "Without\nbest 10", "Without\nbest 20"]
vals = [tot, tot - srt[:5].sum(), tot - srt[:10].sum(), tot - srt[:20].sum()]
sl_days = [d for d in days if d["closeReason"].startswith("MTM -")]; oth = [d for d in days if not d["closeReason"].startswith("MTM -")]
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.6))
bars(a1, labs, [v / 1e5 for v in vals], fmt=rl, colors=[BLUE] * 4); a1.set_title("A few days carry the result"); a1.set_ylabel("₹ lakh"); a1.tick_params(axis="x", labelsize=7.5)
bars(a2, [f"Other days\n({len(oth)})", f"Day-stop days\n({len(sl_days)})"], [sum(d["dayPnl"] for d in oth) / 1e5, sum(d["dayPnl"] for d in sl_days) / 1e5], fmt=lambda v: f"{v:+.1f}L")
a2.set_title("Days that hit the −₹13,000 stop"); a2.tick_params(axis="x", labelsize=7.5)
paths["conc"] = save(fig, "10_conc")
facts["best20"] = float(srt[:20].sum()); facts["best20pct"] = round(100 * srt[:20].sum() / tot); facts["slDaysNet"] = sum(d["dayPnl"] for d in sl_days); facts["othNet"] = sum(d["dayPnl"] for d in oth); facts["slDayN"] = len(sl_days)
facts["expiryNet"] = sum(d["dayPnl"] for d in days if d["expiryDay"]); facts["expiryN"] = sum(1 for d in days if d["expiryDay"])

# ---------------------------------------------------------------- 8 whipsaw / mfe
SLt = [t for t in T if t["exitType"] == "SL"]
shares = [100 * np.mean([t["mfe"] >= x for t in SLt]) for x in (10, 20, 30)]
after20 = 100 * np.mean([t["after"] >= 20 for t in SLt])
fig, ax = plt.subplots(figsize=(6.9, 2.2))
labs = ["Reached +10 pts\nbefore the stop", "Reached +20 pts\nbefore the stop", "Reached +30 pts\nbefore the stop", "Rose 20+ pts after\nthe stop (hindsight)"]
bars(ax, labs, shares + [after20], fmt=lambda v: f"{v:.0f}%", colors=[BLUE, BLUE, BLUE, MUTED])
ax.set_ylabel("% of stop-loss trades"); ax.set_title(f"What stop-loss trades did ({len(SLt):,} trades)"); ax.tick_params(axis="x", labelsize=7.5)
paths["whip"] = save(fig, "11_whip")
facts["mfe10"], facts["after20"] = shares[0], after20

# ---------------------------------------------------------------- 9 sweeps (training period)
j, tf = sweep("tf_limits")
def tr(m, lab, k="net"): return m[lab]["train"][k]
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.6))
ls = ["Off", "₹15k", "₹10k", "₹5k"]; names = ["tf1 SL13000 Toff", "tf1 SL13000 T15000", "tf1 SL13000 T10000", "tf1 SL13000 T5000"]
bars(a1, ls, [tr(tf, n) / 1e5 for n in names], fmt=rl, colors=[BLUE, ORANGE, ORANGE, ORANGE]); a1.set_title("Day profit target"); a1.set_ylabel("₹ lakh (train)")
names = ["tf1 SLoff Toff", "tf1 SL20000 Toff", "tf1 SL13000 Toff", "tf1 SL8000 Toff"]; ls = ["No stop", "₹20k", "₹13k", "₹8k"]
bars(a2, [f"{l}\nworst day\n{lk(tr(tf, n, 'worst'), False)}" for l, n in zip(ls, names)], [tr(tf, n) / 1e5 for n in names], fmt=rl, colors=[BLUE] * 4)
a2.set_title("Day stop loss")
paths["s_target"] = save(fig, "12a_daylimits"); paths["s_sl"] = paths["s_target"]
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.4))
names = [f"tf{t} SL13000 Toff" for t in (1, 3, 5, 15)]; ls = ["1 min", "3 min", "5 min", "15 min"]
bars(a1, ls, [tr(tf, n) / 1e5 for n in names], fmt=rl, colors=[ORANGE, BLUE, BLUE, BLUE]); a1.set_title("Net P&L by candle size"); a1.set_ylabel("₹ lakh (train)")
bars(a2, ls, [tr(tf, n, "maxDD") / 1e5 for n in names], fmt=rl2, colors=[ORANGE, BLUE, BLUE, BLUE]); a2.set_title("Worst drawdown")
paths["s_tf"] = save(fig, "12c_tf")
j, ld = sweep("ladder")
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.4))
names = ["base2 step2 max15", "base3 flat", "base2 flat", "base1 flat"]; ls = ["Ladder\n(production)", "Flat\n3 lots", "Flat\n2 lots", "Flat\n1 lot"]
bars(a1, ls, [tr(ld, n) / 1e5 for n in names], fmt=rl, colors=[ORANGE, BLUE, BLUE, BLUE]); a1.set_title("Net P&L"); a1.set_ylabel("₹ lakh (train)")
bars(a2, ls, [tr(ld, n, "pf") for n in names], fmt=lambda v: f"{v:.2f}", colors=[ORANGE, BLUE, BLUE, BLUE]); a2.set_title("Profit factor (quality)"); a2.set_ylim(1.0, 1.25)
a2.axhline(1.0, color=INK2, lw=0.8)
paths["s_ladder"] = save(fig, "12d_ladder")
j, en = sweep("entries")
fig, (a1, a2) = plt.subplots(1, 2, figsize=(6.9, 2.5))
sb = [0, 4, 8, 12, 16, 20]; names = ["tick SL -0", "tick SL -4", "both entries (production)", "tick SL -12", "tick SL -16", "tick SL -20"]
a1.plot(sb, [tr(en, n) / 1e5 for n in names], color=BLUE, marker="o", lw=1.6); a1.set_xlabel("Stop buffer below pivot (points)"); a1.set_ylabel("₹ lakh (train)"); a1.set_title("Tighter stop = more profit (nominal)")
a1.invert_xaxis() if False else None
labs = ["Candle\nonly", "Both\n(production)", "Tick\nonly", "Tick only,\nno candle stop"]; names = ["candle only", "both entries (production)", "tick only", "tick only + no candle SL"]
bars(a2, labs, [tr(en, n) / 1e5 for n in names], fmt=rl, colors=[ORANGE, MUTED, BLUE, BLUE]); a2.set_title("Which entries"); a2.tick_params(axis="x", labelsize=7)
paths["s_entries"] = save(fig, "12e_entries")

# no-gain table data
j, tw = sweep("timewin"); j, st = sweep("strike"); j, tg = sweep("target")
facts["noGain"] = [
    ("Start entries at 09:30", tr(tw, "start 09:30"), tr(tw, "production 09:17-15:14")),
    ("Stop entries at 14:30", tr(tw, "end 14:30"), tr(tw, "production 09:17-15:14")),
    ("Trade a ₹260 option", tr(st, "strike ~Rs260"), tr(st, "strike ~Rs180")),
    ("Trade a ₹130 option", tr(st, "strike ~Rs130"), tr(st, "strike ~Rs180")),
    ("Bigger side target (75 pts)", tr(tg, "first75 step75"), tr(tg, "first50 step50")),
    ("Smaller side target (25 pts)", tr(tg, "first25 step25"), tr(tg, "first50 step50")),
    ("Skip expiry days", tr(tf, "tf1 SL13000 Toff", "netNoExpiry"), tr(tf, "tf1 SL13000 Toff")),
]

# ---------------------------------------------------------------- 10 stress tests
jr, rb = sweep("robust")
fig, ax = plt.subplots(figsize=(6.9, 2.9))
sets = [("production", "Production"), ("tick SL -0", "Stop at pivot"), ("tick +6", "Entry +6"), ("tick SL-0 +6", "Both tighter"), ("tf5", "5-min candles"), ("tick only no cSL", "Tick-only,\nno candle stop")]
scs = [("prod slip0", "Nominal", BLUE), ("pess slip0", "Worst-case path in bar", YELLOW), ("prod slip0.5", "0.5 pt lost per fill", ORANGE)]
w = 0.26
for k, (sc, lab, col) in enumerate(scs):
    v = [rb[f"{n} | {sc}"]["train"]["net"] / 1e5 for n, _ in sets]
    ax.bar(np.arange(len(sets)) + (k - 1) * w, v, w * 0.92, color=col, label=lab)
ax.axhline(0, color=INK2, lw=0.8); ax.set_xticks(range(len(sets))); ax.set_xticklabels([l for _, l in sets], fontsize=7.5)
ax.set_ylabel("₹ lakh (train)"); ax.set_title("Same settings, three ways of simulating the fills"); ax.legend(fontsize=7.5, ncol=3, loc="upper center", bbox_to_anchor=(0.5, -0.16))
paths["stress"] = save(fig, "13_stress")

jp, p4 = sweep("phase4")
def pm(name, sc, per="train", k="net"): return p4[f"{name} || {sc}"][per][k]
fig, axs = plt.subplots(1, 2, figsize=(6.9, 2.7), sharey=True)
cfgs = [("production", "Production", ORANGE), ("TOCS", "Tick-only,\nno candle stop", BLUE), ("TOCS flat3", "…+ flat 3 lots", AQUA), ("tf5", "5-min candles", VIOLET)]
for ax, per, ttl in ((axs[0], "train", "Training period"), (axs[1], "holdout", "Last 12 months (unseen)")):
    for n, lab, col in cfgs:
        ax.plot([0, 0.5, 1], [pm(n, sc, per) / 1e5 for sc in ("A", "B", "D")], marker="o", color=col, lw=1.6, label=lab.replace("\n", " "))
    ax.axhline(0, color=INK2, lw=0.8); ax.set_xticks([0, 0.5, 1]); ax.set_xlabel("Points lost per fill (slippage)"); ax.set_title(ttl)
axs[0].set_ylabel("Net P&L (₹ lakh)"); h_, l_ = axs[0].get_legend_handles_labels(); fig.legend(h_, l_, fontsize=7.5, ncol=4, loc="upper center", bbox_to_anchor=(0.5, -0.02))
paths["slip"] = save(fig, "14_slip")
facts["slipProdB"] = pm("production", "B"); facts["slipProdD"] = pm("production", "D")

# ---------------------------------------------------------------- 11 ranking + hold-out
rows = []
for n in sorted({r["label"].split(" || ")[0] for r in jp["results"]}):
    rows.append((n, pm(n, "B"), pm(n, "C"), pm(n, "A"), pm(n, "D")))
rows.sort(key=lambda r: -(r[1] + r[2]) / 2)
top = rows[:8] + [r for r in rows if r[0] == "production"]
fig, ax = plt.subplots(figsize=(6.9, 3.3))
yy = np.arange(len(top))
ax.barh(yy - 0.18, [r[1] / 1e5 for r in top], 0.34, color=ORANGE, label="0.5 pt lost per fill")
ax.barh(yy + 0.18, [r[2] / 1e5 for r in top], 0.34, color=YELLOW, label="Worst-case path in bar")
ax.set_yticks(yy); ax.set_yticklabels([nice(r[0]) for r in top], fontsize=7.5); ax.invert_yaxis(); ax.axvline(0, color=INK2, lw=0.8)
ax.set_xlabel("Net P&L (₹ lakh, training period)"); ax.set_title("Candidates ranked by robustness (mean of the two stress cases)"); ax.legend(fontsize=7.5, loc="lower right")
paths["rank"] = save(fig, "15_rank")
facts["rank"] = [(r[0], r[1], r[2], r[3], r[4]) for r in rows[:8]]

fin = ["production", "TOCS flat3", "COMBO1 TOCS cd5 daySL20k", "COMBO2 TOCS flat3 cd5"]
fl = ["Production", "Tick-only\nflat 3 lots", "…+ cooldown\n+ day stop 20k", "…+ cooldown\n(5 min)"]
fig, ax = plt.subplots(figsize=(6.9, 2.9)); w = 0.2
sc4 = [("A", "Nominal", BLUE), ("C", "Worst-case path", YELLOW), ("B", "0.5 pt per fill", ORANGE), ("D", "1 pt per fill", RED)]
for k, (sc, lab, col) in enumerate(sc4):
    ax.bar(np.arange(4) + (k - 1.5) * w, [pm(n, sc, "holdout") / 1e5 for n in fin], w * 0.92, color=col, label=lab)
ax.axhline(0, color=INK2, lw=0.8); ax.set_xticks(range(4)); ax.set_xticklabels(fl, fontsize=7.5); ax.set_ylabel("Net P&L (₹ lakh)")
ax.set_title("Last 12 months, never used for tuning"); ax.legend(fontsize=7.5, ncol=4, loc="upper center", bbox_to_anchor=(0.5, -0.2))
paths["holdout"] = save(fig, "16_holdout")
facts["hold"] = {n: {sc: pm(n, sc, "holdout") for sc in "ABCD"} for n in fin}
facts["holdDD"] = {n: pm(n, "A", "holdout", "maxDD") for n in fin}
facts["trainDay"] = pm("production", "A") / jp["results"][0]["train"]["days"]; facts["holdDay"] = pm("production", "A", "holdout") / jp["results"][0]["holdout"]["days"]
facts["trainDays"] = jp["results"][0]["train"]["days"]; facts["holdDays"] = jp["results"][0]["holdout"]["days"]

# equity over the whole period
dts = jp["dates"]; dd_ = [datetime.strptime(d, "%Y-%m-%d") for d in dts]; hi = next(i for i, d in enumerate(dts) if d >= HOLD)
def eq(n, sc): return np.cumsum([(x or 0) for x in p4[f"{n} || {sc}"]["daily"]]) / 1e5
fig, ax = plt.subplots(figsize=(6.9, 3.0))
ax.axvspan(dd_[hi], dd_[-1], color="#f1f0ec", zorder=0); ax.text(dd_[hi], 9.2, " last 12 months", va="top", fontsize=8, color=INK2)
ax.plot(dd_, eq("production", "A"), color=BLUE, lw=1.5, label="Production, nominal")
ax.plot(dd_, eq("production", "B"), color=ORANGE, lw=1.5, label="Production, 0.5 pt per fill")
ax.plot(dd_, eq("TOCS flat3", "B"), color=AQUA, lw=1.5, label="Tick-only flat 3 lots, 0.5 pt per fill")
ax.axhline(0, color=INK2, lw=0.8); ax.xaxis.set_major_formatter(mdates.DateFormatter("%b %y")); ax.set_ylabel("Cumulative P&L (₹ lakh)"); ax.set_ylim(-6, 9.5)
ax.set_title("Equity curves over the whole period"); ax.legend(fontsize=7.5, loc="lower left")
paths["equity2"] = save(fig, "17_equity2")

# ---------------------------------------------------------------- yearly table facts
yr = defaultdict(lambda: [0, 0.0, 0])
for d, p in zip(dates, pnl):
    h = d[:4] + ("H1" if d[5:7] <= "06" else "H2"); yr[h][0] += 1; yr[h][1] += p; yr[h][2] += p > 0
facts["halves"] = [(h, v[0], v[1], v[1] / v[0], 100 * v[2] / v[0]) for h, v in sorted(yr.items())]
json.dump({k: v for k, v in facts.items()}, open(os.path.join(HERE, "facts.json"), "w"), default=float, indent=1)
json.dump(paths, open(os.path.join(HERE, "paths.json"), "w"), indent=1)
print("charts:", len(paths)); print(json.dumps({k: v for k, v in facts.items() if not isinstance(v, (list, dict))}, default=float))
