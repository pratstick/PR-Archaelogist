import { z } from "zod";

import { parseRepoUrl, type RepoRef } from "@/lib/security/parse-repo-url";
import type { BranchInfo, RepoMeta } from "@/types/github";

import type { GitHubClient } from "./client";
import { GitHubError, translateGitHubError, withResetFallback } from "./errors";

const REPO_QUERY = /* GraphQL */ `
  query RepoMeta($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      name
      owner {
        login
      }
      url
      description
      isPrivate
      isFork
      isArchived
      isEmpty
      diskUsage
      stargazerCount
      forkCount
      createdAt
      pushedAt
      primaryLanguage {
        name
      }
      licenseInfo {
        spdxId
      }
      defaultBranchRef {
        name
        target {
          oid
        }
      }
      refs(
        refPrefix: "refs/heads/"
        first: 100
        orderBy: { field: TAG_COMMIT_DATE, direction: DESC }
      ) {
        totalCount
        nodes {
          name
          target {
            ... on Commit {
              committedDate
            }
          }
        }
      }
    }
  }
`;

const repoResponseSchema = z.object({
  repository: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
      url: z.string(),
      description: z.string().nullable(),
      isPrivate: z.boolean(),
      isFork: z.boolean(),
      isArchived: z.boolean(),
      isEmpty: z.boolean(),
      diskUsage: z.number().nullable(),
      stargazerCount: z.number(),
      forkCount: z.number(),
      createdAt: z.string(),
      pushedAt: z.string().nullable(),
      primaryLanguage: z.object({ name: z.string() }).nullable(),
      licenseInfo: z.object({ spdxId: z.string().nullable() }).nullable(),
      defaultBranchRef: z
        .object({ name: z.string(), target: z.object({ oid: z.string() }).nullable() })
        .nullable(),
      refs: z
        .object({
          totalCount: z.number(),
          nodes: z.array(
            z.object({
              name: z.string(),
              target: z.object({ committedDate: z.string().optional() }).nullable(),
            }),
          ),
        })
        .nullable(),
    })
    .nullable(),
});

export interface RepositoryPreflight {
  meta: RepoMeta;
  /** At most the 100 most recently updated branches, sorted by name. */
  branches: BranchInfo[];
  branchesTotal: number;
}

/**
 * One GraphQL call: metadata, default-branch HEAD and branch heads.
 * Rejects private, missing and empty repositories before any heavier work.
 */
export async function fetchRepositoryPreflight(
  client: GitHubClient,
  ref: RepoRef,
): Promise<RepositoryPreflight> {
  let raw: unknown;
  try {
    raw = await client.octokit.graphql(REPO_QUERY, { owner: ref.owner, name: ref.repo });
  } catch (error) {
    throw withResetFallback(
      translateGitHubError(error, "repository"),
      client.budget.get("graphql")?.resetAt,
    );
  }

  const parsed = repoResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GitHubError("github_unavailable", "Unexpected repository response shape", {
      cause: parsed.error,
    });
  }
  const repo = parsed.data.repository;
  if (!repo) throw new GitHubError("repo_not_found", "Repository not found");
  if (repo.isPrivate) throw new GitHubError("repo_private", "Repository is private");

  const defaultBranch = repo.defaultBranchRef;
  if (repo.isEmpty || !defaultBranch?.target) {
    throw new GitHubError("repo_empty", "Repository has no commits");
  }

  // Canonical names come from GitHub, but they feed later API paths: re-validate them.
  const canonical = parseRepoUrl(`${repo.owner.login}/${repo.name}`);
  if (!canonical.ok) {
    throw new GitHubError("github_unavailable", "GitHub returned an invalid repository name");
  }

  const meta: RepoMeta = {
    owner: canonical.value.owner,
    name: canonical.value.repo,
    fullName: canonical.value.fullName,
    htmlUrl: repo.url,
    description: repo.description,
    defaultBranch: defaultBranch.name,
    headSha: defaultBranch.target.oid,
    stars: repo.stargazerCount,
    forks: repo.forkCount,
    sizeKb: repo.diskUsage ?? 0,
    primaryLanguage: repo.primaryLanguage?.name ?? null,
    license: repo.licenseInfo?.spdxId ?? null,
    isFork: repo.isFork,
    isArchived: repo.isArchived,
    createdAt: repo.createdAt,
    pushedAt: repo.pushedAt,
  };

  const branches: BranchInfo[] = (repo.refs?.nodes ?? [])
    .map((node) => ({
      name: node.name,
      lastCommitAt: node.target?.committedDate ?? null,
      isDefault: node.name === defaultBranch.name,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return { meta, branches, branchesTotal: repo.refs?.totalCount ?? branches.length };
}
