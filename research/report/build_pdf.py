"""Builds the PDF report from charts.png + facts.json + the sweep outputs. Run charts.py first."""
import json, os, glob
import matplotlib
from PIL import Image as PILImage
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.enums import TA_LEFT
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import BaseDocTemplate, PageTemplate, Frame, Paragraph, Spacer, Image, Table, TableStyle, PageBreak, KeepTogether
from reportlab.graphics.shapes import Drawing, Rect, String

HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(os.path.dirname(HERE), "out")
F = json.load(open(os.path.join(HERE, "facts.json"))); P = json.load(open(os.path.join(HERE, "paths.json")))
fd = os.path.join(os.path.dirname(matplotlib.__file__), "mpl-data", "fonts", "ttf")
pdfmetrics.registerFont(TTFont("DV", os.path.join(fd, "DejaVuSans.ttf"))); pdfmetrics.registerFont(TTFont("DV-B", os.path.join(fd, "DejaVuSans-Bold.ttf")))
pdfmetrics.registerFont(TTFont("DV-I", os.path.join(fd, "DejaVuSans-Oblique.ttf")))
pdfmetrics.registerFontFamily("DV", normal="DV", bold="DV-B", italic="DV-I", boldItalic="DV-B")

BLUE, ORANGE, AQUA, YELLOW = "#2a78d6", "#eb6834", "#1baf7a", "#eda100"
INK, INK2, MUTED, GRID, TINT = "#0b0b0b", "#52514e", "#8a8984", "#e6e5e1", "#f4f3ef"
W, H = A4; MX = 17 * mm; CW = W - 2 * MX

def lk(x, signed=True):
    s = "−" if x < 0 else ("+" if signed and x > 0 else ""); a = abs(x)
    if a >= 100000: return f"{s}₹{a/100000:.1f}L"
    if a >= 1000: return f"{s}₹{a/1000:.0f}k"
    return f"{s}₹{a:.0f}"

def st(name, **kw):
    base = dict(fontName="DV", fontSize=9.5, leading=13.5, textColor=colors.HexColor(INK), alignment=TA_LEFT)
    base.update(kw); return ParagraphStyle(name, **base)
S = dict(h1=st("h1", fontName="DV-B", fontSize=20, leading=24, spaceAfter=3), tag=st("tag", fontSize=11, leading=15, textColor=colors.HexColor(INK2), spaceAfter=8),
         body=st("body"), small=st("small", fontSize=8.3, leading=11.5, textColor=colors.HexColor(INK2)), cap=st("cap", fontSize=7.8, leading=10.5, textColor=colors.HexColor(MUTED)),
         bul=st("bul", leftIndent=11, bulletIndent=0, spaceAfter=3), th=st("th", fontName="DV-B", fontSize=8.3, leading=11), td=st("td", fontSize=8.5, leading=11.5),
         h2=st("h2", fontName="DV-B", fontSize=11.5, leading=15, spaceBefore=6, spaceAfter=3))

def img(key, width=CW):
    p = P[key] if key in P else key
    w, h = PILImage.open(p).size
    return Image(p, width=width, height=width * h / w)
def bullets(items): return [Paragraph(t, S["bul"], bulletText="•") for t in items]
def page(title, tag, *flow): return [Paragraph(title, S["h1"]), Paragraph(tag, S["tag"]), *flow, PageBreak()]
def tbl(rows, widths, head=True, align_right=()):
    data = [[Paragraph(str(c), S["th"] if (head and i == 0) else S["td"]) for c in r] for i, r in enumerate(rows)]
    t = Table(data, colWidths=widths, repeatRows=1 if head else 0)
    ts = [("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LINEBELOW", (0, 0), (-1, -1), 0.4, colors.HexColor(GRID)), ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]
    if head: ts += [("LINEBELOW", (0, 0), (-1, 0), 0.9, colors.HexColor(INK2)), ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor(TINT))]
    t.setStyle(TableStyle(ts)); return t
