import { FileWarning, GitCommitHorizontal } from "lucide-react";

const STATS = [
  { value: "342", label: "Commits analyzed" },
  { value: "17", label: "Hotspot files" },
  { value: "8", label: "Large commits" },
  { value: "3", label: "Development eras" },
] as const;

const ERAS = [
  { name: "Initial development", width: "w-[22%]", tone: "bg-chart-2/70" },
  { name: "Rapid expansion", width: "w-[46%]", tone: "bg-primary/80" },
  { name: "Refactoring phase", width: "w-[32%]", tone: "bg-chart-3/70" },
] as const;

/** Static, clearly labelled illustration of a report. Contains no real repository data. */
export function CaseFilePreview() {
  return (
    <figure
      aria-label="Illustrative example of a PR Archaeologist case file"
      className="relative w-full overflow-hidden rounded-2xl border border-border bg-card shadow-2xl shadow-black/50"
    >
      <div aria-hidden className="bg-tape h-1.5 w-full opacity-90" />
      <div className="p-5 sm:p-6">
        <div className="flex items-center justify-between gap-3 font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
          <span>PR Archaeologist</span>
          <span>Case file #0842</span>
        </div>

        <p className="mt-5 text-sm text-muted-foreground">Your codebase has secrets.</p>
        <p className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">
          The Weekend Architect
        </p>

        <dl className="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
          {STATS.map((stat) => (
            <div key={stat.label} className="bg-card px-3 py-3">
              <dt className="text-[11px] leading-tight text-muted-foreground">{stat.label}</dt>
              <dd className="mt-1 font-mono text-xl font-semibold tabular-nums">{stat.value}</dd>
            </div>
          ))}
        </dl>

        <div className="mt-6">
          <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
            Investigation timeline
          </p>
          <div className="mt-2 flex h-2 gap-1 overflow-hidden rounded-full">
            {ERAS.map((era) => (
              <div key={era.name} className={`${era.width} ${era.tone} rounded-full`} />
            ))}
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2 text-[11px] text-muted-foreground">
            {ERAS.map((era, index) => (
              <span key={era.name}>
                <span className="font-mono text-foreground/70">
                  Era {String(index + 1).padStart(2, "0")}
                </span>{" "}
                {era.name}
              </span>
            ))}
          </div>
        </div>

        <div className="mt-6 rounded-lg border border-primary/25 bg-primary/[0.06] p-4">
          <p className="flex items-center gap-2 text-xs font-medium text-primary">
            <FileWarning aria-hidden className="size-3.5" />
            Most suspicious finding
          </p>
          <p className="mt-2 text-sm">
            <span className="font-mono">src/backend/</span> changed in 31 consecutive commits.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            May indicate high coupling or an actively developed core module.
          </p>
          <p className="mt-3 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            <GitCommitHorizontal aria-hidden className="size-3.5" />
            evidence: 31 commits · confidence: medium
          </p>
        </div>
      </div>
      <figcaption className="border-t border-border px-5 py-2.5 font-mono text-[10px] tracking-widest text-muted-foreground uppercase sm:px-6">
        Illustrative report · not real repository data
      </figcaption>
    </figure>
  );
}
