"use client";

import React from "react";
import { useJournals, useAccounts, usePostJournal } from "@/lib/api/hooks/useAccounts";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";
import { CustomModal } from "@/components/local/custom/modal";
import ConfirmationForm from "@/components/local/shared/ConfirmationForm";
import { MODULES } from "@/lib/types/enums";
import ManualJournalHeader from "./ManualJournalHeader";
import ManualJournalForm from "./ManualJournalForm";
import JournalDetail from "./JournalDetail";
import { CustomTable } from "@/components/local/custom/custom-table";
import { getManualJournalColumns, journalAmount } from "./ManualJournalColumn";
import { useDebounce } from "use-debounce";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { fmtAmount, useEntityCurrencySymbol } from "@/lib/api/hooks/useCurrencyFormat";

export default function ManualJournal() {
  const [searchTerm, setSearchTerm] = React.useState("");
  const [debouncedSearchTerm] = useDebounce(searchTerm, 300);
  const [selectedJournalId, setSelectedJournalId] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<"manual" | "entries">("manual");
  const sym = useEntityCurrencySymbol();

  // The whole list is loaded and searched here, so a search can match what the entry says (its
  // description), its number, its status or its amount
  const { data: journalResponse, isLoading: loading } = useJournals();

  // Every account is offered in the journal form; the search box above only filters the entries
  const { data: accountsResponse } = useAccounts({ limit: 1000 });

  const postJournal = usePostJournal();
  const { openModal, closeModal, isOpen } = useModal();

  const allJournals: any[] = (journalResponse as any) || [];
  const journalData = React.useMemo(() => {
    const q = debouncedSearchTerm.trim().toLowerCase();
    if (!q) return allJournals;
    const digits = q.replace(/[,\s₦$€£]/g, "");
    return allJournals.filter((j) => {
      const amount = journalAmount(j);
      return (
        String(j.description ?? "").toLowerCase().includes(q) ||
        String(j.reference ?? "").toLowerCase().includes(q) ||
        String(j.status === "Active" ? "posted" : j.status ?? "").toLowerCase().includes(q) ||
        (digits !== "" && /^[\d.]+$/.test(digits) && (String(amount).includes(digits) || amount.toFixed(2).includes(digits)))
      );
    });
  }, [allJournals, debouncedSearchTerm]);
  const accountsData = (accountsResponse as any)?.data || [];

  const handleSearchChange = (value: string) => {
    setSearchTerm(value);
  };

  const handlePostClick = (journalId: string) => {
    setSelectedJournalId(journalId);
    openModal(MODAL.JOURNAL_POST);
  };

  const handleConfirmPost = async (confirmed: boolean) => {
    if (confirmed && selectedJournalId) {
      await postJournal.mutateAsync(selectedJournalId);
      closeModal(MODAL.JOURNAL_POST);
      setSelectedJournalId(null);
    } else {
      closeModal(MODAL.JOURNAL_POST);
      setSelectedJournalId(null);
    }
  };

  const [viewJournalId, setViewJournalId] = React.useState<string | null>(null);
  const manualJournalColumns = getManualJournalColumns(handlePostClick, setViewJournalId, (n) => fmtAmount(n, sym));
  const selectedJournal = journalData.find((j: any) => j.id === selectedJournalId);

  return (
    <div className="space-y-4">
      <ManualJournalHeader loading={loading} />

      <Tabs value={tab} onValueChange={(v) => setTab(v as "manual" | "entries")}>
        <TabsList>
          <TabsTrigger value="manual">Manual Journal</TabsTrigger>
          <TabsTrigger value="entries">Journal Entries</TabsTrigger>
        </TabsList>

        <TabsContent value="manual">
          <ManualJournalForm accounts={accountsData} onSuccess={() => setTab("entries")} />
        </TabsContent>

        <TabsContent value="entries">
          <CustomTable
            searchPlaceholder="Search by description, entry number, amount or status..."
            tableTitle="Journal Entries"
            columns={manualJournalColumns}
            data={journalData as any}
            pageSize={10}
            loading={loading}
            onSearchChange={handleSearchChange}
            display={{ searchComponent: true }}
          />
        </TabsContent>
      </Tabs>

      <JournalDetail journalId={viewJournalId} onClose={() => setViewJournalId(null)} />

      <CustomModal
        title="Post Journal Entry"
        open={isOpen(MODAL.JOURNAL_POST)}
        onOpenChange={(open) => !open && handleConfirmPost(false)}
        module={MODULES.ACCOUNTS}
      >
        <ConfirmationForm
          title={`Are you sure you want to post this journal entry?`}
          onResult={handleConfirmPost}
          confirmText="Post"
          cancelText="Cancel"
          loading={postJournal.isPending}
        />
      </CustomModal>
    </div>
  );
}
