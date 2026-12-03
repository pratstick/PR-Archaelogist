/**
 * Runs the forensic engine on a recorded snapshot, offline.
 *
 *   npx tsx scripts/analyze.ts snapshot.json [--full]
 *
 * Prints a findings summary, or the full AnalysisResult JSON with --full.
 */
import { readFileSync } from "node:fs";

import { analyzeSnapshot } from "../src/lib/analyzer";
import type { RepoSnapshot } from "../src/types/github";

function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) {
    console.error("usage: tsx scripts/analyze.ts snapshot.json [--full]");
    process.exit(2);
  }
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as RepoSnapshot;
  const result = analyzeSnapshot(snapshot);
  if (flag === "--full") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const { archetype, timeline, findings } = result;
  console.log(
    `${result.repo.fullName} @ ${result.repo.headSha.slice(0, 7)} (engine ${result.engineVersion})`,
  );
  console.log(
    `archetype: ${archetype ? `${archetype.label} (${archetype.score}, ${archetype.confidence}) drivers=${archetype.drivers.map((d) => d.feature).join(",")}` : "n/a"}`,
  );
  if (archetype) console.log(`scores: ${JSON.stringify(archetype.scores)}`);
  console.log(
    `eras: ${timeline.map((e) => `${e.label} [${e.startDate}..${e.endDate}, ${e.commits}]`).join(" → ")}`,
  );
  for (const f of findings) {
    console.log(`- [${f.severity}] ${f.id} ${f.category}: ${f.title}`);
  }
}

main();
