"use client";

import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { CONFIDENT, type AiMatch } from "@/lib/import/aiImport";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import type { BookTransaction, StatementTransaction } from "./types";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  matches: AiMatch[];
  statement: StatementTransaction[];
  book: BookTransaction[];
  onApply: (pairs: { statementId: string; bookId: string }[]) => void;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** The AI only suggests: nothing is matched until the user ticks the pairs and applies them. */
export default function AiMatchDialog({ open, onOpenChange, matches, statement, book, onApply }: Props) {
  const sym = useEntityCurrencySymbol();
  // Pairs the AI is sure about start ticked; the rest need the user's own look
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(matches.filter((m) => m.confidence >= CONFIDENT).map((m) => m.statementId)),
  );
  const st = new Map(statement.map((t) => [t.id, t]));
  const bk = new Map(book.map((t) => [t.id, t]));

  const toggle = (id: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>AI match suggestions</DialogTitle>
          <p className="text-sm text-gray-500">
            Every pair below has the same amount and direction. Pairs at {pct(CONFIDENT)} or more are ticked; check the
            others yourself before ticking them.
          </p>
        </DialogHeader>

        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 text-left text-gray-600">
              <tr>
                <th className="p-2 w-8" />
                <th className="p-2">Bank statement</th>
                <th className="p-2">Your books</th>
                <th className="p-2 text-right">Amount</th>
                <th className="p-2">Sure</th>
              </tr>
            </thead>
            <tbody>
              {matches.map((m) => {
                const s = st.get(m.statementId);
                const b = bk.get(m.bookId);
                if (!s || !b) return null;
                const sure = m.confidence >= CONFIDENT;
                return (
                  <tr key={m.statementId} className="border-t align-top">
                    <td className="p-2">
                      <Checkbox checked={picked.has(m.statementId)} onCheckedChange={(v) => toggle(m.statementId, v === true)} />
                    </td>
                    <td className="p-2">
                      <p className="text-gray-500">{s.date}</p>
                      <p className="break-words">{s.description}</p>
                    </td>
                    <td className="p-2">
                      <p className="text-gray-500">{b.date}</p>
                      <p className="break-words">{b.description}</p>
                    </td>
                    <td className="p-2 text-right whitespace-nowrap">{fmtAmount(Math.abs(s.amount), sym)}</td>
                    <td className={`p-2 whitespace-nowrap ${sure ? "text-green-700" : "text-amber-700"}`}>
                      {pct(m.confidence)}
                      {!sure && <p>Review</p>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={picked.size === 0}
            onClick={() => {
              onApply(matches.filter((m) => picked.has(m.statementId)).map((m) => ({ statementId: m.statementId, bookId: m.bookId })));
              onOpenChange(false);
            }}
          >
            Match {picked.size} selected
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
