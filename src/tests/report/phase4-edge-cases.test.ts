import { describe, expect, it } from "vitest";

import { analyzeSnapshot } from "@/lib/analyzer";
import { buildFallbackNarrative } from "@/lib/report/fallback";
import type { AiNarrative, Narrative } from "@/lib/report/narrative";
import { explainsNumber, NUMBER_RE, unexplainedNumbers } from "@/lib/report/numbers";
import { NarrativeValidator, validateNarrative } from "@/lib/report/validate";
import type { AnalysisResult } from "@/types/analysis";

import { claim, fixtureResult, validMsNarrative } from "../helpers/analysis";
import { SnapshotBuilder } from "../helpers/dataset";

/**
 * Adversarial tests for the evidence validator. Tests prefixed "regression:" were
 * bypasses or false rejections found during review; they are fixed and must stay fixed.
 */

const result = () => fixtureResult("vercel_ms");
const LARGE_SHA = "bf543051d5fbb5f4c84f8ded6ae5961b8544c155";

function check(
  text: string,
  ids: string[] = ["commit-001"],
  kind: "observation" | "interpretation" = "observation",
  r: AnalysisResult = result(),
  authorNames: string[] = ["Jane Doe", "jdoe"],
) {
  return new NarrativeValidator(r, { authorNames }).checkClaim(claim(text, ids, kind), {
    requireCitation: true,
  });
}

const accepted = (text: string, ids?: string[], kind?: "observation" | "interpretation") =>
  check(text, ids, kind).claim !== null;

describe("sanity: the probes below are only interesting because these hold", () => {
  it("rejects a plain invented number and accepts grounded ones", () => {
    expect(accepted("The largest change touched 98765 lines.")).toBe(false);
    expect(accepted("The largest change touched 1321 lines.")).toBe(true);
    expect(accepted("The window covers 150 commits.")).toBe(true);
  });

  it("rejects a fabricated SHA with digits", () => {
    expect(accepted("Commit deadbeef12 was large.")).toBe(false);
  });

  it("rejects a contributor name and a URL", () => {
    expect(accepted("Jane Doe wrote it.")).toBe(false);
    expect(accepted("See https://x.example.")).toBe(false);
  });
});

