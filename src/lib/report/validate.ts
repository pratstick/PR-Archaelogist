import type { AnalysisResult, Confidence, Finding } from "@/types/analysis";

import {
  type AiNarrative,
  ARCHETYPE_CITATION,
  type Claim,
  type ClaimInput,
  type EraLabel,
} from "./narrative";
import { collectNumbers, explainsNumber, NUMBER_RE } from "./numbers";

/**
 * Evidence validation for AI-written claims. Pure and adversarially tested.
 *
 * A claim survives only if everything factual in it is grounded in what it cites:
 * - every cited id exists ("archetype" only when an archetype was assigned);
 * - every SHA-like token prefixes a SHA in the cited findings' evidence;
 * - every path-like token is a cited path, directory or branch (or a cited file's name);
 * - every number matches a cited metric or an analysis-level metric;
 * - every full date appears in the analysis;
 * - the tone rules hold: no insults, no claims about intent or feelings, no names, no links;
 * - interpretations are hedged.
 * Confidence is clamped to the weakest cited finding, and to "medium" for heuristics.
 */

export interface ValidatedNarrative {
  executiveSummary: Claim | null;
  archetypeExplanation: Claim | null;
  observations: Claim[];
  strengths: Claim[];
  risks: Claim[];
  recommendations: Claim[];
  roast: Claim | null;
  eraLabels: EraLabel[];
}

export interface ValidationIssue {
  section: string;
  index: number;
  reasons: string[];
}

export interface ValidationResult {
  narrative: ValidatedNarrative;
  issues: ValidationIssue[];
  totalClaims: number;
  droppedClaims: number;
}

export interface ValidationOptions {
  /** Contributor names and logins; claims must never mention people. */
  authorNames?: readonly string[];
}

const CONFIDENCE_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
const BY_RANK: Confidence[] = ["low", "medium", "high"];

const SHA_RE = /\b[0-9a-f]{6,}\b/gi;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
/** Path-like tokens: anything with a slash, or a dotted name (file.ext, .env, a.b.c). */
const PATHISH_RE = /(?<![\w./@-])(?:[\w@.-]+(?:\/[\w@.-]*)+|\.?[\w-]+(?:\.[\w-]+)+)/g;
/** Well-known files without an extension. */
const BARE_FILE_RE =
  /\b(?:Dockerfile|Makefile|Jenkinsfile|Procfile|Gemfile|Rakefile|Vagrantfile|CODEOWNERS|Containerfile)\b/g;
/** Numbers written with thousands separators ("1,500"). */
const GROUPED_NUMBER_RE = /(?<![\w.,])-?\d{1,3}(?:,\d{3})+(?![\d,])/g;
/** Numbers glued to a unit or suffix ("500k", "10x", "100ms", "3rd"). */
const SUFFIXED_NUMBER_RE = /(?<![\w./-])-?\d+(?:\.\d+)?(?=[a-z_]+)/gi;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|mailto|data|file):(?!\s)|\bwww\.\w/i;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
/** Non-ASCII decimal digits (Arabic-Indic and others) that the number checks cannot read. */
const FOREIGN_DIGIT_RE = /(?![0-9])\p{Nd}/u;
/** Digit groups separated by thin or non-breaking spaces ("150 150"); checked before NFKC. */
const SPACED_GROUP_RE = /\d[\u00a0\u2007\u2009\u202f]\d/;
const SCIENTIFIC_RE = /(?<![\w.])\d+(?:\.\d+)?e[+-]?\d+\b/i;
/** Numbers scaled by a suffix ("3k", "50x", "2M"): the model must copy values, not rescale them. */
const MAGNITUDE_RE = /(?<![\w.])\d+(?:\.\d+)?\s?(?:k|m|bn|x)\b/i;
const CONTROL_RE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/** Technology names and abbreviations that look like file names or paths. */
const ALLOWED_FILE_LIKE = new Set([
  "e.g",
  "i.e",
  "and/or",
  "either/or",
  "read/write",
  "input/output",
  "i/o",
  "ci/cd",
  "on/off",
  "yes/no",
  "pros/cons",
  "client/server",
  "add/remove",
  "node.js",
  "next.js",
  "vue.js",
  "react.js",
  "express.js",
  "nuxt.js",
  "three.js",
  "d3.js",
]);

