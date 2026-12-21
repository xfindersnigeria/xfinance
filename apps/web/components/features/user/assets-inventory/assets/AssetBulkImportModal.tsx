"use client";

import { useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { AlertCircle, ArrowRight, CheckCircle2, Download, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { useAssetCategories, useBulkImportAssets } from "@/lib/api/hooks/useAssets";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";
import { useAiEnabled } from "@/lib/api/hooks/useAi";
import { isPdf, loadTable, mergeMapping, suggestMapping } from "@/lib/import/aiImport";
import { useDraft } from "@/lib/drafts/useDraft";
import { newImportId } from "@/lib/drafts/importRows";
import { DraftBanner } from "@/components/local/shared/DraftBanner";
import { AiPdfNotice } from "@/components/local/shared/AiPdfNotice";
import { useAssetAccounts } from "./utils/useAssetAccounts";

const PAGE_SIZE = 200;

type Step = "upload" | "map" | "preview" | "done";

const FIELDS = [
  { key: "name", label: "Asset name", required: true },
  { key: "category", label: "Category", required: false },
  { key: "purchaseDate", label: "Purchase date", required: true },
  { key: "purchaseCost", label: "Purchase cost", required: true },
  { key: "openingAccumulatedDepreciation", label: "Opening accumulated depreciation", required: false },
] as const;
type FieldKey = (typeof FIELDS)[number]["key"];
const KEYS = FIELDS.map((f) => f.key);

function autoMatch(col: string): FieldKey | "" {
  const c = col.toLowerCase().replace(/[\s_\-()]/g, "");
  if (["accum", "accumulated", "opendep", "openingdep", "depreciationbf", "depbf"].some((k) => c.includes(k))) return "openingAccumulatedDepreciation";
  if (["date", "acquired", "purchased", "acquisition"].some((k) => c.includes(k))) return "purchaseDate";
  if (["cost", "price", "amount", "value", "total"].some((k) => c.includes(k))) return "purchaseCost";
  if (["category", "class", "type", "group"].some((k) => c.includes(k))) return "category";
  if (["name", "asset", "description", "item", "particulars"].some((k) => c.includes(k))) return "name";
  return "";
}

function resolveDate(raw: string | number): string {
  if (typeof raw === "number" && raw > 20000) {
    const d = XLSX.SSF.parse_date_code(raw);
    if (d) return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  }
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  return s;
}

function parseAmt(raw: string | number | undefined): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  if (typeof raw === "number") return Math.abs(raw);
  return Math.abs(parseFloat(String(raw).replace(/[^0-9.\-]/g, "")) || 0);
}

interface Row {
  _rowIdx: number;
  name: string;
  category: string;
  purchaseDate: string;
  purchaseCost: number;
  openingAccumulatedDepreciation?: number;
  error?: string;
}

const TEMPLATE = `name,category,purchase date,purchase cost,opening accumulated depreciation\nToyota Hilux 2022,Motor vehicle,2022-03-25,15000000,6000000\nDell Latitude laptops (5),Office Equipment,2024-08-01,4500000,`;

function downloadTemplate() {
  const url = URL.createObjectURL(new Blob([TEMPLATE], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "asset_register_template.csv";
  a.click();
  URL.revokeObjectURL(url);
}

const EMPTY_MAPPING = Object.fromEntries(KEYS.map((k) => [k, ""])) as Record<FieldKey, string>;

export default function AssetBulkImportModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const sym = useEntityCurrencySymbol();
  const inputRef = useRef<HTMLInputElement>(null);
  const aiEnabled = useAiEnabled();
  const [pdfConsent, setPdfConsent] = useState(false);
  const { data: categoriesRes } = useAssetCategories();
  const categories = categoriesRes?.data ?? [];
  const { paymentAccounts, isLoading: accountsLoading } = useAssetAccounts();
  const importAssets = useBulkImportAssets();

  const [step, setStep] = useState<Step>("upload");
  const [dragOver, setDragOver] = useState(false);
  const [headers, setHeaders] = useState<string[]>([]);
  const [sheetRows, setSheetRows] = useState<(string | number)[][]>([]);
  const [mapping, setMapping] = useState<Record<FieldKey, string>>({ ...EMPTY_MAPPING });
  const [rows, setRows] = useState<Row[]>([]);
  const [importId, setImportId] = useState(() => newImportId());
  const [autoPost, setAutoPost] = useState(false);
  const [paymentAccountId, setPaymentAccountId] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [result, setResult] = useState<{ imported: number; posted: number; notPosted: string[] } | null>(null);
  const [fromPdf, setFromPdf] = useState(false);

  const draftValue = useMemo(
    () =>
      step === "upload" || step === "done"
        ? null
        : { step, headers, sheetRows, mapping, rows, importId, autoPost, paymentAccountId },
    [step, headers, sheetRows, mapping, rows, importId, autoPost, paymentAccountId],
  );
  const { saved: savedDraft, discard: discardDraft, dismissOffer } = useDraft({
    feature: "bulk-asset",
    enabled: open,
    value: draftValue,
  });

  function resumeDraft() {
    if (!savedDraft) return;
    const d: any = savedDraft.data;
    setHeaders(d.headers);
    setSheetRows(d.sheetRows);
    setMapping(d.mapping);
    setRows(d.rows);
    setImportId(d.importId);
    setAutoPost(!!d.autoPost);
    setPaymentAccountId(d.paymentAccountId ?? "");
    setStep(d.step);
    dismissOffer();
  }

  function reset() {
    setImportId(newImportId());
    setLimit(PAGE_SIZE);
    setStep("upload");
    setHeaders([]);
    setSheetRows([]);
    setMapping({ ...EMPTY_MAPPING });
    setRows([]);
    setResult(null);
    setFromPdf(false);
    setAutoPost(false);
    setPaymentAccountId("");
  }

  // Closing keeps the draft (it lives in IndexedDB); it only clears the form.
  function handleClose(v: boolean) {
    if (!v) reset();
    onOpenChange(v);
  }

  async function handleFile(f: File) {
    if (isPdf(f) && !(aiEnabled && pdfConsent)) {
      toast.error("Tick the AI notice below before uploading a PDF");
      return;
    }
    try {
      const t = await loadTable(f, "asset", { pdfAllowed: aiEnabled && pdfConsent });
      if (!t.headers.length || !t.rows.length) {
        toast.error("File appears to be empty");
        return;
      }
      setHeaders(t.headers);
      setSheetRows(t.rows);
      setFromPdf(t.fromPdf);
      const ai = t.fromPdf ? {} : await suggestMapping("asset", t.headers, t.rows);
      setMapping(mergeMapping(KEYS, t.headers, autoMatch, ai));
      t.warnings.forEach((w) => toast.warning(w, { duration: 12000 }));
      setStep("map");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to read the file");
    }
  }

  const knownCategories = useMemo(
    () => new Set(categories.map((c) => c.name.trim().toLowerCase())),
    [categories],
  );

  function problemOf(r: Row): string | undefined {
    if (!r.name.trim()) return "Asset name is required";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.purchaseDate) || Number.isNaN(new Date(r.purchaseDate).getTime())) {
      return `Invalid date "${r.purchaseDate}" - expected YYYY-MM-DD`;
    }
    if (!(r.purchaseCost > 0)) return "Purchase cost must be greater than zero";
    if (r.category.trim() && !knownCategories.has(r.category.trim().toLowerCase())) {
      return `Unknown category "${r.category}" - add it under Asset Categories or fix the name`;
    }
    if (autoPost && !r.category.trim()) return "A category is needed to post this asset";
    if (
      r.openingAccumulatedDepreciation !== undefined &&
      r.openingAccumulatedDepreciation > r.purchaseCost
    ) {
      return "Opening accumulated depreciation cannot exceed the cost";
    }
    return undefined;
  }

  const requiredMapped = FIELDS.filter((f) => f.required).every((f) => mapping[f.key]);

  function buildRows() {
    const get = (r: (string | number)[], key: FieldKey) => {
      const col = mapping[key];
      return col ? r[headers.indexOf(col)] ?? "" : "";
    };
    const built = sheetRows
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.some((c) => c !== "" && c !== null))
      .map(({ r, i }): Row => {
        const accum = get(r, "openingAccumulatedDepreciation");
        return {
          _rowIdx: i + 2, // spreadsheet row number (header is row 1)
          name: String(get(r, "name")).trim(),
          category: String(get(r, "category")).trim(),
          purchaseDate: resolveDate(get(r, "purchaseDate")),
          purchaseCost: parseAmt(get(r, "purchaseCost") as any),
          openingAccumulatedDepreciation: accum === "" ? undefined : parseAmt(accum as any),
        };
      });
    setRows(built);
    setStep("preview");
  }

  const checked = useMemo(() => rows.map((r) => ({ ...r, error: r.error ?? problemOf(r) })), [rows, autoPost, knownCategories]); // eslint-disable-line react-hooks/exhaustive-deps
  const problems = checked.filter((r) => r.error).length;
  const totalCost = checked.reduce((s, r) => s + r.purchaseCost, 0);

  async function submit() {
    if (autoPost && !paymentAccountId) {
      toast.error("Choose the account the assets were paid from");
      return;
    }
    const good = checked.filter((r) => !r.error);
    if (!good.length) {
      toast.error("No valid rows to import");
      return;
    }
    try {
      const res = await importAssets.mutateAsync({
        importId,
        autoPost: autoPost || undefined,
        paymentAccountId: autoPost ? paymentAccountId : undefined,
        items: good.map((r) => ({
          key: String(r._rowIdx),
          name: r.name,
          category: r.category || undefined,
          purchaseDate: r.purchaseDate,
          purchaseCost: r.purchaseCost,
          openingAccumulatedDepreciation: r.openingAccumulatedDepreciation,
        })),
      });

      const failedByRow = new Map(res.failed.map((f) => [f.row, f.message]));
      const done = new Set(res.importedKeys.filter((k) => !failedByRow.has(k)));
      const remaining = rows
        .filter((r) => !done.has(String(r._rowIdx)))
        .map((r) => ({ ...r, error: failedByRow.get(String(r._rowIdx)) }));
      const imported = res.imported + res.alreadyImported;

      if (remaining.length === 0) {
        await discardDraft();
        setResult({ imported, posted: res.posted, notPosted: res.notPosted.map((n) => `Row ${n.row}: ${n.message}`) });
        setStep("done");
      } else {
        setRows(remaining);
        toast.warning(`${imported} imported - ${remaining.length} row${remaining.length !== 1 ? "s" : ""} left to fix`);
      }
    } catch {
      // The hook shows the error; rows, mapping and the draft are untouched and a retry is safe
    }
  }

  const accountOptions = paymentAccounts;

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-2xl lg:max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg font-bold">Import Asset Register</DialogTitle>
        </DialogHeader>

        {savedDraft && step === "upload" && (
          <DraftBanner savedAt={savedDraft.savedAt} label="asset import" onResume={resumeDraft} onDiscard={discardDraft} />
        )}

        {step === "upload" && (
          <div className="space-y-4">
            <div
              className={`border-2 border-dashed rounded-xl p-10 flex flex-col items-center justify-center cursor-pointer transition-colors ${
                dragOver ? "border-primary bg-primary/5" : "border-gray-200 bg-gray-50 hover:border-primary/50"
              }`}
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) handleFile(f); }}
            >
              <Upload className="w-10 h-10 text-gray-400 mb-3" />
              <p className="font-medium text-gray-700 mb-1">Drop your asset list here</p>
              <p className="text-xs text-gray-400">Supports CSV, Excel (.xlsx, .xls){aiEnabled ? " and PDF" : ""}</p>
              <input
                ref={inputRef}
                type="file"
                className="hidden"
                accept={aiEnabled ? ".csv,.xlsx,.xls,.pdf" : ".csv,.xlsx,.xls"}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); }}
              />
            </div>
            {aiEnabled && <AiPdfNotice accepted={pdfConsent} onChange={setPdfConsent} />}
            <div className="flex items-center justify-between rounded-xl border bg-gray-50 p-4">
              <p className="text-xs text-gray-600">
                Columns: name, category, purchase date, purchase cost, opening accumulated depreciation (optional).
              </p>
              <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={downloadTemplate}>
                <Download className="w-3 h-3" /> Template
              </Button>
            </div>
          </div>
        )}

        {step === "map" && (
          <div className="space-y-4">
            {fromPdf && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
                These rows were read from the PDF by AI. Check them against the document before importing.
              </div>
            )}
            <div className="space-y-3">
              {FIELDS.map((f) => (
                <div key={f.key} className="grid grid-cols-1 sm:grid-cols-2 items-center gap-2">
                  <p className="text-sm font-medium">
                    {f.label} {f.required && <span className="text-red-500">*</span>}
                  </p>
                  <Select
                    value={mapping[f.key] || "__none__"}
                    onValueChange={(v) => setMapping((m) => ({ ...m, [f.key]: v === "__none__" ? "" : v }))}
                  >
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">- not in my file -</SelectItem>
                      {headers.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
            <div className="flex justify-between pt-2">
              <Button variant="outline" onClick={reset}>Back</Button>
              <Button disabled={!requiredMapped} onClick={buildRows}>
                Preview <ArrowRight className="w-4 h-4" />
              </Button>
            </div>
          </div>
        )}

        {step === "preview" && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3 rounded-lg border px-4 py-2.5 text-sm">
              <span><strong>{checked.length}</strong> assets</span>
              <span>Total cost <strong>{fmtAmount(totalCost, sym)}</strong></span>
              {problems > 0 && (
                <span className="flex items-center gap-1 text-red-600">
                  <AlertCircle className="w-4 h-4" /> {problems} need fixing
                </span>
              )}
            </div>

            <div className="space-y-3 rounded-lg border p-3">
              <label className="flex items-center justify-between gap-4">
                <span>
                  <span className="text-sm font-semibold">Post to ledger</span>
                  <span className="block text-xs text-muted-foreground">
                    Debit each category&apos;s asset account and credit the account below, dated each purchase date.
                  </span>
                </span>
                <Switch checked={autoPost} onCheckedChange={setAutoPost} />
              </label>
              {autoPost && (
                <SearchableCombobox
                  options={accountOptions}
                  value={paymentAccountId}
                  onChange={setPaymentAccountId}
                  isLoading={accountsLoading}
                  placeholder="Paid from (credit account)"
                  searchPlaceholder="Search accounts..."
                />
              )}
            </div>

            <div className="max-h-[40vh] overflow-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-gray-50 text-left text-xs text-gray-500">
                  <tr>
                    <th className="px-3 py-2">Row</th><th className="px-3 py-2">Asset</th><th className="px-3 py-2">Category</th>
                    <th className="px-3 py-2">Date</th><th className="px-3 py-2 text-right">Cost</th><th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {checked.slice(0, limit).map((r) => (
                    <tr key={r._rowIdx} className={r.error ? "bg-red-50" : ""}>
                      <td className="px-3 py-2 text-gray-500">{r._rowIdx}</td>
                      <td className="px-3 py-2">
                        {r.name || "-"}
                        {r.error && <span className="block text-xs text-red-600">{r.error}</span>}
                      </td>
                      <td className="px-3 py-2">{r.category || "Uncategorised"}</td>
                      <td className="px-3 py-2">{r.purchaseDate}</td>
                      <td className="px-3 py-2 text-right">{fmtAmount(r.purchaseCost, sym)}</td>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          aria-label="Remove row"
                          className="text-gray-400 hover:text-red-600"
                          onClick={() => setRows((prev) => prev.filter((x) => x._rowIdx !== r._rowIdx))}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {checked.length > limit && (
                <div className="p-2 text-center">
                  <Button variant="ghost" size="sm" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
                    Show more ({checked.length - limit} hidden)
                  </Button>
                </div>
              )}
            </div>

            <div className="flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep("map")}>Back</Button>
              <Button disabled={importAssets.isPending || checked.length === problems} onClick={submit}>
                {importAssets.isPending ? "Importing..." : `Import ${checked.length - problems} asset${checked.length - problems !== 1 ? "s" : ""}`}
              </Button>
            </div>
          </div>
        )}

        {step === "done" && result && (
          <div className="space-y-4 py-4 text-center">
            <CheckCircle2 className="mx-auto h-10 w-10 text-green-600" />
            <p className="font-semibold">{result.imported} asset{result.imported !== 1 ? "s" : ""} imported</p>
            {result.posted > 0 && <p className="text-sm text-gray-600">{result.posted} posted to the ledger</p>}
            {result.notPosted.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-left text-xs text-amber-800">
                <p className="font-semibold">Imported but not posted - use &quot;Post to ledger&quot; on each in the register:</p>
                {result.notPosted.slice(0, 10).map((n) => <p key={n}>{n}</p>)}
              </div>
            )}
            <Button onClick={() => handleClose(false)}>Close</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