def tiles(items):
    cells = [[Paragraph(f'<font size="19" name="DV-B">{v}</font>', S["body"]), ] for v, _ in items]
    row1 = [Paragraph(f'<font size="20"><b>{v}</b></font>', st("k", leading=24)) for v, _ in items]
    row2 = [Paragraph(l, S["small"]) for _, l in items]
    t = Table([row1, row2], colWidths=[CW / len(items)] * len(items))
    t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), colors.HexColor(TINT)), ("LEFTPADDING", (0, 0), (-1, -1), 9), ("TOPPADDING", (0, 0), (-1, 0), 9), ("BOTTOMPADDING", (0, 1), (-1, 1), 9),
        ("LINEAFTER", (0, 0), (-2, -1), 3, colors.white)])); return t

# ---------- data for tables
def sw(exp): j = json.load(open(os.path.join(OUT, f"sweep_{exp}.json"))); return {r["label"]: r for r in j["results"]}
tf, ld, en, tw, stp, tg = sw("tf_limits"), sw("ladder"), sw("entries"), sw("timewin"), sw("strike"), sw("target")
trn = lambda m, l, k="net": m[l]["train"][k]
hold = F["hold"]; holdDD = F["holdDD"]
net, dd = F["net"], F["dd"]
slow = net - F["fastNet"]
prodT, prodH = F["trainDay"], F["holdDay"]
nm = {"production": "Production", "TOCS flat3": "Tick-only, flat 3 lots", "COMBO1 TOCS cd5 daySL20k": "Tick-only, cooldown, day stop 20k", "COMBO2 TOCS flat3 cd5": "Tick-only, flat 3 lots, 5-min cooldown"}
G = lambda c: f'<font color="{c}"><b>'; E = "</b></font>"

story = []
# ================= 1 cover
class Cover:  # drawn in onFirstPage
    pass
story += [Spacer(1, 52 * mm),
          Paragraph("Pivot Cumulative<br/>Option Buying", st("t", fontName="DV-B", fontSize=30, leading=35, spaceAfter=6)),
          Paragraph("Backtest review · NIFTY options · Dreamin Algo", st("t2", fontSize=13, leading=17, textColor=colors.HexColor(INK2), spaceAfter=4)),
          Paragraph(f"{F['from']} → {F['to']} · {F['days']} trading days · Dhan 1-minute option data", S["small"]), Spacer(1, 12 * mm),
          tiles([(lk(net, False), "net P&amp;L, nominal fills"), (f"{F['win']:.0f}%", f"win rate · {F['trades']:,} trades"), (f"{F['pf']:.2f}", "profit factor"), (lk(dd, False), "worst drawdown")]), Spacer(1, 8 * mm),
          Paragraph("Verdict", S["h2"]),
          *bullets([f"{G(BLUE)}Profitable on paper:{E} {lk(net, False)} in 2.4 years.",
                    f"{G(ORANGE)}Thin:{E} profit disappears at about 0.5 point of slippage per fill.",
                    f"{G(ORANGE)}Fading:{E} last 12 months earned {lk(hold['production']['A'], False)} (₹{prodH:,.0f}/day) vs ₹{prodT:,.0f}/day before.",
                    f"{G(BLUE)}Fixable in part:{E} tick-only entries and flat lots lose far less when fills are imperfect."]),
          Spacer(1, 10 * mm), Paragraph("Gross paper P&amp;L unless stated (no brokerage or taxes). ₹1L = ₹1,00,000. “Training period” = Jul 2024 – Nov 2025; “last 12 months” was kept unseen until the final check.", S["cap"]), PageBreak()]

# ================= 2 summary
rows = [["#", "Finding", "Number", "Action"],
        ["1", "Tick entries (pivot + 12) are where the edge is", f"{F['tickShare']}% of trades → {lk(F['tickNet'], False)} of {lk(net, False)}", "Keep"],
        ["2", "Most trades are whipsaws (out in ≤5 min)", f"{F['fastShare']}% of trades lose {lk(-F['fastNet'], False)}; longer trades make {lk(slow, False)}", "Fewer entries"],
        ["3", "Profit depends on a few big days", f"best 20 days = {F['best20pct']}% of profit", "Accept"],
        ["4", "Lot ladder adds risk, not edge", f"flat 3 lots: profit factor {trn(ld,'base3 flat','pf')} vs {trn(ld,'base2 step2 max15','pf')}; drawdown {lk(trn(ld,'base3 flat','maxDD'), False)} vs {lk(trn(ld,'base2 step2 max15','maxDD'), False)}", "Flat lots"],
        ["5", "Day profit target hurts", f"−{lk(trn(tf,'tf1 SL13000 Toff')-trn(tf,'tf1 SL13000 T15000'), False)} to −{lk(trn(tf,'tf1 SL13000 Toff')-trn(tf,'tf1 SL13000 T5000'), False)}", "Remove"],
        ["6", "Day stop loss trades profit for safety", f"costs {lk(trn(tf,'tf1 SLoff Toff')-trn(tf,'tf1 SL13000 Toff'), False)}, caps worst day at −₹13k (vs {lk(trn(tf,'tf1 SLoff Toff','worst'), False)})", "Keep"],
        ["7", "Execution cost decides the result", "0.5 pt per fill ≈ wipes the profit", "Measure live"],
        ["8", "Edge faded in the last 12 months", f"₹{prodT:,.0f}/day → ₹{prodH:,.0f}/day; none profitable after cost", "Re-validate"]]
