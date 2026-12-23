"use client";

import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { AlertTriangle, Search } from "lucide-react";
import { useOpenDocuments } from "@/lib/api/hooks/useBanking";
import type { OpenDocument } from "@/lib/api/services/bankingService";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

export interface Allocation {
  documentId: string;
  number: string;
  party: string;
  amount: number;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: "invoice" | "bill";
  /** The bank statement line's amount */
  rowAmount: number;
  rowDescription: string;
  initial: Allocation[];
  /** Already allocated to each document by OTHER lines of this import */
  reserved: Record<string, number>;
  onSave: (allocations: Allocation[]) => void;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Match one bank statement line to open invoices (money in) or bills (money out). Several can be
 * ticked and the line's amount split between them; whatever is not allocated stays on the line to
 * be booked as income/expense.
 */
export default function MatchDocumentDialog({ open, onOpenChange, kind, rowAmount, rowDescription, initial, reserved, onSave }: Props) {
  const sym = useEntityCurrencySymbol();
  const noun = kind === "invoice" ? "invoice" : "bill";
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  // ticked documents with the amount typed for each (kept even when a new search hides them)
  const [picked, setPicked] = useState<Record<string, { doc: Pick<OpenDocument, "id" | "number" | "party" | "outstanding">; amount: string }>>({});

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setDebounced("");
    const next: typeof picked = {};
    initial.forEach((a) => {
      next[a.documentId] = {
        doc: { id: a.documentId, number: a.number, party: a.party, outstanding: Number.POSITIVE_INFINITY },
        amount: String(a.amount),
      };
    });
    setPicked(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const { data: docs = [], isLoading } = useOpenDocuments(kind, debounced, open);
  const availableOf = (d: { id: string; outstanding: number }) => round2(d.outstanding - (reserved[d.id] ?? 0));

  const allocated = round2(Object.values(picked).reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const left = round2(rowAmount - allocated);

  const problems = useMemo(() => {
    const out: string[] = [];
    for (const p of Object.values(picked)) {
      const amt = Number(p.amount);
      if (!(amt > 0)) out.push(`${p.doc.number}: enter an amount`);
      else if (Number.isFinite(p.doc.outstanding) && amt > availableOf(p.doc) + 0.004) {
        out.push(`${p.doc.number}: only ${fmtAmount(availableOf(p.doc), sym)} is still owed`);
      }
    }
    if (left < -0.004) out.push(`You have allocated ${fmtAmount(-left, sym)} more than the statement line`);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, left, reserved]);

  function toggle(d: OpenDocument, on: boolean) {
    setPicked((prev) => {
      const next = { ...prev };
      if (!on) delete next[d.id];
      else {
        const remaining = round2(rowAmount - Object.values(prev).reduce((s, p) => s + (Number(p.amount) || 0), 0));
        const amt = Math.max(0, Math.min(availableOf(d), remaining));
        next[d.id] = { doc: d, amount: amt > 0 ? String(amt) : "" };
      }
      return next;
    });
  }

  function save() {
    onSave(
      Object.values(picked).map((p) => ({
        documentId: p.doc.id,
        number: p.doc.number,
        party: p.doc.party,
        amount: round2(Number(p.amount)),
      })),
    );
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-2xl max-h-[90vh] overflow-y-auto overflow-x-hidden [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>Match to {noun}s</DialogTitle>
          <p className="text-sm text-gray-500 break-all line-clamp-2" title={rowDescription}>
            {fmtAmount(rowAmount, sym)} · {rowDescription}
          </p>
        </DialogHeader>

        <div className="relative">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
          <Input
            className="pl-9"
            placeholder={kind === "invoice" ? "Search by customer name or invoice number" : "Search by vendor name or bill number"}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="rounded-lg border divide-y max-h-72 overflow-y-auto overflow-x-hidden">
          {isLoading && <p className="p-3 text-sm text-gray-500">Loading...</p>}
          {!isLoading && docs.length === 0 && (
            <p className="p-3 text-sm text-gray-500">No unpaid {noun}s found{debounced ? " for that search" : ""}.</p>
          )}
          {docs.map((d) => {
            const avail = availableOf(d);
            const on = !!picked[d.id];
            return (
              <div key={d.id} className={`flex items-center gap-2 p-3 text-sm ${avail <= 0.004 ? "opacity-50" : ""}`}>
                <Checkbox checked={on} disabled={avail <= 0.004} onCheckedChange={(v) => toggle(d, v === true)} />
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{d.party}</p>
                  <p className="text-xs text-gray-500">
                    {d.number} · due {String(d.dueDate).slice(0, 10)} · total {fmtAmount(d.total, sym)}
                  </p>
                </div>
                <div className="text-right whitespace-nowrap">
                  <p className="text-xs text-gray-500">Still owed</p>
                  <p className="font-medium">{fmtAmount(avail, sym)}</p>
                </div>
                <Input
                  className="w-28 shrink-0 text-right"
                  type="number"
                  step="0.01"
                  min="0"
                  disabled={!on}
                  placeholder="Amount"
                  value={picked[d.id]?.amount ?? ""}
                  onChange={(e) => setPicked((prev) => ({ ...prev, [d.id]: { ...prev[d.id], amount: e.target.value } }))}
                />
              </div>
            );
          })}
        </div>

        {/* ticked documents that the current search no longer lists */}
        {Object.values(picked)
          .filter((p) => !docs.some((d) => d.id === p.doc.id))
          .map((p) => (
            <div key={p.doc.id} className="flex items-center gap-3 rounded-lg border bg-gray-50 p-3 text-sm">
              <Checkbox checked onCheckedChange={() => setPicked((prev) => { const n = { ...prev }; delete n[p.doc.id]; return n; })} />
              <div className="flex-1 min-w-0">
                <p className="font-medium truncate">{p.doc.party}</p>
                <p className="text-xs text-gray-500">{p.doc.number}</p>
              </div>
              <Input
                className="w-32 text-right"
                type="number"
                step="0.01"
                min="0"
                value={p.amount}
                onChange={(e) => setPicked((prev) => ({ ...prev, [p.doc.id]: { ...prev[p.doc.id], amount: e.target.value } }))}
              />
            </div>
          ))}

        <div className="flex items-center justify-between rounded-lg border p-3 text-sm">
          <span>
            Allocated <b>{fmtAmount(allocated, sym)}</b> of {fmtAmount(rowAmount, sym)}
          </span>
          <span className={Math.abs(left) < 0.005 ? "text-green-700" : "text-amber-700"}>
            {Math.abs(left) < 0.005 ? "Fully allocated" : left > 0 ? `${fmtAmount(left, sym)} left over` : "Over-allocated"}
          </span>
        </div>
        {left > 0.004 && allocated > 0 && (
          <p className="text-xs text-gray-600">
            The {fmtAmount(left, sym)} left over will be booked as {kind === "invoice" ? "income" : "an expense"}: choose its account on the row.
          </p>
        )}
        {problems.length > 0 && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <ul className="space-y-0.5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={Object.keys(picked).length === 0 || problems.length > 0} onClick={save}>
            Use these {noun}s
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