describe("numbers: smuggling ungrounded values", () => {
  it.each([
    ["fullwidth digits", "The largest change touched ９８７６５ lines."],
    ["arabic-indic digits", "The largest change touched ٩٨٧٦٥ lines."],
    ["superscript digits", "The largest change touched ⁹⁸⁷ lines."],
  ])("regression: rejects non-ASCII %s", (_label, text) => {
    expect(accepted(text)).toBe(false);
  });

  it("regression: rejects scientific notation (1e6)", () => {
    expect(accepted("The largest change touched 1e6 lines.")).toBe(false);
  });

  it("regression: rejects numbers glued to a unit or suffix (98765lines, 50x, 3k)", () => {
    expect(accepted("The largest change touched 98765lines.")).toBe(false);
    expect(accepted("Commits grew 50x over the window.")).toBe(false);
    expect(accepted("The largest change touched 3k lines.")).toBe(false);
  });

  it("regression: rejects the second half of a hyphenated range (150-98765)", () => {
    expect(accepted("The window covers 150-98765 commits.")).toBe(false);
  });

  it("regression: rejects digit groups separated by underscores (98_765)", () => {
    expect(accepted("The largest change touched 98_765 lines.")).toBe(false);
  });

  it("regression: rejects a thousands-separated number whose groups are each grounded (150,150)", () => {
    // 150 is the window size; 150,150 is an invented total.
    expect(accepted("The largest change touched 150,150 lines.")).toBe(false);
  });

  it("regression: rejects a thin-space-grouped number whose groups are each grounded", () => {
    expect(accepted("The largest change touched 150 150 lines.")).toBe(false);
  });

  // Known limitation (docs/ai-analyst.md): numbers spelled out in words are not parsed.
  it("known limitation: numbers written as words are not checked", () => {
    expect(accepted("The largest change touched ninety thousand lines.")).toBe(true);
  });

  it("rejects negative versions of grounded numbers", () => {
    expect(accepted("The window covers -150 commits.")).toBe(false);
  });

  it("rejects numbers prefixed with currency, tilde, hash or a unicode minus", () => {
    expect(accepted("It cost $98765.")).toBe(false);
    expect(accepted("About ~98765 lines.")).toBe(false);
    expect(accepted("Issue #98765 was cited.")).toBe(false);
    expect(accepted("A delta of −98765 lines.")).toBe(false);
  });

  it("rejects digit fractions with an ungrounded part", () => {
    expect(accepted("Score 150/98765.")).toBe(false);
  });

  it("rejects dates written in slash or dotted form with an invented year", () => {
    expect(accepted("Work began on 2001/02/03.")).toBe(false);
  });

  it("explainsNumber handles NaN and an empty pool", () => {
    expect(explainsNumber(Number.NaN, [Number.NaN])).toBe(false);
    expect(explainsNumber(5, [])).toBe(false);
    expect(unexplainedNumbers("", [1])).toEqual([]);
  });

  it("NUMBER_RE is linear on long digit runs and dotted chains", () => {
    const inputs = [
      "1".repeat(500) + "x",
      "1.".repeat(250),
      "-1".repeat(250),
      "1/".repeat(250),
      "9".repeat(499) + "/",
    ];
    const start = performance.now();
    for (const s of inputs)
      expect(Array.from(s.matchAll(NUMBER_RE)).length).toBeGreaterThanOrEqual(0);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe("SHAs: smuggling fabricated commit ids", () => {
  it("regression: rejects a fabricated all-letter SHA (deadbeefcafe)", () => {
    expect(accepted("Commit deadbeefcafe was large.")).toBe(false);
  });

  it("regression: rejects a fabricated SHA split by a zero-width space", () => {
    expect(accepted("Commit dead\u200bbeef12 was large.")).toBe(false);
  });

  it("regression: rejects a fabricated hex token longer than 40 characters", () => {
    expect(accepted(`Commit ${"deadbeef12".repeat(5)} was large.`)).toBe(false);
  });

  it("rejects a fabricated SHA in uppercase or followed by punctuation", () => {
    expect(accepted("Commit DEADBEEF12 was large.")).toBe(false);
    expect(accepted("Commit (deadbeef12) was large.")).toBe(false);
    expect(accepted("Commit deadbeef12: was large.")).toBe(false);
  });

  it("accepts the full cited SHA in uppercase", () => {
    expect(accepted(`Commit ${LARGE_SHA.toUpperCase()} was large.`)).toBe(true);
  });

  it("rejects a cited SHA with extra characters appended", () => {
    expect(accepted(`Commit ${LARGE_SHA.slice(0, 10)}99 was large.`)).toBe(false);
  });
});

describe("paths: smuggling ungrounded files", () => {
  it("rejects Windows-style paths that end in a known extension", () => {
    expect(accepted("src\\secret\\keys.ts changed often.", ["hotspot-001"])).toBe(false);
  });

  it("regression: rejects an uncited path that merely contains a cited path (src/index.tsx)", () => {
    // hotspot-001 cites src/index.ts; literal stripping leaves "x" behind.
    expect(accepted("src/index.tsx changed in 15 commits.", ["hotspot-001"])).toBe(false);
  });

  it("regression: rejects an uncited path that ends with a cited path (old-src/index.ts)", () => {
    expect(accepted("old-src/index.ts changed in 15 commits.", ["hotspot-001"])).toBe(false);
  });

  it("regression: rejects file names with extensions outside the allow-list (.env, .pem, .xml)", () => {
    expect(accepted("The secrets.env file changed often.", ["hotspot-001"])).toBe(false);
    expect(accepted("The server.pem file changed often.", ["hotspot-001"])).toBe(false);
    expect(accepted("The pom.xml file changed often.", ["hotspot-001"])).toBe(false);
  });

  it("rejects a path inside a markdown link", () => {
    expect(accepted("See [keys](src/secret/keys.ts).", ["hotspot-001"])).toBe(false);
  });

  it("rejects an uppercase variant of an uncited file", () => {
    expect(accepted("CONFIG.YAML changed often.", ["hotspot-001"])).toBe(false);
  });

  it("is fast on pathological slash and dot runs", () => {
    const inputs = [
      "a/".repeat(250),
      "a.".repeat(250) + "!",
      "aa.".repeat(166) + "t",
      "-".repeat(500),
      "@/".repeat(250),
      `${"a".repeat(498)}.t`,
    ];
    const v = new NarrativeValidator(result(), { authorNames: ["Jane Doe"] });
    const start = performance.now();
    for (const text of inputs) v.checkClaim(claim(text, ["commit-001"]), { requireCitation: true });
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("links, emails and names", () => {
  it("regression: rejects a bare domain link without a scheme", () => {
    expect(accepted("Read more at evil-example.com today.")).toBe(false);
  });

  it("regression: rejects non-http schemes (ftp://, javascript:)", () => {
    expect(accepted("Mirror at ftp://evil.example today.")).toBe(false);
    expect(accepted("Click javascript:alert(1) today.")).toBe(false);
  });

  it("regression: rejects an email address", () => {
    expect(accepted("Questions go to jane@example.com today.")).toBe(false);
  });

  it("rejects an uppercase scheme", () => {
    expect(accepted("See HTTPS://evil.example now.")).toBe(false);
  });

  it("rejects a contributor login with @ or a possessive", () => {
    expect(accepted("Most work came from @jdoe.")).toBe(false);
    expect(accepted("jdoe's commits were large.")).toBe(false);
  });

  it("regression: rejects a contributor name split by a zero-width space", () => {
    expect(accepted("Ja\u200bne Doe wrote the large commit.")).toBe(false);
  });

  it("regression: rejects a contributor name with a non-breaking or double space", () => {
    expect(accepted("Jane Doe wrote the large commit.")).toBe(false);
    expect(accepted("Jane  Doe wrote the large commit.")).toBe(false);
  });

  it("regression: rejects a contributor name written with a Cyrillic homoglyph", () => {
    // U+0430 CYRILLIC SMALL LETTER A renders identically to "a".
    expect(accepted("Jаne Doe wrote the large commit.")).toBe(false);
  });

  it("regression: rejects zero-width and directional marks (U+200B, U+200E, U+061C, U+FEFF)", () => {
    for (const ch of ["\u200b", "\u200e", "\u200f", "؜", "\ufeff", " "]) {
      expect(accepted(`A commit${ch} was large.`), JSON.stringify(ch)).toBe(false);
    }
  });

  it("handles names with regex metacharacters and ignores names shorter than 3 chars", () => {
    const v = new NarrativeValidator(result(), { authorNames: ["a.b+c (bot)", "Al", " "] });
    expect(
      v.checkClaim(claim("Commit by a.b+c (bot) was large.", ["commit-001"]), {
        requireCitation: true,
      }).claim,
    ).toBeNull();
    expect(
      v.checkClaim(claim("All changes were large.", ["commit-001"]), { requireCitation: true })
        .claim,
    ).not.toBeNull();
  });
});

describe("tone and hedging", () => {
  it("regression: rejects morphological variants of blocked insults (stupidity, sloppiness)", () => {
    expect(accepted("The stupidity of this module shows in the history.")).toBe(false);
    expect(accepted("The sloppiness of this module shows in the history.")).toBe(false);
  });

  it("regression: rejects an insult written with a Cyrillic homoglyph", () => {
    // U+0455 CYRILLIC SMALL LETTER DZE looks like "s".
    expect(accepted("The code is ѕtupid.")).toBe(false);
  });

  it("regression: does not treat the month 'May' as a hedge", () => {
    expect(
      accepted(
        "In May this file became the main source of every bug.",
        ["hotspot-001"],
        "interpretation",
      ),
    ).toBe(false);
  });

  it("rejects the state-of-mind pattern across newlines and tabs", () => {
    expect(accepted("The maintainers didn't\n\tcare about tests.")).toBe(false);
  });

  it("tone and name regexes are fast on 500-char adversarial inputs", () => {
    const v = new NarrativeValidator(result(), {
      authorNames: Array.from({ length: 200 }, (_, i) => `author${i} name`),
    });
    const inputs = [
      "didn't ".repeat(70),
      "the developer ".repeat(35),
      "author1 ".repeat(60),
      " ".repeat(500),
      "may ".repeat(125),
    ];
    const start = performance.now();
    for (const text of inputs) {
      v.checkClaim(claim(text.slice(0, 500), ["commit-001"], "interpretation"), {
        requireCitation: true,
      });
    }
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("era labels", () => {
  it.each([
    ["digits", "Version 2"],
    ["path-like dots", "src.index"],
    ["leading space", " Early"],
    ["zero-width", "Early\u200bdays"],
    ["emoji", "Early \u{1F600}"],
  ])("rejects %s", (_l, label) => {
    expect(new NarrativeValidator(result()).checkEraLabel({ eraIndex: 0, label })).not.toEqual([]);
  });

  it("rejects a contributor name as an era label", () => {
    const v = new NarrativeValidator(result(), { authorNames: ["Jane Doe"] });
    expect(v.checkEraLabel({ eraIndex: 0, label: "Jane Doe era" })).toContain(
      "mentions a contributor by name",
    );
  });

  it("regression: rejects a negative era index (defence in depth; zod blocks it upstream)", () => {
    expect(
      new NarrativeValidator(result()).checkEraLabel({ eraIndex: -1, label: "Early" }),
    ).not.toEqual([]);
  });
});

describe("confidence clamping", () => {
  it("never raises confidence above the model's own claim", () => {
    const out = new NarrativeValidator(result()).checkClaim(
      { ...claim("1 commit was large.", ["commit-001"]), confidence: "low" },
      { requireCitation: true },
    );
    expect(out.claim?.confidence).toBe("low");
  });

  it("deduplicates repeated citations", () => {
    const out = check("1 commit was large.", ["commit-001", "commit-001", "commit-001"]);
    expect(out.claim?.findingIds).toEqual(["commit-001"]);
  });

  it("an unknown id next to a valid one still rejects the claim", () => {
    expect(accepted("1 commit was large.", ["commit-001", "commit-999"])).toBe(false);
  });

  it("an id that is a prototype key is unknown", () => {
    expect(accepted("1 commit was large.", ["__proto__"])).toBe(false);
    expect(accepted("1 commit was large.", ["constructor"])).toBe(false);
  });
});

describe("validateNarrative accounting", () => {
  it("reports the real index for executiveSummary/roast and counts every claim", () => {
    const ai = validMsNarrative();
    ai.roast = claim("The code is garbage.", ["commit-001"]);
    const v = validateNarrative(ai, result());
    expect(v.droppedClaims).toBe(1);
    expect(v.issues).toEqual([expect.objectContaining({ section: "roast", index: 0 })]);
  });

  it("is deterministic", () => {
    const ai = validMsNarrative();
    ai.observations.push(claim("src/secret.ts changed in 99 commits.", ["hotspot-001"]));
    expect(validateNarrative(ai, result())).toEqual(validateNarrative(ai, result()));
  });

  it("does not mutate its inputs", () => {
    const ai = validMsNarrative();
    const before = JSON.stringify(ai);
    const r = result();
    const rBefore = JSON.stringify(r);
    validateNarrative(ai, r, { authorNames: ["Jane Doe"] });
    expect(JSON.stringify(ai)).toBe(before);
    expect(JSON.stringify(r)).toBe(rBefore);
  });
});

/** Same helper as fallback.test.ts: the fallback must pass the same validator as AI text. */
function revalidate(n: Narrative, r: AnalysisResult, authorNames: string[]) {
  const ai: AiNarrative = {
    ...n,
    archetypeExplanation: n.archetypeExplanation ?? n.executiveSummary,
    roast: n.roast ?? n.executiveSummary,
  };
  return validateNarrative(ai, r, { authorNames });
}

function authorsOf(b: SnapshotBuilder) {
  return b.build().commits.flatMap((c) => [c.authorName, c.authorLogin ?? ""]);
}

describe("fallback: false rejections of engine text", () => {
  it("regression: passes the validator when the repository owner is also a contributor", () => {
    // A personal repository: owner "jdoe" commits to jdoe/widgets. The summary names the repo.
    const b = new SnapshotBuilder({ fullName: "jdoe/widgets" });
    b.many(30, (i) => ({
      author: "Jane Doe",
      login: "jdoe",
      message: i % 2 ? "fix" : `feat: thing ${i}`,
      files: [["src/core.ts", "modified", 20, 3]],
    }));
    const r = analyzeSnapshot(b.build());
    expect(revalidate(buildFallbackNarrative(r), r, authorsOf(b)).issues).toEqual([]);
  });

  it("regression: passes the validator when the repository name ends in a file-like suffix (owner/chart.js)", () => {
    const b = new SnapshotBuilder({ fullName: "acme/chart.js" });
    b.many(30, (i) => ({
      message: `feat: thing ${i}`,
      files: [["src/core.ts", "modified", 20, 3]],
    }));
    const r = analyzeSnapshot(b.build());
    expect(revalidate(buildFallbackNarrative(r), r, []).issues).toEqual([]);
  });

  it("regression: passes the validator when a repository name looks like a SHA (acme/cafe1234)", () => {
    const b = new SnapshotBuilder({ fullName: "acme/cafe1234" });
    b.many(30, (i) => ({
      message: `feat: thing ${i}`,
      files: [["src/core.ts", "modified", 20, 3]],
    }));
    const r = analyzeSnapshot(b.build());
    expect(revalidate(buildFallbackNarrative(r), r, []).issues).toEqual([]);
  });

  it("passes the validator for a hotspot file whose name contains digits and dots", () => {
    const b = new SnapshotBuilder();
    b.many(40, (i) => ({
      message: i % 2 ? "fix" : "final",
      files: [[i % 3 ? "src/v2.1/parser-3.test.ts" : `src/m${i}.ts`, "modified", 30, 5]],
    }));
    const r = analyzeSnapshot(b.build());
    expect(revalidate(buildFallbackNarrative(r), r, authorsOf(b)).issues).toEqual([]);
  });

  it("is byte-identical across runs for a synthetic repository", () => {
    const b = new SnapshotBuilder();
    b.many(25, (i) => ({
      message: i % 2 ? "wip" : "fix",
      files: [["src/a.ts", "modified", 9, 1]],
    }));
    const r = analyzeSnapshot(b.build());
    expect(JSON.stringify(buildFallbackNarrative(r))).toBe(
      JSON.stringify(buildFallbackNarrative(analyzeSnapshot(b.build()))),
    );
  });
});