t = tbl(rows, [7 * mm, 62 * mm, 78 * mm, 27 * mm]); story += page("Summary", "Eight findings, what each means, what to do.", t, Spacer(1, 5 * mm), img("equity"))

# ================= 3 strategy
rules = [["Part", "Rule"], ["Strike", "CE and PE each: option priced closest to ₹180 at 09:16; change if it leaves ₹170–280"], ["Levels", "Previous-day pivots (P, R1–R3, S1–S3) of that option's own H / L / C"],
         ["Entry", "Touch arms a level → buy on a candle close above it, or on a tick at level + 12"], ["Stop", "Candle close below the level, or tick at level − 8"],
         ["Target", "Cumulative ₹3,250 per side, rising ₹3,250 each time; lots reset to 2"], ["Lots", "Start 2, +1 lot on every 2nd stop loss in a row, max 15"], ["Day limits", "Stop −₹13,000 (on), profit target (off); square off 15:14"]]
story += page("The strategy in one page", "Buy options when price breaks its own pivot levels.", tbl(rules, [24 * mm, CW - 24 * mm]), Spacer(1, 5 * mm), img("example"),
              Paragraph("Real data from the backtest: 3 stops in a row, then a target. Lots rise after losses (2 → 3 → 4).", S["cap"]))

# ================= 4 data & method
d = Drawing(CW, 34 * mm)
tr_days, ho_days = F["trainDays"], F["holdDays"]; wtot = CW; wt = wtot * tr_days / (tr_days + ho_days)
d.add(Rect(0, 12, wt - 1, 22, fillColor=colors.HexColor(BLUE), strokeColor=None)); d.add(Rect(wt + 1, 12, wtot - wt - 1, 22, fillColor=colors.HexColor(YELLOW), strokeColor=None))
d.add(String(6, 20, f"Training · Jul 2024 – Nov 2025 · {tr_days} days · used to choose settings", fontName="DV", fontSize=8, fillColor=colors.white))
d.add(String(wt + 7, 20, f"Last 12 months · {ho_days} days", fontName="DV", fontSize=8, fillColor=colors.HexColor(INK)))
d.add(String(0, 0, "Last 12 months stayed hidden until the final check, then were opened once.", fontName="DV", fontSize=7.8, fillColor=colors.HexColor(MUTED)))
story += page("Data and checks", "Same code as production, cleaned data, honest split.",
              *bullets([f"{G(BLUE)}Data:{E} Dhan expired-options API, 1-minute bars, ATM ±10 strikes, nearest weekly expiry.",
                        f"{G(BLUE)}Engine check:{E} research copy of the strategy matches production on all 577 days, to the rupee.",
                        f"{G(ORANGE)}Data fix:{E} Dhan fills quiet minutes with fake flat bars. One created a −₹23,891 day (above the −₹13,000 limit). Removed: net −3% on the same dates (₹8.6L → ₹8.3L)."]),
              Spacer(1, 3 * mm), img("phantom"), Spacer(1, 5 * mm), d, Spacer(1, 3 * mm),
              Paragraph("Limits: a 1-minute bar hides the path inside the minute, so the order of high and low is assumed. Costs are tested separately as slippage in points per fill.", S["small"]))

