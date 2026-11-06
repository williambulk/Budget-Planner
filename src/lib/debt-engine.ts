import { CreditCardDebt, PayoffStrategy, SavingsGoal } from "@/lib/types";

export interface MonthlyPayoffPoint {
  monthIndex: number;
  label: string;
  totalRemainingDebt: number;
  cumulativeInterestPaid: number;
  starterBufferBalance: number;
}

export interface CardPayoffMilestone {
  cardId: string;
  cardName: string;
  apr: number;
  initialBalance: number;
  paidOffMonthIndex: number;
  paidOffDateLabel: string;
  totalInterestOnCard: number;
  priorityOrder: number;
}

export interface DebtSimulationResult {
  strategy: PayoffStrategy;
  totalInitialDebt: number;
  totalMinimumPayments: number;
  monthlyInterestBurn: number; // Current month pure interest cost across all cards
  monthsToPayoff: number;
  debtFreeDateLabel: string;
  totalInterestPaid: number;
  baselineMonthsMinimumOnly: number;
  baselineInterestMinimumOnly: number;
  monthsSavedVsMinimum: number;
  interestSavedVsMinimum: number;
  timeline: MonthlyPayoffPoint[];
  cardMilestones: CardPayoffMilestone[];
}

function getMonthLabel(monthsFromNow: number): string {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth() + monthsFromNow, 1);
  return target.toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
  });
}

export function sortCardsByStrategy(
  cards: CreditCardDebt[],
  strategy: PayoffStrategy
): CreditCardDebt[] {
  const active = [...cards].filter((c) => c.currentBalance > 0);
  if (strategy === "snowball") {
    return active.sort(
      (a, b) => a.currentBalance - b.currentBalance || b.apr - a.apr
    );
  }
  // Both "avalanche" and "hybrid" prioritize highest APR first
  return active.sort(
    (a, b) => b.apr - a.apr || a.currentBalance - b.currentBalance
  );
}

/**
 * Runs a month-by-month simulation of multi-card credit card debt payoff and starter savings.
 */
