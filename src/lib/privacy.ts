import { CurrencyCode } from "@/lib/types";

/**
 * Scrubs sensitive Personally Identifiable Information (PII) locally in the browser
 * and on the server BEFORE any merchant string is stored or sent to Gemini API.
 *
 * Strips:
 * - Credit card / debit card numbers (12-19 digits, spaced or dashed)
 * - Masked card numbers (e.g., XXXX-1234, ****5678)
 * - Bank account / routing / Interac reference IDs (6+ consecutive digits)
 * - Canadian SIN / US SSN / Tax IDs
 * - Email addresses and phone numbers
 */
export function sanitizeMerchantText(raw: string): string {
  if (!raw) return "";

  return (
    raw
      // Strip emails
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL]")
      // Strip full or partial card patterns (e.g. 4500-XXXX-XXXX-1234 or *1234)
      .replace(/\b(?:\d[ -]*?){12,19}\b/g, "[CARD]")
      .replace(/(?:X|\*){2,}[-\s]*\d{3,4}\b/gi, "")
      // Strip Canadian SIN / SSN / Tax ID patterns
      .replace(/\b\d{3}[-\s.]\d{2,3}[-\s.]\d{3,4}(?:-\d{2})?\b/g, "[ID]")
      // Strip long reference / account / confirmation numbers (6+ digits)
      .replace(/\b\d{6,}\b/g, "")
      // Collapse extra whitespace
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120)
  );
}

/**
 * Generates a deterministic fingerprint for a transaction row so overlapping CSV/OFX
 * statement imports never create duplicate transactions.
 *
 * `occurrenceIndex` disambiguates two identical purchases at the exact same merchant
 * for the exact same amount on the same day within a single statement.
 */
export function computeDedupHash(
  date: string,
  amount: number,
  sanitizedDescription: string,
  occurrenceIndex = 0
): string {
  const normalizedDesc = sanitizedDescription
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 32);
  const canonical = `${date}|${Math.abs(amount).toFixed(2)}|${normalizedDesc}|${occurrenceIndex}`;

  // Fast FNV-1a 32-bit hash formatted in hex
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `tx_${(hash >>> 0).toString(16).padStart(8, "0")}_${Math.abs(amount).toFixed(2)}`;
}

const CURRENCY_LOCALES: Record<CurrencyCode, { locale: string; currency: string }> = {
  CAD: { locale: "en-CA", currency: "CAD" },
  USD: { locale: "en-US", currency: "USD" },
  BRL: { locale: "pt-BR", currency: "BRL" },
  EUR: { locale: "de-DE", currency: "EUR" },
  GBP: { locale: "en-GB", currency: "GBP" },
};

export function formatMoney(amount: number, currency: CurrencyCode = "CAD"): string {
  const cfg = CURRENCY_LOCALES[currency] || CURRENCY_LOCALES.CAD;
  return new Intl.NumberFormat(cfg.locale, {
    style: "currency",
    currency: cfg.currency,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(amount) ? amount : 0);
}
