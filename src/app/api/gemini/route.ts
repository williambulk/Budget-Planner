import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";
import { sanitizeMerchantText } from "@/lib/privacy";

// Allow up to 60s on Vercel for multi-page PDF statement extraction
export const maxDuration = 60;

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

      // Sanitize every merchant string again on the server before sending to Gemini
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

      const parsed = JSON.parse(interaction.output_text || '{"mappings":[]}');
      return NextResponse.json(parsed);
    }

    // ========================================================================
    // 2. SCREENSHOT / PDF STATEMENT EXTRACTOR (gemini-3.8-flash, store: false)
    // ========================================================================
    if (action === "extract_statement_media") {
      const base64Data = String(body.base64Data || "");
      const mimeType = String(body.mimeType || "image/png");
      const categories: Array<{ id: string; name: string }> = Array.isArray(
        body.categories
      )
        ? body.categories
        : [];

      if (!base64Data || base64Data.length > 10 * 1024 * 1024) {
        return NextResponse.json(
          { error: "Invalid or oversized file payload (max 7MB)." },
          { status: 400 }
        );
      }

      const isPdf = mimeType === "application/pdf";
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
                  description: "Transaction date in YYYY-MM-DD format",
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

      const interaction = await ai.interactions.create({
        model: "gemini-3.8-flash",
        store: false,
        generation_config: {
          thinking_level: "low",
        },
        input: [
          mediaPart,
          {
            type: "text",
            text: `Extract all financial transactions visible in this bank/credit card screenshot, receipt, or statement.
IMPORTANT PRIVACY RULE: Never output any account numbers, card digits, or personal names.
Classify each item's tx_type as "expense", "income", "debt_payment" (credit card bill payment), or "interest_charge" (finance/interest fee).
Assign the closest category_id from: [${categoryListText}].`,
          },
        ],
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: extractionSchema,
        },
      });

      const parsed = JSON.parse(
        interaction.output_text || '{"transactions":[]}'
      );
      return NextResponse.json(parsed);
    }

    // ========================================================================
    // 3. DEBT PAYOFF & MONEY LEAK COACH (gemini-3.8-flash, store: false)
    // ========================================================================
    if (action === "generate_debt_insights") {
      // Only receives pre-aggregated, anonymized numbers — never raw bank files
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

      const report = JSON.parse(interaction.output_text || "{}");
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
