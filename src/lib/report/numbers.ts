/**
 * Number matching shared by the engine's evidence tests and the AI claim validator.
 * A stated number is "explained" when it equals a known value exactly, rounded to an
 * integer or one decimal, or as a rounded percentage of a ratio (a value in [-1, 1]).
 */

/** Standalone numbers: not part of a word, path, version or SHA ("final2", "v1.2", "a1b2"). */
export const NUMBER_RE = /(?<![\w./-])-?\d+(?:\.\d+)?(?![\w/])/g;

export function explainsNumber(n: number, values: readonly number[]): boolean {
  return values.some(
    (v) =>
      v === n ||
      Math.round(v) === n ||
      Math.round(v * 10) / 10 === n ||
      (Math.abs(v) <= 1 && (Math.round(v * 100) === n || Math.round(v * 1000) / 10 === n)),
  );
}

/** Numbers in `text` that none of `values` explain. */
export function unexplainedNumbers(text: string, values: readonly number[]): string[] {
  return [...text.matchAll(NUMBER_RE)]
    .map((m) => m[0])
    .filter((s) => !explainsNumber(Number(s), values));
}

/** Collects every finite number in a JSON-like value, skipping the given keys. */
export function collectNumbers(
  value: unknown,
  skipKeys: ReadonlySet<string> = new Set(),
  out: number[] = [],
  depth = 0,
): number[] {
  if (depth > 6) return out;
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, skipKeys, out, depth + 1);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (!skipKeys.has(key)) collectNumbers(item, skipKeys, out, depth + 1);
    }
  }
  return out;
}