# ================= 5 baseline
hh = [["Half-year", "Days", "Net P&amp;L", "Per day", "Green days"]] + [[h, n, lk(p), f"₹{pd:,.0f}", f"{g:.0f}%"] for h, n, p, pd, g in F["halves"]]
story += page("Baseline result", f"{lk(net, False)} over {F['days']} days, but the pace is slowing.", img("equity"), Spacer(1, 3 * mm), img("monthly"), Spacer(1, 2 * mm), tbl(hh, [32 * mm, 22 * mm, 34 * mm, 32 * mm, 30 * mm]),
              Paragraph(f"{int(F['negMonths'])} of {int(F['months'])} months lost money. Longest losing streak: 6 days.", S["cap"]))

# ================= 6 which trades
story += page("Which trades make the money", "Tick breakouts win; quick failures bleed.", img("entry"), Spacer(1, 3 * mm), img("hold"),
              *bullets([f"Tick entries: {F['tickShare']}% of trades, {lk(F['tickNet'], False)} profit. Candle-close entries: {lk(F['candleNet'], False)} on 5× more trades.",
                        f"{F['fastShare']}% of trades end within 5 minutes and lose {lk(-F['fastNet'], False)}. Trades that last longer earn {lk(slow, False)}.",
                        "Duration is only known afterwards, so this shows the cost of whipsaws; it is not a filter."]))

# ================= 7 lots & timing
story += page("Lot size and timing", "Neither shows a stable edge.", img("lots"), Spacer(1, 3 * mm), img("tod"),
              *bullets(["Higher lots earn more only because more size is at risk; 7 lots lose money (37 trades).",
                        "Weak slots (09:17–09:30, 12:00, 15:00) are small; skipping them did not help in testing (see page 12)."]))

# ================= 8 market conditions
story += page("What kind of day", "Calm, choppy days lose. Big trend days pay.", img("regime"), Spacer(1, 3 * mm), img("conc"),
              *bullets([f"Calmest fifth of days: {lk(F['calmNet'], False)} total. Most volatile fifth: {lk(F['volNet'], False)}.",
                        f"Best 20 days make {F['best20pct']}% of all profit; without them: {lk(net - F['best20'], False)}.",
                        f"Days that hit the −₹13,000 stop ({F['slDayN']}) lose {lk(-F['slDaysNet'], False)}; the other days make {lk(F['othNet'], False)}.",
                        f"Expiry days are not a weakness here ({F['expiryN']} days, {lk(F['expiryNet'])}).",
                        "Day range is only known at the close, so it is a description, not a tradable filter."]))

# ================= 9 stops
story += page("Stops and whipsaws", "Stops often come before a rally, but hindsight flatters any exit.", img("whip"),
              *bullets([f"{F['mfe10']:.0f}% of stop-loss trades were 10+ points in profit before stopping out.",
                        f"{F['after20']:.0f}% of them rose 20+ points after the stop, but that is hindsight: any exit looks early against the best later price.",
                        "A fixed profit exit cannot be judged from this chart; it needs a full re-run (done in the next pages)."]))

# ================= 10 tests limits/tf
story += page("Tests 1: day limits and candle size", "Training period only. Production = 1-minute candles, day stop −₹13k, no profit target.", img("s_target"), Spacer(1, 3 * mm), img("s_tf"),
              *bullets(["Day profit target: every value hurts. Remove it.",
                        f"Day stop: no stop earns {lk(trn(tf,'tf1 SLoff Toff')-trn(tf,'tf1 SL13000 Toff'), False)} more but allows a {lk(trn(tf,'tf1 SLoff Toff','worst'), False)} day. ₹8k is too tight.",
                        f"Candle size: 3 / 5 / 15 minutes cut drawdown from {lk(trn(tf,'tf1 SL13000 Toff','maxDD'), False)} to about {lk(trn(tf,'tf5 SL13000 Toff','maxDD'), False)}; the profit gain ({lk(trn(tf,'tf3 SL13000 Toff')-trn(tf,'tf1 SL13000 Toff'))}) is within noise."]))

