import { parentPort, workerData } from "node:worker_threads";
import { Sim } from "./engine.js";
import { prepareDay, dayRecord } from "./daydata.js";

const { dates, configs } = workerData;
const days = [];
for (const date of dates) {
  const r = prepareDay(date);
  if (r.holiday || r.error) continue;
  const recs = configs.map((cfg) => {
    // JSON turns Infinity into null; the main thread sends lotStep "inf" instead
    const p = { ...cfg.params };
    if (p.lotStep === "inf") p.lotStep = Infinity;
    const sim = new Sim(date, r.today, r.prev, p);
    return sim.run() ? null : dayRecord(sim);
  });
  days.push({ date, expiry: r.expiryDay, recs });
}
parentPort.postMessage(days);
