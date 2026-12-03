import { describe, expect, it } from "vitest";

import {
  manifestEcosystem,
  parseCargoToml,
  parseGoMod,
  parseManifest,
  parsePackageJson,
  parsePyproject,
  parseRequirements,
} from "@/lib/github/manifests";

describe("manifestEcosystem", () => {
  it.each([
    ["package.json", "npm"],
    ["packages/web/package.json", "npm"],
    ["requirements.txt", "pypi"],
    ["pyproject.toml", "pypi"],
    ["go.mod", "go"],
    ["Cargo.toml", "cargo"],
    ["a/b/c/package.json", null],
    ["node_modules/x/package.json", null],
    ["vendor/go.mod", null],
    ["package.json.bak", null],
    ["src/index.ts", null],
  ])("%s → %s", (path, expected) => {
    expect(manifestEcosystem(path)).toBe(expected);
  });
});

describe("parsePackageJson", () => {
  it("merges sections with runtime deps taking precedence, sorted by name", () => {
    const result = parsePackageJson(
      JSON.stringify({
        dependencies: { zod: "^4", react: "^19" },
        devDependencies: { react: "^18", vitest: "^5" },
        peerDependencies: { "react-dom": "*" },
        optionalDependencies: { fsevents: "^2" },
      }),
    );
    expect(result.deps).toEqual({
      fsevents: "^2",
      react: "^19",
      "react-dom": "*",
      vitest: "^5",
      zod: "^4",
    });
    expect(Object.keys(result.deps)).toEqual(["fsevents", "react", "react-dom", "vitest", "zod"]);
  });

  it("ignores non-string specs and non-object sections", () => {
    expect(parsePackageJson('{"dependencies":{"a":1,"b":"1"},"devDependencies":[]}').deps).toEqual({
      b: "1",
    });
  });

  it("reports non-object documents", () => {
    expect(parsePackageJson("[]").error).toBeDefined();
  });
});

describe("parseManifest", () => {
  it("captures JSON errors instead of throwing", () => {
    const result = parseManifest("package.json", "{ nope");
    expect(result.deps).toEqual({});
    expect(result.error).toBeTruthy();
  });

  it("dispatches by basename", () => {
    expect(parseManifest("svc/go.mod", "require golang.org/x/net v0.1.0").deps).toEqual({
      "golang.org/x/net": "v0.1.0",
    });
  });
});

describe("parseRequirements", () => {
  it("parses specs, extras, markers and comments; skips options and URLs", () => {
    const content = [
      "# comment",
      "Django>=4.2,<5",
      "requests[security] == 2.31.0  # pinned",
      "numpy; python_version >= '3.9'",
      "Flask_Login",
      "-r other.txt",
      "-e git+https://github.com/x/y.git#egg=y",
      "https://example.com/pkg.whl",
      "",
    ].join("\n");
    expect(parseRequirements(content)).toEqual({
      django: ">=4.2,<5",
      "flask-login": "*",
      numpy: "*",
      requests: "== 2.31.0",
    });
  });
});

describe("parsePyproject", () => {
  it("reads PEP 621 dependencies and Poetry tables", () => {
    const content = `
[project]
name = "demo"
dependencies = [
  "httpx>=0.27",
  "pydantic[email]==2.7.0",
]

[tool.poetry.dependencies]
python = "^3.11"
rich = "^13.0"
typer = { version = "^0.12", extras = ["all"] }

[tool.poetry.group.dev.dependencies]
pytest = "^8"
`;
    expect(parsePyproject(content)).toEqual({
      httpx: ">=0.27",
      pydantic: "==2.7.0",
      pytest: "^8",
      rich: "^13.0",
      typer: "^0.12",
    });
  });
});

describe("parseGoMod", () => {
  it("reads single and block requires, ignoring comments", () => {
    const content = `module example.com/app

go 1.22

require github.com/a/b v1.0.0

require (
\tgithub.com/c/d v0.3.1 // indirect
\tgolang.org/x/sync v0.7.0
)
`;
    expect(parseGoMod(content)).toEqual({
      "github.com/a/b": "v1.0.0",
      "github.com/c/d": "v0.3.1",
      "golang.org/x/sync": "v0.7.0",
    });
  });
});

describe("parseCargoToml", () => {
  it("reads dependency tables including dev, build and target-specific ones", () => {
    const content = `
[package]
name = "demo"
version = "0.1.0"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
tokio = "1"
local = { path = "../local" }

[dev-dependencies]
insta = "1.39"

[target.'cfg(windows)'.dependencies]
winapi = "0.3"
`;
    expect(parseCargoToml(content)).toEqual({
      insta: "1.39",
      local: "*",
      serde: "1.0",
      tokio: "1",
      winapi: "0.3",
    });
  });
});
