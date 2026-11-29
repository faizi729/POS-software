import { InferSchemaType, Model, Schema, model, models } from "mongoose";

/** A floor/section of the restaurant. Tables point at it by name (`Table.section`). */
const floorSchema = new Schema(
  {
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true }
  },
  { timestamps: true }
);

floorSchema.index({ restaurantId: 1, slug: 1 }, { unique: true });
floorSchema.index({ restaurantId: 1, sortOrder: 1, name: 1 });

export type FloorDocument = InferSchemaType<typeof floorSchema>;
export const Floor: Model<FloorDocument> = models.Floor || model("Floor", floorSchema);
