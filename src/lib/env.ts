import { z } from "zod";

/**
 * Server-side environment. Parsed lazily (on first use, not at import) so that
 * `next build` and pages that need no secrets work without a full .env.
 * Never import this module from client components.
 */
const optionalString = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

export const serverEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .trim()
    .regex(/^postgres(ql)?:\/\//, "DATABASE_URL must be a postgres:// connection string"),
  DIRECT_URL: optionalString,
  GITHUB_TOKEN: optionalString,
  OPENAI_API_KEY: optionalString,
  OPENAI_MODEL: optionalString,
  MAX_COMMITS: z.coerce.number().int().min(1).max(200).default(150),
  /** HMAC key for hashing client IPs in rate-limit keys; defaults to a key derived from DATABASE_URL. */
  IP_HASH_SECRET: optionalString,
  AI_DAILY_LIMIT: z.coerce.number().int().min(0).default(200),
  NEXT_PUBLIC_APP_URL: z.url().default("http://localhost:3000"),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

export class EnvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid server environment:\n- ${issues.join("\n- ")}`);
    this.name = "EnvError";
  }
}

/** Pure parser, exported for tests. Reports variable names only, never values. */
export function parseServerEnv(raw: Record<string, string | undefined>): ServerEnv {
  const result = serverEnvSchema.safeParse(raw);
  if (!result.success) {
    throw new EnvError(
      result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    );
  }
  return result.data;
}

let cached: ServerEnv | undefined;

export function getServerEnv(): ServerEnv {
  cached ??= parseServerEnv(process.env);
  return cached;
}

/** True when the AI analyst can run; otherwise reports fall back to deterministic text. */
export function isAiConfigured(env: ServerEnv): boolean {
  return Boolean(env.OPENAI_API_KEY && env.OPENAI_MODEL);
}
