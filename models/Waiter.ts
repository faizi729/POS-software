import { InferSchemaType, Model, Schema, model, models } from "mongoose";

/**
 * Floor staff who take orders. Identity only — no login: the POS asks "who is
 * taking this order?", remembers the answer on that device, and stamps it on the
 * order (shared phones are passed between waiters, so it must be changeable).
 */
const waiterSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" }
  },
  { timestamps: true }
);

waiterSchema.index({ restaurantId: 1, name: 1 }, { unique: true });

export type WaiterDocument = InferSchemaType<typeof waiterSchema>;
export const Waiter: Model<WaiterDocument> = models.Waiter || model("Waiter", waiterSchema);
