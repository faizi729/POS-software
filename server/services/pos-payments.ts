import mongoose, { type ClientSession } from "mongoose";

import { EDC_PENDING_STATUSES } from "@/lib/constants/roles";
import { connectToDatabase } from "@/lib/db/connect";
import { orderPaymentStatus, remainingDuePaise, rupeesToPaise } from "@/lib/pos/payment-math";
import { Order, Payment } from "@/models";

/**
 * POS counter payments (Cash / Paytm EDC / Split) — the only place that moves money
 * onto an order. Every order write is ONE conditional update, so:
 *  - two cashiers can't overpay the same bill (the cap is checked inside the write);
 *  - a payment can only be counted once (the Payment status flip is the guard, and the
 *    flip + order update run in one transaction).
 */

const toId = (value: string) => new mongoose.Types.ObjectId(value);

/** Order total in paise, computed inside Mongo (prices are stored in rupees). */
const DUE_EXPR = { $round: [{ $multiply: [{ $ifNull: ["$pricing.grandTotal", 0] }, 100] }, 0] };
const PAID_EXPR = { $ifNull: ["$paidAmountPaise", 0] };
const PENDING_EXPR = { $ifNull: ["$pendingPaise", 0] };

/** After paid/pending change: derive paymentStatus, and close the order once fully paid. */
const DERIVE_STAGE = {
  $set: {
    paymentStatus: {
      $cond: [
        { $and: [{ $gt: [PAID_EXPR, 0] }, { $gte: [PAID_EXPR, DUE_EXPR] }] },
        "paid",
        { $cond: [{ $gt: [PAID_EXPR, 0] }, "partial", "unpaid"] }
      ]
    },
    status: {
      $cond: [{ $and: [{ $gt: [PAID_EXPR, 0] }, { $gte: [PAID_EXPR, DUE_EXPR] }] }, "completed", "$status"]
    },
    completedAt: {
      $cond: [
        { $and: [{ $gt: [PAID_EXPR, 0] }, { $gte: [PAID_EXPR, DUE_EXPR] }] },
        { $ifNull: ["$completedAt", "$$NOW"] },
        "$completedAt"
      ]
    },
    paidAt: {
      $cond: [
        { $and: [{ $gt: [PAID_EXPR, 0] }, { $gte: [PAID_EXPR, DUE_EXPR] }] },
        { $ifNull: ["$paidAt", "$$NOW"] },
        "$paidAt"
      ]
    }
  }
};

/** Orders that can still take money. */
function openOrderFilter(orderId: string, restaurantId: string) {
  return {
    _id: toId(orderId),
    restaurantId: toId(restaurantId),
    status: { $ne: "cancelled" },
    paymentStatus: { $nin: ["paid", "refunded"] }
  };
}

export class PaymentRuleError extends Error {
  constructor(
    message: string,
    public status = 409
  ) {
    super(message);
  }
}

/**
 * Atomically adds `amountPaise` as RECEIVED (cash) or RESERVED (EDC sent to machine),
 * only if received + reserved + amount <= total. Returns the updated order, or throws.
 */
export async function claimOnOrder(params: {
  orderId: string;
  restaurantId: string;
  amountPaise: number;
  as: "paid" | "pending";
  session?: ClientSession | null;
}) {
  const field = params.as === "paid" ? "paidAmountPaise" : "pendingPaise";
  const current = params.as === "paid" ? PAID_EXPR : PENDING_EXPR;
  const updated = await Order.findOneAndUpdate(
    {
      ...openOrderFilter(params.orderId, params.restaurantId),
      $expr: { $lte: [{ $add: [PAID_EXPR, PENDING_EXPR, params.amountPaise] }, DUE_EXPR] }
    },
    [{ $set: { [field]: { $add: [current, params.amountPaise] } } }, DERIVE_STAGE],
    { new: true, session: params.session ?? undefined }
  ).lean();
  if (!updated) {
    throw new PaymentRuleError("This bill was updated or is already paid — refresh and check the amount due");
  }
  return updated;
}

