import type { ManifestEcosystem } from "@/types/github";

/**
 * Dependency manifest detection and parsing. Parsers are deliberately small and
 * best-effort: they never evaluate content, only pattern-match declared dependencies.
 *
 * Manifest content is untrusted. All text parsing is line-based: lines over
 * MAX_LINE_LENGTH are skipped, and every regex runs on a single trimmed line with no
 * quantifiers that can span lines, so worst-case cost stays linear in the input size.
 */

const MANIFESTS = new Map<string, ManifestEcosystem>([
  ["package.json", "npm"],
  ["requirements.txt", "pypi"],
  ["pyproject.toml", "pypi"],
  ["go.mod", "go"],
  ["Cargo.toml", "cargo"],
]);

const MAX_MANIFEST_DEPTH = 3;
export const MAX_LINE_LENGTH = 1024;

export function manifestEcosystem(path: string): ManifestEcosystem | null {
  const parts = path.split("/");
  if (parts.length > MAX_MANIFEST_DEPTH) return null;
  if (parts.some((p) => p === "node_modules" || p === "vendor")) return null;
  return MANIFESTS.get(parts[parts.length - 1]) ?? null;
}

export interface ParsedManifest {
  deps: Record<string, string>;
  error?: string;
}

export function parseManifest(path: string, content: string): ParsedManifest {
  const base = path.slice(path.lastIndexOf("/") + 1);
  try {
    switch (base) {
      case "package.json":
        return parsePackageJson(content);
      case "requirements.txt":
        return { deps: parseRequirements(content) };
      case "pyproject.toml":
        return { deps: parsePyproject(content) };
      case "go.mod":
        return { deps: parseGoMod(content) };
      case "Cargo.toml":
        return { deps: parseCargoToml(content) };
      default:
        return { deps: {}, error: "unsupported manifest" };
    }
  } catch (error) {
    return {
      deps: {},
      error: error instanceof Error ? error.message.slice(0, 200) : "parse error",
    };
  }
}

/** Trimmed lines, skipping any longer than MAX_LINE_LENGTH (never legitimate in a manifest). */
function safeLines(content: string): string[] {
  const lines: string[] = [];
  for (const raw of content.split("\n")) {
    if (raw.length > MAX_LINE_LENGTH) continue;
    lines.push(raw.trim());
  }
  return lines;
}

/** Removes a trailing `# comment` (a `#` at line start or preceded by whitespace). */
function stripHashComment(line: string): string {
  if (line.startsWith("#")) return "";
  for (let i = line.indexOf("#"); i > 0; i = line.indexOf("#", i + 1)) {
    const before = line[i - 1];
    if (before === " " || before === "\t") return line.slice(0, i).trimEnd();
  }
  return line;
}

function sortedRecord(entries: Iterable<[string, string]>): Record<string, string> {
  return Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function parsePackageJson(content: string): ParsedManifest {
  const json: unknown = JSON.parse(content);
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { deps: {}, error: "package.json is not an object" };
  }
  const result = new Map<string, string>();
  // Later sections are overridden by earlier ones: runtime deps win over dev deps.
  for (const section of [
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
    "dependencies",
  ]) {
    const block = (json as Record<string, unknown>)[section];
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    for (const [name, spec] of Object.entries(block)) {
      if (typeof spec === "string") result.set(name, spec);
    }
  }
  return { deps: sortedRecord(result) };
}

function normalizePythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

// Runs on a single short line: name, optional [extras], then the version spec.
const PY_REQUIREMENT_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)[ \t]*(\[[^\]]*\])?(.*)$/;

function parsePythonRequirement(line: string): [string, string] | null {
  const cleaned = stripHashComment(line).split(";")[0].trim();
  if (!cleaned || cleaned.length > MAX_LINE_LENGTH) return null;
  if (cleaned.startsWith("-") || cleaned.includes("://")) return null;
  const match = PY_REQUIREMENT_RE.exec(cleaned);
  if (!match) return null;
  return [normalizePythonName(match[1]), match[3].trim() || "*"];
}

export function parseRequirements(content: string): Record<string, string> {
  const result = new Map<string, string>();
  for (const line of safeLines(content)) {
    const parsed = parsePythonRequirement(line);
    if (parsed) result.set(parsed[0], parsed[1]);
  }
  return sortedRecord(result);
}

