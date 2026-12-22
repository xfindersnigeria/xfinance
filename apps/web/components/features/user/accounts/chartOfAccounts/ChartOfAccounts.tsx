"use client";
import React from "react";
import { CustomTable } from "@/components/local/custom/custom-table";
import { useAccounts } from "@/lib/api/hooks/useAccounts";
import { chartOfAccountsColumns } from "./ChartOfAccountsColumn";
import ChartOfAccountsHeader from "./ChartOfAccountsHeader";
import { useDebounce } from "use-debounce";
import { useRouter } from "next/navigation";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const ACCOUNT_TYPES = ["Assets", "Liabilities", "Equity", "Revenue", "Expenses"];

export default function ChartOfAccounts() {
  const router = useRouter();
  const [searchTerm, setSearchTerm] = React.useState("");
  const [debouncedSearchTerm] = useDebounce(searchTerm, 300);
  const [page, setPage] = React.useState(1);
  const pageSize = 10;
  const [typeFilter, setTypeFilter] = React.useState("all");

  const { data: accountsResponse, isLoading: loading } = useAccounts({
    search: debouncedSearchTerm,
    page,
    limit: pageSize,
    type: typeFilter === "all" ? undefined : typeFilter,
  });

  const accountsData = (accountsResponse?.data as any) || [];
  const pagination = accountsResponse?.pagination;

  const handleSearchChange = (value: string) => {
    setSearchTerm(value);
    setPage(1); // Reset to first page on search
  };

  const handleRowClick = (account: any) => {
    router.push(`/accounts/chart-of-accounts/${account.id}`);
  };

  return (
    <div className="space-y-4">
      <ChartOfAccountsHeader loading={loading} />
      <div className="flex items-center gap-2">
        <span className="text-sm text-muted-foreground">Account type</span>
        <Select
          value={typeFilter}
          onValueChange={(v) => {
            setTypeFilter(v);
            setPage(1);
          }}
        >
          <SelectTrigger className="w-48 rounded-xl">
            <SelectValue placeholder="All types" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {ACCOUNT_TYPES.map((t) => (
              <SelectItem key={t} value={t}>
                {t}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <CustomTable
        searchPlaceholder="Search accounts..."
        tableTitle="Chart of Accounts"
        columns={chartOfAccountsColumns}
        data={accountsData}
        pageSize={pageSize}
        loading={loading}
        onRowClick={handleRowClick}
        onSearchChange={handleSearchChange}
        display={{ searchComponent: true }}
        pagination={{
          page,
          totalPages: pagination?.totalPages || 1,
          total: pagination?.total,
          onPageChange: setPage,
        }}
      />
    </div>
  );
}
