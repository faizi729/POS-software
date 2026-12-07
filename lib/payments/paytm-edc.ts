/**
 * Paytm EDC — Wireless (cloud) ECR integration. SERVER ONLY.
 *
 * Endpoints (relative to PAYTM_POS_BASE_URL; staging first, never hard-coded):
 *   Sale            POST /ecr/payment/request
 *   Status Enquiry  POST /ecr/V2/payment/status
 *   Void            POST /ecr/void
 *
 * Every request is { head: { requestTimeStamp, channelId, checksum, version? }, body }.
 * The checksum is PaytmChecksum.generateSignature(<exact JSON string of body>, merchantKey)
 * and the SAME string is what we send — we serialize once and splice it into the payload.
 *
 * Secrets (merchant key, MID, TID) are never logged and never leave the server.
 */
import PaytmChecksum from "paytmchecksum";

import { istTimestamp, type PaytmResultInfo } from "@/lib/pos/payment-math";

if (typeof window !== "undefined") {
  throw new Error("paytm-edc is server-only");
}

export type PaytmConfig = {
  baseUrl: string;
  mid: string;
  tid: string;
  channelId: string;
  merchantKey: string;
  version?: string;
};

/**
 * Reads config from env; null (feature OFF) unless PAYTM_EDC_ENABLED=true AND every
 * required value is present. Paused by default — the counter uses Cash / UPI / Card.
 */
export function readPaytmConfig(env: Record<string, string | undefined> = process.env): PaytmConfig | null {
  if ((env.PAYTM_EDC_ENABLED ?? "").trim().toLowerCase() !== "true") return null;
  const baseUrl = (env.PAYTM_POS_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const mid = (env.PAYTM_MID ?? "").trim();
  const tid = (env.PAYTM_TID ?? "").trim();
  const channelId = (env.PAYTM_CHANNEL_ID ?? "").trim();
  const merchantKey = (env.PAYTM_MERCHANT_KEY ?? "").trim();
  if (!baseUrl || !mid || !tid || !channelId || !merchantKey) return null;
  return { baseUrl, mid, tid, channelId, merchantKey, version: (env.PAYTM_POS_VERSION ?? "").trim() || undefined };
}

export type PaytmCallResult = {
  /** false = no usable answer (network error / timeout / non-JSON). Treat as UNKNOWN, never as failed. */
  reached: boolean;
  httpStatus?: number;
  resultInfo: PaytmResultInfo | null;
  body: Record<string, unknown> | null;
  raw: unknown;
  error?: string;
};

type Deps = {
  fetchImpl?: typeof fetch;
  sign?: (bodyJson: string, key: string) => Promise<string>;
  now?: () => Date;
  timeoutMs?: number;
};

export function createPaytmEdcClient(config: PaytmConfig, deps: Deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sign = deps.sign ?? ((bodyJson: string, key: string) => PaytmChecksum.generateSignature(bodyJson, key));
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? 20_000;

  async function post(path: string, body: Record<string, unknown>, channelRequired = true): Promise<PaytmCallResult> {
    const bodyJson = JSON.stringify(body);
    let checksum: string;
    try {
      checksum = await sign(bodyJson, config.merchantKey);
    } catch {
      return { reached: false, resultInfo: null, body: null, raw: null, error: "Could not sign the request" };
    }
    const head: Record<string, string> = { requestTimeStamp: istTimestamp(now()), checksum };
    if (channelRequired || config.channelId) head.channelId = config.channelId;
    if (config.version) head.version = config.version;
    // Splice the exact signed body string in — never re-serialize it.
    const payload = `{"head":${JSON.stringify(head)},"body":${bodyJson}}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${config.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        signal: controller.signal,
        cache: "no-store"
      });
      const json = (await res.json().catch(() => null)) as { body?: Record<string, unknown> } | null;
      const resBody = (json?.body ?? null) as Record<string, unknown> | null;
      const resultInfo = (resBody?.resultInfo ?? null) as PaytmResultInfo | null;
      if (!json || !resultInfo) {
        return { reached: false, httpStatus: res.status, resultInfo: null, body: resBody, raw: json, error: `Unexpected Paytm response (HTTP ${res.status})` };
      }
      return { reached: true, httpStatus: res.status, resultInfo, body: resBody, raw: json };
    } catch (error) {
      const aborted = (error as { name?: string })?.name === "AbortError";
      return { reached: false, resultInfo: null, body: null, raw: null, error: aborted ? "Paytm did not answer in time" : "Could not reach Paytm" };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    tid: config.tid,

    /** Sends the bill to the machine. A positive answer means ACCEPTED, not paid. */
    sale(input: {
      merchantTransactionId: string;
      merchantReferenceNo: string;
      amountPaise: number;
      transactionDateTime: string;
    }) {
      return post("/ecr/payment/request", {
        paytmMid: config.mid,
        paytmTid: config.tid,
        transactionDateTime: input.transactionDateTime,
        merchantTransactionId: input.merchantTransactionId,
        merchantReferenceNo: input.merchantReferenceNo,
        transactionAmount: String(Math.round(input.amountPaise))
      });
    },

    /** Status of a sale (or of its void when event = "VOID"). */
    status(input: { merchantTransactionId: string; transactionDateTime: string; event?: "VOID" }) {
      return post(
        "/ecr/V2/payment/status",
        {
          paytmMid: config.mid,
          paytmTid: config.tid,
          transactionDateTime: input.transactionDateTime,
          merchantTransactionId: input.merchantTransactionId,
          ...(input.event ? { event: input.event } : {})
        },
        false
      );
    },

    /** Same-day cancel of a SUCCESSFUL sale. */
    void(input: { merchantTransactionId: string; transactionDateTime: string }) {
      return post("/ecr/void", {
        paytmMid: config.mid,
        paytmTid: config.tid,
        merchantTransactionId: input.merchantTransactionId,
        transactionDateTime: input.transactionDateTime
      });
    }
  };
}

export type PaytmEdcClient = ReturnType<typeof createPaytmEdcClient>;

/** The app's client, or null when Paytm EDC is not configured. */
export function getPaytmEdcClient(): PaytmEdcClient | null {
  const config = readPaytmConfig();
  return config ? createPaytmEdcClient(config) : null;
}