const TONE_RULES: [RegExp, string][] = [
  [
    /\b(stupid\w*|idiot\w*|dumb|moron\w*|lazy|lazi\w*|incompeten\w*|clueless|pathetic\w*|amateur\w*|careless\w*|slopp\w*|garbage|trash|disgusting|terrible|awful|worthless|useless|lame|noob\w*)\b/i,
    "insulting language",
  ],
  [
    /\b(?:doesn'?t|does not|didn'?t|did not|don'?t|never)\s+(?:care|bother|know|understand|think)\b/i,
    "claim about a person's state of mind",
  ],
  [
    /\b(gave up|giving up|burn(?:ed|t)?[- ]?out|burnout|panick?(?:ed|ing|y)?|desperat\w*|frustrat\w*|angry|anxious|ashamed|embarrass\w*|deliberately|intentionally|on purpose|clearly wanted|was trying to hide)\b/i,
    "claim about intent or feelings",
  ],
  [
    /\b(?:the|this|these|their)\s+(?:developer|author|maintainer|programmer|engineer|dev|contributor|team)s?\s+(?:is|was|are|were|seems?|must be)\b/i,
    "judgement of people",
  ],
];

const HEDGE_RE =
  /\b(may|might|could|can|suggests?|suggesting|likely|possibly|perhaps|appears?|seems?|often|tends?|potentially|indicates?)\b/i;

interface Grounding {
  shas: string[];
  literals: string[];
  basenames: Set<string>;
  numbers: number[];
  dates: Set<string>;
  minConfidence: Confidence;
  heuristic: boolean;
}

/** Names that are also ordinary words or path segments; never treated as contributor names. */
const NAME_STOPWORDS = new Set(
  "test tests src dev admin root user users bot main master github unknown code docs build release web app api core team none null anonymous fix update init readme commit commits merge data server client lib node dist config chore feat feature bug".split(
    " ",
  ),
);

/** Words mixing Latin with Cyrillic or Greek letters are homoglyph tricks ("stupid" with a Cyrillic s). */
function isMixedScript(word: string): boolean {
  return /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word);
}

/** "May" the month is not a hedge: drop month uses before looking for hedging words. */
function withoutMonthMay(text: string): string {
  return text.replace(
    /\b(?:[Ii]n|[Dd]uring|[Ss]ince|[Oo]f|[Uu]ntil|[Bb]y|[Ff]rom|[Ee]arly|[Ll]ate|[Mm]id)\s+May\b|\bMay\s+\d/g,
    " ",
  );
}
function basename(path: string): string {
  return path.slice(path.replace(/\/$/, "").lastIndexOf("/") + 1).replace(/\/$/, "");
}

export class NarrativeValidator {
  private readonly findings: Map<string, Finding>;
  private readonly globalNumbers: number[];
  private readonly analysisDates: Set<string>;
  private readonly names: RegExp | null;
  /** Matches the repository's own "owner/name", which is not a reference to a person. */
  private readonly repoNamePattern: string;

