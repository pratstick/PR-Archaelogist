import { z } from "zod";

import type { RepoRef } from "@/lib/security/parse-repo-url";

import type { GitHubClient } from "./client";
import { GitHubError, translateGitHubError } from "./errors";

export const MAX_TREE_PATHS = 100_000;
export const MAX_README_BYTES = 64 * 1024;

function isStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" && error !== null && (error as { status?: unknown }).status === status
  );
}

const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string().optional(),
      type: z.string().optional(),
      size: z.number().optional(),
    }),
  ),
});

export interface TreeResult {
  /** Sorted blob paths. */
  paths: string[];
  /** Blob sizes in bytes, where GitHub reported them. */
  sizes: Map<string, number>;
  truncated: boolean;
}

/** Blob paths at `sha` (recursive). GitHub truncates very large trees; we flag that. */
export async function fetchTree(
  client: GitHubClient,
  ref: RepoRef,
  sha: string,
): Promise<TreeResult> {
  let data: unknown;
  try {
    const response = await client.octokit.rest.git.getTree({
      owner: ref.owner,
      repo: ref.repo,
      tree_sha: sha,
      recursive: "1",
    });
    data = response.data;
  } catch (error) {
    throw translateGitHubError(error, "repository");
  }
  const parsed = treeSchema.safeParse(data);
  if (!parsed.success) {
    throw new GitHubError("github_unavailable", "Unexpected tree response shape", {
      cause: parsed.error,
    });
  }
  const sizes = new Map<string, number>();
  const blobs: string[] = [];
  for (const entry of parsed.data.tree) {
    if (entry.type !== "blob" || typeof entry.path !== "string") continue;
    blobs.push(entry.path);
    if (entry.size !== undefined) sizes.set(entry.path, entry.size);
  }
  blobs.sort();
  const capped = blobs.slice(0, MAX_TREE_PATHS);
  return { paths: capped, sizes, truncated: parsed.data.truncated || blobs.length > capped.length };
}

export interface TextFileResult {
  text: string | null;
  /** Why `text` is null, when it is. */
  skipped?: "not_found" | "too_large" | "binary";
}

/** Decodes an Octokit response body to text, or null for binary content. */
function decodeBody(data: unknown): string | null {
  // Octokit swallows body-read failures (e.g. a timeout mid-download) and yields undefined.
  if (data === undefined) {
    throw new GitHubError("github_unavailable", "GitHub response body could not be read");
  }
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  // Octokit JSON-parses responses served with a JSON content type (e.g. raw package.json).
  else if (typeof data === "object" && data !== null) text = JSON.stringify(data);
  else return null;
  return text.includes("\u0000") ? null : text;
}

function isTooLarge(error: unknown): boolean {
  if (isStatus(error, 413)) return true;
  // GitHub refuses raw content for files over 100 MB with 403 "too_large".
  return isStatus(error, 403) && /too.?large/i.test(String((error as Error).message));
}

/**
 * Reads one file at `sha` as raw text through the contents API.
 * Content is only ever pattern-matched; it is never executed or rendered as HTML.
 */
export async function fetchTextFile(
  client: GitHubClient,
  ref: RepoRef,
  path: string,
  sha: string,
  maxBytes: number,
): Promise<TextFileResult> {
  let data: unknown;
  try {
    const response = await client.octokit.rest.repos.getContent({
      owner: ref.owner,
      repo: ref.repo,
      path,
      ref: sha,
      mediaType: { format: "raw" },
    });
    data = response.data;
  } catch (error) {
    if (isStatus(error, 404)) return { text: null, skipped: "not_found" };
    if (isTooLarge(error)) return { text: null, skipped: "too_large" };
    throw translateGitHubError(error, "content");
  }
  const text = decodeBody(data);
  if (text === null) return { text: null, skipped: "binary" };
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { text: null, skipped: "too_large" };
  }
  return { text };
}

/** Cuts `text` to at most `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  // Back up to a UTF-8 character boundary (continuation bytes are 10xxxxxx).
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** README at `sha`; null when the repository has none. Oversized READMEs are cut to the cap. */
export async function fetchReadme(
  client: GitHubClient,
  ref: RepoRef,
  sha: string,
): Promise<string | null> {
  let data: unknown;
  try {
    const response = await client.octokit.rest.repos.getReadme({
      owner: ref.owner,
      repo: ref.repo,
      ref: sha,
      mediaType: { format: "raw" },
    });
    data = response.data;
  } catch (error) {
    if (isStatus(error, 404) || isTooLarge(error)) return null;
    throw translateGitHubError(error, "content");
  }
  const text = decodeBody(data);
  return text === null ? null : truncateUtf8(text, MAX_README_BYTES);
}

const TODO_RE = /\b(TODO|FIXME|HACK|XXX)\b/g;

export function countTodos(text: string): number {
  return text.match(TODO_RE)?.length ?? 0;
}
