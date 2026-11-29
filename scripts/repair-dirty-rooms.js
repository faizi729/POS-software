/**
 * One-off repair: rooms left "dirty" by the old check-out rule (checkout used to set
 * dirty) are freed to "available" — but only when no live stay covers today.
 *
 *   node scripts/repair-dirty-rooms.js --slug happy-hours
 */
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");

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

  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const dirty = await db.collection("rooms").find({ restaurantId, status: "dirty" }).toArray();
  if (!dirty.length) {
    console.log("No dirty rooms.");
    await client.close();
    return;
  }

  const ids = dirty.map((room) => room._id);
  const live = await db
    .collection("reservations")
    .find({
      restaurantId,
      roomId: { $in: ids },
      status: { $in: ["tentative", "confirmed", "checked_in"] },
      checkIn: { $lte: today },
      checkOut: { $gt: today }
    })
    .toArray();
  const holding = new Set(live.map((row) => String(row.roomId)));

  const freeIds = ids.filter((id) => !holding.has(String(id)));
  console.log(
    `dirty rooms: ${dirty.map((r) => r.number).join(", ") || "none"} | in-house: ${
      [...holding].length
    } | will free: ${freeIds.length}`
  );

  if (!dry && freeIds.length) {
    await db
      .collection("rooms")
      .updateMany({ restaurantId, _id: { $in: freeIds } }, { $set: { status: "available" } });
    console.log("done: freed", freeIds.length, "room(s)");
  }

  await client.close();
}

main().catch((error) => {
  console.error("repair failed:", error.message);
  process.exit(1);
});