export function simulateDebtPayoff(
  cards: CreditCardDebt[],
  extraMonthlyBudget: number,
  strategy: PayoffStrategy,
  savingsGoals: SavingsGoal[] = []
): DebtSimulationResult {
  const activeCards = cards.filter((c) => c.currentBalance > 0.01);
  const totalInitialDebt = activeCards.reduce(
    (sum, c) => sum + c.currentBalance,
    0
  );
  const totalMinimumPayments = activeCards.reduce(
    (sum, c) => sum + c.minimumPayment,
    0
  );
  const monthlyInterestBurn = activeCards.reduce(
    (sum, c) => sum + (c.currentBalance * (c.apr / 100)) / 12,
    0
  );

  if (activeCards.length === 0 || totalInitialDebt <= 0) {
    return {
      strategy,
      totalInitialDebt: 0,
      totalMinimumPayments: 0,
      monthlyInterestBurn: 0,
      monthsToPayoff: 0,
      debtFreeDateLabel: "Debt Free Now",
      totalInterestPaid: 0,
      baselineMonthsMinimumOnly: 0,
      baselineInterestMinimumOnly: 0,
      monthsSavedVsMinimum: 0,
      interestSavedVsMinimum: 0,
      timeline: [
        {
          monthIndex: 0,
          label: getMonthLabel(0),
          totalRemainingDebt: 0,
          cumulativeInterestPaid: 0,
          starterBufferBalance: 0,
        },
      ],
      cardMilestones: [],
    };
  }

  const starterGoal = savingsGoals.find((g) => g.isStarterBuffer);
  const starterTarget = starterGoal ? starterGoal.targetAmount : 0;
  let starterBalance = starterGoal ? starterGoal.currentAmount : 0;

  const orderedCards = sortCardsByStrategy(activeCards, strategy);
  const simCards = orderedCards.map((c, idx) => ({
    ...c,
    balance: c.currentBalance,
    interestPaid: 0,
    paidOffMonth: 0,
    priorityOrder: idx + 1,
  }));

  const timeline: MonthlyPayoffPoint[] = [
    {
      monthIndex: 0,
      label: getMonthLabel(0),
      totalRemainingDebt: Math.round(totalInitialDebt),
      cumulativeInterestPaid: 0,
      starterBufferBalance: Math.round(starterBalance),
    },
  ];

  let month = 0;
  let cumulativeInterest = 0;
  const MAX_MONTHS = 180; // Cap at 15 years to prevent runaway loops on tiny minimums

  // Total monthly commitment stays constant (minimums + extra budget), creating the rollover effect
  const totalMonthlyCommitment =
    totalMinimumPayments + Math.max(0, extraMonthlyBudget);

  while (
    simCards.some((c) => c.balance > 0.01) &&
    month < MAX_MONTHS
  ) {
    month++;
    let availablePool = totalMonthlyCommitment;

    // In Hybrid mode, if starter emergency buffer isn't full yet, route up to 40% of extra budget to it
    if (
      strategy === "hybrid" &&
      starterTarget > starterBalance &&
      extraMonthlyBudget > 0
    ) {
      const neededForStarter = starterTarget - starterBalance;
      const allocationToStarter = Math.min(
        neededForStarter,
        extraMonthlyBudget * 0.4
      );
      starterBalance += allocationToStarter;
      availablePool -= allocationToStarter;
    }

    // 1. Accrue monthly interest on each card and pay required minimums first
    for (const card of simCards) {
      if (card.balance <= 0.01) continue;
      const monthlyInterest = (card.balance * (card.apr / 100)) / 12;
      card.balance += monthlyInterest;
      card.interestPaid += monthlyInterest;
      cumulativeInterest += monthlyInterest;

      const minDue = Math.min(
        card.balance,
        Math.max(card.minimumPayment, monthlyInterest + 15)
      );
      const actualMinPaid = Math.min(minDue, availablePool);
      card.balance -= actualMinPaid;
      availablePool -= actualMinPaid;

      if (card.balance <= 0.01 && card.paidOffMonth === 0) {
        card.balance = 0;
        card.paidOffMonth = month;
      }
    }

    // 2. Apply remaining extra pool to highest priority card(s) in order
    for (const card of simCards) {
      if (availablePool <= 0.01) break;
      if (card.balance <= 0.01) continue;

      const extraPayment = Math.min(card.balance, availablePool);
      card.balance -= extraPayment;
      availablePool -= extraPayment;

      if (card.balance <= 0.01 && card.paidOffMonth === 0) {
        card.balance = 0;
        card.paidOffMonth = month;
      }
    }

    const remainingDebt = simCards.reduce((sum, c) => sum + c.balance, 0);
    timeline.push({
      monthIndex: month,
      label: getMonthLabel(month),
      totalRemainingDebt: Math.max(0, Math.round(remainingDebt)),
      cumulativeInterestPaid: Math.round(cumulativeInterest),
      starterBufferBalance: Math.round(starterBalance),
    });
  }

  // Compute baseline (minimum payments only, no rollover extra) for comparison
  const baseline = simulateMinimumOnlyBaseline(activeCards);

  const cardMilestones: CardPayoffMilestone[] = simCards.map((c) => ({
    cardId: c.id,
    cardName: c.name,
    apr: c.apr,
    initialBalance: c.currentBalance,
    paidOffMonthIndex: c.paidOffMonth || month,
    paidOffDateLabel: getMonthLabel(c.paidOffMonth || month),
    totalInterestOnCard: Math.round(c.interestPaid),
    priorityOrder: c.priorityOrder,
  }));

  return {
    strategy,
    totalInitialDebt: Math.round(totalInitialDebt),
    totalMinimumPayments: Math.round(totalMinimumPayments),
    monthlyInterestBurn: Math.round(monthlyInterestBurn * 100) / 100,
    monthsToPayoff: month,
    debtFreeDateLabel: getMonthLabel(month),
    totalInterestPaid: Math.round(cumulativeInterest),
    baselineMonthsMinimumOnly: baseline.months,
    baselineInterestMinimumOnly: baseline.totalInterest,
    monthsSavedVsMinimum: Math.max(0, baseline.months - month),
    interestSavedVsMinimum: Math.max(
      0,
      Math.round(baseline.totalInterest - cumulativeInterest)
    ),
    timeline,
    cardMilestones,
  };
}

function simulateMinimumOnlyBaseline(cards: CreditCardDebt[]): {
  months: number;
  totalInterest: number;
} {
  const sim = cards.map((c) => ({
    balance: c.currentBalance,
    apr: c.apr,
    min: c.minimumPayment,
  }));
  let month = 0;
  let totalInterest = 0;
  const MAX_MONTHS = 180;

  while (sim.some((c) => c.balance > 0.5) && month < MAX_MONTHS) {
    month++;
    for (const c of sim) {
      if (c.balance <= 0.5) continue;
      const interest = (c.balance * (c.apr / 100)) / 12;
      c.balance += interest;
      totalInterest += interest;
      // Typical minimum payment floor as balance drops
      const payment = Math.min(
        c.balance,
        Math.max(25, Math.min(c.min, c.balance * 0.03 + interest))
      );
      c.balance -= payment;
    }
  }

  return { months: month, totalInterest: Math.round(totalInterest) };
}
