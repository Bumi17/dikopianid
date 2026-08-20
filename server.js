// server.js — Backend dikopian.id
// Backend custom pakai Node.js bawaan (http) + MySQL lewat db.js.
// Fitur: REST API menu, update stok oleh admin, dan push real-time ke semua
// pengunjung lewat Server-Sent Events (SSE).
//
// PERUBAHAN dari versi sebelumnya:
// 1. FIX BUG: modul "fs" sekarang di-require (sebelumnya dipakai di
//    serveStatic tapi lupa di-import, bikin server crash tiap serve file statis).
// 2. Tambah "dotenv" supaya baca konfigurasi dari file .env.
// 3. Semua pemanggilan fungsi dari db.js sekarang pakai "await", karena
//    db.js versi MySQL bersifat async (beda dari node:sqlite yang sync).

require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");

const PORT = process.env.PORT || 3000;
// GANTI password admin ini sebelum dipakai serius (atau set env ADMIN_PASSWORD)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";

const PUBLIC_DIR = path.join(__dirname, "public");
const UPLOADS_DIR = path.join(PUBLIC_DIR, "uploads");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};
const MAX_IMAGE_BYTES = 3 * 1024 * 1024; // 3MB per foto

// Terima data URI base64 ("data:image/jpeg;base64,...."), validasi tipe &
// ukuran, simpan ke /public/uploads, dan balikin path publiknya.
function saveBase64Image(itemId, dataUri) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUri || "");
  if (!match) throw new Error("Format gambar tidak didukung (harus jpg/png/webp)");
  const mimeType = match[1];
  const ext = ALLOWED_IMAGE_TYPES[mimeType];
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error("Ukuran gambar maksimal 3MB");

  // Nama file dibuat dari itemId (sudah berupa slug aman) + random hex,
  // jadi gak mungkin dipakai buat path traversal / nimpa file orang lain.
  const safeId = String(itemId).replace(/[^a-z0-9-]/gi, "");
  const fileName = `${safeId}-${crypto.randomBytes(6).toString("hex")}${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buffer);
  return `/uploads/${fileName}`;
}

// --- SSE: daftar client yang lagi "nyambung" untuk dikirimi update ---
// BARU: tiap client sekarang nyimpen outletId-nya juga, karena menu
// (stok/availability) itu udah per-cabang, jadi broadcast harus di-scope
// ke client yang lagi liat cabang yang sama aja.
let sseClients = []; // { res, outletId }

// Broadcast ke client yang lagi liat 1 cabang tertentu (dipakai kalau yang
// berubah cuma stok di 1 cabang, misal abis /api/admin/stock atau /api/order)
async function broadcastOutlet(outletId) {
  const clients = sseClients.filter((c) => c.outletId === outletId);
  if (clients.length === 0) return;
  try {
    const menu = await db.getMenu(outletId);
    const payload = `event: menu-update\ndata: ${JSON.stringify(menu)}\n\n`;
    clients.forEach((c) => {
      try {
        c.res.write(payload);
      } catch (e) {
        // client mungkin sudah putus, biarkan, nanti dibersihkan di 'close'
      }
    });
  } catch (e) {}
}

// Broadcast ke SEMUA client yang lagi connect, tiap cabang dapet menu
// versinya sendiri-sendiri (dipakai kalau yang berubah itu katalog: nama
// item, harga, kategori baru, item dihapus, dst — soalnya itu ngefek ke
// semua cabang sekaligus)
async function broadcastAllOutlets() {
  const outletIds = [...new Set(sseClients.map((c) => c.outletId))];
  for (const outletId of outletIds) {
    await broadcastOutlet(outletId);
  }
}

function broadcastToOne(res, menu) {
  res.write(`event: menu-update\ndata: ${JSON.stringify(menu)}\n\n`);
}

// --- Token admin sederhana (session token di memori, hilang kalau server restart) ---
// --- Token admin dengan expiry (session token di memori, hilang kalau server restart) ---
const ADMIN_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // token berlaku 2 jam
const adminTokens = new Map(); // token -> waktu kadaluarsa (ms)

function isAuthorized(req) {
  const token = req.headers["x-admin-token"];
  if (!token || !adminTokens.has(token)) return false;
  const expiresAt = adminTokens.get(token);
  if (Date.now() > expiresAt) {
    adminTokens.delete(token);
    return false;
  }
  return true;
}

// Bersihin token yang udah kadaluarsa tiap 10 menit, biar Map gak numpuk terus
setInterval(() => {
  const now = Date.now();
  for (const [token, expiresAt] of adminTokens) {
    if (now > expiresAt) adminTokens.delete(token);
  }
}, 10 * 60 * 1000);

// --- Rate limit sederhana untuk /api/admin/login (cegah brute-force password) ---
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 menit
const loginAttempts = new Map(); // ip -> { count, windowStart }

function isLoginRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.set(ip, { count: 0, windowStart: now });
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function recordFailedLogin(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, windowStart: Date.now() };
  entry.count += 1;
  loginAttempts.set(ip, entry);
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Batas ukuran body per request. Foto disimpan sebagai base64 di JSON, jadi
// perlu batas yang cukup longgar untuk foto (~3MB asli jadi ~4MB base64),
// tapi tetap ada batas biar gak ada yang iseng kirim payload raksasa.
const MAX_BODY_BYTES = 6 * 1024 * 1024; // 6MB

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Body terlalu besar"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// --- Static file server sederhana untuk folder /public ---
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, urlPath) {
  let filePath = urlPath === "/" ? "/index.html" : urlPath;
  filePath = path.join(PUBLIC_DIR, filePath);

  // Cegah path traversal (../../dst)
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("404 Not Found");
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  });
}

// --- Server utama ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // CORS ringan (kalau frontend dihost terpisah dari backend)
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-admin-token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  // GET /api/config -> nilai konfigurasi publik yang perlu dipakai frontend
  // (fee_per_item disimpan di DB lewat db.js, biar admin bisa ubah dari UI
  // tanpa restart server, dan frontend selalu sinkron sama backend)
  if (pathname === "/api/config" && req.method === "GET") {
    try {
      const feePerItem = await db.getFeePerItem();
      return sendJSON(res, 200, { feePerItem });
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal mengambil config" });
    }
  }

  // GET /api/outlets -> daftar cabang AKTIF (buat selector di index.html)
  if (pathname === "/api/outlets" && req.method === "GET") {
    try {
      const outlets = await db.listOutlets();
      return sendJSON(res, 200, { outlets });
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal mengambil daftar cabang" });
    }
  }

  // GET /api/menu?outlet=<outletId> -> ambil data menu + stok terkini cabang itu
  if (pathname === "/api/menu" && req.method === "GET") {
    const outletId = url.searchParams.get("outlet");
    if (!outletId) return sendJSON(res, 400, { error: "Parameter outlet wajib diisi" });
    try {
      const menu = await db.getMenu(outletId);
      return sendJSON(res, 200, menu);
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal membaca menu" });
    }
  }

  // GET /api/events?outlet=<outletId> -> SSE stream, push tiap ada perubahan stok cabang itu
  if (pathname === "/api/events" && req.method === "GET") {
    const outletId = url.searchParams.get("outlet");
    if (!outletId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Parameter outlet wajib diisi" }));
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write("\n");
    const client = { res, outletId };
    sseClients.push(client);

    // Kirim snapshot awal begitu connect
    try {
      const menu = await db.getMenu(outletId);
      broadcastToOne(res, menu);
    } catch (e) {}

    // Jaga koneksi tetap hidup (beberapa host proxy suka motong koneksi idle)
    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch (e) {}
    }, 25000);

    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients = sseClients.filter((c) => c !== client);
    });
    return;
  }

  // POST /api/admin/login -> tukar password dengan token
  if (pathname === "/api/admin/login" && req.method === "POST") {
    const ip = req.socket.remoteAddress || "unknown";
    if (isLoginRateLimited(ip)) {
      return sendJSON(res, 429, { error: "Terlalu banyak percobaan login, coba lagi 15 menit lagi" });
    }
    try {
      const body = await readBody(req);
      if (body.password === ADMIN_PASSWORD) {
        loginAttempts.delete(ip); // reset percobaan gagal kalau berhasil login
        const token = crypto.randomBytes(24).toString("hex");
        adminTokens.set(token, Date.now() + ADMIN_TOKEN_TTL_MS);
        return sendJSON(res, 200, { token });
      }
      recordFailedLogin(ip);
      return sendJSON(res, 401, { error: "Password salah" });
    } catch (e) {
      return sendJSON(res, 400, { error: "Request tidak valid" });
    }
  }

  // POST /api/admin/stock -> update stok / ketersediaan 1 item DI 1 CABANG
  // body: { outletId, categoryId, itemId, size: "R"|"L", stock: number, available: boolean }
  if (pathname === "/api/admin/stock" && req.method === "POST") {
    if (!isAuthorized(req)) {
      return sendJSON(res, 401, { error: "Belum login admin" });
    }
    try {
      const body = await readBody(req);
      const { outletId, categoryId, itemId, size, stock, available } = body;

      if (!outletId || !categoryId || !itemId || !size) {
        return sendJSON(res, 400, { error: "outletId, categoryId, itemId, dan size wajib diisi" });
      }
      if (stock !== undefined && (!Number.isInteger(stock) || stock < 0)) {
        return sendJSON(res, 400, { error: "stock harus angka bulat >= 0" });
      }

      const updated = await db.updateStock(outletId, categoryId, itemId, size, { stock, available });
      if (!updated) return sendJSON(res, 404, { error: "Menu tidak ditemukan" });

      broadcastOutlet(outletId);
      return sendJSON(res, 200, { ok: true, menu: updated });
    } catch (e) {
      return sendJSON(res, 400, { error: "Request tidak valid" });
    }
  }

  // POST /api/order -> customer checkout, simpan pesanan + kurangi stok
  // body: { outletId, items: [{itemId,size,qty}], customerName, adminWa }
  if (pathname === "/api/order" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const order = await db.createOrder(body);
      broadcastOutlet(order.outletId);
      return sendJSON(res, 200, { ok: true, order });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal membuat pesanan" });
    }
  }

  // GET /api/admin/orders?from=YYYY-MM-DD&to=YYYY-MM-DD&outlet=<outletId> -> riwayat order
  if (pathname === "/api/admin/orders" && req.method === "GET") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const orders = await db.listOrders({
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        outletId: url.searchParams.get("outlet") || undefined,
      });
      return sendJSON(res, 200, { orders });
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal mengambil riwayat order" });
    }
  }

  // GET /api/admin/report?from=YYYY-MM-DD&to=YYYY-MM-DD&outlet=<outletId> -> laporan penjualan
  if (pathname === "/api/admin/report" && req.method === "GET") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const report = await db.getReport({
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        outletId: url.searchParams.get("outlet") || undefined,
      });
      return sendJSON(res, 200, report);
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal membuat laporan" });
    }
  }

  // POST /api/admin/categories -> tambah kategori baru
  // body: { name }
  if (pathname === "/api/admin/categories" && req.method === "POST") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const body = await readBody(req);
      const category = await db.addCategory({ name: body.name });
      broadcastAllOutlets();
      return sendJSON(res, 200, { ok: true, category });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal menambah kategori" });
    }
  }

  // POST /api/admin/items -> tambah item baru ke menu (otomatis kedaftar ke
  // semua cabang aktif, stok 0 / belum tersedia - admin aktifin di Kelola Stok)
  // body: { categoryId, name, description, sizes: { R:{priceOriginal,priceJasdor}, L:{...} } }
  if (pathname === "/api/admin/items" && req.method === "POST") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const body = await readBody(req);
      const { itemId } = await db.addItem({
        categoryId: body.categoryId,
        name: body.name,
        description: body.description,
        sizes: body.sizes,
      });
      broadcastAllOutlets();
      return sendJSON(res, 200, { ok: true, itemId });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal menambah item" });
    }
  }

  // PUT /api/admin/items/:itemId -> edit nama/deskripsi/harga item (shared di semua cabang)
  if (pathname.startsWith("/api/admin/items/") && req.method === "PUT") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    const itemId = decodeURIComponent(pathname.slice("/api/admin/items/".length));
    try {
      const body = await readBody(req);
      const ok = await db.updateItem(itemId, {
        name: body.name,
        description: body.description,
        sizes: body.sizes,
      });
      if (!ok) return sendJSON(res, 404, { error: "Item tidak ditemukan" });
      broadcastAllOutlets();
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal mengubah item" });
    }
  }

  // DELETE /api/admin/items/:itemId -> hapus item (ditolak kalau sudah pernah dipesan)
  if (pathname.startsWith("/api/admin/items/") && req.method === "DELETE") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    const itemId = decodeURIComponent(pathname.slice("/api/admin/items/".length));
    try {
      const ok = await db.deleteItem(itemId);
      if (!ok) return sendJSON(res, 404, { error: "Item tidak ditemukan" });
      broadcastAllOutlets();
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      const status = e.code === "ITEM_IN_USE" ? 409 : 400;
      return sendJSON(res, status, { error: e.message || "Gagal menghapus item" });
    }
  }

  // POST /api/admin/items/:itemId/image -> upload/ganti foto item
  // body: { image: "data:image/jpeg;base64,...." }
  if (pathname.match(/^\/api\/admin\/items\/[^/]+\/image$/) && req.method === "POST") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    const itemId = decodeURIComponent(pathname.split("/")[4]);
    try {
      const body = await readBody(req);
      const imageUrl = saveBase64Image(itemId, body.image);
      const ok = await db.setItemImage(itemId, imageUrl);
      if (!ok) return sendJSON(res, 404, { error: "Item tidak ditemukan" });
      broadcastAllOutlets();
      return sendJSON(res, 200, { ok: true, imageUrl });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal upload foto" });
    }
  }

  // --- Kelola cabang (outlets) ---

  // GET /api/admin/outlets -> daftar SEMUA cabang (aktif+nonaktif), buat tab Kelola Cabang
  if (pathname === "/api/admin/outlets" && req.method === "GET") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const outlets = await db.listOutlets({ includeInactive: true });
      return sendJSON(res, 200, { outlets });
    } catch (e) {
      return sendJSON(res, 500, { error: "Gagal mengambil daftar cabang" });
    }
  }

  // POST /api/admin/outlets -> tambah cabang baru
  // body: { name, address }
  if (pathname === "/api/admin/outlets" && req.method === "POST") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const body = await readBody(req);
      const outlets = await db.addOutlet({ name: body.name, address: body.address });
      return sendJSON(res, 200, { ok: true, outlets });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal menambah cabang" });
    }
  }

  // PUT /api/admin/outlets/:outletId -> edit nama/alamat/status aktif cabang
  // body: { name, address, active }
  if (pathname.startsWith("/api/admin/outlets/") && req.method === "PUT") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    const outletId = decodeURIComponent(pathname.slice("/api/admin/outlets/".length));
    try {
      const body = await readBody(req);
      const outlets = await db.updateOutlet(outletId, {
        name: body.name,
        address: body.address,
        active: body.active,
      });
      if (!outlets) return sendJSON(res, 404, { error: "Cabang tidak ditemukan" });
      return sendJSON(res, 200, { ok: true, outlets });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal mengubah cabang" });
    }
  }

  // POST /api/admin/settings -> ubah setting (saat ini cuma feePerItem)
  // body: { feePerItem: number }
  if (pathname === "/api/admin/settings" && req.method === "POST") {
    if (!isAuthorized(req)) return sendJSON(res, 401, { error: "Belum login admin" });
    try {
      const body = await readBody(req);
      if (body.feePerItem !== undefined) {
        const fee = Number(body.feePerItem);
        if (!Number.isFinite(fee) || fee < 0) {
          return sendJSON(res, 400, { error: "feePerItem harus angka >= 0" });
        }
        await db.setSetting("fee_per_item", fee);
      }
      const feePerItem = await db.getFeePerItem();
      return sendJSON(res, 200, { ok: true, feePerItem });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message || "Gagal menyimpan setting" });
    }
  }

  // Selain endpoint API, layani file statis (index.html, admin.html, dst)
  if (req.method === "GET") {
    return serveStatic(req, res, pathname);
  }

  sendJSON(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`dikopian.id backend jalan di http://localhost:${PORT}`);
  console.log(`Password admin: ${ADMIN_PASSWORD} (ganti lewat env ADMIN_PASSWORD)`);
});