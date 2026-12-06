import crypto from "node:crypto";
import mongoose from "mongoose";

import { EDC_PENDING_STATUSES } from "@/lib/constants/roles";
import { connectToDatabase } from "@/lib/db/connect";
import type { PaytmEdcClient } from "@/lib/payments/paytm-edc";
import {
  checkPaymentAmount,
  istDay,
  istTimestamp,
  makeMerchantReferenceNo,
  makeMerchantTransactionId,
  mapSaleResponse,
  mapStatusResponse,
  mapVoidResponse,
  mapVoidStatusResponse,
  paiseToRupees,
  remainingDuePaise,
  rupeesToPaise,
  sanitizePaytmResponse
} from "@/lib/pos/payment-math";
import { Order, Payment } from "@/models";
import { trackOrderPayment } from "@/server/services/crm-service";
import { PaymentRuleError, claimOnOrder, transitionEdcPayment } from "@/server/services/pos-payments";

/** After this long without a final answer the attempt becomes "unknown" (still never paid). */
export const EDC_TIMEOUT_MS = 150_000;

const isPending = (status: unknown) => (EDC_PENDING_STATUSES as readonly string[]).includes(String(status));

function resultFields(info: { resultStatus?: string | null; resultCodeId?: string | null; resultCode?: string | null; resultMsg?: string | null } | null, message: string) {
  return {
    resultStatus: info?.resultStatus ?? undefined,
    resultCodeId: info?.resultCodeId ?? undefined,
    resultCode: info?.resultCode ?? undefined,
    resultMsg: message
  };
}

export type EdcAttemptView = {
  id: string;
  status: string;
  amountPaise: number;
  attemptNo: number;
  message: string;
  reference: string;
  createdAt?: string;
};

function view(payment: Record<string, any>): EdcAttemptView {
  return {
    id: String(payment._id),
    status: String(payment.status),
    amountPaise: Number(payment.amountPaise ?? rupeesToPaise(payment.amount)),
    attemptNo: Number(payment.attemptNo ?? 1),
    message: String(payment.resultMsg ?? ""),
    reference: String(payment.paytmTxnRef || payment.retrievalReferenceNo || ""),
    createdAt: payment.createdAt?.toISOString?.()
  };
}

