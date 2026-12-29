"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Eye, EyeOff, Mail, Lock, AlertCircle } from "lucide-react";
import Link from "next/link";
import { loginSchema, LoginCredentials } from "@/lib/schema";
import Logo from "@/components/local/shared/Logo";
import AuthShell from "@/components/local/auth/AuthShell";
import { BarChart3, Building2, Users } from "lucide-react";
import { useLogin } from "@/lib/api/hooks/useAuth";
import { GroupCustomization } from "@/lib/utils/colorUtils";

/** Sign-in for the platform (admin) host only. Company hosts use shared/LoginForm. */
export default function PlatformLoginForm({
  customization,
}: {
  customization?: GroupCustomization;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirectUrl = searchParams.get("redirect") || "/dashboard";

  const [loginError, setLoginError] = useState<string | null>(null);

  // Use the custom login hook
  const {
    mutate: login,
    isPending,
  } = useLogin({
    onSuccess: () => {
      setLoginError(null);
      toast.success("Login successful!");
      router.push(redirectUrl);
    },
    onError: (error) => {
      setLoginError(error.message);
      toast.error(error.message);
    },
  });

  const [showPassword, setShowPassword] = useState(false);

  const form = useForm<LoginCredentials>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: "",
      password: "",
    },
  });

  function onSubmit(values: LoginCredentials) {
    login(values);
  }

  const logoSrc = customization?.logoUrl || "/images/logo.png";

  const features = [
    { icon: BarChart3, title: "Live financials", text: "Revenue, cash and liabilities update as you post." },
    { icon: Building2, title: "Multi-entity consolidation", text: "Roll every branch into one group view." },
    { icon: Users, title: "Payroll & compliance", text: "PAYE, pension and payslips in a few clicks." },
  ];

  return (
    <AuthShell
      siteName={customization?.siteName}
      bgUrl={customization?.loginBgUrl}
      badge="Client portal"
      title={<>Welcome back to<br />your workspace.</>}
      description="Sign in to pick up your books, invoices, payroll and multi-entity reporting exactly where you left off."
      checks={["Bank-grade encryption", "Role-based access", "Full audit trail"]}
      leftExtra={features.map((f) => (
        <div key={f.title} className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/30"><f.icon className="h-4 w-4" /></span>
          <span>
            <span className="block text-sm">{f.title}</span>
            <span className="block text-xs text-white/60">{f.text}</span>
          </span>
        </div>
      ))}
    >
      <div className="mx-auto w-full max-w-md">
        <Logo logoUrl={logoSrc} className="mb-6 !justify-start" />
        <h2 className="text-3xl font-semibold">Sign in</h2>
        <p className="mt-1 mb-6 text-sm text-muted-foreground">
          Use the work email you signed up with to access your workspace.
        </p>
        {loginError && (
          <div className="mb-4 flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{loginError}</span>
          </div>
        )}
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" onChange={() => setLoginError(null)}>
            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Work email</FormLabel>
                  <div className="relative">
                    <FormControl>
                      <Input placeholder="you@company.com" {...field} className="pl-10" />
                    </FormControl>
                    <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="password"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Password</FormLabel>
                  <div className="relative">
                    <FormControl>
                      <Input type={showPassword ? "text" : "password"} placeholder="Enter your password" {...field} className="pl-10 pr-10" />
                    </FormControl>
                    <Lock className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="flex items-center justify-between text-sm">
              <span className="text-xs text-muted-foreground">Joining a team workspace? Ask your admin to invite your work email.</span>
              <Link href="/auth/forgot-password" className="shrink-0 font-medium text-primary hover:underline">
                Forgot password?
              </Link>
            </div>
            <Button type="submit" disabled={isPending} className="w-full gap-2 rounded-full">
              {isPending ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  <span>Please wait</span>
                </>
              ) : (
                <span>Sign in</span>
              )}
            </Button>
          </form>
        </Form>
        <p className="mt-6 text-center text-xs text-muted-foreground">
          New to XFinance?{" "}
          <Link href="/auth/signup" className="font-medium text-primary hover:underline">
            Start your free trial
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
