/**
 * Typed GitHub errors. Everything thrown by lib/github is (or is translated to) a GitHubError,
 * so callers can map failures to HTTP responses and UI states without string matching.
 */

export type GitHubErrorCode =
  | "repo_not_found"
  | "repo_private"
  | "repo_empty"
  | "repo_unavailable"
  | "rate_limited"
  | "auth_failed"
  | "github_unavailable"
  | "timeout";

export class GitHubError extends Error {
  constructor(
    public readonly code: GitHubErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GitHubError";
  }
}

export class RateLimitedError extends GitHubError {
  constructor(
    /** When the limit resets (ISO), if GitHub told us. */
    public readonly resetAt: string | null,
    options?: { cause?: unknown },
  ) {
    super("rate_limited", "GitHub API rate limit exceeded", options);
    this.name = "RateLimitedError";
  }
}

export interface PublicError {
  status: number;
  code: GitHubErrorCode | "internal_error";
  message: string;
}

const PUBLIC_ERRORS: Record<GitHubErrorCode, Omit<PublicError, "code">> = {
  repo_not_found: {
    status: 404,
    message: "We couldn't find that repository. Check the URL and make sure it is public.",
  },
  repo_private: {
    status: 404,
    message: "That repository is private. PR Archaeologist only investigates public repositories.",
  },
  repo_empty: { status: 409, message: "That repository has no commits to investigate yet." },
  repo_unavailable: {
    status: 451,
    message: "GitHub is not serving that repository (it may be disabled or blocked).",
  },
  rate_limited: {
    status: 503,
    message: "We've hit GitHub's rate limit. Please try again in a few minutes.",
  },
  auth_failed: { status: 503, message: "The investigation service is misconfigured. Try later." },
  github_unavailable: {
    status: 503,
    message: "GitHub is not responding right now. Try again soon.",
  },
  timeout: { status: 504, message: "GitHub took too long to respond. Try again soon." },
};

/** Maps any error to a safe, user-facing payload. Never leaks internal messages or tokens. */
export function toPublicError(error: unknown): PublicError {
  if (error instanceof GitHubError) {
    return { code: error.code, ...PUBLIC_ERRORS[error.code] };
  }
  return {
    status: 500,
    code: "internal_error",
    message: "Something went wrong. Please try again.",
  };
}

interface HttpLikeError {
  status: number;
  message: string;
  response?: { headers?: Record<string, string | number | undefined> };
  cause?: unknown;
}

function isHttpLikeError(error: unknown): error is HttpLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
  );
}

interface GraphqlLikeError {
  name: "GraphqlResponseError";
  errors: { type?: string; message?: string }[];
}

function isGraphqlLikeError(error: unknown): error is GraphqlLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "GraphqlResponseError" &&
    Array.isArray((error as { errors?: unknown }).errors)
  );
}

function header(error: HttpLikeError, name: string): string | undefined {
  const value = error.response?.headers?.[name];
  return value === undefined ? undefined : String(value);
}

function resetAtFromHeaders(error: HttpLikeError): string | null {
  // GitHub: retry-after takes precedence (secondary limits keep sending x-ratelimit-* headers).
  const retryAfter = Number(header(error, "retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    // Relative to "now"; only used for display, never for analysis.
    return new Date(Date.now() + retryAfter * 1000).toISOString();
  }
  const reset = Number(header(error, "x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return new Date(reset * 1000).toISOString();
  return null;
}

export type ErrorContext = "repository" | "commits" | "content";

/** GitHub reports expensive-query timeouts as HTTP 200 + an untyped GraphQL error. */
export function isGraphqlTimeout(error: unknown): boolean {
  return (
    isGraphqlLikeError(error) &&
    error.errors.some((e) => !e.type && /timeout|something went wrong/i.test(e.message ?? ""))
  );
}

/** Fills in a missing reset time from the last-seen rate budget. */
export function withResetFallback(error: GitHubError, resetAt: string | undefined): GitHubError {
  if (error instanceof RateLimitedError && !error.resetAt && resetAt) {
    return new RateLimitedError(resetAt, { cause: error.cause });
  }
  return error;
}

/**
 * Translates Octokit/fetch errors into GitHubErrors.
 * `context` disambiguates statuses whose meaning depends on the endpoint (404, 409).
 */
export function translateGitHubError(error: unknown, context: ErrorContext): GitHubError {
  if (error instanceof GitHubError) return error;

  // Our fetch wrapper throws GitHubErrors (e.g. timeouts); Octokit wraps them in a RequestError.
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof GitHubError) return cause;
  }

  if (isGraphqlLikeError(error)) {
    const types = error.errors.map((e) => e.type);
    if (types.includes("NOT_FOUND")) {
      return new GitHubError("repo_not_found", "Repository not found", { cause: error });
    }
    if (types.includes("RATE_LIMITED")) return new RateLimitedError(null, { cause: error });
    if (types.includes("FORBIDDEN")) {
      return new GitHubError("repo_unavailable", "Repository access blocked", { cause: error });
    }
    return new GitHubError("github_unavailable", "GitHub GraphQL request failed", { cause: error });
  }

  if (isHttpLikeError(error)) {
    const { status } = error;
    const remaining = header(error, "x-ratelimit-remaining");
    const isSecondaryLimit = /secondary rate limit|abuse/i.test(error.message);
    if (status === 429 || (status === 403 && (remaining === "0" || isSecondaryLimit))) {
      return new RateLimitedError(resetAtFromHeaders(error), { cause: error });
    }
    if (status === 401)
      return new GitHubError("auth_failed", "GitHub token rejected", { cause: error });
    if (status === 403 || status === 451) {
      return new GitHubError("repo_unavailable", "Repository access blocked", { cause: error });
    }
    if (status === 404 && context !== "content") {
      return new GitHubError("repo_not_found", "Repository not found", { cause: error });
    }
    if (status === 409 && context === "commits") {
      return new GitHubError("repo_empty", "Repository is empty", { cause: error });
    }
    if (status === 404 || status === 409) {
      return new GitHubError("github_unavailable", `Unexpected ${status}`, { cause: error });
    }
    return new GitHubError("github_unavailable", `GitHub responded with ${status}`, {
      cause: error,
    });
  }

  return new GitHubError("github_unavailable", "GitHub request failed", { cause: error });
}
