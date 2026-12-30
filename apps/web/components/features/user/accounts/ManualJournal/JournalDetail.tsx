"use client";

import React, { useState } from "react";
import { Loader2, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { CustomModal } from "@/components/local/custom/modal";
import { MODULES } from "@/lib/types/enums";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";
import { useJournal, useReverseJournal } from "@/lib/api/hooks/useAccounts";
import CorrectOwnerEntry from "./CorrectOwnerEntry";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

interface JournalDetailProps {
  journalId: string | null;
  onClose: () => void;
}

const STATUS_STYLES: Record<string, string> = {
  Active: "bg-green-100 text-green-700",
  Draft: "bg-yellow-100 text-yellow-700",
  Reversed: "bg-orange-100 text-orange-700",
};

/**
 * Journal detail: shows every transaction leg (account, narrative, debit, credit)
 * with totals, and lets a posted journal be reversed. A posted journal is never
 * edited - reversal posts an equal and opposite entry and keeps both for audit.
 */
export default function JournalDetail({ journalId, onClose }: JournalDetailProps) {
  const sym = useEntityCurrencySymbol();
  const { isOpen, openModal, closeModal } = useModal();
  const [reversing, setReversing] = useState(false);
  const [reason, setReason] = useState("");

  const { data, isLoading } = useJournal(journalId ?? "");
  const reverseJournal = useReverseJournal();
  const journal: any = data;

  // Open/close with the selected journal
  React.useEffect(() => {
    if (journalId) openModal(MODAL.JOURNAL_VIEW);
    else closeModal(MODAL.JOURNAL_VIEW);
    setReversing(false);
    setReason("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [journalId]);

  const canReverse =
    journal?.status === "Active" && !journal?.reversalOf && !journal?.reversedBy;

  const confirmReverse = () => {
    if (!journal || !reason.trim()) return;
    reverseJournal.mutate(
      { id: journal.id, reason: reason.trim() },
      { onSuccess: onClose },
    );
  };

  return (
    <CustomModal
      title={journal ? `Journal ${journal.reference}` : "Journal"}
      description="Transaction legs for this journal entry."
      width="sm:max-w-3xl"
      open={isOpen(MODAL.JOURNAL_VIEW)}
      onOpenChange={(open) => !open && onClose()}
      module={MODULES.ACCOUNTS}
    >
      <div className="space-y-4 p-4">
        {isLoading || !journal ? (
          <Skeleton className="h-48 w-full rounded-lg" />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="space-y-1">
                <div className="text-gray-900">{journal.description}</div>
                <div className="text-xs text-gray-500">
                  {new Date(journal.date).toLocaleDateString()}
                </div>
              </div>
              <Badge className={`rounded-full px-3 py-1 font-medium ${STATUS_STYLES[journal.status] ?? "bg-gray-100 text-gray-700"}`}>
                {journal.status === "Active" ? "Posted" : journal.status}
              </Badge>
            </div>

            {journal.reversedBy && (
              <p className="rounded-lg bg-orange-50 p-3 text-xs text-orange-800">
                Reversed by {journal.reversedBy.reference}
                {journal.reversalReason ? ` — ${journal.reversalReason}` : ""}
              </p>
            )}
            {journal.reversalOf && (
              <p className="rounded-lg bg-gray-50 p-3 text-xs text-gray-700">
                This entry reverses {journal.reversalOf.reference}.
              </p>
            )}

            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-left text-xs text-gray-600">
                  <tr>
                    <th className="px-3 py-2 font-medium">Account</th>
                    <th className="px-3 py-2 font-medium">Description</th>
                    <th className="px-3 py-2 text-right font-medium">Debit</th>
                    <th className="px-3 py-2 text-right font-medium">Credit</th>
                  </tr>
                </thead>
                <tbody>
                  {(journal.lines || []).map((line: any, i: number) => (
                    <tr key={i} className="border-t">
                      <td className="px-3 py-2">
                        <div className="text-gray-900">{line.accountName}</div>
                        {line.accountCode && (
                          <div className="text-xs text-gray-400">{line.accountCode}</div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-gray-700">{line.description || "—"}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {line.debit ? fmtAmount(line.debit, sym) : "—"}
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {line.credit ? fmtAmount(line.credit, sym) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t bg-muted/30 font-medium">
                  <tr>
                    <td className="px-3 py-2" colSpan={2}>Total</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">{fmtAmount(journal.totalDebit ?? 0, sym)}</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">{fmtAmount(journal.totalCredit ?? 0, sym)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {canReverse && !reversing && /^(OWC|OWD|EXP|RCT)/.test(journal.reference ?? "") && (
              <CorrectOwnerEntry journal={journal} onDone={onClose} />
            )}

            {canReverse && !reversing && (
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  className="gap-1 rounded-lg border-orange-200 text-orange-700 hover:bg-orange-50"
                  onClick={() => setReversing(true)}
                >
                  <Undo2 className="h-4 w-4" /> Reverse
                </Button>
              </div>
            )}

            {canReverse && reversing && (
              <div className="space-y-3 border-t pt-4">
                <p className="text-xs text-gray-600">
                  This posts an equal and opposite entry and cannot be undone. The original
                  is kept for audit history.
                </p>
                <label className="text-sm font-medium text-gray-900">Reason for reversal</label>
                <Textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g., Posted to the wrong account"
                  className="rounded-lg"
                />
                <div className="flex justify-end gap-3">
                  <Button variant="outline" className="rounded-lg" onClick={() => setReversing(false)}>
                    Cancel
                  </Button>
                  <Button
                    className="rounded-lg bg-orange-600 text-white hover:bg-orange-700"
                    disabled={!reason.trim() || reverseJournal.isPending}
                    onClick={confirmReverse}
                  >
                    {reverseJournal.isPending ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" /> Reversing...
                      </>
                    ) : (
                      "Confirm Reversal"
                    )}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </CustomModal>
  );
}
