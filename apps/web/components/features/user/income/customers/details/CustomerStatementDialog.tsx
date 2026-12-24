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
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-5xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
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
          <div className="space-y-3">
            <div className="text-center">
              <p className="text-lg font-semibold">Customer Statement for {s.customer.name}</p>
              <p className="text-sm text-gray-500">From {showDate(s.from)} To {showDate(s.to)}</p>
            </div>

            {/* The statement itself, laid out as a document */}
            <div className="rounded-lg border bg-white p-4 sm:p-8 shadow-sm space-y-8">
              <div className="flex items-start justify-between gap-4">
                <div>{s.entity.logoUrl && <img src={s.entity.logoUrl} alt="" className="h-12 max-w-[8rem] object-contain" />}</div>
                <div className="text-right text-sm leading-6 text-gray-700">
                  <p className="font-semibold text-gray-900">{s.entity.name}</p>
                  {s.entity.address && <p>{s.entity.address}</p>}
                  {s.entity.email && <p>{s.entity.email}</p>}
                  {s.entity.phone && <p>{s.entity.phone}</p>}
                </div>
              </div>

              <div className="flex flex-col sm:flex-row justify-between gap-6">
                <div className="text-sm leading-6 text-gray-700">
                  <p className="font-semibold text-gray-900">To</p>
                  <p className="font-medium text-primary">{s.customer.name}</p>
                  {s.customer.address && <p>{s.customer.address}</p>}
                  {(s.customer.city || s.customer.state) && <p>{[s.customer.city, s.customer.state].filter(Boolean).join(", ")}</p>}
                  {s.customer.email && <p>{s.customer.email}</p>}
                </div>

                <div className="w-full sm:w-80">
                  <p className="text-2xl font-bold text-right text-gray-900">Statement of Accounts</p>
                  <p className="text-sm text-right text-gray-600 border-b-2 border-gray-800 pb-1 mb-3">
                    {showDate(s.from)} To {showDate(s.to)}
                  </p>
                  <div className="text-sm">
                    <p className="bg-gray-100 px-2 py-1.5 font-semibold">Account Summary</p>
                    {[
                      ["Opening Balance", s.opening],
                      ["Invoiced Amount", s.charges],
                      ["Amount Received", s.payments],
                    ].map(([label, value]) => (
                      <div key={label as string} className="flex justify-between px-2 py-1.5">
                        <span>{label}</span>
                        <span>{m(value as number)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between px-2 py-1.5 mt-1 border-t-2 border-gray-800">
                      <span>Balance Due</span>
                      <span className="font-semibold">{m(s.closing)}</span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-800 text-white">
                    <tr>
                      <th className="p-2 text-left font-semibold">Date</th>
                      <th className="p-2 text-left font-semibold">Transactions</th>
                      <th className="p-2 text-left font-semibold">Details</th>
                      <th className="p-2 text-right font-semibold">Amount</th>
                      <th className="p-2 text-right font-semibold">Payments</th>
                      <th className="p-2 text-right font-semibold">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    <tr>
                      <td className="p-2 whitespace-nowrap">{showDate(s.from)}</td>
                      <td className="p-2">***Opening Balance***</td>
                      <td className="p-2"></td>
                      <td className="p-2 text-right">{m(s.opening)}</td>
                      <td className="p-2"></td>
                      <td className="p-2 text-right">{m(s.opening)}</td>
                    </tr>
                    {s.rows.map((r, i) => (
                      <tr key={i}>
                        <td className="p-2 whitespace-nowrap">{showDate(r.date)}</td>
                        <td className="p-2">{r.type}</td>
                        <td className="p-2 break-words">{r.details}</td>
                        <td className="p-2 text-right">{r.charge ? m(r.charge) : ""}</td>
                        <td className="p-2 text-right">{r.payment ? m(r.payment) : ""}</td>
                        <td className="p-2 text-right">{m(r.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2">
                      <td className="p-2 pt-3 text-right font-semibold" colSpan={5}>Balance Due</td>
                      <td className="p-2 pt-3 text-right font-semibold">{m(s.closing)}</td>
                    </tr>
                  </tfoot>
                </table>
                {s.rows.length === 0 && <p className="p-3 text-center text-sm text-gray-500">No invoices or payments in this period.</p>}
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
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
