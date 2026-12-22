"use client";

import { MoreVertical, Pencil, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { CustomModal } from "@/components/local/custom/modal";
import ConfirmationForm from "@/components/local/shared/ConfirmationForm";
import { MODULES } from "@/lib/types/enums";
import { useModal } from "@/components/providers/ModalProvider";
import { MODAL } from "@/lib/data/modal-data";
import { useDeleteAssetCategory } from "@/lib/api/hooks/useAssets";
import type { AssetCategory } from "@/lib/api/services/assetsService";
import AssetCategoryForm from "./AssetCategoryForm";

export default function AssetCategoryActions({ category }: { category: AssetCategory }) {
  const { isOpen, openModal, closeModal } = useModal();
  const deleteCategory = useDeleteAssetCategory();

  const editKey = `${MODAL.ASSET_CATEGORY_EDIT}-${category.id}`;
  const deleteKey = `${MODAL.ASSET_CATEGORY_DELETE}-${category.id}`;
  const inUse = category.assetCount > 0;

  return (
    <>
      <div className="flex items-center justify-end">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="hover:bg-gray-100" aria-label={`Actions for ${category.name}`}>
              <MoreVertical className="w-4 h-4 text-gray-500" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => openModal(editKey)}>
              <Pencil className="w-4 h-4 mr-2" /> Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-red-600 focus:text-red-600"
              disabled={inUse}
              title={inUse ? `${category.assetCount} asset(s) use this category` : undefined}
              onClick={() => openModal(deleteKey)}
            >
              <Trash2 className="w-4 h-4 mr-2" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <CustomModal
        title="Edit Asset Category"
        open={isOpen(editKey)}
        onOpenChange={(open) => (open ? openModal(editKey) : closeModal(editKey))}
        module={MODULES.ASSETS}
      >
        <AssetCategoryForm category={category} />
      </CustomModal>

      <CustomModal
        title="Confirm Deletion"
        open={isOpen(deleteKey)}
        onOpenChange={(open) => (open ? openModal(deleteKey) : closeModal(deleteKey))}
        module={MODULES.ASSETS}
      >
        <ConfirmationForm
          title={`Are you sure you want to delete "${category.name}"?`}
          onResult={(confirmed) => {
            if (confirmed) deleteCategory.mutate(category.id);
            closeModal(deleteKey);
          }}
          loading={deleteCategory.isPending}
        />
      </CustomModal>
    </>
  );
}
