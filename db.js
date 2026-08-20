// db.js — layer database MySQL untuk dikopian.id
// Menggantikan versi lama yang pakai node:sqlite.
// Semua fungsi di sini async (return Promise) karena mysql2 bersifat non-blocking.

const mysql = require("mysql2/promise");
require("dotenv").config();

// Fee jasa titip per item sekarang disimpan di tabel `settings` (bukan
// hardcode/env), supaya bisa diubah dari admin panel tanpa restart server.
// DEFAULT_FEE_PER_ITEM cuma dipakai kalau baris settingnya belum ada sama sekali.
const DEFAULT_FEE_PER_ITEM = Number(process.env.FEE_PER_ITEM) || 1000;

const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "dikopian",
  waitForConnections: true,
  connectionLimit: 10,
});

// --- Settings (key-value sederhana) ---
async function getSetting(key, fallback) {
  const [rows] = await pool.query("SELECT `value` FROM settings WHERE `key` = ?", [key]);
  if (rows.length === 0) return fallback;
  return rows[0].value;
}

async function setSetting(key, value) {
  await pool.query(
    "INSERT INTO settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = ?",
    [key, String(value), String(value)]
  );
}

async function getFeePerItem() {
  const val = await getSetting("fee_per_item", String(DEFAULT_FEE_PER_ITEM));
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : DEFAULT_FEE_PER_ITEM;
}

// Ambil seluruh menu (kategori + item + ukuran) UNTUK 1 CABANG TERTENTU.
// Harga (item_sizes) shared di semua cabang; stok/available (outlet_stock)
// di-filter per outletId. Bentuk objek yang dikembalikan SAMA PERSIS kayak
// sebelumnya (priceOriginal/priceJasdor/stock/available keyed by size) —
// jadi index.html & admin.html cuma perlu ngirim outletId, gak perlu ubah
// cara baca hasilnya.
async function getMenu(outletId) {
  if (!outletId) throw new Error("outletId wajib diisi");

  const [categories] = await pool.query("SELECT id, name FROM categories ORDER BY id");
  const [items] = await pool.query("SELECT id, category_id, name, description, image_url FROM menu_items");
  const [prices] = await pool.query("SELECT item_id, size, price_original, price_jasdor FROM item_sizes");
  const [stocks] = await pool.query(
    "SELECT item_id, size, stock, available FROM outlet_stock WHERE outlet_id = ?",
    [outletId]
  );

  return {
    categories: categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      items: items
        .filter((it) => it.category_id === cat.id)
        .map((it) => {
          const itemPrices = prices.filter((p) => p.item_id === it.id);
          if (itemPrices.length === 0) return null; // item belum punya harga sama sekali

          const priceBySize = (field) => {
            const out = {};
            itemPrices.forEach((p) => (out[p.size] = p[field]));
            return out;
          };
          const stock = {};
          const available = {};
          itemPrices.forEach((p) => {
            // Kalau baris outlet_stock-nya belum ada (harusnya selalu ada,
            // ini cuma jaga-jaga), default aman: dianggap kosong/gak tersedia.
            const s = stocks.find((st) => st.item_id === it.id && st.size === p.size);
            stock[p.size] = s ? s.stock : 0;
            available[p.size] = s ? !!s.available : false;
          });

          return {
            id: it.id,
            name: it.name,
            desc: it.description,
            imageUrl: it.image_url || null,
            priceOriginal: priceBySize("price_original"),
            priceJasdor: priceBySize("price_jasdor"),
            stock,
            available,
          };
        })
        .filter(Boolean),
    })),
  };
}

// --- Kelola cabang (outlets) ---
async function listOutlets({ includeInactive } = {}) {
  const sql = includeInactive
    ? "SELECT id, name, address, active FROM outlets ORDER BY name"
    : "SELECT id, name, address, active FROM outlets WHERE active = true ORDER BY name";
  const [rows] = await pool.query(sql);
  return rows.map((r) => ({ id: r.id, name: r.name, address: r.address, active: !!r.active }));
}