  constructor(
    private readonly result: AnalysisResult,
    options: ValidationOptions = {},
  ) {
    this.findings = new Map(result.findings.map((f) => [f.id, f]));
    this.repoNamePattern = result.repo.fullName.replace(/[^\w/-]/g, (c) => `[${c}]`);
    this.globalNumbers = [
      ...collectNumbers(result.metrics, new Set(["buckets"])),
      ...collectNumbers(result.timeline),
      result.window.commits,
      result.findings.length,
      result.timeline.length,
    ];
    this.analysisDates = new Set([
      result.referenceTime.slice(0, 10),
      ...result.timeline.flatMap((e) => [e.startDate, e.endDate]),
    ]);
    const names = [
      ...new Set(
        (options.authorNames ?? [])
          .map((n) => n.normalize("NFKC").trim().replace(/\s+/g, " "))
          .filter((n) => n.length >= 3 && !NAME_STOPWORDS.has(n.toLowerCase())),
      ),
    ]
      .sort((a, b) => b.length - a.length)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      // Any run of whitespace between name parts ("Jane  Doe", NBSP after NFKC).
      .map((n) => n.replace(/ /g, "\\s+"));
    this.names =
      names.length > 0 ? new RegExp(`(?<![\\w])(?:${names.join("|")})(?![\\w])`, "i") : null;
  }

  private grounding(ids: readonly string[]): Grounding {
    const g: Grounding = {
      shas: [],
      literals: [],
      basenames: new Set(),
      numbers: [...this.globalNumbers],
      dates: new Set(this.analysisDates),
      minConfidence: "high",
      heuristic: false,
    };
    const lower = (c: Confidence) => {
      if (CONFIDENCE_RANK[c] < CONFIDENCE_RANK[g.minConfidence]) g.minConfidence = c;
    };
    for (const id of ids) {
      if (id === ARCHETYPE_CITATION) {
        const a = this.result.archetype;
        if (!a) continue;
        g.numbers.push(a.score, ...Object.values(a.scores), ...Object.values(a.features));
        for (const d of a.drivers) g.numbers.push(d.value, d.weight, d.contribution);
        lower(a.confidence);
        g.heuristic = true;
        continue;
      }
      const f = this.findings.get(id);
      if (!f) continue;
      g.shas.push(...f.evidence.commitShas.map((s) => s.toLowerCase()));
      const paths = [
        ...f.evidence.filePaths,
        ...(f.evidence.directories ?? []),
        ...(f.evidence.branches ?? []),
      ];
      for (const p of paths) {
        g.literals.push(p);
        if (p.endsWith("/")) g.literals.push(p.slice(0, -1));
        g.basenames.add(basename(p).toLowerCase());
      }
      for (const value of Object.values(f.evidence.metrics)) {
        if (typeof value === "number") g.numbers.push(value);
        else {
          g.literals.push(value);
          if (/^\d{4}-\d{2}-\d{2}$/.test(value)) g.dates.add(value);
        }
      }
      lower(f.confidence);
      if (f.isHeuristic) g.heuristic = true;
    }
    g.literals = [...new Set(g.literals)]
      .filter((l) => l.length > 0)
      .sort((a, b) => b.length - a.length);
    return g;
  }

