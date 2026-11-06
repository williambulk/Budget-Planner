export type PayoffStrategy = "hybrid" | "avalanche" | "snowball";

export type CurrencyCode = "CAD" | "USD" | "BRL" | "EUR" | "GBP";

export type CategoryBucket =
  | "essential_fixed"
  | "flexible_spend"
  | "debt_payment"
  | "savings"
  | "income";

export type TransactionType =
  | "expense"
  | "income"
  | "debt_payment"
  | "interest_charge"
  | "transfer";

export type IncomeFrequency =
  | "monthly"
  | "semi_monthly"
  | "bi_weekly_2x"
  | "bi_weekly_avg"
  | "weekly"
  | "one_time";

export interface IncomeSource {
  id: string;
  name: string; // e.g., "Primary Salary", "Partner Paycheck", "Freelance / Bonus"
  amount: number; // Net take-home per paycheck/deposit
  frequency: IncomeFrequency;
}

export function getMonthlyIncomeMultiplier(freq: IncomeFrequency): number {
  switch (freq) {
    case "monthly":
    case "one_time":
      return 1;
    case "semi_monthly":
    case "bi_weekly_2x":
      return 2;
    case "bi_weekly_avg":
      return 26 / 12;
    case "weekly":
      return 4;
    default:
      return 1;
  }
}

export interface CreditCardDebt {
  id: string;
  name: string; // e.g., "TD Cash Back Visa", "RBC Avion", "Scotiabank Scene+"
  currentBalance: number;
  apr: number; // Annual Percentage Rate (e.g., 20.99 or 25.99)
  minimumPayment: number;
  creditLimit?: number;
  dueDay?: number;
}

export interface SavingsGoal {
  id: string;
  name: string;
  targetAmount: number;
  currentAmount: number;
  monthlyTarget: number;
  isStarterBuffer: boolean; // Paid first in Hybrid strategy so emergencies don't create new card debt
}

export interface Category {
  id: string;
  name: string;
  bucket: CategoryBucket;
  monthlySoftTarget: number;
  color: string;
}

export interface Transaction {
  id: string;
  date: string; // YYYY-MM-DD
  amount: number; // Positive magnitude; direction determined by txType
  txType: TransactionType;
  cleanMerchant: string;
  rawDescription: string;
  categoryId: string;
  creditCardId?: string;
  dedupHash: string;
  isRecurring: boolean;
  source: "csv" | "screenshot" | "manual";
}

export interface MerchantRule {
  id: string;
  matchPattern: string; // Uppercase substring to match against rawDescription
  cleanMerchant: string;
  categoryId: string;
  isRecurring: boolean;
}

export interface LeakRecommendation {
  title: string;
  categoryOrMerchant: string;
  estimatedMonthlySavings: number;
  monthsShavedOffDebt: number;
  interestSavedEstimate: number;
  actionStep: string;
}

export interface AiCoachReport {
  generatedAt: string;
  headline: string;
  summary: string;
  targetCardFocus: string;
  recommendedMonthlyExtraPayment: number;
  leaks: LeakRecommendation[];
}

export interface PlannerState {
  currency: CurrencyCode;
  monthlyTakeHomeIncome: number;
  incomeSources?: IncomeSource[];
  strategy: PayoffStrategy;
  extraMonthlyDebtBudget: number;
  creditCards: CreditCardDebt[];
  savingsGoals: SavingsGoal[];
  categories: Category[];
  transactions: Transaction[];
  merchantRules: MerchantRule[];
  latestAiReport?: AiCoachReport | null;
}

export const DEFAULT_CATEGORIES: Category[] = [
  {
    id: "cat-housing",
    name: "Housing, Rent & Hydro",
    bucket: "essential_fixed",
    monthlySoftTarget: 1650,
    color: "#38bdf8",
  },
  {
    id: "cat-groceries",
    name: "Groceries & Pharmacy",
    bucket: "essential_fixed",
    monthlySoftTarget: 600,
    color: "#34d399",
  },
  {
    id: "cat-transport",
    name: "Transit, Gas & Auto",
    bucket: "essential_fixed",
    monthlySoftTarget: 300,
    color: "#60a5fa",
  },
  {
    id: "cat-telecom",
    name: "Internet & Mobile Bills",
    bucket: "essential_fixed",
    monthlySoftTarget: 140,
    color: "#818cf8",
  },
  {
    id: "cat-dining",
    name: "Dining Out & Delivery Apps",
    bucket: "flexible_spend",
    monthlySoftTarget: 240,
    color: "#fb923c",
  },
  {
    id: "cat-coffee",
    name: "Coffee & Quick Bites",
    bucket: "flexible_spend",
    monthlySoftTarget: 75,
    color: "#facc15",
  },
  {
    id: "cat-subscriptions",
    name: "Subscriptions & Streaming",
    bucket: "flexible_spend",
    monthlySoftTarget: 85,
    color: "#c084fc",
  },
  {
    id: "cat-shopping",
    name: "Shopping & Lifestyle",
    bucket: "flexible_spend",
    monthlySoftTarget: 220,
    color: "#f472b6",
  },
  {
    id: "cat-debt-payment",
    name: "Credit Card Payoff & Interest",
    bucket: "debt_payment",
    monthlySoftTarget: 850,
    color: "#f87171",
  },
  {
    id: "cat-savings",
    name: "Emergency & TFSA/FHSA Savings",
    bucket: "savings",
    monthlySoftTarget: 350,
    color: "#10b981",
  },
  {
    id: "cat-income",
    name: "Paycheque & Income",
    bucket: "income",
    monthlySoftTarget: 5000,
    color: "#22c55e",
  },
];

