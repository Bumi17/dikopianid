-- schema.sql — struktur database dikopian.id (MySQL)
-- Jalankan sekali di database yang sudah dibuat: mysql -u root -p dikopian < schema.sql

CREATE TABLE IF NOT EXISTS categories (
  id VARCHAR(50) PRIMARY KEY,
  name VARCHAR(100) NOT NULL
);

CREATE TABLE IF NOT EXISTS menu_items (
  id VARCHAR(50) PRIMARY KEY,
  category_id VARCHAR(50) NOT NULL,
  name VARCHAR(150) NOT NULL,
  description TEXT,
  image_url VARCHAR(255), -- path ke foto, misal "/uploads/kopi-kenangan-mantan.jpg"
  FOREIGN KEY (category_id) REFERENCES categories(id)
);

-- Konfigurasi yang bisa diubah dari admin panel tanpa perlu redeploy/restart,
-- contoh: fee_per_item. Simpan sebagai string, cast sesuai kebutuhan di kode.
CREATE TABLE IF NOT EXISTS settings (
  `key` VARCHAR(50) PRIMARY KEY,
  `value` VARCHAR(255) NOT NULL
);
INSERT IGNORE INTO settings (`key`, `value`) VALUES ('fee_per_item', '1000');

-- Migrasi buat DB yang udah pernah dibuat sebelum kolom/tabel ini ada:
-- ALTER TABLE menu_items ADD COLUMN image_url VARCHAR(255) AFTER description;
-- CREATE TABLE IF NOT EXISTS settings (`key` VARCHAR(50) PRIMARY KEY, `value` VARCHAR(255) NOT NULL);
-- INSERT IGNORE INTO settings (`key`, `value`) VALUES ('fee_per_item', '1000');

-- =========================================================================
-- BARU: kelola daftar cabang (outlets). Nama & harga item TETAP shared
-- (lihat item_sizes di bawah) — yang beda per cabang cuma stok &
-- ketersediaan, itu sengaja dipisah ke tabel outlet_stock biar admin gak
-- perlu edit nama/harga berkali-kali tiap ada banyak cabang.
-- =========================================================================
CREATE TABLE IF NOT EXISTS outlets (
  id VARCHAR(50) PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  address VARCHAR(255),
  active BOOLEAN NOT NULL DEFAULT true
);

-- Seed 3 cabang yang sebelumnya hardcode di index.html (const OUTLETS),
-- supaya gak hilang pas migrasi. Aman dijalanin ulang (INSERT IGNORE).
INSERT IGNORE INTO outlets (id, name, active) VALUES
  ('outlet-kemang', 'Outlet Kemang', true),
  ('outlet-bsd', 'Outlet BSD', true),
  ('outlet-kelapa-gading', 'Outlet Kelapa Gading', true);

-- item_sizes sekarang CUMA nyimpen harga (shared, sama di semua cabang).
-- Stok/available per size udah gak di sini lagi, pindah ke outlet_stock.
CREATE TABLE IF NOT EXISTS item_sizes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  item_id VARCHAR(50) NOT NULL,
  size ENUM('R','L') NOT NULL,
  price_original INT NOT NULL,
  price_jasdor INT NOT NULL,
  FOREIGN KEY (item_id) REFERENCES menu_items(id),
  UNIQUE KEY unique_item_size (item_id, size)
);

-- BARU: stok & ketersediaan per (item, ukuran, cabang).
CREATE TABLE IF NOT EXISTS outlet_stock (
  id INT AUTO_INCREMENT PRIMARY KEY,
  item_id VARCHAR(50) NOT NULL,
  outlet_id VARCHAR(50) NOT NULL,
  size ENUM('R','L') NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  available BOOLEAN NOT NULL DEFAULT true,
  FOREIGN KEY (item_id) REFERENCES menu_items(id),
  FOREIGN KEY (outlet_id) REFERENCES outlets(id),
  UNIQUE KEY unique_item_outlet_size (item_id, outlet_id, size)
);

-- ============ MIGRASI buat DB yang UDAH PERNAH dibuat sebelum ada cabang ============
-- Kolom stock/available lama di item_sizes harus dipindah dulu ke outlet_stock
-- SEBELUM di-drop, biar data stok yang ada sekarang gak hilang. Jalanin
-- manual & berurutan (bukan otomatis, karena assign ke outlet mana perlu
-- keputusan kamu — di bawah ini contoh assign semua stok lama ke 1 outlet
-- "utama", sesuaikan id-nya):
--
-- CREATE TABLE IF NOT EXISTS outlets (id VARCHAR(50) PRIMARY KEY, name VARCHAR(100) NOT NULL, address VARCHAR(255), active BOOLEAN NOT NULL DEFAULT true);
-- INSERT IGNORE INTO outlets (id, name, active) VALUES ('outlet-kemang','Outlet Kemang',true), ('outlet-bsd','Outlet BSD',true), ('outlet-kelapa-gading','Outlet Kelapa Gading',true);
-- CREATE TABLE IF NOT EXISTS outlet_stock (id INT AUTO_INCREMENT PRIMARY KEY, item_id VARCHAR(50) NOT NULL, outlet_id VARCHAR(50) NOT NULL, size ENUM('R','L') NOT NULL, stock INT NOT NULL DEFAULT 0, available BOOLEAN NOT NULL DEFAULT true, FOREIGN KEY (item_id) REFERENCES menu_items(id), FOREIGN KEY (outlet_id) REFERENCES outlets(id), UNIQUE KEY unique_item_outlet_size (item_id, outlet_id, size));
-- INSERT INTO outlet_stock (item_id, outlet_id, size, stock, available) SELECT item_id, 'outlet-kemang', size, stock, available FROM item_sizes;
-- ALTER TABLE item_sizes DROP COLUMN stock, DROP COLUMN available;
-- =====================================================================================

CREATE TABLE IF NOT EXISTS orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_name VARCHAR(150),
  admin_wa VARCHAR(20),
  outlet_id VARCHAR(50),
  total INT NOT NULL DEFAULT 0, -- grand total = subtotal kopi + fee jasa (yang beneran dibayar customer)
  fee INT NOT NULL DEFAULT 0,   -- porsi fee jasa titip dari total (ini "profit" kamu)
  status VARCHAR(20) DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (outlet_id) REFERENCES outlets(id)
);

-- Kalau database sudah pernah dibuat sebelum kolom "fee"/"outlet_id" ini ada
-- (CREATE TABLE IF NOT EXISTS di atas gak akan nambahin kolom ke tabel lama),
-- jalankan manual sekali:
-- ALTER TABLE orders ADD COLUMN fee INT NOT NULL DEFAULT 0 AFTER total;
-- ALTER TABLE orders ADD COLUMN outlet_id VARCHAR(50) AFTER admin_wa;

CREATE TABLE IF NOT EXISTS order_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  item_id VARCHAR(50) NOT NULL,
  size ENUM('R','L') NOT NULL,
  qty INT NOT NULL,
  subtotal INT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (item_id) REFERENCES menu_items(id)
);