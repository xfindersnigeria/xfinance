"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  useDepreciationOverview,
  useRunDepreciation,
  useSetDepreciationAutoPost,
} from "@/lib/api/hooks/useAssets";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import { formatDate } from "./utils/format";

/**
 * Monthly depreciation posting: the auto-post switch, closed months still to
 * post (one journal per entity per month), and the months already posted.
 */
export default function DepreciationPanel() {
  const sym = useEntityCurrencySymbol();
  const { data, isLoading } = useDepreciationOverview();
  const run = useRunDepreciation();
  const setAutoPost = useSetDepreciationAutoPost();

  if (isLoading || !data) return null;
  const { autoPost, pending, runs } = data;
  const posting = run.isPending ? run.variables : undefined;

  return (
    <div className="space-y-3 rounded-2xl border bg-card p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="font-semibold">Depreciation posting</h3>
          <p className="text-sm text-muted-foreground">
            Depreciation is charged monthly (the purchase month counts in full) and posted as one
            journal per month: Dr Depreciation Expense, Cr Accumulated Depreciation.
          </p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-sm font-medium">
          Auto-post each month
          <Switch
            checked={autoPost}
            disabled={setAutoPost.isPending}
            onCheckedChange={(v) => setAutoPost.mutate(v)}
          />
        </label>
      </div>

      {pending.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Waiting to be posted</p>
          <ul className="divide-y rounded-lg border">
            {pending.map((p) => {
              const busy = posting?.year === p.year && posting?.month === p.month;
              return (
                <li key={`${p.year}-${p.month}`} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="text-sm">
                    {p.label} <span className="text-muted-foreground">· {fmtAmount(p.amount, sym)}</span>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={run.isPending}
                    onClick={() => run.mutate({ year: p.year, month: p.month })}
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Post"}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {runs.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Posted</p>
          <ul className="divide-y rounded-lg border">
            {runs.slice(0, 6).map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span>
                  {r.label} <span className="text-muted-foreground">· {fmtAmount(r.amount, sym)}</span>
                </span>
                <span className="text-muted-foreground">
                  {r.journalReference ?? "—"} · {r.source === "scheduled" ? "automatic" : "manual"} ·{" "}
                  {formatDate(r.postedAt)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {pending.length === 0 && runs.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Nothing to post yet. Months appear here once they have ended and assets have a category.
        </p>
      )}
    </div>
  );
}
