/** Prints menu stats for one tenant.  node scripts/menu-stats.js --slug happy-hours */
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");

function loadEnv() {
  const file = path.join(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!process.env[key]) process.env[key] = value;
  }
}

async function main() {
  loadEnv();
  const slugArg = process.argv.indexOf("--slug");
  const slug = slugArg > -1 ? process.argv[slugArg + 1] : "happy-hours";

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || undefined);

  const restaurant = await db.collection("restaurants").findOne({ slug });
  if (!restaurant) throw new Error(`No tenant "${slug}"`);
  const restaurantId = restaurant._id;

  const [categories, items, variants] = await Promise.all([
    db.collection("menucategories").countDocuments({ restaurantId }),
    db.collection("menuitems").countDocuments({ restaurantId }),
    db.collection("itemvariants").countDocuments({ restaurantId })
  ]);

  console.log(`${slug}: ${categories} categories, ${items} items, ${variants} variants`);

  const perCategory = await db
    .collection("menuitems")
    .aggregate([
      { $match: { restaurantId } },
      { $group: { _id: "$categoryId", count: { $sum: 1 }, min: { $min: "$price" }, max: { $max: "$price" } } },
      { $sort: { _id: 1 } }
    ])
    .toArray();
  const catNames = new Map(
    (await db.collection("menucategories").find({ restaurantId }).toArray()).map((c) => [String(c._id), c.name])
  );
  perCategory.forEach((row) =>
    console.log(` - ${catNames.get(String(row._id)) ?? "?"}: ${row.count} items (₹${row.min}–₹${row.max})`)
  );

  const samples = await db
    .collection("menuitems")
    .find({ restaurantId, name: { $in: ["The Riwaz Sizzler", "Chicken Chilli Dry / Gravy", "Paneer Tikka"] } })
    .toArray();
  for (const s of samples) {
    const v = await db.collection("itemvariants").find({ itemId: s._id }).toArray();
    console.log(
      ` * ${s.name} — ₹${s.price} (${s.dietary}) variants: ${
        v.map((x) => `${x.optionName}=₹${x.absolutePrice}`).join(", ") || "none"
      }`
    );
  }

  await client.close();
}

main().catch((error) => {
  console.error("stats failed:", error.message);
  process.exit(1);
});
