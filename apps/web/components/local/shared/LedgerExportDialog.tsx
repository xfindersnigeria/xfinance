"use client";

import React, { useState } from "react";
import { Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { apiClient } from "@/lib/api/client";
import { useExportReport } from "@/lib/api/hooks/useReports";
import { useEntityBaseCurrency } from "@/lib/api/hooks/useCurrencyFormat";
import type { ReportExportColumn, ReportExportFormat, ReportExportPayload } from "@/lib/reports/export-types";

interface LedgerStatement {
  account: { id: string; name: string; code: string | null; type: string | null };
  openingBalance: number;
  closingBalance: number;
  totalDebit: number;
  totalCredit: number;
  rows: { id: string; date: string; reference: string | null; description: string; debit: number; credit: number; balance: number }[];
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const COLUMNS: ReportExportColumn[] = [
  { key: "date", label: "Date" },
  { key: "reference", label: "Reference" },
  { key: "description", label: "Description" },
  { key: "debit", label: "Debit", format: "amount" },
  { key: "credit", label: "Credit", format: "amount" },
  { key: "balance", label: "Balance", format: "amount" },
];

/**
 * Export one account's ledger for a chosen period as PDF or Excel (CSV): opening balance, every
 * transaction with its running balance, totals and closing balance. Leave both dates empty for
 * everything the account has ever recorded.
 */
export default function LedgerExportDialog({
  open,
  onOpenChange,
  accountId,
  accountName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The ledger account (chart-of-accounts id; for a bank account, its linked account) */
  accountId: string;
  accountName: string;
}) {
  const currency = useEntityBaseCurrency();
  const exportReport = useExportReport();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState<ReportExportFormat | null>(null);

  const preset = (kind: "month" | "lastMonth" | "year" | "all") => {
    const now = new Date();
    if (kind === "all") {
      setFrom("");
      setTo("");
    } else if (kind === "month") {
      setFrom(iso(new Date(now.getFullYear(), now.getMonth(), 1)));
      setTo(iso(now));
    } else if (kind === "lastMonth") {
      setFrom(iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)));
      setTo(iso(new Date(now.getFullYear(), now.getMonth(), 0)));
    } else {
      setFrom(iso(new Date(now.getFullYear(), 0, 1)));
      setTo(iso(now));
    }
  };

  async function run(format: ReportExportFormat) {
    if (from && to && from > to) {
      toast.error("The start date is after the end date");
      return;
    }
    setBusy(format);
    try {
      const qs = new URLSearchParams();
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      const s = await apiClient<LedgerStatement>(`account-transactions/account/${accountId}/ledger${qs.size ? `?${qs}` : ""}`, { method: "GET" });
      const period = from || to ? `${from || "start"} to ${to || "today"}` : "All dates";
      const title = `Ledger - ${s.account.code ? `${s.account.code} ` : ""}${s.account.name || accountName}`;
      const payload: ReportExportPayload = {
        title,
        scope: "entity",
        period,
        currency: currency || undefined,
        summary: [
          { label: "Opening balance", value: s.openingBalance, format: "amount" },
          { label: "Total debits", value: s.totalDebit, format: "amount" },
          { label: "Total credits", value: s.totalCredit, format: "amount" },
          { label: "Closing balance", value: s.closingBalance, format: "amount" },
        ],
        columns: COLUMNS,
        sections: [
          {
            rows: [
              { kind: "header", cells: { date: "", reference: "", description: "Opening balance", debit: null, credit: null, balance: s.openingBalance } },
              ...s.rows.map((r) => ({
                cells: { date: r.date, reference: r.reference ?? "", description: r.description, debit: r.debit || null, credit: r.credit || null, balance: r.balance },
              })),
              { kind: "total" as const, cells: { date: "", reference: "", description: "Total / closing balance", debit: s.totalDebit, credit: s.totalCredit, balance: s.closingBalance } },
            ],
          },
        ],
        notes: s.rows.length === 0 ? ["There are no transactions in this period."] : undefined,
      };
      exportReport.mutate({ payload, format });
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load the ledger");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Export ledger</DialogTitle>
          <DialogDescription>{accountName}. Choose the period, or leave both dates empty for everything.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-sm font-medium text-gray-900">
              From
              <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm font-normal" />
            </label>
            <label className="space-y-1 text-sm font-medium text-gray-900">
              To
              <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm font-normal" />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => preset("month")}>This month</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => preset("lastMonth")}>Last month</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => preset("year")}>This year</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => preset("all")}>All dates</Button>
          </div>
          <p className="text-xs text-gray-500">
            Includes the balance at the start of the period, every transaction with its running balance, and the closing balance{currency ? ` (amounts in ${currency})` : ""}.
          </p>
        </div>
        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" className="gap-2" disabled={busy !== null} onClick={() => run("csv")}>
            {busy === "csv" ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />} Excel (CSV)
          </Button>
          <Button className="gap-2" disabled={busy !== null} onClick={() => run("pdf")}>
            {busy === "pdf" ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />} PDF
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