async function addOutlet({ name, address }) {
  if (!name || !name.trim()) throw new Error("Nama cabang wajib diisi");
  let id = slugify(name);
  if (!id) id = "cabang";
  let suffix = 1;
  let finalId = id;
  while (true) {
    const [rows] = await pool.query("SELECT id FROM outlets WHERE id = ?", [finalId]);
    if (rows.length === 0) break;
    suffix += 1;
    finalId = `${id}-${suffix}`;
  }

  await pool.query("INSERT INTO outlets (id, name, address, active) VALUES (?, ?, ?, true)", [
    finalId,
    name.trim(),
    address || null,
  ]);

  // Item yang udah ada otomatis "didaftarin" juga ke cabang baru ini
  // (stok 0, belum tersedia) — biar admin gak perlu nambahin manual
  // satu-satu ke tiap item yang udah ada, tinggal aktifin di Kelola Stok.
  const [existingSizes] = await pool.query("SELECT item_id, size FROM item_sizes");
  for (const s of existingSizes) {
    await pool.query(
      "INSERT IGNORE INTO outlet_stock (item_id, outlet_id, size, stock, available) VALUES (?, ?, ?, 0, false)",
      [s.item_id, finalId, s.size]
    );
  }

  return listOutlets({ includeInactive: true });
}

async function updateOutlet(outletId, { name, address, active }) {
  const fields = [];
  const values = [];
  if (name !== undefined) {
    fields.push("name = ?");
    values.push(name);
  }
  if (address !== undefined) {
    fields.push("address = ?");
    values.push(address);
  }
  if (active !== undefined) {
    fields.push("active = ?");
    values.push(active);
  }
  if (fields.length === 0) return listOutlets({ includeInactive: true });

  values.push(outletId);
  const [result] = await pool.query(`UPDATE outlets SET ${fields.join(", ")} WHERE id = ?`, values);
  if (result.affectedRows === 0) return null;
  return listOutlets({ includeInactive: true });
}

// Update stok/ketersediaan 1 ukuran item DI 1 CABANG. Kembalikan null kalau
// baris item/size/outlet tidak ditemukan, atau menu terbaru (buat cabang
// itu) kalau berhasil. categoryId gak dipakai di query (sama kayak
// sebelumnya), cuma ikut lewat aja dari endpoint.
async function updateStock(outletId, categoryId, itemId, size, { stock, available }) {
  const fields = [];
  const values = [];
  if (stock !== undefined) {
    fields.push("stock = ?");
    values.push(stock);
  }
  if (available !== undefined) {
    fields.push("available = ?");
    values.push(available);
  }
  if (fields.length === 0) return getMenu(outletId);

  values.push(itemId, outletId, size);
  const [result] = await pool.query(
    `UPDATE outlet_stock SET ${fields.join(", ")} WHERE item_id = ? AND outlet_id = ? AND size = ?`,
    values
  );
  if (result.affectedRows === 0) return null;
  return getMenu(outletId);
}