export const DEFAULT_MERCHANT_RULES: MerchantRule[] = [
  {
    id: "rule-ca-1",
    matchPattern: "TIM HORTONS",
    cleanMerchant: "Tim Hortons",
    categoryId: "cat-coffee",
    isRecurring: false,
  },
  {
    id: "rule-ca-2",
    matchPattern: "STARBUCKS",
    cleanMerchant: "Starbucks",
    categoryId: "cat-coffee",
    isRecurring: false,
  },
  {
    id: "rule-ca-3",
    matchPattern: "LOBLAW",
    cleanMerchant: "Loblaws",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-4",
    matchPattern: "NO FRILLS",
    cleanMerchant: "No Frills",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-5",
    matchPattern: "SHOPPERS DRUG",
    cleanMerchant: "Shoppers Drug Mart",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-6",
    matchPattern: "REAL CANADIAN SUPERSTORE",
    cleanMerchant: "Real Canadian Superstore",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-7",
    matchPattern: "SOBEYS",
    cleanMerchant: "Sobeys",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-8",
    matchPattern: "METRO",
    cleanMerchant: "Metro Groceries",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-9",
    matchPattern: "COSTCO",
    cleanMerchant: "Costco Wholesale",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-10",
    matchPattern: "WAL-MART",
    cleanMerchant: "Walmart",
    categoryId: "cat-groceries",
    isRecurring: false,
  },
  {
    id: "rule-ca-11",
    matchPattern: "UBER *EATS",
    cleanMerchant: "Uber Eats",
    categoryId: "cat-dining",
    isRecurring: false,
  },
  {
    id: "rule-ca-12",
    matchPattern: "SKIPTHEDISHES",
    cleanMerchant: "SkipTheDishes",
    categoryId: "cat-dining",
    isRecurring: false,
  },
  {
    id: "rule-ca-13",
    matchPattern: "DOORDASH",
    cleanMerchant: "DoorDash",
    categoryId: "cat-dining",
    isRecurring: false,
  },
  {
    id: "rule-ca-14",
    matchPattern: "PETRO-CANADA",
    cleanMerchant: "Petro-Canada",
    categoryId: "cat-transport",
    isRecurring: false,
  },
  {
    id: "rule-ca-15",
    matchPattern: "PRESTO",
    cleanMerchant: "PRESTO Transit",
    categoryId: "cat-transport",
    isRecurring: false,
  },
  {
    id: "rule-ca-16",
    matchPattern: "ROGERS",
    cleanMerchant: "Rogers Telecom",
    categoryId: "cat-telecom",
    isRecurring: true,
  },
  {
    id: "rule-ca-17",
    matchPattern: "BELL CANADA",
    cleanMerchant: "Bell Canada",
    categoryId: "cat-telecom",
    isRecurring: true,
  },
  {
    id: "rule-ca-18",
    matchPattern: "TELUS",
    cleanMerchant: "Telus Mobility",
    categoryId: "cat-telecom",
    isRecurring: true,
  },
  {
    id: "rule-ca-19",
    matchPattern: "NETFLIX",
    cleanMerchant: "Netflix",
    categoryId: "cat-subscriptions",
    isRecurring: true,
  },
  {
    id: "rule-ca-20",
    matchPattern: "SPOTIFY",
    cleanMerchant: "Spotify",
    categoryId: "cat-subscriptions",
    isRecurring: true,
  },
  {
    id: "rule-ca-21",
    matchPattern: "AMAZON",
    cleanMerchant: "Amazon.ca",
    categoryId: "cat-shopping",
    isRecurring: false,
  },
  {
    id: "rule-ca-22",
    matchPattern: "CANADIAN TIRE",
    cleanMerchant: "Canadian Tire",
    categoryId: "cat-shopping",
    isRecurring: false,
  },
];

