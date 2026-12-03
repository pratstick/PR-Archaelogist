import { z } from "zod";

/**
 * The narrative layer of a report: short claims that interpret engine findings. The AI analyst
 * produces it (validated by validate.ts), or fallback.ts builds it deterministically.
 */

/** Special citation for claims about the archetype classification. */
export const ARCHETYPE_CITATION = "archetype";

export const claimSchema = z.object({
  text: z.string().trim().min(1).max(500),
  kind: z.enum(["observation", "interpretation"]),
  /** Finding ids ("hotspot-001") or "archetype". */
  findingIds: z.array(z.string().max(40)).max(8),
  confidence: z.enum(["low", "medium", "high"]),
});

export const eraLabelSchema = z.object({
  eraIndex: z.number().int().min(0).max(100),
  label: z.string().trim().min(1).max(40),
});

/** What the model must return. Bounds are enforced here, after the model responds. */
export const aiNarrativeSchema = z.object({
  executiveSummary: claimSchema,
  archetypeExplanation: claimSchema,
  observations: z.array(claimSchema).max(6),
  strengths: z.array(claimSchema).max(4),
  risks: z.array(claimSchema).max(5),
  recommendations: z.array(claimSchema).max(5),
  roast: claimSchema,
  eraLabels: z.array(eraLabelSchema).max(20),
});

export type ClaimInput = z.infer<typeof claimSchema>;
export type AiNarrative = z.infer<typeof aiNarrativeSchema>;

export type ClaimSource = "ai" | "engine";

export interface Claim extends ClaimInput {
  /** "ai" for validated model output, "engine" for deterministic fallback text. */
  source: ClaimSource;
}

export interface EraLabel {
  eraIndex: number;
  label: string;
}

/** The narrative shown in a report. Every claim has passed validation or is engine-written. */
export interface Narrative {
  executiveSummary: Claim;
  archetypeExplanation: Claim | null;
  observations: Claim[];
  strengths: Claim[];
  risks: Claim[];
  recommendations: Claim[];
  roast: Claim | null;
  eraLabels: EraLabel[];
}

export type AiStatus = "ok" | "partial" | "fallback" | "disabled";

/** Stored as Analysis.aiSummary. */
export interface StoredNarrative {
  narrative: Narrative;
  aiStatus: AiStatus;
  /** Claims the validator dropped from the accepted model response. */
  droppedClaims: number;
  attempts: number;
  model: string | null;
}

const storedClaimSchema = claimSchema.extend({ source: z.enum(["ai", "engine"]) });

export const storedNarrativeSchema = z.object({
  narrative: z.object({
    executiveSummary: storedClaimSchema,
    archetypeExplanation: storedClaimSchema.nullable(),
    observations: z.array(storedClaimSchema),
    strengths: z.array(storedClaimSchema),
    risks: z.array(storedClaimSchema),
    recommendations: z.array(storedClaimSchema),
    roast: storedClaimSchema.nullable(),
    eraLabels: z.array(eraLabelSchema),
  }),
  aiStatus: z.enum(["ok", "partial", "fallback", "disabled"]),
  droppedClaims: z.number().int().min(0),
  attempts: z.number().int().min(0),
  model: z.string().nullable(),
});
