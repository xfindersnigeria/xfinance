"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { BookCheck, Edit3, Loader2 } from "lucide-react";
import { CustomModal } from "@/components/local/custom/modal";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { MODULES } from "@/lib/types/enums";
import AssetsForm from "./AssetsForm";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";
import { usePostAssetToLedger } from "@/lib/api/hooks/useAssets";
import { useAssetAccounts } from "./utils/useAssetAccounts";

export default function AssetsActions({ row }: { row: any }) {
  const { openModal, isOpen, closeModal } = useModal();
  const editKey = MODAL.ASSET_EDIT + "-" + row.id;
  const postKey = `asset-post-${row.id}`;
  const [paymentAccountId, setPaymentAccountId] = useState("");
  const post = usePostAssetToLedger();
  const { paymentAccounts, isLoading } = useAssetAccounts();
  const posted = !!row.journalId;

  return (
    <>
      {!posted && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Post ${row.name} to ledger`}
          title="Post to ledger"
          onClick={() => openModal(postKey)}
        >
          <BookCheck className="w-5 h-5" />
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Edit ${row.name}`}
        onClick={() => openModal(editKey)}
      >
        <Edit3 className="w-5 h-5" />
      </Button>
      <CustomModal
        title={`Edit Asset: ${row.name}`}
        open={isOpen(editKey)}
        onOpenChange={(v) => (v ? openModal(editKey) : closeModal(editKey))}
        module={MODULES.ASSETS}
      >
        <AssetsForm assets={row} isEditMode />
      </CustomModal>
      <CustomModal
        title={`Post to ledger: ${row.name}`}
        description="Debits the category's asset account and credits the account you choose, dated the purchase date. A posted asset's cost, category and date are then locked."
        open={isOpen(postKey)}
        onOpenChange={(v) => (v ? openModal(postKey) : closeModal(postKey))}
        module={MODULES.ASSETS}
      >
        <div className="space-y-4 pt-2">
          <div className="space-y-2">
            <p className="text-sm font-semibold">Paid from (credit account)</p>
            <SearchableCombobox
              options={paymentAccounts}
              value={paymentAccountId}
              onChange={setPaymentAccountId}
              isLoading={isLoading}
              placeholder="Select bank, cash or other account"
              searchPlaceholder="Search accounts..."
            />
          </div>
          <div className="flex justify-end gap-2 border-t pt-4">
            <Button variant="outline" onClick={() => closeModal(postKey)}>
              Cancel
            </Button>
            <Button
              disabled={!paymentAccountId || post.isPending}
              onClick={() =>
                post.mutate(
                  { id: row.id, paymentAccountId },
                  { onSuccess: () => closeModal(postKey) },
                )
              }
            >
              {post.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Please wait
                </>
              ) : (
                "Post to ledger"
              )}
            </Button>
          </div>
        </div>
      </CustomModal>
    </>
  );
}
