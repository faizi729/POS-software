/**
 * POS counter payments — pure helpers (no DB, no network) so they are unit-testable.
 * All money here is integer PAISE. Order prices are still rupees elsewhere in the app;
 * convert once at the boundary with rupeesToPaise().
 */

export type Paise = number;

export function rupeesToPaise(rupees: number | null | undefined): Paise {
  return Math.round((Number(rupees) || 0) * 100);
}

export function paiseToRupees(paise: number | null | undefined): number {
  return Math.round(Number(paise) || 0) / 100;
}

export function isWholePaise(value: unknown): value is Paise {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** What is still collectable: total − received − amount already sent to the EDC machine. */
export function remainingDuePaise(duePaise: Paise, paidPaise: Paise, pendingPaise = 0): Paise {
  return Math.max(0, Math.round(duePaise) - Math.round(paidPaise) - Math.round(pendingPaise));
}

export type OrderPaymentStatus = "unpaid" | "partial" | "paid";

/** Paid only when successful payments cover the whole total. */
export function orderPaymentStatus(paidPaise: Paise, duePaise: Paise): OrderPaymentStatus {
  if (duePaise <= 0) return paidPaise > 0 ? "paid" : "unpaid";
  if (paidPaise <= 0) return "unpaid";
  return paidPaise >= duePaise ? "paid" : "partial";
}

export type AmountCheck = { ok: true } | { ok: false; error: string };

/** A new payment must be a whole, positive number of paise and never exceed what is due. */
export function checkPaymentAmount(amountPaise: unknown, remainingPaise: Paise): AmountCheck {
  if (!isWholePaise(amountPaise) || amountPaise <= 0) {
    return { ok: false, error: "Enter an amount greater than zero" };
  }
  if (remainingPaise <= 0) return { ok: false, error: "Nothing is due on this bill" };
  if (amountPaise > remainingPaise) {
    return { ok: false, error: `Amount is more than the ₹${paiseToRupees(remainingPaise).toFixed(2)} due` };
  }
  return { ok: true };
}

/**
 * Split (EDC + cash): the cashier types one side, the other is the remainder.
 * Both sides must be > 0 and add up to exactly the remaining due.
 */
export function splitRemainder(
  remainingPaise: Paise,
  enteredPaise: Paise
): { ok: true; otherPaise: Paise } | { ok: false; error: string } {
  if (!isWholePaise(enteredPaise) || enteredPaise <= 0) {
    return { ok: false, error: "Enter an amount greater than zero" };
  }
  if (enteredPaise >= remainingPaise) {
    return { ok: false, error: "A split needs both parts — this covers the whole bill" };
  }
  return { ok: true, otherPaise: remainingPaise - enteredPaise };
}

/** Cash: change to hand back. Tendered may be blank (exact cash). */
export function cashChange(
  amountPaise: Paise,
  tenderedPaise?: Paise | null
): { ok: true; changePaise: Paise } | { ok: false; error: string } {
  if (tenderedPaise === undefined || tenderedPaise === null) return { ok: true, changePaise: 0 };
  if (!isWholePaise(tenderedPaise)) return { ok: false, error: "Invalid cash received" };
  if (tenderedPaise < amountPaise) return { ok: false, error: "Cash received is less than the amount" };
  return { ok: true, changePaise: tenderedPaise - amountPaise };
}

/* ───────────────────────── Paytm EDC ───────────────────────── */

/** Paytm wants `yyyy-MM-dd HH:mm:ss` in IST. */
export function istTimestamp(date: Date = new Date()): string {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())} ` +
    `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}`
  );
}

/** Alphanumeric, 8–32 chars, unique per attempt: order number + attempt + random tail. */
export function makeMerchantTransactionId(orderNumber: string, attemptNo: number, random: string): string {
  const base = String(orderNumber).replace(/[^A-Za-z0-9]/g, "").slice(-14) || "ORD";
  const tail = String(random).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const id = `${base}A${attemptNo}${tail}`.slice(0, 32);
  return id.length >= 8 ? id : id.padEnd(8, "0");
}

/** merchantReferenceNo: ≤ 32 chars, shown on the machine. */
export function makeMerchantReferenceNo(orderNumber: string): string {
  return String(orderNumber).replace(/[^A-Za-z0-9-]/g, "").slice(0, 32);
}

export type PaytmResultInfo = {
  resultStatus?: string | null;
  resultCodeId?: string | null;
  resultCode?: string | null;
  resultMsg?: string | null;
};

/** Our view of one EDC attempt. "completed" is the stored name for SUCCESS. */
export type EdcState = "sent_to_device" | "completed" | "failed" | "unknown";

const up = (value: unknown) => String(value ?? "").trim().toUpperCase();

/**
 * Sale API response → state. "A"/0009 only means the machine ACCEPTED the request —
 * the customer has not paid yet, so it maps to sent_to_device, never to paid.
 */
export function mapSaleResponse(info: PaytmResultInfo | null | undefined): {
  state: "sent_to_device" | "failed";
  terminalBusy: boolean;
  message: string;
} {
  const codeId = up(info?.resultCodeId);
  const status = up(info?.resultStatus);
  const message = String(info?.resultMsg ?? info?.resultCode ?? "").trim();
  if (codeId === "0009" || (status === "A" && (codeId === "" || codeId === "0009"))) {
    return { state: "sent_to_device", terminalBusy: false, message: message || "Sent to the machine" };
  }
  const known: Record<string, string> = {
    "0333": "Another payment is already pending on this machine",
    "0233": "Duplicate transaction id — retry",
    "0007": "The EDC machine is not active",
    "0330": "Checksum rejected — check the Paytm merchant key",
    "0012": "Paytm system error — try again",
    "0002": "Paytm rejected the request parameters",
    "9001": "Paytm merchant configuration error",
    "0902": "Merchant is blocked on Paytm",
    "0022": "Merchant is blocked on Paytm"
  };
  return {
    state: "failed",
    terminalBusy: codeId === "0333",
    message: known[codeId] ?? (message || "Paytm declined the request")
  };
}

/**
 * Status Enquiry response → state. Deliberately strict: only an explicit SUCCESS is paid;
 * anything we can't classify is "unknown" (never paid, never auto-retried).
 */
export function mapStatusResponse(info: PaytmResultInfo | null | undefined): { state: EdcState; message: string } {
  const codeId = up(info?.resultCodeId);
  const status = up(info?.resultStatus);
  const code = up(info?.resultCode);
  const message = String(info?.resultMsg ?? info?.resultCode ?? "").trim();

  const isSuccess = codeId === "0000" || status === "S" || (code === "SUCCESS" && (codeId === "00" || codeId === ""));
  if (isSuccess) return { state: "completed", message: message || "Payment successful" };

  if (["0010", "0030", "0009"].includes(codeId) || status === "U" || status === "A" || code === "PENDING") {
    return { state: "sent_to_device", message: message || "Waiting for the customer on the machine" };
  }

  // Only the documented "sale txn has failed" code is a definite failure.
  if (codeId === "0011") {
    return { state: "failed", message: message || "The payment failed on the machine" };
  }

  // 0012 (server error), 0330 (checksum), 0404 (txn not found yet), anything new → unknown.
  return { state: "unknown", message: message || "Could not confirm the payment status" };
}

/** Keep only reference/status fields from a Paytm response — never card numbers. */
export function sanitizePaytmResponse(raw: unknown): Record<string, unknown> {
  const body = (raw as { body?: Record<string, unknown> } | null)?.body ?? {};
  const pick = [
    "merchantTransactionId",
    "merchantReferenceNo",
    "merchantRefereneceNo",
    "transactionAmount",
    "transactionDateTime",
    "acquirementId",
    "retrievalReferenceNo",
    "authCode",
    "payMethod",
    "issuingBankName",
    "bankResponseCode",
    "bankResponseMessage",
    "cardType",
    "cardScheme",
    "resultInfo"
  ];
  const out: Record<string, unknown> = {};
  for (const key of pick) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

/** Status Enquiry with event=VOID → state of the void request. */
export function mapVoidStatusResponse(info: PaytmResultInfo | null | undefined): {
  state: "voided" | "pending" | "failed" | "unknown";
  message: string;
} {
  const codeId = up(info?.resultCodeId);
  const status = up(info?.resultStatus);
  const code = up(info?.resultCode);
  const message = String(info?.resultMsg ?? info?.resultCode ?? "").trim();
  if (codeId === "0000" || status === "S" || (code === "SUCCESS" && (codeId === "00" || codeId === ""))) {
    return { state: "voided", message: message || "Payment voided" };
  }
  if (codeId === "0090") return { state: "failed", message: message || "Paytm could not void this payment" };
  if (["0010", "0030", "0009", "0180"].includes(codeId) || status === "U" || status === "A") {
    return { state: "pending", message: message || "Void is being processed" };
  }
  return { state: "unknown", message: message || "Could not confirm the void" };
}

/** Void response (the request itself). */
export function mapVoidResponse(info: PaytmResultInfo | null | undefined): { accepted: boolean; message: string } {
  const codeId = up(info?.resultCodeId);
  const status = up(info?.resultStatus);
  const message = String(info?.resultMsg ?? info?.resultCode ?? "").trim();
  if (codeId === "0009" || status === "A" || status === "ACCEPTED_SUCCESS") {
    return { accepted: true, message: message || "Void sent to Paytm" };
  }
  const known: Record<string, string> = {
    "0182": "A void is already in progress on this machine",
    "0007": "The EDC machine is not active",
    "0330": "Checksum rejected — check the Paytm merchant key",
    "0012": "Paytm system error — try again",
    "0002": "Paytm rejected the void request"
  };
  return { accepted: false, message: known[codeId] ?? (message || "Paytm declined the void") };
}

/** IST calendar day, for Paytm's "same day" void rule. */
export function istDay(date: Date): string {
  return istTimestamp(date).slice(0, 10);
}
