"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation } from "@tanstack/react-query";
import Image from "next/image";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import AuthShell from "./AuthShell";
import { resetPassword } from "@/lib/api/services/authService";
import { GroupCustomization } from "@/lib/utils/colorUtils";

/** Landing page of the "set your password" email link (email + one-time token in the URL). */
export default function SetPasswordForm({ customization, platform }: { customization?: GroupCustomization; platform: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  const email = params.get("email") || "";
  const token = params.get("token") || "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");

  const save = useMutation({
    mutationFn: () => resetPassword({ email, otp: token, newPassword: password }),
    onSuccess: () => {
      toast.success("Password saved. Please sign in.");
      router.push("/auth/login");
    },
    onError: (e: Error) => setError(e.message),
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (password.length < 8) return setError("Use at least 8 characters.");
    if (password !== confirm) return setError("Passwords do not match.");
    setError("");
    save.mutate();
  }

  const content = (
      <div className="mx-auto w-full max-w-md">
        <h2 className="text-3xl font-semibold">Set your password</h2>
        <p className="mb-6 mt-1 text-sm text-muted-foreground">
          {email ? <>For <span className="font-medium text-foreground">{email}</span>.</> : "This link is incomplete — open it from your email."}
        </p>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-1.5">
            <Label>New password</Label>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" autoComplete="new-password" />
          </div>
          <div className="space-y-1.5">
            <Label>Confirm password</Label>
            <Input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Re-enter password" autoComplete="new-password" />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full rounded-full" disabled={save.isPending || !email || !token}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save password"}
          </Button>
        </form>
      </div>
  );

  // Company hosts keep their own branded look (login background image, no platform panel)
  if (!platform) {
    return (
      <div className="flex h-screen gap-10 bg-[#f2f5fc] p-4">
        <div className="relative hidden h-full w-1/2 overflow-hidden rounded-2xl border bg-background md:flex">
          <Image src={customization?.loginBgUrl || "/images/auth.jpg"} alt="" fill priority className="object-cover" />
        </div>
        <div className="mx-auto flex h-full w-full max-w-md flex-col justify-center p-4 md:w-1/2">{content}</div>
      </div>
    );
  }

  return (
    <AuthShell
      siteName={customization?.siteName}
      bgUrl={customization?.loginBgUrl}
      badge="Client portal"
      title={<>Choose your password.</>}
      description="Set a password of your own to finish setting up your account."
      checks={["Bank-grade encryption", "Role-based access", "Full audit trail"]}
    >
      {content}
    </AuthShell>
  );
}
