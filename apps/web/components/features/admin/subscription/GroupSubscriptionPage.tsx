'use client';

import React from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { verifyCheckout } from '@/lib/api/services/subscriptionService';
import { Skeleton } from '@/components/ui/skeleton';
import { useSubscriptionTiers, useCurrentSubscription } from '@/lib/api/hooks/useSubscription';
import { SubscriptionTierCard } from './SubscriptionTierCard';
import { CurrentSubscriptionCard } from './CurrentSubscriptionCard';
import { SubscriptionTier } from '@/lib/api/services/subscriptionService';

export function GroupSubscriptionPage() {
  const { data: tiers = [], isLoading: tiersLoading } = useSubscriptionTiers();
  const { data: currentSubscription } = useCurrentSubscription();
  const params = useSearchParams();
  const router = useRouter();
  const queryClient = useQueryClient();
  const reference = params.get('reference');

  // Back from Paystack: confirm the payment, then refresh the plan, menus and limits
  React.useEffect(() => {
    if (!reference) return;
    let cancelled = false;
    verifyCheckout(reference)
      .then((r) => {
        if (cancelled) return;
        if (r.status === 'Paid') toast.success(`Payment received - you are on the ${r.tierName} plan.`);
        else toast.info('Payment not completed yet. If you were charged, it will appear here shortly.');
        queryClient.invalidateQueries({ queryKey: ['subscription'] });
        queryClient.invalidateQueries({ queryKey: ['whoami'] });
      })
      .catch((e) => !cancelled && toast.error(e instanceof Error ? e.message : 'Could not confirm payment'))
      .finally(() => !cancelled && router.replace('/subscription'));
    return () => {
      cancelled = true;
    };
  }, [reference, router, queryClient]);

  if (tiersLoading) {
    return (
      <div className="space-y-8 p-4">
        {/* Header */}
        <div className="space-y-2">
          <h1 className="text-3xl font-bold tracking-tight">Subscription Plans</h1>
          <p className="text-sm text-muted-foreground">
            Choose the right plan for your organization
          </p>
        </div>

        {/* Current Subscription Skeleton */}
        <div>
          <Skeleton className="h-32 w-full rounded-lg" />
        </div>

        {/* Plans Skeleton */}
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="space-y-3 border border-gray-200 rounded-lg p-6">
              <Skeleton className="h-6 w-24" />
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-40 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8 p-4">
      {/* Header */}
      <div className="space-y-2">
        <h1 className="text-3xl font-bold tracking-tight">Subscription Plans</h1>
        <p className="text-sm text-muted-foreground">
          Choose the right plan for your organization
        </p>
      </div>

      {/* Current Subscription Section */}
      <div>
        <h2 className="text-lg font-semibold mb-4">Your Current Subscription</h2>
        <CurrentSubscriptionCard />
      </div>

      {/* Legacy customers are included in their account: no plans, no payment */}
      {currentSubscription?.billingExempt ? (
        <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-900">
          <strong>Legacy plan.</strong> Your account is included with every module and unlimited users and entities — there is nothing to pay.
        </div>
      ) : (
      <div>
        <h2 className="text-lg font-semibold mb-4">Available Plans</h2>
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {tiers.filter((t) => t.isPublic !== false).map((tier) => (
            <SubscriptionTierCard
              key={tier.id}
              id={tier.id}
              name={tier.name}
              description={tier.description}
              maxUsers={tier.maxUsers}
              maxEntities={tier.maxEntities}
              monthlyPrice={tier.monthlyPrice || 0}
              yearlyPrice={tier.yearlyPrice || 0}
              customBranding={tier.customBranding || false}
              prioritySupport={tier.prioritySupport || false}
              subscriptionModules={tier.subscriptionModules}
              isCurrentPlan={currentSubscription?.subscriptionTierId === tier.id}
              currentTierId={currentSubscription?.subscriptionTierId}
            />
          ))}
        </div>
      </div>
      )}

      {/* Info Box */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm">
        <p className="text-blue-900">
          <strong>Note:</strong> Upgrading your subscription will immediately apply the new limits and features. Your billing cycle will be adjusted accordingly.
        </p>
      </div>
    </div>
  );
}