// Buat order baru + kurangi stok tiap item yang dipesan.
// Pakai transaction supaya kalau ada 1 item gagal (stok kurang dsb),
// semua perubahan dibatalkan (rollback) — gak ada order "setengah jadi".
async function createOrder(body) {
  const { customerName, adminWa, outletId, items } = body || {};
  if (!outletId) throw new Error("Outlet wajib dipilih");
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Items kosong");
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [outletRows] = await conn.query("SELECT id FROM outlets WHERE id = ? AND active = true", [
      outletId,
    ]);
    if (outletRows.length === 0) throw new Error("Outlet tidak ditemukan / tidak aktif");

    let subtotalKopi = 0; // total harga kopi aja (harga jasdor x qty), belum termasuk fee
    let totalQty = 0;
    const orderItemsData = [];

    for (const it of items) {
      const { itemId, size, qty } = it || {};
      if (!itemId || !size || !Number.isInteger(qty) || qty <= 0) {
        throw new Error("Data item order tidak valid");
      }

      // Harga tetap dari item_sizes (shared, sama di semua cabang).
      const [priceRows] = await conn.query(
        "SELECT price_jasdor FROM item_sizes WHERE item_id = ? AND size = ?",
        [itemId, size]
      );
      const priceRow = priceRows[0];
      if (!priceRow) throw new Error(`Item ${itemId} (${size}) tidak ditemukan`);

      // Stok/availability sekarang per-cabang (outlet_stock). FOR UPDATE
      // mengunci baris ini sampai transaction selesai, supaya 2 checkout
      // barengan di cabang yang sama gak lolos ambil stok yang sama.
      const [stockRows] = await conn.query(
        "SELECT stock, available FROM outlet_stock WHERE item_id = ? AND outlet_id = ? AND size = ? FOR UPDATE",
        [itemId, outletId, size]
      );
      const stockRow = stockRows[0];
      if (!stockRow || !stockRow.available) {
        throw new Error(`Item ${itemId} (${size}) tidak tersedia di cabang ini`);
      }
      if (stockRow.stock < qty) throw new Error(`Stok ${itemId} (${size}) tidak cukup`);

      const subtotal = priceRow.price_jasdor * qty;
      subtotalKopi += subtotal;
      totalQty += qty;
      orderItemsData.push({ itemId, size, qty, subtotal });

      await conn.query(
        "UPDATE outlet_stock SET stock = stock - ? WHERE item_id = ? AND outlet_id = ? AND size = ?",
        [qty, itemId, outletId, size]
      );
    }

    // Fee dihitung dari qty asli (server) x setting fee_per_item saat ini,
    // bukan dari nilai fee yang mungkin dikirim client — jadi gak bisa
    // dipalsuin/di-nol-in dari sisi frontend.
    const feePerItem = await getFeePerItem();
    const fee = totalQty * feePerItem;
    const total = subtotalKopi + fee; // grand total = yang beneran dibayar customer via QRIS

    const [orderResult] = await conn.query(
      "INSERT INTO orders (customer_name, admin_wa, outlet_id, total, fee, status) VALUES (?, ?, ?, ?, ?, 'pending')",
      [customerName || null, adminWa || null, outletId, total, fee]
    );
    const orderId = orderResult.insertId;

    for (const oi of orderItemsData) {
      await conn.query(
        "INSERT INTO order_items (order_id, item_id, size, qty, subtotal) VALUES (?, ?, ?, ?, ?)",
        [orderId, oi.itemId, oi.size, oi.qty, oi.subtotal]
      );
    }

    await conn.commit();
    return { id: orderId, customerName, adminWa, outletId, total, fee, subtotalKopi, items: orderItemsData };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// Riwayat order, bisa difilter per rentang tanggal (from/to format YYYY-MM-DD)
async function listOrders({ from, to, outletId } = {}) {
  let sql = "SELECT * FROM orders WHERE 1=1";
  const params = [];
  if (from) {
    sql += " AND created_at >= ?";
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    sql += " AND created_at <= ?";
    params.push(`${to} 23:59:59`);
  }
  if (outletId) {
    sql += " AND outlet_id = ?";
    params.push(outletId);
  }
  sql += " ORDER BY created_at DESC";

  const [orders] = await pool.query(sql, params);
  if (orders.length === 0) return [];

  const [allItems] = await pool.query(
    `SELECT oi.*, mi.name FROM order_items oi
     JOIN menu_items mi ON mi.id = oi.item_id
     WHERE oi.order_id IN (?)`,
    [orders.map((o) => o.id)]
  );

  return orders.map((o) => ({
    id: o.id,
    customerName: o.customer_name,
    outletId: o.outlet_id,
    createdAt: o.created_at,
    status: o.status,
    total: o.total,
    fee: o.fee,
    subtotalKopi: o.total - o.fee,
    items: allItems
      .filter((it) => it.order_id === o.id)
      .map((it) => ({ name: it.name, size: it.size, qty: it.qty, subtotal: it.subtotal })),
  }));
}

// Laporan penjualan: total order, total pendapatan, menu terlaris
async function getReport({ from, to, outletId } = {}) {
  let filter = "WHERE 1=1";
  const params = [];
  if (from) {
    filter += " AND o.created_at >= ?";
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    filter += " AND o.created_at <= ?";
    params.push(`${to} 23:59:59`);
  }
  if (outletId) {
    filter += " AND o.outlet_id = ?";
    params.push(outletId);
  }

  const [summaryRows] = await pool.query(
    `SELECT COUNT(*) AS totalOrders,
            COALESCE(SUM(o.total), 0) AS totalRevenue,
            COALESCE(SUM(o.fee), 0) AS totalFee
     FROM orders o ${filter}`,
    params
  );
  const summary = summaryRows[0];

  const [topItems] = await pool.query(
    `SELECT mi.name, SUM(oi.qty) AS qty, SUM(oi.subtotal) AS revenue
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN menu_items mi ON mi.id = oi.item_id
     ${filter}
     GROUP BY mi.id, mi.name
     ORDER BY qty DESC
     LIMIT 5`,
    params
  );

  return {
    totalOrders: summary.totalOrders,
    totalRevenue: summary.totalRevenue, // grand total (kopi + fee) — yang beneran masuk lewat QRIS
    totalFee: summary.totalFee, // profit asli dari jasa titip
    totalKopi: summary.totalRevenue - summary.totalFee, // pass-through, bukan profit
    topItems: topItems.map((it) => ({ name: it.name, qty: it.qty, revenue: it.revenue })),
  };
}

// --- Kelola menu (dipakai oleh admin.html) ---

function slugify(text) {
  return String(text)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

async function addCategory({ name }) {
  if (!name || !name.trim()) throw new Error("Nama kategori wajib diisi");
  let id = slugify(name);
  if (!id) id = "kategori";
  // Kalau id udah dipakai, tambahin angka biar unik (kat, kat-2, kat-3, ...)
  let suffix = 1;
  let finalId = id;
  while (true) {
    const [rows] = await pool.query("SELECT id FROM categories WHERE id = ?", [finalId]);
    if (rows.length === 0) break;
    suffix += 1;
    finalId = `${id}-${suffix}`;
  }
  await pool.query("INSERT INTO categories (id, name) VALUES (?, ?)", [finalId, name.trim()]);
  return { id: finalId, name: name.trim() };
}

// sizes: { R: { priceOriginal, priceJasdor, stock, available }, L: {...} }
// Salah satu size boleh diisi doang kalau item cuma ada 1 ukuran.
async function addItem({ categoryId, name, description, sizes }) {
  if (!categoryId || !name || !name.trim()) throw new Error("Kategori dan nama item wajib diisi");
  if (!sizes || (!sizes.R && !sizes.L)) throw new Error("Minimal 1 ukuran (R/L) harus diisi harganya");

  const [cats] = await pool.query("SELECT id FROM categories WHERE id = ?", [categoryId]);
  if (cats.length === 0) throw new Error("Kategori tidak ditemukan");

  let id = slugify(name);
  if (!id) id = "item";
  let suffix = 1;
  let finalId = id;
  while (true) {
    const [rows] = await pool.query("SELECT id FROM menu_items WHERE id = ?", [finalId]);
    if (rows.length === 0) break;
    suffix += 1;
    finalId = `${id}-${suffix}`;
  }

  await pool.query(
    "INSERT INTO menu_items (id, category_id, name, description) VALUES (?, ?, ?, ?)",
    [finalId, categoryId, name.trim(), description || null]
  );

  for (const size of ["R", "L"]) {
    const s = sizes[size];
    if (!s) continue;
    const priceOriginal = Number(s.priceOriginal) || 0;
    const priceJasdor = Number(s.priceJasdor) || 0;
    await pool.query(
      "INSERT INTO item_sizes (item_id, size, price_original, price_jasdor) VALUES (?, ?, ?, ?)",
      [finalId, size, priceOriginal, priceJasdor]
    );
  }

  // Daftarin otomatis ke semua cabang aktif (stok 0, belum tersedia) —
  // admin tinggal aktifin & isi stoknya per cabang di tab Kelola Stok,
  // gak perlu bikin ulang item per cabang.
  const [activeOutlets] = await pool.query("SELECT id FROM outlets WHERE active = true");
  for (const size of ["R", "L"]) {
    if (!sizes[size]) continue;
    for (const o of activeOutlets) {
      await pool.query(
        "INSERT IGNORE INTO outlet_stock (item_id, outlet_id, size, stock, available) VALUES (?, ?, ?, 0, false)",
        [finalId, o.id, size]
      );
    }
  }

  return { itemId: finalId };
}

// Edit nama/deskripsi item + harga per ukuran (stok/availability tetap lewat updateStock)
async function updateItem(itemId, { name, description, sizes }) {
  const [rows] = await pool.query("SELECT id FROM menu_items WHERE id = ?", [itemId]);
  if (rows.length === 0) return false;

  const fields = [];
  const values = [];
  if (name !== undefined) {
    fields.push("name = ?");
    values.push(name);
  }
  if (description !== undefined) {
    fields.push("description = ?");
    values.push(description);
  }
  if (fields.length > 0) {
    values.push(itemId);
    await pool.query(`UPDATE menu_items SET ${fields.join(", ")} WHERE id = ?`, values);
  }

  if (sizes) {
    for (const size of ["R", "L"]) {
      const s = sizes[size];
      if (!s) continue;
      const priceFields = [];
      const priceValues = [];
      if (s.priceOriginal !== undefined) {
        priceFields.push("price_original = ?");
        priceValues.push(Number(s.priceOriginal) || 0);
      }
      if (s.priceJasdor !== undefined) {
        priceFields.push("price_jasdor = ?");
        priceValues.push(Number(s.priceJasdor) || 0);
      }
      if (priceFields.length === 0) continue;
      priceValues.push(itemId, size);
      await pool.query(
        `UPDATE item_sizes SET ${priceFields.join(", ")} WHERE item_id = ? AND size = ?`,
        priceValues
      );
    }
  }

  return true;
}

// Hapus item. Ditolak kalau item itu sudah pernah dipesan (biar riwayat order
// lama gak jadi nunjuk ke item yang udah gak ada / integritas data rusak).
// Saran ke admin: kalau item udah pernah dipesan, mending di-nonaktifin
// (available = false) lewat tab Kelola Stok daripada dihapus.
async function deleteItem(itemId) {
  const [used] = await pool.query("SELECT 1 FROM order_items WHERE item_id = ? LIMIT 1", [itemId]);
  if (used.length > 0) {
    const err = new Error(
      "Item ini sudah pernah dipesan, gak bisa dihapus (biar riwayat order gak rusak). Nonaktifkan lewat tab Kelola Stok aja."
    );
    err.code = "ITEM_IN_USE";
    throw err;
  }
  await pool.query("DELETE FROM outlet_stock WHERE item_id = ?", [itemId]);
  await pool.query("DELETE FROM item_sizes WHERE item_id = ?", [itemId]);
  const [result] = await pool.query("DELETE FROM menu_items WHERE id = ?", [itemId]);
  if (result.affectedRows === 0) return false;
  return true;
}

async function setItemImage(itemId, imageUrl) {
  const [result] = await pool.query("UPDATE menu_items SET image_url = ? WHERE id = ?", [imageUrl, itemId]);
  if (result.affectedRows === 0) return false;
  return true;
}

module.exports = {
  getMenu,
  updateStock,
  createOrder,
  listOrders,
  getReport,
  getFeePerItem,
  setSetting,
  addCategory,
  addItem,
  updateItem,
  deleteItem,
  setItemImage,
  listOutlets,
  addOutlet,
  updateOutlet,
};