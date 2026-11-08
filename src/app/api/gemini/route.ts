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

      const interaction = await ai.interactions.create({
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
      });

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

      const promptText = `Extract all financial transactions from this bank/credit card statement or screenshot.
Rules:
1. Format every date strictly as YYYY-MM-DD (if year is omitted on a statement row, infer the year from the statement header or use 2026).
2. Never include card numbers, account numbers, or personal names.
3. Set tx_type to "expense" for purchases, "interest_charge" for interest/finance fees, "debt_payment" for payments toward the credit card bill, or "income" for deposits.
4. Pick the closest category_id from: [${categoryListText}].`;

      let outputText: string | null | undefined = null;

      try {
        // Primary: gemini-3.5-flash-lite with minimal thinking is ultra-fast (3-6s) on multi-page PDFs
        const fastInteraction = await ai.interactions.create({
          model: "gemini-3.5-flash-lite",
          store: false,
          generation_config: {
            thinking_level: "minimal",
          },
          input: [mediaPart, { type: "text", text: promptText }],
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: extractionSchema,
          },
        });
        outputText = fastInteraction.output_text;
      } catch {
        // Fallback: gemini-3.8-flash with low thinking
        const fallbackInteraction = await ai.interactions.create({
          model: "gemini-3.8-flash",
          store: false,
          generation_config: {
            thinking_level: "low",
          },
          input: [mediaPart, { type: "text", text: promptText }],
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: extractionSchema,
          },
        });
        outputText = fallbackInteraction.output_text;
      }

      const parsed = safeParseModelJson(outputText, { transactions: [] });
      return NextResponse.json(parsed);
    }

    // ========================================================================
    // 3. DEBT PAYOFF & MONEY LEAK COACH (gemini-3.8-flash, store: false)
    // ========================================================================
    if (action === "generate_debt_insights") {
      const summaryPayload = body.summaryPayload;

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

      const interaction = await ai.interactions.create({
        model: "gemini-3.8-flash",
        store: false,
        generation_config: {
          thinking_level: "low",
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
      });

      const report = safeParseModelJson(interaction.output_text, {
        headline: "Your Debt Payoff Action Plan",
        summary: "Review your flexible categories below to free up extra cashflow.",
        targetCardFocus: "Focus extra payments on your highest-APR card first.",
        recommendedMonthlyExtraPayment: 100,
        leaks: [],
      });

      return NextResponse.json({
        report: {
          ...report,
          generatedAt: new Date().toISOString(),
        },
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Gemini API request failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
