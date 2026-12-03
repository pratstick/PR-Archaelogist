import { describe, expect, it } from "vitest";

import { parseRepoUrl } from "@/lib/security/parse-repo-url";

describe("parseRepoUrl", () => {
  it.each([
    ["vercel/next.js", "vercel", "next.js"],
    ["github.com/vercel/next.js", "vercel", "next.js"],
    ["www.github.com/vercel/next.js", "vercel", "next.js"],
    ["https://github.com/vercel/next.js", "vercel", "next.js"],
    ["http://github.com/vercel/next.js", "vercel", "next.js"],
    ["https://github.com/vercel/next.js.git", "vercel", "next.js"],
    ["https://github.com/vercel/next.js/", "vercel", "next.js"],
    ["https://github.com/vercel/next.js/tree/canary/packages", "vercel", "next.js"],
    ["https://github.com/vercel/next.js/pull/123", "vercel", "next.js"],
    ["https://github.com/vercel/next.js?tab=readme", "vercel", "next.js"],
    ["https://github.com/vercel/next.js#readme", "vercel", "next.js"],
    ["  https://GitHub.com/Vercel/Next.js  ", "Vercel", "Next.js"],
    ["a/b", "a", "b"],
    ["my-org/repo_name-1.2", "my-org", "repo_name-1.2"],
  ])("accepts %s", (input, owner, repo) => {
    const result = parseRepoUrl(input);
    expect(result).toEqual({
      ok: true,
      value: { owner, repo, fullName: `${owner}/${repo}`.toLowerCase() },
    });
  });

  it.each([
    ["", "empty"],
    ["   ", "empty"],
    ["a".repeat(301), "too_long"],
    ["https://gitlab.com/a/b", "unsupported_host"],
    ["https://evil.com/github.com/a/b", "unsupported_host"],
    ["https://github.com.evil.com/a/b", "unsupported_host"],
    ["https://api.github.com/repos/a/b", "unsupported_host"],
    ["https://github.com:8080/a/b", "unsupported_host"],
    ["https://user:pass@github.com/a/b", "unsupported_host"],
    ["file:///etc/passwd", "unsupported_host"],
    ["javascript:alert(1)", "unsupported_host"],
    ["ssh://git@github.com/a/b", "unsupported_host"],
    ["http://127.0.0.1/a/b", "unsupported_host"],
    ["https://github.com/onlyowner", "invalid_format"],
    ["https://github.com/", "invalid_format"],
    ["owner", "invalid_format"],
    ["a/b/c", "invalid_format"],
    ["../etc", "invalid_owner"],
    ["-bad/repo", "invalid_owner"],
    ["bad-/repo", "invalid_owner"],
    ["ba--d/repo", "invalid_owner"],
    ["o_wner/repo", "invalid_owner"],
    [`${"a".repeat(40)}/repo`, "invalid_owner"],
    ["owner/..", "invalid_repo"],
    ["owner/.", "invalid_repo"],
    ["owner/re po", "invalid_repo"],
    ["owner/re%2Fpo", "invalid_repo"],
    ["https://github.com/owner/%2e%2e", "invalid_format"],
    [`owner/${"r".repeat(101)}`, "invalid_repo"],
    ["owner/.git", "invalid_repo"],
  ])("rejects %s with %s", (input, error) => {
    expect(parseRepoUrl(input)).toEqual({ ok: false, error });
  });
});
