import { describe, expect, it } from "vitest";

import {
  GitHubError,
  RateLimitedError,
  toPublicError,
  translateGitHubError,
  type ErrorContext,
} from "@/lib/github/errors";

function httpError(status: number, message = "error", headers: Record<string, string> = {}) {
  return Object.assign(new Error(message), { status, response: { headers } });
}

describe("translateGitHubError", () => {
  it.each<[number, ErrorContext, string, Record<string, string>?, string?]>([
    [404, "repository", "repo_not_found"],
    [404, "commits", "repo_not_found"],
    [404, "content", "github_unavailable"],
    [409, "commits", "repo_empty"],
    [409, "repository", "github_unavailable"],
    [401, "repository", "auth_failed"],
    [403, "repository", "repo_unavailable"],
    [451, "repository", "repo_unavailable"],
    [429, "repository", "rate_limited"],
    [403, "commits", "rate_limited", { "x-ratelimit-remaining": "0" }],
    [403, "commits", "rate_limited", {}, "You have exceeded a secondary rate limit"],
    [500, "repository", "github_unavailable"],
    [422, "commits", "github_unavailable"],
  ])("maps %i in %s context to %s", (status, context, code, headers = {}, message = "error") => {
    expect(translateGitHubError(httpError(status, message, headers), context).code).toBe(code);
  });

  it("extracts the reset time for rate limits", () => {
    const error = translateGitHubError(
      httpError(403, "limit", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" }),
      "commits",
    );
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).resetAt).toBe("2030-01-01T00:00:00.000Z");
  });

  it("maps GraphQL error types", () => {
    const graphql = (type: string) => ({
      name: "GraphqlResponseError",
      errors: [{ type, message: "x" }],
    });
    expect(translateGitHubError(graphql("NOT_FOUND"), "repository").code).toBe("repo_not_found");
    expect(translateGitHubError(graphql("RATE_LIMITED"), "repository").code).toBe("rate_limited");
    expect(translateGitHubError(graphql("FORBIDDEN"), "repository").code).toBe("repo_unavailable");
    expect(translateGitHubError(graphql("INTERNAL"), "repository").code).toBe("github_unavailable");
  });

  it("unwraps GitHubErrors carried as causes (e.g. timeouts inside Octokit errors)", () => {
    const timeout = new GitHubError("timeout", "slow");
    const wrapped = Object.assign(new Error("wrapped"), { status: 500, cause: timeout });
    expect(translateGitHubError(wrapped, "commits")).toBe(timeout);
  });

  it("treats unknown values as GitHub unavailability", () => {
    expect(translateGitHubError("boom", "repository").code).toBe("github_unavailable");
  });
});

describe("toPublicError", () => {
  it("maps codes to safe statuses and messages", () => {
    expect(toPublicError(new GitHubError("repo_private", "internal detail"))).toEqual({
      status: 404,
      code: "repo_private",
      message: expect.stringContaining("only investigates public repositories"),
    });
    expect(toPublicError(new RateLimitedError(null)).status).toBe(503);
    expect(toPublicError(new GitHubError("repo_empty", "x")).status).toBe(409);
  });

  it("never leaks internal messages", () => {
    const leaked = toPublicError(new Error("token ghp_secret123 rejected by postgres://u:p@db"));
    expect(leaked).toEqual({ status: 500, code: "internal_error", message: expect.any(String) });
    expect(leaked.message).not.toMatch(/ghp_|postgres/);
  });
});
