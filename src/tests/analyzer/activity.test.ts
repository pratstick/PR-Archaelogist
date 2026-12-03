import { describe, expect, it } from "vitest";

import { analyzeActivity, burstinessOf, findBursts } from "@/lib/analyzer/activity";
import { buildContext, FindingSink, localDayHour } from "@/lib/analyzer/context";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function run(b: SnapshotBuilder) {
  const ctx = buildContext(b.build());
  const sink = new FindingSink(THRESHOLDS);
  return { metrics: analyzeActivity(ctx, sink), findings: sink.findings, ctx };
}

describe("localDayHour", () => {
  it("reads weekday and hour in the author's own timezone", () => {
    // Saturday 23:10 in UTC-7 is Sunday 06:10 UTC.
    expect(localDayHour("2024-05-04T23:10:00-07:00")).toEqual({ day: 6, hour: 23 });
    expect(localDayHour("2024-05-06T01:00:00+05:30")).toEqual({ day: 1, hour: 1 });
    expect(localDayHour("garbage")).toBeNull();
  });
});

describe("burstinessOf", () => {
  it("is -1 for perfectly regular gaps and positive for bursty ones", () => {
    expect(burstinessOf([5, 5, 5, 5])).toBe(-1);
    expect(burstinessOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 500])).toBeGreaterThan(0.4);
  });

  it("is null with too few gaps or all-zero gaps", () => {
    expect(burstinessOf([1, 2])).toBeNull();
    expect(burstinessOf([0, 0, 0])).toBeNull();
  });
});

describe("analyzeActivity", () => {
  it("handles an empty window", () => {
    const { metrics, findings } = run(new SnapshotBuilder());
    expect(metrics.buckets).toEqual([]);
    expect(metrics.burstiness).toBeNull();
    expect(metrics.weekendRatio).toBe(0);
    expect(findings).toEqual([]);
  });

  it("handles a single commit", () => {
    const b = new SnapshotBuilder();
    b.commit();
    const { metrics } = run(b);
    expect(metrics.buckets).toHaveLength(1);
    expect(metrics.longestDormancyDays).toBe(0);
    expect(metrics.medianGapHours).toBe(0);
  });

  it("builds a weekly histogram including empty weeks", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" }); // a Monday
    b.commit();
    b.commit({ at: "2024-01-03T10:00:00Z" });
    b.commit({ at: "2024-01-22T10:00:00Z" });
    const { metrics } = run(b);
    expect(metrics.bucketSize).toBe("week");
    expect(metrics.buckets.map((x) => [x.start, x.commits])).toEqual([
      ["2024-01-01", 2],
      ["2024-01-08", 0],
      ["2024-01-15", 0],
      ["2024-01-22", 1],
    ]);
  });

  it("switches to monthly buckets for long spans", () => {
    const b = new SnapshotBuilder({ start: "2015-01-15T00:00:00Z" });
    b.commit();
    b.commit({ at: "2024-03-02T00:00:00Z" });
    const { metrics } = run(b);
    expect(metrics.bucketSize).toBe("month");
    expect(metrics.buckets[0]?.start).toBe("2015-01-01");
    expect(metrics.buckets.at(-1)).toMatchObject({ start: "2024-03-01", commits: 1 });
    expect(metrics.buckets.length).toBe(111);
  });

  it("finds bursts, dormancy, weekend and night work", () => {
    const b = new SnapshotBuilder({ start: "2024-01-06T23:00:00+02:00", stepHours: 1 }); // Saturday night
    const burst = b.many(12);
    b.wait(24 * 40);
    const after = b.commit();
    const { metrics, findings } = run(b);

    expect(metrics.burstCount).toBe(1);
    expect(metrics.largestBurstSize).toBe(12);
    expect(metrics.longestDormancyDays).toBeCloseTo(40, 0);
    expect(findings.find((f) => /burst/.test(f.title))?.evidence.commitShas).toEqual(burst);
    expect(findings.find((f) => /silence/.test(f.title))?.evidence.commitShas).toEqual([
      burst.at(-1),
      after,
    ]);
    expect(metrics.weekendRatio).toBeGreaterThan(0.9);
    expect(findings.some((f) => /weekends/.test(f.title))).toBe(true);
  });

  it("orders by author time even when snapshot order differs (rebases)", () => {
    const b = new SnapshotBuilder();
    b.commit({ at: "2024-01-10T00:00:00Z" });
    b.commit({ at: "2024-01-01T00:00:00Z" });
    b.commit({ at: "2024-01-20T00:00:00Z" });
    const { metrics } = run(b);
    expect(metrics.longestDormancyDays).toBe(10);
  });

  it("findBursts does not overlap clusters", () => {
    const b = new SnapshotBuilder({ stepHours: 1 });
    b.many(25);
    const ctx = buildContext(b.build());
    const bursts = findBursts(ctx.work, 24 * 3_600_000, 10);
    expect(bursts.map((x) => x.commits.length)).toEqual([24]);
  });
});