# ================= 11 tests ladder/entries
story += page("Tests 2: lots and entries", "Same quality with flat lots. Tighter stops look great, but see the next page.", img("s_ladder"), Spacer(1, 3 * mm), img("s_entries"),
              *bullets([f"Profit factor is about the same (1.14–1.17) for every lot setting: the ladder scales size, not quality.",
                        f"Flat 3 lots: {lk(trn(ld,'base3 flat'), False)} with drawdown {lk(trn(ld,'base3 flat','maxDD'), False)}; ladder: {lk(trn(ld,'base2 step2 max15'), False)} with {lk(trn(ld,'base1 flat','maxDD') * 0 + trn(ld,'base2 step2 max15','maxDD'), False)}.",
                        "Candle-only entries are clearly worse; tick-only with no candle stop has the best quality (profit factor 1.22) on half the trades."]))

# ================= 12 no gain
def row(label, a, b, why): d = a - b; return [label, lk(a, False), lk(d), why]
ng = [["Change tested", "Net (training)", "vs production", "Verdict"],
      row("Start entries at 09:30", trn(tw, "start 09:30"), trn(tw, "production 09:17-15:14"), "within noise"),
      row("Stop entries at 14:30", trn(tw, "end 14:30"), trn(tw, "production 09:17-15:14"), "worse"),
      row("Trade a ₹260 option (not ₹180)", trn(stp, "strike ~Rs260"), trn(stp, "strike ~Rs180"), "worse"),
      row("Trade a ₹130 option", trn(stp, "strike ~Rs130"), trn(stp, "strike ~Rs180"), "much worse"),
      row("Side target 75 pts (not 50)", trn(tg, "first75 step75"), trn(tg, "first50 step50"), "not consistent (100 pts is worse)"),
      row("Side target 25 pts", trn(tg, "first25 step25"), trn(tg, "first50 step50"), "much worse"),
      row("Skip expiry days", trn(tf, "tf1 SL13000 Toff", "netNoExpiry"), trn(tf, "tf1 SL13000 Toff"), "worse")]
story += page("Tested, no reliable gain", "These ideas looked sensible after the first analysis. None held up.", tbl(ng, [60 * mm, 30 * mm, 30 * mm, CW - 120 * mm]), Spacer(1, 5 * mm),
              Paragraph("Also withdrawn from the first analysis: “the lot ladder carries the profit” (it only adds size) and “expiry days lose” (not stable across periods).", S["body"]))

# ================= 13 stress
story += page("Stress test", "The best-looking settings depend on how fills are simulated.", img("stress"), Spacer(1, 3 * mm), img("slip"),
              *bullets(["Stop at pivot (no −8 buffer) and entry +6 earn the most nominally, but lose when price is assumed to move against us first, or when slippage is added. Not adopted.",
                        f"Production earns {lk(F['slipProdB'])} at 0.5 pt per fill and {lk(F['slipProdD'])} at 1 pt (training). Half a point is a normal spread on a ₹180 option.",
                        "Tick-only entries with no candle stop hold up best: about half the trades, so half the cost."]))

# ================= 14 candidates
rk = [["Candidate (tick-only family)", "Nominal", "0.5 pt cost", "Worst path", "1 pt cost"]]
NM = {"COMBO2 TOCS flat3 cd5": "Tick-only, flat 3 lots, 5-min cooldown", "COMBO1 TOCS cd5 daySL20k": "Tick-only, 5-min cooldown, day stop 20k", "TOCS flat3": "Tick-only, flat 3 lots", "TOCS day SL off": "Tick-only, no day stop", "TOCS cooldown 5": "Tick-only, 5-min cooldown"}
for n, b, c, a, dd_ in F["rank"][:5]: rk.append([NM.get(n, n), lk(a, False), lk(b, False), lk(c, False), lk(dd_, False)])
rk.append(["Production", lk(trn(sw("phase4"), "production || A"), False), lk(trn(sw("phase4"), "production || B"), False), lk(trn(sw("phase4"), "production || C"), False), lk(trn(sw("phase4"), "production || D"), False)])
story += page("Robust candidates", "22 candidates, ranked by a rule written before the run (mean of the two stress cases).", img("rank"), Spacer(1, 3 * mm), tbl(rk, [70 * mm, 25 * mm, 27 * mm, 27 * mm, CW - 149 * mm]),
              Paragraph("Training period, ₹ net. Top 3 by rule were carried to the last-12-months check. Differences inside the tick-only family are mostly noise; the gap to production is not.", S["cap"]))

