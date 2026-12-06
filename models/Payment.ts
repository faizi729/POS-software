import { InferSchemaType, Model, Schema, model, models } from "mongoose";

import { ALL_PAYMENT_STATUSES } from "@/lib/constants/roles";

const paymentSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    /** Rupees — kept for every existing report/dashboard query. Mirrors amountPaise. */
    amount: { type: Number, required: true, min: 0 },
    /** Exact amount in integer paise (source of truth for POS counter payments). */
    amountPaise: { type: Number, min: 0 },
    method: { type: String, enum: ["cash", "card", "upi", "wallet", "paytm_edc"], required: true },
    /**
     * "completed" = money received (legacy name, what every report sums).
     * initiated / sent_to_device / unknown = EDC still in flight — never counted as paid.
     */
    status: {
      type: String,
      enum: ALL_PAYMENT_STATUSES,
      default: "completed"
    },
    reference: { type: String, trim: true },
    receivedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    paidAt: Date,

    // ── Cash ──
    tenderedPaise: { type: Number, min: 0 },
    changePaise: { type: Number, min: 0 },

    // ── Paytm EDC (no card data is ever stored) ──
    merchantTransactionId: { type: String, trim: true },
    paytmTid: { type: String, trim: true },
    /** Set ONLY while this EDC attempt is unresolved — unique, so one pending sale per terminal. */
    pendingTid: { type: String, trim: true },
    attemptNo: { type: Number, min: 1 },
    /** Exact transactionDateTime sent in the Sale request — Status Enquiry / Void need it back. */
    transactionDateTime: { type: String, trim: true },
    resultStatus: { type: String, trim: true },
    resultCode: { type: String, trim: true },
    resultCodeId: { type: String, trim: true },
    resultMsg: { type: String, trim: true },
    /** Paytm acquirementId / bank RRN — shown on the bill as the EDC reference. */
    paytmTxnRef: { type: String, trim: true },
    retrievalReferenceNo: { type: String, trim: true },
    payMethod: { type: String, trim: true },
    /** Last Paytm response with card-ish fields stripped (see sanitizePaytmResponse). */
    rawResponse: { type: Schema.Types.Mixed },
    lastCheckedAt: Date,
    /** Void sent to Paytm and awaiting confirmation (prevents a second void request). */
    voidRequestedAt: Date,
    voidedAt: Date
  },
  { timestamps: true }
);

paymentSchema.index({ restaurantId: 1, orderId: 1 });
paymentSchema.index({ restaurantId: 1, paidAt: -1 });
paymentSchema.index({ restaurantId: 1, method: 1, paidAt: -1 });
paymentSchema.index({ restaurantId: 1, status: 1, paidAt: -1 });
paymentSchema.index(
  { merchantTransactionId: 1 },
  { unique: true, partialFilterExpression: { merchantTransactionId: { $type: "string" } } }
);
paymentSchema.index(
  { pendingTid: 1 },
  { unique: true, partialFilterExpression: { pendingTid: { $type: "string" } } }
);

export type PaymentDocument = InferSchemaType<typeof paymentSchema>;
export const Payment: Model<PaymentDocument> =
  models.Payment || model("Payment", paymentSchema);
