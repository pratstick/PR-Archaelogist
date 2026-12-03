import {
  Binary,
  BrainCircuit,
  Fingerprint,
  GitBranch,
  History,
  ScanSearch,
  ShieldCheck,
  Siren,
  Share2,
  type LucideIcon,
} from "lucide-react";

interface Item {
  icon: LucideIcon;
  title: string;
  body: string;
}

const DISCOVERIES: Item[] = [
  {
    icon: Siren,
    title: "The crime scene",
    body: "Commits named fix, final2 and actual-final. Monster commits. Features that were added and quietly deleted.",
  },
  {
    icon: History,
    title: "Engineering archaeology",
    body: "A reconstructed timeline of eras: what was built first, when the architecture shifted, where complexity grew.",
  },
  {
    icon: Fingerprint,
    title: "Developer archetype",
    body: "The Weekend Architect, the Refactoring Addict, the Commit Goblin. Chosen by explainable, weighted rules.",
  },
  {
    icon: GitBranch,
    title: "Engineering red flags",
    body: "Change hotspots, dependency churn, oversized mixed commits and source that has no visible tests.",
  },
  {
    icon: Share2,
    title: "A shareable case file",
    body: "A public report and social card you can post, with every number traceable back to real commits.",
  },
];

const STEPS: Item[] = [
  {
    icon: ScanSearch,
    title: "Collect the history",
    body: "We read recent commits, changed files, the tree and dependency manifests through the GitHub API. Nothing is cloned or run.",
  },
  {
    icon: Binary,
    title: "Run the forensics",
    body: "A deterministic engine measures hotspots, burstiness, commit size, structural change and test presence. The same input always gives the same result.",
  },
  {
    icon: BrainCircuit,
    title: "Write the narrative",
    body: "An AI analyst explains the findings. Each claim must cite real evidence, or it is discarded.",
  },
];

function SectionHeading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <div className="max-w-2xl">
      <p className="font-mono text-xs tracking-widest text-primary uppercase">{eyebrow}</p>
      <h2 className="mt-3 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
        {title}
      </h2>
    </div>
  );
}

export function DiscoveriesSection() {
  return (
    <section aria-labelledby="discoveries" className="mx-auto w-full max-w-6xl px-4 py-20 sm:px-6">
      <div id="discoveries">
        <SectionHeading eyebrow="The investigation" title="What an archaeologist would find" />
      </div>
      <ul className="mt-10 grid gap-px overflow-hidden rounded-2xl border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
        {DISCOVERIES.map((item, index) => (
          <li key={item.title} className="group bg-background p-6 transition-colors hover:bg-card">
            <div className="flex items-center justify-between">
              <item.icon aria-hidden className="size-5 text-primary" />
              <span className="font-mono text-xs text-muted-foreground">
                {String.fromCharCode(65 + index)}
              </span>
            </div>
            <h3 className="mt-5 font-medium">{item.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{item.body}</p>
          </li>
        ))}
        <li className="flex flex-col justify-between bg-background p-6">
          <ShieldCheck aria-hidden className="size-5 text-muted-foreground" />
          <p className="mt-5 text-sm leading-relaxed text-muted-foreground">
            Metrics describe history, not code quality. Heuristic findings are labelled, and every
            interpretation states its confidence.
          </p>
        </li>
      </ul>
    </section>
  );
}

export function HowItWorksSection() {
  return (
    <section aria-labelledby="how-it-works" className="mx-auto w-full max-w-6xl px-4 pb-20 sm:px-6">
      <div id="how-it-works">
        <SectionHeading eyebrow="Method" title="Evidence first. Narrative second." />
      </div>
      <ol className="mt-10 grid gap-6 md:grid-cols-3">
        {STEPS.map((step, index) => (
          <li key={step.title} className="relative rounded-2xl border border-border bg-card/50 p-6">
            <span className="font-mono text-xs text-muted-foreground">
              {String(index + 1).padStart(2, "0")}
            </span>
            <step.icon aria-hidden className="mt-4 size-5 text-primary" />
            <h3 className="mt-4 font-medium">{step.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{step.body}</p>
          </li>
        ))}
      </ol>

      <div className="mt-6 overflow-hidden rounded-2xl border border-border bg-card/50">
        <div className="border-b border-border px-6 py-3 font-mono text-xs text-muted-foreground">
          finding · evidence contract
        </div>
        <dl className="grid gap-px bg-border text-sm sm:grid-cols-4">
          {[
            ["Observation", "auth.ts changed in 27 commits."],
            ["Evidence", "27 commit SHAs touching src/auth.ts"],
            ["Interpretation", "May be an unstable or actively evolving component."],
            ["Confidence", "Medium"],
          ].map(([term, detail]) => (
            <div key={term} className="bg-background px-6 py-4">
              <dt className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
                {term}
              </dt>
              <dd className="mt-1.5 text-foreground/90">{detail}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
