/**
 * Pure path classification shared by ingestion and the analyzer.
 * Heuristic by nature; callers that report on these must mark findings as heuristic.
 */

const GENERATED_DIR_RE =
  /(^|\/)(node_modules|vendor|dist|build|out|coverage|\.next|target|__pycache__|\.venv|bower_components)\//;
const LOCKFILE_RE =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|npm-shrinkwrap\.json|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|uv\.lock)$/;
const GENERATED_FILE_RE = /\.(min\.(js|css)|map|snap|lock)$|\.pb\.go$|_pb2\.py$|\.generated\.\w+$/;

/** Lockfiles, build output, vendored code and other machine-written files. */
export function isGeneratedPath(path: string): boolean {
  return GENERATED_DIR_RE.test(path) || LOCKFILE_RE.test(path) || GENERATED_FILE_RE.test(path);
}

const SOURCE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "svelte",
  "astro",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "scala",
  "swift",
  "m",
  "mm",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "fs",
  "php",
  "ex",
  "exs",
  "erl",
  "clj",
  "dart",
  "lua",
  "r",
  "jl",
  "hs",
  "ml",
  "zig",
  "nim",
  "sol",
  "sh",
  "bash",
]);

export function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** Hand-written program source (by extension), excluding generated files. */
export function isSourcePath(path: string): boolean {
  return SOURCE_EXTENSIONS.has(extensionOf(path)) && !isGeneratedPath(path);
}

/** Splits "a/b/c.ts" into its parent directory at `depth` segments, e.g. depth 1 → "a/". */
export function dirPrefix(path: string, depth: number): string | null {
  const parts = path.split("/");
  if (parts.length <= depth) return null;
  return `${parts.slice(0, depth).join("/")}/`;
}
