import { ScanSearch } from "lucide-react";
import Link from "next/link";

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-20 border-b border-border/60 bg-background/80 backdrop-blur">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
        <Link href="/" className="flex items-center gap-2 rounded font-medium tracking-tight">
          <span className="grid size-7 place-items-center rounded-md bg-primary text-primary-foreground">
            <ScanSearch aria-hidden className="size-4" />
          </span>
          PR Archaeologist
        </Link>
        <nav aria-label="Primary" className="flex items-center gap-5 text-sm text-muted-foreground">
          <a
            href="#discoveries"
            className="hidden transition-colors hover:text-foreground sm:inline"
          >
            Investigation
          </a>
          <a href="#how-it-works" className="transition-colors hover:text-foreground">
            Method
          </a>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-auto border-t border-border">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-8 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <p>
          Analyzes public GitHub repositories only. Repository code is never downloaded or executed.
        </p>
        <p className="font-mono">PR Archaeologist · engineering forensics</p>
      </div>
    </footer>
  );
}