# ================= 15 hold-out
fin = ["production", "TOCS flat3", "COMBO1 TOCS cd5 daySL20k", "COMBO2 TOCS flat3 cd5"]
hr = [["Last 12 months", "Nominal", "Worst path", "0.5 pt cost", "1 pt cost", "Drawdown"]] + [[nm[n], lk(hold[n]["A"], False), lk(hold[n]["C"]), lk(hold[n]["B"]), lk(hold[n]["D"]), lk(holdDD[n], False)] for n in fin]
story += page("Last 12 months: the real test", "Opened once, after all choices were made.", img("holdout"), Spacer(1, 2 * mm), img("equity2"), Spacer(1, 2 * mm), tbl(hr, [58 * mm, 22 * mm, 24 * mm, 24 * mm, 24 * mm, CW - 152 * mm]),
              *bullets([f"Production: ₹{prodT:,.0f}/day in training, ₹{prodH:,.0f}/day in the last year.", "Tick-only variants lose about ₹0.6–0.9L under cost vs ₹4.5L for production: same direction as training, but none is profitable after cost."]))

# ================= 16 conclusion
col = lambda title, color, items: [Paragraph(f'<font color="{color}"><b>{title}</b></font>', S["h2"]), *[Paragraph(i, S["body"], bulletText="•") for i in items]]
c1 = col("Keep", BLUE, ["Tick entry at pivot + 12", "Day stop ₹13–20k", "Cumulative side target"])
c2 = col("Change", AQUA, ["Tick-only entries, no candle stop (half the trades)", "Flat lots (e.g. 3) instead of the ladder", "Remove the day profit target"])
c3 = col("Drop", ORANGE, ["Time-of-day and expiry filters", "Strike price changes", "Tighter stops / entries (fragile)"])
tb = Table([[c1, c2, c3]], colWidths=[CW / 3] * 3); tb.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor(TINT)), ("LEFTPADDING", (0, 0), (-1, -1), 9), ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 9), ("LINEAFTER", (0, 0), (-2, -1), 3, colors.white)]))
story += page("Conclusion and next steps", "A real but thin edge that is fading. Execution quality decides whether it pays.", tb, Spacer(1, 5 * mm),
              Paragraph("Next", S["h2"]), *bullets(["Test on 2021–2024 data (download in progress): fresh data not used for any choice.", "Record real fills: measure actual slippage per trade on the live strategy.",
                                                    "Try a regime filter using information known at the open (previous-day range, VIX); calm days lose most.", "Run the same pipeline on the next strategy."]),
              Paragraph("Limits", S["h2"]), *bullets(["1-minute bars: path inside a minute is assumed; slippage is a flat number of points.", "Training window is 15 months and one market regime; many settings were tried, so small gaps are noise.",
                                                       "The last 12 months were used once; they cannot be used for further tuning."]))
story.pop()  # trailing PageBreak

# ---------- document
def on_page(c, doc):
    c.saveState()
    if doc.page == 1:
        c.setFillColor(colors.HexColor(BLUE)); c.rect(0, H - 22 * mm, W, 22 * mm, stroke=0, fill=1)
        c.setFillColor(colors.white); c.setFont("DV-B", 10); c.drawString(MX, H - 13.5 * mm, "DREAMIN ALGO  ·  STRATEGY RESEARCH")
    else:
        c.setStrokeColor(colors.HexColor(GRID)); c.setLineWidth(0.5); c.line(MX, H - 12 * mm, W - MX, H - 12 * mm)
        c.setFillColor(colors.HexColor(MUTED)); c.setFont("DV", 7.5); c.drawString(MX, H - 9.5 * mm, "Dreamin Algo · Pivot cumulative option buying · backtest review"); c.drawRightString(W - MX, 9 * mm, f"{doc.page}")
    c.restoreState()
out = os.path.join(HERE, "Dreamin_Algo_Pivot_Cumulative_Report.pdf")
doc = BaseDocTemplate(out, pagesize=A4, leftMargin=MX, rightMargin=MX, topMargin=18 * mm, bottomMargin=15 * mm, title="Pivot Cumulative Option Buying: backtest review", author="Dreamin Algo research")
doc.addPageTemplates([PageTemplate(id="p", frames=[Frame(MX, 15 * mm, CW, H - 33 * mm, leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)], onPage=on_page)])
doc.build(story)
print("wrote", out)
