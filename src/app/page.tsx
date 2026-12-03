import { CaseFilePreview } from "@/components/landing/case-file-preview";
import { RepoInput } from "@/components/landing/repo-input";
import { DiscoveriesSection, HowItWorksSection } from "@/components/landing/sections";
import { SiteFooter, SiteHeader } from "@/components/shared/site-chrome";

export default function HomePage() {
  return (
    <>
      <SiteHeader />
      <main className="flex-1">
        <section className="relative overflow-hidden border-b border-border/60">
          <div
            aria-hidden
            className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_75%)]"
          />
          <div className="relative mx-auto grid w-full max-w-6xl items-center gap-14 px-4 py-16 sm:px-6 sm:py-24 lg:grid-cols-[1.1fr_1fr]">
            <div className="animate-rise flex flex-col items-start">
              <p className="rounded-full border border-border bg-card/60 px-3 py-1 font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
                Case file · public repository forensics
              </p>
              <h1 className="mt-6 text-4xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-6xl">
                Every codebase has a story.{" "}
                <span className="text-primary">Let&apos;s investigate yours.</span>
              </h1>
              <p className="mt-5 max-w-lg text-base leading-relaxed text-pretty text-muted-foreground sm:text-lg">
                Paste a public GitHub repository. We reconstruct how it evolved, flag questionable
                engineering decisions and write an honest report in which every claim is backed by
                real commits.
              </p>
              <div className="mt-8 w-full">
                <RepoInput />
              </div>
            </div>
            <div className="animate-rise [animation-delay:120ms]">
              <CaseFilePreview />
            </div>
          </div>
        </section>
        <DiscoveriesSection />
        <HowItWorksSection />
      </main>
      <SiteFooter />
    </>
  );
}
