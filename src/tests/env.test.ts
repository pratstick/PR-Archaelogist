import { describe, expect, it } from "vitest";

import { EnvError, isAiConfigured, parseServerEnv } from "@/lib/env";

const base = { DATABASE_URL: "postgresql://u:p@localhost:5432/db" };

describe("parseServerEnv", () => {
  it("applies defaults", () => {
    const env = parseServerEnv(base);
    expect(env.MAX_COMMITS).toBe(150);
    expect(env.AI_DAILY_LIMIT).toBe(200);
    expect(env.NEXT_PUBLIC_APP_URL).toBe("http://localhost:3000");
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("coerces numeric strings and treats empty strings as unset", () => {
    const env = parseServerEnv({
      ...base,
      MAX_COMMITS: "100",
      GITHUB_TOKEN: "",
      OPENAI_MODEL: " ",
    });
    expect(env.MAX_COMMITS).toBe(100);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_MODEL).toBeUndefined();
  });

  it.each([
    [{}, "DATABASE_URL"],
    [{ DATABASE_URL: "mysql://x" }, "DATABASE_URL"],
    [{ ...base, MAX_COMMITS: "500" }, "MAX_COMMITS"],
    [{ ...base, MAX_COMMITS: "0" }, "MAX_COMMITS"],
    [{ ...base, MAX_COMMITS: "abc" }, "MAX_COMMITS"],
    [{ ...base, AI_DAILY_LIMIT: "-1" }, "AI_DAILY_LIMIT"],
    [{ ...base, NEXT_PUBLIC_APP_URL: "not a url" }, "NEXT_PUBLIC_APP_URL"],
  ])("rejects invalid input %#", (raw, variable) => {
    expect(() => parseServerEnv(raw)).toThrow(EnvError);
    try {
      parseServerEnv(raw);
    } catch (error) {
      expect((error as EnvError).issues.some((issue) => issue.startsWith(variable))).toBe(true);
    }
  });

  it("never echoes secret values in errors", () => {
    const secret = "mysql://admin:supersecret@db";
    try {
      parseServerEnv({ DATABASE_URL: secret });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("supersecret");
    }
  });
});

describe("isAiConfigured", () => {
  it("requires both key and model", () => {
    expect(isAiConfigured(parseServerEnv(base))).toBe(false);
    expect(isAiConfigured(parseServerEnv({ ...base, OPENAI_API_KEY: "k" }))).toBe(false);
    expect(
      isAiConfigured(parseServerEnv({ ...base, OPENAI_API_KEY: "k", OPENAI_MODEL: "m" })),
    ).toBe(true);
  });
});