// [table], [[array-of-tables]], with optional trailing comment. Single trimmed line only.
const TOML_HEADER_RE = /^(\[\[?)[ \t]*([^\]]+?)[ \t]*\]\]?[ \t]*(#.*)?$/;
const TOML_KEY_VALUE_RE = /^([A-Za-z0-9_.-]+)[ \t]*=[ \t]*(.+)$/;

/** Groups lines under the TOML table header they belong to. Array tables never match. */
function tomlTableLines(content: string, isWanted: (header: string) => boolean): string[] {
  const lines: string[] = [];
  let active = false;
  for (const line of safeLines(content)) {
    const header = TOML_HEADER_RE.exec(line);
    if (header) {
      active = header[1] === "[" && isWanted(header[2]);
      continue;
    }
    if (active) lines.push(line);
  }
  return lines;
}

function tomlSpec(value: string): string {
  const quoted = /^["']([^"']*)["']/.exec(value);
  if (quoted) return quoted[1] || "*";
  const inlineVersion = /version[ \t]*=[ \t]*["']([^"']*)["']/.exec(value);
  return inlineVersion ? inlineVersion[1] || "*" : "*";
}

/**
 * Returns the raw contents of a `key = [ ... ]` array from the given table lines,
 * matching brackets outside quoted strings (so "pkg[extra]" does not end it early).
 */
function tomlArrayBody(lines: string[], key: string): string | null {
  const startIndex = lines.findIndex((line) => {
    const kv = TOML_KEY_VALUE_RE.exec(line);
    return kv !== null && kv[1] === key && kv[2].startsWith("[");
  });
  if (startIndex < 0) return null;

  const first = lines[startIndex];
  const body = [first.slice(first.indexOf("[") + 1), ...lines.slice(startIndex + 1)].join("\n");
  let depth = 1;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]" && --depth === 0) {
      return body.slice(0, i);
    }
  }
  return null;
}

export function parsePyproject(content: string): Record<string, string> {
  const result = new Map<string, string>();

  // PEP 621: [project] dependencies = ["requests>=2", ...] (possibly multi-line).
  const arrayBody = tomlArrayBody(
    tomlTableLines(content, (h) => h === "project"),
    "dependencies",
  );
  if (arrayBody !== null) {
    for (const item of arrayBody.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
      const parsed = parsePythonRequirement(item[1] ?? item[2]);
      if (parsed) result.set(parsed[0], parsed[1]);
    }
  }

  // Poetry: [tool.poetry.dependencies] / [tool.poetry.group.*.dependencies] / dev-dependencies.
  const poetryLines = tomlTableLines(content, (h) =>
    /^tool\.poetry\.(dev-dependencies|dependencies|group\.[^.]+\.dependencies)$/.test(h),
  );
  for (const line of poetryLines) {
    const kv = TOML_KEY_VALUE_RE.exec(stripHashComment(line));
    if (!kv || kv[1].toLowerCase() === "python") continue;
    result.set(normalizePythonName(kv[1]), tomlSpec(kv[2]));
  }
  return sortedRecord(result);
}

export function parseGoMod(content: string): Record<string, string> {
  const result = new Map<string, string>();
  let inBlock = false;
  for (const raw of safeLines(content)) {
    const comment = raw.indexOf("//");
    const line = (comment >= 0 ? raw.slice(0, comment) : raw).trim();
    if (!line) continue;
    if (inBlock) {
      if (line === ")") {
        inBlock = false;
        continue;
      }
      const [mod, version] = line.split(/[ \t]+/);
      if (mod && version) result.set(mod, version);
      continue;
    }
    if (/^require[ \t]*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    const single = /^require[ \t]+(\S+)[ \t]+(\S+)/.exec(line);
    if (single) result.set(single[1], single[2]);
  }
  return sortedRecord(result);
}

export function parseCargoToml(content: string): Record<string, string> {
  const result = new Map<string, string>();
  const lines = tomlTableLines(content, (h) =>
    /^((target\..+\.)?(dev-|build-)?dependencies)$/.test(h),
  );
  for (const line of lines) {
    const kv = TOML_KEY_VALUE_RE.exec(stripHashComment(line));
    if (kv) result.set(kv[1], tomlSpec(kv[2]));
  }
  return sortedRecord(result);
}
