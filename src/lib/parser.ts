import { computeDedupHash, sanitizeMerchantText } from "@/lib/privacy";
import { MerchantRule, TransactionType } from "@/lib/types";

export interface ParsedStatementRow {
  date: string;
  amount: number;
  txType: TransactionType;
  rawDescription: string;
  cleanMerchant: string;
  categoryId: string;
  isRecurring: boolean;
  matchedByRule: boolean;
  dedupHash: string;
  isDuplicate: boolean;
}

function looksLikeDateValue(raw: string): boolean {
  const cleaned = raw.trim().replace(/['"]/g, "");
  return (
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(cleaned) ||
    /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}/.test(cleaned) ||
    /^\d{8}$/.test(cleaned)
  );
}

/**
 * Normalizes various bank date formats (MM/DD/YYYY, DD/MM/YYYY, YYYY-MM-DD, YYYYMMDD)
 * into ISO YYYY-MM-DD.
 */
export function normalizeDate(raw: string): string {
  const cleaned = raw.trim().replace(/['"]/g, "");

  // YYYY-MM-DD
  const isoMatch = cleaned.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // OFX YYYYMMDD...
  const ofxMatch = cleaned.match(/^(\d{4})(\d{2})(\d{2})/);
  if (ofxMatch) {
    const [, y, m, d] = ofxMatch;
    return `${y}-${m}-${d}`;
  }

  // Slash or dash date: MM/DD/YYYY or DD/MM/YYYY
  const slashMatch = cleaned.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (slashMatch) {
    let [, p1, p2, y] = slashMatch;
    if (y.length === 2) y = `20${y}`;
    const n1 = Number(p1);
    const n2 = Number(p2);
    const month = n1 > 12 ? n2 : n1;
    const day = n1 > 12 ? n1 : n2;
    return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  return new Date().toISOString().slice(0, 10);
}

/**
 * Parses CAD/US ($1,234.56) or EU/BR (1.234,56) currency strings into signed numbers.
 */
export function parseAmountString(raw: string): number {
  if (!raw) return 0;
  let str = raw.trim().replace(/['"$R€£CA\s]/gi, "");
  let isNegative = false;
  if (str.startsWith("(") && str.endsWith(")")) {
    isNegative = true;
    str = str.slice(1, -1);
  } else if (str.startsWith("-")) {
    isNegative = true;
    str = str.slice(1);
  } else if (str.endsWith("-")) {
    isNegative = true;
    str = str.slice(0, -1);
  }

  if (str.includes(",") && str.includes(".")) {
    if (str.lastIndexOf(",") > str.lastIndexOf(".")) {
      str = str.replace(/\./g, "").replace(",", ".");
    } else {
      str = str.replace(/,/g, "");
    }
  } else if (str.includes(",") && !str.includes(".")) {
    const parts = str.split(",");
    if (parts[parts.length - 1].length === 2) {
      str = str.replace(",", ".");
    } else {
      str = str.replace(/,/g, "");
    }
  }

  const num = parseFloat(str);
  if (!Number.isFinite(num)) return 0;
  return isNegative ? -Math.abs(num) : num;
}

/**
 * Automatically classifies whether a statement row is:
 * - an interest/finance charge (cost of debt)
 * - a credit card payment / payoff transfer
 * - income / payroll
 * - or a standard purchase expense
 */
export function classifyTransactionType(
  description: string,
  signedAmount: number,
  isCreditCardStatement: boolean
): TransactionType {
  const upper = description.toUpperCase();

  if (
    upper.includes("INTEREST CHARGE") ||
    upper.includes("FINANCE CHARGE") ||
    upper.includes("FRAIS D'INTERET") ||
    upper.includes("CASH ADVANCE INTEREST") ||
    upper.includes("OVERLIMIT FEE") ||
    upper.includes("ANNUAL FEE") ||
    upper.includes("LATE FEE")
  ) {
    return "interest_charge";
  }

  if (
    upper.includes("AUTOMATIC PAYMENT") ||
    upper.includes("ONLINE PAYMENT") ||
    upper.includes("ONLINE BANKING PAYMENT") ||
    upper.includes("PAYMENT THANK YOU") ||
    upper.includes("PAYMENT - THANK YOU") ||
    upper.includes("PAYMENT, THANK YOU") ||
    upper.includes("PAIEMENT - MERCI") ||
    upper.includes("PAIEMENT RECU") ||
    upper.includes("PAYMENT RECEIVED") ||
    upper.includes("PREAUTHORIZED DEBIT") ||
    upper.includes("MOBILE PYMT") ||
    upper.includes("CRCARDPMT") ||
    upper.includes("AUTOPAY") ||
    upper.includes("CARD PAYMENT") ||
    upper.includes("PAYMENT FROM") ||
    (isCreditCardStatement &&
      (upper.includes("PAYMENT") ||
        upper.includes("PAIEMENT") ||
        upper.includes("PYMT") ||
        signedAmount > 0))
  ) {
    return "debt_payment";
  }

  if (
    !isCreditCardStatement &&
    (upper.includes("PAYROLL") ||
      upper.includes("DIRECT DEP") ||
      upper.includes("SALARY") ||
      upper.includes("CANADA RIT"))
  ) {
    return "income";
  }

  return "expense";
}

/**
 * Matches a sanitized bank memo against the user's saved Merchant Rules cache
 * (0 API tokens, instant local categorization) plus built-in keyword heuristics.
 */
export function matchMerchantLocally(
  sanitizedDescription: string,
  txType: TransactionType,
  rules: MerchantRule[]
): {
  cleanMerchant: string;
  categoryId: string;
  isRecurring: boolean;
  matchedByRule: boolean;
} {
  const upper = sanitizedDescription.toUpperCase();

  if (txType === "interest_charge" || txType === "debt_payment") {
    return {
      cleanMerchant:
        txType === "interest_charge"
          ? "Card Interest / Finance Charge"
          : "Credit Card Payment",
      categoryId: "cat-debt-payment",
      isRecurring: txType === "interest_charge",
      matchedByRule: true,
    };
  }

  if (txType === "income") {
    return {
      cleanMerchant: sanitizedDescription || "Income Deposit",
      categoryId: "cat-income",
      isRecurring: true,
      matchedByRule: true,
    };
  }

  // 1. Check user's explicit Merchant Rules cache first
  for (const rule of rules) {
    if (
      rule.matchPattern &&
      upper.includes(rule.matchPattern.toUpperCase())
    ) {
      return {
        cleanMerchant: rule.cleanMerchant,
        categoryId: rule.categoryId,
        isRecurring: rule.isRecurring,
        matchedByRule: true,
      };
    }
  }

  // 2. Built-in common Canadian & general keyword heuristics
  if (
    upper.includes("GROCERY") ||
    upper.includes("SUPERMARKET") ||
    upper.includes("SAFEWAY") ||
    upper.includes("FRESHCO") ||
    upper.includes("FOOD BASICS") ||
    upper.includes("IGA") ||
    upper.includes("FARM BOY")
  ) {
    return {
      cleanMerchant: prettifyRawMerchant(sanitizedDescription),
      categoryId: "cat-groceries",
      isRecurring: false,
      matchedByRule: true,
    };
  }

  if (
    upper.includes("SHELL") ||
    upper.includes("ESSO") ||
    upper.includes("PIONEER") ||
    upper.includes("ULTRAMAR") ||
    upper.includes("UBER *TRIP") ||
    upper.includes("LYFT") ||
    upper.includes("TTC") ||
    upper.includes("TRANSLINK") ||
    upper.includes("GO TRANSIT")
  ) {
    return {
      cleanMerchant: prettifyRawMerchant(sanitizedDescription),
      categoryId: "cat-transport",
      isRecurring: false,
      matchedByRule: true,
    };
  }

  if (
    upper.includes("FIDO") ||
    upper.includes("KOODO") ||
    upper.includes("VIRGIN PLUS") ||
    upper.includes("FREEDOM MOBILE")
  ) {
    return {
      cleanMerchant: prettifyRawMerchant(sanitizedDescription),
      categoryId: "cat-telecom",
      isRecurring: true,
      matchedByRule: true,
    };
  }

  return {
    cleanMerchant: prettifyRawMerchant(sanitizedDescription),
    categoryId: "cat-shopping",
    isRecurring: false,
    matchedByRule: false,
  };
}

function prettifyRawMerchant(raw: string): string {
  const cleaned = raw
    .replace(/^(POS DEBIT|ACH DEBIT|SQ \*|TST\*|PAYPAL \*|OPOS )/i, "")
    .replace(/#\d+/g, "")
    .trim();
  if (!cleaned) return "Unknown Merchant";
  return cleaned
    .toLowerCase()
    .split(/\s+/)
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Parses either a CSV (including Canadian bank formats like TD, RBC, Scotiabank,
 * BMO, CIBC, Tangerine, Simplii, Amex) or OFX/QFX statement string entirely in-memory,
 * scrubs PII, applies local Merchant Rules, and flags duplicates.
 */
export function parseStatementFileContent(
  content: string,
  options: {
    isCreditCardStatement: boolean;
    rules: MerchantRule[];
    existingDedupHashes: Set<string>;
  }
): ParsedStatementRow[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  if (trimmed.includes("<STMTTRN>") || trimmed.includes("OFXHEADER")) {
    return parseOfxContent(trimmed, options);
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return [];

  const firstLine = lines[0];
  const delimiter =
    firstLine.split(";").length > firstLine.split(",").length
      ? ";"
      : firstLine.split("\t").length > firstLine.split(",").length
        ? "\t"
        : ",";

  const firstRowCols = splitCsvLine(lines[0], delimiter);
  // Check if the CSV is headerless (e.g., TD Canada Trust, CIBC, Simplii where col 0 is already a date)
  const isHeaderless = looksLikeDateValue(firstRowCols[0] || "");

  let dateIdx = 0;
  let descIdx = 1;
  let desc2Idx = -1;
  let amountIdx = 2;
  let debitIdx = -1;
  let creditIdx = -1;

  if (isHeaderless) {
    // TD / CIBC / Simplii standard 5-column headerless format: Date, Description, Debit (Outflow), Credit (Inflow), Balance
    dateIdx = 0;
    descIdx = 1;
    if (firstRowCols.length >= 4) {
      debitIdx = 2;
      creditIdx = 3;
      amountIdx = -1;
    } else {
      amountIdx = 2;
    }
  } else {
    const headerCols = firstRowCols.map((h) =>
      h.toLowerCase().replace(/[^a-z0-9$]/g, "")
    );

    dateIdx = headerCols.findIndex((h) =>
      ["transactiondate", "date", "transdate", "postdate", "posteddate"].some(
        (k) => h.includes(k)
      )
    );
    descIdx = headerCols.findIndex((h) =>
      [
        "description1",
        "description",
        "merchant",
        "name",
        "payee",
        "memo",
      ].some((k) => h.includes(k))
    );
    desc2Idx = headerCols.findIndex((h) => h === "description2" || h === "memo");
    if (desc2Idx === descIdx) desc2Idx = -1;

    amountIdx = headerCols.findIndex((h) =>
      ["cad$", "amount", "usd$", "value", "total"].some((k) => h.includes(k))
    );
    debitIdx = headerCols.findIndex((h) =>
      ["debit", "outflow", "withdrawal"].some((k) => h.includes(k))
    );
    creditIdx = headerCols.findIndex((h) =>
      ["credit", "inflow", "deposit"].some((k) => h.includes(k))
    );

    if (dateIdx === -1) dateIdx = 0;
    if (descIdx === -1) descIdx = 1;
    if (amountIdx === -1 && debitIdx === -1) amountIdx = 2;
  }

  const startRow = isHeaderless ? 0 : 1;
  const sameFileCounter = new Map<string, number>();
  const rows: ParsedStatementRow[] = [];

  for (let i = startRow; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length < 2) continue;

    const rawDate = cols[dateIdx] || "";
    const rawDescParts = [
      cols[descIdx] || "",
      desc2Idx !== -1 ? cols[desc2Idx] || "" : "",
    ]
      .map((s) => s.replace(/^["']|["']$/g, "").trim())
      .filter(Boolean);
    const rawDesc = rawDescParts.join(" ");

    if (!rawDate || !rawDesc) continue;

    let signedAmount = 0;
    if (debitIdx !== -1 && creditIdx !== -1) {
      const debitVal = Math.abs(parseAmountString(cols[debitIdx] || ""));
      const creditVal = Math.abs(parseAmountString(cols[creditIdx] || ""));
      signedAmount = debitVal > 0 ? -debitVal : creditVal;
    } else if (amountIdx !== -1) {
      signedAmount = parseAmountString(cols[amountIdx] || "");
    }

    const magnitude = Math.abs(signedAmount);
    if (magnitude === 0) continue;

    const date = normalizeDate(rawDate);
    const sanitizedDesc = sanitizeMerchantText(rawDesc);
    const txType = classifyTransactionType(
      sanitizedDesc,
      signedAmount,
      options.isCreditCardStatement
    );
    const matched = matchMerchantLocally(sanitizedDesc, txType, options.rules);

    const occurrenceKey = `${date}|${magnitude.toFixed(2)}|${sanitizedDesc.toUpperCase()}`;
    const occurrenceIdx = sameFileCounter.get(occurrenceKey) || 0;
    sameFileCounter.set(occurrenceKey, occurrenceIdx + 1);

    const dedupHash = computeDedupHash(
      date,
      magnitude,
      sanitizedDesc,
      occurrenceIdx
    );

    rows.push({
      date,
      amount: magnitude,
      txType,
      rawDescription: sanitizedDesc,
      cleanMerchant: matched.cleanMerchant,
      categoryId: matched.categoryId,
      isRecurring: matched.isRecurring,
      matchedByRule: matched.matchedByRule,
      dedupHash,
      isDuplicate: options.existingDedupHashes.has(dedupHash),
    });
  }

  return rows;
}

function parseOfxContent(
  content: string,
  options: {
    isCreditCardStatement: boolean;
    rules: MerchantRule[];
    existingDedupHashes: Set<string>;
  }
): ParsedStatementRow[] {
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  const sameFileCounter = new Map<string, number>();
  const rows: ParsedStatementRow[] = [];

  for (const block of blocks) {
    const dateMatch = block.match(/<DTPOSTED>([^\r\n<]+)/i);
    const amtMatch = block.match(/<TRNAMT>([^\r\n<]+)/i);
    const nameMatch = block.match(/<NAME>([^\r\n<]+)/i);
    const memoMatch = block.match(/<MEMO>([^\r\n<]+)/i);

    if (!dateMatch || !amtMatch) continue;
    const date = normalizeDate(dateMatch[1]);
    const signedAmount = parseAmountString(amtMatch[1]);
    const magnitude = Math.abs(signedAmount);
    if (magnitude === 0) continue;

    const rawDesc = [nameMatch?.[1], memoMatch?.[1]]
      .filter(Boolean)
      .join(" ")
      .trim();
    const sanitizedDesc = sanitizeMerchantText(rawDesc || "OFX Transaction");
    const txType = classifyTransactionType(
      sanitizedDesc,
      signedAmount,
      options.isCreditCardStatement
    );
    const matched = matchMerchantLocally(sanitizedDesc, txType, options.rules);

    const occurrenceKey = `${date}|${magnitude.toFixed(2)}|${sanitizedDesc.toUpperCase()}`;
    const occurrenceIdx = sameFileCounter.get(occurrenceKey) || 0;
    sameFileCounter.set(occurrenceKey, occurrenceIdx + 1);

    const dedupHash = computeDedupHash(
      date,
      magnitude,
      sanitizedDesc,
      occurrenceIdx
    );

    rows.push({
      date,
      amount: magnitude,
      txType,
      rawDescription: sanitizedDesc,
      cleanMerchant: matched.cleanMerchant,
      categoryId: matched.categoryId,
      isRecurring: matched.isRecurring,
      matchedByRule: matched.matchedByRule,
      dedupHash,
      isDuplicate: options.existingDedupHashes.has(dedupHash),
    });
  }

  return rows;
}
