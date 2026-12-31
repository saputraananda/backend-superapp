// ════════════════════════════════════════════════════════════════════════════
// Skema Warehouse Management System (rancangan: agent/WarehouseWaschen.md)
// Dibuat otomatis saat SuperApp start (CREATE TABLE IF NOT EXISTS / cek kolom).
//   DB utama SuperApp : mst_purchase_classification_item, tr_purchase_request_item, dan seluruh data
//                       Gudang Sentral (mst_warehouse, mst_wh_item, mst_wh_item_link, tr_wh_*)
//   DB my_waschen     : gudang outlet — mst_petty_cash_category_item, tr_petty_cash.item_id,
//                       tr_outlet_incoming, tr_stock_count (lokasi outlet)
// ════════════════════════════════════════════════════════════════════════════

import { safeQuery, safeMyWaschenQuery, safeCleanoxQuery } from "../../../db/pool.js";

/** company_id unit bisnis (mst_company). */
export const COMPANY = { WASCHEN: 5, IKM: 2, CLEANOX: 3 };
/** Gudang pusat (mst_warehouse.code). */
export const WAREHOUSE_ALORA_CODE = "WH-ALORA";
export const WMS_APP_HREF = "/warehouse-management-system";

export const MAIN_TABLES = [
    `CREATE TABLE IF NOT EXISTS \`mst_purchase_classification_item\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`classification_id\` int NOT NULL COMMENT 'mst_purchase_classification.id',
        \`company_id\` int NOT NULL COMMENT 'unit bisnis pemilik item (5 = Waschen Laundry)',
        \`item_id\` int unsigned NOT NULL COMMENT 'Waschen: my_waschen.mst_inventory_item.id',
        \`is_active\` tinyint(1) NOT NULL DEFAULT '1',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_pci\` (\`classification_id\`,\`company_id\`,\`item_id\`),
        KEY \`idx_pci_item\` (\`company_id\`,\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
      COMMENT='Item turunan klasifikasi pembelian (WMS)'`,
    `CREATE TABLE IF NOT EXISTS \`tr_purchase_request_item\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`pr_id\` int NOT NULL,
        \`classification_id\` int DEFAULT NULL,
        \`company_id\` int NOT NULL,
        \`item_id\` int unsigned NOT NULL,
        \`item_name\` varchar(150) NOT NULL COMMENT 'snapshot nama item',
        \`unit\` varchar(30) DEFAULT NULL COMMENT 'snapshot satuan',
        \`qty\` decimal(14,2) NOT NULL DEFAULT '0.00' COMMENT 'qty dibeli (satuan item)',
        \`unit_price\` decimal(14,2) DEFAULT NULL,
        \`wh_status\` enum('Menunggu','Diterima','Ditolak') NOT NULL DEFAULT 'Menunggu',
        \`qty_received\` decimal(14,2) DEFAULT NULL,
        \`received_by\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`received_at\` datetime DEFAULT NULL COMMENT 'WIB',
        \`photo_url\` varchar(500) DEFAULT NULL,
        \`notes\` varchar(500) DEFAULT NULL,
        \`reject_reason\` varchar(255) DEFAULT NULL,
        \`created_by\` int DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`idx_pri_pr\` (\`pr_id\`),
        KEY \`idx_pri_status\` (\`wh_status\`),
        KEY \`idx_pri_item\` (\`company_id\`,\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
      COMMENT='Item pembelian per pengajuan (dipilih Finance saat bayar) + status terima Gudang Sentral'`,
    `CREATE TABLE IF NOT EXISTS \`tr_purchase_request_item_plan\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`pr_id\` int NOT NULL,
        \`company_id\` int NOT NULL,
        \`item_id\` int unsigned NOT NULL,
        \`item_name\` varchar(150) NOT NULL COMMENT 'snapshot nama item',
        \`unit\` varchar(30) DEFAULT NULL COMMENT 'snapshot satuan',
        \`qty\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`unit_price\` decimal(14,2) DEFAULT NULL COMMENT 'perkiraan harga satuan dari GA',
        \`created_by\` int DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`idx_prip_pr\` (\`pr_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
      COMMENT='Item rencana pilihan GA (saat mengajukan / ACC GA) — isian awal form bayar Finance, belum masuk Warehouse'`,
    // ── Gudang Sentral (gudang pusat, terpisah dari gudang outlet di DB unit bisnis) ──
    `CREATE TABLE IF NOT EXISTS \`mst_wh_item\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`code\` varchar(60) NOT NULL,
        \`name\` varchar(150) NOT NULL,
        \`unit\` varchar(30) NOT NULL,
        \`description\` varchar(255) DEFAULT NULL,
        \`is_active\` tinyint(1) NOT NULL DEFAULT '1',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_item_code\` (\`code\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Master item Gudang Sentral'`,
    `CREATE TABLE IF NOT EXISTS \`mst_wh_item_link\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`wh_item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`company_id\` int NOT NULL COMMENT 'unit bisnis pemilik item (5 = Waschen Laundry)',
        \`item_id\` int unsigned NOT NULL COMMENT 'Waschen: my_waschen.mst_inventory_item.id',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_link_unit\` (\`company_id\`,\`item_id\`),
        UNIQUE KEY \`uq_wh_link_item\` (\`wh_item_id\`,\`company_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Pasangan item Gudang Sentral dengan item unit bisnis'`,
    `CREATE TABLE IF NOT EXISTS \`mst_warehouse\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`code\` varchar(30) NOT NULL,
        \`name\` varchar(100) NOT NULL,
        \`company_id\` int DEFAULT NULL COMMENT 'NULL = gudang pusat Alora Group',
        \`is_active\` tinyint(1) NOT NULL DEFAULT '1',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_code\` (\`code\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_stock\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`warehouse_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`qty_current\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`min_stock\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_stock\` (\`warehouse_id\`,\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_transfer\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`transfer_no\` varchar(30) NOT NULL,
        \`warehouse_id\` int unsigned NOT NULL,
        \`notes\` varchar(500) DEFAULT NULL,
        \`created_by\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'WIB',
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_transfer_no\` (\`transfer_no\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Header distribusi Warehouse -> outlet'`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_log\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`warehouse_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`movement\` enum('IN','OUT','SO','SELISIH_KIRIM') NOT NULL,
        \`qty\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`qty_before\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`qty_after\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`unit_price\` decimal(14,2) DEFAULT NULL,
        \`reference_type\` varchar(30) DEFAULT NULL COMMENT 'purchase_request | wh_receipt | transfer | outlet_incoming | stock_count',
        \`reference_id\` int unsigned DEFAULT NULL,
        \`employee_id\` int DEFAULT NULL,
        \`notes\` varchar(500) DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'WIB',
        PRIMARY KEY (\`id\`),
        KEY \`idx_whlog_item\` (\`warehouse_id\`,\`item_id\`,\`created_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Buku mutasi stok Warehouse'`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_receipt\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`receipt_no\` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'BM-YYMMDD-<id>; sama untuk 1 input multi item',
        \`warehouse_id\` int unsigned NOT NULL,
        \`source\` enum('saldo_awal','pembelian','hibah','lainnya') COLLATE utf8mb4_unicode_ci NOT NULL,
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`qty\` decimal(14,2) NOT NULL,
        \`unit_price\` decimal(14,2) DEFAULT NULL,
        \`notes\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`photo_url\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`employee_id\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`created_at\` datetime NOT NULL COMMENT 'WIB',
        PRIMARY KEY (\`id\`),
        KEY \`idx_wh_receipt_no\` (\`receipt_no\`),
        KEY \`idx_wh_receipt_item\` (\`warehouse_id\`, \`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Barang masuk Warehouse di luar pengajuan (saldo awal, pembelian langsung, hibah, lainnya)'`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_transfer_item\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`transfer_id\` int unsigned NOT NULL COMMENT 'tr_wh_transfer.id',
        \`warehouse_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`dest_unit\` varchar(20) NOT NULL DEFAULT 'waschen' COMMENT 'waschen | ikm | cleanox',
        \`outlet_id\` int unsigned NOT NULL DEFAULT '0' COMMENT 'my_waschen.mst_outlet.id; 0 = unit bisnis lain',
        \`qty_expected\` decimal(14,2) NOT NULL DEFAULT '0.00',
        \`qty_received\` decimal(14,2) DEFAULT NULL,
        \`unit_price\` decimal(14,2) DEFAULT NULL,
        \`status\` enum('Dikirim','Diterima','Ditolak','Dibatalkan') NOT NULL DEFAULT 'Dikirim',
        \`received_by\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`received_at\` datetime DEFAULT NULL COMMENT 'WIB',
        \`photo_url\` varchar(500) DEFAULT NULL,
        \`notes\` varchar(500) DEFAULT NULL,
        \`cancelled_by\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`cancelled_at\` datetime DEFAULT NULL COMMENT 'WIB',
        \`cancel_reason\` varchar(255) DEFAULT NULL,
        \`created_at\` datetime NOT NULL COMMENT 'WIB',
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_wh_transfer_item\` (\`transfer_id\`,\`item_id\`,\`dest_unit\`,\`outlet_id\`),
        KEY \`idx_wh_ti_status\` (\`warehouse_id\`,\`status\`,\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Baris distribusi Gudang Sentral + status terima (outlet: disamakan POS lewat tr_outlet_incoming)'`,
    `CREATE TABLE IF NOT EXISTS \`tr_wh_stock_count\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`warehouse_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_wh_item.id',
        \`qty_counted\` decimal(14,2) NOT NULL,
        \`qty_system_before\` decimal(14,2) DEFAULT NULL,
        \`employee_id\` int DEFAULT NULL,
        \`counted_at\` datetime NOT NULL COMMENT 'WIB',
        \`notes\` varchar(500) DEFAULT NULL,
        \`photo_url\` varchar(500) DEFAULT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`idx_wh_count\` (\`warehouse_id\`,\`item_id\`,\`counted_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='SO Gudang Sentral'`,
];

