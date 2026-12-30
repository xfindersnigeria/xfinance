import { apiClient } from "../client";

/**
 * Account Type Endpoints
 */
export const getAccountTypes = async () =>
  apiClient("account-type", { method: "GET" });

export const getAccountTypeById = async (id: string) =>
  apiClient(`account-type/${id}`, { method: "GET" });

export const createAccountType = async (data: {
  code: string;
  name: string;
  description: string;
}) =>
  apiClient("account-type", {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const updateAccountType = async (
  id: string,
  data: Partial<{ code: string; name: string; description: string }>,
) =>
  apiClient(`account-type/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const deleteAccountType = async (id: string) =>
  apiClient(`account-type/${id}`, { method: "DELETE" });

/**
 * Account Category Endpoints
 */
export const getAccountCategories = async () =>
  apiClient("account-category", { method: "GET" });

export const getAccountCategoriesByType = async (typeId: string) =>
  apiClient(`account-category/type/${typeId}`, { method: "GET" });

export const getAccountCategoryById = async (id: string) =>
  apiClient(`account-category/${id}`, { method: "GET" });

export const createAccountCategory = async (data: {
  name: string;
  typeId: string;
  description?: string;
  code?: string;
  groupId?: string;
}) =>
  apiClient("account-category", {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const updateAccountCategory = async (
  id: string,
  data: Partial<{ name: string; description: string; code: string }>,
) =>
  apiClient(`account-category/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const deleteAccountCategory = async (id: string) =>
  apiClient(`account-category/${id}`, { method: "DELETE" });

/**
 * Account SubCategory Endpoints
 */
export const getSubCategoriesByCategory = async (categoryId: string) =>
  apiClient(`account-subcategory/category/${categoryId}`, { method: "GET" });

export const getSubCategoryById = async (id: string) =>
  apiClient(`account-subcategory/${id}`, { method: "GET" });

export const createSubCategory = async (data: {
  name: string;
  categoryId: string;
  description?: string;
  code?: string;
}) =>
  apiClient("account-subcategory", {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const updateSubCategory = async (
  id: string,
  data: Partial<{ name: string; description: string; code: string }>,
) =>
  apiClient(`account-subcategory/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });

export const deleteSubCategory = async (id: string) =>
  apiClient(`account-subcategory/${id}`, { method: "DELETE" });

/**
 * Accounts Endpoints
 */
export const createAccount = async (data: {
  name: string;
  // code: string;
  categoryId: string;
  subCategoryId: string;
  description: string;
}) => {
  return apiClient("account", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const createAccountForEntities = async (data: {
  name: string;
  subCategoryId: string;
  description?: string;
  entityIds: string[];
  groupId?: string;
}) => {
  return apiClient("account/bulk-for-entities", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const getAccounts = async (params?: {
  search?: string;
  subCategory?: string;
  type?: string;
  page?: number;
  limit?: number;
}) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.subCategory)
    queryParams.append("subCategory", params.subCategory);
  if (params?.type) queryParams.append("type", params.type);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());

  const queryString = queryParams.toString();
  const url = queryString ? `account?${queryString}` : "account";
  return apiClient(url, { method: "GET" });
};

export const getAccountById = async (id: string) => {
  return apiClient(`account/${id}`, { method: "GET" });
};

export const updateAccount = async (
  id: string,
  data: {
    name?: string;
    code?: string;
    category?: string;
    subCategory?: string;
    description?: string;
    type?: string;
    credit?: number;
    debit?: number;
    date?: string;
  },
) => {
  return apiClient(`account/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteAccount = async (id: string) =>
  apiClient(`account/${id}`, { method: "DELETE" });

export const getOpeningBalances = async (params?: {
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());

  return apiClient(`account/opening-balances?${queryParams.toString()}`, {
    method: "GET",
  });
};

export const setOpeningBalances = async (data: {
  date: string;
  fiscalYear: string;
  note?: string;
  items: Array<{
    accountId: string;
    debit?: number;
    credit?: number;
  }>;
}) => {
  return apiClient(`account/opening-balances`, {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const correctOpeningBalance = async (
  id: string,
  data: {
    date: string;
    fiscalYear: string;
    note?: string;
    reason: string;
    items: Array<{ accountId: string; debit?: number; credit?: number }>;
  },
) => {
  return apiClient(`account/opening-balances/${id}/correct`, {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const reverseOpeningBalance = async (id: string, reason: string) => {
  return apiClient(`account/opening-balances/${id}/reverse`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
};

/**
 * Budgets Endpoints
 */
export const createBudget = async (data: {
  name: string;
  periodType: string;
  month?: string;
  fiscalYear: string;
  note?: string;
  lines: Array<{
    accountId: string;
    amount: number;
  }>;
}) => {
  return apiClient("budget", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const getBudgets = async (params?: {
  periodType?: string;
  period?: string;
  fiscalYear?: string;
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const q = new URLSearchParams();
  if (params?.periodType) q.append("periodType", params.periodType);
  if (params?.period) q.append("period", params.period);
  if (params?.fiscalYear) q.append("fiscalYear", params.fiscalYear);
  if (params?.search) q.append("search", params.search);
  if (params?.page) q.append("page", params.page.toString());
  if (params?.limit) q.append("limit", params.limit.toString());
  const qs = q.toString();
  return apiClient(qs ? `budget?${qs}` : "budget", { method: "GET" });
};

export const getBudgetVsActual = async (params?: {
  periodType?: string;
  period?: string;
  fiscalYear?: string;
}) => {
  const q = new URLSearchParams();
  if (params?.periodType) q.append("periodType", params.periodType);
  if (params?.period) q.append("period", params.period);
  if (params?.fiscalYear) q.append("fiscalYear", params.fiscalYear);
  const qs = q.toString();
  return apiClient(qs ? `budget/vs-actual?${qs}` : "budget/vs-actual", {
    method: "GET",
  });
};

export const getPreviousPeriodBudget = async (params: {
  periodType: string;
  period: string;
  fiscalYear: string;
}) => {
  const q = new URLSearchParams({
    periodType: params.periodType,
    period: params.period,
    fiscalYear: params.fiscalYear,
  });
  return apiClient(`budget/previous-period?${q.toString()}`, {
    method: "GET",
  });
};

export const getBudgetHeader = async (id: string) =>
  apiClient(`budget/${id}`, { method: "GET" });

export const updateBudget = async (id: string, data: {
  name?: string;
  periodType?: string;
  month?: string;
  fiscalYear?: string;
  note?: string;
  lines?: Array<{ accountId: string; amount: number }>;
}) =>
  apiClient(`budget/${id}`, { method: "PUT", body: JSON.stringify(data) });

export const deleteBudget = async (id: string) =>
  apiClient(`budget/${id}`, { method: "DELETE" });

/**
 * Group Budget Endpoints
 */
export const createGroupBudget = async (data: {
  name: string;
  periodType: string;
  month?: string;
  fiscalYear: string;
  note?: string;
  lines: Array<{ accountId?: string; subCategoryId?: string; amount: number }>;
}) => {
  return apiClient("budget/group", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const getGroupBudgetHeader = async (id: string) =>
  apiClient(`budget/group/${id}`, { method: "GET" });

export const updateGroupBudget = async (id: string, data: {
  name?: string;
  periodType?: string;
  month?: string;
  fiscalYear?: string;
  note?: string;
  lines?: Array<{ accountId?: string; subCategoryId?: string; amount: number }>;
}) =>
  apiClient(`budget/group/${id}`, { method: "PUT", body: JSON.stringify(data) });

export const getGroupBudgets = async (params?: {
  periodType?: string;
  fiscalYear?: string;
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const q = new URLSearchParams();
  if (params?.periodType) q.append("periodType", params.periodType);
  if (params?.fiscalYear) q.append("fiscalYear", params.fiscalYear);
  if (params?.search) q.append("search", params.search);
  if (params?.page) q.append("page", params.page.toString());
  if (params?.limit) q.append("limit", params.limit.toString());
  const qs = q.toString();
  return apiClient(qs ? `budget/group?${qs}` : "budget/group", { method: "GET" });
};

export const getGroupBudgetVsActual = async (params?: {
  periodType?: string;
  period?: string;
  fiscalYear?: string;
}) => {
  const q = new URLSearchParams();
  if (params?.periodType) q.append("periodType", params.periodType);
  if (params?.period) q.append("period", params.period);
  if (params?.fiscalYear) q.append("fiscalYear", params.fiscalYear);
  const qs = q.toString();
  return apiClient(
    qs ? `budget/group/vs-actual?${qs}` : "budget/group/vs-actual",
    { method: "GET" },
  );
};

export const getGroupPreviousPeriodBudget = async (params: {
  periodType: string;
  period: string;
  fiscalYear: string;
}) => {
  const q = new URLSearchParams({
    periodType: params.periodType,
    period: params.period,
    fiscalYear: params.fiscalYear,
  });
  return apiClient(`budget/group/previous-period?${q.toString()}`, {
    method: "GET",
  });
};

export const getGroupBudgetAccounts = async () =>
  apiClient("budget/group/accounts", { method: "GET" });

export const getGroupBudgetSubCategories = async () =>
  apiClient("budget/group/sub-categories", { method: "GET" });

export const deleteGroupBudget = async (id: string) =>
  apiClient(`budget/group/${id}`, { method: "DELETE" });

/**
 * Forecast Endpoints
 */
export const createForecast = async (data: {
  name: string;
  periodType: string;
  period?: string;
  fiscalYear: string;
  confidenceLevel?: string;
  forecastMethod?: string;
  note?: string;
  lines: Array<{ accountId?: string; subCategoryId?: string; amount: number; growthRate?: number }>;
}) => {
  return apiClient("forecast/group", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const getForecasts = async (params?: {
  periodType?: string;
  period?: string;
  fiscalYear?: string;
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const q = new URLSearchParams();
  if (params?.periodType) q.append("periodType", params.periodType);
  if (params?.period) q.append("period", params.period);
  if (params?.fiscalYear) q.append("fiscalYear", params.fiscalYear);
  if (params?.search) q.append("search", params.search);
  if (params?.page) q.append("page", params.page.toString());
  if (params?.limit) q.append("limit", params.limit.toString());
  const qs = q.toString();
  return apiClient(
    qs ? `forecast/group?${qs}` : "forecast/group",
    { method: "GET" },
  );
};

export const deleteForecast = async (params: {
  periodType: string;
  period: string;
  fiscalYear: string;
}) => {
  const q = new URLSearchParams({
    periodType: params.periodType,
    period: params.period,
    fiscalYear: params.fiscalYear,
  });
  return apiClient(`forecast/group?${q.toString()}`, { method: "DELETE" });
};

/**
 * Journal Endpoints
/**
 */
export const createJournal = async (data: {
  description: string;
  date: string;
  entityId: string;
  status?: "Draft" | "Active";
  lines: Array<{
    accountId: string;
    debit?: number;
    credit?: number;
    description?: string;
  }>;
}) => {
  return apiClient("journal", {
    method: "POST",
    body: JSON.stringify(data),
  });
};

export const getJournal = async (params?: { search?: string }) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);

  const queryString = queryParams.toString();
  const url = queryString ? `journal?${queryString}` : "journal";
  return apiClient(url, { method: "GET" });
};

export const getJournalById = async (id: string) => {
  return apiClient(`journal/${id}`, { method: "GET" });
};

export const getJournalLines = async (params?: {
  search?: string;
  page?: number;
  limit?: number;
}) => {
  const queryParams = new URLSearchParams();
  if (params?.search) queryParams.append("search", params.search);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.limit) queryParams.append("limit", params.limit.toString());

  const queryString = queryParams.toString();
  const url = queryString ? `journal/lines?${queryString}` : "journal/lines";
  return apiClient(url, { method: "GET" });
};

export const updateJournal = async (
  id: string,
  data: {
    description?: string;
    date?: string;
    reference?: string;
    lines?: Array<{
      accountId: string;
      debit?: number;
      credit?: number;
      description?: string;
    }>;
  },
) => {
  return apiClient(`journal/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
};

export const deleteJournal = async (id: string) => {
  return apiClient(`journal/${id}`, { method: "DELETE" });
};

export const postJournal = async (id: string) => {
  return apiClient(`journal/${id}/activate`, { method: "POST" });
};

export const reverseJournal = async (id: string, reason?: string) => {
  return apiClient(`journal/${id}/reverse`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
};

export const getJournalByReference = async (reference: string) => {
  return apiClient(`journal/by-reference/${reference}`, { method: "GET" });
};
/**
 * Account Transactions Endpoints (Unified)
 */
export const getAccountTransactions = async (params?: {
  accountId?: string;
  bankAccountId?: string;
  type?:
    | "BANK"
    | "INVOICE_POSTING"
    | "PAYMENT_RECEIVED_POSTING"
    | "OPENING_BALANCE"
    | "MANUAL_ENTRY"
    | "JOURNAL_ENTRY"
    | "EXPENSE_POSTING"
    | "BILL_POSTING";
  search?: string;
  fromDate?: string;
  toDate?: string;
  status?: "Pending" | "Processing" | "Success" | "Failed";
  page?: number;
  pageSize?: number;
}) => {
  const queryParams = new URLSearchParams();
  if (params?.accountId) queryParams.append("accountId", params.accountId);
  if (params?.bankAccountId)
    queryParams.append("bankAccountId", params.bankAccountId);
  if (params?.type) queryParams.append("type", params.type);
  if (params?.search) queryParams.append("search", params.search);
  if (params?.fromDate) queryParams.append("fromDate", params.fromDate);
  if (params?.toDate) queryParams.append("toDate", params.toDate);
  if (params?.status) queryParams.append("status", params.status);
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.pageSize)
    queryParams.append("pageSize", params.pageSize.toString());

  const queryString = queryParams.toString();
  const url = queryString
    ? `account-transactions?${queryString}`
    : "account-transactions";
  return apiClient(url, { method: "GET" });
};

export const getAccountTransactionById = async (id: string) => {
  return apiClient(`account-transactions/${id}`, { method: "GET" });
};

export const getAccountTransactionsByAccountId = async (
  accountId: string,
  params?: { page?: number; pageSize?: number; status?: string; type?: string },
) => {
  const queryParams = new URLSearchParams();
  if (params?.page) queryParams.append("page", params.page.toString());
  if (params?.pageSize)
    queryParams.append("pageSize", params.pageSize.toString());
  if (params?.status) queryParams.append("status", params.status);
  if (params?.type) queryParams.append("type", params.type);

  const queryString = queryParams.toString();
  const url = queryString
    ? `account-transactions/account/${accountId}?${queryString}`
    : `account-transactions/account/${accountId}`;
  return apiClient(url, { method: "GET" });
};

export const getAccountTransactionsSummary = async (params?: {
  bankAccountId?: string;
  type?: string;
}) => {
  const queryParams = new URLSearchParams();
  if (params?.bankAccountId)
    queryParams.append("bankAccountId", params.bankAccountId);
  if (params?.type) queryParams.append("type", params.type);

  const queryString = queryParams.toString();
  const url = queryString
    ? `account-transactions/summary/stats?${queryString}`
    : "account-transactions/summary/stats";
  return apiClient(url, { method: "GET" });
};

/**
 * Owner contributions / drawings from a bank statement: plain journals against an Equity account
 * (not income or expense).
 */
export interface OwnerEntryPayload {
  importId: string;
  bankAccountId: string;
  items: {
    key: string;
    date: string;
    description: string;
    amount: number;
    kind: "contribution" | "drawing" | "transfer";
    /** Contribution / drawing: the equity account */
    equityAccountId?: string;
    /** Transfer between two of the entity's banks: which way money moved on this statement, and the other bank's ledger account */
    direction?: "in" | "out";
    counterAccountId?: string;
  }[];
}

export interface CorrectOwnerEntryPayload {
  /** What the bank really did: "in" = money arrived */
  direction: "in" | "out";
  kind: "contribution" | "drawing" | "transfer" | "expense" | "income";
  /** Equity / expense / income account, or the other bank's ledger account for a transfer */
  accountId: string;
  reason: string;
}

export const correctOwnerEntry = async (id: string, payload: CorrectOwnerEntryPayload) =>
  apiClient(`journal/${id}/correct-entry`, { method: "POST", body: JSON.stringify(payload) });

export const bulkImportOwnerEntries = async (payload: OwnerEntryPayload) =>
  apiClient("journal/bulk-owner-entries", { method: "POST", body: JSON.stringify(payload) });
