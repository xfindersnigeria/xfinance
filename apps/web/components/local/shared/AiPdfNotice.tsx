"use client";

import { ShieldAlert } from "lucide-react";

/**
 * Shown on import screens before a PDF can be uploaded. Column matching for
 * CSV/Excel only sends headers and a few masked sample rows, but a PDF has to be
 * sent whole to be read, so the user is told that and must agree first.
 */
export function AiPdfNotice({
  accepted,
  onChange,
}: {
  accepted: boolean;
  onChange: (accepted: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="flex-1">
        <span className="font-semibold">Uploading a PDF?</span> Bank statements with real text are read on your device and never leave it. Only if that fails (a scan, or an unusual layout) and you tick below is it sent in full to an AI service
        (Google Gemini) to read the table, so names, account numbers and amounts in it leave your
        system. CSV and Excel files only share column names and a few masked sample rows. Check the
        extracted rows before importing.
        <span className="mt-1.5 flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(e) => onChange(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          I understand and I am allowed to share this document
        </span>
      </span>
    </label>
  );
}