// Master vendor PT Cleanox Alora Indonesia (DB cleanox) — struktur sama dengan vendor Waschen
const CLEANOX_VENDOR_DDL = `CREATE TABLE IF NOT EXISTS \`mst_vendor\` (
        \`id\` int NOT NULL,
        \`nama_vendor\` varchar(100) NOT NULL,
        \`kategori\` varchar(100) NOT NULL,
        \`alamat\` text,
        \`kontak_person\` varchar(100) DEFAULT NULL,
        \`no_telepon_1\` varchar(20) DEFAULT NULL,
        \`no_telepon_2\` varchar(20) DEFAULT NULL,
        \`email\` varchar(100) DEFAULT NULL,
        \`status\` varchar(15) NOT NULL DEFAULT 'AKTIF',
        \`catatan_tambahan\` text,
        \`pengiriman\` varchar(100) DEFAULT NULL,
        PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

const MW_TABLES = [
    // Master vendor Waschen Laundry (terpisah dari vendor Gudang Sentral di DB utama)
    `CREATE TABLE IF NOT EXISTS \`mst_vendor\` (
        \`id\` int NOT NULL,
        \`nama_vendor\` varchar(100) NOT NULL,
        \`kategori\` varchar(100) NOT NULL,
        \`alamat\` text,
        \`kontak_person\` varchar(100) DEFAULT NULL,
        \`no_telepon_1\` varchar(20) DEFAULT NULL,
        \`no_telepon_2\` varchar(20) DEFAULT NULL,
        \`email\` varchar(100) DEFAULT NULL,
        \`status\` varchar(15) NOT NULL DEFAULT 'AKTIF',
        \`catatan_tambahan\` text,
        \`pengiriman\` varchar(100) DEFAULT NULL,
        PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    `CREATE TABLE IF NOT EXISTS \`mst_petty_cash_category_item\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`category_id\` int unsigned NOT NULL COMMENT 'mst_petty_cash_category.id',
        \`item_id\` int unsigned NOT NULL COMMENT 'mst_inventory_item.id',
        \`is_active\` tinyint(1) NOT NULL DEFAULT '1',
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_pcci\` (\`category_id\`,\`item_id\`),
        KEY \`idx_pcci_item\` (\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Item turunan kategori petty cash (WMS)'`,
    `CREATE TABLE IF NOT EXISTS \`tr_outlet_incoming\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`outlet_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL,
        \`source\` enum('transfer','petty_cash') NOT NULL,
        \`source_id\` int unsigned NOT NULL COMMENT 'tr_wh_transfer.id / tr_petty_cash.id',
        \`warehouse_id\` int unsigned DEFAULT NULL,
        \`qty_expected\` decimal(14,2) NOT NULL DEFAULT '0.00' COMMENT 'qty dikirim / dibeli',
        \`qty_received\` decimal(14,2) DEFAULT NULL,
        \`unit_price\` decimal(14,2) DEFAULT NULL,
        \`status\` enum('Dikirim','Diterima','Ditolak') NOT NULL DEFAULT 'Dikirim',
        \`received_by\` int DEFAULT NULL COMMENT 'mst_employee.employee_id',
        \`received_at\` datetime DEFAULT NULL COMMENT 'WIB',
        \`photo_url\` varchar(500) DEFAULT NULL,
        \`notes\` varchar(500) DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_incoming\` (\`source\`,\`source_id\`,\`outlet_id\`,\`item_id\`),
        KEY \`idx_incoming_outlet\` (\`outlet_id\`,\`status\`),
        KEY \`idx_incoming_item\` (\`item_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Barang Masuk outlet (distribusi WH / petty cash) + approval penerimaan'`,
    `CREATE TABLE IF NOT EXISTS \`tr_stock_count\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`location_type\` enum('outlet','warehouse') NOT NULL,
        \`location_id\` int unsigned NOT NULL,
        \`item_id\` int unsigned NOT NULL,
        \`qty_counted\` decimal(14,2) NOT NULL,
        \`qty_system_before\` decimal(14,2) DEFAULT NULL,
        \`source\` enum('outlet','management','migrasi') NOT NULL,
        \`employee_id\` int DEFAULT NULL,
        \`counted_at\` datetime NOT NULL COMMENT 'WIB',
        \`notes\` varchar(500) DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`idx_count_loc\` (\`location_type\`,\`location_id\`,\`item_id\`,\`counted_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Hitung stok: Set outlet, SO Management, SO Gudang, saldo awal migrasi'`,
];