  /** Returns the accepted claim (confidence clamped) or the reasons it was rejected. */
  checkClaim(
    input: ClaimInput,
    rules: { requireCitation: boolean; requireArchetype?: boolean },
  ): { claim: Claim; reasons: [] } | { claim: null; reasons: string[] } {
    const reasons: string[] = [];
    const ids = [...new Set(input.findingIds)];
    for (const id of ids) {
      if (id === ARCHETYPE_CITATION ? !this.result.archetype : !this.findings.has(id)) {
        reasons.push(`unknown citation "${id.slice(0, 40)}"`);
      }
    }
    if (rules.requireCitation && ids.length === 0) reasons.push("cites no findings");
    if (rules.requireArchetype && !ids.includes(ARCHETYPE_CITATION))
      reasons.push("does not cite the archetype");

    const g = this.grounding(ids);
    // NFKC folds fullwidth digits and letters ("１５００", "ｓｒｃ") into ASCII before any check.
    const original = input.text.normalize("NFKC");
    if (CONTROL_RE.test(original))
      reasons.push("contains control or direction-override characters");
    if (SPACED_GROUP_RE.test(input.text)) reasons.push("number grouped with special spaces");
    if (EMAIL_RE.test(original)) reasons.push("contains an email address");
    if (FOREIGN_DIGIT_RE.test(original)) reasons.push("contains non-ASCII digits");
    if (SCIENTIFIC_RE.test(original)) reasons.push("contains a number in scientific notation");
    if (MAGNITUDE_RE.test(original)) reasons.push("contains a rescaled number (k, M, x)");
    if (original.split(/\s+/).some(isMixedScript)) reasons.push("mixes alphabets within a word");
    if (URL_RE.test(original)) reasons.push("contains a link");
    for (const [re, reason] of TONE_RULES) if (re.test(original)) reasons.push(reason);
    if (input.kind === "interpretation" && !HEDGE_RE.test(withoutMonthMay(original)))
      reasons.push("interpretation is not hedged");

    // Paths and files: every token must exactly match cited evidence (checked on the full text,
    // so nothing can hide behind a cited prefix such as "feature/login/secret.ts").
    for (const match of original.matchAll(PATHISH_RE)) {
      const token = match[0].replace(/\.+$/, "");
      if (/^-?\d+(?:\.\d+)*$/.test(token)) continue; // decimals and versions: numbers below
      if (/^\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)+$/.test(token)) {
        // Digit fractions ("3/5", "100/100") are numbers: every part must be grounded.
        for (const part of token.split("/")) {
          if (!explainsNumber(Number(part), g.numbers))
            reasons.push(`number ${part} is not supported by the cited evidence`);
        }
        continue;
      }
      if (!this.isGroundedPath(token, g)) {
        reasons.push(`path "${token.slice(0, 80)}" is not in the cited evidence`);
      }
    }
    for (const match of original.matchAll(BARE_FILE_RE)) {
      if (!g.basenames.has(match[0].toLowerCase()))
        reasons.push(`file "${match[0]}" is not in the cited evidence`);
    }

    // Cited literals (paths, branches, string metrics) and the repository name are grounded text.
    let text = original;
    for (const literal of g.literals) text = text.split(literal).join(" ");
    text = text.replace(new RegExp(this.repoNamePattern, "gi"), " ");
    if (this.names?.test(text)) reasons.push("mentions a contributor by name");

    for (const match of text.matchAll(SHA_RE)) {
      const token = match[0].toLowerCase();
      if (token.length > 40) {
        reasons.push("contains an over-long hex token");
        continue;
      }
      // Letter-only hex ("deadbeefcafe") counts from 8 characters; shorter ones are words ("decade").
      if (!/[a-f]/.test(token) || (!/\d/.test(token) && token.length < 8)) continue;
      if (!g.shas.some((sha) => sha.startsWith(token)))
        reasons.push(`SHA "${token}" is not in the cited evidence`);
    }
    text = text.replace(SHA_RE, (token) =>
      /[a-f]/i.test(token) && (/\d/.test(token) || token.length >= 8) ? " " : token,
    );
    // Remove path-like tokens; their numeric parts were judged above.
    text = text.replace(PATHISH_RE, (token) => (/^-?\d+(?:\.\d+)*\.?$/.test(token) ? token : " "));

    const years = new Set([...g.dates].map((d) => Number(d.slice(0, 4))));
    for (const match of text.matchAll(DATE_RE)) {
      if (!g.dates.has(match[0])) reasons.push(`date ${match[0]} does not appear in the analysis`);
    }
    text = text.replace(DATE_RE, " ");
    // Ranges ("150-200"): split so both ends are checked.
    text = text.replace(/(\d)-(?=\d)/g, "$1 ");
    const checkNumber = (raw: string, n: number) => {
      if (!years.has(n) && !explainsNumber(n, g.numbers))
        reasons.push(`number ${raw} is not supported by the cited evidence`);
    };
    for (const match of text.matchAll(GROUPED_NUMBER_RE))
      checkNumber(match[0], Number(match[0].replace(/,/g, "")));
    text = text.replace(GROUPED_NUMBER_RE, " ");
    for (const match of text.matchAll(SUFFIXED_NUMBER_RE)) checkNumber(match[0], Number(match[0]));
    for (const match of text.matchAll(NUMBER_RE)) checkNumber(match[0], Number(match[0]));

