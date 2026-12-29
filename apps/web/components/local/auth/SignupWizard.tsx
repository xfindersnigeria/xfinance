"use client";

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, ChevronDown, Eye, EyeOff, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import AuthShell from "./AuthShell";
import { getSignupPlans, signup, SignupPlan, SignupResult } from "@/lib/api/services/signupService";

const CURRENCIES = [
  ["NGN", "Nigerian Naira"], ["USD", "US Dollar"], ["GBP", "British Pound"], ["EUR", "Euro"],
  ["GHS", "Ghanaian Cedi"], ["KES", "Kenyan Shilling"], ["ZAR", "South African Rand"], ["CAD", "Canadian Dollar"],
];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ROLES = ["Founder / CEO", "Finance manager", "Accountant", "Operations", "Other"];
const STEPS = [
  { title: "Organization details", hint: "Group, entity, currency, fiscal year" },
  { title: "Plan selection", hint: "Pick a plan and billing cycle" },
  { title: "Account owner", hint: "Your details and secure access" },
];

const naira = (n: number) => new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 0 }).format(n);

function strength(pw: string) {
  let s = 0;
  if (pw.length >= 8) s++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return s;
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      {children}
      {error ? <p className="text-xs text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function PlanOption({ plan, annual, selected, onSelect }: { plan: SignupPlan; annual: boolean; selected: boolean; onSelect: () => void }) {
  const [open, setOpen] = useState(false);
  const price = annual ? plan.yearlyPrice : plan.monthlyPrice;
  return (
    <div
      onClick={onSelect}
      className={`cursor-pointer rounded-2xl border p-4 transition ${selected ? "border-primary bg-primary/5" : "hover:border-primary/40"}`}
    >
      <div className="flex items-center gap-3">
        <button type="button" onClick={onSelect} className="flex flex-1 items-center gap-3 text-left" aria-pressed={selected}>
          <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${selected ? "border-primary bg-primary text-primary-foreground" : ""}`}>
            {selected && <Check className="h-3 w-3" />}
          </span>
          <span>
            <span className="block text-sm font-medium">{plan.name}</span>
            {plan.description && <span className="block text-xs text-muted-foreground">{plan.description}</span>}
          </span>
        </button>
        <div className="text-right">
          <p className="text-lg font-semibold">{price ? naira(price) : "Free"}</p>
          {price > 0 && <p className="text-xs text-muted-foreground">/{annual ? "yr" : "mo"}</p>}
        </div>
        <Button type="button" variant="outline" size="sm" className="rounded-full" onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
          Features <ChevronDown className={`ml-1 h-3.5 w-3.5 transition ${open ? "rotate-180" : ""}`} />
        </Button>
      </div>
      {open && (
        <ul className="mt-3 grid gap-1.5 border-t pt-3 text-xs text-muted-foreground sm:grid-cols-2">
          <li>{plan.maxUsers && plan.maxUsers > 0 ? `Up to ${plan.maxUsers} users` : "Unlimited users"}</li>
          <li>{plan.maxEntities && plan.maxEntities > 0 ? `Up to ${plan.maxEntities} entities` : "Unlimited entities"}</li>
          {plan.customBranding && <li>Custom branding</li>}
          {plan.prioritySupport && <li>Priority support</li>}
          {plan.modules.map((m) => <li key={m}>{m}</li>)}
        </ul>
      )}
    </div>
  );
}

export default function SignupWizard() {
  const [step, setStep] = useState(0);
  const [done, setDone] = useState<SignupResult | null>(null);
  const [showPw, setShowPw] = useState(false);
  const [agree, setAgree] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [f, setF] = useState({
    groupName: "", entityName: "", currency: "NGN", yearEndMonth: 12, yearEndDay: 31,
    tierId: "", annual: false,
    fullName: "", email: "", phone: "", role: ROLES[0], password: "", confirm: "",
  });
  const set = (k: keyof typeof f, v: any) => setF((p) => ({ ...p, [k]: v }));

  const { data: plansData, isLoading: plansLoading } = useQuery({ queryKey: ["signup-plans"], queryFn: getSignupPlans });
  const plans = plansData?.plans ?? [];
  const trialDays = plansData?.trialDays ?? 0;
  const tierId = f.tierId || plans.find((p) => p.monthlyPrice > 0)?.id || plans[0]?.id || "";
  const chosen = plans.find((p) => p.id === tierId);

  const create = useMutation({
    mutationFn: () =>
      signup({
        groupName: f.groupName, entityName: f.entityName, currency: f.currency,
        yearEndMonth: f.yearEndMonth, yearEndDay: f.yearEndDay, tierId,
        billingCycle: f.annual ? "Annual" : "Monthly",
        fullName: f.fullName, email: f.email, phone: f.phone || undefined, role: f.role, password: f.password,
      }),
    onSuccess: setDone,
    onError: (e: Error) => toast.error(e.message),
  });

  function validate(s: number) {
    const e: Record<string, string> = {};
    if (s === 0) {
      if (f.groupName.trim().length < 2) e.groupName = "Enter your group name";
      if (f.entityName.trim().length < 2) e.entityName = "Enter your first entity name";
    }
    if (s === 1 && !tierId) e.plan = "Choose a plan";
    if (s === 2) {
      if (f.fullName.trim().length < 2) e.fullName = "Enter your full name";
      if (!/^\S+@\S+\.\S+$/.test(f.email)) e.email = "Enter a valid work email";
      if (f.password.length < 8 || !/[A-Za-z]/.test(f.password) || !/\d/.test(f.password)) e.password = "At least 8 characters with a letter and a number";
      if (f.confirm !== f.password) e.confirm = "Passwords do not match";
      if (!agree) e.agree = "Please accept the terms to continue";
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  }
  const next = () => validate(step) && (step < 2 ? setStep(step + 1) : create.mutate());
  const days = Array.from({ length: 31 }, (_, i) => i + 1);
  const pwScore = strength(f.password);

  if (done) {
    return (
      <AuthShell
        badge="Financial & business management system"
        title={<>You&apos;re all set.</>}
        description="Your workspace is being prepared — it usually takes under a minute."
        checks={["No card required", "Cancel anytime"]}
      >
        <div className="space-y-5 text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary"><Check className="h-6 w-6" /></span>
          <h2 className="text-2xl font-semibold">Workspace created</h2>
          <p className="text-sm text-muted-foreground">
            {done.trialDays > 0
              ? `Your ${done.trialDays}-day free trial of the ${done.plan} plan has started.`
              : `You are on the ${done.plan} plan.`}{" "}
            Sign in with <span className="font-medium text-foreground">{f.email}</span> and the password you just chose.
            {done.trialDays > 0 && " You can subscribe from the Subscription page in your dashboard at any time."}
          </p>
          <Button asChild className="w-full rounded-full">
            <a href={done.loginUrl}>Go to your workspace <ArrowRight className="ml-2 h-4 w-4" /></a>
          </Button>
          <p className="text-xs text-muted-foreground">{done.loginUrl}</p>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      badge="Financial & business management system"
      title={<>Your entire business.<br />One powerful platform.</>}
      description={`Create your group, add your first entity and pick a plan. No card required${trialDays ? ` — your ${trialDays}-day free trial starts the moment your workspace goes live` : ""}.`}
      checks={["15+ business modules", "Multi-entity ready", "No card required", "Cancel anytime"]}
      steps={STEPS}
      activeStep={step}
    >
      <div className="space-y-6">
        {step === 0 && (
          <>
            <div>
              <h2 className="text-2xl font-semibold">Tell us about your organization</h2>
              <p className="mt-1 text-sm text-muted-foreground">These details build your chart of accounts, reporting currency and fiscal calendar.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Group name" hint="The legal or trading name of the parent company." error={errors.groupName}>
                <Input value={f.groupName} onChange={(e) => set("groupName", e.target.value)} placeholder="Royaldams Global Ltd" />
              </Field>
              <Field label="Entity name" hint="A branch, subsidiary or business unit — e.g. Abuja Branch." error={errors.entityName}>
                <Input value={f.entityName} onChange={(e) => set("entityName", e.target.value)} placeholder="Abuja Branch" />
              </Field>
              <Field label="Currency">
                <Select value={f.currency} onValueChange={(v) => set("currency", v)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{CURRENCIES.map(([c, n]) => <SelectItem key={c} value={c}>{c} · {n}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
              <Field label="Financial year end">
                <div className="flex gap-2">
                  <Select value={String(f.yearEndMonth)} onValueChange={(v) => set("yearEndMonth", Number(v))}>
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{MONTHS.map((m, i) => <SelectItem key={m} value={String(i + 1)}>{m}</SelectItem>)}</SelectContent>
                  </Select>
                  <Select value={String(f.yearEndDay)} onValueChange={(v) => set("yearEndDay", Number(v))}>
                    <SelectTrigger className="w-24"><SelectValue /></SelectTrigger>
                    <SelectContent>{days.map((d) => <SelectItem key={d} value={String(d)}>{d}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </Field>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <div>
              <h2 className="text-2xl font-semibold">Choose your plan</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {trialDays ? `Paid plans start with a ${trialDays}-day free trial. ` : ""}No card required — cancel anytime.
              </p>
            </div>
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-medium">Billing cycle</p>
                <p className="text-xs text-muted-foreground">{f.groupName} · {f.entityName}</p>
              </div>
              <div className="inline-flex rounded-full border bg-muted p-1 text-xs">
                {[false, true].map((a) => (
                  <button key={String(a)} type="button" onClick={() => set("annual", a)}
                    className={`rounded-full px-3 py-1 ${f.annual === a ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>
                    {a ? "Annual" : "Monthly"}
                  </button>
                ))}
              </div>
            </div>
            {plansLoading ? (
              <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
            ) : (
              <div className="space-y-3">
                {plans.map((p) => (
                  <PlanOption key={p.id} plan={p} annual={f.annual} selected={p.id === tierId} onSelect={() => set("tierId", p.id)} />
                ))}
                {errors.plan && <p className="text-xs text-destructive">{errors.plan}</p>}
              </div>
            )}
            <p className="text-xs text-muted-foreground">Use “Features” to expand what each plan includes. Prices are shown in NGN.</p>
          </>
        )}

        {step === 2 && (
          <>
            <div>
              <h2 className="text-2xl font-semibold">Create your owner account</h2>
              <p className="mt-1 text-sm text-muted-foreground">You&apos;ll be the workspace owner with full access to billing, users and settings.</p>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
              <span><span className="font-medium">{f.groupName}</span> · {f.entityName} · <span className="text-muted-foreground">{chosen?.name} · {f.annual ? "annual" : "monthly"}</span></span>
              <button type="button" className="font-medium text-primary" onClick={() => setStep(0)}>Edit</button>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Full name" error={errors.fullName}><Input value={f.fullName} onChange={(e) => set("fullName", e.target.value)} placeholder="Adaeze Okonkwo" /></Field>
              <Field label="Work email" error={errors.email}><Input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} placeholder="you@company.com" /></Field>
              <Field label="Phone number"><Input value={f.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+234 801 234 5678" /></Field>
              <Field label="Your role">
                <Select value={f.role} onValueChange={(v) => set("role", v)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{ROLES.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
              <Field label="Password" error={errors.password}>
                <div className="relative">
                  <Input type={showPw ? "text" : "password"} value={f.password} onChange={(e) => set("password", e.target.value)} placeholder="At least 8 characters" className="pr-10" />
                  <button type="button" onClick={() => setShowPw(!showPw)} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-label={showPw ? "Hide password" : "Show password"}>
                    {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <div className="flex gap-1 pt-1">
                  {[0, 1, 2, 3].map((i) => <span key={i} className={`h-1 flex-1 rounded-full ${i < pwScore ? "bg-primary" : "bg-muted"}`} />)}
                </div>
              </Field>
              <Field label="Confirm password" error={errors.confirm}>
                <Input type={showPw ? "text" : "password"} value={f.confirm} onChange={(e) => set("confirm", e.target.value)} placeholder="Re-enter password" />
              </Field>
            </div>
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox checked={agree} onCheckedChange={(v) => setAgree(v === true)} />
                I agree to the terms of service and privacy policy.
              </label>
              {errors.agree && <p className="text-xs text-destructive">{errors.agree}</p>}
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                No card details needed{trialDays ? ` — your ${trialDays}-day free trial starts now` : ""}, cancel anytime.
              </p>
            </div>
          </>
        )}

        <div className="flex gap-3 border-t pt-5">
          {step > 0 && (
            <Button type="button" variant="outline" className="rounded-full" onClick={() => setStep(step - 1)} disabled={create.isPending}>
              <ArrowLeft className="mr-2 h-4 w-4" /> Back
            </Button>
          )}
          <Button type="button" className="flex-1 rounded-full" onClick={next} disabled={create.isPending || (step === 1 && plansLoading)}>
            {create.isPending ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Creating your workspace</> :
              step === 0 ? <>Continue to plan selection <ArrowRight className="ml-2 h-4 w-4" /></> :
              step === 1 ? <>Continue to account owner <ArrowRight className="ml-2 h-4 w-4" /></> :
              <>Create workspace <ArrowRight className="ml-2 h-4 w-4" /></>}
          </Button>
        </div>
        <p className="text-center text-xs text-muted-foreground">
          Already have an account? <Link href="/auth/login" className="font-medium text-primary">Sign in to XFinance</Link>
        </p>
      </div>
    </AuthShell>
  );
}
