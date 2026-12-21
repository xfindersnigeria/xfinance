"use client";

import { useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Upload, CheckCircle2, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { fileToRawGrid, isPdf, loadTable, readStatement } from "@/lib/import/aiImport";
import { analyzeStatement, type StatementAnalysis, type StatementRow } from "@/lib/import/statementTable";
import { useAiEnabled } from "@/lib/api/hooks/useAi";
import { AiPdfNotice } from "@/components/local/shared/AiPdfNotice";
import { useAccounts } from "@/lib/api/hooks/useAccounts";
import { useBulkImportExpenses } from "@/lib/api/hooks/usePurchases";
import { useBulkImportReceipts } from "@/lib/api/hooks/useSales";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import { BulkResult, newImportId, rowProblem } from "@/lib/drafts/importRows";

type Step = "upload" | "review" | "done";

interface Line extends StatementRow {
  include: boolean;
  expenseAccountId: string;
  error?: string;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The ledger account of this bank account */
  accountId: string;
  accountLabel: string;
}

const hasKobo = (n: number) => Math.abs(n - Math.round(n)) > 0.001;

export default function BulkStatementModal({ open, onOpenChange, accountId, accountLabel }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const aiEnabled = useAiEnabled();
  const [pdfConsent, setPdfConsent] = useState(false);
  const sym = useEntityCurrencySymbol();

  const [step, setStep] = useState<Step>("upload");
  const [busy, setBusy] = useState(false);
  const [analysis, setAnalysis] = useState<StatementAnalysis | null>(null);
  const [usedAi, setUsedAi] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [importId, setImportId] = useState(() => newImportId());
  const [result, setResult] = useState<{ income: number; expense: number } | null>(null);

  const { data: accountsData } = useAccounts({ type: "Expenses" });
  const expenseAccounts: any[] = (accountsData?.data as any) || [];

  const importExpenses = useBulkImportExpenses();
  const importReceipts = useBulkImportReceipts();

  function reset() {
    setStep("upload");
    setAnalysis(null);
    setUsedAi(false);
    setLines([]);
    setResult(null);
    setImportId(newImportId());
  }

  function handleClose(next: boolean) {
    if (!next) reset();
    onOpenChange(next);
  }

  async function handleFile(file: File) {
    if (isPdf(file)) {
      if (!aiEnabled) return toast.error("PDF reading is not switched on for this workspace");
      if (!pdfConsent) return toast.error("Tick the AI notice below before uploading a PDF");
    }
    setBusy(true);
    try {
      let a: StatementAnalysis | null;
      if (isPdf(file)) {
        const t = await loadTable(file, "statement", { pdfAllowed: true });
        t.warnings.forEach((w) => toast.warning(w, { duration: 12000 }));
        a = analyzeStatement([t.headers, ...t.rows], { headerRow: 0 });
      } else {
        const read = await readStatement(await fileToRawGrid(file), aiEnabled);
        a = read.analysis;
        setUsedAi(read.usedAi);
      }
      if (!a || !a.rows.length) {
        toast.error(
          "Could not find a statement table in this file. Use Bulk Expense or Bulk Income for lists without debit/credit columns.",
          { duration: 10000 },
        );
        return;
      }
      setAnalysis(a);
      setLines(
        a.rows.map((r) => {
          const problem = rowProblem({ date: r.date, description: r.description, amount: r.amount });
          return {
            ...r,
            // Rows the file did not make clear are left out until the reviewer decides
            include: r.direction !== null && !problem,
            expenseAccountId: "",
            error: problem ?? undefined,
          };
        }),
      );
      setImportId(newImportId());
      setStep("review");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to read the file");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  const patch = (key: string, p: Partial<Line>) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...p } : l)));

  const chosen = lines.filter((l) => l.include && l.direction);
  const incomes = chosen.filter((l) => l.direction === "in");
  const expenses = chosen.filter((l) => l.direction === "out");
  const missingAccount = expenses.filter((l) => !l.expenseAccountId).length;
  const koboRows = chosen.filter((l) => hasKobo(l.amount)).length;
  const sum = (ls: Line[]) => ls.reduce((s, l) => s + l.amount, 0);
  const canImport = chosen.length > 0 && missingAccount === 0 && !chosen.some((l) => l.error);

  function setAccountForAll(id: string) {
    setLines((prev) => prev.map((l) => (l.direction === "out" && !l.expenseAccountId ? { ...l, expenseAccountId: id } : l)));
  }

  async function handleImport() {
    if (!canImport) return;
    const failures = new Map<string, string>();
    const done = new Set<string>();
    let incomeDone = 0;
    let expenseDone = 0;
    try {
      if (incomes.length) {
        const r: BulkResult = await importReceipts.mutateAsync({
          importId: `${importId}i`,
          depositTo: accountId,
          items: incomes.map((l) => ({
            key: l.key,
            date: l.date,
            description: l.description,
            amount: Math.round(l.amount),
            reference: l.reference || undefined,
          })),
        } as any);
        r.failed.forEach((f) => failures.set(f.row, f.message));
        r.importedKeys.filter((k) => !failures.has(k)).forEach((k) => done.add(k));
        incomeDone = r.imported + r.alreadyImported;
      }
      if (expenses.length) {
        const r: BulkResult = await importExpenses.mutateAsync({
          importId: `${importId}e`,
          paymentAccountId: accountId,
          items: expenses.map((l) => ({
            key: l.key,
            date: l.date,
            description: l.description,
            amount: Math.round(l.amount),
            reference: l.reference || undefined,
            expenseAccountId: l.expenseAccountId,
          })),
        } as any);
        r.failed.forEach((f) => failures.set(f.row, f.message));
        r.importedKeys.filter((k) => !failures.has(k)).forEach((k) => done.add(k));
        expenseDone = r.imported + r.alreadyImported;
      }
    } catch {
      // The hook shows the error. Anything already saved is skipped next time (same import id).
      if (done.size) setLines((prev) => prev.filter((l) => !done.has(l.key)));
      return;
    }
    const remaining = lines
      .filter((l) => !done.has(l.key))
      .map((l) => ({ ...l, error: failures.get(l.key) ?? l.error }));
    if (!remaining.some((l) => l.include && l.direction)) {
      setResult({ income: incomeDone, expense: expenseDone });
      setLines(remaining);
      setStep("done");
    } else {
      setLines(remaining);
      toast.warning(`${incomeDone + expenseDone} imported - ${failures.size} row(s) need fixing`);
    }
  }

  const left = useMemo(() => lines.filter((l) => !l.include).length, [lines]);

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-3xl lg:max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg font-bold">Import Bank Statement</DialogTitle>
          <p className="text-sm text-gray-500">{accountLabel}</p>
        </DialogHeader>

        {step === "upload" && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              Upload the statement from your bank. Money in and out is taken from the Debit and Credit columns, and
              nothing is saved until you have reviewed every row on the next screen.
            </p>
            <div
              className="border-2 border-dashed rounded-lg p-10 text-center cursor-pointer hover:bg-gray-50"
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) handleFile(f);
              }}
            >
              <Upload className="w-8 h-8 mx-auto text-gray-400 mb-2" />
              <p className="text-sm font-medium">{busy ? "Reading the file..." : "Click or drop a CSV, Excel or PDF statement"}</p>
              <input
                ref={inputRef}
                type="file"
                accept=".csv,.xlsx,.xls,.pdf"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
              />
            </div>
            {aiEnabled && <AiPdfNotice accepted={pdfConsent} onChange={setPdfConsent} />}
          </div>
        )}

        {step === "review" && analysis && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div className="rounded-lg border p-3">
                <p className="text-gray-500">Opening balance</p>
                <p className="font-semibold">{analysis.opening !== null ? fmtAmount(analysis.opening, sym) : "-"}</p>
                {analysis.openingDerived && <p className="text-xs text-gray-400">worked out from the first row</p>}
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-gray-500">Money in</p>
                <p className="font-semibold">{fmtAmount(analysis.totalIn, sym)}</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-gray-500">Money out</p>
                <p className="font-semibold">{fmtAmount(analysis.totalOut, sym)}</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-gray-500">Closing balance</p>
                <p className="font-semibold">{analysis.closing !== null ? fmtAmount(analysis.closing, sym) : "-"}</p>
              </div>
            </div>

            {usedAi && (
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
                This layout was not one we recognise, so AI helped find the table and its columns. Amounts and
                directions still come from the file's Debit/Credit columns and are checked against the balances -
                review the rows before importing.
              </div>
            )}

            {analysis.reconciles === true && analysis.chainOk ? (
              <div className="flex items-start gap-2 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
                <span>Opening balance plus these transactions equals the closing balance, and every row follows from the one before it.</span>
              </div>
            ) : (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>
                  {analysis.reconciles === false
                    ? "The opening balance plus these transactions does not equal the closing balance, so a row is missing or wrong. "
                    : ""}
                  Rows marked below need your attention before you import.
                </span>
              </div>
            )}

            {analysis.unreadable.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 space-y-1">
                <p className="font-medium">{analysis.unreadable.length} row(s) could not be read and are NOT in the list:</p>
                {analysis.unreadable.map((u) => (
                  <p key={u.sourceRow} className="text-xs">Row {u.sourceRow}: {u.text}</p>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-gray-600">Account for all money-out rows without one:</span>
              <Select onValueChange={setAccountForAll}>
                <SelectTrigger className="w-72"><SelectValue placeholder="Choose expense account" /></SelectTrigger>
                <SelectContent>
                  {expenseAccounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>{a.code ? `${a.code} · ` : ""}{a.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-left text-gray-600">
                  <tr>
                    <th className="p-2 w-10" />
                    <th className="p-2">Date</th>
                    <th className="p-2">Description</th>
                    <th className="p-2 text-right">Amount</th>
                    <th className="p-2">Type</th>
                    <th className="p-2">Expense account</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.key} className={`border-t align-top ${l.include ? "" : "opacity-50"}`}>
                      <td className="p-2">
                        <Checkbox
                          checked={l.include}
                          disabled={!l.direction}
                          onCheckedChange={(v) => patch(l.key, { include: v === true })}
                        />
                      </td>
                      <td className="p-2 whitespace-nowrap">{l.date}</td>
                      <td className="p-2 max-w-md">
                        <p className="break-words">{l.description}</p>
                        {[...l.flags, ...(l.error ? [l.error] : [])].map((f) => (
                          <p key={f} className="text-xs text-amber-700">{f}</p>
                        ))}
                        {hasKobo(l.amount) && l.include && (
                          <p className="text-xs text-amber-700">Has kobo - will be saved as {fmtAmount(Math.round(l.amount), sym)}</p>
                        )}
                      </td>
                      <td className="p-2 text-right whitespace-nowrap">{fmtAmount(l.amount, sym)}</td>
                      <td className="p-2">
                        <Select
                          value={l.direction ?? ""}
                          onValueChange={(v) => patch(l.key, { direction: v as "in" | "out", include: true })}
                        >
                          <SelectTrigger className="w-28"><SelectValue placeholder="Choose" /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="in">Income</SelectItem>
                            <SelectItem value="out">Expense</SelectItem>
                          </SelectContent>
                        </Select>
                      </td>
                      <td className="p-2">
                        {l.direction === "out" && (
                          <Select value={l.expenseAccountId} onValueChange={(v) => patch(l.key, { expenseAccountId: v })}>
                            <SelectTrigger className="w-60"><SelectValue placeholder="Choose account" /></SelectTrigger>
                            <SelectContent>
                              {expenseAccounts.map((a) => (
                                <SelectItem key={a.id} value={a.id}>{a.code ? `${a.code} · ` : ""}{a.name}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {koboRows > 0 && (
              <p className="text-xs text-amber-700">
                {koboRows} row(s) have kobo. Imports save whole naira, so the ledger will differ from the bank by the rounding.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-gray-600">
                {incomes.length} income ({fmtAmount(sum(incomes), sym)}) · {expenses.length} expense ({fmtAmount(sum(expenses), sym)})
                {left > 0 ? ` · ${left} left out` : ""}
                {missingAccount > 0 ? ` · ${missingAccount} expense row(s) need an account` : ""}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" onClick={reset}>Start over</Button>
                <Button
                  disabled={!canImport || importExpenses.isPending || importReceipts.isPending}
                  onClick={handleImport}
                >
                  {importExpenses.isPending || importReceipts.isPending ? "Importing..." : `Import ${chosen.length} transaction${chosen.length !== 1 ? "s" : ""}`}
                </Button>
              </div>
            </div>
          </div>
        )}

        {step === "done" && result && (
          <div className="text-center space-y-3 py-6">
            <CheckCircle2 className="w-10 h-10 mx-auto text-green-600" />
            <p className="font-medium">
              Imported {result.income} income and {result.expense} expense transaction{result.income + result.expense !== 1 ? "s" : ""}.
            </p>
            <Button onClick={() => handleClose(false)}>Close</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
