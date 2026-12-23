"use client";

import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

/** An amount in the entity's own currency. Table column renderers cannot call hooks, so they render this. */
export default function Money({ value, className }: { value: unknown; className?: string }) {
  const sym = useEntityCurrencySymbol();
  return <span className={className}>{fmtAmount(Number(value) || 0, sym)}</span>;
}
