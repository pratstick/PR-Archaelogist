import { z } from "zod";

/**
 * Converts a zod schema to the JSON Schema subset accepted by strict structured outputs:
 * every object lists all properties as required and forbids extra ones. Length and range
 * keywords are dropped (not universally supported); zod enforces them after the response.
 */
const KEEP = new Set(["type", "properties", "required", "items", "enum", "description", "anyOf"]);

function strict(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strict);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!KEEP.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, strict(child)]),
      );
    } else {
      out[key] = strict(value);
    }
  }
  if (out.type === "object") {
    const props = out.properties && typeof out.properties === "object" ? out.properties : {};
    out.properties = props;
    out.required = Object.keys(props);
    out.additionalProperties = false;
  }
  return out;
}

export function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { io: "output" });
  // References and literals would be silently dropped by the subset filter below.
  const text = JSON.stringify(raw);
  if (/"\$(ref|defs)"|"const"\s*:/.test(text)) {
    throw new Error("toStrictJsonSchema: $ref, $defs and const are not supported");
  }
  const converted = strict(raw);
  return converted !== null && typeof converted === "object" && !Array.isArray(converted)
    ? (converted as Record<string, unknown>)
    : {};
}
