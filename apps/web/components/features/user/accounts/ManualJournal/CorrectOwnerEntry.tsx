"use client";

import React, { useMemo, useState } from "react";
import { Loader2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAccounts, useCorrectOwnerEntry } from "@/lib/api/hooks/useAccounts";
import { useBankAccounts } from "@/lib/api/hooks/useBanking";

type Kind = "contribution" | "drawing" | "transfer" | "expense" | "income";

/**
 * Fix a posted owner contribution / drawing, expense or income entry that was entered the wrong way
 * round, as the wrong type, or against the wrong account. The original is reversed and the right entry posted on the same date in one step,
 * so nothing is deleted and the ledger is never left half-corrected.
 */
export default function CorrectOwnerEntry({ journal, onDone }: { journal: any; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  // OWC / RCT = the bank was debited (money in); OWD / EXP = the bank was credited (money out)
  const [direction, setDirection] = useState<"in" | "out">(/^(OWC|RCT)/.test(journal.reference ?? "") ? "in" : "out");
  const [kind, setKind] = useState<Kind | "">("");
  const [accountId, setAccountId] = useState("");
  const [reason, setReason] = useState("");
  const correct = useCorrectOwnerEntry();

  const { data: equityData } = useAccounts({ type: "Equity", limit: 500 });
  const { data: expenseData } = useAccounts({ type: "Expenses", limit: 500 });
  const { data: revenueData } = useAccounts({ type: "Revenue", limit: 500 });
  const { data: bankData } = useBankAccounts({ limit: 100 });
  const toOptions = (d: any) => ((d?.data as any[]) || []).map((a) => ({ value: a.id as string, label: `${a.code ? `${a.code} · ` : ""}${a.name}` }));
  const equityOptions = useMemo(() => toOptions(equityData), [equityData]);
  const expenseOptions = useMemo(() => toOptions(expenseData), [expenseData]);
  const revenueOptions = useMemo(() => toOptions(revenueData), [revenueData]);
  // The bank leg of this entry is not a valid "other bank"
  const bankLegId = (journal.lines ?? []).find((l: any) => (/^(OWC|RCT)/.test(journal.reference ?? "") ? l.debit > 0 : l.credit > 0))?.accountId;
  const bankOptions = useMemo(
    () =>
      (((bankData as any)?.data as any[]) || [])
        .filter((b) => b.linkedAccountId && b.linkedAccountId !== bankLegId)
        .map((b) => ({ value: b.linkedAccountId as string, label: `${b.bankName ? `${b.bankName} · ` : ""}${b.accountName}` })),
    [bankData, bankLegId],
  );

  const kinds: { value: Kind; label: string }[] =
    direction === "in"
      ? [
          { value: "income", label: "Income" },
          { value: "contribution", label: "Owner contribution" },
          { value: "transfer", label: "Bank transfer" },
        ]
      : [
          { value: "expense", label: "Expense" },
          { value: "drawing", label: "Owner drawing" },
          { value: "transfer", label: "Bank transfer" },
        ];
  const optionsFor = (k: Kind) =>
    k === "transfer" ? bankOptions : k === "expense" ? expenseOptions : k === "income" ? revenueOptions : equityOptions;
  const accountLabel = (k: Kind) =>
    k === "transfer" ? "Other bank account" : k === "expense" ? "Expense account" : k === "income" ? "Income account" : "Equity account";

  if (!open) {
    return (
      <Button variant="outline" className="gap-1 rounded-lg" onClick={() => setOpen(true)}>
        <Pencil className="h-4 w-4" /> Correct type / account
      </Button>
    );
  }

  const submit = () => {
    if (!kind || !accountId || !reason.trim()) return;
    correct.mutate({ id: journal.id, direction, kind, accountId, reason: reason.trim() }, { onSuccess: onDone });
  };

  return (
    <div className="space-y-3 border-t pt-4">
      <p className="text-xs text-gray-600">
        This reverses the entry and posts the right one on the same date, in one step. The original is kept for audit.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label className="text-sm font-medium text-gray-900">What did the bank actually do?</label>
          <Select
            value={direction}
            onValueChange={(v) => {
              setDirection(v as "in" | "out");
              setKind("");
              setAccountId("");
            }}
          >
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="in">Money came in (credit on the statement)</SelectItem>
              <SelectItem value="out">Money went out (debit on the statement)</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <label className="text-sm font-medium text-gray-900">Correct type</label>
          <Select
            value={kind}
            onValueChange={(v) => {
              setKind(v as Kind);
              setAccountId("");
            }}
          >
            <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
            <SelectContent>
              {kinds.map((k) => (
                <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {kind && (
        <div className="space-y-1">
          <label className="text-sm font-medium text-gray-900">{accountLabel(kind)}</label>
          <Select value={accountId} onValueChange={setAccountId}>
            <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
            <SelectContent>
              {optionsFor(kind).map((o) => (
                <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <div className="space-y-1">
        <label className="text-sm font-medium text-gray-900">Reason for the correction</label>
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g., Statement shows this as a debit" className="rounded-lg" />
      </div>
      <div className="flex justify-end gap-3">
        <Button variant="outline" className="rounded-lg" onClick={() => setOpen(false)}>Cancel</Button>
        <Button className="rounded-lg" disabled={!kind || !accountId || !reason.trim() || correct.isPending} onClick={submit}>
          {correct.isPending ? (<><Loader2 className="h-4 w-4 animate-spin" /> Correcting...</>) : "Correct entry"}
        </Button>
      </div>
    </div>
  );
}