/** EDC attempt resolved as paid: move its reserved amount to received. */
async function settleReserved(orderId: string, restaurantId: string, amountPaise: number, session: ClientSession) {
  return Order.findOneAndUpdate(
    { _id: toId(orderId), restaurantId: toId(restaurantId) },
    [
      {
        $set: {
          pendingPaise: { $max: [0, { $subtract: [PENDING_EXPR, amountPaise] }] },
          paidAmountPaise: { $add: [PAID_EXPR, amountPaise] }
        }
      },
      DERIVE_STAGE
    ],
    { new: true, session }
  ).lean();
}

/** EDC attempt failed / cancelled: give the reserved amount back to "due". */
async function releaseReserved(orderId: string, restaurantId: string, amountPaise: number, session: ClientSession) {
  return Order.findOneAndUpdate(
    { _id: toId(orderId), restaurantId: toId(restaurantId) },
    [{ $set: { pendingPaise: { $max: [0, { $subtract: [PENDING_EXPR, amountPaise] }] } } }],
    { new: true, session }
  ).lean();
}

/** A successful payment that is later voided: take it back off the order. */
async function reverseReceived(orderId: string, restaurantId: string, amountPaise: number, session: ClientSession) {
  return Order.findOneAndUpdate(
    { _id: toId(orderId), restaurantId: toId(restaurantId) },
    [
      { $set: { paidAmountPaise: { $max: [0, { $subtract: [PAID_EXPR, amountPaise] }] } } },
      {
        $set: {
          paymentStatus: { $cond: [{ $gt: [PAID_EXPR, 0] }, "partial", "unpaid"] },
          status: { $cond: [{ $eq: ["$status", "completed"] }, "placed", "$status"] },
          paidAt: null
        }
      }
    ],
    { new: true, session }
  ).lean();
}

export type EdcTransition = "completed" | "failed" | "cancelled" | "unknown" | "sent_to_device" | "voided";

/**
 * Moves an EDC Payment to its next state and applies the money side effect EXACTLY once.
 * The Payment update is conditional on its current state, so a second poll that sees the
 * same SUCCESS matches nothing and changes nothing.
 */
