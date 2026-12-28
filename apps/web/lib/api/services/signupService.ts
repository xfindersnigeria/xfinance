import { apiClient } from "@/lib/api/client";

export interface SignupPlan {
  id: string;
  name: string;
  description: string | null;
  monthlyPrice: number;
  yearlyPrice: number;
  maxUsers: number | null;
  maxEntities: number | null;
  customBranding: boolean;
  prioritySupport: boolean;
  modules: string[];
}

export interface SignupPlans {
  trialDays: number;
  plans: SignupPlan[];
}

export interface SignupPayload {
  groupName: string;
  entityName: string;
  currency: string;
  yearEndMonth: number;
  yearEndDay: number;
  tierId: string;
  billingCycle: "Monthly" | "Annual";
  fullName: string;
  email: string;
  phone?: string;
  role?: string;
  password: string;
}

export interface SignupResult {
  subdomain: string;
  loginUrl: string;
  trialDays: number;
  plan: string;
}

export const getSignupPlans = () => apiClient<SignupPlans>("public/signup/plans", { method: "GET" });

export const signup = (payload: SignupPayload) =>
  apiClient<SignupResult>("public/signup", { method: "POST", body: JSON.stringify(payload) });
