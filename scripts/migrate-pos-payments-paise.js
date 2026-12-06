/**
 * POS payments → integer paise (safe to re-run; changes nothing the second time).
 *
 * 1) Every Payment row without `amountPaise` gets amountPaise = round(amount × 100).
 * 2) Every Order with Payment rows gets
 *      paidAmountPaise = Σ amountPaise of "completed" rows
 *      pendingPaise    = Σ amountPaise of in-flight EDC rows (none exist before this feature)
 *    Orders with NO Payment rows (room-charged / NC bills) are left exactly as they are —
 *    no fake cash entry is invented for them.
 * 3) Builds the new Payment indexes (unique merchantTransactionId, one pending sale per terminal).
 *
 * Order.paymentStatus / status are NOT rewritten: the existing values stay authoritative.
 *
 *   node scripts/migrate-pos-payments-paise.js --dry     # report only
 *   node scripts/migrate-pos-payments-paise.js           # apply
 *
 * Uses MONGODB_URI + MONGODB_DB from .env (same as the other scripts).
 */

const { MongoClient } = require("mongodb");
const fs = require("fs");
const path = require("path");

function unquoteEnvValue(value) {
  const v = String(value).trim();
  if (v.length >= 2) {
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      return v.slice(1, -1);
    }
  }
  return v;
}

function loadEnvFileIfPresent(fileName) {
  try {
    const p = path.join(process.cwd(), fileName);
    if (!fs.existsSync(p)) return;
    const raw = fs.readFileSync(p, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = unquoteEnvValue(trimmed.slice(eq + 1));
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // ignore
  }
}

const PENDING = ["initiated", "sent_to_device", "unknown"];

async function main() {
  loadEnvFileIfPresent(".env.local");
  loadEnvFileIfPresent(".env");
  const dry = process.argv.includes("--dry");
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || "restaurant-pos");
  const payments = db.collection("payments");
  const orders = db.collection("orders");

  // 1) amountPaise on legacy rows
  const missing = await payments.find({ amountPaise: { $exists: false } }).project({ amount: 1 }).toArray();
  console.log(`${dry ? "[dry] " : ""}payments missing amountPaise: ${missing.length}`);
  if (!dry && missing.length) {
    const ops = missing.map((row) => ({
      updateOne: {
        filter: { _id: row._id, amountPaise: { $exists: false } },
        update: { $set: { amountPaise: Math.round((Number(row.amount) || 0) * 100) } }
      }
    }));
    const res = await payments.bulkWrite(ops, { ordered: false });
    console.log(`  updated ${res.modifiedCount}`);
  }

  // 2) order ledgers from rows
  const grouped = await payments
    .aggregate([
      {
        $group: {
          _id: "$orderId",
          paid: {
            $sum: {
              $cond: [
                { $eq: ["$status", "completed"] },
                { $ifNull: ["$amountPaise", { $round: [{ $multiply: ["$amount", 100] }, 0] }] },
                0
              ]
            }
          },
          pending: {
            $sum: {
              $cond: [
                { $in: ["$status", PENDING] },
                { $ifNull: ["$amountPaise", { $round: [{ $multiply: ["$amount", 100] }, 0] }] },
                0
              ]
            }
          }
        }
      }
    ])
    .toArray();

  let changed = 0;
  for (const row of grouped) {
    const order = await orders.findOne(
      { _id: row._id },
      { projection: { orderNumber: 1, paidAmountPaise: 1, pendingPaise: 1, "pricing.grandTotal": 1, paymentStatus: 1 } }
    );
    if (!order) continue;
    const same = order.paidAmountPaise === row.paid && (order.pendingPaise ?? 0) === row.pending;
    if (same) continue;
    changed += 1;
    const due = Math.round((Number(order.pricing && order.pricing.grandTotal) || 0) * 100);
    console.log(
      `${dry ? "[dry] " : ""}order ${order.orderNumber}: paid ${order.paidAmountPaise ?? "-"} → ${row.paid} paise` +
        ` (due ${due}, status ${order.paymentStatus})` +
        (row.paid !== due && order.paymentStatus === "paid" ? "  ⚠ paid amount differs from total — check" : "")
    );
    if (!dry) {
      await orders.updateOne({ _id: row._id }, { $set: { paidAmountPaise: row.paid, pendingPaise: row.pending } });
    }
  }
  console.log(`${dry ? "[dry] " : ""}orders updated: ${changed}`);

  // 3) indexes
  if (!dry) {
    await payments.createIndex(
      { merchantTransactionId: 1 },
      { unique: true, partialFilterExpression: { merchantTransactionId: { $type: "string" } } }
    );
    await payments.createIndex(
      { pendingTid: 1 },
      { unique: true, partialFilterExpression: { pendingTid: { $type: "string" } } }
    );
    console.log("indexes ensured");
  }

  await client.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
