import Image from "next/image";
import { Check, Network, ShieldCheck } from "lucide-react";

export interface AuthStep {
  title: string;
  hint: string;
}

/**
 * Split layout shared by sign-in and sign-up: brand panel on the left,
 * the form card on the right. Group branding (name, login background)
 * is kept: a customised login image sits under the panel's dark overlay.
 */
export default function AuthShell({
  siteName,
  bgUrl,
  badge,
  title,
  description,
  checks,
  steps,
  activeStep,
  children,
  leftExtra,
  card = true,
}: {
  siteName?: string | null;
  bgUrl?: string | null;
  badge: string;
  title: React.ReactNode;
  description: string;
  checks?: string[];
  steps?: AuthStep[];
  activeStep?: number;
  children: React.ReactNode;
  leftExtra?: React.ReactNode;
  card?: boolean;
}) {
  return (
    <div className="flex min-h-screen bg-muted/40">
      <aside className="relative hidden w-[46%] max-w-[680px] flex-col overflow-hidden bg-slate-950 p-10 text-white lg:flex">
        {bgUrl && (
          <Image src={bgUrl} alt="" fill priority className="object-cover opacity-30" />
        )}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-primary/40 via-slate-950/60 to-slate-950" />
        <div className="relative flex h-full flex-col">
          <p className="text-2xl font-semibold tracking-tight">{siteName || "XFinance"}</p>

          <div className="mt-16">
            <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-xs">
              <Network className="h-3.5 w-3.5 text-primary-foreground/80" />
              {badge}
            </span>
            <h1 className="mt-6 text-4xl font-semibold leading-tight">{title}</h1>
            <p className="mt-4 max-w-md text-sm text-white/70">{description}</p>
            {checks && (
              <ul className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-xs text-white/70">
                {checks.map((c) => (
                  <li key={c} className="flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-primary-foreground" />
                    {c}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {steps && (
            <ol className="mt-10 space-y-3">
              {steps.map((s, i) => {
                const done = activeStep !== undefined && i < activeStep;
                const active = i === activeStep;
                return (
                  <li
                    key={s.title}
                    className={`flex items-start gap-3 rounded-xl border px-4 py-3 ${
                      active ? "border-white/20 bg-white/10" : "border-transparent"
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] ${
                        done ? "bg-primary text-primary-foreground" : active ? "border border-primary" : "border border-white/30"
                      }`}
                    >
                      {done ? <Check className="h-3 w-3" /> : i + 1}
                    </span>
                    <span>
                      <span className={`block text-sm ${active || done ? "text-white" : "text-white/60"}`}>{s.title}</span>
                      <span className="block text-xs text-white/50">{s.hint}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          )}

          {leftExtra && <div className="mt-8 space-y-3">{leftExtra}</div>}

          <div className="mt-auto space-y-2 pt-10 text-xs text-white/60">
            <p className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-primary-foreground" />
              Bank-grade encryption, role-based access and a full audit trail on every transaction — from day one.
            </p>
            <p>&copy; {new Date().getFullYear()} XFinance</p>
          </div>
        </div>
      </aside>

      <main className="flex flex-1 flex-col items-center justify-center px-4 py-10">
        {card ? (
          <div className="w-full max-w-xl rounded-3xl border bg-background p-6 shadow-lg sm:p-8">{children}</div>
        ) : (
          children
        )}
      </main>
    </div>
  );
}
