/**
 * Parses user input into a validated GitHub owner/repo pair.
 *
 * Security: the result is the only thing passed on to GitHub API calls, which
 * always go to api.github.com through Octokit. User input never becomes a URL
 * we fetch, so this function is the SSRF boundary.
 */

export interface RepoRef {
  owner: string;
  repo: string;
  /** Lowercased "owner/repo"; use as the cache and database key. */
  fullName: string;
}

export type ParseRepoError =
  "empty" | "too_long" | "unsupported_host" | "invalid_format" | "invalid_owner" | "invalid_repo";

export type ParseRepoResult = { ok: true; value: RepoRef } | { ok: false; error: ParseRepoError };

const MAX_INPUT_LENGTH = 300;

// GitHub logins: 1-39 alphanumerics or single hyphens, not starting or ending with a hyphen.
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const ALLOWED_HOSTS = new Set(["github.com", "www.github.com"]);

export const PARSE_REPO_ERROR_MESSAGES: Record<ParseRepoError, string> = {
  empty: "Enter a GitHub repository URL.",
  too_long: "That input is too long to be a repository URL.",
  unsupported_host: "Only public repositories on github.com are supported.",
  invalid_format: "Use the form github.com/owner/repository.",
  invalid_owner: "That owner name is not a valid GitHub username or organization.",
  invalid_repo: "That repository name is not valid.",
};

export function parseRepoUrl(input: string): ParseRepoResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, error: "empty" };
  if (trimmed.length > MAX_INPUT_LENGTH) return { ok: false, error: "too_long" };

  let segments: string[];

  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  const looksLikeHost = /^(www\.)?github\.com(\/|$)/i.test(trimmed);

  if (hasScheme || looksLikeHost) {
    let url: URL;
    try {
      url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    } catch {
      return { ok: false, error: "invalid_format" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { ok: false, error: "unsupported_host" };
    }
    if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase()) || url.port !== "") {
      return { ok: false, error: "unsupported_host" };
    }
    if (url.username !== "" || url.password !== "") {
      return { ok: false, error: "unsupported_host" };
    }
    segments = url.pathname.split("/").filter(Boolean);
  } else {
    // Bare "owner/repo" form; anything with a dot-host or extra segments is rejected.
    segments = trimmed.split("/").filter(Boolean);
    if (segments.length !== 2) return { ok: false, error: "invalid_format" };
  }

  // Extra segments such as /tree/main or /pull/1 are ignored.
  if (segments.length < 2) return { ok: false, error: "invalid_format" };

  let owner: string;
  let repo: string;
  try {
    owner = decodeURIComponent(segments[0]);
    repo = decodeURIComponent(segments[1]);
  } catch {
    return { ok: false, error: "invalid_format" };
  }

  if (repo.toLowerCase().endsWith(".git")) repo = repo.slice(0, -4);

  if (!OWNER_RE.test(owner)) return { ok: false, error: "invalid_owner" };
  if (!REPO_RE.test(repo) || repo === "." || repo === "..") {
    return { ok: false, error: "invalid_repo" };
  }

  return {
    ok: true,
    value: { owner, repo, fullName: `${owner}/${repo}`.toLowerCase() },
  };
}
