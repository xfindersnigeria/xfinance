"use client";

import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Download, Printer } from "lucide-react";
import { toast } from "sonner";
import { useCustomerStatement } from "@/lib/api/hooks/useSales";
import { downloadCustomerStatement } from "@/lib/api/services/salesService";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerId: string;
  customerName: string;
}

type Preset = "this-month" | "last-month" | "this-year" | "all" | "custom";

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function rangeFor(preset: Preset): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  if (preset === "last-month") return { from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 0)) };
  if (preset === "this-year") return { from: iso(new Date(y, 0, 1)), to: iso(new Date(y, 11, 31)) };
  if (preset === "all") return { from: "2000-01-01", to: iso(now) };
  return { from: iso(new Date(y, m, 1)), to: iso(new Date(y, m + 1, 0)) };
}

const showDate = (s: string) =>
  new Date(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

/** A customer's statement of account: what was invoiced, what they paid, and what they still owe. */
export default function CustomerStatementDialog({ open, onOpenChange, customerId, customerName }: Props) {
  const sym = useEntityCurrencySymbol();
  const [preset, setPreset] = useState<Preset>("this-month");
  const [range, setRange] = useState(() => rangeFor("this-month"));
  const [busy, setBusy] = useState<"print" | "pdf" | null>(null);

  useEffect(() => {
    if (preset !== "custom") setRange(rangeFor(preset));
  }, [preset]);

  const validRange = !!range.from && !!range.to && range.from <= range.to;
  const { data: s, isLoading, isError } = useCustomerStatement(customerId, range.from, range.to, open && validRange);
  const m = useMemo(() => (n: number) => fmtAmount(n, sym), [sym]);

  async function pdf(mode: "print" | "pdf") {
    setBusy(mode);
    // open the tab first: browsers block a window opened after an await
    const tab = mode === "print" ? window.open("", "_blank") : null;
    try {
      const blob = await downloadCustomerStatement(customerId, range.from, range.to);
      const url = URL.createObjectURL(blob);
      if (tab) tab.location.href = url;
      else {
        const a = document.createElement("a");
        a.href = url;
        a.download = `statement-${customerName.replace(/[^a-z0-9]+/gi, "-")}.pdf`;
        a.click();
      }
    } catch (e: any) {
      tab?.close();
      toast.error(e?.message || "Could not create the statement PDF");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-3xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle>Statement of Account</DialogTitle>
        </DialogHeader>

        <div className="flex flex-wrap items-end gap-3">
          <div className="w-44">
            <Select value={preset} onValueChange={(v) => setPreset(v as Preset)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="this-month">This month</SelectItem>
                <SelectItem value="last-month">Last month</SelectItem>
                <SelectItem value="this-year">This year</SelectItem>
                <SelectItem value="all">All time</SelectItem>
                <SelectItem value="custom">Custom range</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {preset === "custom" && (
            <>
              <Input type="date" className="w-40" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
              <span className="text-sm text-gray-500 pb-2">to</span>
              <Input type="date" className="w-40" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
            </>
          )}
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" className="gap-2" disabled={!validRange || busy !== null} onClick={() => pdf("print")}>
              <Printer className="w-4 h-4" /> Print
            </Button>
            <Button variant="outline" size="sm" className="gap-2" disabled={!validRange || busy !== null} onClick={() => pdf("pdf")}>
              <Download className="w-4 h-4" /> Download PDF
            </Button>
          </div>
        </div>
        {!validRange && <p className="text-sm text-amber-700">The start date must be on or before the end date.</p>}

        {isLoading && <p className="py-8 text-center text-sm text-gray-500">Loading statement...</p>}
        {isError && <p className="py-8 text-center text-sm text-red-600">Could not load the statement.</p>}

        {s && validRange && (
          <div className="space-y-4">
            <div className="text-center">
              <p className="text-lg font-semibold">Customer Statement for {s.customer.name}</p>
              <p className="text-sm text-gray-500">From {showDate(s.from)} to {showDate(s.to)}</p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                ["Opening balance", s.opening],
                ["Invoiced", s.charges],
                ["Payments received", s.payments],
                ["Balance due", s.closing],
              ].map(([label, value]) => (
                <div key={label as string} className="rounded-lg border p-3">
                  <p className="text-xs text-gray-500">{label}</p>
                  <p className="text-base font-semibold">{m(value as number)}</p>
                </div>
              ))}
            </div>

            <div className="rounded-lg border overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-gray-600">
                  <tr>
                    <th className="p-2 text-left">Date</th>
                    <th className="p-2 text-left">Transaction</th>
                    <th className="p-2 text-right">Amount</th>
                    <th className="p-2 text-right">Payments</th>
                    <th className="p-2 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  <tr className="text-gray-500">
                    <td className="p-2">{showDate(s.from)}</td>
                    <td className="p-2">Opening balance</td>
                    <td className="p-2 text-right"></td>
                    <td className="p-2 text-right"></td>
                    <td className="p-2 text-right">{m(s.opening)}</td>
                  </tr>
                  {s.rows.length === 0 && (
                    <tr><td colSpan={5} className="p-4 text-center text-gray-500">No invoices or payments in this period.</td></tr>
                  )}
                  {s.rows.map((r, i) => (
                    <tr key={i}>
                      <td className="p-2 whitespace-nowrap">{showDate(r.date)}</td>
                      <td className="p-2 break-words">{r.description}</td>
                      <td className="p-2 text-right">{r.charge ? m(r.charge) : ""}</td>
                      <td className="p-2 text-right text-green-700">{r.payment ? m(r.payment) : ""}</td>
                      <td className="p-2 text-right">{m(r.balance)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-gray-50 font-semibold">
                    <td className="p-2" colSpan={4}>Balance due</td>
                    <td className="p-2 text-right">{m(s.closing)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {s.outstanding.length > 0 && (
              <div>
                <p className="text-sm font-semibold mb-2">Outstanding invoices</p>
                <div className="rounded-lg border divide-y text-sm">
                  {s.outstanding.map((o) => (
                    <div key={o.invoiceNumber} className="flex justify-between p-2">
                      <span>{o.invoiceNumber} <span className="text-gray-500">· due {showDate(o.dueDate)}</span></span>
                      <span className="font-medium">{m(o.balance)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