export const INITIAL_PLANNER_STATE: PlannerState = {
  currency: "CAD",
  monthlyTakeHomeIncome: 5000,
  strategy: "hybrid",
  extraMonthlyDebtBudget: 500,
  creditCards: [
    {
      id: "card-high-apr",
      name: "Card A — Rewards Visa",
      currentBalance: 4400,
      apr: 21.99,
      minimumPayment: 135,
      creditLimit: 6000,
      dueDay: 15,
    },
    {
      id: "card-mid-apr",
      name: "Card B — Cashback Mastercard",
      currentBalance: 1950,
      apr: 19.99,
      minimumPayment: 65,
      creditLimit: 4500,
      dueDay: 22,
    },
    {
      id: "card-store",
      name: "Card C — Retail / Store Card",
      currentBalance: 720,
      apr: 25.99,
      minimumPayment: 35,
      creditLimit: 1500,
      dueDay: 8,
    },
  ],
  savingsGoals: [
    {
      id: "goal-starter-buffer",
      name: "$1,000 Starter Emergency Buffer (Stop New Card Swipes)",
      targetAmount: 1000,
      currentAmount: 400,
      monthlyTarget: 200,
      isStarterBuffer: true,
    },
    {
      id: "goal-tfsa-reserve",
      name: "Emergency / TFSA Savings Fund",
      targetAmount: 7500,
      currentAmount: 400,
      monthlyTarget: 250,
      isStarterBuffer: false,
    },
  ],
  categories: DEFAULT_CATEGORIES,
  merchantRules: DEFAULT_MERCHANT_RULES,
  transactions: [
    {
      id: "tx-demo-1",
      date: "2026-11-01",
      amount: 2500,
      txType: "income",
      cleanMerchant: "Payroll Direct Deposit",
      rawDescription: "PAYROLL DIRECT DEP",
      categoryId: "cat-income",
      dedupHash: "demo-1",
      isRecurring: true,
      source: "csv",
    },
    {
      id: "tx-demo-2",
      date: "2026-11-01",
      amount: 1500,
      txType: "expense",
      cleanMerchant: "Rent & Hydro",
      rawDescription: "INTERAC E-TRANSFER RENT",
      categoryId: "cat-housing",
      dedupHash: "demo-2",
      isRecurring: true,
      source: "csv",
    },
    {
      id: "tx-demo-3",
      date: "2026-11-02",
      amount: 192.45,
      txType: "expense",
      cleanMerchant: "No Frills",
      rawDescription: "NO FRILLS #3412",
      categoryId: "cat-groceries",
      creditCardId: "card-mid-apr",
      dedupHash: "demo-3",
      isRecurring: false,
      source: "csv",
    },
    {
      id: "tx-demo-4",
      date: "2026-11-03",
      amount: 51.8,
      txType: "expense",
      cleanMerchant: "SkipTheDishes",
      rawDescription: "SKIPTHEDISHES ORDER",
      categoryId: "cat-dining",
      creditCardId: "card-high-apr",
      dedupHash: "demo-4",
      isRecurring: false,
      source: "csv",
    },
    {
      id: "tx-demo-5",
      date: "2026-11-03",
      amount: 82.65,
      txType: "interest_charge",
      cleanMerchant: "Purchase Interest Charge",
      rawDescription: "PURCHASE INTEREST CHARGE",
      categoryId: "cat-debt-payment",
      creditCardId: "card-high-apr",
      dedupHash: "demo-5",
      isRecurring: true,
      source: "csv",
    },
    {
      id: "tx-demo-6",
      date: "2026-11-04",
      amount: 36.2,
      txType: "expense",
      cleanMerchant: "Uber Eats",
      rawDescription: "UBER *EATS TORONTO",
      categoryId: "cat-dining",
      creditCardId: "card-high-apr",
      dedupHash: "demo-6",
      isRecurring: false,
      source: "csv",
    },
    {
      id: "tx-demo-7",
      date: "2026-11-04",
      amount: 20.99,
      txType: "expense",
      cleanMerchant: "Netflix",
      rawDescription: "NETFLIX.COM",
      categoryId: "cat-subscriptions",
      creditCardId: "card-mid-apr",
      dedupHash: "demo-7",
      isRecurring: true,
      source: "csv",
    },
    {
      id: "tx-demo-8",
      date: "2026-11-05",
      amount: 400,
      txType: "debt_payment",
      cleanMerchant: "Card A Payment",
      rawDescription: "PAYMENT - THANK YOU / PAIEMENT - MERCI",
      categoryId: "cat-debt-payment",
      creditCardId: "card-high-apr",
      dedupHash: "demo-8",
      isRecurring: false,
      source: "csv",
    },
  ],
  latestAiReport: null,
};