export async function transitionEdcPayment(params: {
  paymentId: string;
  restaurantId: string;
  to: EdcTransition;
  fields?: Record<string, unknown>;
}) {
  await connectToDatabase();
  const session = await mongoose.startSession();
  try {
    let result: { changed: boolean; payment: Record<string, any> | null } = { changed: false, payment: null };
    await session.withTransaction(async () => {
      const pending = [...EDC_PENDING_STATUSES];
      const from = params.to === "voided" ? ["completed"] : pending;
      const set: Record<string, unknown> = { ...(params.fields ?? {}), lastCheckedAt: new Date() };
      const unset: Record<string, 1> = {};

      if (params.to === "voided") {
        set.status = "cancelled";
        set.voidedAt = new Date();
      } else {
        set.status = params.to;
        if (params.to === "completed") set.paidAt = new Date();
      }
      // The terminal lock is released only when the attempt is finished for good.
      // "unknown" keeps it, so no new sale can fire while the old one is unresolved.
      if (params.to === "completed" || params.to === "failed" || params.to === "cancelled") unset.pendingTid = 1;

      const payment = await Payment.findOneAndUpdate(
        {
          _id: toId(params.paymentId),
          restaurantId: toId(params.restaurantId),
          method: "paytm_edc",
          status: { $in: from }
        },
        { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { new: true, session }
      ).lean();

      if (!payment) {
        result = { changed: false, payment: null };
        return;
      }

      const amount = Number(payment.amountPaise ?? rupeesToPaise(payment.amount));
      const orderId = String(payment.orderId);
      if (params.to === "completed") await settleReserved(orderId, params.restaurantId, amount, session);
      if (params.to === "failed" || params.to === "cancelled") {
        await releaseReserved(orderId, params.restaurantId, amount, session);
      }
      if (params.to === "voided") await reverseReceived(orderId, params.restaurantId, amount, session);
      result = { changed: true, payment };
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export type PaymentSummary = {
  orderId: string;
  orderNumber: string;
  totalPaise: number;
  paidPaise: number;
  pendingPaise: number;
  remainingPaise: number;
  paymentStatus: string;
  payments: Array<{
    id: string;
    method: string;
    status: string;
    amountPaise: number;
    tenderedPaise?: number;
    changePaise?: number;
    reference: string;
    resultMsg: string;
    attemptNo?: number;
    createdAt?: string;
    paidAt?: string;
  }>;
};

/** Payments + totals for one order (what the payment dialog and receipt show). */
export async function getPaymentSummary(orderId: string, restaurantId: string): Promise<PaymentSummary | null> {
  await connectToDatabase();
  const order = await Order.findOne({ _id: toId(orderId), restaurantId: toId(restaurantId) })
    .select("orderNumber pricing.grandTotal paidAmountPaise pendingPaise paymentStatus")
    .lean();
  if (!order) return null;

  const rows = await Payment.find({ orderId: toId(orderId), restaurantId: toId(restaurantId) })
    .sort({ createdAt: 1 })
    .lean();

  const totalPaise = rupeesToPaise(order.pricing?.grandTotal);
  // Orders paid before this feature have legacy rows only — fall back to summing them.
  const legacyPaid = rows
    .filter((row) => row.status === "completed")
    .reduce((sum, row) => sum + Number(row.amountPaise ?? rupeesToPaise(row.amount)), 0);
  const paidPaise = Math.max(Number(order.paidAmountPaise ?? 0), legacyPaid);
  const pendingPaise = Number(order.pendingPaise ?? 0);
  const settledElsewhere = order.paymentStatus === "paid" && paidPaise < totalPaise; // room charge / NC

  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    totalPaise,
    paidPaise,
    pendingPaise,
    remainingPaise: settledElsewhere ? 0 : remainingDuePaise(totalPaise, paidPaise, pendingPaise),
    paymentStatus: order.paymentStatus ?? orderPaymentStatus(paidPaise, totalPaise),
    payments: rows.map((row) => ({
      id: String(row._id),
      method: row.method,
      status: row.status ?? "completed",
      amountPaise: Number(row.amountPaise ?? rupeesToPaise(row.amount)),
      tenderedPaise: row.tenderedPaise ?? undefined,
      changePaise: row.changePaise ?? undefined,
      reference: row.paytmTxnRef || row.retrievalReferenceNo || row.reference || "",
      resultMsg: row.resultMsg ?? "",
      attemptNo: row.attemptNo ?? undefined,
      createdAt: row.createdAt?.toISOString?.(),
      paidAt: row.paidAt?.toISOString?.()
    }))
  };
}

/**
 * Rebuilds paidAmountPaise / pendingPaise for one order from its Payment rows.
 * Idempotent; used by the legacy payment path and the migration. Never touches an
 * order that has no rows (room-charged / NC bills are paid without a Payment row).
 */
export async function recomputeOrderPayments(orderId: string, restaurantId: string) {
  const rows = await Payment.find({ orderId: toId(orderId), restaurantId: toId(restaurantId) })
    .select("status amount amountPaise")
    .lean();
  if (!rows.length) return null;
  const paid = rows
    .filter((row) => row.status === "completed")
    .reduce((sum, row) => sum + Number(row.amountPaise ?? rupeesToPaise(row.amount)), 0);
  const pending = rows
    .filter((row) => (EDC_PENDING_STATUSES as readonly string[]).includes(String(row.status)))
    .reduce((sum, row) => sum + Number(row.amountPaise ?? rupeesToPaise(row.amount)), 0);
  return Order.updateOne(
    { _id: toId(orderId), restaurantId: toId(restaurantId) },
    { $set: { paidAmountPaise: paid, pendingPaise: pending } }
  );
}
