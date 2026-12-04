// Undervisited Radar: rank the next Roblox breakout.
//
// Reads one snapshot JSON ({"snapshot_date": ..., "games": [...]}) and writes
// {"ranked": [...]} with at most 10 eligible game ids (visits < 25000) expected
// to pass 100,000 visits within 30 days after the snapshot, likeliest first.
//
// I/O: argv[2] = input path, argv[3] = output path when given; else the single
// *.in file under /input with the answer written to /output/<id>.out (outside
// a container those mounts stand in as MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR); else stdin -> stdout. On any read/parse failure a
// valid empty answer is written.
//
// Method: a platform-level dead-week gate (median and aggregate second-half /
// first-half daily-visit ratios over all games) outputs [] on weeks where
// nothing breaks out; otherwise each eligible game is scored from a
// spike-cleaned level, a reliability-scaled log-linear growth slope, a 30-day
// projection with decaying growth against the visits still needed to reach
// 100,000, and a quality term from favorites share and session length. The
// output is the top-k games by score, where k is the number of games whose
// projection reaches the target, capped at 10.
//
// Node 22, standard library only (node:fs). No network, deterministic output.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function rankGames(snapshot: { games: unknown }): string[] {
  const games = (Array.isArray(snapshot.games) ? snapshot.games : []) as Game[];

  // Platform features over ALL games (eligible or not): split each game's
  // daily visits into first half / second half by index.
  let firstSum = 0;
  let secondSum = 0;
  const ratios: number[] = [];
  for (const g of games) {
    const d = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    const half = Math.floor(d.length / 2);
    let f = 0;
    let s = 0;
    for (let i = 0; i < d.length; i++) {
      const v = Number(d[i]) || 0;
      if (i < half) f += v;
      else s += v;
    }
    firstSum += f;
    secondSum += s;
    if (f > 0) ratios.push(s / f);
  }
  const platRatio = firstSum > 0 ? secondSum / firstSum : 0;
  const mgg = median(ratios);

  // Dead-week gate: on a week this weak nothing breaks out, so an empty
  // list (which scores 1) beats any pick (which scores 0).
  if (mgg < 0.91 && platRatio < 1.07) return [];

  const scored: { id: string; s: number; ratio: number }[] = [];
  for (const g of games) {
    const visits = Number(g.visits) || 0;
    if (!(visits < 25000)) continue;
    const d = (Array.isArray(g.daily_visits) ? g.daily_visits : []).map(
      (v) => Number(v) || 0,
    );
    if (d.length === 0) continue;

    // Active window: the last a days, a = min(days_since_release, length).
    // Earlier days are structural zeros before release; ignore them.
    const a = Math.min(
      Math.max(1, Math.floor(Number(g.days_since_release) || 1)),
      d.length,
    );
    const start = d.length - a;
    const active = d.slice(start);

    // Spike cleaning: drop active days above 3x the active-window median.
    const m = median(active);
    const kept: { idx: number; val: number }[] = [];
    for (let i = 0; i < active.length; i++) {
      if (active[i] > 3 * m) continue;
      kept.push({ idx: start + i, val: active[i] });
    }

    // Level: median of kept days among the last 7 active days; fall back to
    // the median of all kept days, then 0 when nothing was kept.
    let level = 0;
    if (kept.length > 0) {
      const last7Start = start + a - Math.min(7, a);
      const recent = kept.filter((k) => k.idx >= last7Start).map((k) => k.val);
      level = median(recent.length > 0 ? recent : kept.map((k) => k.val));
    }

    // Slope: log-linear regression of ln(daily) on day index over kept days
    // with value > 0. Fewer points fall back to an endpoint slope (2-3
    // points, R2 = 0.3) or no slope (< 2 points).
    const pts = kept.filter((k) => k.val > 0);
    let slope = 0;
    let r2 = 0;
    if (pts.length >= 4) {
      const n = pts.length;
      let sx = 0;
      let sy = 0;
      let sxx = 0;
      let sxy = 0;
      const ys = pts.map((p) => Math.log(p.val));
      for (let i = 0; i < n; i++) {
        const x = pts[i].idx;
        sx += x;
        sy += ys[i];
        sxx += x * x;
        sxy += x * ys[i];
      }
      const denom = n * sxx - sx * sx;
      if (denom !== 0) {
        slope = (n * sxy - sx * sy) / denom;
        const intercept = (sy - slope * sx) / n;
        let ssTot = 0;
        let ssRes = 0;
        const meanY = sy / n;
        for (let i = 0; i < n; i++) {
          const fit = intercept + slope * pts[i].idx;
          ssTot += (ys[i] - meanY) * (ys[i] - meanY);
          ssRes += (ys[i] - fit) * (ys[i] - fit);
        }
        r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;
      }
    } else if (pts.length >= 2) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      const dist = last.idx - first.idx;
      slope = dist > 0 ? (Math.log(last.val) - Math.log(first.val)) / dist : 0;
      r2 = 0.3;
    }

    // Reliability scaling: short histories get almost no growth credit
    // (they are usually launch spikes that fade); 14-day series may use
    // up to 1.25/day.
    const rel = a / (a + 3);
    const effSlope = slope * rel;
    const gcap = 1.05 + (1.25 - 1.05) * rel;
    const growth = clamp(Math.exp(effSlope), 0.85, gcap);

    // 30-day projection from the level, growth factor decaying 1% per day.
    let proj = 0;
    let lvl = level;
    let gg = growth;
    for (let k = 0; k < 30; k++) {
      lvl *= gg;
      proj += lvl;
      gg = 1 + (gg - 1) * 0.99;
    }

    const need = 100000 - visits;
    const ratio = proj / Math.max(1, need);

    // Quality: favorites share (capped at 8%) and session length (capped
    // at 18 min), each worth half.
    const favRate = visits > 0 ? (Number(g.favorites) || 0) / visits : 0;
    const q =
      0.5 * Math.min(1, favRate / 0.08) +
      0.5 * Math.min(1, (Number(g.avg_session_min) || 0) / 18);

    const s =
      Math.log(Math.max(0.01, ratio)) +
      1.0 * Math.max(0, r2 - 0.5) +
      0.3 * (q - 0.5);
    scored.push({ id: String(g.id), s, ratio });
  }

  // Rank by score; output the top-k, k = number of games whose projection
  // reaches the target, capped at 10.
  scored.sort((x, y) => y.s - x.s || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const k = Math.min(10, Math.max(0, scored.filter((x) => x.ratio >= 1.0).length));
  return scored.slice(0, k).map((x) => x.id);
}

