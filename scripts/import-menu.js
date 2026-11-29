/**
 * Imports categories + menu items for one tenant from a CSV file.
 *
 *   node scripts/import-menu.js --list
 *   node scripts/import-menu.js --slug happyhours --file menu.csv --dry
 *   node scripts/import-menu.js --slug happyhours --file menu.csv
 *
 * CSV columns (header row required): category,item,price[,dietary,description]
 * `price` is in rupees (250 or 250.50). dietary: veg | non_veg | egg | vegan | none
 *
 * Idempotent: categories and items are matched case-insensitively and updated,
 * so re-running the same file never duplicates rows.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");

/** SKUs are unique per tenant in this schema, so every inserted item needs one. */
const makeSku = () => `item-${crypto.randomBytes(6).toString("base64url").slice(0, 8)}`;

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

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  if (!next || next.startsWith("--")) return true;
  return next;
}

const slugify = (value) =>
  String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "item";

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => String(cell).trim() !== ""));
}

const parseMoney = (value) => {
  const cleaned = String(value ?? "").replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
};

/** Chicken/mutton/fish → non-veg, names starting with Egg → egg, everything else veg. */
function inferDietary(name, explicit) {
  const given = String(explicit ?? "").trim().toLowerCase();
  if (given) {
    if (given === "nonveg") return "non_veg";
    if (["veg", "non_veg", "egg", "vegan", "none"].includes(given)) return given;
  }
  const n = String(name ?? "").toLowerCase();
  if (/non-?veg/.test(n)) return "non_veg";
  if (/\bveg\b|\bpaneer\b|\bsoya\b/.test(n)) return "veg";
  if (/chicken|mutton|lamb|fish|prawn|keema/.test(n)) return "non_veg";
  if (/\begg/.test(n)) return "egg";
  return "veg";
}

/**
 * Header-agnostic reader. Understands both:
 *   category,item,price[,dietary,description]
 *   Item Name,Category,Half Price (₹),Full Price (₹),Price (₹),Notes
 */
