/**
 * Deletes test/POS-demo orders for one tenant, keeping only orders that contain
 * real menu items.
 *
 *   node scripts/purge-test-orders.js --slug happy-hours --dry
 *   node scripts/purge-test-orders.js --slug happy-hours
 *
 * Safety: an order is deleted ONLY when every line item is a known test item.
 * Anything unrecognised is reported and left untouched.
 */
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");

const TEST_ITEMS = ["KOT Test Dish", "Chz bgr", "mag piz", "mag", "BBQ Burger"];
const KEEP_WHEN_CONTAINS = ["Green Salad", "Hot & Sour Soup"];

function loadEnv() {
  const file = path.join(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (v.length > 1 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}

async function main() {
  loadEnv();
  const slugArg = process.argv.indexOf("--slug");
  const slug = slugArg > -1 ? process.argv[slugArg + 1] : "happy-hours";
  const dry = process.argv.includes("--dry");

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || undefined);
  const restaurant = await db.collection("restaurants").findOne({ slug });
  if (!restaurant) throw new Error(`No tenant "${slug}"`);
  const restaurantId = restaurant._id;

  const orders = await db.collection("orders").find({ restaurantId }).sort({ createdAt: 1 }).toArray();
  const testLower = TEST_ITEMS.map((name) => name.toLowerCase());
  const keepLower = KEEP_WHEN_CONTAINS.map((name) => name.toLowerCase());

  const toDelete = [];
  const kept = [];
  const unknown = [];

  for (const order of orders) {
    const names = (order.items ?? []).map((item) => String(item.nameSnapshot ?? ""));
    const lower = names.map((name) => name.toLowerCase());
    if (lower.some((name) => keepLower.includes(name))) {
      kept.push(order);
      continue;
    }
    if (names.length && lower.every((name) => testLower.includes(name))) {
      toDelete.push(order);
      continue;
    }
    unknown.push(order);
  }

  console.log(
    `orders=${orders.length} delete=${toDelete.length} keep=${kept.length} unrecognised=${unknown.length}`
  );
  console.log("keeping:", kept.map((order) => `${order.orderNumber} ₹${order.pricing?.grandTotal ?? 0}`).join(", ") || "none");
  if (unknown.length) {
    console.log(
      "unrecognised (left untouched):",
      unknown
        .map((order) => `${order.orderNumber} [${(order.items ?? []).map((i) => i.nameSnapshot).join(", ")}]`)
        .join(" | ")
    );
  }

  if (dry || !toDelete.length) {
    console.log(dry ? "Dry run — nothing deleted." : "Nothing to delete.");
    await client.close();
    return;
  }

  const ids = toDelete.map((order) => order._id);
  const ordersResult = await db.collection("orders").deleteMany({ _id: { $in: ids }, restaurantId });
  const paymentsResult = await db.collection("payments").deleteMany({ orderId: { $in: ids }, restaurantId });
  // Free any POS table that still points at one of the deleted orders.
  const tablesResult = await db
    .collection("tables")
    .updateMany(
      { restaurantId, currentOrderId: { $in: ids } },
      { $set: { status: "available", currentOrderId: null } }
    );
  const auditResult = await db
    .collection("auditlogs")
    .deleteMany({ targetType: "order", targetId: { $in: ids.map(String) }, restaurantId })
    .catch(() => ({ deletedCount: 0 }));

  console.log(
    `deleted orders=${ordersResult.deletedCount} payments=${paymentsResult.deletedCount} ` +
      `tablesFreed=${tablesResult.modifiedCount} audit=${auditResult.deletedCount}`
  );
  await client.close();
}

main().catch((error) => {
  console.error("purge failed:", error.message);
  process.exit(1);
});
