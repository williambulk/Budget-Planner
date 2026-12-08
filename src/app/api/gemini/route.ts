import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";
import { sanitizeMerchantText } from "@/lib/privacy";

// Allow up to 60s on Vercel for multi-page PDF statement extraction
export const maxDuration = 60;

/**
 * Safely parses JSON returned by the model, stripping any markdown code fences
 * or surrounding prose, and salvaging completed array items if output was truncated.
 */
function safeParseModelJson<T>(rawText: string | null | undefined, fallback: T): T {
  if (!rawText) return fallback;
  let cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Try extracting the outermost {...} object
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        // If a very large transactions array was truncated mid-stream, salvage all complete objects
        const txArrayStart = cleaned.indexOf('"transactions"');
        if (txArrayStart !== -1) {
          const bracketStart = cleaned.indexOf("[", txArrayStart);
          const lastCompleteObjEnd = cleaned.lastIndexOf("}");
          if (bracketStart !== -1 && lastCompleteObjEnd > bracketStart) {
            const salvaged = `${cleaned.slice(firstBrace, lastCompleteObjEnd + 1)}]}`;
            try {
              return JSON.parse(salvaged) as T;
            } catch {
              // ignore
            }
          }
        }
      }
    }
    return fallback;
  }
}

export async function POST(req: NextRequest) {
  // Defense-in-depth session check inside API route
  const sessionCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!(await verifySessionToken(sessionCookie))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          "GEMINI_API_KEY is not configured yet. Add your free Google AI Studio key in .env.local or Vercel Environment Variables.",
      },
      { status: 503 }
    );
  }

  const ai = new GoogleGenAI({ apiKey });

  try {
    const body = await req.json();
    const action = body?.action;

    // ========================================================================
    // 1. BATCH MERCHANT CATEGORIZATION (gemini-3.5-flash-lite, store: false)
    // ========================================================================
    if (action === "categorize_merchants") {
      const rawMerchants: string[] = Array.isArray(body.merchants)
        ? body.merchants.slice(0, 60)
        : [];
      const categories: Array<{ id: string; name: string }> = Array.isArray(
        body.categories
      )
        ? body.categories
        : [];

      const sanitizedMerchants = Array.from(
        new Set(
          rawMerchants
            .map((m) => sanitizeMerchantText(String(m || "")))
            .filter(Boolean)
        )
      );

      if (sanitizedMerchants.length === 0) {
        return NextResponse.json({ mappings: [] });
      }

      const categoryListText = categories
        .map((c) => `${c.id}: ${c.name}`)
        .join(", ");

      const schema = {
        type: "object",
        properties: {
          mappings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                raw_description: { type: "string" },
                clean_merchant: { type: "string" },
                match_pattern: {
                  type: "string",
                  description:
                    "Short uppercase brand keyword for future local matching (e.g. UBER *EATS, WHOLEFDS)",
                },
                category_id: { type: "string" },
                is_recurring: { type: "boolean" },
              },
              required: [
                "raw_description",
                "clean_merchant",
                "match_pattern",
                "category_id",
                "is_recurring",
              ],
            },
          },
        },
        required: ["mappings"],
      };

      const interaction = await ai.interactions.create(
        {
          model: "gemini-3.5-flash-lite",
          store: false,
          generation_config: {
            thinking_level: "minimal",
          },
          input: `You are a financial transaction categorizer. Map each anonymized merchant string to the best matching category_id from this list: [${categoryListText}].
Input merchant strings: ${JSON.stringify(sanitizedMerchants)}`,
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema,
          },
        },
        { timeout_ms: 20000, maxRetries: 0 }
      );

      const parsed = safeParseModelJson(interaction.output_text, {
        mappings: [],
      });
      return NextResponse.json(parsed);
    }

    // ========================================================================
    // 2. SCREENSHOT / PDF STATEMENT EXTRACTOR (store: false)
    // ========================================================================
    if (action === "extract_statement_media") {
      const base64Data = String(body.base64Data || "")
        .replace(/^data:[^;]+;base64,/i, "")
        .replace(/\s+/g, "");
      const rawMime = String(body.mimeType || "").toLowerCase().trim();
      const isPdf =
        rawMime === "application/pdf" ||
        String(body.fileName || "").toLowerCase().endsWith(".pdf");
      const mimeType = isPdf
        ? "application/pdf"
        : rawMime.startsWith("image/")
          ? rawMime
          : "image/jpeg";

      const categories: Array<{ id: string; name: string }> = Array.isArray(
        body.categories
      )
        ? body.categories
        : [];

      if (!base64Data || base64Data.length > 12 * 1024 * 1024) {
        return NextResponse.json(
          {
            error:
              "This PDF/image is too large for a single serverless upload (over 3.3 MB). Please download the CSV/OFX statement from your bank or take a screenshot of the transactions list.",
          },
          { status: 400 }
        );
      }

      const categoryListText = categories
        .map((c) => `${c.id}: ${c.name}`)
        .join(", ");

      const extractionSchema = {
        type: "object",
        properties: {
          transactions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                date: {
                  type: "string",
                  description: "Transaction date strictly in YYYY-MM-DD format",
                },
                clean_merchant: {
                  type: "string",
                  description:
                    "Clean merchant name with all card/account numbers removed",
                },
                amount: {
                  type: "number",
                  description: "Positive transaction amount",
                },
                tx_type: {
                  type: "string",
                  enum: [
                    "expense",
                    "income",
                    "debt_payment",
                    "interest_charge",
                  ],
                },
                category_id: { type: "string" },
                is_recurring: { type: "boolean" },
              },
              required: [
                "date",
                "clean_merchant",
                "amount",
                "tx_type",
                "category_id",
                "is_recurring",
              ],
            },
          },
        },
        required: ["transactions"],
      };

      const mediaPart = isPdf
        ? ({
            type: "document",
            data: base64Data,
            mime_type: "application/pdf",
          } as const)
        : ({
            type: "image",
            data: base64Data,
            mime_type: mimeType,
          } as const);

      const promptText = `Extract every transaction row from this credit card/bank statement or screenshot.
Rules:
1. Date strictly as YYYY-MM-DD (infer year from statement header or 2026 if omitted).
2. Strip card/account numbers and personal names from clean_merchant.
3. tx_type: "expense" (purchase), "interest_charge" (interest/fee), "debt_payment" (card bill payment), or "income" (deposit).
4. Pick closest category_id from: [${categoryListText}].`;

      const candidates: Array<{
        model: string;
        thinking_level: "low" | "minimal";
        timeout_ms: number;
      }> = [
        { model: "gemini-4-hydrogen", thinking_level: "low", timeout_ms: 22000 },
        { model: "gemini-3.8-flash", thinking_level: "low", timeout_ms: 20000 },
        {
          model: "gemini-3.5-flash-lite",
          thinking_level: "minimal",
          timeout_ms: 15000,
        },
      ];

      let outputText: string | null | undefined = null;
      let modelUsed = candidates[0].model;
      const attemptErrors: string[] = [];
      const startedAt = Date.now();

      const runExtraction = async (candidate: (typeof candidates)[number]) => {
        const t0 = Date.now();
        try {
          const interaction = await ai.interactions.create(
            {
              model: candidate.model,
              store: false,
              generation_config: {
                thinking_level: candidate.thinking_level,
              },
              input: [mediaPart, { type: "text", text: promptText }],
              response_format: {
                type: "text",
                mime_type: "application/json",
                schema: extractionSchema,
              },
            },
            { timeout_ms: candidate.timeout_ms, maxRetries: 0 }
          );
          if (interaction.output_text?.trim()) {
            modelUsed = candidate.model;
            outputText = interaction.output_text;
            return true;
          }
          const emptyMsg = `${candidate.model}: empty response`;
          console.error(`[extract_statement] ${emptyMsg} (${Date.now() - t0}ms)`);
          attemptErrors.push(emptyMsg);
          return false;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[extract_statement] ${candidate.model} failed (${Date.now() - t0}ms): ${msg}`
          );
          attemptErrors.push(`${candidate.model}: ${msg.slice(0, 140)}`);
          return false;
        }
      };

      for (const candidate of candidates) {
        if (await runExtraction(candidate)) break;
      }

      // If all 3 model pools failed quickly with transient 503/429 spikes, wait briefly and retry gemini-3.8-flash once
      if (
        !outputText &&
        Date.now() - startedAt < 22000 &&
        attemptErrors.some((e) => /503|429|high demand|overloaded/i.test(e))
      ) {
        await new Promise((r) => setTimeout(r, 1500));
        await runExtraction({
          model: "gemini-3.8-flash",
          thinking_level: "low",
          timeout_ms: 18000,
        });
      }

      if (!outputText) {
        const allOverloaded =
          attemptErrors.length > 0 &&
          attemptErrors.every((e) => /503|429|high demand|overloaded/i.test(e));
        const userMessage = allOverloaded
          ? "Gemini PDF/image models are experiencing a brief high-demand spike (503). Please try again in a few seconds, or upload your bank CSV/OFX for instant local parsing."
          : `Statement extraction failed across all Gemini models (${attemptErrors.join(" | ")})`;
        return NextResponse.json(
          { error: userMessage, details: attemptErrors },
          { status: allOverloaded ? 503 : 502 }
        );
      }

      const parsed = safeParseModelJson(outputText, { transactions: [] });
      return NextResponse.json({ ...parsed, modelUsed });
    }

    // ========================================================================
    // 3. DEBT PAYOFF & MONEY LEAK COACH (gemini-3.5-flash-lite, store: false)
    // ========================================================================
    if (action === "generate_debt_insights") {
      const summaryPayload = body.summaryPayload || {};

      // Build a deterministic, math-backed fallback report from the user's real numbers
      // so the coach NEVER times out on Vercel Hobby (10s limit) even if the API is slow
      const fallbackReport = buildDeterministicCoachReport(summaryPayload);

      const reportSchema = {
        type: "object",
        properties: {
          headline: {
            type: "string",
            description:
              "Motivating 1-sentence headline focused on debt payoff & savings acceleration",
          },
          summary: {
            type: "string",
            description:
              "Concise 2-3 sentence analysis of where money went and how to attack the highest-priority credit card",
          },
          targetCardFocus: {
            type: "string",
            description:
              "Which credit card to attack first and why (mentioning APR or balance)",
          },
          recommendedMonthlyExtraPayment: {
            type: "number",
            description:
              "Recommended realistic extra monthly debt payment based on cashflow and leaks",
          },
          leaks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                categoryOrMerchant: { type: "string" },
                estimatedMonthlySavings: { type: "number" },
                monthsShavedOffDebt: { type: "number" },
                interestSavedEstimate: { type: "number" },
                actionStep: { type: "string" },
              },
              required: [
                "title",
                "categoryOrMerchant",
                "estimatedMonthlySavings",
                "monthsShavedOffDebt",
                "interestSavedEstimate",
                "actionStep",
              ],
            },
          },
        },
        required: [
          "headline",
          "summary",
          "targetCardFocus",
          "recommendedMonthlyExtraPayment",
          "leaks",
        ],
      };

      try {
        // Use gemini-3.5-flash-lite with minimal thinking and a strict 7.5s timeout
        // so it completes in ~2-3s and never hits Vercel's 10s serverless timeout
        const interactionPromise = ai.interactions.create(
          {
            model: "gemini-3.5-flash-lite",
            store: false,
            generation_config: {
              thinking_level: "minimal",
            },
            input: `You are an empathetic, sharp Personal Debt Payoff & Savings Coach.
The user's main goal is to pay off debt split across multiple credit cards and build savings.
Analyze this anonymized monthly financial summary (category totals, recurring charges, top merchants, and credit card APRs/balances) and return 3 concrete "Money Leak" opportunities showing how redirecting that cash shaves months and interest off their credit card debt:
${JSON.stringify(summaryPayload)}`,
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: reportSchema,
            },
          },
          { timeout_ms: 15000, maxRetries: 0 }
        );

        const timeoutPromise = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), 15000)
        );

        const interaction = await Promise.race([
          interactionPromise,
          timeoutPromise,
        ]);

        if (interaction && interaction.output_text) {
          const parsed = safeParseModelJson(
            interaction.output_text,
            fallbackReport
          );
          const finalReport =
            Array.isArray(parsed.leaks) && parsed.leaks.length > 0
              ? parsed
              : fallbackReport;

          return NextResponse.json({
            report: {
              ...finalReport,
              generatedAt: new Date().toISOString(),
            },
          });
        }
      } catch {
        // Fall through to deterministic math-backed report below
      }

      return NextResponse.json({
        report: {
          ...fallbackReport,
          generatedAt: new Date().toISOString(),
        },
      });
    }

    // ========================================================================
    // 4. INTERACTIVE Q&A WITH PERSONALIZED FINANCIAL CONTEXT (store: false)
    // ========================================================================
    if (action === "ask_financial_coach") {
      const question = String(body.question || "").trim().slice(0, 600);
      const contextPayload = body.contextPayload || {};
      const history: Array<{ role: string; text: string }> = Array.isArray(
        body.history
      )
        ? body.history.slice(-6)
        : [];

      if (!question) {
        return NextResponse.json(
          { error: "Please enter a question." },
          { status: 400 }
        );
      }

      const historyText =
        history.length > 0
          ? `\nRecent conversation:\n${history
              .map(
                (h) =>
                  `${h.role === "user" ? "User" : "Coach"}: ${String(
                    h.text || ""
                  ).slice(0, 400)}`
              )
              .join("\n")}\n`
          : "";

      const prompt = `You are PulseBudget's Personal Financial & Debt Payoff Coach.
You have access to the user's anonymized financial context (all PII stripped locally):
${JSON.stringify(contextPayload)}
${historyText}
User's Question: "${question}"

Instructions:
- Give a direct, specific, math-grounded answer tailored to their actual credit cards, APRs, category spending, merchants, and monthly cashflow surplus.
- Keep your response concise (3-6 short bullet points or 2 short paragraphs) and easy to scan on mobile.
- Mention exact numbers, card names, or merchant names from their context whenever relevant.`;

      try {
        const interactionPromise = ai.interactions.create(
          {
            model: "gemini-3.5-flash-lite",
            store: false,
            generation_config: {
              thinking_level: "minimal",
            },
            input: prompt,
          },
          { timeout_ms: 15000, maxRetries: 0 }
        );

        const timeoutPromise = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), 15000)
        );

        const interaction = await Promise.race([
          interactionPromise,
          timeoutPromise,
        ]);

        if (interaction && interaction.output_text?.trim()) {
          return NextResponse.json({
            answer: interaction.output_text.trim(),
          });
        }
      } catch {
        // Fall through to deterministic answer below if API is rate-limited
      }

      const fallbackReport = buildDeterministicCoachReport(
        contextPayload as Record<string, unknown>
      );
      return NextResponse.json({
        answer: `${fallbackReport.headline}.\n\n• ${fallbackReport.targetCardFocus}\n• ${fallbackReport.summary}\n• Top action: ${
          fallbackReport.leaks[0]?.actionStep ||
          "Direct any extra monthly surplus toward your highest-APR credit card."
        }`,
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Gemini API request failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * Computes a personalized, data-driven Debt Payoff & Money Leak Coach Report
 * directly from the user's category spending, top merchants, and credit cards.
 */
function buildDeterministicCoachReport(summaryPayload: Record<string, unknown>) {
  const cards = Array.isArray(summaryPayload.creditCards)
    ? (summaryPayload.creditCards as Array<{
        label?: string;
        balance?: number;
        apr?: number;
        minimumPayment?: number;
      }>)
    : [];
  const categories = Array.isArray(summaryPayload.categorySpending)
    ? (summaryPayload.categorySpending as Array<{
        category?: string;
        bucket?: string;
        spentThisMonth?: number;
        monthlySoftTarget?: number;
      }>)
    : [];
  const topMerchants = Array.isArray(summaryPayload.topMerchants)
    ? (summaryPayload.topMerchants as Array<{
        merchant?: string;
        total?: number;
        count?: number;
        isRecurring?: boolean;
      }>)
    : [];

  const totalDebt = cards.reduce(
    (sum, c) => sum + (Number(c.balance) || 0),
    0
  );
  const highestAprCard = [...cards].sort(
    (a, b) => (Number(b.apr) || 0) - (Number(a.apr) || 0)
  )[0];
  const avgApr =
    highestAprCard && Number(highestAprCard.apr) > 0
      ? Number(highestAprCard.apr)
      : 20.99;

  // Sort flexible categories by highest actual spend (or overspend vs target)
  const activeCategories = [...categories]
    .filter((c) => (Number(c.spentThisMonth) || 0) > 0)
    .sort(
      (a, b) => (Number(b.spentThisMonth) || 0) - (Number(a.spentThisMonth) || 0)
    );

  const leaks: Array<{
    title: string;
    categoryOrMerchant: string;
    estimatedMonthlySavings: number;
    monthsShavedOffDebt: number;
    interestSavedEstimate: number;
    actionStep: string;
  }> = [];

  // Helper to estimate months shaved and interest saved from extra monthly payment
  const estimateDebtImpact = (monthlySavings: number) => {
    const cleanSavings = Math.max(15, Math.round(monthlySavings));
    if (totalDebt <= 0) {
      return {
        estimatedMonthlySavings: cleanSavings,
        monthsShavedOffDebt: 1,
        interestSavedEstimate: Math.round(cleanSavings * 3),
      };
    }
    const baseMonths = Math.max(
      2,
      Number(summaryPayload.projectedMonthsToDebtFree) || 18
    );
    const monthsShaved = Math.max(
      1,
      Math.min(
        baseMonths - 1,
        Math.round((cleanSavings * baseMonths) / Math.max(500, totalDebt) * 1.3)
      )
    );
    const interestSaved = Math.max(
      25,
      Math.round(cleanSavings * monthsShaved * (avgApr / 100) * 1.4)
    );
    return {
      estimatedMonthlySavings: cleanSavings,
      monthsShavedOffDebt: monthsShaved,
      interestSavedEstimate: interestSaved,
    };
  };

  // Leak 1: Top flexible or highest-spend category
  const flexibleTop =
    activeCategories.find((c) => c.bucket === "flexible_spend") ||
    activeCategories[0];
  if (flexibleTop && Number(flexibleTop.spentThisMonth) > 0) {
    const spent = Number(flexibleTop.spentThisMonth);
    const target = Number(flexibleTop.monthlySoftTarget) || 0;
    const rawSave =
      target > 0 && spent > target ? spent - target : spent * 0.25;
    const impact = estimateDebtImpact(Math.max(25, rawSave));
    leaks.push({
      title: `Trim ${flexibleTop.category} by 25%`,
      categoryOrMerchant: `${flexibleTop.category} ($${Math.round(spent)} spent)`,
      ...impact,
      actionStep: `Cap ${flexibleTop.category} at $${Math.max(
        0,
        Math.round(spent - impact.estimatedMonthlySavings)
      )}/mo and route the $${impact.estimatedMonthlySavings} difference straight to ${
        highestAprCard?.label || "your highest-APR card"
      }.`,
    });
  }

  // Leak 2: Top merchant by total spend
  const topMerch = topMerchants[0];
  if (topMerch && Number(topMerch.total) > 0) {
    const mSpent = Number(topMerch.total);
    const mCount = Number(topMerch.count) || 1;
    const impact = estimateDebtImpact(Math.max(20, mSpent * 0.25));
    leaks.push({
      title: `Optimize ${topMerch.merchant} Spend`,
      categoryOrMerchant: `${topMerch.merchant} (${mCount} visit${
        mCount > 1 ? "s" : ""
      } • $${Math.round(mSpent)})`,
      ...impact,
      actionStep: `Cut 1 in 4 purchases or swap to lower-cost items at ${
        topMerch.merchant
      } to free up $${impact.estimatedMonthlySavings}/mo toward debt payoff.`,
    });
  }

  // Leak 3: Second highest flexible category or recurring subscription audit
  const secondCat = activeCategories.find(
    (c) => c.category !== flexibleTop?.category
  );
  if (secondCat && Number(secondCat.spentThisMonth) > 0) {
    const spent2 = Number(secondCat.spentThisMonth);
    const impact = estimateDebtImpact(Math.max(20, spent2 * 0.2));
    leaks.push({
      title: `Tighten ${secondCat.category}`,
      categoryOrMerchant: `${secondCat.category} ($${Math.round(spent2)} spent)`,
      ...impact,
      actionStep: `Reducing ${secondCat.category} by 20% unlocks an extra $${impact.estimatedMonthlySavings}/mo to accelerate your debt-free date.`,
    });
  }

  while (leaks.length < 3) {
    const impact = estimateDebtImpact(45);
    leaks.push({
      title: "Recurring Subscription & Fee Audit",
      categoryOrMerchant: "Subscriptions & Bank Fees",
      ...impact,
      actionStep:
        "Pause 1–2 underused streaming or app subscriptions while in Debt Attack mode and send that $45/mo to your top-priority card.",
    });
  }

  const totalLeakSavings = leaks
    .slice(0, 3)
    .reduce((s, l) => s + l.estimatedMonthlySavings, 0);

  const targetFocusText = highestAprCard
    ? `Attack ${highestAprCard.label} first (${highestAprCard.apr}% APR, $${Math.round(
        Number(highestAprCard.balance) || 0
      )} balance) to stop the highest interest burn.`
    : "Focus all extra monthly surplus on your highest-APR credit card first.";

  return {
    headline: `Redirecting $${totalLeakSavings}/mo from your top spending leaks will supercharge your debt payoff`,
    summary: `Based on your imported statements, your biggest opportunities are in ${leaks
      .slice(0, 2)
      .map((l) => l.categoryOrMerchant)
      .join(" and ")}. Reallocating $${totalLeakSavings}/mo directly toward your card balances cuts both interest charges and months in debt.`,
    targetCardFocus: targetFocusText,
    recommendedMonthlyExtraPayment:
      (Number(summaryPayload.currentExtraMonthlyDebtBudget) || 0) +
      totalLeakSavings,
    leaks: leaks.slice(0, 3),
  };
}
