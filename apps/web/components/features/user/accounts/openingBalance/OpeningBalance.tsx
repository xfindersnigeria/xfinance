"use client";
import React from "react";
import { useAccounts, useOpeningBalances } from "@/lib/api/hooks/useAccounts";
import { useDebounce } from "use-debounce";
import OpeningBalanceHeader from "./OpeningBalanceHeader";
import OpeningBalanceForm from "./OpeningBalanceForm";
import { CustomTable } from "@/components/local/custom/custom-table";
import { createOpeningBalanceColumns } from "./OpeningBalanceColumn";
import { useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

export default function OpeningBalance() {
  const sym = useEntityCurrencySymbol();
  const [searchTerm, setSearchTerm] = React.useState("");
  const [debouncedSearchTerm] = useDebounce(searchTerm, 300);
  const [page, setPage] = React.useState(1);
  const pageSize = 10;
  const [correcting, setCorrecting] = React.useState<any | null>(null);
  const handleCorrect = (row: any) => {
    setCorrecting(row);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const { data: accountsResponse, isLoading: accountsLoading } = useAccounts({
    search: debouncedSearchTerm,
  });

  const { data: openingBalancesResponse, isLoading: balancesLoading } =
    useOpeningBalances({
      search: debouncedSearchTerm,
      page,
      limit: pageSize,
    });

  const accountsData = (accountsResponse as any)?.data || [];
  const openingBalancesData = (openingBalancesResponse as any)?.data || [];

  console.log("Opening Balances Data:", openingBalancesData);

  const handleSearchChange = (value: string) => {
    setSearchTerm(value);
    setPage(1); // Reset to first page on search
  };

  return (
    <div className="space-y-4">
      <OpeningBalanceHeader loading={accountsLoading} />

      <OpeningBalanceForm
        key={correcting?.id ?? "new"}
        accounts={accountsData}
        correcting={correcting}
        onSuccess={() => setCorrecting(null)}
      />

      <CustomTable
        searchPlaceholder="Search opening balances..."
        tableTitle="Opening Balances History"
        columns={createOpeningBalanceColumns(sym, handleCorrect)}
        data={openingBalancesData as any}
        pageSize={10}
        loading={balancesLoading}
        onSearchChange={handleSearchChange}
        display={{ searchComponent: true }}
        pagination={{
          page: openingBalancesData.currentPage,
          totalPages: openingBalancesData.totalPages || 1,
          total: openingBalancesData.total,
          onPageChange: setPage,
        }}
      />
    </div>
  );
}
