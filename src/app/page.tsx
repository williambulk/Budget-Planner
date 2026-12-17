"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AiCoachReport,
  AutomatedBankBill,
  Category,
  CategoryBucket,
  CreditCardDebt,
  CurrencyCode,
  INITIAL_PLANNER_STATE,
  IncomeFrequency,
  IncomeSource,
  MerchantRule,
  PayoffStrategy,
  PlannerState,
  Transaction,
  TransactionType,
  getMonthlyIncomeMultiplier,
} from "@/lib/types";
import {
  computeDedupHash,
  formatMoney,
  sanitizeMerchantText,
} from "@/lib/privacy";
import {
  ParsedStatementRow,
  matchMerchantLocally,
  normalizeDate,
  parseStatementFileContent,
} from "@/lib/parser";
import { simulateDebtPayoff } from "@/lib/debt-engine";

// Safely parse JSON responses so Safari/WebKit never throws raw
// "The string did not match the expected pattern." when Vercel returns a 413/504 text error
async function safeFetchJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error(
      "Connection interrupted while processing statement. If this is a large multi-page PDF, try downloading the CSV/OFX from your bank or uploading screenshots."
    );
  }

  const rawText = await res.text();
  if (res.status === 413) {
    throw new Error(
      "Statement file is too large for serverless upload (>4.5 MB). Please upload a CSV/OFX file or a screenshot."
    );
  }
  if (res.status === 504) {
    throw new Error(
      "Statement extraction timed out. Try a smaller PDF, a screenshot of the transactions page, or a CSV/OFX file."
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(
      `Server returned an unexpected response (HTTP ${res.status}). Try uploading a CSV/OFX or smaller PDF/screenshot.`
    );
  }

  if (!res.ok) {
    const errMsg =
      typeof parsed.error === "string"
        ? parsed.error
        : `Request failed (HTTP ${res.status})`;
    throw new Error(errMsg);
  }

  return parsed as T;
}

// Convert File to raw Base64 using FileReader (avoids btoa pattern/stack errors on Safari)
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1).trim() : result.trim());
    };
    reader.onerror = () =>
      reject(new Error("Could not read the selected file on this device."));
    reader.readAsDataURL(file);
  });
}

// Compress mobile screenshots/photos to <=1600px JPEG so uploads are fast and under Vercel limits
async function compressImageFileToBase64(
  file: File
): Promise<{ base64Data: string; mimeType: string }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1400;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(url);
          fileToBase64(file).then((b64) =>
            resolve({ base64Data: b64, mimeType: file.type || "image/jpeg" })
          );
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
        URL.revokeObjectURL(url);
        const commaIdx = dataUrl.indexOf(",");
        resolve({
          base64Data: commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl,
          mimeType: "image/jpeg",
        });
      } catch {
        URL.revokeObjectURL(url);
        fileToBase64(file).then((b64) =>
          resolve({ base64Data: b64, mimeType: file.type || "image/jpeg" })
        );
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      fileToBase64(file).then((b64) =>
        resolve({ base64Data: b64, mimeType: file.type || "image/jpeg" })
      );
    };
    img.src = url;
  });
}

const LOCAL_STORAGE_KEY = "pulsebudget_planner_state_cad_v1";
const LOCAL_SYNC_META_KEY = "pulsebudget_sync_meta_v1";
const LOCAL_PRE_SYNC_BACKUP_KEY = "pulsebudget_planner_backup_pre_sync_v1";

interface LocalSyncMeta {
  lastSyncedCloudAt: string | null;
  dirty: boolean;
}

function readSyncMeta(): LocalSyncMeta {
  try {
    const raw = localStorage.getItem(LOCAL_SYNC_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        lastSyncedCloudAt:
          typeof parsed?.lastSyncedCloudAt === "string"
            ? parsed.lastSyncedCloudAt
            : null,
        dirty: Boolean(parsed?.dirty),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { lastSyncedCloudAt: null, dirty: false };
}

function writeSyncMeta(meta: LocalSyncMeta) {
  try {
    localStorage.setItem(LOCAL_SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore quota errors
  }
}

// Render inline Markdown (**bold**, *italic*, `code`) into clean React elements without raw asterisks
function renderInlineFormatting(text: string): React.ReactNode[] {
  if (!text) return [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  const parts = text.split(tokenRegex);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-slate-800/90 px-1 py-0.5 font-mono text-[11px] text-emerald-300"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={idx} className="italic text-slate-100">
          {part.slice(1, -1)}
        </em>
      );
    }
    // Strip any stray unmatched **
    return part.replace(/\*\*/g, "");
  });
}

// Render multi-line AI markdown responses (headings, bullet lists, numbered lists, paragraphs)
function renderFormattedAiText(rawText: string): React.ReactNode {
  if (!rawText) return null;
  const lines = rawText.split(/\r?\n/);

  return (
    <div className="space-y-1.5">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) {
          return <div key={idx} className="h-1" />;
        }

        // Markdown heading (e.g., ### Summary)
        const headingMatch = line.match(/^#{1,4}\s+(.*)$/);
        if (headingMatch) {
          return (
            <h4
              key={idx}
              className="text-xs font-bold text-emerald-300 pt-1"
            >
              {renderInlineFormatting(headingMatch[1])}
            </h4>
          );
        }

        // Bullet list item (*, -, •)
        const bulletMatch = line.match(/^(?:[*•-]\s+)(.*)$/);
        if (bulletMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="text-emerald-400 font-bold select-none mt-0.5">
                •
              </span>
              <span className="flex-1 leading-relaxed">
                {renderInlineFormatting(bulletMatch[1])}
              </span>
            </div>
          );
        }

        // Numbered list item (1. , 2. )
        const numMatch = line.match(/^(\d+)\.\s+(.*)$/);
        if (numMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="text-emerald-400 font-bold select-none min-w-[1rem]">
                {numMatch[1]}.
              </span>
              <span className="flex-1 leading-relaxed">
                {renderInlineFormatting(numMatch[2])}
              </span>
            </div>
          );
        }

        return (
          <p key={idx} className="leading-relaxed">
            {renderInlineFormatting(line)}
          </p>
        );
      })}
    </div>
  );
}

type ActiveTab = "debt" | "insights" | "transactions";

const CREATE_NEW_CATEGORY_OPTION = "__create_new_category__";

const CATEGORY_COLOR_PALETTE = [
  "#38bdf8", // sky
  "#34d399", // emerald
  "#60a5fa", // blue
  "#818cf8", // indigo
  "#c084fc", // purple
  "#f472b6", // pink
  "#fb923c", // orange
  "#facc15", // yellow
  "#2dd4bf", // teal
  "#f87171", // rose
];

const SYSTEM_CATEGORY_IDS = new Set([
  "cat-debt-payment",
  "cat-savings",
  "cat-income",
]);

type PendingCategoryTarget =
  | { type: "none" }
  | { type: "transaction"; txId: string }
  | { type: "bill"; billId: string }
  | { type: "staged"; rowIndex: number };

function insertCategoryOrdered(
  categories: Category[],
  newCategory: Category
): Category[] {
  const firstSystemIdx = categories.findIndex((c) =>
    SYSTEM_CATEGORY_IDS.has(c.id)
  );
  if (firstSystemIdx === -1) {
    return [...categories, newCategory];
  }
  return [
    ...categories.slice(0, firstSystemIdx),
    newCategory,
    ...categories.slice(firstSystemIdx),
  ];
}