    if (reasons.length > 0) return { claim: null, reasons: [...new Set(reasons)] };

    let cap = ids.length > 0 ? g.minConfidence : "medium";
    if (g.heuristic && CONFIDENCE_RANK[cap] > CONFIDENCE_RANK.medium) cap = "medium";
    const confidence =
      BY_RANK[Math.min(CONFIDENCE_RANK[input.confidence], CONFIDENCE_RANK[cap])] ?? "low";
    return {
      claim: { text: input.text, kind: input.kind, findingIds: ids, confidence, source: "ai" },
      reasons: [],
    };
  }

  /** A cited path, directory, branch or basename; or a parent directory of a cited path. */
  private isGroundedPath(token: string, g: Grounding): boolean {
    const lower = token.toLowerCase();
    if (ALLOWED_FILE_LIKE.has(lower) || g.basenames.has(lower)) return true;
    if (lower === this.result.repo.fullName.toLowerCase()) return true;
    const bare = token.replace(/\/$/, "");
    return g.literals.some(
      (l) => l === token || l === bare || l === `${bare}/` || l.startsWith(`${bare}/`),
    );
  }

  checkEraLabel(label: EraLabel): string[] {
    const reasons: string[] = [];
    if (label.eraIndex < 0 || label.eraIndex >= this.result.timeline.length)
      reasons.push("unknown era");
    if (!/^[\p{L}][\p{L} '&,/-]{0,39}$/u.test(label.label))
      reasons.push("label must be plain words");
    for (const [re, reason] of TONE_RULES) if (re.test(label.label)) reasons.push(reason);
    if (this.names?.test(label.label)) reasons.push("mentions a contributor by name");
    return reasons;
  }
}

export function validateNarrative(
  ai: AiNarrative,
  result: AnalysisResult,
  options: ValidationOptions = {},
): ValidationResult {
  const validator = new NarrativeValidator(result, options);
  const issues: ValidationIssue[] = [];
  let total = 0;

  const one = (
    section: string,
    input: ClaimInput,
    rules: Parameters<NarrativeValidator["checkClaim"]>[1],
  ) => {
    total++;
    const checked = validator.checkClaim(input, rules);
    if (!checked.claim) issues.push({ section, index: 0, reasons: checked.reasons });
    return checked.claim;
  };
  const many = (section: string, inputs: readonly ClaimInput[], requireCitation: boolean) =>
    inputs.flatMap((input, index) => {
      total++;
      const checked = validator.checkClaim(input, { requireCitation });
      if (checked.claim) return [checked.claim];
      issues.push({ section, index, reasons: checked.reasons });
      return [];
    });

  const seenEras = new Set<number>();
  const eraLabels = ai.eraLabels.filter((label, index) => {
    const reasons = validator.checkEraLabel(label);
    if (seenEras.has(label.eraIndex)) reasons.push("duplicate era");
    if (reasons.length > 0) {
      issues.push({ section: "eraLabels", index, reasons });
      return false;
    }
    seenEras.add(label.eraIndex);
    return true;
  });

  const narrative: ValidatedNarrative = {
    executiveSummary: one("executiveSummary", ai.executiveSummary, { requireCitation: false }),
    archetypeExplanation: result.archetype
      ? one("archetypeExplanation", ai.archetypeExplanation, {
          requireCitation: true,
          requireArchetype: true,
        })
      : null,
    observations: many("observations", ai.observations, true),
    strengths: many("strengths", ai.strengths, false),
    risks: many("risks", ai.risks, true),
    recommendations: many("recommendations", ai.recommendations, false),
    roast: one("roast", ai.roast, { requireCitation: false }),
    eraLabels: eraLabels.map((l) => ({ eraIndex: l.eraIndex, label: l.label.trim() })),
  };

  return {
    narrative,
    issues,
    totalClaims: total,
    droppedClaims: issues.filter((i) => i.section !== "eraLabels").length,
  };
}
