// migrate.js — migrasi data dari data/menu.json lama ke database MySQL
// Jalankan SEKALI setelah schema.sql dijalankan: node migrate.js

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

async function migrate() {
  const menuPath = path.join(__dirname, "data", "menu.json");
  const raw = JSON.parse(fs.readFileSync(menuPath, "utf-8"));

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "dikopian",
  });

  // Stok/available di menu.json lama itu 1 angka per item (belum ada
  // konsep cabang). Karena sekarang stok WAJIB per outlet, migrasi ini
  // nyalinnya ke SEMUA outlet yang ada (aktif maupun nonaktif) — anggap
  // itu stok awal yang sama di semua cabang. Kalau kamu mau tiap cabang
  // punya stok beda dari awal, edit manual lewat tab Kelola Stok setelah ini.
  const [outlets] = await conn.query("SELECT id FROM outlets");
  if (outlets.length === 0) {
    console.warn("Peringatan: belum ada outlet di tabel outlets — jalankan schema.sql dulu (yang nge-seed 3 outlet) sebelum migrate.js.");
  }

  for (const cat of raw.categories) {
    await conn.query(
      "INSERT INTO categories (id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)",
      [cat.id, cat.name]
    );

    for (const item of cat.items) {
      await conn.query(
        `INSERT INTO menu_items (id, category_id, name, description) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description)`,
        [item.id, cat.id, item.name, item.desc || null]
      );

      for (const size of ["R", "L"]) {
        // item_sizes SEKARANG cuma nyimpen harga (shared di semua cabang) —
        // stock & available udah gak ada kolomnya di sini lagi.
        await conn.query(
          `INSERT INTO item_sizes (item_id, size, price_original, price_jasdor)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             price_original = VALUES(price_original),
             price_jasdor = VALUES(price_jasdor)`,
          [item.id, size, item.priceOriginal[size], item.priceJasdor[size]]
        );

        // Stock & available sekarang per (item, outlet, size) di outlet_stock.
        const stock = item.stock[size] ?? 0;
        const available = !!item.available[size];
        for (const outlet of outlets) {
          await conn.query(
            `INSERT INTO outlet_stock (item_id, outlet_id, size, stock, available)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               stock = VALUES(stock),
               available = VALUES(available)`,
            [item.id, outlet.id, size, stock, available]
          );
        }
      }
    }
  }

  console.log("Migrasi selesai — data dari menu.json sudah masuk ke MySQL (harga shared, stok tersalin ke semua outlet).");
  await conn.end();
}

migrate().catch((err) => {
  console.error("Migrasi gagal:", err.message);
  process.exit(1);
});