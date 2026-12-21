
import { apiClient } from "../client";

/**
 * Asset Endpoints
 */
export const getAssets = async (params?: { search?: string; categoryId?: string }) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.categoryId) queryParams.append("categoryId", params.categoryId);

  const queryString = queryParams.toString();
  const url = queryString ? `asset?${queryString}` : "asset";
  return apiClient(url, { method: "GET" });
};

export const getAssetById = async (id: string) => {
  return apiClient(`asset/${id}`, { method: "GET" });
};

export interface AssetPayload {
  name: string;
  categoryId: string;
  status: "in_use" | "in_storage";
  purchaseCost: number;
  purchaseDate: string;
  /** Carried-over accumulated depreciation; null clears it */
  openingAccumulatedDepreciation?: number | null;
  /** Post the purchase to the ledger on creation (Dr the category's asset account, Cr paymentAccountId) */
  autoPost?: boolean;
  paymentAccountId?: string;
}

export const createAsset = async (data: AssetPayload) => {
  return apiClient("asset", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const updateAsset = async (id: string, data: Partial<AssetPayload>) => {
  return apiClient(`asset/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteAsset = async (id: string) => {
  return apiClient(`asset/${id}`, { method: "DELETE" });
};

// ────────────────────────────────────────────────
// Asset Category Endpoints
// ────────────────────────────────────────────────

export interface AssetCategory {
  id: string;
  name: string;
  depreciationRate: number;
  description?: string | null;
  /** Fixed Assets account that assets of this class are debited to when posted */
  costAccountId?: string | null;
  assetCount: number;
}

export interface AssetCategoryPayload {
  name: string;
  depreciationRate: number;
  description?: string;
  costAccountId?: string | null;
}

// ────────────────────────────────────────────────
// Ledger posting + monthly depreciation
// ────────────────────────────────────────────────

export interface DepreciationOverview {
  autoPost: boolean;
  runs: Array<{
    id: string;
    year: number;
    month: number;
    label: string;
    amount: number;
    source: string;
    journalReference: string | null;
    postedAt: string;
  }>;
  /** Closed months of this fiscal year that still have depreciation to post */
  pending: Array<{ year: number; month: number; label: string; amount: number }>;
}

export interface BulkAssetItem {
  key: string;
  name: string;
  category?: string;
  purchaseDate: string;
  purchaseCost: number;
  openingAccumulatedDepreciation?: number;
}

export interface BulkAssetPayload {
  importId: string;
  autoPost?: boolean;
  paymentAccountId?: string;
  items: BulkAssetItem[];
}

export interface BulkAssetResult {
  importId: string;
  imported: number;
  alreadyImported: number;
  posted: number;
  failed: { row: string; message: string }[];
  /** Created but the ledger posting failed (post them from the register) */
  notPosted: { row: string; message: string }[];
  importedKeys: string[];
  message: string;
}

export const bulkImportAssets = async (data: BulkAssetPayload): Promise<BulkAssetResult> =>
  apiClient("asset/bulk-import", { method: "POST", body: JSON.stringify(data) });

export const getDepreciationOverview = async (): Promise<DepreciationOverview> =>
  apiClient("asset/depreciation/overview", { method: "GET" });

export const runDepreciation = async (data: { year: number; month: number }) =>
  apiClient("asset/depreciation/run", { method: "POST", body: JSON.stringify(data) });

export const setDepreciationAutoPost = async (autoPost: boolean) =>
  apiClient("asset/depreciation/settings", {
    method: "PATCH",
    body: JSON.stringify({ autoPost }),
  });

export const postAssetToLedger = async (id: string, paymentAccountId: string) =>
  apiClient(`asset/${id}/post`, {
    method: "POST",
    body: JSON.stringify({ paymentAccountId }),
  });

export interface DepreciationScheduleRow {
  categoryId: string | null;
  name: string;
  depreciationRate: number | null;
  assetCount: number;
  openingBalance: number;
  additions: number;
  totalCost: number;
  depreciationForYear: number;
  openingAccumulated: number;
  totalAccumulated: number;
  netBookValue: number;
}

export interface DepreciationSchedule {
  fiscalYear: { start: string; end: string };
  rows: DepreciationScheduleRow[];
  totals: Omit<DepreciationScheduleRow, "categoryId" | "name" | "depreciationRate" | "assetCount">;
}

export const getAssetCategories = async () =>
  apiClient<{ data: AssetCategory[] }>("asset-categories", { method: "GET" });

export const getAssetDepreciationSchedule = async () =>
  apiClient<{ data: DepreciationSchedule }>("asset-categories/schedule", { method: "GET" });

export const createAssetCategory = async (data: AssetCategoryPayload) =>
  apiClient("asset-categories", { method: "POST", body: JSON.stringify(data) });

export const updateAssetCategory = async (id: string, data: Partial<AssetCategoryPayload>) =>
  apiClient(`asset-categories/${id}`, { method: "PATCH", body: JSON.stringify(data) });

export const deleteAssetCategory = async (id: string) =>
  apiClient(`asset-categories/${id}`, { method: "DELETE" });


// ────────────────────────────────────────────────
// Store Inventory Endpoints
// ────────────────────────────────────────────────

// Store Supply CRUD
export const getStoreSupplies = async (params?: { search?: string; page?: number; limit?: number }) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());
  const queryString = queryParams.toString();
  const url = queryString ? `store-supply?${queryString}` : "store-supply";
  return apiClient(url, { method: "GET" });
};

export const getStoreSupplyById = async (id: string) => {
  return apiClient(`store-supply/${id}`, { method: "GET" });
};

export const createStoreSupply = async (data: any) => {
  return apiClient("store-supply", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const updateStoreSupply = async (id: string, data: any) => {
  return apiClient(`store-supply/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteStoreSupply = async (id: string) => {
  return apiClient(`store-supply/${id}`, { method: "DELETE" });
};

// Store Supply Stats
export const getStoreSupplyStats = async () => {
  return apiClient("store-supply/stats", { method: "GET" });
};

// Issue History CRUD
export const getStoreSupplyIssues = async (params?: { search?: string; page?: number; limit?: number; projectId?: string }) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());
  if (params?.projectId) queryParams.append("projectId", params.projectId);
  const queryString = queryParams.toString();
  const url = queryString ? `store-supply/issue-history?${queryString}` : "store-supply/issue-history";
  return apiClient(url, { method: "GET" });
};

export const getStoreSupplyIssueById = async (id: string) => {
  return apiClient(`store-supply/issue-history/${id}`, { method: "GET" });
};

export const createStoreSupplyIssueSingle = async (data: any) => {
  return apiClient("store-supply/issue-history/single", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const createStoreSupplyIssueBulk = async (data: any) => {
  return apiClient("store-supply/issue-history/bulk", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const updateStoreSupplyIssue = async (id: string, data: any) => {
  return apiClient(`store-supply/issue-history/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteStoreSupplyIssue = async (id: string) => {
  return apiClient(`store-supply/issue-history/${id}`, { method: "DELETE" });
};

// Restock History CRUD
export const getStoreSupplyRestocks = async (params?: { search?: string; page?: number; limit?: number }) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());
  const queryString = queryParams.toString();
  const url = queryString ? `store-supply/restock-history?${queryString}` : "store-supply/restock-history";
  return apiClient(url, { method: "GET" });
};

export const getStoreSupplyRestockById = async (id: string) => {
  return apiClient(`store-supply/restock-history/${id}`, { method: "GET" });
};

export const createStoreSupplyRestock = async (data: any) => {
  return apiClient("store-supply/restock-history", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const updateStoreSupplyRestock = async (id: string, data: any) => {
  return apiClient(`store-supply/restock-history/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteStoreSupplyRestock = async (id: string) => {
  return apiClient(`store-supply/restock-history/${id}`, { method: "DELETE" });
};