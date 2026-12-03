/**
 * Records a RepoSnapshot for offline analysis and test fixtures.
 *
 *   npx tsx scripts/snapshot.ts owner/repo [maxCommits] > src/tests/fixtures/name.json
 *
 * Requires GITHUB_TOKEN (GraphQL does not allow anonymous access). Progress goes to stderr.
 */
import "dotenv/config";

import { buildRepoSnapshot, createGitHubClient, toPublicError } from "../src/lib/github";
import { parseRepoUrl } from "../src/lib/security/parse-repo-url";

async function main() {
  const [input, maxArg] = process.argv.slice(2);
  if (!input) {
    console.error("usage: tsx scripts/snapshot.ts owner/repo [maxCommits]");
    process.exit(2);
  }
  const parsed = parseRepoUrl(input);
  if (!parsed.ok) {
    console.error(`invalid repository: ${parsed.error}`);
    process.exit(2);
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error("GITHUB_TOKEN is required");
    process.exit(2);
  }

  const maxCommits = Math.min(200, Math.max(1, Number(maxArg ?? process.env.MAX_COMMITS ?? 150)));
  const client = createGitHubClient({ token });
  const started = Date.now();

  try {
    const snapshot = await buildRepoSnapshot(client, parsed.value, {
      maxCommits,
      onProgress: (p) =>
        console.error(
          `[${((Date.now() - started) / 1000).toFixed(1)}s] ${p.stage}${p.total ? ` ${p.done}/${p.total}` : ""}`,
        ),
    });
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    const core = client.budget.get("core");
    const graphql = client.budget.get("graphql");
    console.error(
      `done: ${snapshot.commits.length} commits, ${snapshot.tree.length} files, ` +
        `${snapshot.manifests.length} manifest versions in ${((Date.now() - started) / 1000).toFixed(1)}s; ` +
        `rate remaining core=${core?.remaining ?? "?"} graphql=${graphql?.remaining ?? "?"}`,
    );
  } catch (error) {
    const publicError = toPublicError(error);
    console.error(`failed: ${publicError.code} (${publicError.status}) ${publicError.message}`);
    process.exit(1);
  }
}

void main();