function pickNextCategoryColor(categories: Category[]): string {
  const counts = new Map<string, number>();
  for (const hex of CATEGORY_COLOR_PALETTE) counts.set(hex, 0);
  for (const cat of categories) {
    const key = (cat.color || "").toLowerCase();
    if (counts.has(key)) counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = CATEGORY_COLOR_PALETTE[0];
  let bestCount = Infinity;
  for (const hex of CATEGORY_COLOR_PALETTE) {
    const c = counts.get(hex) || 0;
    if (c < bestCount) {
      best = hex;
      bestCount = c;
    }
  }
  return best;
}

export default function BudgetPlannerApp() {
  const [state, setState] = useState<PlannerState>(INITIAL_PLANNER_STATE);
  const [hydrated, setHydrated] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>("debt");
  const [syncStatus, setSyncStatus] = useState<
    "local" | "syncing" | "synced" | "error"
  >("local");
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [pendingCloudConflict, setPendingCloudConflict] = useState<{
    cloudState: PlannerState;
    cloudUpdatedAt: string | null;
  } | null>(null);
  const skipNextAutoPushRef = useRef(true);

  // Quick-Add Modal (<dialog>) state
  const quickAddDialogRef = useRef<HTMLDialogElement | null>(null);
  const [qaAmount, setQaAmount] = useState("");
  const [qaMerchant, setQaMerchant] = useState("");
  const [qaDate, setQaDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [qaType, setQaType] = useState<TransactionType>("expense");
  const [qaCategoryId, setQaCategoryId] = useState("cat-dining");
  const [qaCardId, setQaCardId] = useState<string>("");
  const [qaRecurring, setQaRecurring] = useState(false);
  const [qaSaveRule, setQaSaveRule] = useState(true);

  // Add Credit Card Modal (<dialog>) state
  const cardDialogRef = useRef<HTMLDialogElement | null>(null);
  const [newCardName, setNewCardName] = useState("");
  const [newCardBalance, setNewCardBalance] = useState("");
  const [newCardApr, setNewCardApr] = useState("");
  const [newCardMin, setNewCardMin] = useState("");
  const [newCardLimit, setNewCardLimit] = useState("");

  // Add Income / Paycheck Modal (<dialog>) state
  const incomeDialogRef = useRef<HTMLDialogElement | null>(null);
  const [newIncomeName, setNewIncomeName] = useState("");
  const [newIncomeAmount, setNewIncomeAmount] = useState("");
  const [newIncomeFreq, setNewIncomeFreq] =
    useState<IncomeFrequency>("bi_weekly_2x");

  // Add Automated Bank Bill Modal (<dialog>) state
  const bankBillDialogRef = useRef<HTMLDialogElement | null>(null);
  const [newBillName, setNewBillName] = useState("");
  const [newBillAmount, setNewBillAmount] = useState("");
  const [newBillCategoryId, setNewBillCategoryId] = useState("cat-housing");
  const [showInlineBillCat, setShowInlineBillCat] = useState(false);
  const [inlineBillCatName, setInlineBillCatName] = useState("");
  const [inlineBillCatBucket, setInlineBillCatBucket] = useState<
    "essential_fixed" | "flexible_spend"
  >("essential_fixed");
  const [inlineBillCatTarget, setInlineBillCatTarget] = useState("");
  const [inlineBillCatColor, setInlineBillCatColor] = useState(
    CATEGORY_COLOR_PALETTE[0]
  );
  const [inlineBillCatError, setInlineBillCatError] = useState<string | null>(
    null
  );

  // Inline quick-create category inside Quick-Add Transaction Modal
  const [showInlineQaCat, setShowInlineQaCat] = useState(false);
  const [inlineQaCatName, setInlineQaCatName] = useState("");
  const [inlineQaCatBucket, setInlineQaCatBucket] = useState<
    "essential_fixed" | "flexible_spend"
  >("flexible_spend");
  const [inlineQaCatTarget, setInlineQaCatTarget] = useState("");
  const [inlineQaCatColor, setInlineQaCatColor] = useState(
    CATEGORY_COLOR_PALETTE[6]
  );
  const [inlineQaCatError, setInlineQaCatError] = useState<string | null>(null);

  // Add / Manage Categories Modal (<dialog>) state
  const categoryDialogRef = useRef<HTMLDialogElement | null>(null);
  const [newCatName, setNewCatName] = useState("");
  const [newCatBucket, setNewCatBucket] = useState<
    "essential_fixed" | "flexible_spend"
  >("flexible_spend");
  const [newCatTarget, setNewCatTarget] = useState("");
  const [newCatColor, setNewCatColor] = useState(CATEGORY_COLOR_PALETTE[0]);
  const [categoryError, setCategoryError] = useState<string | null>(null);
  const [categorySuccessMsg, setCategorySuccessMsg] = useState<string | null>(
    null
  );
  const [pendingCategoryTarget, setPendingCategoryTarget] =
    useState<PendingCategoryTarget>({ type: "none" });

  // Settings Modal (<dialog>) & two-step reset confirmation state
  const settingsDialogRef = useRef<HTMLDialogElement | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);

  // Statement / Screenshot Import state
  const [importTargetCardId, setImportTargetCardId] = useState<string>(
    INITIAL_PLANNER_STATE.creditCards[0]?.id || ""
  );
  const [stagedRows, setStagedRows] = useState<ParsedStatementRow[]>([]);
  const [importLoading, setImportLoading] = useState(false);
  const [importStatusMsg, setImportStatusMsg] = useState<string | null>(null);

  // AI Coach state
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [coachQuestion, setCoachQuestion] = useState("");
  const [coachAskLoading, setCoachAskLoading] = useState(false);
  const [coachChatHistory, setCoachChatHistory] = useState<
    Array<{ role: "user" | "coach"; text: string }>
  >([]);

  // Transaction & Month filter & sort state (defaults to Date: Newest to Oldest)
  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    new Date().toISOString().slice(0, 7)
  );
  const [txFilterCard, setTxFilterCard] = useState<string>("all");
  const [txFilterType, setTxFilterType] = useState<string>("all");
  const [txSortField, setTxSortField] = useState<
    "date" | "merchant" | "card" | "type" | "category" | "amount"
  >("date");
  const [txSortDir, setTxSortDir] = useState<"asc" | "desc">("desc");

  function handleToggleTxSort(
    field: "date" | "merchant" | "card" | "type" | "category" | "amount"
  ) {
    if (txSortField === field) {
      setTxSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setTxSortField(field);
      setTxSortDir(field === "date" || field === "amount" ? "desc" : "asc");
    }
  }

  // Ensure importTargetCardId never points to a deleted/stale card ID
  // while preserving "" when the user explicitly selects "Checking / Debit / Cash"
  useEffect(() => {
    const validIds = new Set(state.creditCards.map((c) => c.id));
    if (importTargetCardId && !validIds.has(importTargetCardId)) {
      setImportTargetCardId(state.creditCards[0]?.id || "");
    }
  }, [state.creditCards, importTargetCardId]);

  // 1. Load initial state from localStorage, then reconcile with Supabase cloud sync
  // Never overwrite local transactions with an older cloud snapshot if a previous sync dropped
  useEffect(() => {
    let localParsed: PlannerState | null = null;
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && Array.isArray(parsed.creditCards)) {
          localParsed = parsed as PlannerState;
          setState(parsed);
        }
      }
    } catch {
      // ignore local storage parse errors
    }

    // Helper: if current selectedMonth has 0 transactions but state has transactions in other months,
    // automatically switch selectedMonth so imported October statements don't appear "missing" on refresh
    const autoSelectVisibleMonth = (txs: Transaction[]) => {
      if (!Array.isArray(txs) || txs.length === 0) return;
      const currentYM = new Date().toISOString().slice(0, 7);
      const hasCurrentMonth = txs.some((t) => t.date.startsWith(currentYM));
      if (!hasCurrentMonth) {
        const months = Array.from(
          new Set(
            txs
              .map((t) => t.date.slice(0, 7))
              .filter((m) => /^\d{4}-\d{2}$/.test(m))
          )
        ).sort();
        if (months.length === 1) {
          setSelectedMonth(months[0]);
        } else if (months.length > 1) {
          setSelectedMonth("all");
        }
      }
    };

    if (localParsed?.transactions?.length) {
      autoSelectVisibleMonth(localParsed.transactions);
    }

    // Check if Supabase cloud snapshot exists — NEVER silently overwrite local vault data
    fetch("/api/sync")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data?.cloudEnabled) {
          setSyncStatus("local");
          return;
        }

        const cloudState =
          data.state && Array.isArray(data.state.creditCards)
            ? (data.state as PlannerState)
            : null;
        const cloudUpdatedAt =
          typeof data.updatedAt === "string" ? data.updatedAt : null;

        // Case 1: Empty local browser — restore from Supabase cloud
        if (!localParsed) {
          if (cloudState) {
            skipNextAutoPushRef.current = true;
            setState(cloudState);
            autoSelectVisibleMonth(cloudState.transactions || []);
            try {
              localStorage.setItem(
                LOCAL_STORAGE_KEY,
                JSON.stringify(cloudState)
              );
            } catch {
              // ignore quota error
            }
            writeSyncMeta({
              lastSyncedCloudAt: cloudUpdatedAt,
              dirty: false,
            });
            setSyncStatus("synced");
          }
          return;
        }

        // Case 2: Cloud has no snapshot yet — keep local vault and let auto-sync upload it
        if (!cloudState) {
          skipNextAutoPushRef.current = false;
          writeSyncMeta({ lastSyncedCloudAt: null, dirty: true });
          setSyncStatus("local");
          return;
        }

        // Case 3: Local and cloud are already identical
        if (JSON.stringify(localParsed) === JSON.stringify(cloudState)) {
          skipNextAutoPushRef.current = true;
          writeSyncMeta({
            lastSyncedCloudAt: cloudUpdatedAt,
            dirty: false,
          });
          setSyncStatus("synced");
          return;
        }

        const meta = readSyncMeta();

        // Case 4: This browser had NO unsynced local edits AND cloud was updated on another device
        if (
          !meta.dirty &&
          meta.lastSyncedCloudAt &&
          cloudUpdatedAt &&
          cloudUpdatedAt > meta.lastSyncedCloudAt
        ) {
          skipNextAutoPushRef.current = true;
          try {
            localStorage.setItem(
              LOCAL_PRE_SYNC_BACKUP_KEY,
              JSON.stringify(localParsed)
            );
            localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(cloudState));
          } catch {
            // ignore quota error
          }
          setState(cloudState);
          autoSelectVisibleMonth(cloudState.transactions || []);
          writeSyncMeta({
            lastSyncedCloudAt: cloudUpdatedAt,
            dirty: false,
          });
          setSyncStatus("synced");
          return;
        }

        // Case 5: This browser has unsynced local edits and cloud has NOT changed since our last sync
        if (
          meta.dirty &&
          meta.lastSyncedCloudAt &&
          cloudUpdatedAt &&
          meta.lastSyncedCloudAt === cloudUpdatedAt
        ) {
          skipNextAutoPushRef.current = false;
          setSyncStatus("local");
          return;
        }

        // Case 6: Local vault differs from cloud (e.g. offline edits while Supabase was paused).
        // Keep local vault intact, pause auto-push, and let the user explicitly push Local -> Cloud.
        skipNextAutoPushRef.current = true;
        setPendingCloudConflict({ cloudState, cloudUpdatedAt });
        setSyncStatus("local");
      })
      .catch(() => {
        setSyncStatus("local");
      })
      .finally(() => {
        setHydrated(true);
      });
  }, []);

  // 2. Persist state to localStorage and debounced cloud sync
  useEffect(() => {
    if (!hydrated) return;

    if (skipNextAutoPushRef.current) {
      skipNextAutoPushRef.current = false;
      return;
    }

    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota error
    }

    const prevMeta = readSyncMeta();
    writeSyncMeta({
      lastSyncedCloudAt: prevMeta.lastSyncedCloudAt,
      dirty: true,
    });

    // Never auto-push while a cloud conflict banner is awaiting the user's choice
    if (pendingCloudConflict) {
      setSyncStatus("local");
      return;
    }

    const timer = setTimeout(() => {
      setSyncStatus("syncing");
      fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((res) => {
          const nowStr = new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
          setLastSavedAt(nowStr);
          if (res?.cloudEnabled && res?.saved) {
            writeSyncMeta({
              lastSyncedCloudAt:
                typeof res.updatedAt === "string"
                  ? res.updatedAt
                  : new Date().toISOString(),
              dirty: false,
            });
            setSyncStatus("synced");
          } else {
            setSyncStatus("local");
          }
        })
        .catch(() => {
          setSyncStatus("error");
        });
    }, 1000);

    return () => clearTimeout(timer);
  }, [state, hydrated, pendingCloudConflict]);

  // Manual Save & Cloud Sync trigger (always pushes current Local Vault -> Supabase Cloud)
  async function handleManualSave() {
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota error
    }

    setSyncStatus("syncing");
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state }),
      });
      const data = res.ok ? await res.json() : null;
      const nowStr = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setLastSavedAt(nowStr);
      if (data?.cloudEnabled && data?.saved) {
        writeSyncMeta({
          lastSyncedCloudAt:
            typeof data.updatedAt === "string"
              ? data.updatedAt
              : new Date().toISOString(),
          dirty: false,
        });
        skipNextAutoPushRef.current = true;
        setPendingCloudConflict(null);
        setSyncStatus("synced");
      } else {
        setSyncStatus("local");
      }
    } catch {
      setSyncStatus("error");
    }
  }

  function handleReplaceLocalWithCloud() {
    if (!pendingCloudConflict) return;
    const { cloudState, cloudUpdatedAt } = pendingCloudConflict;
    try {
      localStorage.setItem(LOCAL_PRE_SYNC_BACKUP_KEY, JSON.stringify(state));
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(cloudState));
    } catch {
      // ignore quota error
    }
    skipNextAutoPushRef.current = true;
    setState(cloudState);
    writeSyncMeta({
      lastSyncedCloudAt: cloudUpdatedAt,
      dirty: false,
    });
    setPendingCloudConflict(null);
    setSyncStatus("synced");
  }

  // 3. Multi-Card Debt Payoff Simulation
  const debtSim = useMemo(() => {
    return simulateDebtPayoff(
      state.creditCards,
      state.extraMonthlyDebtBudget,
      state.strategy,
      state.savingsGoals
    );
  }, [
    state.creditCards,
    state.extraMonthlyDebtBudget,
    state.strategy,
    state.savingsGoals,
  ]);

  // 4. Monthly Cashflow & Category Analytics
  const analytics = useMemo(() => {
    const categoryMap = new Map(state.categories.map((c) => [c.id, c]));
    let totalExpenses = 0;
    let fixedEssentials = 0;
    let flexibleSpend = 0;
    let interestChargesThisMonth = 0;
    let debtPaymentsLogged = 0;
    let loggedIncome = 0;

    const spendByCategory = new Map<string, number>();
    const spendByMerchant = new Map<
      string,
      { total: number; count: number; isRecurring: boolean }
    >();

    const monthTransactions =
      selectedMonth === "all"
        ? state.transactions
        : state.transactions.filter((tx) => tx.date.startsWith(selectedMonth));

    // Include set-once Automated Bank Bills automatically every month (so bank statements are never needed)
    for (const bill of state.automatedBankBills || []) {
      if (bill.monthlyAmount <= 0) continue;
      totalExpenses += bill.monthlyAmount;
      spendByCategory.set(
        bill.categoryId,
        (spendByCategory.get(bill.categoryId) || 0) + bill.monthlyAmount
      );
      const cat = categoryMap.get(bill.categoryId);
      if (cat?.bucket === "flexible_spend") {
        flexibleSpend += bill.monthlyAmount;
      } else {
        fixedEssentials += bill.monthlyAmount;
      }
      spendByMerchant.set(bill.name, {
        total: bill.monthlyAmount,
        count: 1,
        isRecurring: true,
      });
    }

    for (const tx of monthTransactions) {
      if (tx.txType === "income") {
        loggedIncome += tx.amount;
        continue;
      }
      if (tx.txType === "debt_payment") {
        debtPaymentsLogged += tx.amount;
        continue;
      }
      if (tx.txType === "interest_charge") {
        interestChargesThisMonth += tx.amount;
        continue;
      }
      if (tx.txType === "transfer") {
        continue;
      }

      // Standard expense
      totalExpenses += tx.amount;
      spendByCategory.set(
        tx.categoryId,
        (spendByCategory.get(tx.categoryId) || 0) + tx.amount
      );

      const cat = categoryMap.get(tx.categoryId);
      if (cat?.bucket === "essential_fixed") {
        fixedEssentials += tx.amount;
      } else {
        flexibleSpend += tx.amount;
      }

      const mEntry = spendByMerchant.get(tx.cleanMerchant) || {
        total: 0,
        count: 0,
        isRecurring: tx.isRecurring,
      };
      mEntry.total += tx.amount;
      mEntry.count += 1;
      mEntry.isRecurring = mEntry.isRecurring || tx.isRecurring;
      spendByMerchant.set(tx.cleanMerchant, mEntry);
    }

    // Find recurring expenses from previous months not yet logged in selectedMonth
    const currentMonthRecurringMerchants = new Set(
      monthTransactions
        .filter((t) => t.isRecurring)
        .map((t) => t.cleanMerchant.toUpperCase())
    );
    const missingRecurringMap = new Map<string, Transaction>();
    if (selectedMonth !== "all") {
      for (const tx of state.transactions) {
        if (
          tx.isRecurring &&
          tx.txType === "expense" &&
          !tx.date.startsWith(selectedMonth)
        ) {
          const key = tx.cleanMerchant.toUpperCase();
          if (
            !currentMonthRecurringMerchants.has(key) &&
            !missingRecurringMap.has(key)
          ) {
            missingRecurringMap.set(key, tx);
          }
        }
      }
    }
    const missingRecurringBills = Array.from(missingRecurringMap.values());
    const missingRecurringTotal = missingRecurringBills.reduce(
      (sum, t) => sum + t.amount,
      0
    );

    const incomeFromSources = (state.incomeSources || []).reduce(
      (sum, src) =>
        sum + src.amount * getMonthlyIncomeMultiplier(src.frequency),
      0
    );
    const basePlannedIncome =
      (state.incomeSources && state.incomeSources.length > 0
        ? incomeFromSources
        : state.monthlyTakeHomeIncome) || 0;
    const effectiveIncome = Math.max(basePlannedIncome, loggedIncome);
    const totalCommittedMinimums = debtSim.totalMinimumPayments;
    const availableSurplus =
      effectiveIncome -
      fixedEssentials -
      flexibleSpend -
      totalCommittedMinimums;

    const plannedFixedBudget = state.categories
      .filter((c) => c.bucket === "essential_fixed")
      .reduce((sum, c) => sum + (c.monthlySoftTarget || 0), 0);
    const plannedFlexibleBudget = state.categories
      .filter((c) => c.bucket === "flexible_spend")
      .reduce((sum, c) => sum + (c.monthlySoftTarget || 0), 0);
    const totalPlannedCategoryBudget =
      plannedFixedBudget + plannedFlexibleBudget;
    const plannedSurplusAfterBudget =
      effectiveIncome - totalPlannedCategoryBudget - totalCommittedMinimums;

    // Day-of-month pacing (% of month elapsed)
    const now = new Date();
    const daysInMonth = new Date(
      now.getFullYear(),
      now.getMonth() + 1,
      0
    ).getDate();
    const monthElapsedPct = Math.min(
      100,
      Math.max(5, Math.round((now.getDate() / daysInMonth) * 100))
    );

    const categoryBreakdowns = state.categories
      .filter((c) => c.bucket === "essential_fixed" || c.bucket === "flexible_spend")
      .map((cat) => {
        const spent = spendByCategory.get(cat.id) || 0;
        const pctUsed =
          cat.monthlySoftTarget > 0
            ? Math.round((spent / cat.monthlySoftTarget) * 100)
            : 0;
        return {
          ...cat,
          spent,
          pctUsed,
          isPacingHot: pctUsed > monthElapsedPct + 15,
        };
      })
      .sort((a, b) => b.spent - a.spent);

    const topMerchants = Array.from(spendByMerchant.entries())
      .map(([merchant, info]) => ({ merchant, ...info }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 8);

    return {
      effectiveIncome,
      loggedIncome,
      incomeFromSources,
      totalExpenses,
      fixedEssentials,
      flexibleSpend,
      interestChargesThisMonth,
      debtPaymentsLogged,
      availableSurplus,
      plannedFixedBudget,
      plannedFlexibleBudget,
      totalPlannedCategoryBudget,
      plannedSurplusAfterBudget,
      missingRecurringBills,
      missingRecurringTotal,
      monthElapsedPct,
      categoryBreakdowns,
      topMerchants,
    };
  }, [state, debtSim.totalMinimumPayments, selectedMonth]);

  // Quick-Add Transaction handler
  function handleQuickAddSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amount = parseFloat(qaAmount);
    if (!Number.isFinite(amount) || amount <= 0) return;

    const sanitized = sanitizeMerchantText(qaMerchant || "Manual Entry");
    const matched = matchMerchantLocally(
      sanitized,
      qaType,
      state.merchantRules
    );
    const cleanName = qaMerchant.trim() || matched.cleanMerchant;
    const dedupHash = computeDedupHash(
      qaDate,
      amount,
      sanitized,
      state.transactions.length
    );

    const newTx: Transaction = {
      id: `tx-${Date.now()}`,
      date: qaDate,
      amount,
      txType: qaType,
      cleanMerchant: cleanName,
      rawDescription: sanitized.toUpperCase(),
      categoryId:
        qaType === "debt_payment" || qaType === "interest_charge"
          ? "cat-debt-payment"
          : qaType === "income"
            ? "cat-income"
            : qaCategoryId,
      creditCardId: qaCardId || undefined,
      dedupHash,
      isRecurring: qaRecurring,
      source: "manual",
    };

    setState((prev) => {
      // Automatically adjust credit card balance if card is linked
      const updatedCards = prev.creditCards.map((card) => {
        if (card.id !== qaCardId) return card;
        if (qaType === "debt_payment") {
          return {
            ...card,
            currentBalance: Math.max(0, card.currentBalance - amount),
          };
        }
        if (qaType === "expense" || qaType === "interest_charge") {
          return {
            ...card,
            currentBalance: card.currentBalance + amount,
          };
        }
        return card;
      });

      const updatedRules = [...prev.merchantRules];
      if (qaSaveRule && qaType === "expense" && cleanName.length >= 3) {
        const pattern = cleanName.toUpperCase();
        if (
          !updatedRules.some((r) => r.matchPattern.toUpperCase() === pattern)
        ) {
          updatedRules.push({
            id: `rule-${Date.now()}`,
            matchPattern: pattern,
            cleanMerchant: cleanName,
            categoryId: qaCategoryId,
            isRecurring: qaRecurring,
          });
        }
      }

      return {
        ...prev,
        creditCards: updatedCards,
        merchantRules: updatedRules,
        transactions: [newTx, ...prev.transactions],
      };
    });

    const txMonth = qaDate.slice(0, 7);
    if (
      selectedMonth !== "all" &&
      /^\d{4}-\d{2}$/.test(txMonth) &&
      txMonth !== selectedMonth
    ) {
      setSelectedMonth(txMonth);
    }

    setQaAmount("");
    setQaMerchant("");
    setShowInlineQaCat(false);
    setInlineQaCatName("");
    setInlineQaCatTarget("");
    setInlineQaCatError(null);
    quickAddDialogRef.current?.close();
  }

  // Add new credit card handler
  function handleAddCardSubmit(e: React.FormEvent) {
    e.preventDefault();
    const balance = parseFloat(newCardBalance);
    const apr = parseFloat(newCardApr);
    const minPay = parseFloat(newCardMin);
    const limit = parseFloat(newCardLimit);

    if (!newCardName.trim() || !Number.isFinite(balance)) return;

    const card: CreditCardDebt = {
      id: `card-${Date.now()}`,
      name: newCardName.trim(),
      currentBalance: Math.max(0, balance),
      apr: Number.isFinite(apr) ? apr : 24.99,
      minimumPayment: Number.isFinite(minPay)
        ? minPay
        : Math.max(25, Math.round(balance * 0.03)),
      creditLimit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
    };

    setState((prev) => ({
      ...prev,
      creditCards: [...prev.creditCards, card],
    }));
    setImportTargetCardId(card.id);

    setNewCardName("");
    setNewCardBalance("");
    setNewCardApr("");
    setNewCardMin("");
    setNewCardLimit("");
    cardDialogRef.current?.close();
  }

  // Add new income source / paycheck handler
  function handleAddIncomeSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amount = parseFloat(newIncomeAmount);
    if (!newIncomeName.trim() || !Number.isFinite(amount) || amount <= 0) {
      return;
    }

    const src: IncomeSource = {
      id: `inc-${Date.now()}`,
      name: newIncomeName.trim(),
      amount: Math.max(0, amount),
      frequency: newIncomeFreq,
    };

    setState((prev) => {
      const nextSources = [...(prev.incomeSources || []), src];
      const nextMonthly = Math.round(
        nextSources.reduce(
          (sum, item) =>
            sum + item.amount * getMonthlyIncomeMultiplier(item.frequency),
          0
        )
      );
      return {
        ...prev,
        incomeSources: nextSources,
        monthlyTakeHomeIncome: nextMonthly,
      };
    });

    setNewIncomeName("");
    setNewIncomeAmount("");
    incomeDialogRef.current?.close();
  }

  function handleRemoveIncomeSource(id: string) {
    setState((prev) => {
      const nextSources = (prev.incomeSources || []).filter(
        (item) => item.id !== id
      );
      const nextMonthly = Math.round(
        nextSources.reduce(
          (sum, item) =>
            sum + item.amount * getMonthlyIncomeMultiplier(item.frequency),
          0
        )
      );
      return {
        ...prev,
        incomeSources: nextSources,
        monthlyTakeHomeIncome:
          nextSources.length > 0 ? nextMonthly : prev.monthlyTakeHomeIncome,
      };
    });
  }

  function handleAddBankBillSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amount = parseFloat(newBillAmount);
    if (!newBillName.trim() || !Number.isFinite(amount) || amount <= 0) {
      return;
    }

    const bill: AutomatedBankBill = {
      id: `bill-${Date.now()}`,
      name: newBillName.trim(),
      monthlyAmount: Math.max(0, amount),
      categoryId: newBillCategoryId,
    };

    setState((prev) => ({
      ...prev,
      automatedBankBills: [...(prev.automatedBankBills || []), bill],
    }));

    setNewBillName("");
    setNewBillAmount("");
    setShowInlineBillCat(false);
    setInlineBillCatName("");
    setInlineBillCatTarget("");
    setInlineBillCatError(null);
    bankBillDialogRef.current?.close();
  }

  function handleRemoveBankBill(id: string) {
    setState((prev) => ({
      ...prev,
      automatedBankBills: (prev.automatedBankBills || []).filter(
        (b) => b.id !== id
      ),
    }));
  }

  function handleUpdateBankBillCategory(billId: string, categoryId: string) {
    if (categoryId === CREATE_NEW_CATEGORY_OPTION) {
      openCategoryModal({
        defaultBucket: "essential_fixed",
        target: { type: "bill", billId },
      });
      return;
    }
    setState((prev) => ({
      ...prev,
      automatedBankBills: (prev.automatedBankBills || []).map((b) =>
        b.id === billId ? { ...b, categoryId } : b
      ),
    }));
  }

  function buildValidatedCategory(
    name: string,
    bucket: "essential_fixed" | "flexible_spend",
    rawTarget: string,
    color: string
  ): { category: Category; error?: undefined } | { category?: undefined; error: string } {
    const trimmed = name.trim();
    if (!trimmed) {
      return { error: "Please enter a category name." };
    }
    const exists = state.categories.some(
      (c) => c.name.trim().toLowerCase() === trimmed.toLowerCase()
    );
    if (exists) {
      return { error: `A category named "${trimmed}" already exists.` };
    }
    const parsedTarget = rawTarget.trim() === "" ? 0 : parseFloat(rawTarget);
    const monthlySoftTarget =
      Number.isFinite(parsedTarget) && parsedTarget >= 0
        ? Math.round(parsedTarget)
        : 0;
    const slug = trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24);
    return {
      category: {
        id: `cat-${slug || "custom"}-${Date.now().toString(36)}`,
        name: trimmed,
        bucket,
        monthlySoftTarget,
        color: color || pickNextCategoryColor(state.categories),
      },
    };
  }

  function openCategoryModal(options?: {
    defaultBucket?: "essential_fixed" | "flexible_spend";
    target?: PendingCategoryTarget;
  }) {
    setNewCatName("");
    setNewCatTarget("");
    setNewCatBucket(options?.defaultBucket || "flexible_spend");
    setNewCatColor(pickNextCategoryColor(state.categories));
    setCategoryError(null);
    setCategorySuccessMsg(null);
    setPendingCategoryTarget(options?.target || { type: "none" });
    categoryDialogRef.current?.showModal();
  }

  function handleAddCategorySubmit(e: React.FormEvent) {
    e.preventDefault();
    const res = buildValidatedCategory(
      newCatName,
      newCatBucket,
      newCatTarget,
      newCatColor
    );
    if (res.error || !res.category) {
      setCategoryError(res.error || "Invalid category.");
      return;
    }

    const created = res.category;
    const target = pendingCategoryTarget;

    setState((prev) => {
      const nextCategories = insertCategoryOrdered(prev.categories, created);

      if (target.type === "transaction") {
        const targetTx = prev.transactions.find((t) => t.id === target.txId);
        return {
          ...prev,
          categories: nextCategories,
          transactions: prev.transactions.map((item) =>
            item.id === target.txId
              ? { ...item, categoryId: created.id }
              : item
          ),
          merchantRules: targetTx
            ? [
                {
                  id: `rule-${Date.now()}`,
                  matchPattern: targetTx.cleanMerchant.toUpperCase(),
                  cleanMerchant: targetTx.cleanMerchant,
                  categoryId: created.id,
                  isRecurring: targetTx.isRecurring,
                },
                ...prev.merchantRules.filter(
                  (r) =>
                    r.matchPattern.toUpperCase() !==
                    targetTx.cleanMerchant.toUpperCase()
                ),
              ]
            : prev.merchantRules,
        };
      }

      if (target.type === "bill") {
        return {
          ...prev,
          categories: nextCategories,
          automatedBankBills: (prev.automatedBankBills || []).map((b) =>
            b.id === target.billId ? { ...b, categoryId: created.id } : b
          ),
        };
      }

      return {
        ...prev,
        categories: nextCategories,
      };
    });

    if (target.type === "staged") {
      setStagedRows((prev) =>
        prev.map((row, idx) =>
          idx === target.rowIndex ? { ...row, categoryId: created.id } : row
        )
      );
    }

    setNewCatName("");
    setNewCatTarget("");
    setCategoryError(null);
    setNewCatColor(pickNextCategoryColor([...state.categories, created]));

    if (target.type !== "none") {
      setPendingCategoryTarget({ type: "none" });
      categoryDialogRef.current?.close();
    } else {
      setCategorySuccessMsg(`Added "${created.name}"`);
    }
  }

  function handleInlineBillCategoryCreate() {
    const res = buildValidatedCategory(
      inlineBillCatName,
      inlineBillCatBucket,
      inlineBillCatTarget,
      inlineBillCatColor
    );
    if (res.error || !res.category) {
      setInlineBillCatError(res.error || "Invalid category.");
      return;
    }
    const created = res.category;
    setState((prev) => ({
      ...prev,
      categories: insertCategoryOrdered(prev.categories, created),
    }));
    setNewBillCategoryId(created.id);
    setInlineBillCatName("");
    setInlineBillCatTarget("");
    setInlineBillCatError(null);
    setShowInlineBillCat(false);
  }

  function handleInlineQaCategoryCreate() {
    const res = buildValidatedCategory(
      inlineQaCatName,
      inlineQaCatBucket,
      inlineQaCatTarget,
      inlineQaCatColor
    );
    if (res.error || !res.category) {
      setInlineQaCatError(res.error || "Invalid category.");
      return;
    }
    const created = res.category;
    setState((prev) => ({
      ...prev,
      categories: insertCategoryOrdered(prev.categories, created),
    }));
    setQaCategoryId(created.id);
    setInlineQaCatName("");
    setInlineQaCatTarget("");
    setInlineQaCatError(null);
    setShowInlineQaCat(false);
  }

  function handleToggleCategoryBucket(categoryId: string) {
    setState((prev) => ({
      ...prev,
      categories: prev.categories.map((cat) => {
        if (cat.id !== categoryId || SYSTEM_CATEGORY_IDS.has(cat.id)) {
          return cat;
        }
        const nextBucket: CategoryBucket =
          cat.bucket === "essential_fixed"
            ? "flexible_spend"
            : "essential_fixed";
        return { ...cat, bucket: nextBucket };
      }),
    }));
  }

  function handleDeleteCategory(categoryId: string) {
    if (SYSTEM_CATEGORY_IDS.has(categoryId)) return;
    const remainingExpenseCats = state.categories.filter(
      (c) =>
        c.id !== categoryId &&
        (c.bucket === "essential_fixed" || c.bucket === "flexible_spend")
    );
    if (remainingExpenseCats.length === 0) {
      setCategoryError("Keep at least one spending category.");
      return;
    }

    const deletingCat = state.categories.find((c) => c.id === categoryId);
    const preferredFallbackId =
      deletingCat?.bucket === "essential_fixed"
        ? "cat-housing"
        : "cat-shopping";
    const fallbackCat =
      remainingExpenseCats.find((c) => c.id === preferredFallbackId) ||
      remainingExpenseCats.find((c) => c.bucket === deletingCat?.bucket) ||
      remainingExpenseCats[0];

    setState((prev) => ({
      ...prev,
      categories: prev.categories.filter((c) => c.id !== categoryId),
      transactions: prev.transactions.map((tx) =>
        tx.categoryId === categoryId
          ? { ...tx, categoryId: fallbackCat.id }
          : tx
      ),
      automatedBankBills: (prev.automatedBankBills || []).map((bill) =>
        bill.categoryId === categoryId
          ? { ...bill, categoryId: fallbackCat.id }
          : bill
      ),
      merchantRules: prev.merchantRules.map((rule) =>
        rule.categoryId === categoryId
          ? { ...rule, categoryId: fallbackCat.id }
          : rule
      ),
    }));

    setStagedRows((prev) =>
      prev.map((row) =>
        row.categoryId === categoryId
          ? { ...row, categoryId: fallbackCat.id }
          : row
      )
    );

    if (qaCategoryId === categoryId) setQaCategoryId(fallbackCat.id);
    if (newBillCategoryId === categoryId) setNewBillCategoryId(fallbackCat.id);
    setCategoryError(null);
    setCategorySuccessMsg(null);
  }

  // File upload handler (CSV / OFX locally, or Screenshot / PDF via Gemini Multimodal)
  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setImportLoading(true);
    setImportStatusMsg(null);

    const existingHashes = new Set(state.transactions.map((t) => t.dedupHash));
    const isCardStatement = Boolean(importTargetCardId);

    try {
      const lowerName = file.name.toLowerCase();

      // Auto-detect target Credit Card from filename only if user hasn't explicitly chosen Checking/Debit ("")
      // and the filename doesn't indicate a checking/debit account
      const looksLikeDebitFile =
        lowerName.includes("debit") ||
        lowerName.includes("chequing") ||
        lowerName.includes("checking");
      if (importTargetCardId !== "" && !looksLikeDebitFile) {
        const matchedCard = state.creditCards.find((card) => {
          const words = card.name
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((w) => w.length >= 3);
          return words.some((w) => lowerName.includes(w));
        });
        if (matchedCard) {
          setImportTargetCardId(matchedCard.id);
        }
      }

      const isCsvOrOfx =
        lowerName.endsWith(".csv") ||
        lowerName.endsWith(".ofx") ||
        lowerName.endsWith(".qfx") ||
        file.type === "text/csv";
      const isPdf =
        lowerName.endsWith(".pdf") || file.type === "application/pdf";
      const isImage =
        file.type.startsWith("image/") ||
        lowerName.endsWith(".png") ||
        lowerName.endsWith(".jpg") ||
        lowerName.endsWith(".jpeg") ||
        lowerName.endsWith(".webp") ||
        lowerName.endsWith(".heic");

      if (isCsvOrOfx) {
        const text = await file.text();
        const rows = parseStatementFileContent(text, {
          isCreditCardStatement: isCardStatement,
          rules: state.merchantRules,
          existingDedupHashes: existingHashes,
        }).sort((a, b) => b.date.localeCompare(a.date));
        setStagedRows(rows);
        const dupCount = rows.filter((r) => r.isDuplicate).length;
        setImportStatusMsg(
          `Parsed ${rows.length} row(s) locally (0 tokens used). ${dupCount} duplicate(s) automatically flagged.`
        );
      } else if (isPdf || isImage) {
        if (isPdf && file.size > 3.3 * 1024 * 1024) {
          throw new Error(
            `This PDF is ${(file.size / (1024 * 1024)).toFixed(1)} MB, which exceeds Vercel's 4.5 MB serverless upload limit once encoded. Please download the CSV/OFX from your bank or upload screenshots of the transactions page.`
          );
        }

        setImportStatusMsg(
          `Extracting transactions from ${file.name} via Gemini 4 Hydrogen (usually takes 5–20 seconds)...`
        );

        let base64Data: string;
        let normalizedMimeType: string;

        if (isPdf) {
          base64Data = await fileToBase64(file);
          normalizedMimeType = "application/pdf";
        } else {
          const compressed = await compressImageFileToBase64(file);
          base64Data = compressed.base64Data;
          normalizedMimeType = compressed.mimeType;
        }

        const data = await safeFetchJson<{
          modelUsed?: string;
          transactions?: Array<{
            date: string;
            clean_merchant: string;
            amount: number;
            tx_type: TransactionType;
            category_id: string;
            is_recurring: boolean;
          }>;
        }>("/api/gemini", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "extract_statement_media",
            base64Data,
            mimeType: normalizedMimeType,
            fileName: file.name,
            categories: state.categories.map((c) => ({
              id: c.id,
              name: c.name,
            })),
          }),
        });

        const validCatIds = new Set(state.categories.map((c) => c.id));
        const extracted: ParsedStatementRow[] = (
          data.transactions || []
        ).map((item, idx) => {
          const sanitized = sanitizeMerchantText(item.clean_merchant || "");
          const normDate = normalizeDate(String(item.date || ""));
          const amt = Math.abs(Number(item.amount) || 0);
          const txType: TransactionType =
            item.tx_type === "income" ||
            item.tx_type === "debt_payment" ||
            item.tx_type === "interest_charge" ||
            item.tx_type === "expense"
              ? item.tx_type
              : "expense";
          const localMatch = matchMerchantLocally(
            sanitized,
            txType,
            state.merchantRules
          );
          const resolvedCategoryId = localMatch.matchedByRule
            ? localMatch.categoryId
            : validCatIds.has(item.category_id)
            ? item.category_id
            : "cat-shopping";
          const resolvedMerchant = localMatch.matchedByRule
            ? localMatch.cleanMerchant
            : sanitized;
          const dedupHash = computeDedupHash(
            normDate,
            amt,
            resolvedMerchant,
            idx
          );

          return {
            date: normDate,
            amount: amt,
            txType,
            rawDescription: sanitized,
            cleanMerchant: resolvedMerchant,
            categoryId: resolvedCategoryId,
            isRecurring: localMatch.matchedByRule
              ? localMatch.isRecurring
              : Boolean(item.is_recurring),
            matchedByRule: true,
            dedupHash,
            isDuplicate: existingHashes.has(dedupHash),
          };
        });

        extracted.sort((a, b) => b.date.localeCompare(a.date));
        setStagedRows(extracted);
        const modelLabel =
          data.modelUsed === "gemini-3.5-flash-lite"
            ? "Gemini 3.5 Flash-Lite"
            : data.modelUsed === "gemini-3.8-flash"
              ? "Gemini 3.8 Flash"
              : "Gemini 4 Hydrogen";
        setImportStatusMsg(
          `Extracted ${extracted.length} transaction(s) from ${file.name} via ${modelLabel} (store: false). Review below and click Confirm & Import.`
        );
      } else {
        setImportStatusMsg(
          "Unsupported file format. Upload a CSV, OFX/QFX, PDF, or Screenshot (PNG/JPG/WEBP)."
        );
      }
    } catch (err: unknown) {
      setImportStatusMsg(
        err instanceof Error ? err.message : "Error processing file."
      );
    } finally {
      setImportLoading(false);
      e.target.value = "";
    }
  }

  // Batch categorize unknown merchants in staged import using gemini-3.5-flash-lite
  async function handleBatchCategorizeUnknowns() {
    const unknowns = stagedRows.filter(
      (r) => !r.matchedByRule && !r.isDuplicate && r.txType === "expense"
    );
    if (unknowns.length === 0) return;

    setImportLoading(true);
    setImportStatusMsg("Categorizing unknown merchants with Gemini 3.5 Flash-Lite...");

    try {
      const data = await safeFetchJson<{
        mappings?: Array<{
          raw_description: string;
          clean_merchant: string;
          match_pattern: string;
          category_id: string;
          is_recurring: boolean;
        }>;
      }>("/api/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "categorize_merchants",
          merchants: unknowns.map((u) => u.rawDescription),
          categories: state.categories
            .filter(
              (c) =>
                c.bucket === "essential_fixed" || c.bucket === "flexible_spend"
            )
            .map((c) => ({ id: c.id, name: c.name })),
        }),
      });

      const mappings = data.mappings || [];

      const mapByRaw = new Map(
        mappings.map((m) => [m.raw_description.toUpperCase(), m])
      );

      setStagedRows((prev) =>
        prev.map((row) => {
          const hit = mapByRaw.get(row.rawDescription.toUpperCase());
          if (!hit) return row;
          return {
            ...row,
            cleanMerchant: hit.clean_merchant || row.cleanMerchant,
            categoryId: hit.category_id || row.categoryId,
            isRecurring: Boolean(hit.is_recurring),
            matchedByRule: true,
          };
        })
      );

      // Save newly learned merchant rules locally so future imports use 0 API tokens
      const newRules: MerchantRule[] = mappings.map((m, i) => ({
        id: `rule-ai-${Date.now()}-${i}`,
        matchPattern: (m.match_pattern || m.clean_merchant).toUpperCase(),
        cleanMerchant: m.clean_merchant,
        categoryId: m.category_id,
        isRecurring: Boolean(m.is_recurring),
      }));

      setState((prev) => ({
        ...prev,
        merchantRules: [...prev.merchantRules, ...newRules],
      }));

      setImportStatusMsg(
        `Categorized ${mappings.length} merchant(s) and saved rules to your local cache!`
      );
    } catch (err: unknown) {
      setImportStatusMsg(
        err instanceof Error ? err.message : "Gemini batch categorization failed."
      );
    } finally {
      setImportLoading(false);
    }
  }

  // Commit staged rows into state
  function handleCommitStagedImport() {
    const nonDuplicates = stagedRows.filter((r) => !r.isDuplicate);
    if (nonDuplicates.length === 0) {
      setStagedRows([]);
      return;
    }

    const newTxs: Transaction[] = nonDuplicates.map((r, i) => ({
      id: `tx-imp-${Date.now()}-${i}`,
      date: normalizeDate(r.date),
      amount: r.amount,
      txType: r.txType,
      cleanMerchant: r.cleanMerchant,
      rawDescription: r.rawDescription,
      categoryId: r.categoryId,
      creditCardId: importTargetCardId || undefined,
      dedupHash: r.dedupHash,
      isRecurring: r.isRecurring,
      source: "csv",
    }));

    const incomingHashes = new Set(newTxs.map((t) => t.dedupHash));

    setState((prev) => {
      const nextState: PlannerState = {
        ...prev,
        transactions: [
          ...newTxs,
          ...prev.transactions.filter((t) => !incomingHashes.has(t.dedupHash)),
        ],
      };

      // Save immediately to localStorage and push to Supabase Cloud right away (no debounce delay)
      try {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(nextState));
      } catch {
        // ignore quota error
      }
      const prevMeta = readSyncMeta();
      writeSyncMeta({
        lastSyncedCloudAt: prevMeta.lastSyncedCloudAt,
        dirty: true,
      });
      setSyncStatus("syncing");
      fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: nextState }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((res) => {
          const nowStr = new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
          setLastSavedAt(nowStr);
          if (res?.cloudEnabled && res?.saved) {
            writeSyncMeta({
              lastSyncedCloudAt:
                typeof res.updatedAt === "string"
                  ? res.updatedAt
                  : new Date().toISOString(),
              dirty: false,
            });
            setPendingCloudConflict(null);
            setSyncStatus("synced");
          } else {
            setSyncStatus("local");
          }
        })
        .catch(() => {
          setSyncStatus("error");
        });

      return nextState;
    });

    // Automatically focus the month selector on the imported statement's month
    // (or "all" if the statement spans two billing months) so imported data is immediately visible
    const importedMonths = Array.from(
      new Set(
        newTxs
          .map((t) => t.date.slice(0, 7))
          .filter((m) => /^\d{4}-\d{2}$/.test(m))
      )
    );
    if (importedMonths.length === 1) {
      setSelectedMonth(importedMonths[0]);
    } else if (importedMonths.length > 1) {
      setSelectedMonth("all");
    }

    setStagedRows([]);
    setImportStatusMsg(
      `Imported ${newTxs.length} new transaction(s)${
        importedMonths.length > 0 ? ` (${importedMonths.join(", ")})` : ""
      }.`
    );
  }

  // Generate AI Debt & Money Leak Insights (gemini-3.8-flash, store: false)
  async function handleGenerateAiCoachInsights() {
    setAiLoading(true);
    setAiError(null);

    try {
      const summaryPayload = {
        currency: state.currency,
        monthlyTakeHomeIncome: analytics.effectiveIncome,
        currentExtraMonthlyDebtBudget: state.extraMonthlyDebtBudget,
        payoffStrategy: state.strategy,
        projectedMonthsToDebtFree: debtSim.monthsToPayoff,
        monthlyPureInterestCost: debtSim.monthlyInterestBurn,
        creditCards: state.creditCards.map((c) => ({
          label: c.name,
          balance: c.currentBalance,
          apr: c.apr,
          minimumPayment: c.minimumPayment,
        })),
        categorySpending: analytics.categoryBreakdowns.map((c) => ({
          category: c.name,
          bucket: c.bucket,
          spentThisMonth: c.spent,
          monthlySoftTarget: c.monthlySoftTarget,
        })),
        topMerchants: analytics.topMerchants,
      };

      const data = await safeFetchJson<{ report: AiCoachReport }>("/api/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "generate_debt_insights",
          summaryPayload,
        }),
      });

      const report: AiCoachReport = data.report;
      setState((prev) => ({
        ...prev,
        latestAiReport: report,
      }));
    } catch (err: unknown) {
      setAiError(
        err instanceof Error ? err.message : "Failed to generate insights."
      );
    } finally {
      setAiLoading(false);
    }
  }

  // Ask custom questions to Gemini tailored to the user's financial context
  async function handleAskFinancialCoach(presetQuestion?: string) {
    const q = (presetQuestion ?? coachQuestion).trim();
    if (!q || coachAskLoading) return;

    if (!presetQuestion) {
      setCoachQuestion("");
    }
    const nextHistory = [
      ...coachChatHistory,
      { role: "user" as const, text: q },
    ];
    setCoachChatHistory(nextHistory);
    setCoachAskLoading(true);
    setAiError(null);

    try {
      const cardNameById = new Map(
        state.creditCards.map((c) => [c.id, c.name])
      );
      const catNameById = new Map(state.categories.map((c) => [c.id, c.name]));

      const contextPayload = {
        selectedMonth,
        currency: state.currency,
        monthlyTakeHomeIncome: analytics.effectiveIncome,
        automatedBankBills: (state.automatedBankBills || []).map((b) => ({
          name: b.name,
          monthlyAmount: b.monthlyAmount,
        })),
        availableMonthlySurplus: analytics.availableSurplus,
        currentExtraMonthlyDebtBudget: state.extraMonthlyDebtBudget,
        payoffStrategy: state.strategy,
        projectedMonthsToDebtFree: debtSim.monthsToPayoff,
        monthlyPureInterestCost: debtSim.monthlyInterestBurn,
        creditCards: state.creditCards.map((c) => ({
          label: c.name,
          balance: c.currentBalance,
          apr: c.apr,
          minimumPayment: c.minimumPayment,
        })),
        categorySpending: analytics.categoryBreakdowns.map((c) => ({
          category: c.name,
          bucket: c.bucket,
          spentThisMonth: c.spent,
          monthlySoftTarget: c.monthlySoftTarget,
        })),
        topMerchants: analytics.topMerchants,
        recentTransactionsSample: filteredTransactions.slice(0, 40).map((t) => ({
          date: t.date,
          merchant: t.cleanMerchant,
          amount: t.amount,
          type: t.txType,
          category: catNameById.get(t.categoryId) || t.categoryId,
          card: (t.creditCardId && cardNameById.get(t.creditCardId)) || "Checking/Debit",
        })),
      };

      const data = await safeFetchJson<{ answer: string }>("/api/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ask_financial_coach",
          question: q,
          contextPayload,
          history: coachChatHistory.slice(-6),
        }),
      });

      setCoachChatHistory((prev) => [
        ...prev,
        {
          role: "coach",
          text:
            data.answer ||
            "Focus your extra monthly cashflow on your highest-APR credit card first.",
        },
      ]);
    } catch (err: unknown) {
      setAiError(
        err instanceof Error ? err.message : "Could not reach AI Coach."
      );
    } finally {
      setCoachAskLoading(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  function handleClearDemoData() {
    setState((prev) => {
      const resetState: PlannerState = {
        ...prev,
        monthlyTakeHomeIncome: 0,
        incomeSources: [],
        automatedBankBills: [],
        extraMonthlyDebtBudget: 0,
        creditCards: [],
        savingsGoals: prev.savingsGoals.map((g) => ({
          ...g,
          currentAmount: 0,
        })),
        transactions: [],
        latestAiReport: undefined,
      };
      try {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(resetState));
      } catch {
        // ignore quota error
      }
      const prevResetMeta = readSyncMeta();
      writeSyncMeta({
        lastSyncedCloudAt: prevResetMeta.lastSyncedCloudAt,
        dirty: true,
      });
      fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: resetState }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((res) => {
          if (res?.cloudEnabled && res?.saved) {
            writeSyncMeta({
              lastSyncedCloudAt:
                typeof res.updatedAt === "string"
                  ? res.updatedAt
                  : new Date().toISOString(),
              dirty: false,
            });
            setPendingCloudConflict(null);
          }
        })
        .catch(() => {});
      return resetState;
    });
    setConfirmingReset(false);
    settingsDialogRef.current?.close();
  }

  function handleCarryOverRecurringToMonth() {
    if (
      selectedMonth === "all" ||
      analytics.missingRecurringBills.length === 0
    ) {
      return;
    }

    const [yearStr, monthStr] = selectedMonth.split("-");
    const year = Number(yearStr);
    const month = Number(monthStr);
    const maxDaysInTargetMonth = new Date(year, month, 0).getDate();

    const carriedOver: Transaction[] = analytics.missingRecurringBills.map(
      (template, idx) => {
        const origDay = Number(template.date.slice(8, 10)) || 1;
        const safeDay = String(
          Math.min(Math.max(1, origDay), maxDaysInTargetMonth)
        ).padStart(2, "0");
        const newDate = `${selectedMonth}-${safeDay}`;
        const dedupHash = computeDedupHash(
          newDate,
          template.amount,
          template.rawDescription || template.cleanMerchant,
          idx
        );
        return {
          ...template,
          id: `tx-rec-${Date.now()}-${idx}`,
          date: newDate,
          dedupHash,
          source: "manual",
        };
      }
    );

    setState((prev) => ({
      ...prev,
      transactions: [...carriedOver, ...prev.transactions],
    }));
  }

  const filteredTransactions = useMemo(() => {
    const validCardIds = new Set(state.creditCards.map((c) => c.id));
    const cardNameMap = new Map(state.creditCards.map((c) => [c.id, c.name]));
    const catNameMap = new Map(state.categories.map((c) => [c.id, c.name]));

    const filtered = state.transactions.filter((t) => {
      if (selectedMonth !== "all" && !t.date.startsWith(selectedMonth)) {
        return false;
      }
      if (txFilterCard === "unassigned") {
        if (t.creditCardId && validCardIds.has(t.creditCardId)) {
          return false;
        }
      } else if (txFilterCard !== "all" && t.creditCardId !== txFilterCard) {
        return false;
      }
      if (txFilterType !== "all" && t.txType !== txFilterType) {
        return false;
      }
      return true;
    });

    const dirMultiplier = txSortDir === "asc" ? 1 : -1;

    return [...filtered].sort((a, b) => {
      let cmp = 0;
      switch (txSortField) {
        case "date":
          cmp = a.date.localeCompare(b.date);
          break;
        case "merchant":
          cmp = a.cleanMerchant.localeCompare(b.cleanMerchant);
          break;
        case "card": {
          const cardA =
            (a.creditCardId && cardNameMap.get(a.creditCardId)) ||
            "Checking / Debit";
          const cardB =
            (b.creditCardId && cardNameMap.get(b.creditCardId)) ||
            "Checking / Debit";
          cmp = cardA.localeCompare(cardB);
          break;
        }
        case "type":
          cmp = a.txType.localeCompare(b.txType);
          break;
        case "category": {
          const catA = catNameMap.get(a.categoryId) || a.categoryId;
          const catB = catNameMap.get(b.categoryId) || b.categoryId;
          cmp = catA.localeCompare(catB);
          break;
        }
        case "amount":
          cmp = a.amount - b.amount;
          break;
      }
      if (cmp !== 0) return cmp * dirMultiplier;
      // Tiebreaker: always newest date first
      return b.date.localeCompare(a.date);
    });
  }, [
    state.transactions,
    state.creditCards,
    state.categories,
    selectedMonth,
    txFilterCard,
    txFilterType,
    txSortField,
    txSortDir,
  ]);

  return (
    <div className="min-h-screen pb-24 md:pb-12 overflow-x-hidden">
      {/* Top Navigation & Security Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#090d16]/90 backdrop-blur-md">
        <div className="mx-auto max-w-7xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 font-bold">
              $
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold tracking-tight text-white">
                  PulseBudget
                </h1>
                <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                  Debt &amp; Savings Accelerator
                </span>
              </div>
              <p className="text-xs text-slate-400 hidden sm:block">
                Zero-PII Local Sanitizer • Free-Tier Gemini 4 • Desktop &amp;
                Mobile PWA
              </p>
            </div>
          </div>

          {/* Desktop Navigation Tabs */}
          <nav className="hidden md:flex items-center gap-1 rounded-xl bg-slate-900 border border-slate-800 p-1">
            <button
              type="button"
              onClick={() => setActiveTab("debt")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                activeTab === "debt"
                  ? "bg-emerald-500 text-slate-950 font-semibold"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              1. Debt Payoff &amp; Savings
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("transactions")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                activeTab === "transactions"
                  ? "bg-emerald-500 text-slate-950 font-semibold"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              2. Import Statements &amp; Ledger ({state.transactions.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("insights")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                activeTab === "insights"
                  ? "bg-emerald-500 text-slate-950 font-semibold"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              3. Where Money Went &amp; AI Coach
            </button>
          </nav>

          {/* Controls: Month Picker, Sync Status, Quick Add, Settings */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-xs">
              <input
                type="month"
                aria-label="Selected Month"
                value={
                  selectedMonth === "all"
                    ? new Date().toISOString().slice(0, 7)
                    : selectedMonth
                }
                onChange={(e) => setSelectedMonth(e.target.value || "all")}
                className="bg-transparent text-base sm:text-xs font-semibold text-emerald-300 focus:outline-none cursor-pointer"
              />
              <button
                type="button"
                onClick={() =>
                  setSelectedMonth((prev) =>
                    prev === "all"
                      ? new Date().toISOString().slice(0, 7)
                      : "all"
                  )
                }
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium cursor-pointer ${
                  selectedMonth === "all"
                    ? "bg-emerald-500 text-slate-950 font-bold"
                    : "text-slate-400 hover:text-white"
                }`}
                title="Toggle between single-month view and all-time view"
              >
                {selectedMonth === "all" ? "All Months" : "All"}
              </button>
            </div>

            <button
              type="button"
              onClick={handleManualSave}
              disabled={syncStatus === "syncing"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 hover:border-emerald-500/40 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 hover:text-white cursor-pointer transition"
              title="Click to manually save & sync to cloud now"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  syncStatus === "synced"
                    ? "bg-emerald-400"
                    : syncStatus === "syncing"
                      ? "bg-amber-400 animate-pulse"
                      : syncStatus === "error"
                        ? "bg-rose-400"
                        : "bg-sky-400"
                }`}
              />
              <span>
                {syncStatus === "syncing"
                  ? "Saving..."
                  : syncStatus === "synced"
                    ? "Saved • Sync Now"
                    : syncStatus === "error"
                      ? "Offline • Retry Save"
                      : "Save"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setQaCardId(state.creditCards[0]?.id || "");
                quickAddDialogRef.current?.showModal();
              }}
              className="rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-3 py-1.5 text-xs transition cursor-pointer"
            >
              + Quick Add
            </button>

            <button
              type="button"
              onClick={() => {
                setConfirmingReset(false);
                settingsDialogRef.current?.showModal();
              }}
              className="rounded-lg border border-slate-800 hover:border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white cursor-pointer flex items-center gap-1"
              title="Settings, Currency, Session & Reset"
            >
              <span aria-hidden="true">⚙</span>
              <span className="hidden sm:inline">Settings</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 pt-6 space-y-6">
        {pendingCloudConflict && (
          <section className="rounded-2xl border border-amber-500/50 bg-amber-500/10 p-4 shadow-lg">
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-amber-400" />
                  <h2 className="text-sm font-semibold text-amber-200">
                    Local Vault Protected — Ready to Sync Up to Supabase
                  </h2>
                </div>
                <p className="text-xs text-slate-300">
                  Your local offline data differs from the older Supabase cloud
                  backup. Cloud auto-overwrite is paused so your local updates
                  stay intact.
                </p>
                <div className="flex flex-wrap gap-x-5 gap-y-1 pt-1 text-[11px] text-slate-300">
                  <span>
                    <strong className="text-emerald-300">
                      This Device (Local):
                    </strong>{" "}
                    {state.transactions.length} tx • {state.creditCards.length}{" "}
                    cards •{" "}
                    {formatMoney(
                      state.creditCards.reduce(
                        (s, c) => s + (c.currentBalance || 0),
                        0
                      ),
                      state.currency
                    )}{" "}
                    debt
                  </span>
                  <span>
                    <strong className="text-slate-400">
                      Supabase Cloud
                      {pendingCloudConflict.cloudUpdatedAt
                        ? ` (${new Date(pendingCloudConflict.cloudUpdatedAt).toLocaleDateString()})`
                        : ""}
                      :
                    </strong>{" "}
                    {(pendingCloudConflict.cloudState.transactions || []).length}{" "}
                    tx •{" "}
                    {(pendingCloudConflict.cloudState.creditCards || []).length}{" "}
                    cards •{" "}
                    {formatMoney(
                      (pendingCloudConflict.cloudState.creditCards || []).reduce(
                        (s, c) => s + (c.currentBalance || 0),
                        0
                      ),
                      pendingCloudConflict.cloudState.currency || state.currency
                    )}{" "}
                    debt
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleManualSave}
                  disabled={syncStatus === "syncing"}
                  className="rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-3.5 py-2 text-xs transition cursor-pointer disabled:opacity-60"
                >
                  {syncStatus === "syncing"
                    ? "Uploading..."
                    : "⬆ Push Local Vault to Cloud"}
                </button>
                <button
                  type="button"
                  onClick={handleReplaceLocalWithCloud}
                  disabled={syncStatus === "syncing"}
                  className="rounded-lg border border-slate-700 hover:border-slate-500 bg-slate-900/90 text-slate-300 hover:text-white px-3 py-2 text-xs transition cursor-pointer"
                  title="Saves a local backup first, then loads the cloud snapshot"
                >
                  ⬇ Use Cloud Copy Instead
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Top 4-Bucket Cashflow Waterfall Summary */}
        <section className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-2xl border border-emerald-500/30 bg-slate-900/80 p-4">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium uppercase tracking-wider text-slate-300">
                Monthly Earnings
              </span>
              <button
                type="button"
                onClick={() => incomeDialogRef.current?.showModal()}
                className="rounded-md bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 cursor-pointer"
              >
                + Add Paycheck
              </button>
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <span className="text-sm font-bold text-emerald-400">$</span>
              <input
                type="number"
                aria-label="Monthly Take-Home Income"
                placeholder="Enter monthly net"
                value={state.monthlyTakeHomeIncome || ""}
                onChange={(e) =>
                  setState((prev) => ({
                    ...prev,
                    monthlyTakeHomeIncome: Math.max(
                      0,
                      Number(e.target.value) || 0
                    ),
                  }))
                }
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-lg font-bold text-white focus:outline-none focus:border-emerald-500"
              />
            </div>
            <p className="mt-1.5 text-[11px] text-slate-400">
              {analytics.loggedIncome > 0
                ? `${formatMoney(analytics.loggedIncome, state.currency)} logged in ledger`
                : "Type monthly net or add paychecks"}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Total Card Debt
            </span>
            <p className="mt-1 text-xl font-bold text-rose-400">
              {formatMoney(debtSim.totalInitialDebt, state.currency)}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              Across {state.creditCards.length} credit card(s)
            </p>
          </div>

          <div className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Pure Interest Burn
            </span>
            <p className="mt-1 text-xl font-bold text-amber-400">
              {formatMoney(debtSim.monthlyInterestBurn, state.currency)}
              <span className="text-xs font-normal text-slate-400">/mo</span>
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              Cost of carrying balances
            </p>
          </div>

          <div className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Spending Logged
            </span>
            <p className="mt-1 text-xl font-bold text-sky-400">
              {formatMoney(analytics.totalExpenses, state.currency)}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              {formatMoney(analytics.flexibleSpend, state.currency)} in flexible
              wants
            </p>
          </div>

          <div className="col-span-2 lg:col-span-1 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-4">
            <span className="text-[11px] font-medium uppercase tracking-wider text-emerald-300">
              Leftover Cashflow
            </span>
            <p
              className={`mt-1 text-xl font-bold ${
                analytics.availableSurplus >= 0
                  ? "text-emerald-400"
                  : "text-rose-400"
              }`}
            >
              {formatMoney(analytics.availableSurplus, state.currency)}
              <span className="text-xs font-normal text-slate-400">/mo</span>
            </p>
            <p className="mt-1 text-[11px] text-emerald-200/80">
              Debt-Free: <strong>{debtSim.debtFreeDateLabel}</strong>
            </p>
          </div>
        </section>

        {/* Income vs. Expenses & Budget Cashflow Planner */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/75 p-5 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-white flex items-center gap-2">
                <span>Income vs. Expenses &amp; Budget Cashflow</span>
                <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[10px] font-normal text-slate-300">
                  Earnings − (Expenses + Card Minimums) = Surplus for Debt &amp;
                  Savings
                </span>
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Add your paychecks or monthly take-home to see your real
                leftover cashflow and channel it directly into debt payoff.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedMonth !== "all" &&
                analytics.missingRecurringBills.length > 0 && (
                  <button
                    type="button"
                    onClick={handleCarryOverRecurringToMonth}
                    className="rounded-xl border border-purple-500/40 bg-purple-500/15 hover:bg-purple-500/25 px-3 py-1.5 text-xs font-semibold text-purple-200 cursor-pointer"
                    title="Copy your recurring bills from previous months into this month in 1 click"
                  >
                    ⟳ Carry Over {analytics.missingRecurringBills.length}{" "}
                    Recurring Bill(s) (
                    {formatMoney(
                      analytics.missingRecurringTotal,
                      state.currency
                    )}
                    ) to {selectedMonth}
                  </button>
                )}
              <button
                type="button"
                onClick={() => incomeDialogRef.current?.showModal()}
                className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 cursor-pointer"
              >
                + Add Paycheck / Income
              </button>
              <button
                type="button"
                onClick={() => bankBillDialogRef.current?.showModal()}
                className="rounded-xl border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 px-3 py-1.5 text-xs font-semibold text-sky-300 cursor-pointer"
                title="Add automated bank account bills (Rent, Hydro, Insurance) once so you never need to upload bank statements"
              >
                + Add Auto-Pay Bank Bill
              </button>
              {analytics.availableSurplus > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      extraMonthlyDebtBudget: Math.max(
                        0,
                        Math.round(analytics.availableSurplus / 25) * 25
                      ),
                    }))
                  }
                  className="rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-3 py-1.5 text-xs cursor-pointer"
                  title="Set your Extra Monthly Debt Boost slider to your actual leftover surplus"
                >
                  Apply {formatMoney(analytics.availableSurplus, state.currency)}{" "}
                  Surplus to Debt Boost
                </button>
              )}
            </div>
          </div>

          {/* Listed Paychecks / Income Sources */}
          {state.incomeSources && state.incomeSources.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-1">
              {state.incomeSources.map((src) => {
                const monthlyEq =
                  src.amount * getMonthlyIncomeMultiplier(src.frequency);
                const freqLabels: Record<IncomeFrequency, string> = {
                  bi_weekly_2x: "Bi-Weekly (2x/mo)",
                  bi_weekly_avg: "Bi-Weekly (26/12 avg)",
                  semi_monthly: "Semi-Monthly (2x/mo)",
                  monthly: "Monthly",
                  weekly: "Weekly (4x/mo)",
                  one_time: "One-Time / Extra",
                };
                return (
                  <div
                    key={src.id}
                    className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-slate-950 px-3 py-1.5 text-xs"
                  >
                    <span className="font-semibold text-white">{src.name}:</span>
                    <span className="text-emerald-400 font-bold">
                      {formatMoney(src.amount, state.currency)}
                    </span>
                    <span className="text-slate-400 text-[11px]">
                      ({freqLabels[src.frequency]} ={" "}
                      {formatMoney(monthlyEq, state.currency)}/mo)
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveIncomeSource(src.id)}
                      className="text-slate-500 hover:text-rose-400 ml-1 cursor-pointer"
                      title="Remove income source"
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Set-Once Automated Bank Bills (Auto-Applied Every Month) */}
          {state.automatedBankBills && state.automatedBankBills.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-[11px] font-medium text-sky-300">
                Auto-Pay Bank Bills (Included Monthly):
              </span>
              {state.automatedBankBills.map((bill) => {
                const billCat = state.categories.find(
                  (c) => c.id === bill.categoryId
                );
                return (
                  <div
                    key={bill.id}
                    className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-sky-500/30 bg-slate-950 px-3 py-1.5 text-xs"
                  >
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: billCat?.color || "#38bdf8" }}
                    />
                    <span className="font-semibold text-white">
                      {bill.name}:
                    </span>
                    <span className="text-sky-400 font-bold">
                      -{formatMoney(bill.monthlyAmount, state.currency)}/mo
                    </span>
                    <select
                      aria-label={`Category for ${bill.name}`}
                      value={bill.categoryId}
                      onChange={(e) =>
                        handleUpdateBankBillCategory(bill.id, e.target.value)
                      }
                      className="rounded-lg border border-slate-800 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 focus:border-sky-500 focus:outline-none"
                    >
                      {state.categories
                        .filter(
                          (c) =>
                            c.bucket === "essential_fixed" ||
                            c.bucket === "flexible_spend"
                        )
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      <option value={CREATE_NEW_CATEGORY_OPTION}>
                        + Add New Category...
                      </option>
                    </select>
                    <button
                      type="button"
                      onClick={() => handleRemoveBankBill(bill.id)}
                      className="text-slate-500 hover:text-rose-400 ml-0.5 cursor-pointer"
                      title="Remove automated bank bill"
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={() =>
                  openCategoryModal({ defaultBucket: "essential_fixed" })
                }
                className="rounded-xl border border-slate-700 hover:border-sky-500/50 bg-slate-950 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:text-sky-300 transition cursor-pointer"
                title="Add or manage monthly bill and spending categories"
              >
                + New Category
              </button>
            </div>
          )}

          {/* 4-Bucket Cashflow Comparison Grid */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <span className="text-[11px] text-slate-400 block">
                1. Total Monthly Earnings
              </span>
              <span className="text-base font-bold text-emerald-400 mt-0.5 block">
                +{formatMoney(analytics.effectiveIncome, state.currency)}
              </span>
              <span className="text-[10px] text-slate-500">
                100% of incoming cashflow
              </span>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <span className="text-[11px] text-slate-400 block">
                2. Fixed Essentials
              </span>
              <span className="text-base font-bold text-sky-400 mt-0.5 block">
                -{formatMoney(analytics.fixedEssentials, state.currency)}
              </span>
              <span className="text-[10px] text-slate-500">
                Planned budget:{" "}
                {formatMoney(analytics.plannedFixedBudget, state.currency)}
              </span>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <span className="text-[11px] text-slate-400 block">
                3. Flexible Lifestyle
              </span>
              <span className="text-base font-bold text-amber-400 mt-0.5 block">
                -{formatMoney(analytics.flexibleSpend, state.currency)}
              </span>
              <span className="text-[10px] text-slate-500">
                Planned budget:{" "}
                {formatMoney(analytics.plannedFlexibleBudget, state.currency)}
              </span>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <span className="text-[11px] text-slate-400 block">
                4. Card Min. Payments
              </span>
              <span className="text-base font-bold text-rose-400 mt-0.5 block">
                -{formatMoney(debtSim.totalMinimumPayments, state.currency)}
              </span>
              <span className="text-[10px] text-slate-500">
                Required across {state.creditCards.length} card(s)
              </span>
            </div>

            <div className="col-span-2 md:col-span-1 rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-3">
              <span className="text-[11px] text-emerald-300 block">
                = Net Cashflow Surplus
              </span>
              <span
                className={`text-base font-bold mt-0.5 block ${
                  analytics.availableSurplus >= 0
                    ? "text-emerald-400"
                    : "text-rose-400"
                }`}
              >
                {analytics.availableSurplus >= 0 ? "+" : ""}
                {formatMoney(analytics.availableSurplus, state.currency)}
              </span>
              <span className="text-[10px] text-slate-400">
                Planned surplus:{" "}
                {formatMoney(
                  analytics.plannedSurplusAfterBudget,
                  state.currency
                )}
              </span>
            </div>
          </div>
        </section>

        {/* ================================================================= */}
        {/* TAB 1: MULTI-CARD DEBT PAYOFF & SAVINGS COMMAND CENTER            */}
        {/* ================================================================= */}
        {activeTab === "debt" && (
          <div className="space-y-6">
            {/* Strategy & Extra Payment Simulator Card */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-6 border-b border-slate-800">
                <div>
                  <h2 className="text-lg font-bold text-white">
                    Multi-Card Debt Payoff &amp; Savings Simulator
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Compare strategies to crush your credit cards while keeping
                    a starter emergency buffer so you never have to swipe again.
                  </p>
                </div>

                {/* Strategy Selector Pills */}
                <div className="flex flex-wrap gap-1.5 rounded-xl bg-slate-950 p-1.5 border border-slate-800">
                  {(
                    [
                      {
                        id: "hybrid",
                        label: "Hybrid (Buffer + Avalanche)",
                        badge: "Recommended",
                      },
                      {
                        id: "avalanche",
                        label: "Avalanche (Highest APR)",
                        badge: "Max Savings",
                      },
                      {
                        id: "snowball",
                        label: "Snowball (Lowest Balance)",
                        badge: "Fastest Wins",
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        setState((prev) => ({ ...prev, strategy: opt.id }))
                      }
                      className={`px-3 py-2 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5 ${
                        state.strategy === opt.id
                          ? "bg-emerald-500 text-slate-950 font-semibold"
                          : "text-slate-300 hover:text-white"
                      }`}
                    >
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Extra Payment Slider + Impact Metrics */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-6 items-center">
                <div className="lg:col-span-5 space-y-4">
                  <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                    <div className="flex items-center justify-between mb-2">
                      <label
                        htmlFor="extra-slider"
                        className="text-xs font-semibold uppercase tracking-wider text-slate-300"
                      >
                        Extra Monthly Debt &amp; Buffer Boost
                      </label>
                      <span className="text-base font-bold text-emerald-400">
                        +
                        {formatMoney(
                          state.extraMonthlyDebtBudget,
                          state.currency
                        )}
                        /mo
                      </span>
                    </div>

                    <input
                      id="extra-slider"
                      type="range"
                      min={0}
                      max={2000}
                      step={25}
                      value={state.extraMonthlyDebtBudget}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          extraMonthlyDebtBudget: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-emerald-500 cursor-pointer"
                    />

                    <div className="flex justify-between text-[11px] text-slate-500 mt-1">
                      <span>Minimums Only ($0 extra)</span>
                      <span>
                        Total Monthly Commitment:{" "}
                        <strong className="text-slate-200">
                          {formatMoney(
                            debtSim.totalMinimumPayments +
                              state.extraMonthlyDebtBudget,
                            state.currency
                          )}
                          /mo
                        </strong>
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
                      <span className="text-[11px] text-slate-400">
                        Time Shaved Off Debt
                      </span>
                      <p className="text-lg font-bold text-emerald-400 mt-0.5">
                        {debtSim.monthsSavedVsMinimum} months faster
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {debtSim.monthsToPayoff} mos vs.{" "}
                        {debtSim.baselineMonthsMinimumOnly} mos on minimums
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
                      <span className="text-[11px] text-slate-400">
                        Total Interest Saved
                      </span>
                      <p className="text-lg font-bold text-emerald-400 mt-0.5">
                        {formatMoney(
                          debtSim.interestSavedVsMinimum,
                          state.currency
                        )}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        Total interest:{" "}
                        {formatMoney(debtSim.totalInterestPaid, state.currency)}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Native SVG Payoff Trajectory Chart */}
                <div className="lg:col-span-7 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-semibold text-slate-300">
                      Projected Debt Elimination &amp; Starter Buffer Trajectory
                    </span>
                    <div className="flex items-center gap-4 text-[11px]">
                      <span className="flex items-center gap-1.5 text-rose-400">
                        <span className="h-2 w-2 rounded-full bg-rose-400" />
                        Remaining Card Debt
                      </span>
                      <span className="flex items-center gap-1.5 text-emerald-400">
                        <span className="h-2 w-2 rounded-full bg-emerald-400" />
                        Starter Buffer
                      </span>
                    </div>
                  </div>
                  <PayoffSvgChart
                    timeline={debtSim.timeline}
                    currency={state.currency}
                  />
                </div>
              </div>
            </section>

            {/* Credit Cards Priority Stack & Starter Savings Goals */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Left 2 Columns: Credit Cards */}
              <div className="lg:col-span-2 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-bold text-white">
                      Your Credit Cards (Ordered by{" "}
                      {state.strategy === "snowball"
                        ? "Lowest Balance First"
                        : "Highest APR First"}
                      )
                    </h3>
                    <p className="text-xs text-slate-400">
                      Pay minimums on all cards, and channel every extra dollar
                      into Card #1 until it hits $0.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => cardDialogRef.current?.showModal()}
                    className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 cursor-pointer"
                  >
                    + Add Credit Card
                  </button>
                </div>

                <div className="space-y-3">
                  {debtSim.cardMilestones.map((milestone) => {
                    const card = state.creditCards.find(
                      (c) => c.id === milestone.cardId
                    );
                    if (!card) return null;
                    const monthlyInterest =
                      (card.currentBalance * (card.apr / 100)) / 12;
                    const utilization =
                      card.creditLimit && card.creditLimit > 0
                        ? Math.round(
                            (card.currentBalance / card.creditLimit) * 100
                          )
                        : null;

                    return (
                      <div
                        key={card.id}
                        className={`rounded-2xl border p-4 transition ${
                          milestone.priorityOrder === 1
                            ? "border-emerald-500/50 bg-slate-900/95 shadow-lg shadow-emerald-950/20"
                            : "border-slate-800 bg-slate-900/60"
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <span
                              className={`px-2.5 py-1 rounded-lg text-xs font-bold ${
                                milestone.priorityOrder === 1
                                  ? "bg-emerald-500 text-slate-950"
                                  : "bg-slate-800 text-slate-300"
                              }`}
                            >
                              #{milestone.priorityOrder}{" "}
                              {milestone.priorityOrder === 1
                                ? "Attack Target"
                                : "Pay Minimum"}
                            </span>
                            <div>
                              <h4 className="text-sm font-bold text-white">
                                {card.name}
                              </h4>
                              <p className="text-[11px] text-slate-400">
                                Projected Paid Off:{" "}
                                <strong className="text-emerald-300">
                                  {milestone.paidOffDateLabel}
                                </strong>{" "}
                                ({milestone.paidOffMonthIndex} mos)
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <span className="rounded-lg bg-rose-500/15 border border-rose-500/30 px-2.5 py-1 text-xs font-semibold text-rose-300">
                              {card.apr}% APR
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setState((prev) => ({
                                  ...prev,
                                  creditCards: prev.creditCards.filter(
                                    (c) => c.id !== card.id
                                  ),
                                }))
                              }
                              className="text-xs text-slate-500 hover:text-rose-400 px-1.5 py-1 cursor-pointer"
                              title="Remove card"
                            >
                              ✕
                            </button>
                          </div>
                        </div>

                        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-800/80 text-xs">
                          <div>
                            <span className="text-[11px] text-slate-400 block">
                              Current Balance
                            </span>
                            <input
                              type="number"
                              aria-label={`${card.name} balance`}
                              value={card.currentBalance}
                              onChange={(e) => {
                                const val = Math.max(
                                  0,
                                  Number(e.target.value) || 0
                                );
                                setState((prev) => ({
                                  ...prev,
                                  creditCards: prev.creditCards.map((c) =>
                                    c.id === card.id
                                      ? { ...c, currentBalance: val }
                                      : c
                                  ),
                                }));
                              }}
                              className="mt-0.5 w-28 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-base sm:text-xs font-bold text-white"
                            />
                          </div>

                          <div>
                            <span className="text-[11px] text-slate-400 block">
                              Min. Payment
                            </span>
                            <input
                              type="number"
                              aria-label={`${card.name} minimum payment`}
                              value={card.minimumPayment}
                              onChange={(e) => {
                                const val = Math.max(
                                  0,
                                  Number(e.target.value) || 0
                                );
                                setState((prev) => ({
                                  ...prev,
                                  creditCards: prev.creditCards.map((c) =>
                                    c.id === card.id
                                      ? { ...c, minimumPayment: val }
                                      : c
                                  ),
                                }));
                              }}
                              className="mt-0.5 w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-base sm:text-xs font-semibold text-slate-200"
                            />
                          </div>

                          <div>
                            <span className="text-[11px] text-slate-400 block">
                              Monthly Interest Cost
                            </span>
                            <span className="mt-1 block font-semibold text-amber-400">
                              {formatMoney(monthlyInterest, state.currency)}/mo
                            </span>
                          </div>

                          <div>
                            <span className="text-[11px] text-slate-400 block">
                              Card Utilization
                            </span>
                            <span
                              className={`mt-1 block font-semibold ${
                                utilization && utilization > 50
                                  ? "text-rose-400"
                                  : "text-emerald-400"
                              }`}
                            >
                              {utilization !== null ? `${utilization}%` : "N/A"}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right Column: Starter Buffer & Savings Goals */}
              <div className="space-y-4">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Savings &amp; Emergency Shield
                  </h3>
                  <p className="text-xs text-slate-400">
                    Building a $1,000 starter shield stops unexpected expenses
                    from forcing you back onto high-APR credit cards.
                  </p>
                </div>

                <div className="space-y-3">
                  {state.savingsGoals.map((goal) => {
                    const pct =
                      goal.targetAmount > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (goal.currentAmount / goal.targetAmount) * 100
                            )
                          )
                        : 0;
                    return (
                      <div
                        key={goal.id}
                        className="rounded-2xl border border-slate-800 bg-slate-900/75 p-4 space-y-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <span className="text-xs font-bold text-white block">
                              {goal.name}
                            </span>
                            {goal.isStarterBuffer && (
                              <span className="text-[10px] text-emerald-400">
                                Priority Shield in Hybrid Mode
                              </span>
                            )}
                          </div>
                          <span className="text-xs font-bold text-emerald-400">
                            {pct}%
                          </span>
                        </div>

                        <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-all"
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-xs pt-1">
                          <div>
                            <span className="text-[11px] text-slate-400 block">
                              Saved So Far
                            </span>
                            <input
                              type="number"
                              aria-label={`${goal.name} current amount`}
                              value={goal.currentAmount}
                              onChange={(e) => {
                                const val = Math.max(
                                  0,
                                  Number(e.target.value) || 0
                                );
                                setState((prev) => ({
                                  ...prev,
                                  savingsGoals: prev.savingsGoals.map((g) =>
                                    g.id === goal.id
                                      ? { ...g, currentAmount: val }
                                      : g
                                  ),
                                }));
                              }}
                              className="mt-0.5 w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-base sm:text-xs font-semibold text-emerald-300"
                            />
                          </div>
                          <div className="text-right">
                            <span className="text-[11px] text-slate-400 block">
                              Target Goal
                            </span>
                            <span className="font-semibold text-slate-200">
                              {formatMoney(goal.targetAmount, state.currency)}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 2: WHERE DID MY MONEY GO? & GEMINI AI DEBT/LEAK COACH         */}
        {/* ================================================================= */}
        {activeTab === "insights" && (
          <div className="space-y-6">
            {/* Gemini AI Money Leak & Debt Coach Banner */}
            <section className="rounded-2xl border border-emerald-500/30 bg-gradient-to-br from-emerald-950/30 via-slate-900 to-slate-900 p-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                      Gemini 3.5 Flash-Lite • Free Tier • store: false
                    </span>
                    <span className="text-xs text-slate-400">
                      Zero-PII Aggregated Analysis
                    </span>
                  </div>
                  <h2 className="text-lg font-bold text-white mt-1">
                    AI Money Leak Finder &amp; Debt Payoff Coach
                  </h2>
                  <p className="text-xs text-slate-300 mt-0.5">
                    Finds hidden spending leaks in your categories and
                    calculates how many months sooner you will be debt-free by
                    redirecting them to your highest-APR credit card.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={aiLoading}
                  onClick={handleGenerateAiCoachInsights}
                  className="shrink-0 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold px-4 py-2.5 text-xs transition cursor-pointer"
                >
                  {aiLoading
                    ? "Analyzing Spending Leaks..."
                    : "Analyze Leaks & Accelerate Debt Payoff"}
                </button>
              </div>

              {aiError && (
                <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
                  {aiError}
                </div>
              )}

              {state.latestAiReport && (
                <div className="mt-6 space-y-4 pt-5 border-t border-slate-800">
                  <div>
                    <h3 className="text-base font-bold text-emerald-300">
                      {renderInlineFormatting(state.latestAiReport.headline)}
                    </h3>
                    <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                      {renderInlineFormatting(state.latestAiReport.summary)}
                    </p>
                    <p className="text-xs text-amber-300 mt-1.5 font-medium">
                      Target Focus:{" "}
                      {renderInlineFormatting(
                        state.latestAiReport.targetCardFocus
                      )}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {state.latestAiReport.leaks.map((leak, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 flex flex-col justify-between"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-white">
                              {renderInlineFormatting(leak.title)}
                            </span>
                            <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-bold text-emerald-400">
                              Save{" "}
                              {formatMoney(
                                leak.estimatedMonthlySavings,
                                state.currency
                              )}
                              /mo
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-400 mt-1">
                            Source:{" "}
                            {renderInlineFormatting(leak.categoryOrMerchant)}
                          </p>
                          <p className="text-xs text-slate-300 mt-2">
                            {renderInlineFormatting(leak.actionStep)}
                          </p>
                        </div>

                        <div className="mt-4 pt-3 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                          <span className="text-emerald-300 font-semibold">
                            -{leak.monthsShavedOffDebt} mos off debt
                          </span>
                          <span className="text-slate-400">
                            ~
                            {formatMoney(
                              leak.interestSavedEstimate,
                              state.currency
                            )}{" "}
                            interest saved
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Interactive Q&A with Personalized Financial Context */}
              <div className="mt-6 pt-5 border-t border-slate-800/90 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-white">
                      Ask Gemini About Your Expenses &amp; Debt Plan
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      Tailored to your imported cards, APRs, categories, and
                      merchants (Zero-PII • store: false)
                    </p>
                  </div>
                  {coachChatHistory.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCoachChatHistory([])}
                      className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      Clear chat
                    </button>
                  )}
                </div>

                {/* Quick-Tap Starter Question Chips */}
                <div className="flex flex-wrap gap-1.5">
                  {[
                    "Which card should I pay extra on first?",
                    "Where can I realistically cut $200/mo?",
                    "Which card or merchant had my highest spending?",
                    "How can I pay off my debt in under 12 months?",
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={coachAskLoading}
                      onClick={() => handleAskFinancialCoach(preset)}
                      className="rounded-lg border border-slate-700/80 bg-slate-950/70 hover:border-emerald-500/50 hover:text-emerald-300 px-2.5 py-1 text-[11px] text-slate-300 transition cursor-pointer"
                    >
                      {preset}
                    </button>
                  ))}
                </div>

                {/* Chat Transcript */}
                {coachChatHistory.length > 0 && (
                  <div className="max-h-80 overflow-y-auto space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/80 p-3.5 text-xs">
                    {coachChatHistory.map((msg, i) => (
                      <div
                        key={i}
                        className={`rounded-xl p-3 leading-relaxed ${
                          msg.role === "user"
                            ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 ml-6"
                            : "bg-slate-900 border border-slate-800 text-slate-200 mr-4"
                        }`}
                      >
                        <span className="block text-[10px] font-bold uppercase tracking-wider mb-1 text-slate-400">
                          {msg.role === "user" ? "You" : "Gemini Coach"}
                        </span>
                        {msg.role === "user"
                          ? msg.text
                          : renderFormattedAiText(msg.text)}
                      </div>
                    ))}
                    {coachAskLoading && (
                      <div className="text-xs text-emerald-300 animate-pulse px-2 py-1">
                        Gemini is analyzing your cards and transactions...
                      </div>
                    )}
                  </div>
                )}

                {/* Question Input Form */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAskFinancialCoach();
                  }}
                  className="flex flex-col sm:flex-row gap-2"
                >
                  <input
                    type="text"
                    value={coachQuestion}
                    onChange={(e) => setCoachQuestion(e.target.value)}
                    placeholder="Ask anything (e.g., How much did I spend at Costco? What if I put $300/mo extra on Capital One?)"
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-base sm:text-xs text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={coachAskLoading || !coachQuestion.trim()}
                    className="rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold px-4 py-2.5 text-xs transition cursor-pointer shrink-0"
                  >
                    {coachAskLoading ? "Thinking..." : "Ask Gemini"}
                  </button>
                </form>
              </div>
            </section>

            {/* Category Burn-Rate Pacing vs. Top Merchants */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2 rounded-2xl border border-slate-800 bg-slate-900/75 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-bold text-white">
                      Where Did My Money Go? (Category Pacing)
                    </h3>
                    <p className="text-xs text-slate-400">
                      Month elapsed:{" "}
                      <strong>{analytics.monthElapsedPct}%</strong> — Soft
                      targets help you spot leaks without rigid YNAB envelopes.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => openCategoryModal()}
                    className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 cursor-pointer"
                  >
                    + Add / Manage Categories
                  </button>
                </div>

                <div className="space-y-4">
                  {analytics.categoryBreakdowns.map((cat) => (
                    <div key={cat.id} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 rounded-full"
                            style={{ backgroundColor: cat.color }}
                          />
                          <span className="font-semibold text-slate-200">
                            {cat.name}
                          </span>
                          <span className="text-[10px] rounded bg-slate-800 px-1.5 py-0.5 text-slate-400">
                            {cat.bucket === "essential_fixed"
                              ? "Essential"
                              : "Flexible"}
                          </span>
                          {cat.isPacingHot && (
                            <span className="text-[10px] rounded bg-amber-500/20 text-amber-300 px-1.5 py-0.5 font-medium">
                              Pacing Fast
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-slate-300">
                          <strong>
                            {formatMoney(cat.spent, state.currency)}
                          </strong>
                          <span className="text-slate-500">/</span>
                          <input
                            type="number"
                            aria-label={`${cat.name} monthly target`}
                            value={cat.monthlySoftTarget}
                            onChange={(e) => {
                              const nextTarget = Math.max(
                                0,
                                Number(e.target.value) || 0
                              );
                              setState((prev) => ({
                                ...prev,
                                categories: prev.categories.map((item) =>
                                  item.id === cat.id
                                    ? { ...item, monthlySoftTarget: nextTarget }
                                    : item
                                ),
                              }));
                            }}
                            className="w-20 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-right text-base sm:text-xs font-semibold text-slate-200 focus:border-emerald-500 focus:outline-none"
                            title="Edit monthly budget target for this category"
                          />
                        </div>
                      </div>

                      <div className="relative h-2.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${Math.min(100, cat.pctUsed)}%`,
                            backgroundColor: cat.isPacingHot
                              ? "#f59e0b"
                              : cat.color,
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Top Merchants & Subscriptions */}
              <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-5 space-y-4">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Top Merchants &amp; Subscriptions
                  </h3>
                  <p className="text-xs text-slate-400">
                    Biggest spending destinations this period
                  </p>
                </div>

                <div className="space-y-2.5">
                  {analytics.topMerchants.map((m) => (
                    <div
                      key={m.merchant}
                      className="flex items-center justify-between rounded-xl border border-slate-800/90 bg-slate-950/60 px-3.5 py-2.5 text-xs"
                    >
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-slate-200">
                            {m.merchant}
                          </span>
                          {m.isRecurring && (
                            <span className="rounded bg-purple-500/20 px-1.5 py-0.5 text-[10px] text-purple-300">
                              Recurring
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-slate-500">
                          {m.count} transaction(s)
                        </span>
                      </div>
                      <span className="font-bold text-slate-200">
                        {formatMoney(m.total, state.currency)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 3: MULTI-CARD STATEMENT IMPORTER & TRANSACTIONS LEDGER        */}
        {/* ================================================================= */}
        {activeTab === "transactions" && (
          <div className="space-y-6">
            {/* Statement & Screenshot Dropzone */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6 space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h2 className="text-lg font-bold text-white">
                    Smart Statement, PDF &amp; Screenshot Importer
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    No bank login needed. Drop a CSV/OFX statement (parsed 100%
                    locally) or a PDF/screenshot of your credit card app
                    (extracted via Gemini 4 Hydrogen with PII stripped).
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="target-card-select"
                    className="text-xs font-semibold text-emerald-300"
                  >
                    Statement Card / Account:
                  </label>
                  <select
                    id="target-card-select"
                    value={importTargetCardId}
                    onChange={(e) => setImportTargetCardId(e.target.value)}
                    className="rounded-xl border border-emerald-500/40 bg-slate-950 px-3 py-2 text-base sm:text-xs font-medium text-white"
                  >
                    {state.creditCards.map((c) => (
                      <option key={c.id} value={c.id}>
                        💳 {c.name}
                      </option>
                    ))}
                    <option value="">🏦 Checking / Debit / Cash</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => cardDialogRef.current?.showModal()}
                    className="rounded-xl border border-slate-700 bg-slate-950 hover:bg-slate-800 px-2.5 py-2 text-xs font-medium text-emerald-300 cursor-pointer"
                    title="Add a new Credit Card (e.g. CIBC Costco)"
                  >
                    + Add Card
                  </button>
                </div>
              </div>

              <label className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-700 hover:border-emerald-500/60 bg-slate-950/60 p-8 text-center cursor-pointer transition">
                <input
                  type="file"
                  accept=".csv,.ofx,.qfx,.pdf,image/*"
                  onChange={handleFileUpload}
                  className="hidden"
                />
                <span className="text-sm font-semibold text-emerald-400">
                  {importLoading
                    ? "Processing file..."
                    : "Click or Drop Bank/Card Statement (CSV, OFX, PDF) or Mobile Screenshot"}
                </span>
                <span className="text-xs text-slate-400 mt-1">
                  Auto-detects purchases, interest charges &amp; card payments •
                  Auto-skips overlapping duplicates
                </span>
              </label>

              {importStatusMsg && (
                <div className="rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-xs text-emerald-300">
                  {importStatusMsg}
                </div>
              )}

              {/* Staged Import Preview Table */}
              {stagedRows.length > 0 && (
                <div className="space-y-3 pt-3 border-t border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-white">
                        Previewing {stagedRows.length} Extracted Rows (
                        {
                          stagedRows.filter(
                            (r) => !r.matchedByRule && r.txType === "expense"
                          ).length
                        }{" "}
                        uncategorized)
                      </span>
                      <div className="flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1">
                        <span className="text-[11px] font-medium text-emerald-300">
                          Card:
                        </span>
                        <select
                          aria-label="Select Card for Staged Import"
                          value={importTargetCardId}
                          onChange={(e) =>
                            setImportTargetCardId(e.target.value)
                          }
                          className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-xs font-semibold text-white"
                        >
                          {state.creditCards.map((c) => (
                            <option key={c.id} value={c.id}>
                              💳 {c.name}
                            </option>
                          ))}
                          <option value="">🏦 Checking / Debit</option>
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {stagedRows.some((r) => r.isDuplicate) && (
                        <button
                          type="button"
                          onClick={() =>
                            setStagedRows((prev) =>
                              prev.map((row) => ({
                                ...row,
                                isDuplicate: false,
                              }))
                            )
                          }
                          className="rounded-xl border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-300 cursor-pointer"
                        >
                          Re-include All{" "}
                          {stagedRows.filter((r) => r.isDuplicate).length}{" "}
                          Skipped Duplicate(s)
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={importLoading}
                        onClick={handleBatchCategorizeUnknowns}
                        className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 cursor-pointer"
                      >
                        Auto-Categorize Unknowns with Gemini (1 Batch Call)
                      </button>
                      <button
                        type="button"
                        onClick={handleCommitStagedImport}
                        className="rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-4 py-1.5 text-xs cursor-pointer"
                      >
                        Confirm &amp; Import{" "}
                        {stagedRows.filter((r) => !r.isDuplicate).length} Rows
                      </button>
                    </div>
                  </div>

                  <div className="max-h-72 overflow-y-auto rounded-xl border border-slate-800">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-950 text-slate-400 sticky top-0">
                        <tr>
                          <th className="p-2.5">Date</th>
                          <th className="p-2.5">Sanitized Merchant</th>
                          <th className="p-2.5">Card / Account</th>
                          <th className="p-2.5">Type</th>
                          <th className="p-2.5">Category</th>
                          <th className="p-2.5 text-right">Amount</th>
                          <th className="p-2.5">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {stagedRows.map((r, i) => {
                          const stagedCardName = state.creditCards.find(
                            (c) => c.id === importTargetCardId
                          )?.name;
                          return (
                            <tr
                              key={r.dedupHash + i}
                              className={r.isDuplicate ? "opacity-40" : ""}
                            >
                              <td className="p-2.5 text-slate-300">{r.date}</td>
                              <td className="p-2.5 font-medium text-white">
                                {r.cleanMerchant}
                              </td>
                              <td className="p-2.5 text-emerald-300 font-medium">
                                {stagedCardName || "Checking / Debit"}
                              </td>
                              <td className="p-2.5 text-slate-300">
                                <select
                                  aria-label={`Type for ${r.cleanMerchant}`}
                                  value={r.txType}
                                  onChange={(e) => {
                                    const newType = e.target
                                      .value as TransactionType;
                                    setStagedRows((prev) =>
                                      prev.map((item, idx) =>
                                        idx === i
                                          ? {
                                              ...item,
                                              txType: newType,
                                              categoryId:
                                                newType === "debt_payment" ||
                                                newType === "interest_charge"
                                                  ? "cat-debt-payment"
                                                  : item.categoryId,
                                            }
                                          : item
                                      )
                                    );
                                  }}
                                  className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-xs text-slate-200"
                                >
                                  <option value="expense">Expense</option>
                                  <option value="debt_payment">
                                    Card Payment (Excluded from Spend)
                                  </option>
                                  <option value="interest_charge">
                                    Card Interest Charge
                                  </option>
                                  <option value="income">Income</option>
                                </select>
                              </td>
                              <td className="p-2.5">
                                <select
                                  aria-label={`Category for staged ${r.cleanMerchant}`}
                                  value={r.categoryId}
                                  onChange={(e) => {
                                    const nextCatId = e.target.value;
                                    if (
                                      nextCatId === CREATE_NEW_CATEGORY_OPTION
                                    ) {
                                      openCategoryModal({
                                        target: { type: "staged", rowIndex: i },
                                      });
                                      return;
                                    }
                                    setStagedRows((prev) =>
                                      prev.map((item, idx) =>
                                        idx === i
                                          ? { ...item, categoryId: nextCatId }
                                          : item
                                      )
                                    );
                                  }}
                                  className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-xs text-slate-200"
                                >
                                  {state.categories.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.name}
                                    </option>
                                  ))}
                                  <option value={CREATE_NEW_CATEGORY_OPTION}>
                                    + Add New Category...
                                  </option>
                                </select>
                              </td>
                              <td className="p-2.5 text-right font-semibold">
                                {formatMoney(r.amount, state.currency)}
                              </td>
                              <td className="p-2.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setStagedRows((prev) =>
                                      prev.map((item, idx) =>
                                        idx === i
                                          ? {
                                              ...item,
                                              isDuplicate: !item.isDuplicate,
                                            }
                                          : item
                                      )
                                    )
                                  }
                                  className="cursor-pointer underline decoration-dotted underline-offset-2"
                                  title="Click to toggle whether to skip or include this row"
                                >
                                  {r.isDuplicate ? (
                                    <span className="text-amber-400">
                                      Skipped (Click to Include)
                                    </span>
                                  ) : r.matchedByRule ? (
                                    <span className="text-emerald-400">
                                      Included (Click to Skip)
                                    </span>
                                  ) : (
                                    <span className="text-slate-300">
                                      Included (Click to Skip)
                                    </span>
                                  )}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </section>

            {/* Transactions Ledger */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Transactions &amp; Card Activity Ledger
                  </h3>
                  <p className="text-xs text-slate-400">
                    See or change which Credit Card any transaction belongs to •
                    Re-categorizing saves a local rule (
                    {state.merchantRules.length} rules cached).
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter by Card"
                    value={txFilterCard}
                    onChange={(e) => setTxFilterCard(e.target.value)}
                    className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-base sm:text-xs text-slate-200"
                  >
                    <option value="all">All Cards &amp; Accounts</option>
                    {state.creditCards.map((c) => (
                      <option key={c.id} value={c.id}>
                        💳 {c.name}
                      </option>
                    ))}
                    <option value="unassigned">
                      🏦 Checking / Debit / Unassigned
                    </option>
                  </select>

                  <select
                    aria-label="Filter by Transaction Type"
                    value={txFilterType}
                    onChange={(e) => setTxFilterType(e.target.value)}
                    className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-base sm:text-xs text-slate-200"
                  >
                    <option value="all">All Types</option>
                    <option value="expense">Purchases / Expenses</option>
                    <option value="interest_charge">
                      Card Interest Charges
                    </option>
                    <option value="debt_payment">Card Debt Payments</option>
                    <option value="income">Income</option>
                  </select>

                  <button
                    type="button"
                    onClick={() => openCategoryModal()}
                    className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 cursor-pointer"
                  >
                    + Add Category
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const defaultCard =
                        txFilterCard === "unassigned"
                          ? ""
                          : txFilterCard !== "all"
                            ? txFilterCard
                            : importTargetCardId;
                      setQaCardId(defaultCard);
                      quickAddDialogRef.current?.showModal();
                    }}
                    className="rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold px-3.5 py-1.5 text-xs transition cursor-pointer"
                  >
                    + Add Transaction
                  </button>
                </div>
              </div>

              {filteredTransactions.length === 0 &&
                state.transactions.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
                    <span>
                      No transactions match your current filter (Month:{" "}
                      <strong>{selectedMonth}</strong>), but you have{" "}
                      <strong>{state.transactions.length}</strong> saved
                      transaction(s) in other months or cards.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedMonth("all");
                        setTxFilterCard("all");
                        setTxFilterType("all");
                      }}
                      className="rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-semibold px-3 py-1 cursor-pointer"
                    >
                      Show All {state.transactions.length} Saved Transactions
                    </button>
                  </div>
                )}

              <div className="overflow-x-auto rounded-xl border border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-950 text-slate-400">
                    <tr>
                      <th className="p-3">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("date")}
                          className="inline-flex items-center gap-1 font-semibold hover:text-white cursor-pointer"
                        >
                          <span>Date</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "date"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("merchant")}
                          className="inline-flex items-center gap-1 font-semibold hover:text-white cursor-pointer"
                        >
                          <span>Merchant</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "merchant"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("card")}
                          className="inline-flex items-center gap-1 font-semibold hover:text-white cursor-pointer"
                        >
                          <span>Card / Account</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "card"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("type")}
                          className="inline-flex items-center gap-1 font-semibold hover:text-white cursor-pointer"
                        >
                          <span>Type</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "type"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("category")}
                          className="inline-flex items-center gap-1 font-semibold hover:text-white cursor-pointer"
                        >
                          <span>Category (Auto-Rule)</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "category"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleToggleTxSort("amount")}
                          className="inline-flex items-center justify-end gap-1 font-semibold hover:text-white cursor-pointer ml-auto"
                        >
                          <span>Amount</span>
                          <span className="text-[10px] text-emerald-400">
                            {txSortField === "amount"
                              ? txSortDir === "desc"
                                ? "↓"
                                : "↑"
                              : "↕"}
                          </span>
                        </button>
                      </th>
                      <th className="p-3 text-right w-10"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {filteredTransactions.map((tx) => {
                      const matchedCard = state.creditCards.find(
                        (c) => c.id === tx.creditCardId
                      );
                      return (
                        <tr key={tx.id} className="hover:bg-slate-950/40">
                          <td className="p-3 text-slate-400 whitespace-nowrap">
                            {tx.date}
                          </td>
                          <td className="p-3 font-medium text-white">
                            <span>{tx.cleanMerchant}</span>
                            <button
                              type="button"
                              onClick={() =>
                                setState((prev) => ({
                                  ...prev,
                                  transactions: prev.transactions.map((item) =>
                                    item.id === tx.id
                                      ? {
                                          ...item,
                                          isRecurring: !item.isRecurring,
                                        }
                                      : item
                                  ),
                                }))
                              }
                              className={`ml-2 rounded px-1.5 py-0.5 text-[10px] cursor-pointer ${
                                tx.isRecurring
                                  ? "bg-purple-500/20 text-purple-300 font-semibold"
                                  : "bg-slate-800/80 text-slate-500 hover:text-slate-300"
                              }`}
                              title="Click to toggle whether this bill repeats every month"
                            >
                              {tx.isRecurring ? "⟳ Recurring" : "+ Recurring"}
                            </button>
                          </td>
                          <td className="p-3">
                            <select
                              aria-label={`Card or Account for ${tx.cleanMerchant}`}
                              value={matchedCard ? matchedCard.id : ""}
                              onChange={(e) => {
                                const nextCardId = e.target.value;
                                setState((prev) => ({
                                  ...prev,
                                  transactions: prev.transactions.map((item) =>
                                    item.id === tx.id
                                      ? {
                                          ...item,
                                          creditCardId:
                                            nextCardId || undefined,
                                        }
                                      : item
                                  ),
                                }));
                              }}
                              className={`rounded border px-2 py-1 text-base sm:text-xs font-medium ${
                                matchedCard
                                  ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-300"
                                  : "border-slate-700 bg-slate-950 text-slate-300"
                              }`}
                            >
                              {state.creditCards.map((c) => (
                                <option key={c.id} value={c.id}>
                                  💳 {c.name}
                                </option>
                              ))}
                              <option value="">🏦 Checking / Debit</option>
                            </select>
                          </td>
                          <td className="p-3">
                            <span
                              className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                                tx.txType === "interest_charge"
                                  ? "bg-amber-500/20 text-amber-300"
                                  : tx.txType === "debt_payment"
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : tx.txType === "income"
                                      ? "bg-sky-500/20 text-sky-300"
                                      : "bg-slate-800 text-slate-300"
                              }`}
                            >
                              {tx.txType.replace("_", " ")}
                            </span>
                          </td>
                          <td className="p-3">
                            <select
                              aria-label={`Category for ${tx.cleanMerchant}`}
                              value={tx.categoryId}
                              onChange={(e) => {
                                const newCatId = e.target.value;
                                if (newCatId === CREATE_NEW_CATEGORY_OPTION) {
                                  openCategoryModal({
                                    target: {
                                      type: "transaction",
                                      txId: tx.id,
                                    },
                                  });
                                  return;
                                }
                                setState((prev) => ({
                                  ...prev,
                                  transactions: prev.transactions.map((item) =>
                                    item.id === tx.id
                                      ? { ...item, categoryId: newCatId }
                                      : item
                                  ),
                                  merchantRules: [
                                    {
                                      id: `rule-${Date.now()}`,
                                      matchPattern:
                                        tx.cleanMerchant.toUpperCase(),
                                      cleanMerchant: tx.cleanMerchant,
                                      categoryId: newCatId,
                                      isRecurring: tx.isRecurring,
                                    },
                                    ...prev.merchantRules.filter(
                                      (r) =>
                                        r.matchPattern.toUpperCase() !==
                                        tx.cleanMerchant.toUpperCase()
                                    ),
                                  ],
                                }));
                              }}
                              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-base sm:text-xs text-slate-200"
                            >
                              {state.categories.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name}
                                </option>
                              ))}
                              <option value={CREATE_NEW_CATEGORY_OPTION}>
                                + Add New Category...
                              </option>
                            </select>
                          </td>
                          <td
                            className={`p-3 text-right font-bold whitespace-nowrap ${
                              tx.txType === "income" ||
                              tx.txType === "debt_payment"
                                ? "text-emerald-400"
                                : tx.txType === "interest_charge"
                                  ? "text-amber-400"
                                  : "text-slate-100"
                            }`}
                          >
                            {formatMoney(tx.amount, state.currency)}
                          </td>
                          <td className="p-3 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                setState((prev) => ({
                                  ...prev,
                                  transactions: prev.transactions.filter(
                                    (item) => item.id !== tx.id
                                  ),
                                }))
                              }
                              className="text-slate-500 hover:text-rose-400 px-1.5 py-0.5 cursor-pointer"
                              title="Delete transaction"
                            >
                              ✕
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* Bottom Manual Save & Cloud Sync Confirmation Bar */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/75 px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                syncStatus === "synced"
                  ? "bg-emerald-400"
                  : syncStatus === "syncing"
                    ? "bg-amber-400 animate-pulse"
                    : syncStatus === "error"
                      ? "bg-rose-400"
                      : "bg-sky-400"
              }`}
            />
            <div className="text-xs">
              <span className="font-semibold text-white">
                {syncStatus === "syncing"
                  ? "Saving changes to Local Vault & Cloud..."
                  : syncStatus === "synced"
                    ? "All edits saved to Local Vault & Supabase Cloud"
                    : syncStatus === "error"
                      ? "Saved on device (Cloud connection dropped — click Save to retry)"
                      : "All edits saved to Local Vault"}
              </span>
              {lastSavedAt && (
                <span className="text-slate-400 ml-2">
                  (Last saved at {lastSavedAt})
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={handleManualSave}
            disabled={syncStatus === "syncing"}
            className="rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-slate-950 font-semibold px-4 py-2 text-xs transition cursor-pointer shrink-0"
          >
            {syncStatus === "syncing" ? "Saving..." : "✓ Save Changes Now"}
          </button>
        </section>
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 border-t border-slate-800 bg-[#090d16]/95 backdrop-blur-md grid grid-cols-3 p-2 gap-1">
        <button
          type="button"
          onClick={() => setActiveTab("debt")}
          className={`py-2 rounded-xl text-xs font-semibold ${
            activeTab === "debt"
              ? "bg-emerald-500 text-slate-950"
              : "text-slate-400"
          }`}
        >
          1. Debt &amp; Savings
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("transactions")}
          className={`py-2 rounded-xl text-xs font-semibold ${
            activeTab === "transactions"
              ? "bg-emerald-500 text-slate-950"
              : "text-slate-400"
          }`}
        >
          2. Import &amp; Ledger
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("insights")}
          className={`py-2 rounded-xl text-xs font-semibold ${
            activeTab === "insights"
              ? "bg-emerald-500 text-slate-950"
              : "text-slate-400"
          }`}
        >
          3. Spending &amp; AI
        </button>
      </nav>

      {/* Native HTML <dialog> for 3-Second Quick-Add Transaction */}
      <dialog
        ref={quickAddDialogRef}
        className="m-auto w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-bold text-white">
            Quick Add Transaction
          </h3>
          <button
            type="button"
            onClick={() => {
              setShowInlineQaCat(false);
              setInlineQaCatError(null);
              quickAddDialogRef.current?.close();
            }}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleQuickAddSubmit} className="space-y-4 text-xs">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: "expense", label: "Purchase / Expense" },
                { id: "debt_payment", label: "Card Payoff Payment" },
                { id: "interest_charge", label: "Card Interest Charge" },
                { id: "income", label: "Income / Paycheck" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setQaType(t.id)}
                className={`py-2 px-2.5 rounded-xl border font-semibold cursor-pointer ${
                  qaType === t.id
                    ? "border-emerald-500 bg-emerald-500/20 text-emerald-300"
                    : "border-slate-800 bg-slate-950 text-slate-400"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Amount</label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="0.00"
                value={qaAmount}
                onChange={(e) => setQaAmount(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base font-bold text-white"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Date</label>
              <input
                type="date"
                required
                value={qaDate}
                onChange={(e) => setQaDate(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">
              Merchant / Description
            </label>
            <input
              type="text"
              required
              placeholder="e.g., Trader Joe's, Uber Eats, Card A Payment"
              value={qaMerchant}
              onChange={(e) => setQaMerchant(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">
                Credit Card / Account
              </label>
              <select
                value={qaCardId}
                onChange={(e) => setQaCardId(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              >
                <option value="">Checking / Debit</option>
                {state.creditCards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            {qaType === "expense" && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-slate-400">Category</label>
                  <button
                    type="button"
                    onClick={() => {
                      setShowInlineQaCat((prev) => {
                        const next = !prev;
                        if (next) {
                          setInlineQaCatColor(
                            pickNextCategoryColor(state.categories)
                          );
                          setInlineQaCatError(null);
                        }
                        return next;
                      });
                    }}
                    className="text-[11px] font-semibold text-emerald-400 hover:text-emerald-300 cursor-pointer"
                  >
                    {showInlineQaCat ? "Cancel" : "+ New"}
                  </button>
                </div>
                <select
                  value={qaCategoryId}
                  onChange={(e) => {
                    if (e.target.value === CREATE_NEW_CATEGORY_OPTION) {
                      setInlineQaCatColor(
                        pickNextCategoryColor(state.categories)
                      );
                      setInlineQaCatError(null);
                      setShowInlineQaCat(true);
                      return;
                    }
                    setQaCategoryId(e.target.value);
                  }}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
                >
                  {state.categories
                    .filter(
                      (c) =>
                        c.bucket === "essential_fixed" ||
                        c.bucket === "flexible_spend"
                    )
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  <option value={CREATE_NEW_CATEGORY_OPTION}>
                    + Add New Category...
                  </option>
                </select>
              </div>
            )}
          </div>

          {qaType === "expense" && showInlineQaCat && (
            <div className="rounded-xl border border-emerald-500/35 bg-slate-950/90 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-emerald-300">
                  Create New Category
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setShowInlineQaCat(false);
                    setInlineQaCatError(null);
                  }}
                  className="text-slate-500 hover:text-slate-300 text-xs cursor-pointer"
                >
                  ✕
                </button>
              </div>
              <input
                type="text"
                placeholder="Category name (e.g., Pets & Vet, Health, Travel)"
                value={inlineQaCatName}
                onChange={(e) => {
                  setInlineQaCatName(e.target.value);
                  if (inlineQaCatError) setInlineQaCatError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleInlineQaCategoryCreate();
                  }
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
              />
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="New category type"
                  value={inlineQaCatBucket}
                  onChange={(e) =>
                    setInlineQaCatBucket(
                      e.target.value as "essential_fixed" | "flexible_spend"
                    )
                  }
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
                >
                  <option value="flexible_spend">Flexible Spend</option>
                  <option value="essential_fixed">Essential / Fixed</option>
                </select>
                <input
                  type="number"
                  min="0"
                  step="1"
                  placeholder="Monthly target ($)"
                  value={inlineQaCatTarget}
                  onChange={(e) => setInlineQaCatTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleInlineQaCategoryCreate();
                    }
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {CATEGORY_COLOR_PALETTE.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Select color ${hex}`}
                      aria-pressed={inlineQaCatColor === hex}
                      onClick={() => setInlineQaCatColor(hex)}
                      className={`h-5 w-5 rounded-full cursor-pointer transition ${
                        inlineQaCatColor === hex
                          ? "ring-2 ring-white ring-offset-2 ring-offset-slate-950 scale-110"
                          : "opacity-75 hover:opacity-100"
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  onClick={handleInlineQaCategoryCreate}
                  className="shrink-0 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-3 py-1.5 text-xs cursor-pointer"
                >
                  Add &amp; Select
                </button>
              </div>
              {inlineQaCatError && (
                <p className="text-[11px] text-rose-400">{inlineQaCatError}</p>
              )}
            </div>
          )}

          {qaType === "expense" && (
            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={qaRecurring}
                  onChange={(e) => setQaRecurring(e.target.checked)}
                />
                Recurring Subscription / Bill
              </label>
              <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={qaSaveRule}
                  onChange={(e) => setQaSaveRule(e.target.checked)}
                />
                Remember Merchant Rule
              </label>
            </div>
          )}

          <button
            type="submit"
            className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-3 transition cursor-pointer"
          >
            Save Transaction
          </button>
        </form>
      </dialog>

      {/* Native HTML <dialog> for Adding a Credit Card */}
      <dialog
        ref={cardDialogRef}
        className="m-auto w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-bold text-white">
            Add Credit Card to Payoff Plan
          </h3>
          <button
            type="button"
            onClick={() => cardDialogRef.current?.close()}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleAddCardSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">
              Card Nickname (Never enter card numbers)
            </label>
            <input
              type="text"
              required
              placeholder="e.g., Chase Sapphire, Nubank, Amex"
              value={newCardName}
              onChange={(e) => setNewCardName(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">
                Current Balance
              </label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="2500"
                value={newCardBalance}
                onChange={(e) => setNewCardBalance(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">
                Interest Rate (APR %)
              </label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="24.99"
                value={newCardApr}
                onChange={(e) => setNewCardApr(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">
                Minimum Monthly Payment
              </label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="75"
                value={newCardMin}
                onChange={(e) => setNewCardMin(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">
                Credit Limit (Optional)
              </label>
              <input
                type="number"
                step="0.01"
                placeholder="5000"
                value={newCardLimit}
                onChange={(e) => setNewCardLimit(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-3 transition cursor-pointer"
          >
            Add Card to Simulator
          </button>
        </form>
      </dialog>

      {/* Native HTML <dialog> for Adding a Paycheck / Income Source */}
      <dialog
        ref={incomeDialogRef}
        className="m-auto w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-bold text-white">
            Add Paycheck or Income Source
          </h3>
          <button
            type="button"
            onClick={() => incomeDialogRef.current?.close()}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleAddIncomeSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">
              Income Source Name
            </label>
            <input
              type="text"
              required
              placeholder="e.g., Main Job Paycheck, Partner Income, Freelance"
              value={newIncomeName}
              onChange={(e) => setNewIncomeName(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">
                Net Take-Home Amount ($)
              </label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="2200"
                value={newIncomeAmount}
                onChange={(e) => setNewIncomeAmount(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white font-bold"
              />
            </div>

            <div>
              <label className="block text-slate-400 mb-1">Pay Frequency</label>
              <select
                value={newIncomeFreq}
                onChange={(e) =>
                  setNewIncomeFreq(e.target.value as IncomeFrequency)
                }
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              >
                <option value="bi_weekly_2x">
                  Bi-Weekly (2 Paychecks / Mo)
                </option>
                <option value="bi_weekly_avg">
                  Bi-Weekly (26 Paychecks / 12 Avg)
                </option>
                <option value="semi_monthly">
                  Semi-Monthly (1st &amp; 15th)
                </option>
                <option value="monthly">Monthly (1x / Mo)</option>
                <option value="weekly">Weekly (4x / Mo)</option>
                <option value="one_time">One-Time / Extra This Month</option>
              </select>
            </div>
          </div>

          <button
            type="submit"
            className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-3 transition cursor-pointer"
          >
            Add Income to Monthly Plan
          </button>
        </form>
      </dialog>

      {/* Native HTML <dialog> for Set-Once Automated Bank Bills */}
      <dialog
        ref={bankBillDialogRef}
        className="m-auto w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-base font-bold text-white">
              Add Automated Bank Bill (Set Once)
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Automatically included every month so you never need to upload
              your checking account statement.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setShowInlineBillCat(false);
              setInlineBillCatError(null);
              bankBillDialogRef.current?.close();
            }}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleAddBankBillSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">
              Bill / Pre-Authorized Debit Name
            </label>
            <input
              type="text"
              required
              placeholder="e.g., Rent / Mortgage, Hydro, Car Insurance"
              value={newBillName}
              onChange={(e) => setNewBillName(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">
                Monthly Amount ($)
              </label>
              <input
                type="number"
                step="0.01"
                required
                placeholder="1450"
                value={newBillAmount}
                onChange={(e) => setNewBillAmount(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white font-bold"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-slate-400">Category</label>
                <button
                  type="button"
                  onClick={() => {
                    setShowInlineBillCat((prev) => {
                      const next = !prev;
                      if (next) {
                        setInlineBillCatBucket("essential_fixed");
                        setInlineBillCatTarget(newBillAmount || "");
                        setInlineBillCatColor(
                          pickNextCategoryColor(state.categories)
                        );
                        setInlineBillCatError(null);
                      }
                      return next;
                    });
                  }}
                  className="text-[11px] font-semibold text-sky-400 hover:text-sky-300 cursor-pointer"
                >
                  {showInlineBillCat ? "Cancel" : "+ New Category"}
                </button>
              </div>
              <select
                value={newBillCategoryId}
                onChange={(e) => {
                  if (e.target.value === CREATE_NEW_CATEGORY_OPTION) {
                    setInlineBillCatBucket("essential_fixed");
                    setInlineBillCatTarget(newBillAmount || "");
                    setInlineBillCatColor(
                      pickNextCategoryColor(state.categories)
                    );
                    setInlineBillCatError(null);
                    setShowInlineBillCat(true);
                    return;
                  }
                  setNewBillCategoryId(e.target.value);
                }}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              >
                {state.categories
                  .filter(
                    (c) =>
                      c.bucket === "essential_fixed" ||
                      c.bucket === "flexible_spend"
                  )
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                <option value={CREATE_NEW_CATEGORY_OPTION}>
                  + Add New Category...
                </option>
              </select>
            </div>
          </div>

          {showInlineBillCat && (
            <div className="rounded-xl border border-sky-500/35 bg-slate-950/90 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-sky-300">
                  Create New Monthly Bill Category
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setShowInlineBillCat(false);
                    setInlineBillCatError(null);
                  }}
                  className="text-slate-500 hover:text-slate-300 text-xs cursor-pointer"
                >
                  ✕
                </button>
              </div>
              <input
                type="text"
                placeholder="Category name (e.g., Insurance, Childcare, Utilities, Gym)"
                value={inlineBillCatName}
                onChange={(e) => {
                  setInlineBillCatName(e.target.value);
                  if (inlineBillCatError) setInlineBillCatError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleInlineBillCategoryCreate();
                  }
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
              />
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="New bill category type"
                  value={inlineBillCatBucket}
                  onChange={(e) =>
                    setInlineBillCatBucket(
                      e.target.value as "essential_fixed" | "flexible_spend"
                    )
                  }
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
                >
                  <option value="essential_fixed">
                    Essential / Fixed Bill
                  </option>
                  <option value="flexible_spend">Flexible Spend</option>
                </select>
                <input
                  type="number"
                  min="0"
                  step="1"
                  placeholder="Monthly target ($)"
                  value={inlineBillCatTarget}
                  onChange={(e) => setInlineBillCatTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleInlineBillCategoryCreate();
                    }
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-base sm:text-xs text-white"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {CATEGORY_COLOR_PALETTE.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Select color ${hex}`}
                      aria-pressed={inlineBillCatColor === hex}
                      onClick={() => setInlineBillCatColor(hex)}
                      className={`h-5 w-5 rounded-full cursor-pointer transition ${
                        inlineBillCatColor === hex
                          ? "ring-2 ring-white ring-offset-2 ring-offset-slate-950 scale-110"
                          : "opacity-75 hover:opacity-100"
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  onClick={handleInlineBillCategoryCreate}
                  className="shrink-0 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold px-3 py-1.5 text-xs cursor-pointer"
                >
                  Create &amp; Select
                </button>
              </div>
              {inlineBillCatError && (
                <p className="text-[11px] text-rose-400">
                  {inlineBillCatError}
                </p>
              )}
            </div>
          )}

          <button
            type="submit"
            className="w-full rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold py-3 transition cursor-pointer"
          >
            Save Automated Monthly Bank Bill
          </button>
        </form>
      </dialog>

      {/* Native HTML <dialog> for Settings, Currency, Session Lock & Danger Zone */}
      <dialog
        ref={settingsDialogRef}
        className="m-auto w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-5">
          <div>
            <h3 className="text-base font-bold text-white">
              Settings &amp; Preferences
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Currency, cloud sync status, session lock &amp; data management
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setConfirmingReset(false);
              settingsDialogRef.current?.close();
            }}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <div className="space-y-5 text-xs">
          {/* Currency Preference */}
          <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div>
              <span className="font-semibold text-white block">
                Display Currency
              </span>
              <span className="text-[11px] text-slate-400">
                Formats all balances and monthly targets
              </span>
            </div>
            <select
              aria-label="Currency"
              value={state.currency}
              onChange={(e) =>
                setState((prev) => ({
                  ...prev,
                  currency: e.target.value as CurrencyCode,
                }))
              }
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-base sm:text-xs font-semibold text-white"
            >
              <option value="CAD">CAD ($)</option>
              <option value="USD">USD ($)</option>
              <option value="BRL">BRL (R$)</option>
              <option value="EUR">EUR (€)</option>
              <option value="GBP">GBP (£)</option>
            </select>
          </div>

          {/* Transaction & Monthly Bill Categories */}
          <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div>
              <span className="font-semibold text-white block">
                Transaction &amp; Bill Categories
              </span>
              <span className="text-[11px] text-slate-400">
                {
                  state.categories.filter(
                    (c) =>
                      c.bucket === "essential_fixed" ||
                      c.bucket === "flexible_spend"
                  ).length
                }{" "}
                spending categories active across bills, ledger &amp; AI imports
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setConfirmingReset(false);
                settingsDialogRef.current?.close();
                openCategoryModal();
              }}
              className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3.5 py-2 text-xs font-semibold text-emerald-300 cursor-pointer"
            >
              Manage
            </button>
          </div>

          {/* Sync Status & Session Lock */}
          <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div>
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 rounded-full ${
                    syncStatus === "synced" ? "bg-emerald-400" : "bg-sky-400"
                  }`}
                />
                <span className="font-semibold text-white">
                  {syncStatus === "synced"
                    ? "Supabase Cloud Synced"
                    : "Local Browser Vault"}
                </span>
              </div>
              <span className="text-[11px] text-slate-400 block mt-0.5">
                Protected by Edge HMAC-SHA256 Session
              </span>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              className="rounded-xl border border-slate-700 hover:border-slate-600 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:text-white cursor-pointer"
            >
              Lock Session
            </button>
          </div>

          {/* Collapsible Danger Zone so Reset is never clicked accidentally */}
          <details className="rounded-xl border border-rose-500/25 bg-rose-950/10 p-3.5">
            <summary className="cursor-pointer font-semibold text-rose-300 select-none">
              Danger Zone (Reset / Start Fresh)
            </summary>
            <div className="mt-3 pt-3 border-t border-rose-500/20 space-y-3">
              <p className="text-[11px] text-slate-300 leading-relaxed">
                Want to clear all sample or existing credit cards, automated
                bills, and transactions to start with a blank slate?
              </p>

              {!confirmingReset ? (
                <button
                  type="button"
                  onClick={() => setConfirmingReset(true)}
                  className="w-full rounded-xl border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 py-2.5 text-xs font-semibold text-rose-200 cursor-pointer"
                >
                  Start Fresh (Clear All Data)...
                </button>
              ) : (
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold text-rose-300">
                    Are you sure? This will wipe all cards and transactions:
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmingReset(false)}
                      className="rounded-xl border border-slate-700 bg-slate-900 py-2 text-xs font-semibold text-slate-300 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleClearDemoData}
                      className="rounded-xl bg-rose-500 hover:bg-rose-400 py-2 text-xs font-bold text-slate-950 cursor-pointer"
                    >
                      Yes, Wipe &amp; Start Fresh
                    </button>
                  </div>
                </div>
              )}
            </div>
          </details>
        </div>
      </dialog>
      {/* Native HTML <dialog> for Adding & Managing Transaction / Bill Categories */}
      <dialog
        ref={categoryDialogRef}
        className="m-auto w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900 p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-base font-bold text-white">
              {pendingCategoryTarget.type === "none"
                ? "Add & Manage Categories"
                : "Create & Assign New Category"}
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Custom categories appear across Monthly Bills, Quick-Add, Ledger,
              Pacing, and Gemini AI statement imports.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setPendingCategoryTarget({ type: "none" });
              setCategoryError(null);
              setCategorySuccessMsg(null);
              categoryDialogRef.current?.close();
            }}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleAddCategorySubmit} className="space-y-3.5 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">Category Name</label>
            <input
              type="text"
              required
              placeholder="e.g., Car Insurance, Pets & Vet, Childcare, Health & Gym"
              value={newCatName}
              onChange={(e) => {
                setNewCatName(e.target.value);
                if (categoryError) setCategoryError(null);
                if (categorySuccessMsg) setCategorySuccessMsg(null);
              }}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-400 mb-1">Budget Bucket</label>
              <select
                value={newCatBucket}
                onChange={(e) =>
                  setNewCatBucket(
                    e.target.value as "essential_fixed" | "flexible_spend"
                  )
                }
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white"
              >
                <option value="essential_fixed">Essential / Fixed Bill</option>
                <option value="flexible_spend">Flexible Spend</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">
                Monthly Soft Target ($)
              </label>
              <input
                type="number"
                min="0"
                step="1"
                placeholder="e.g., 150 (optional)"
                value={newCatTarget}
                onChange={(e) => setNewCatTarget(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-base sm:text-xs text-white font-semibold"
              />
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1.5">Color Tag</label>
            <div className="flex flex-wrap items-center gap-2">
              {CATEGORY_COLOR_PALETTE.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  aria-label={`Select color ${hex}`}
                  aria-pressed={newCatColor === hex}
                  onClick={() => setNewCatColor(hex)}
                  className={`h-6 w-6 rounded-full cursor-pointer transition ${
                    newCatColor === hex
                      ? "ring-2 ring-white ring-offset-2 ring-offset-slate-900 scale-110"
                      : "opacity-75 hover:opacity-100"
                  }`}
                  style={{ backgroundColor: hex }}
                />
              ))}
            </div>
          </div>

          {categoryError && (
            <p className="text-[11px] font-medium text-rose-400">
              {categoryError}
            </p>
          )}
          {categorySuccessMsg && (
            <p className="text-[11px] font-medium text-emerald-400">
              ✓ {categorySuccessMsg}
            </p>
          )}

          <button
            type="submit"
            className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2.5 transition cursor-pointer"
          >
            {pendingCategoryTarget.type === "none"
              ? "Add Category"
              : "Create & Assign Category"}
          </button>
        </form>

        {/* Existing Spending Categories List */}
        <div className="mt-5 pt-4 border-t border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-200">
              Your Spending Categories (
              {
                state.categories.filter(
                  (c) =>
                    c.bucket === "essential_fixed" ||
                    c.bucket === "flexible_spend"
                ).length
              }
              )
            </span>
            <span className="text-[10px] text-slate-500">
              Click bucket badge to switch Essential / Flexible
            </span>
          </div>

          <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
            {state.categories
              .filter(
                (c) =>
                  c.bucket === "essential_fixed" ||
                  c.bucket === "flexible_spend"
              )
              .map((cat) => {
                const txCount = state.transactions.filter(
                  (t) => t.categoryId === cat.id
                ).length;
                const billCount = (state.automatedBankBills || []).filter(
                  (b) => b.categoryId === cat.id
                ).length;
                const usageParts: string[] = [];
                if (billCount > 0)
                  usageParts.push(`${billCount} bill${billCount > 1 ? "s" : ""}`);
                if (txCount > 0)
                  usageParts.push(`${txCount} tx`);
                return (
                  <div
                    key={cat.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: cat.color }}
                      />
                      <span className="font-medium text-slate-100 truncate">
                        {cat.name}
                      </span>
                      {usageParts.length > 0 && (
                        <span className="text-[10px] text-slate-500 shrink-0">
                          ({usageParts.join(", ")})
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleToggleCategoryBucket(cat.id)}
                        className={`rounded px-2 py-0.5 text-[10px] font-medium cursor-pointer transition ${
                          cat.bucket === "essential_fixed"
                            ? "bg-sky-500/20 text-sky-300 hover:bg-sky-500/30"
                            : "bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
                        }`}
                        title="Click to toggle between Essential/Fixed and Flexible Spend"
                      >
                        {cat.bucket === "essential_fixed"
                          ? "Essential"
                          : "Flexible"}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteCategory(cat.id)}
                        className="text-slate-500 hover:text-rose-400 px-1 cursor-pointer"
                        title="Delete category (any items using it will safely move to a default category)"
                        aria-label={`Delete category ${cat.name}`}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      </dialog>
    </div>
  );
}

/**
 * Lightweight, zero-dependency SVG chart showing the debt payoff curve and starter buffer.
 */
function PayoffSvgChart({
  timeline,
  currency,
}: {
  timeline: Array<{
    monthIndex: number;
    label: string;
    totalRemainingDebt: number;
    starterBufferBalance: number;
  }>;
  currency: CurrencyCode;
}) {
  if (timeline.length <= 1) {
    return (
      <div className="h-44 flex items-center justify-center text-xs text-emerald-400">
        All credit cards are paid off!
      </div>
    );
  }

  const width = 560;
  const height = 170;
  const padX = 16;
  const padY = 16;

  const maxVal = Math.max(
    100,
    ...timeline.map((p) =>
      Math.max(p.totalRemainingDebt, p.starterBufferBalance)
    )
  );

  const toX = (idx: number) =>
    padX + (idx / (timeline.length - 1)) * (width - padX * 2);
  const toY = (val: number) =>
    height - padY - (val / maxVal) * (height - padY * 2);

  const debtPoints = timeline
    .map((p, i) => `${toX(i).toFixed(1)},${toY(p.totalRemainingDebt).toFixed(1)}`)
    .join(" ");

  const bufferPoints = timeline
    .map(
      (p, i) =>
        `${toX(i).toFixed(1)},${toY(p.starterBufferBalance).toFixed(1)}`
    )
    .join(" ");

  const first = timeline[0];
  const last = timeline[timeline.length - 1];

  return (
    <div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-44 overflow-visible"
        role="img"
        aria-label="Debt payoff trajectory chart"
      >
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          stroke="#1e293b"
          strokeWidth="1"
        />
        <polyline
          fill="none"
          stroke="#10b981"
          strokeWidth="2.5"
          strokeDasharray="4 3"
          points={bufferPoints}
        />
        <polyline
          fill="none"
          stroke="#fb7185"
          strokeWidth="3"
          points={debtPoints}
        />
      </svg>
      <div className="flex justify-between text-[11px] text-slate-400 mt-1">
        <span>
          Now ({first.label}):{" "}
          <strong className="text-rose-300">
            {formatMoney(first.totalRemainingDebt, currency)}
          </strong>
        </span>
        <span>
          Debt-Free ({last.label}):{" "}
          <strong className="text-emerald-300">$0</strong>
        </span>
      </div>
    </div>
  );
}
