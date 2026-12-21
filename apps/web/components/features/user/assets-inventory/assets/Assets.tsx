"use client";
import React from "react";
import { useDebounce } from "use-debounce";
import { Plus, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CustomTable } from "@/components/local/custom/custom-table";
import { CustomModal } from "@/components/local/custom/modal";
import { MODULES } from "@/lib/types/enums";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";
import { useEntityBaseCurrency, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import { ReportExportButtons } from "@/components/features/user/reports/ReportExportButtons";
import type { ReportExportPayload } from "@/lib/reports/export-types";
import { useAssets } from "@/lib/api/hooks/useAssets";
import AssetsHeader, { AssetSummary, AssetView } from "./AssetsHeader";
import AssetCategoriesTable from "./AssetCategoriesTable";
import DepreciationPanel from "./DepreciationPanel";
import AssetBulkImportModal from "./AssetBulkImportModal";
import AssetsForm from "./AssetsForm";
import { createAssetsColumns } from "./AssetsColumn";
import { toDateInput } from "./utils/format";

const EMPTY_SUMMARY: AssetSummary = {
  total: 0,
  inUse: 0,
  inStorage: 0,
  totalCost: 0,
  depreciableValue: 0,
  uncategorised: 0,
  fullyDepreciated: 0,
};

export default function Assets() {
  const sym = useEntityCurrencySymbol();
  const currency = useEntityBaseCurrency();
  const { openModal, isOpen, closeModal } = useModal();
  const [view, setView] = React.useState<AssetView>("categories");
  const [importOpen, setImportOpen] = React.useState(false);
  const [categoryFilter, setCategoryFilter] = React.useState<{ id: string; name: string } | null>(null);
  const [searchTerm, setSearchTerm] = React.useState("");
  const [debouncedSearchTerm] = useDebounce(searchTerm, 300);

  const { data: assetsResponse, isLoading: loading } = useAssets({
    search: debouncedSearchTerm,
    categoryId: categoryFilter?.id,
  });
  const assetsData = (assetsResponse as any)?.data?.assets || [];
  // Summary always covers every asset, regardless of search/filter
  const summary: AssetSummary = (assetsResponse as any)?.data?.summary || EMPTY_SUMMARY;

  const showRegister = (filter: { id: string; name: string } | null) => {
    setCategoryFilter(filter);
    setView("register");
  };

  // PDF / Excel export goes through the shared report exporter (same branding
  // and layout as every other report). Book value = cost - accumulated depreciation.
  const buildExport = (): ReportExportPayload | null => {
    if (!assetsData.length) return null;
    const sum = (key: string) =>
      assetsData.reduce((s: number, a: any) => s + (Number(a[key]) || 0), 0);
    return {
      title: categoryFilter ? `Fixed Asset Register - ${categoryFilter.name}` : "Fixed Asset Register",
      scope: "entity",
      period: `As at ${toDateInput(new Date().toISOString())}`,
      currency,
      landscape: true,
      summary: [
        { label: "Assets", value: assetsData.length, format: "number" },
        { label: "Total Cost", value: sum("purchaseCost"), format: "amount" },
        { label: "Total Book Value", value: sum("currentValue"), format: "amount" },
      ],
      columns: [
        { key: "name", label: "Asset" },
        { key: "code", label: "Code" },
        { key: "category", label: "Category" },
        { key: "rate", label: "Depr. %", format: "percent" },
        { key: "date", label: "Purchase Date" },
        { key: "cost", label: "Purchase Cost", format: "amount" },
        { key: "accum", label: "Accum. Depreciation", format: "amount" },
        { key: "book", label: "Book Value", format: "amount" },
        { key: "status", label: "Status" },
      ],
      sections: [
        {
          rows: [
            ...assetsData.map((a: any) => ({
              cells: {
                name: a.name,
                code: a.serialNumber,
                category: a.category?.name ?? "Uncategorised",
                rate: a.category?.depreciationRate ?? null,
                date: toDateInput(a.purchaseDate),
                cost: a.purchaseCost ?? 0,
                accum: a.accumulatedDepreciation ?? 0,
                book: a.currentValue ?? 0,
                status: a.status === "in_storage" ? "In Storage" : "In Use",
              },
            })),
            {
              kind: "total" as const,
              cells: {
                name: "Total",
                cost: sum("purchaseCost"),
                accum: sum("accumulatedDepreciation"),
                book: sum("currentValue"),
              },
            },
          ],
        },
      ],
    };
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <AssetsHeader
        summary={summary}
        loading={loading}
        view={view}
        onViewChange={setView}
        onReviewUncategorised={() => showRegister({ id: "uncategorised", name: "Uncategorised" })}
      />

      <DepreciationPanel />

      {view === "categories" ? (
        <AssetCategoriesTable onSelectCategory={showRegister} />
      ) : (
        <CustomTable
          searchPlaceholder="Search assets by name, code or category"
          tableTitle="Detailed Asset Register"
          columns={createAssetsColumns(sym)}
          data={assetsData}
          pageSize={10}
          loading={loading}
          onSearchChange={setSearchTerm}
          display={{ searchComponent: true }}
          headerActions={
            <>
              {categoryFilter && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  onClick={() => setCategoryFilter(null)}
                >
                  Clear filter ({categoryFilter.name}) <X className="h-3.5 w-3.5" />
                </Button>
              )}
              <ReportExportButtons getPayload={buildExport} disabled={!assetsData.length} />
              <Button variant="outline" className="rounded-2xl" onClick={() => setImportOpen(true)}>
                <Upload /> Import
              </Button>
              <Button className="rounded-2xl" onClick={() => openModal(MODAL.ASSET_CREATE)}>
                <Plus /> New Asset
              </Button>
            </>
          }
        />
      )}

      <AssetBulkImportModal open={importOpen} onOpenChange={setImportOpen} />

      <CustomModal
        title="Register New Fixed Asset"
        description="Record an asset for tracking, valuation, and automatic depreciation computation."
        module={MODULES.ASSETS}
        open={isOpen(MODAL.ASSET_CREATE)}
        onOpenChange={(v) => (v ? openModal(MODAL.ASSET_CREATE) : closeModal(MODAL.ASSET_CREATE))}
      >
        <AssetsForm />
      </CustomModal>
    </div>
  );
}