function readMenu(file) {
  if (!fs.existsSync(file)) throw new Error(`CSV not found: ${file}`);
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  if (!rows.length) throw new Error("CSV is empty");

  const rawHeader = rows.shift().map((cell) => String(cell ?? "").trim());
  const header = rawHeader.map((cell) =>
    cell
      .toLowerCase()
      .replace(/\(.*?\)/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
  );
  const exact = (name) => header.indexOf(name);
  const includes = (...names) => header.findIndex((h) => names.some((name) => h.includes(name)));

  const col = {
    item: exact("item name") >= 0 ? exact("item name") : includes("item", "name"),
    category: exact("category") >= 0 ? exact("category") : includes("category", "section"),
    half: includes("half"),
    full: includes("full"),
    price: exact("price"),
    dietary: includes("dietary"),
    notes: includes("notes", "description")
  };

  if (col.item < 0 || col.category < 0 || (col.price < 0 && col.half < 0 && col.full < 0)) {
    throw new Error(
      `CSV header must include category + item + price (found: ${rawHeader.join(", ")})`
    );
  }

  const entries = [];
  rows.forEach((cells, index) => {
    const category = String(cells[col.category] ?? "").trim();
    const item = String(cells[col.item] ?? "").trim();
    if (!category || !item) return;

    const notes = col.notes >= 0 ? String(cells[col.notes] ?? "").trim() : "";
    let half = col.half >= 0 ? parseMoney(cells[col.half]) : null;
    let full = col.full >= 0 ? parseMoney(cells[col.full]) : null;
    const single = col.price >= 0 ? parseMoney(cells[col.price]) : null;

    // No numeric price at all → try to pull two prices out of the notes ("₹549 / ₹749").
    if (single == null && half == null && full == null) {
      const found = (notes.match(/\d{2,5}/g) ?? []).map(Number).filter((n) => n > 0);
      if (found.length >= 2) {
        half = Math.min(...found);
        full = Math.max(...found);
      } else if (found.length === 1) {
        half = null;
        full = found[0];
      }
    }

    const price = single ?? half ?? full;
    if (price == null) {
      throw new Error(`Row ${index + 2} ("${item}"): no usable price`);
    }

    entries.push({
      category,
      item,
      price,
      half: half != null && full != null ? half : null,
      full: half != null && full != null ? full : null,
      dietary: inferDietary(item, col.dietary >= 0 ? cells[col.dietary] : ""),
      description: notes
    });
  });

  if (!entries.length) throw new Error("No valid rows found");
  return entries;
}

async function main() {
  loadEnv();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || undefined);

  if (arg("list", false)) {
    const tenants = await db
      .collection("restaurants")
      .find({}, { projection: { name: 1, slug: 1 } })
      .sort({ name: 1 })
      .toArray();
    console.log("Restaurants:");
    tenants.forEach((t) => console.log(` - ${t.slug}  ${t.name}  (${t._id})`));
    await client.close();
    return;
  }

  const slug = String(arg("slug", process.env.MENU_SLUG || "happy-hours"));
  const file = String(arg("file", "menu.csv"));
  const dry = Boolean(arg("dry", false));

  const entries = readMenu(file);
  const categories = [...new Set(entries.map((e) => e.category))];
  console.log(`Parsed ${entries.length} items across ${categories.length} categories from ${file}`);
  categories.forEach((name) => {
    console.log(` - ${name} — ${entries.filter((e) => e.category === name).length} item(s)`);
  });

  if (dry) {
    console.table(entries.slice(0, 15));
    console.log("Dry run — nothing written.");
    await client.close();
    return;
  }

  const restaurant = await db.collection("restaurants").findOne({ slug });
  if (!restaurant) {
    const all = await db.collection("restaurants").find({}, { projection: { slug: 1 } }).toArray();
    throw new Error(`No tenant with slug "${slug}". Available: ${all.map((r) => r.slug).join(", ")}`);
  }
  const restaurantId = restaurant._id;
  const now = new Date();

  let categoriesCreated = 0;
  let itemsCreated = 0;
  let itemsUpdated = 0;
  let variantsWritten = 0;

  const itemVariants = db.collection("itemvariants");

  /** Half/Full portion stored as a size variant; base price stays the half price. */
  async function upsertVariant(itemId, optionName, absolutePrice, priceDelta, isDefault, sortOrder) {
    await itemVariants.updateOne(
      { restaurantId, itemId, groupName: "Portion", optionName },
      {
        $set: {
          variantType: "size",
          absolutePrice,
          priceDelta,
          isDefault,
          sortOrder,
          isActive: true,
          updatedAt: now
        },
        $setOnInsert: { createdAt: now }
      },
      { upsert: true }
    );
    variantsWritten += 1;
  }

  for (let ci = 0; ci < categories.length; ci += 1) {
    const name = categories[ci];
    const nameFilter = { $regex: `^${escapeRegex(name)}$`, $options: "i" };
    let category = await db.collection("menucategories").findOne({ restaurantId, name: nameFilter });
    if (!category) {
      const doc = {
        restaurantId,
        name,
        slug: slugify(name),
        nodeType: "category",
        level: 0,
        path: [slugify(name)],
        channels: [],
        dayParts: [],
        outletIds: [],
        sortOrder: ci,
        isActive: true,
        createdAt: now,
        updatedAt: now
      };
      const res = await db.collection("menucategories").insertOne(doc);
      category = { ...doc, _id: res.insertedId };
      categoriesCreated += 1;
    }

    const rows = entries.filter((entry) => entry.category === name);
    for (let ri = 0; ri < rows.length; ri += 1) {
      const row = rows[ri];
      const filter = {
        restaurantId,
        categoryId: category._id,
        name: { $regex: `^${escapeRegex(row.item)}$`, $options: "i" }
      };
      const existing = await db.collection("menuitems").findOne(filter);
      let itemId = existing ? existing._id : null;
      if (existing) {
        await db.collection("menuitems").updateOne(filter, {
          $set: {
            price: row.price,
            pricingMode: "base",
            dietary: row.dietary,
            description: row.description || undefined,
            isActive: true,
            isAvailable: true,
            updatedAt: now
          }
        });
        itemsUpdated += 1;
      } else {
        const inserted = await db.collection("menuitems").insertOne({
          restaurantId,
          categoryId: category._id,
          name: row.item,
          slug: slugify(row.item),
          sku: makeSku(),
          description: row.description || undefined,
          itemType: "standard",
          dietary: row.dietary,
          pricingMode: "base",
          price: row.price,
          taxRate: Number(process.env.MENU_TAX_RATE || 0),
          prepTimeMinutes: 0,
          isAvailable: true,
          isActive: true,
          dayParts: [],
          channels: [],
          outletIds: [],
          tags: [],
          sortOrder: ri,
          metadata: { bestSellerScore: 0, lowPerformerScore: 0, suggestedComboScore: 0 },
          createdAt: now,
          updatedAt: now
        });
        itemId = inserted.insertedId;
        itemsCreated += 1;
      }

      if (itemId && row.half != null && row.full != null && row.full >= row.half) {
        await upsertVariant(itemId, "Half", row.half, 0, true, 0);
        await upsertVariant(itemId, "Full", row.full, row.full - row.half, false, 1);
      }
    }
  }

  await db
    .collection("restaurants")
    .updateOne({ _id: restaurantId }, { $set: { "onboarding.menuImported": true } });

  console.log(
    `Done for "${slug}": ${categoriesCreated} category created, ${itemsCreated} item(s) created, ` +
      `${itemsUpdated} updated, ${variantsWritten} variant(s) written.`
  );
  await client.close();
}

main().catch((error) => {
  console.error("Import failed:", error.message);
  process.exit(1);
});
