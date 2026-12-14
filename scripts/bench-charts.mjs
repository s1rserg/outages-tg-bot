// Run each first render in a separate process. Measure CPU before awaiting the
// PNG so the asynchronous compression in the original renderer is included.
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {scheduleChart as reference} from "./reference-chart.mjs";
import {scheduleChart} from "../chart.mjs";

const sample = {day: "2026-12-13", queue: "2.2", hours: "02:00–04:00, 08:00–10:00, 13:00–16:00, 19:00–22:00"};
const variants = {
  "original 480": reference,
  "optimized 480": scheduleChart,
  "optimized 960": (row, elapsed) => scheduleChart(row, elapsed, 960),
};

async function measure(render, elapsed, index) {
  const row = {...sample, queue: (1 + index % 6) + ".2"};
  const before = process.cpuUsage();
  const png = await render(row, elapsed);
  const {user, system} = process.cpuUsage(before);
  return {cpu: (user + system) / 1000, bytes: png.size};
}

function percentile(results, fraction) {
  const sorted = results.map(r => r.cpu).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2);
}

if (process.argv[2]) {
  console.log(JSON.stringify(await measure(variants[process.argv[2]], 860, 1)));
} else {
  const rows = [];
  for (const [name, render] of Object.entries(variants)) {
    const cold = Array.from({length: 11}, () => JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(import.meta.url), name], {encoding: "utf8"})));
    for (const kind of ["first update", "new", "update"]) {
      const results = kind === "first update" ? cold : [];
      if (!results.length) {
        for (let i = 0; i < 110; i++) {
          const result = await measure(render, kind === "new" ? 0 : 860 + i, i);
          if (i >= 10) results.push(result);
        }
      }
      rows.push({name, kind, n: results.length, "CPU p50 ms": percentile(results, .5),
        "CPU p95 ms": percentile(results, .95),
        "mean KB": (results.reduce((sum, r) => sum + r.bytes, 0) / results.length / 1000).toFixed(1)});
    }
  }
  console.table(rows);
}
