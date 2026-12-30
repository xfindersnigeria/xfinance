"use client";

import { useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { Upload, CheckCircle2, AlertTriangle, Save } from "lucide-react";
import { toast } from "sonner";
import {
  CONFIDENT,
  fileToRawGrid,
  isPdf,
  readStatement,
  readStatementPdf,
  suggestAccounts,
  type AccountSuggestion,
} from "@/lib/import/aiImport";
import { analyzeStatement, type StatementAnalysis, type StatementRow } from "@/lib/import/statementTable";
import { useAiEnabled } from "@/lib/api/hooks/useAi";
import { useAccount } from "@/lib/api/hooks/useAccounts";
import { useBankAccounts, useRecordStatementPayments } from "@/lib/api/hooks/useBanking";
import MatchDocumentDialog, { type Allocation } from "./MatchDocumentDialog";
import { AiPdfNotice } from "@/components/local/shared/AiPdfNotice";
import { useAccounts, useBulkImportOwnerEntries } from "@/lib/api/hooks/useAccounts";
import { useBulkImportExpenses } from "@/lib/api/hooks/usePurchases";
import { useBulkImportReceipts } from "@/lib/api/hooks/useSales";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import { BulkResult, newImportId, rowProblem } from "@/lib/drafts/importRows";
import { useDraft } from "@/lib/drafts/useDraft";
import { DraftBanner } from "@/components/local/shared/DraftBanner";

type Step = "upload" | "review" | "done";

interface Line extends StatementRow {
  include: boolean;
  /** Expense account for money out, income account for money in, equity account for owner rows */
  accountId: string;
  /** Owner contribution (money in) or owner drawing (money out): a plain equity journal, not income or expense */
  owner?: boolean;
  /** Money moved between two of this entity's own bank accounts: accountId is the other bank's ledger account */
  transfer?: boolean;
  /** Money in that settles invoices / money out that settles bills (one payment per document) */
  pay?: { kind: "invoice" | "bill"; allocations: Allocation[] };
  suggestion?: AccountSuggestion;
  /** The account was filled in from a confident suggestion (shown as a badge until the user changes it) */
  autoFilled?: boolean;
  error?: string;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The ledger account of this bank account */
  accountId: string;
  accountLabel: string;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const sourceLabel = (s: AccountSuggestion["source"]) => (s === "history" ? "From past postings" : "AI");

export default function BulkStatementModal({ open, onOpenChange, accountId, accountLabel }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const aiEnabled = useAiEnabled();
  const [pdfConsent, setPdfConsent] = useState(false);
  const sym = useEntityCurrencySymbol();
  // What this account holds now, to warn when the import will not end on the statement's closing balance
  const accountRes: any = useAccount(open ? accountId : "").data;
  const currentBalance = Number(accountRes?.data?.balance ?? accountRes?.balance);

  const [step, setStep] = useState<Step>("upload");
  const [busy, setBusy] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [analysis, setAnalysis] = useState<StatementAnalysis | null>(null);
  const [usedAi, setUsedAi] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [importId, setImportId] = useState(() => newImportId());
  const [result, setResult] = useState<{ income: number; expense: number; owner: number; matched: number } | null>(null);
  const [matchingKey, setMatchingKey] = useState<string | null>(null);

  const { data: expenseData } = useAccounts({ type: "Expenses" });
  const { data: revenueData } = useAccounts({ type: "Revenue" });
  // Owner contributions and drawings post against Equity accounts (e.g. Director's Equity)
  const { data: equityData } = useAccounts({ type: "Equity" });
  const toOptions = (d: any) =>
    ((d?.data as any[]) || []).map((a) => ({ value: a.id as string, label: `${a.code ? `${a.code} · ` : ""}${a.name}` }));
  const expenseOptions = useMemo(() => toOptions(expenseData), [expenseData]);
  const incomeOptions = useMemo(() => toOptions(revenueData), [revenueData]);
  const ownerOptions = useMemo(() => toOptions(equityData), [equityData]);
  const { data: bankData } = useBankAccounts({ limit: 100 });
  // The entity's other bank accounts (by ledger account), for transfers between banks
  const bankOptions = useMemo(
    () =>
      (((bankData as any)?.data as any[]) || [])
        .filter((b) => b.linkedAccountId && b.linkedAccountId !== accountId)
        .map((b) => ({ value: b.linkedAccountId as string, label: `${b.bankName ? `${b.bankName} · ` : ""}${b.accountName}${b.accountNumber ? ` (${b.accountNumber})` : ""}` })),
    [bankData, accountId],
  );
  const optionsFor = (l: Line) => (l.transfer ? bankOptions : l.owner ? ownerOptions : l.direction === "out" ? expenseOptions : incomeOptions);
  const labelOf = (id: string, kind: "in" | "out") =>
    (kind === "out" ? expenseOptions : incomeOptions).find((o) => o.value === id)?.label ?? "";

  const importExpenses = useBulkImportExpenses();
  const importReceipts = useBulkImportReceipts();
  const importOwner = useBulkImportOwnerEntries();
  const recordPayments = useRecordStatementPayments();

  // Work in progress is autosaved, so the review can be paused at any point (closing, refreshing,
  // switching entity) and picked up later with every choice intact. Only a clean import clears it.
  const draftValue = useMemo(
    () => (step === "review" && analysis ? { analysis, lines, importId, usedAi } : null),
    [step, analysis, lines, importId, usedAi],
  );
  const { saved: savedDraft, discard: discardDraft, dismissOffer, flush: flushDraft } = useDraft({
    feature: "bank-statement-import",
    scope: accountId,
    enabled: open,
    value: draftValue,
  });

  function resumeDraft() {
    if (!savedDraft) return;
    const d: any = savedDraft.data;
    setAnalysis(d.analysis);
    setLines(d.lines);
    setImportId(d.importId);
    setUsedAi(!!d.usedAi);
    setStep("review");
    dismissOffer();
  }

  function reset() {
    setStep("upload");
    setAnalysis(null);
    setUsedAi(false);
    setLines([]);
    setResult(null);
    setImportId(newImportId());
  }

  async function handleClose(next: boolean) {
    // Closing keeps the work: save the very latest state before the screen resets
    if (!next) await flushDraft();
    if (!next) reset();
    onOpenChange(next);
  }

  async function startOver() {
    await discardDraft();
    reset();
  }

  /** Ask for account suggestions for these rows and fill in the confident ones */
  async function suggestFor(target: Line[]) {
    const items = target
      .filter((l) => l.direction && !l.owner && !l.transfer)
      .map((l) => ({ key: l.key, description: l.description, kind: l.direction === "out" ? ("expense" as const) : ("income" as const) }));
    if (!items.length) return;
    setSuggesting(true);
    try {
      const found = await suggestAccounts(items);
      setLines((prev) =>
        prev.map((l) => {
          const s = found[l.key];
          if (!s || !s.accountId || l.accountId) return l;
          const confident = s.confidence >= CONFIDENT;
          return { ...l, suggestion: s, accountId: confident ? s.accountId : "", autoFilled: confident };
        }),
      );
    } finally {
      setSuggesting(false);
    }
  }

  async function handleFile(file: File) {
    setBusy(true);
    try {
      let a: StatementAnalysis | null;
      let ai = false;
      if (isPdf(file)) {
        // Read on this device first; AI only if that fails and the notice was accepted
        const read = await readStatementPdf(file, aiEnabled && pdfConsent);
        read.warnings.forEach((w) => toast.warning(w, { duration: 12000 }));
        a = read.analysis;
        ai = read.via === "ai";
      } else {
        const read = await readStatement(await fileToRawGrid(file), aiEnabled);
        a = read.analysis;
        ai = read.usedAi;
      }
      if (!a || !a.rows.length) {
        toast.error(
          "Could not find a statement table in this file. Use Bulk Expense or Bulk Income for lists without debit/credit columns.",
          { duration: 10000 },
        );
        return;
      }
      const built: Line[] = a.rows.map((r) => {
        const problem = rowProblem({ date: r.date, description: r.description, amount: r.amount });
        return {
          ...r,
          // Rows the file did not make clear are left out until the reviewer decides
          include: r.direction !== null && !problem,
          accountId: "",
          error: problem ?? undefined,
        };
      });
      setAnalysis(a);
      setUsedAi(ai);
      setLines(built);
      setImportId(newImportId());
      setStep("review");
      void suggestFor(built);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to read the file");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  const patch = (key: string, p: Partial<Line>) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...p } : l)));

  /** The reviewer types the right date when the file's could not be read (or was read wrongly) */
  function setDate(l: Line, date: string) {
    const problem = rowProblem({ date, description: l.description, amount: l.amount });
    const wasDateProblem = !!l.error?.startsWith("Invalid date");
    patch(l.key, {
      date,
      error: problem ?? undefined,
      flags: l.flags.filter((f) => !/^(Date could not be read|Day and month were)/.test(f)),
      include: !problem && wasDateProblem && l.direction !== null ? true : l.include,
    });
  }

  type RowType = "in" | "out" | "contribution" | "drawing" | "invoice" | "bill" | "transfer";
  const typeOf = (l: Line): RowType | "" =>
    !l.direction ? "" : l.pay ? l.pay.kind : l.transfer ? "transfer" : l.owner ? (l.direction === "in" ? "contribution" : "drawing") : l.direction;
  const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const allocatedOf = (l: Line) => round2((l.pay?.allocations ?? []).reduce((s, a) => s + a.amount, 0));
  const restOf = (l: Line) => (l.pay ? round2(l.amount - allocatedOf(l)) : 0);

  /** What the bank itself says: money left (debit column) or arrived (credit column). Never changeable. */
  const bankDirection = (l: Line): "in" | "out" | null =>
    l.debit > 0 && !(l.credit > 0) ? "out" : l.credit > 0 && !(l.debit > 0) ? "in" : null;
  const typeDirection = (t: RowType): "in" | "out" | null =>
    t === "transfer" ? null : t === "in" || t === "contribution" || t === "invoice" ? "in" : "out";
  /** A type may only be chosen when it agrees with the bank's direction (a debit can never become an owner contribution) */
  const typeAllowed = (l: Line, t: RowType) => {
    const bank = bankDirection(l);
    const dir = typeDirection(t);
    return !bank || dir === null || dir === bank;
  };

  function changeType(l: Line, t: RowType) {
    if (t === typeOf(l)) return;
    if (!typeAllowed(l, t)) {
      toast.error("That type goes the other way from the bank statement for this row");
      return;
    }
    // A transfer keeps the direction the bank shows; every other type has its own
    const dir: "in" | "out" = t === "transfer" ? (bankDirection(l) ?? (l.direction as "in" | "out")) : (typeDirection(t) as "in" | "out");
    const owner = t === "contribution" || t === "drawing";
    const transfer = t === "transfer";
    const pay = t === "invoice" || t === "bill" ? { kind: t, allocations: [] as Allocation[] } : undefined;
    // The old account belonged to another kind of transaction
    const next: Line = { ...l, direction: dir, owner, transfer, pay, include: true, accountId: "", suggestion: undefined, autoFilled: false };
    setLines((prev) => prev.map((x) => (x.key === l.key ? next : x)));
    if (pay) setMatchingKey(l.key);
    else if (!owner && !transfer) void suggestFor([next]);
  }

  const chosen = lines.filter((l) => l.include && l.direction);
  const matched = chosen.filter((l) => l.pay);
  const incomes = chosen.filter((l) => l.direction === "in" && !l.owner && !l.transfer && !l.pay);
  const expenses = chosen.filter((l) => l.direction === "out" && !l.owner && !l.transfer && !l.pay);
  const owners = chosen.filter((l) => l.owner || l.transfer);
  const unmatched = matched.filter((l) => (l.pay?.allocations.length ?? 0) === 0).length;
  // Part of a line can be left over after matching: it is booked as income/expense and needs an account (income may use the default)
  const leftoverNeedsAccount = matched.filter((l) => restOf(l) > 0.004 && l.direction === "out" && !l.accountId);
  const needAccount = [...expenses, ...owners].filter((l) => !l.accountId).length + leftoverNeedsAccount.length;
  const toReview = chosen.filter((l) => !l.accountId && l.suggestion?.accountId).length;
  const sum = (ls: Line[]) => ls.reduce((s, l) => s + l.amount, 0);
  // A row whose direction disagrees with the bank (e.g. a draft saved before this check) must be fixed first
  const wrongWay = chosen.filter((l) => bankDirection(l) && l.direction !== bankDirection(l));
  const canImport = chosen.length > 0 && needAccount === 0 && unmatched === 0 && wrongWay.length === 0 && !chosen.some((l) => l.error);
  const left = lines.filter((l) => !l.include).length;

  const reservedFor = (key: string): Record<string, number> => {
    const out: Record<string, number> = {};
    lines.forEach((x) => {
      if (x.key === key || !x.include) return;
      x.pay?.allocations.forEach((a) => { out[a.documentId] = round2((out[a.documentId] ?? 0) + a.amount); });
    });
    return out;
  };
  const matching = lines.find((l) => l.key === matchingKey);

  function setAccountForAll(id: string, group: "in" | "out" | "owner") {
    const inGroup = (l: Line) => (group === "owner" ? !!l.owner && !!l.direction : !l.owner && l.direction === group);
    setLines((prev) => prev.map((l) => (inGroup(l) && !l.accountId ? { ...l, accountId: id, autoFilled: false } : l)));
  }

  async function handleImport() {
    if (!canImport) return;
    const failures = new Map<string, string>();
    const done = new Set<string>();
    let incomeDone = 0;
    let expenseDone = 0;
    let ownerDone = 0;
    let matchedDone = 0;
    const REST = "~rest";
    const baseKey = (k: string) => (k.endsWith(REST) ? k.slice(0, -REST.length) : k);
    const paymentDone = new Set<string>();
    // What is left of a matched line after its allocations is booked as income / expense
    const restIncomes = matched.filter((l) => l.direction === "in" && restOf(l) > 0.004);
    const restExpenses = matched.filter((l) => l.direction === "out" && restOf(l) > 0.004);
    try {
      if (matched.length) {
        const r = await recordPayments.mutateAsync({
          importId: `${importId}p`,
          accountId,
          rows: matched.map((l) => ({
            key: l.key,
            kind: l.pay!.kind,
            date: l.date,
            reference: l.reference || undefined,
            description: l.description,
            amount: l.amount,
            allocations: l.pay!.allocations.map((a) => ({ documentId: a.documentId, amount: a.amount })),
          })),
        });
        r.failed.forEach((f) => failures.set(f.row, f.message));
        r.importedKeys.filter((k) => !failures.has(k)).forEach((k) => paymentDone.add(k));
        matchedDone = r.imported + r.alreadyImported;
      }
      if (incomes.length || restIncomes.length) {
        const r: BulkResult = await importReceipts.mutateAsync({
          importId: `${importId}i`,
          depositTo: accountId,
          items: [
            ...incomes.map((l) => ({
              key: l.key,
              date: l.date,
              description: l.description,
              amount: l.amount,
              reference: l.reference || undefined,
              incomeAccountId: l.accountId || undefined,
            })),
            ...restIncomes.map((l) => ({
              key: l.key + REST,
              date: l.date,
              description: l.description,
              amount: restOf(l),
              reference: l.reference || undefined,
              incomeAccountId: l.accountId || undefined,
            })),
          ],
        } as any);
        r.failed.forEach((f) => failures.set(baseKey(f.row), f.message));
        r.importedKeys.filter((k) => !failures.has(baseKey(k))).forEach((k) => done.add(k));
        incomeDone = r.imported + r.alreadyImported;
      }
      if (expenses.length || restExpenses.length) {
        const r: BulkResult = await importExpenses.mutateAsync({
          importId: `${importId}e`,
          paymentAccountId: accountId,
          items: [
            ...expenses.map((l) => ({
              key: l.key,
              date: l.date,
              description: l.description,
              amount: l.amount,
              reference: l.reference || undefined,
              expenseAccountId: l.accountId,
            })),
            ...restExpenses.map((l) => ({
              key: l.key + REST,
              date: l.date,
              description: l.description,
              amount: restOf(l),
              reference: l.reference || undefined,
              expenseAccountId: l.accountId,
            })),
          ],
        } as any);
        r.failed.forEach((f) => failures.set(baseKey(f.row), f.message));
        r.importedKeys.filter((k) => !failures.has(baseKey(k))).forEach((k) => done.add(k));
        expenseDone = r.imported + r.alreadyImported;
      }
      if (owners.length) {
        const r: BulkResult = (await importOwner.mutateAsync({
          importId: `${importId}o`,
          bankAccountId: accountId,
          items: owners.map((l) =>
            l.transfer
              ? {
                  key: l.key,
                  date: l.date,
                  description: l.description,
                  amount: l.amount,
                  kind: "transfer" as const,
                  direction: l.direction as "in" | "out",
                  counterAccountId: l.accountId,
                }
              : {
                  key: l.key,
                  date: l.date,
                  description: l.description,
                  amount: l.amount,
                  kind: l.direction === "in" ? ("contribution" as const) : ("drawing" as const),
                  equityAccountId: l.accountId,
                },
          ),
        })) as BulkResult;
        const booked = (r as any).alreadyBooked as string[] | undefined;
        if (booked?.length) {
          toast.info(`${booked.length} transfer(s) were already recorded from the other bank's statement and were not posted again`);
        }
        r.failed.forEach((f) => failures.set(f.row, f.message));
        r.importedKeys.filter((k) => !failures.has(k)).forEach((k) => done.add(k));
        ownerDone = r.imported + r.alreadyImported;
      }
    } catch {
      // The hook shows the error. Anything already saved is skipped next time (same import id),
      // and the review stays as it is in the draft.
      const finished = (l: Line) =>
        done.has(l.key) || (!!l.pay && paymentDone.has(l.key) && (restOf(l) <= 0.004 || done.has(l.key + REST)));
      if (lines.some(finished)) setLines((prev) => prev.filter((l) => !finished(l)));
      return;
    }
    // A matched line is finished once its payments are in and any leftover is booked too
    matched.forEach((l) => {
      if (paymentDone.has(l.key) && !failures.has(l.key) && (restOf(l) <= 0.004 || done.has(l.key + REST))) done.add(l.key);
    });
    const remaining = lines
      .filter((l) => !done.has(l.key))
      .map((l) => ({ ...l, error: failures.get(l.key) ?? l.error }));
    setLines(remaining);
    if (!remaining.some((l) => l.include && l.direction)) {
      await discardDraft();
      setResult({ income: incomeDone, expense: expenseDone, owner: ownerDone, matched: matchedDone });
      setStep("done");
    } else {
      toast.warning(`${incomeDone + expenseDone + ownerDone + matchedDone} imported - ${failures.size} row(s) need fixing`);
    }
  }

  async function saveAndClose() {
    await flushDraft();
    toast.success("Saved. Open Import Statement later to carry on where you stopped.");
    await handleClose(false);
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-3xl lg:max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg font-bold">Import Bank Statement</DialogTitle>
          <p className="text-sm text-gray-500">{accountLabel}</p>
        </DialogHeader>

        {savedDraft && step === "upload" && (
          <DraftBanner
            savedAt={savedDraft.savedAt}
            label="statement review"
            onResume={resumeDraft}
            onDiscard={discardDraft}
          />
        )}

        {step === "upload" && (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              Upload the statement from your bank. Money in and out is taken from the Debit and Credit columns, and
              nothing is saved until you have reviewed every row on the next screen. You can pause at any point and
              carry on later.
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

            {analysis.closing !== null && Number.isFinite(currentBalance) && (() => {
              const included = lines.filter((l) => l.include);
              const after = Math.round((currentBalance + included.reduce((s, l) => s + (l.direction === "in" ? l.amount : -l.amount), 0)) * 100) / 100;
              const gap = Math.round(((analysis.closing as number) - after) * 100) / 100;
              if (Math.abs(gap) < 0.01) return null;
              return (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>
                    This account holds {fmtAmount(currentBalance, sym)} now. After importing the selected rows it will show{" "}
                    {fmtAmount(after, sym)}, but the statement closes at {fmtAmount(analysis.closing as number, sym)} (difference{" "}
                    {fmtAmount(gap, sym)}). That usually means the account's opening balance ({analysis.opening !== null ? fmtAmount(analysis.opening, sym) : "the statement's opening balance"}) has not been
                    entered: add it under Accounts &gt; Opening Balances, dated before the first transaction.
                  </span>
                </div>
              );
            })()}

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

            <div className="grid gap-3 md:grid-cols-3 text-sm">
              <div className="space-y-1">
                <p className="text-gray-600">Expense account for all money-out rows without one</p>
                <SearchableCombobox
                  options={expenseOptions}
                  placeholder="Search expense accounts"
                  searchPlaceholder="Type a code or name"
                  onChange={(v) => v && setAccountForAll(v, "out")}
                />
              </div>
              <div className="space-y-1">
                <p className="text-gray-600">Income account for all money-in rows without one</p>
                <SearchableCombobox
                  options={incomeOptions}
                  placeholder="Search income accounts"
                  searchPlaceholder="Type a code or name"
                  onChange={(v) => v && setAccountForAll(v, "in")}
                />
              </div>
              <div className="space-y-1">
                <p className="text-gray-600">Equity account for all owner contribution / drawing rows without one</p>
                <SearchableCombobox
                  options={ownerOptions}
                  placeholder="Search equity accounts"
                  searchPlaceholder="Type a code or name"
                  onChange={(v) => v && setAccountForAll(v, "owner")}
                />
              </div>
            </div>

            <p className="text-xs text-gray-500">
              {suggesting
                ? "Suggesting accounts from how similar transactions were posted before..."
                : `Accounts at ${pct(CONFIDENT)} confidence or more are filled in for you. Lower ones are shown as suggestions for you to accept or change.`}
            </p>

            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-left text-gray-600">
                  <tr>
                    <th className="p-2 w-10" />
                    <th className="p-2">Date</th>
                    <th className="p-2">Description</th>
                    <th className="p-2 text-right">Amount</th>
                    <th className="p-2">Type</th>
                    <th className="p-2 min-w-64">Account</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const sg = l.suggestion;
                    const unaccepted = !l.accountId && sg?.accountId;
                    return (
                      <tr key={l.key} className={`border-t align-top ${l.include ? "" : "opacity-50"}`}>
                        <td className="p-2">
                          <Checkbox
                            checked={l.include}
                            disabled={!l.direction}
                            onCheckedChange={(v) => patch(l.key, { include: v === true })}
                          />
                        </td>
                        <td className="p-2 whitespace-nowrap">
                          <input
                            type="date"
                            value={/^\d{4}-\d{2}-\d{2}$/.test(l.date) ? l.date : ""}
                            onChange={(e) => setDate(l, e.target.value)}
                            className={`h-8 rounded-md border bg-background px-2 text-sm ${l.error?.startsWith("Invalid date") ? "border-red-500" : "border-input"}`}
                            aria-label="Transaction date"
                          />
                          {!/^\d{4}-\d{2}-\d{2}$/.test(l.date) && l.date && (
                            <p className="mt-1 text-xs text-gray-500">Read as "{l.date}"</p>
                          )}
                        </td>
                        <td className="p-2 max-w-md">
                          <p className="break-words">{l.description}</p>
                          {[...l.flags, ...(l.error ? [l.error] : [])].map((f) => (
                            <p key={f} className="text-xs text-amber-700">{f}</p>
                          ))}
                        </td>
                        <td
                          className={`p-2 text-right whitespace-nowrap font-medium ${
                            l.direction === "in" ? "text-green-700" : l.direction === "out" ? "text-red-600" : ""
                          }`}
                        >
                          {l.direction === "in" ? "+ " : l.direction === "out" ? "− " : ""}
                          {fmtAmount(l.amount, sym)}
                        </td>
                        <td className="p-2">
                          <Select value={typeOf(l)} onValueChange={(v) => changeType(l, v as RowType)}>
                            <SelectTrigger className="w-44"><SelectValue placeholder="Choose" /></SelectTrigger>
                            <SelectContent>
                              {typeAllowed(l, "in") && <SelectItem value="in">Income</SelectItem>}
                              {typeAllowed(l, "out") && <SelectItem value="out">Expense</SelectItem>}
                              {typeAllowed(l, "invoice") && <SelectItem value="invoice">Invoice payment (money in)</SelectItem>}
                              {typeAllowed(l, "bill") && <SelectItem value="bill">Bill payment (money out)</SelectItem>}
                              {typeAllowed(l, "contribution") && <SelectItem value="contribution">Owner contribution</SelectItem>}
                              {typeAllowed(l, "drawing") && <SelectItem value="drawing">Owner drawing</SelectItem>}
                              <SelectItem value="transfer">Bank transfer (between your banks)</SelectItem>
                            </SelectContent>
                          </Select>
                        </td>
                        <td className="p-2 space-y-1">
                          {l.pay && (
                            <div className="space-y-1">
                              {l.pay.allocations.length === 0 ? (
                                <p className="text-xs text-amber-700">Not matched yet - pick the {l.pay.kind}s this settles</p>
                              ) : (
                                l.pay.allocations.map((a) => (
                                  <p key={a.documentId} className="text-xs text-green-800">
                                    {a.number} · {a.party} · {fmtAmount(a.amount, sym)}
                                  </p>
                                ))
                              )}
                              <Button type="button" size="sm" variant="outline" onClick={() => setMatchingKey(l.key)}>
                                {l.pay.allocations.length ? `Change ${l.pay.kind}s` : `Match ${l.pay.kind}s`}
                              </Button>
                              {l.pay.allocations.length > 0 && restOf(l) > 0.004 && (
                                <p className="text-xs text-gray-600">
                                  {fmtAmount(restOf(l), sym)} not matched is booked as {l.direction === "out" ? "an expense" : "income"}:
                                </p>
                              )}
                            </div>
                          )}
                          {l.direction && (!l.pay || (l.pay.allocations.length > 0 && restOf(l) > 0.004)) && (
                            <SearchableCombobox
                              options={optionsFor(l)}
                              value={l.accountId}
                              placeholder={
                                l.transfer ? "Choose the other bank" : l.owner ? "Choose equity account" : l.direction === "out" ? "Choose expense account" : "Default sales account"
                              }
                              searchPlaceholder="Type a code or name"
                              onChange={(v) => patch(l.key, { accountId: v, autoFilled: false })}
                            />
                          )}
                          {l.accountId && l.autoFilled && sg && (
                            <p className="text-xs text-green-700">{sourceLabel(sg.source)} · {pct(sg.confidence)} sure</p>
                          )}
                          {unaccepted && sg && l.direction && (
                            <p className="text-xs text-amber-700">
                              Review: suggested {labelOf(sg.accountId as string, l.direction)} ({pct(sg.confidence)}) -{" "}
                              <button
                                type="button"
                                className="underline font-medium"
                                onClick={() => patch(l.key, { accountId: sg.accountId as string, autoFilled: false })}
                              >
                                use it
                              </button>
                            </p>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-gray-600">
                {incomes.length} income ({fmtAmount(sum(incomes), sym)}) · {expenses.length} expense ({fmtAmount(sum(expenses), sym)})
                {matched.length > 0 ? ` · ${matched.length} matched to invoices/bills (${fmtAmount(sum(matched), sym)})` : ""}
                {unmatched > 0 ? ` · ${unmatched} matched row(s) have no invoice/bill picked` : ""}
                {owners.length > 0 ? ` · ${owners.length} owner / transfer (${fmtAmount(sum(owners), sym)})` : ""}
                {left > 0 ? ` · ${left} left out` : ""}
                {needAccount > 0 ? ` · ${needAccount} expense or owner row(s) need an account` : ""}
                {wrongWay.length > 0 ? ` · ${wrongWay.length} row(s) go the other way from the bank statement - change their type` : ""}
                {toReview > 0 ? ` · ${toReview} suggestion(s) to review` : ""}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" onClick={startOver}>Start over</Button>
                <Button variant="outline" className="gap-2" onClick={saveAndClose}>
                  <Save className="w-4 h-4" /> Save and continue later
                </Button>
                <Button
                  disabled={!canImport || importExpenses.isPending || importReceipts.isPending || importOwner.isPending || recordPayments.isPending}
                  onClick={handleImport}
                >
                  {importExpenses.isPending || importReceipts.isPending || importOwner.isPending || recordPayments.isPending ? "Importing..." : `Import ${chosen.length} transaction${chosen.length !== 1 ? "s" : ""}`}
                </Button>
              </div>
            </div>
          </div>
        )}

        {matching?.pay && (
          <MatchDocumentDialog
            open={!!matchingKey}
            onOpenChange={(o) => !o && setMatchingKey(null)}
            kind={matching.pay.kind}
            rowAmount={matching.amount}
            rowDescription={matching.description}
            initial={matching.pay.allocations}
            reserved={reservedFor(matching.key)}
            onSave={(allocations) => patch(matching.key, { pay: { kind: matching.pay!.kind, allocations } })}
          />
        )}

        {step === "done" && result && (
          <div className="text-center space-y-3 py-6">
            <CheckCircle2 className="w-10 h-10 mx-auto text-green-600" />
            <p className="font-medium">
              Imported {result.income} income, {result.expense} expense, {result.owner} owner and {result.matched} invoice/bill payment
              {result.income + result.expense + result.owner + result.matched !== 1 ? "s" : ""}.
            </p>
            <Button onClick={() => handleClose(false)}>Close</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