async function hasColumn(query, table, column) {
    const [rows] = await query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
        [table, column]
    );
    return rows.length > 0;
}

async function ensureWarehouseSchema() {
    for (const sql of MAIN_TABLES) await safeQuery(sql);
    for (const sql of MW_TABLES) await safeMyWaschenQuery(sql);
    await safeCleanoxQuery(CLEANOX_VENDOR_DDL);

    // Pengajuan Alora: vendor bisa dari master vendor unit mana pun (NULL = Gudang Sentral / data lama)
    if (!(await hasColumn(safeQuery, "tr_purchase_request", "vendor_source"))) {
        await safeQuery(
            `ALTER TABLE \`tr_purchase_request\`
             ADD COLUMN \`vendor_source\` varchar(20) NULL COMMENT 'alora|waschen|ikm|cleanox; NULL = alora' AFTER \`vendor_id\``
        );
    }

    if (!(await hasColumn(safeMyWaschenQuery, "tr_petty_cash", "item_id"))) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_petty_cash\`
             ADD COLUMN \`item_id\` int unsigned NULL COMMENT 'Item turunan kategori (WMS); NULL = bukan barang inventory' AFTER \`category\``
        );
    }

    // Petty cash multi item (qty + harga per item). Data lama tr_petty_cash.item_id (satu item) disalin ke sini;
    // tr_petty_cash.item_id tetap diisi item pertama (kompatibel). POS membuat Barang Masuk per item.
    await safeMyWaschenQuery(
        `CREATE TABLE IF NOT EXISTS \`tr_petty_cash_item\` (
            \`id\` int unsigned NOT NULL AUTO_INCREMENT,
            \`petty_cash_id\` int NOT NULL,
            \`item_id\` int unsigned NOT NULL COMMENT 'mst_inventory_item.id',
            \`qty\` decimal(14,2) NOT NULL DEFAULT '1.00',
            \`unit_price\` decimal(14,2) DEFAULT NULL,
            \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE KEY \`uq_pci_item\` (\`petty_cash_id\`,\`item_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
          COMMENT='Item barang petty cash (dipilih admin SuperApp) — Barang Masuk outlet per item'`
    );
    await safeMyWaschenQuery(
        `INSERT IGNORE INTO tr_petty_cash_item (petty_cash_id, item_id, qty, unit_price)
         SELECT id, item_id, COALESCE(NULLIF(qty, 0), 1), unit_price FROM tr_petty_cash
         WHERE item_id IS NOT NULL AND type = 'Keluar'`
    );

    // Tahap 3: distribusi boleh dibatalkan Warehouse selama belum diterima outlet
    const [[st]] = await safeMyWaschenQuery(
        `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_outlet_incoming' AND COLUMN_NAME = 'status'`
    );
    if (st && !String(st.t).includes("Dibatalkan")) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_outlet_incoming\`
             MODIFY \`status\` enum('Dikirim','Diterima','Ditolak','Dibatalkan') NOT NULL DEFAULT 'Dikirim'`
        );
    }
    if (!(await hasColumn(safeMyWaschenQuery, "tr_outlet_incoming", "cancelled_by"))) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_outlet_incoming\`
             ADD COLUMN \`cancelled_by\` int NULL COMMENT 'mst_employee.employee_id (Warehouse)' AFTER \`notes\`,
             ADD COLUMN \`cancelled_at\` datetime NULL COMMENT 'WIB' AFTER \`cancelled_by\`,
             ADD COLUMN \`cancel_reason\` varchar(255) NULL AFTER \`cancelled_at\``
        );
    }

    // Distribusi ke unit bisnis lain (IKM / Cleanox): outlet_id = 0, langsung Diterima
    if (!(await hasColumn(safeMyWaschenQuery, "tr_outlet_incoming", "dest_unit"))) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_outlet_incoming\`
             ADD COLUMN \`dest_unit\` varchar(20) NOT NULL DEFAULT 'waschen' COMMENT 'waschen | ikm | cleanox' AFTER \`outlet_id\``
        );
    }

    if (!(await hasColumn(safeMyWaschenQuery, "tr_stock_count", "photo_url"))) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_stock_count\` ADD COLUMN \`photo_url\` varchar(500) NULL AFTER \`notes\``
        );
    }

    // Kiriman Gudang Sentral di outlet → baris distribusinya di DB utama (tr_wh_transfer_item)
    if (!(await hasColumn(safeMyWaschenQuery, "tr_outlet_incoming", "wh_transfer_item_id"))) {
        await safeMyWaschenQuery(
            `ALTER TABLE \`tr_outlet_incoming\`
             ADD COLUMN \`wh_transfer_item_id\` int unsigned NULL COMMENT 'DB utama tr_wh_transfer_item.id (source transfer)' AFTER \`source_id\``
        );
    }

    await safeQuery(
        `INSERT IGNORE INTO mst_warehouse (code, name, company_id) VALUES (?, 'Gudang Sentral', NULL)`,
        [WAREHOUSE_ALORA_CODE]
    );

    // Aplikasi Portal "Warehouse Management System" — daftar sekali bila belum ada.
    // Hak akses awal = sama dengan My Waschen; selanjutnya diatur di Master Data SuperApp → Menu.
    // Posisi tepat setelah My Waschen (app sesudahnya digeser 1).
    const [exists] = await safeQuery(`SELECT 1 FROM mst_apps WHERE href = ? LIMIT 1`, [WMS_APP_HREF]);
    if (!exists.length) {
        const [mwRows] = await safeQuery(
            `SELECT authorization, sort_order FROM mst_apps WHERE href = '/my-waschen' LIMIT 1`
        );
        const mw = mwRows[0] || null;
        let sortOrder;
        if (mw) {
            sortOrder = Number(mw.sort_order) + 1;
            await safeQuery(`UPDATE mst_apps SET sort_order = sort_order + 1 WHERE sort_order >= ?`, [sortOrder]);
        } else {
            const [[mx]] = await safeQuery(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS s FROM mst_apps`);
            sortOrder = mx.s;
        }
        await safeQuery(
            `INSERT INTO mst_apps (name, description, href, authorization, is_active, sort_order)
             VALUES ('Warehouse Management System', 'Gudang & Stok Unit Bisnis', ?, ?, 1, ?)`,
            [WMS_APP_HREF, mw?.authorization || "admin", sortOrder]
        );
    }
}

/** Promise sekali jalan; controller WMS cukup `await whSchemaReady`. */
export const whSchemaReady = ensureWarehouseSchema().catch((err) => {
    console.error("[ensureWarehouseSchema]", err);
});

let whAloraIdCache = null;
export async function getWarehouseAloraId() {
    if (whAloraIdCache) return whAloraIdCache;
    await whSchemaReady;
    const [rows] = await safeQuery(`SELECT id FROM mst_warehouse WHERE code = ? LIMIT 1`, [WAREHOUSE_ALORA_CODE]);
    whAloraIdCache = rows[0]?.id || null;
    return whAloraIdCache;
}
