"use client";
import { toPagination } from "@/components/local/custom/custom-table/pagination";
import { useState } from "react";
import { CustomTable } from "@/components/local/custom/custom-table";
import { billsColumns } from "./BillsColumns";
import BillsHeader from "./BillsHeader";
import { useBills } from "@/lib/api/hooks/usePurchases";
import { useDebounce } from "use-debounce";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";

export default function Bills() {
  const [searchTerm, setSearchTerm] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(10);
  // const [categoryFilter, setCategoryFilter] = useState("All Categories");
  const [debouncedSearchTerm] = useDebounce(searchTerm, 300);
  const { openModal } = useModal();

  const { data, isLoading } = useBills({
    search: debouncedSearchTerm,
    page: currentPage,
    limit: rowsPerPage,
    // category: categoryFilter === "All Categories" ? undefined : categoryFilter,
  });

  const bills = (data as any)?.bills || [];
  const totalBills = (data as any)?.total || 0;

  console.log(data, "Fetched bills:"); // Debug log to check fetched data

  return (
    <div className="space-y-4">
      <BillsHeader loading={isLoading} data={data as any} />
      <CustomTable
        pagination={toPagination(data, currentPage, setCurrentPage, rowsPerPage)}
        searchPlaceholder="Search bills..."
        tableTitle="All Bills"
        columns={billsColumns as any}
        data={bills}
        onRowClick={(row: any) => openModal(MODAL.BILL_VIEW + "-" + row.id)}
        pageSize={rowsPerPage}
        onSearchChange={(v: any) => { setSearchTerm(v); setCurrentPage(1); }}
        statusOptions={[
          "All Categories",
          "Office Supplies",
          "Utilities",
          "Travel",
          "Meals & Entertainment",
          "Equipment",
          "Repairs & Maintenance",
          "Professional Services",
          "Other",
        ]}
        // onStatusChange={(v: any) => { setCategoryFilter(v); setCurrentPage(1); }}
        display={{
          statusComponent: false,
          filterComponent: false,
          searchComponent: true,
          methodsComponent: false,
        }}
        loading={isLoading}
      />
    </div>
  );
}