function writeAnswer(outputPath: string | null, ranked: string[]): void {
  const out = JSON.stringify({ ranked }) + "\n";
  if (outputPath) {
    try {
      const slash = outputPath.lastIndexOf("/");
      if (slash > 0) mkdirSync(outputPath.slice(0, slash), { recursive: true });
      writeFileSync(outputPath, out, "utf8");
      return;
    } catch {
      // Fall through to stdout rather than crashing.
    }
  }
  process.stdout.write(out);
}

function main(): void {
  let inputPath: string | null = null;
  let outputPath: string | null = null;
  let useStdio = false;

  const args = process.argv.slice(2);
  if (args.length >= 2) {
    inputPath = args[0];
    outputPath = args[1];
  } else {
    // The mounted directories: /input and /output in a container; outside
    // one (the process driver, the tests) they stand in as the
    // MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR environment variables.
    const inDir = existsSync("/input")
      ? "/input"
      : process.env.MAKEFUN_INPUT_DIR || null;
    const outDir = existsSync("/output")
      ? "/output"
      : process.env.MAKEFUN_OUTPUT_DIR || "/output";
    if (inDir) {
      try {
        const files = readdirSync(inDir)
          .filter((f) => f.endsWith(".in"))
          .sort();
        if (files.length > 0) {
          inputPath = inDir + "/" + files[0];
          outputPath = outDir + "/" + files[0].replace(/\.in$/, "") + ".out";
        }
      } catch {
        // Fall through to stdin/stdout.
      }
    }
  }
  if (!inputPath) useStdio = true;

  let text = "";
  try {
    text = useStdio
      ? readFileSync(0, "utf8")
      : readFileSync(inputPath as string, "utf8");
  } catch {
    writeAnswer(outputPath, []);
    return;
  }

  let ranked: string[] = [];
  try {
    ranked = rankGames(JSON.parse(text) as { games: unknown });
  } catch {
    ranked = [];
  }
  writeAnswer(outputPath, ranked);
}

main();