/** Sends `amountPaise` of the bill to the Paytm machine. Never marks anything paid. */
export async function startEdcPayment(params: {
  client: PaytmEdcClient;
  orderId: string;
  restaurantId: string;
  userId: string;
  amountPaise: number;
}): Promise<EdcAttemptView> {
  await connectToDatabase();
  const { client, orderId, restaurantId } = params;

  const order = await Order.findOne({ _id: orderId, restaurantId })
    .select("orderNumber status paymentStatus pricing.grandTotal paidAmountPaise pendingPaise")
    .lean();
  if (!order) throw new PaymentRuleError("Order not found", 404);
  if (order.status === "cancelled") throw new PaymentRuleError("Order is cancelled");
  if (order.paymentStatus === "paid") throw new PaymentRuleError("This bill is already paid");

  const remaining = remainingDuePaise(
    rupeesToPaise(order.pricing?.grandTotal),
    Number(order.paidAmountPaise ?? 0),
    Number(order.pendingPaise ?? 0)
  );
  const amountOk = checkPaymentAmount(params.amountPaise, remaining);
  if (!amountOk.ok) throw new PaymentRuleError(amountOk.error, 422);

  const attemptNo = (await Payment.countDocuments({ orderId, restaurantId, method: "paytm_edc" })) + 1;
  const merchantTransactionId = makeMerchantTransactionId(
    order.orderNumber,
    attemptNo,
    crypto.randomBytes(4).toString("hex")
  );
  const transactionDateTime = istTimestamp();

  // Reserve the amount and take the terminal lock together.
  let paymentId = "";
  const dbSession = await mongoose.startSession();
  try {
    await dbSession.withTransaction(async () => {
      await claimOnOrder({ orderId, restaurantId, amountPaise: params.amountPaise, as: "pending", session: dbSession });
      const [created] = await Payment.create(
        [
          {
            restaurantId,
            orderId,
            method: "paytm_edc",
            status: "initiated",
            amount: paiseToRupees(params.amountPaise),
            amountPaise: params.amountPaise,
            receivedBy: params.userId,
            merchantTransactionId,
            transactionDateTime,
            paytmTid: client.tid,
            pendingTid: client.tid,
            attemptNo
          }
        ],
        { session: dbSession }
      );
      paymentId = String(created._id);
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      throw new PaymentRuleError(
        "Another Paytm payment is still pending on the machine — finish or check that one first"
      );
    }
    throw error;
  } finally {
    await dbSession.endSession();
  }

  const sale = await client.sale({
    merchantTransactionId,
    merchantReferenceNo: makeMerchantReferenceNo(order.orderNumber),
    amountPaise: params.amountPaise,
    transactionDateTime
  });

  if (!sale.reached) {
    // The request may still have reached the machine — hold the lock, ask Paytm later.
    const res = await transitionEdcPayment({
      paymentId,
      restaurantId,
      to: "unknown",
      fields: { resultMsg: sale.error ?? "No answer from Paytm", rawResponse: sanitizePaytmResponse(sale.raw) }
    });
    return view(res.payment ?? (await Payment.findById(paymentId).lean())!);
  }

  const mapped = mapSaleResponse(sale.resultInfo);
  const res = await transitionEdcPayment({
    paymentId,
    restaurantId,
    to: mapped.state,
    fields: { ...resultFields(sale.resultInfo, mapped.message), rawResponse: sanitizePaytmResponse(sale.raw) }
  });
  return view(res.payment ?? (await Payment.findById(paymentId).lean())!);
}

/**
 * Asks Paytm where the attempt is and applies it. Safe to call any number of times:
 * a finished attempt is returned as-is without calling Paytm, and the paid amount is
 * added only by the single status flip inside transitionEdcPayment.
 */
export async function checkEdcPayment(params: {
  client: PaytmEdcClient;
  orderId: string;
  restaurantId: string;
  paymentId: string;
}): Promise<EdcAttemptView> {
  await connectToDatabase();
  const payment = await Payment.findOne({
    _id: params.paymentId,
    orderId: params.orderId,
    restaurantId: params.restaurantId,
    method: "paytm_edc"
  }).lean();
  if (!payment) throw new PaymentRuleError("Payment not found", 404);
  if (!isPending(payment.status)) return view(payment);

  const timedOut = Date.now() - new Date(payment.createdAt as unknown as Date).getTime() > EDC_TIMEOUT_MS;
  const status = await params.client.status({
    merchantTransactionId: String(payment.merchantTransactionId),
    transactionDateTime: String(payment.transactionDateTime)
  });

  const apply = async (to: "completed" | "failed" | "unknown" | "sent_to_device", fields: Record<string, unknown>) => {
    const res = await transitionEdcPayment({ paymentId: params.paymentId, restaurantId: params.restaurantId, to, fields });
    if (res.changed && to === "completed") {
      trackOrderPayment(params.orderId, params.restaurantId).catch((err) => console.error("[crm] tracking failed:", err));
    }
    return view(res.payment ?? (await Payment.findById(params.paymentId).lean())!);
  };

  if (!status.reached) {
    if (timedOut && payment.status !== "unknown") {
      return apply("unknown", { resultMsg: status.error ?? "No answer from Paytm" });
    }
    return view(payment);
  }

  const mapped = mapStatusResponse(status.resultInfo);
  const fields: Record<string, unknown> = {
    ...resultFields(status.resultInfo, mapped.message),
    rawResponse: sanitizePaytmResponse(status.raw)
  };

  if (mapped.state === "completed") {
    // Only accept a success that is for THIS attempt and THIS amount.
    const body = status.body ?? {};
    const sameTxn = String(body.merchantTransactionId ?? payment.merchantTransactionId) === payment.merchantTransactionId;
    const reportedAmount = body.transactionAmount;
    const sameAmount = reportedAmount === undefined || String(reportedAmount) === String(payment.amountPaise);
    if (!sameTxn || !sameAmount) {
      return apply("unknown", { ...fields, resultMsg: "Paytm reported a different amount/transaction — check the machine" });
    }
    return apply("completed", {
      ...fields,
      paytmTxnRef: body.acquirementId ? String(body.acquirementId) : undefined,
      retrievalReferenceNo: body.retrievalReferenceNo ? String(body.retrievalReferenceNo) : undefined,
      payMethod: body.payMethod ? String(body.payMethod) : undefined,
      reference: body.retrievalReferenceNo ? String(body.retrievalReferenceNo) : payment.merchantTransactionId
    });
  }

  if (mapped.state === "failed") return apply("failed", fields);

  if (mapped.state === "sent_to_device") {
    // Still waiting on the customer. Past the timeout it becomes "unknown" (still not paid).
    if (timedOut && payment.status !== "unknown") {
      return apply("unknown", { ...fields, resultMsg: "No result from the machine yet — check the machine, then Check status" });
    }
    if (payment.status === "initiated") return apply("sent_to_device", fields);
    return view(payment);
  }

  // Unclassified answer.
  if (payment.status !== "unknown") return apply("unknown", fields);
  return view(payment);
}

/**
 * Same-day void of a SUCCESSFUL EDC payment (owner/manager). The money comes off the
 * bill only after Paytm confirms the void via Status Enquiry (event=VOID).
 */
export async function voidEdcPayment(params: {
  client: PaytmEdcClient;
  orderId: string;
  restaurantId: string;
  paymentId: string;
}): Promise<EdcAttemptView & { voidState: "voided" | "pending" | "failed" | "unknown" }> {
  await connectToDatabase();
  const payment = await Payment.findOne({
    _id: params.paymentId,
    orderId: params.orderId,
    restaurantId: params.restaurantId,
    method: "paytm_edc"
  }).lean();
  if (!payment) throw new PaymentRuleError("Payment not found", 404);
  if (isPending(payment.status)) {
    throw new PaymentRuleError(
      "This payment is still waiting on the machine — press Cancel on the Paytm machine, then Check status"
    );
  }
  if (payment.status === "cancelled" && payment.voidedAt) return { ...view(payment), voidState: "voided" };
  if (payment.status !== "completed") throw new PaymentRuleError("Only a successful Paytm payment can be voided");
  if (!payment.paidAt || istDay(new Date(payment.paidAt)) !== istDay(new Date())) {
    throw new PaymentRuleError("Paytm only allows voiding a payment on the same day");
  }

  const ids = {
    merchantTransactionId: String(payment.merchantTransactionId),
    transactionDateTime: String(payment.transactionDateTime)
  };

  if (!payment.voidRequestedAt) {
    const res = await params.client.void(ids);
    if (res.reached) {
      const mapped = mapVoidResponse(res.resultInfo);
      if (!mapped.accepted) throw new PaymentRuleError(mapped.message, 502);
    }
    // Reached-and-accepted, or no answer (it may still have arrived): confirm via status next.
    await Payment.updateOne({ _id: payment._id, voidRequestedAt: { $exists: false } }, { $set: { voidRequestedAt: new Date() } });
  }

  const status = await params.client.status({ ...ids, event: "VOID" });
  if (!status.reached) return { ...view(payment), voidState: "unknown", message: status.error ?? "Could not confirm the void yet" };

  const mapped = mapVoidStatusResponse(status.resultInfo);
  if (mapped.state === "voided") {
    const res = await transitionEdcPayment({
      paymentId: params.paymentId,
      restaurantId: params.restaurantId,
      to: "voided",
      fields: { ...resultFields(status.resultInfo, mapped.message), rawResponse: sanitizePaytmResponse(status.raw) }
    });
    return { ...view(res.payment ?? (await Payment.findById(params.paymentId).lean())!), voidState: "voided" };
  }
  if (mapped.state === "failed") {
    // Allow a fresh void request later.
    await Payment.updateOne({ _id: payment._id }, { $unset: { voidRequestedAt: 1 } });
  }
  return { ...view(payment), voidState: mapped.state, message: mapped.message };
}
