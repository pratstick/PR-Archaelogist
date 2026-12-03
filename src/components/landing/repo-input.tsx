"use client";

import { ArrowRight, FolderSearch } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  PARSE_REPO_ERROR_MESSAGES,
  parseRepoUrl,
  type RepoRef,
} from "@/lib/security/parse-repo-url";

const EXAMPLES = ["vercel/ms", "sindresorhus/slugify", "expressjs/cors"] as const;

type Status =
  { kind: "idle" } | { kind: "error"; message: string } | { kind: "accepted"; repo: RepoRef };

export function RepoInput() {
  const inputId = useId();
  const messageId = useId();
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = parseRepoUrl(value);
    if (!result.ok) {
      setStatus({ kind: "error", message: PARSE_REPO_ERROR_MESSAGES[result.error] });
      return;
    }
    // Analysis is wired up in a later milestone (POST /api/analyze → /analyze?repo=).
    setStatus({ kind: "accepted", repo: result.value });
  }

  return (
    <div className="w-full max-w-xl">
      <form
        onSubmit={handleSubmit}
        noValidate
        className="flex flex-col gap-2 rounded-xl border border-border bg-card/80 p-2 shadow-2xl shadow-black/40 backdrop-blur sm:flex-row sm:items-center"
      >
        <label htmlFor={inputId} className="sr-only">
          GitHub repository URL
        </label>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-2">
          <FolderSearch aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <input
            id={inputId}
            name="repo"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="github.com/owner/repository"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (status.kind !== "idle") setStatus({ kind: "idle" });
            }}
            aria-invalid={status.kind === "error"}
            aria-describedby={messageId}
            className="h-10 w-full min-w-0 bg-transparent font-mono text-sm text-foreground outline-none placeholder:text-muted-foreground/70"
          />
        </div>
        <Button type="submit" size="lg" className="h-10 px-4 font-semibold">
          Investigate
          <ArrowRight data-icon="inline-end" aria-hidden />
        </Button>
      </form>

      <div id={messageId} aria-live="polite" className="mt-3 min-h-5 text-sm">
        {status.kind === "error" && <p className="text-destructive">{status.message}</p>}
        {status.kind === "accepted" && (
          <p className="text-muted-foreground">
            Case opened for{" "}
            <span className="font-mono text-foreground">
              {status.repo.owner}/{status.repo.repo}
            </span>
            . Live investigations are coming in the next release.
          </p>
        )}
        {status.kind === "idle" && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
            <span>Try</span>
            {EXAMPLES.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => setValue(`github.com/${example}`)}
                className="rounded font-mono text-foreground/80 underline decoration-border underline-offset-4 transition-colors hover:text-primary hover:decoration-primary"
              >
                {example}
              </button>
            ))}
          </p>
        )}
      </div>
    </div>
  );
}
