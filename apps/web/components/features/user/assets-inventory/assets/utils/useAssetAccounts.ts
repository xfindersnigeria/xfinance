import { useMemo } from "react";
import { useAccounts } from "@/lib/api/hooks/useAccounts";
import type { ComboboxOption } from "@/components/ui/searchable-combobox";

/** Fixed Assets accounts live under chart code 12xx (1250 is accumulated depreciation) */
const isFixedAssetCode = (code: string) => code.startsWith("12");
const isAccumulatedDepreciation = (code: string) => code.startsWith("1250");

/**
 * Account choices for posting fixed assets:
 *  - assetAccounts: where an asset's cost is debited (Fixed Assets, not accumulated depreciation)
 *  - paymentAccounts: what the purchase is credited to (bank, cash, payables, opening equity...)
 */
export function useAssetAccounts() {
  const { data, isLoading } = useAccounts({ limit: 1000 });

  return useMemo(() => {
    const accounts: any[] = (data as any)?.data ?? [];
    const label = (a: any): ComboboxOption => ({
      value: a.id,
      label: `${a.code} - ${a.name}`,
      description: a.typeName ?? a.subCategory?.category?.type?.name,
    });
    const typeOf = (a: any) => a.typeName ?? a.subCategory?.category?.type?.name;

    return {
      isLoading,
      assetAccounts: accounts
        .filter((a) => typeOf(a) === "Assets" && isFixedAssetCode(a.code) && !isAccumulatedDepreciation(a.code))
        .map(label),
      paymentAccounts: accounts
        .filter((a) => !(isFixedAssetCode(a.code) && typeOf(a) === "Assets"))
        .map(label),
      nameById: new Map(accounts.map((a) => [a.id as string, `${a.code} - ${a.name}`])),
    };
  }, [data, isLoading]);
}
