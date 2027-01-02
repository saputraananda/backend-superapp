import fs from "fs";
import { commercialLinenIds, syncKomersilChild, deleteKomersilChild } from "./komersilSync.js";
import path from "path";
import { safeIKMQuery, safeQuery } from "../../../db/pool.js";
import { attachDraftFlags, getKurangKirimDraft } from "./kurangKirimDraft.js";

function toISODateString(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null;
}

function toPositiveInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseKg(v) {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Kg ditagihkan = kg aktual, minimal sebesar kg minimum (kg_agreement) RS per serah terima.
// Kg aktual = kg valet, kecuali kg admin (opsional) lebih besar.
// Kosong (null) selama kg aktual belum diisi.
function computeKgTotal(row) {
  const kgs = [parseKg(row.total_kg_valet), parseKg(row.total_kg_admin)].filter((n) => n != null);
  if (!kgs.length) return null;
  const actual = Math.max(...kgs);
  return Math.max(actual, parseKg(row.kg_agreement) ?? 0);
}

function parseExpress(v) {
  return v === true || v === 1 || v === "1" ? 1 : 0;
}

export const getHospitals = async (req, res) => {
  try {
    const [rows] = await safeIKMQuery(
      "SELECT id, hospital_name, billing_by_kg, allow_express, kg_agreement FROM mst_hospital ORDER BY hospital_name ASC"
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getHospitalRooms = async (req, res) => {
  try {
    const hospitalId = Number(req.params.hospitalId);
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: "Hospital ID invalid" });
    }
    const [rows] = await safeIKMQuery(
      "SELECT id, room_name FROM mst_rooms_rs WHERE hospital_id = ? ORDER BY room_name ASC",
      [hospitalId]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getLinenTransactions = async (req, res) => {
  try {
    const { hospital_id, room_id, kurang_kirim_only, startDate, endDate, search, page, limit } = req.query;

    const pg = toPositiveInt(page) ?? 1;
    const lm = Math.min(toPositiveInt(limit) ?? 25, 100);
    const offset = (pg - 1) * lm;

    const where = [];
    const params = [];

    if (hospital_id) {
      where.push("tr.hospital_id = ?");
      params.push(Number(hospital_id));
    }

    if (startDate) {
      where.push("tr.pickup_date >= ?");
      params.push(startDate + " 00:00:00");
    }

    if (endDate) {
      where.push("tr.pickup_date <= ?");
      params.push(endDate + " 23:59:59");
    }

    if (search?.trim()) {
      const like = `%${search.trim()}%`;
      where.push("(tr.form_number LIKE ? OR tr.notes_pickup LIKE ? OR tr.notes_delivery LIKE ? OR h.hospital_name LIKE ? OR tr.pickup_date LIKE ? OR tr.delivery_date LIKE ? OR tr.status LIKE ?)");
      params.push(like, like, like, like, like, like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    // Kurang / lebih kirim disamakan dengan LMS (Kurang Kirim Linen): dihitung per baris,
    // hanya linen reguler (komersil punya halaman sendiri), dan hanya formulir SELESAI.
    // Formulir yang belum selesai → NULL (tampil "—").
    const kurangLebihSql = `
             CASE WHEN tr.status = 'SELESAI' THEN COALESCE(SUM(CASE WHEN d.is_commercial = 0 AND d.qty_kotor > COALESCE(d.qty_bersih, 0)
               THEN d.qty_kotor - COALESCE(d.qty_bersih, 0) ELSE 0 END), 0) END AS kurang_kirim,
             CASE WHEN tr.status = 'SELESAI' THEN COALESCE(SUM(CASE WHEN d.is_commercial = 0 AND COALESCE(d.qty_bersih, 0) > d.qty_kotor
               THEN COALESCE(d.qty_bersih, 0) - d.qty_kotor ELSE 0 END), 0) END AS lebih_kirim`;
    const kurangOnlySql = kurang_kirim_only === 'true' || kurang_kirim_only === true
      ? 'HAVING kurang_kirim > 0 OR lebih_kirim > 0'
      : '';

    // Count SQL
    let countParams = [];
    if (room_id) {
      countParams.push(Number(room_id));
    }
    countParams = [...countParams, ...params];

    const countSql = `
      SELECT COUNT(*) AS total FROM (
        SELECT tr.id,${kurangLebihSql}
        FROM tr_linen_transaction tr
        LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
        LEFT JOIN tr_linen_transaction_detail d ON d.transaction_id = tr.id
        ${room_id ? 'INNER JOIN mst_hospital_linen_rooms hlr ON hlr.hospital_linen_id = d.hospital_linen_id AND hlr.room_id = ?' : ''}
        ${whereSql}
        GROUP BY tr.id
        ${kurangOnlySql}
      ) temp
    `;

    const [[{ total }]] = await safeIKMQuery(countSql, countParams);

    // Fetch SQL
    let selectParams = [];
    if (room_id) {
      selectParams.push(Number(room_id));
    }
    selectParams = [...selectParams, ...params];

    const fetchSql = `
      SELECT tr.id, tr.form_number, tr.hospital_id, tr.user_pickup, tr.user_delivery, tr.pickup_date, tr.delivery_date, tr.status, tr.notes_pickup, tr.notes_delivery,
             tr.total_kg_valet, tr.is_express, tr.total_kg_admin,
             h.hospital_name, h.billing_by_kg, h.allow_express, h.kg_agreement,
             COALESCE(SUM(d.qty_kotor), 0) AS total_kotor,
             COALESCE(SUM(d.qty_bersih), 0) AS total_bersih,${kurangLebihSql}
      FROM tr_linen_transaction tr
      LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
      LEFT JOIN tr_linen_transaction_detail d ON d.transaction_id = tr.id
      ${room_id ? 'INNER JOIN mst_hospital_linen_rooms hlr ON hlr.hospital_linen_id = d.hospital_linen_id AND hlr.room_id = ?' : ''}
      ${whereSql}
      GROUP BY tr.id
      ${kurangOnlySql}
      ORDER BY tr.pickup_date DESC, tr.id DESC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await safeIKMQuery(fetchSql, [...selectParams, lm, offset]);
    await attachDraftFlags(rows, "linen");

    rows.forEach(r => { r.kg_total = computeKgTotal(r); });

    if (rows.length) {
      const employeeIds = [...new Set(rows.flatMap(r => [r.user_pickup, r.user_delivery]).filter(Boolean))];
      if (employeeIds.length) {
        const ph = employeeIds.map(() => "?").join(",");
        const [emps] = await safeQuery(
          `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${ph})`,
          employeeIds
        );
        const empMap = new Map(emps.map(e => [e.employee_id, e.full_name]));
        rows.forEach(r => {
          r.pickup_by_name = empMap.get(r.user_pickup) || "-";
          r.delivery_by_name = empMap.get(r.user_delivery) || "-";
        });
      } else {
        rows.forEach(r => {
          r.pickup_by_name = "-";
          r.delivery_by_name = "-";
        });
      }
    }

    res.json({
      success: true,
      data: rows,
      pagination: {
        page: pg,
        limit: lm,
        total,
        totalPages: Math.ceil(total / lm),
      }
    });

  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getLinenTransactionById = async (req, res) => {
  try {
    const { id } = req.params;
    const roomId = req.query.room_id ? Number(req.query.room_id) : null;

    // Fetch Header
    const [headers] = await safeIKMQuery(
      `SELECT tr.id, tr.form_number, tr.hospital_id, tr.user_pickup, tr.user_delivery,
              tr.hospital_staff_pickup, tr.hospital_staff_delivery,
              tr.hospital_assistant_pickup, tr.hospital_assistant_delivery,
              tr.signature_valet_pickup, tr.signature_hospital_pickup, tr.signature_assistant_pickup,
              tr.signature_valet_delivery, tr.signature_hospital_delivery, tr.signature_assistant_delivery,
              tr.pickup_date, tr.delivery_date, tr.status, tr.notes_pickup, tr.notes_delivery,
              tr.total_kg_valet, tr.is_express, tr.total_kg_admin,
              h.hospital_name, h.billing_by_kg, h.allow_express,
              h.price_per_kg, h.express_price_per_kg, h.kg_agreement
       FROM tr_linen_transaction tr
       LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
       WHERE tr.id = ?`,
      [id]
    );

    if (!headers.length) {
      return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan" });
    }

    const header = headers[0];
    header.kg_total = computeKgTotal(header);
    const [[komersil]] = await safeIKMQuery(
      "SELECT id, form_number FROM tr_komersil_linen_transaction WHERE parent_transaction_id = ?", [id]);
    header.komersil = komersil || null;
    const employeeIds = [header.user_pickup, header.user_delivery].filter(Boolean);
    if (employeeIds.length) {
      const ph = employeeIds.map(() => "?").join(",");
      const [emps] = await safeQuery(
        `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${ph})`,
        employeeIds
      );
      const empMap = new Map(emps.map(e => [e.employee_id, e.full_name]));
      header.pickup_by_name = empMap.get(header.user_pickup) || "-";
      header.delivery_by_name = empMap.get(header.user_delivery) || "-";
    } else {
      header.pickup_by_name = "-";
      header.delivery_by_name = "-";
    }

    // Fetch Details
    let detailSql = `
      SELECT d.id, d.transaction_id, d.hospital_linen_id, d.room_id, d.qty_kotor, d.qty_bersih, d.notes,
             d.is_commercial, hl.washing_price_type, hl.grammage,
             hl.hospital_linen_name, hl.ownership_type,
             l.linen_name AS master_linen_name, sz.size_name, cl.color_name, mt.material_name,
             rr.room_name, COALESCE(rr.is_gudang_linen, 0) AS is_gudang_linen
      FROM tr_linen_transaction_detail d
      LEFT JOIN mst_rooms_rs rr ON rr.id = d.room_id
      LEFT JOIN mst_hospital_linen hl ON hl.id = d.hospital_linen_id
      LEFT JOIN mst_linen l ON l.id = hl.linen_id
      LEFT JOIN mst_size sz ON l.size_id = sz.id
      LEFT JOIN mst_color cl ON l.color_id = cl.id
      LEFT JOIN mst_material mt ON l.material_id = mt.id
    `;
    const params = [];
    if (roomId) {
      detailSql += `
        WHERE d.transaction_id = ? AND d.room_id = ?
      `;
      params.push(id, roomId);
    } else {
      detailSql += `
        WHERE d.transaction_id = ?
      `;
      params.push(id);
    }

    const [details] = await safeIKMQuery(detailSql, params);

    // Fetch Audit Logs
    const [auditLogs] = await safeIKMQuery(
      `SELECT id, action, user_id, username, full_name, role, old_values, new_values, created_at
       FROM tr_linen_transaction_audit
       WHERE transaction_id = ?
       ORDER BY id DESC`,
      [id]
    );

    const parsedLogs = auditLogs.map(log => {
      try {
        return {
          ...log,
          old_values: typeof log.old_values === "string" ? JSON.parse(log.old_values) : log.old_values,
          new_values: typeof log.new_values === "string" ? JSON.parse(log.new_values) : log.new_values
        };
      } catch {
        return log;
      }
    });

    const uniqueLinenIds = new Set();
    parsedLogs.forEach(log => {
      const oldD = log.old_values?.details || [];
      const newD = log.new_values?.details || [];
      oldD.forEach(d => { if (d.hospital_linen_id) uniqueLinenIds.add(d.hospital_linen_id); });
      newD.forEach(d => { if (d.hospital_linen_id) uniqueLinenIds.add(d.hospital_linen_id); });
    });

    const linenNameMap = new Map();
    if (uniqueLinenIds.size > 0) {
      const ids = [...uniqueLinenIds];
      const ph = ids.map(() => "?").join(",");
      const [linens] = await safeIKMQuery(
        `SELECT hl.id AS hospital_linen_id, hl.hospital_linen_name, 
                l.linen_name AS master_linen_name, sz.size_name, cl.color_name, mt.material_name
         FROM mst_hospital_linen hl
         LEFT JOIN mst_linen l ON l.id = hl.linen_id
         LEFT JOIN mst_size sz ON l.size_id = sz.id
         LEFT JOIN mst_color cl ON l.color_id = cl.id
         LEFT JOIN mst_material mt ON l.material_id = mt.id
         WHERE hl.id IN (${ph})`,
        ids
      );
      linens.forEach(l => {
        const parts = [l.master_linen_name, l.size_name, l.color_name, l.material_name].filter(Boolean);
        linenNameMap.set(l.hospital_linen_id, l.hospital_linen_name || parts.join(" "));
      });
    }

    const enrichedLogs = parsedLogs.map(log => {
      if (!log.old_values && !log.new_values) return log;

      const oldD = log.old_values?.details || [];
      const newD = log.new_values?.details || [];

      const enrichedOldD = oldD.map(d => ({
        ...d,
        linen_display_name: d.linen_display_name || linenNameMap.get(d.hospital_linen_id) || `Item #${d.hospital_linen_id}`
      }));
      const enrichedNewD = newD.map(d => ({
        ...d,
        linen_display_name: d.linen_display_name || linenNameMap.get(d.hospital_linen_id) || `Item #${d.hospital_linen_id}`
      }));

      return {
        ...log,
        old_values: log.old_values ? { ...log.old_values, details: enrichedOldD } : null,
        new_values: log.new_values ? { ...log.new_values, details: enrichedNewD } : null
      };
    });

    // Fetch Kurang Kirim Deliveries (Surat Jalan)
    const [deliveries] = await safeIKMQuery(
      `SELECT kd.id, kd.transaction_id, kd.surat_jalan_number, kd.delivery_date, kd.vehicle_number,
              kd.recipient_name, kd.hospital_staff, kd.valet_id, kd.signature_valet, kd.signature_hospital,
              kd.notes, kd.created_at,
              tr.pickup_date AS original_pickup_date,
              tr.form_number AS original_form_number,
              tr.total_kg_valet, tr.is_express, h.kg_agreement,
              CASE WHEN tr.total_kg_valet IS NULL THEN NULL ELSE GREATEST(tr.total_kg_valet, COALESCE(h.kg_agreement, 0)) END AS kg_total
       FROM tr_kurang_kirim_delivery kd
       LEFT JOIN tr_linen_transaction tr ON tr.id = kd.transaction_id
       LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
       WHERE kd.transaction_id = ?
       ORDER BY kd.delivery_date DESC, kd.id DESC`,
      [id]
    );

    let enrichedDeliveries = [];
    if (deliveries.length > 0) {
      // Get valet names
      const valetIds = [...new Set(deliveries.map(d => d.valet_id).filter(Boolean))];
      let valetMap = new Map();
      if (valetIds.length > 0) {
        const phValets = valetIds.map(() => "?").join(",");
        const [valetRows] = await safeQuery(
          `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${phValets})`,
          valetIds
        );
        valetMap = new Map(valetRows.map(v => [v.employee_id, v.full_name]));
      }

      // Fetch delivery details
      const deliveryIds = deliveries.map(d => d.id);
      const phDeliveries = deliveryIds.map(() => "?").join(",");
      const [allDeliveryDetails] = await safeIKMQuery(
        `${KK_DETAIL_SQL}
         WHERE kdd.delivery_id IN (${phDeliveries})
         ORDER BY kdd.id ASC`,
        deliveryIds
      );

      const detailsByDeliveryId = new Map();
      allDeliveryDetails.forEach(dt => {
        if (!detailsByDeliveryId.has(dt.delivery_id)) {
          detailsByDeliveryId.set(dt.delivery_id, []);
        }
        detailsByDeliveryId.get(dt.delivery_id).push(dt);
      });

      enrichedDeliveries = deliveries.map(d => ({
        ...d,
        valet_name: valetMap.get(d.valet_id) || "-",
        details: detailsByDeliveryId.get(d.id) || []
      }));
    }

    // TTD Serah Terima per Unit (fitur LMS). Tabel/kolom dibuat oleh LMS saat start; bila belum ada, abaikan.
    let unitSign = { required: false, rooms: [] };
    try {
      const [[flag]] = await safeIKMQuery(
        `SELECT unit_sign_required FROM tr_linen_transaction WHERE id = ?`, [id]);
      const [signRows] = await safeIKMQuery(
        `SELECT rs.room_id, r.room_name, COALESCE(r.is_gudang_linen, 0) AS is_gudang_linen,
                rs.nurse_name_pickup, rs.signature_nurse_pickup, rs.signature_valet_pickup, rs.signed_pickup_at,
                rs.nurse_name_delivery, rs.signature_nurse_delivery, rs.signature_valet_delivery, rs.signed_delivery_at
           FROM tr_linen_transaction_room_sign rs
           INNER JOIN mst_rooms_rs r ON r.id = rs.room_id
          WHERE rs.transaction_id = ?
          ORDER BY r.room_name`, [id]);
      unitSign = { required: Number(flag?.unit_sign_required) === 1, rooms: signRows };
    } catch (e) {
      if (e?.code !== "ER_NO_SUCH_TABLE" && e?.code !== "ER_BAD_FIELD_ERROR") throw e;
    }

    res.json({
      success: true,
      data: {
        header,
        details: details.map(d => {
          const parts = [d.master_linen_name, d.size_name, d.color_name, d.material_name].filter(Boolean);
          return {
            ...d,
            linen_display_name: d.hospital_linen_name || parts.join(" ")
          };
        }),
        auditLogs: enrichedLogs,
        kurangKirimDeliveries: enrichedDeliveries,
        kurangKirimDraft: await getKurangKirimDraft(id, "linen"),
        unitSign
      }
    });

  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── Audit Log Helpers ────────────────────────────────────────────────────────
async function writeAuditLog(transactionId, action, req, oldValues = null, newValues = null) {
  try {
    let userId = null;
    let username = "system";
    let fullName = "System Admin";
    const role = req.session?.userRole || "admin";

    if (req.session?.userEmail) {
      const [empRows] = await safeQuery(
        "SELECT employee_id, full_name, email FROM mst_employee WHERE email = ?",
        [req.session.userEmail]
      );
      if (empRows.length > 0) {
        userId = empRows[0].employee_id;
        username = req.session.userName || empRows[0].email;
        fullName = empRows[0].full_name;
      } else {
        userId = req.session.userId || null;
        username = req.session.userName || req.session.userEmail || "system";
        fullName = req.session.userName || "System Admin";
      }
    } else {
      userId = req.session?.user?.id || req.session?.user?.user_id || req.user?.id || null;
      username = req.session?.user?.username || req.session?.user?.email || req.user?.username || "system";
      fullName = req.session?.user?.employee?.full_name || req.session?.user?.name || req.user?.full_name || "System Admin";
    }

    await safeIKMQuery(
      `INSERT INTO tr_linen_transaction_audit 
       (transaction_id, action, user_id, username, full_name, role, old_values, new_values) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        transactionId,
        action,
        userId,
        username,
        fullName,
        role,
        oldValues ? JSON.stringify(oldValues) : null,
        newValues ? JSON.stringify(newValues) : null
      ]
    );
  } catch (err) {
    console.error("Failed to write audit log:", err.message);
  }
}

async function getTransactionSnapshot(transactionId) {
  const [headers] = await safeIKMQuery(
    "SELECT * FROM tr_linen_transaction WHERE id = ?",
    [transactionId]
  );
  if (!headers.length) return null;

  const [details] = await safeIKMQuery(
    `SELECT d.*, hl.hospital_linen_name,
            l.linen_name AS master_linen_name, sz.size_name, cl.color_name, mt.material_name
     FROM tr_linen_transaction_detail d
     LEFT JOIN mst_hospital_linen hl ON hl.id = d.hospital_linen_id
     LEFT JOIN mst_linen l ON l.id = hl.linen_id
     LEFT JOIN mst_size sz ON l.size_id = sz.id
     LEFT JOIN mst_color cl ON l.color_id = cl.id
     LEFT JOIN mst_material mt ON l.material_id = mt.id
     WHERE d.transaction_id = ?`,
    [transactionId]
  );

  return {
    header: headers[0],
    details: details.map(d => {
      const parts = [d.master_linen_name, d.size_name, d.color_name, d.material_name].filter(Boolean);
      return { ...d, linen_display_name: d.hospital_linen_name || parts.join(" ") };
    })
  };
}

// ── CRUD Endpoints ───────────────────────────────────────────────────────────
export const getEmployees = async (req, res) => {
  try {
    // company_id = 2 (IKM) diurutkan di atas, tapi nama di luar company tetap di-return
    const [rows] = await safeQuery(
      `SELECT employee_id, full_name, company_id
       FROM mst_employee
       WHERE exit_date IS NULL
       ORDER BY CASE WHEN company_id = 2 THEN 0 ELSE 1 END, full_name ASC`
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getHospitalLinens = async (req, res) => {
  try {
    const hospitalId = Number(req.params.hospitalId);
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: "Hospital ID invalid" });
    }
    const [rows] = await safeIKMQuery(
      `SELECT hl.id AS hospital_linen_id, hl.hospital_linen_name, hl.ownership_type,
              COALESCE(hl.is_commercial, 0) AS is_commercial,
              l.linen_name AS master_linen_name, sz.size_name, cl.color_name, mt.material_name,
              GROUP_CONCAT(hlr.room_id) AS room_ids
       FROM mst_hospital_linen hl
       LEFT JOIN mst_linen l ON l.id = hl.linen_id
       LEFT JOIN mst_size sz ON l.size_id = sz.id
       LEFT JOIN mst_color cl ON l.color_id = cl.id
       LEFT JOIN mst_material mt ON l.material_id = mt.id
       LEFT JOIN mst_hospital_linen_rooms hlr ON hlr.hospital_linen_id = hl.id
       WHERE hl.hospital_id = ? AND hl.is_active = 1
       GROUP BY hl.id, hl.hospital_linen_name, hl.ownership_type, hl.is_commercial, l.linen_name, sz.size_name, cl.color_name, mt.material_name
       ORDER BY hl.hospital_linen_name ASC, l.linen_name ASC`,
      [hospitalId]
    );
    res.json({
      success: true,
      data: rows.map(r => {
        const parts = [r.master_linen_name, r.size_name, r.color_name, r.material_name].filter(Boolean);
        return {
          ...r,
          linen_display_name: r.hospital_linen_name || parts.join(" ")
        };
      })
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createLinenTransaction = async (req, res) => {
  try {
    const {
      hospital_id,
      user_pickup,
      user_delivery,
      hospital_staff_pickup,
      hospital_staff_delivery,
      hospital_assistant_pickup,
      hospital_assistant_delivery,
      pickup_date,
      delivery_date,
      notes_pickup,
      notes_delivery,
      status,
      details,
      total_kg_valet,
      is_express,
      total_kg_admin
    } = req.body;

    if (!hospital_id || !user_pickup || !pickup_date) {
      return res.status(400).json({ success: false, message: "Parameter wajib tidak lengkap" });
    }

    // Generate form number: {hospitalCode}-{yyyymmdd}-{0001} (sequential per hospital+day)
    const d = new Date(pickup_date);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const yyyymmdd = `${yyyy}${mm}${dd}`;

    const [countResult] = await safeIKMQuery(
      `SELECT COUNT(*) as cnt FROM tr_linen_transaction
       WHERE hospital_id = ? AND DATE(pickup_date) = DATE(?)`,
      [Number(hospital_id), pickup_date]
    );
    const nextSeq = (countResult?.[0]?.cnt || 0) + 1;

    // Get the hospital_id code from mst_hospital
    const [hospitalRows] = await safeIKMQuery(
      `SELECT hospital_id FROM mst_hospital WHERE id = ?`,
      [Number(hospital_id)]
    );
    const hospitalCode = hospitalRows?.[0]?.hospital_id || hospital_id;
    const form_number = `${hospitalCode}-${yyyymmdd}-${String(nextSeq).padStart(3, '0')}`;

    // Insert Header
    const [result] = await safeIKMQuery(
      `INSERT INTO tr_linen_transaction 
       (form_number, hospital_id, user_pickup, user_delivery, hospital_staff_pickup, hospital_staff_delivery, hospital_assistant_pickup, hospital_assistant_delivery, pickup_date, delivery_date, status, notes_pickup, notes_delivery, total_kg_valet, is_express, total_kg_admin) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        form_number,
        Number(hospital_id),
        Number(user_pickup),
        user_delivery ? Number(user_delivery) : null,
        hospital_staff_pickup || null,
        hospital_staff_delivery || null,
        hospital_assistant_pickup || null,
        hospital_assistant_delivery || null,
        pickup_date,
        delivery_date || null,
        status || "PROSES",
        notes_pickup || null,
        notes_delivery || null,
        parseKg(total_kg_valet),
        parseExpress(is_express),
        parseKg(total_kg_admin)
      ]
    );

    const transactionId = result.insertId;

    // Insert Details
    if (details && Array.isArray(details) && details.length > 0) {
      // Linen komersil (is_commercial) ditandai; disalin ke formulir komersil anak
      const commercialIds = await commercialLinenIds(details.map(d => d.hospital_linen_id));
      const detailValues = [];
      const queryParams = [];
      details.forEach(d => {
        detailValues.push("(?, ?, ?, ?, ?, ?, ?)");
        queryParams.push(
          transactionId,
          Number(d.hospital_linen_id),
          d.room_id ? Number(d.room_id) : null,
          Number(d.qty_kotor || 0),
          d.qty_bersih !== undefined && d.qty_bersih !== null ? Number(d.qty_bersih) : null,
          d.notes || null,
          commercialIds.has(Number(d.hospital_linen_id)) ? 1 : 0
        );
      });

      await safeIKMQuery(
        `INSERT INTO tr_linen_transaction_detail 
         (transaction_id, hospital_linen_id, room_id, qty_kotor, qty_bersih, notes, is_commercial) 
         VALUES ${detailValues.join(", ")}`,
        queryParams
      );
    }
    await syncKomersilChild(transactionId, { syncBersih: true });

    // Capture snapshot for audit log
    const snapshot = await getTransactionSnapshot(transactionId);
    await writeAuditLog(transactionId, "PICKUP_KOTOR", req, null, snapshot);

    res.json({ success: true, message: "Transaksi berhasil dibuat", transactionId });

  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ success: false, message: "Nomor Formulir sudah digunakan" });
    }
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateLinenTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      form_number,
      user_pickup,
      user_delivery,
      hospital_staff_pickup,
      hospital_staff_delivery,
      hospital_assistant_pickup,
      hospital_assistant_delivery,
      pickup_date,
      delivery_date,
      notes_pickup,
      notes_delivery,
      status,
      details,
      total_kg_valet,
      is_express,
      total_kg_admin
    } = req.body;

    if (!form_number || !user_pickup || !pickup_date) {
      return res.status(400).json({ success: false, message: "Parameter wajib tidak lengkap" });
    }

    // Capture old snapshot
    const oldSnapshot = await getTransactionSnapshot(id);
    if (!oldSnapshot) {
      return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan" });
    }

    // Update Header
    await safeIKMQuery(
      `UPDATE tr_linen_transaction 
       SET form_number = ?, 
           user_pickup = ?, 
           user_delivery = ?,
           hospital_staff_pickup = ?,
           hospital_staff_delivery = ?,
           hospital_assistant_pickup = ?,
           hospital_assistant_delivery = ?,
           pickup_date = ?, 
           delivery_date = ?, 
           status = ?, 
           notes_pickup = ?,
           notes_delivery = ?,
           total_kg_valet = ?,
           is_express = ?,
           total_kg_admin = ?
       WHERE id = ?`,
      [
        form_number,
        Number(user_pickup),
        user_delivery ? Number(user_delivery) : null,
        hospital_staff_pickup || null,
        hospital_staff_delivery || null,
        hospital_assistant_pickup || null,
        hospital_assistant_delivery || null,
        pickup_date,
        delivery_date || null,
        status || "PROSES",
        notes_pickup || null,
        notes_delivery || null,
        parseKg(total_kg_valet),
        parseExpress(is_express),
        parseKg(total_kg_admin),
        id
      ]
    );

    // Status komersil baris lama (per linen+ruangan) dipertahankan; master hanya berlaku untuk baris baru
    const [prevRows] = await safeIKMQuery(
      "SELECT hospital_linen_id, room_id, is_commercial FROM tr_linen_transaction_detail WHERE transaction_id = ?",
      [id]
    );
    const prevCommercial = new Map(prevRows.map(r =>
      [`${Number(r.hospital_linen_id)}|${r.room_id == null ? "" : Number(r.room_id)}`, Number(r.is_commercial) === 1 ? 1 : 0]));

    // Delete old details
    await safeIKMQuery(
      "DELETE FROM tr_linen_transaction_detail WHERE transaction_id = ?",
      [id]
    );

    // Insert new details
    if (details && Array.isArray(details) && details.length > 0) {
      // Linen komersil (is_commercial) ditandai; disalin ke formulir komersil anak
      const commercialIds = await commercialLinenIds(details.map(d => d.hospital_linen_id));
      const detailValues = [];
      const queryParams = [];
      details.forEach(d => {
        detailValues.push("(?, ?, ?, ?, ?, ?, ?)");
        const prevFlag = prevCommercial.get(`${Number(d.hospital_linen_id)}|${d.room_id ? Number(d.room_id) : ""}`);
        queryParams.push(
          id,
          Number(d.hospital_linen_id),
          d.room_id ? Number(d.room_id) : null,
          Number(d.qty_kotor || 0),
          d.qty_bersih !== undefined && d.qty_bersih !== null ? Number(d.qty_bersih) : null,
          d.notes || null,
          prevFlag !== undefined ? prevFlag : (commercialIds.has(Number(d.hospital_linen_id)) ? 1 : 0)
        );
      });

      await safeIKMQuery(
        `INSERT INTO tr_linen_transaction_detail 
         (transaction_id, hospital_linen_id, room_id, qty_kotor, qty_bersih, notes, is_commercial) 
         VALUES ${detailValues.join(", ")}`,
        queryParams
      );
    }
    await syncKomersilChild(id, { syncBersih: true });

    // Capture new snapshot
    const newSnapshot = await getTransactionSnapshot(id);
    await writeAuditLog(id, "ADMIN", req, oldSnapshot, newSnapshot);

    res.json({ success: true, message: "Transaksi berhasil diperbarui" });

  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ success: false, message: "Nomor Formulir sudah digunakan" });
    }
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteLinenTransaction = async (req, res) => {
  try {
    const { id } = req.params;

    // Formulir komersil anak ikut dihapus (tidak punya FK cascade)
    const child = await deleteKomersilChild(id);
    if (!child.ok) {
      return res.status(400).json({ success: false, message: child.message });
    }

    // Delete header (cascades automatically delete details and audit logs)
    const [result] = await safeIKMQuery(
      "DELETE FROM tr_linen_transaction WHERE id = ?",
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan" });
    }

    res.json({ success: true, message: "Transaksi berhasil dihapus" });

  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getRekapCuciLinen = async (req, res) => {
  try {
    const { startDate, endDate, hospital_id, ownership_type } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, message: "Tanggal awal dan akhir harus diisi" });
    }

    // 1. Get hospitals
    let hospitalSql = "SELECT id, hospital_name FROM mst_hospital";
    let hospitalParams = [];
    if (hospital_id) {
      hospitalSql += " WHERE id = ?";
      hospitalParams.push(Number(hospital_id));
    }
    hospitalSql += " ORDER BY hospital_name ASC";
    const [hospitals] = await safeIKMQuery(hospitalSql, hospitalParams);

    if (hospitals.length === 0) {
      return res.json({ success: true, hospitals: [], linens: [], transactions: [] });
    }

    const hospitalIds = hospitals.map(h => h.id);
    const ph = hospitalIds.map(() => "?").join(",");

    // 2. Get active linens for these hospitals
    let linenSql = `
      SELECT 
        hl.id AS hospital_linen_id, 
        hl.hospital_id,
        hl.hospital_linen_name, 
        hl.ownership_type,
        hl.grammage,
        hl.washing_price_type,
        hl.washing_price,
        hl.rental_price,
        l.linen_name AS master_linen_name, 
        sz.size_name, 
        cl.color_name, 
        mt.material_name
      FROM mst_hospital_linen hl
      LEFT JOIN mst_linen l ON l.id = hl.linen_id
      LEFT JOIN mst_size sz ON l.size_id = sz.id
      LEFT JOIN mst_color cl ON l.color_id = cl.id
      LEFT JOIN mst_material mt ON l.material_id = mt.id
      WHERE hl.is_active = 1 AND COALESCE(hl.is_commercial, 0) = 0 AND hl.hospital_id IN (${ph})
    `;
    let linenParams = [...hospitalIds];

    if (ownership_type) {
      linenSql += " AND hl.ownership_type = ?";
      linenParams.push(ownership_type);
    }
    linenSql += " ORDER BY hl.hospital_id ASC, hl.hospital_linen_name ASC, l.linen_name ASC";
    const [linens] = await safeIKMQuery(linenSql, linenParams);

    // 3. Get transactions date-grouped counts
    const [txRows] = await safeIKMQuery(
      `SELECT 
        tr.hospital_id,
        DATE_FORMAT(tr.pickup_date, '%Y-%m-%d') as tx_date,
        d.hospital_linen_id,
        SUM(d.qty_kotor) as total_qty_kotor,
        SUM(d.qty_bersih) as total_qty_bersih
       FROM tr_linen_transaction tr
       JOIN tr_linen_transaction_detail d ON d.transaction_id = tr.id
       WHERE tr.hospital_id IN (${ph})
         AND tr.pickup_date >= ? 
         AND tr.pickup_date <= ?
       GROUP BY tr.hospital_id, DATE_FORMAT(tr.pickup_date, '%Y-%m-%d'), d.hospital_linen_id`,
      [...hospitalIds, startDate + " 00:00:00", endDate + " 23:59:59"]
    );

    res.json({
      success: true,
      hospitals,
      linens: linens.map(r => {
        const parts = [r.master_linen_name, r.size_name, r.color_name, r.material_name].filter(Boolean);
        return {
          ...r,
          linen_display_name: r.hospital_linen_name || parts.join(" ")
        };
      }),
      transactions: txRows
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getRekapKgLinen = async (req, res) => {
  try {
    const { startDate, endDate, hospital_id } = req.query;
    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, message: "Tanggal awal dan akhir harus diisi" });
    }
    if (!hospital_id) {
      return res.status(400).json({ success: false, message: "Pilih satu rumah sakit untuk export KG" });
    }

    const [hospitals] = await safeIKMQuery(
      `SELECT id, hospital_name, billing_by_kg, price_per_kg, express_price_per_kg, kg_agreement FROM mst_hospital WHERE id = ?`,
      [Number(hospital_id)]
    );
    if (!hospitals.length) {
      return res.status(404).json({ success: false, message: "Rumah sakit tidak ditemukan" });
    }
    if (!Number(hospitals[0].billing_by_kg)) {
      return res.status(400).json({ success: false, message: "RS ini tidak memakai billing per kilogram" });
    }

    const [details] = await safeIKMQuery(
      `SELECT
         tr.id,
         tr.form_number,
         tr.pickup_date,
         tr.delivery_date,
         tr.status,
         tr.total_kg_valet,
         tr.total_kg_admin,
         tr.is_express,
         DATE_FORMAT(tr.pickup_date, '%Y-%m-%d') AS tx_date,
         COALESCE(SUM(d.qty_kotor), 0) AS total_kotor,
         COALESCE(SUM(d.qty_bersih), 0) AS total_bersih
       FROM tr_linen_transaction tr
       LEFT JOIN tr_linen_transaction_detail d ON d.transaction_id = tr.id
       WHERE tr.hospital_id = ?
         AND tr.pickup_date >= ?
         AND tr.pickup_date <= ?
       GROUP BY tr.id
       ORDER BY tr.pickup_date ASC, tr.id ASC`,
      [Number(hospital_id), `${startDate} 00:00:00`, `${endDate} 23:59:59`]
    );

    const kgAgreement = parseKg(hospitals[0].kg_agreement);
    details.forEach((row) => {
      row.kg_agreement = kgAgreement;
      row.kg_total = computeKgTotal(row);
    });

    const dailyMap = new Map();
    details.forEach((row) => {
      const key = row.tx_date;
      if (!dailyMap.has(key)) {
        dailyMap.set(key, {
          tx_date: key,
          tx_count: 0,
          total_kg_valet: 0,
          total_kg_admin: 0,
          total_kg_agreement: 0,
          total_kg_tagih: 0,
          express_count: 0,
          total_kotor: 0,
          total_bersih: 0,
        });
      }
      const agg = dailyMap.get(key);
      agg.tx_count += 1;
      agg.total_kg_valet += Number(row.total_kg_valet || 0);
      agg.total_kg_admin += Number(row.total_kg_admin || 0);
      if (row.kg_total != null) {
        // Tambahan kg karena kg aktual di bawah minimum
        agg.total_kg_agreement += row.kg_total - Math.max(parseKg(row.total_kg_valet) ?? 0, parseKg(row.total_kg_admin) ?? 0);
        agg.total_kg_tagih += row.kg_total;
      }
      agg.express_count += Number(row.is_express) === 1 ? 1 : 0;
      agg.total_kotor += Number(row.total_kotor || 0);
      agg.total_bersih += Number(row.total_bersih || 0);
    });

    res.json({
      success: true,
      hospital: hospitals[0],
      daily: [...dailyMap.values()],
      details,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getRekapSewaLinen = async (req, res) => {
  try {
    const startDate = toISODateString(req.query.startDate);
    const endDate = toISODateString(req.query.endDate);
    if (!startDate || !endDate || startDate > endDate) {
      return res.status(400).json({ success: false, message: "Tanggal awal dan akhir harus diisi" });
    }
    const hospitalId = req.query.hospital_id ? toPositiveInt(req.query.hospital_id) : null;
    if (req.query.hospital_id && !hospitalId) {
      return res.status(400).json({ success: false, message: "Rumah sakit tidak valid" });
    }

    // first_bast_date: RS yang sudah memakai BAST -> stok awal rekap dihitung dari BAST, bukan dari stok input
    let hospitalSql = `SELECT h.id, h.hospital_name,
       (SELECT DATE_FORMAT(MIN(b.bast_date), '%Y-%m-%d') FROM tr_bast_linen_sewa b WHERE b.hospital_id = h.id) AS first_bast_date
       FROM mst_hospital h`;
    const hospitalParams = [];
    if (hospitalId) {
      hospitalSql += " WHERE h.id = ?";
      hospitalParams.push(hospitalId);
    }
    hospitalSql += " ORDER BY h.hospital_name ASC";
    const [hospitals] = await safeIKMQuery(hospitalSql, hospitalParams);
    if (!hospitals.length) {
      return res.json({ success: true, hospitals: [], linens: [], movements: [], usage: [] });
    }

    const hospitalIds = hospitals.map((row) => row.id);
    const ph = hospitalIds.map(() => "?").join(",");
    const [linens] = await safeIKMQuery(
      `SELECT hl.id AS hospital_linen_id, hl.hospital_id, hl.hospital_linen_name,
              hl.rental_price, hl.stock_in_rs,
              l.linen_name AS master_linen_name, sz.size_name, cl.color_name, mt.material_name
       FROM mst_hospital_linen hl
       LEFT JOIN mst_linen l ON l.id = hl.linen_id
       LEFT JOIN mst_size sz ON l.size_id = sz.id
       LEFT JOIN mst_color cl ON l.color_id = cl.id
       LEFT JOIN mst_material mt ON l.material_id = mt.id
       WHERE hl.is_active = 1 AND COALESCE(hl.is_commercial, 0) = 0
         AND hl.ownership_type = 'SEWA' AND hl.hospital_id IN (${ph})
       ORDER BY hl.hospital_id ASC, hl.hospital_linen_name ASC, l.linen_name ASC`,
      hospitalIds
    );
    const [movements] = await safeIKMQuery(
      `SELECT b.hospital_id, d.hospital_linen_id,
              DATE_FORMAT(b.bast_date, '%Y-%m-%d') AS move_date,
              COALESCE(SUM(d.qty_pengiriman), 0) AS qty_pengiriman,
              COALESCE(SUM(d.qty_penarikan), 0) AS qty_penarikan
       FROM tr_bast_linen_sewa b
       JOIN tr_bast_linen_sewa_detail d ON d.bast_id = b.id
       WHERE b.hospital_id IN (${ph}) AND b.bast_date <= ?
       GROUP BY b.hospital_id, d.hospital_linen_id, DATE_FORMAT(b.bast_date, '%Y-%m-%d')`,
      [...hospitalIds, `${endDate} 23:59:59`]
    );
    const [usage] = await safeIKMQuery(
      `SELECT tr.hospital_id, d.hospital_linen_id,
              DATE_FORMAT(tr.pickup_date, '%Y-%m-%d') AS tx_date,
              COALESCE(SUM(d.qty_kotor), 0) AS total_qty_kotor
       FROM tr_linen_transaction tr
       JOIN tr_linen_transaction_detail d ON d.transaction_id = tr.id
       JOIN mst_hospital_linen hl ON hl.id = d.hospital_linen_id
       WHERE tr.hospital_id IN (${ph})
         AND hl.ownership_type = 'SEWA' AND COALESCE(hl.is_commercial, 0) = 0
         AND tr.pickup_date >= ? AND tr.pickup_date <= ?
       GROUP BY tr.hospital_id, d.hospital_linen_id, DATE_FORMAT(tr.pickup_date, '%Y-%m-%d')`,
      [...hospitalIds, `${startDate} 00:00:00`, `${endDate} 23:59:59`]
    );

    res.json({
      success: true,
      hospitals,
      linens: linens.map((row) => {
        const parts = [row.master_linen_name, row.size_name, row.color_name, row.material_name].filter(Boolean);
        return { ...row, linen_display_name: row.hospital_linen_name || parts.join(" ") };
      }),
      movements,
      usage,
    });
  } catch (err) {
    console.error("rekap sewa linen:", err);
    res.status(500).json({ success: false, message: "Gagal memuat rekap sewa linen" });
  }
};

export const proxySignature = async (req, res) => {
  try {
    let rawName = String(req.query.name || "").trim();
    if (!rawName) {
      return res.status(400).json({ success: false, message: "Parameter 'name' wajib diisi" });
    }

    const name = path.basename(rawName);

    // 1. In Development, check local folder first if configured or default local directory exists
    const localDir = process.env.IKM_SIGNATURE_LOCAL_DIR || "C:\\Users\\oemar\\Music\\PT Waschen Alora Indonesia\\linen-monitoring-system\\assets\\serahterimalinen";
    const localFilePath = path.join(localDir, name);
    const existsLocally = fs.existsSync(localFilePath);

    if (localDir && existsLocally) {
      const ext = path.extname(localFilePath).toLowerCase();
      const contentType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".svg" ? "image/svg+xml" : "image/png";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      const fileData = await fs.promises.readFile(localFilePath);
      return res.end(fileData);
    }

    // 2. Fetch from remote URL (Production or remote fallback)
    const baseUrl = process.env.IKM_SIGNATURE_BASE_URL || "https://linen.ikmalora.com/storage/assets/serahterimalinen";
    const targetUrl = `${baseUrl.replace(/\/$/, "")}/${encodeURIComponent(name)}`;

    const upstream = await fetch(targetUrl, { method: "GET" });
    if (!upstream.ok) {
      return res.status(upstream.status).json({ success: false, message: `Gagal memuat file (${upstream.status})` });
    }

    const contentType = upstream.headers.get("content-type") || "image/png";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");

    const arrayBuf = await upstream.arrayBuffer();
    return res.end(Buffer.from(arrayBuf));
  } catch (err) {
    console.error("[proxySignature] Error:", err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
};

// ─── Kurang Kirim Linen: daftar Surat Jalan (semua RS) ───────────────────────
const KK_DETAIL_SQL = `
  SELECT kdd.id, kdd.delivery_id, kdd.hospital_linen_id, kdd.room_id, r.room_name,
         kdd.qty_delivered, kdd.grammage, kdd.total_weight, kdd.notes,
         hl.hospital_linen_name, l.linen_name, sz.size_name, cl.color_name, mt.material_name
    FROM tr_kurang_kirim_delivery_detail kdd
    LEFT JOIN mst_hospital_linen hl ON hl.id = kdd.hospital_linen_id
    LEFT JOIN mst_linen l ON l.id = hl.linen_id
    LEFT JOIN mst_size sz ON l.size_id = sz.id
    LEFT JOIN mst_color cl ON l.color_id = cl.id
    LEFT JOIN mst_material mt ON l.material_id = mt.id
    LEFT JOIN mst_rooms_rs r ON r.id = kdd.room_id`;

const valetNameMap = async (ids) => {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${uniq.map(() => "?").join(",")})`, uniq);
  return new Map(rows.map((v) => [v.employee_id, v.full_name]));
};

export const getKurangKirimDeliveries = async (req, res) => {
  try {
    const { hospital_id, startDate, endDate, search, page, limit } = req.query;
    const pg = toPositiveInt(page) ?? 1;
    const lm = Math.min(toPositiveInt(limit) ?? 25, 100);
    const offset = (pg - 1) * lm;

    const where = [];
    const params = [];
    if (hospital_id) { where.push("tr.hospital_id = ?"); params.push(Number(hospital_id)); }
    if (startDate) { where.push("kd.delivery_date >= ?"); params.push(startDate + " 00:00:00"); }
    if (endDate) { where.push("kd.delivery_date <= ?"); params.push(endDate + " 23:59:59"); }
    if (search?.trim()) {
      const like = `%${search.trim()}%`;
      where.push("(kd.surat_jalan_number LIKE ? OR tr.form_number LIKE ? OR h.hospital_name LIKE ? OR kd.recipient_name LIKE ? OR kd.hospital_staff LIKE ? OR kd.vehicle_number LIKE ?)");
      params.push(like, like, like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const fromSql = `
      FROM tr_kurang_kirim_delivery kd
      INNER JOIN tr_linen_transaction tr ON tr.id = kd.transaction_id
      LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
      LEFT JOIN (
        SELECT delivery_id, COALESCE(SUM(qty_delivered), 0) AS total_pcs, COUNT(*) AS item_count
          FROM tr_kurang_kirim_delivery_detail GROUP BY delivery_id
      ) agg ON agg.delivery_id = kd.id
      ${whereSql}`;

    const [[summary]] = await safeIKMQuery(
      `SELECT COUNT(*) AS total, COALESCE(SUM(agg.total_pcs), 0) AS total_pcs, COUNT(DISTINCT tr.hospital_id) AS total_hospital ${fromSql}`, params);

    const [rows] = await safeIKMQuery(
      `SELECT kd.id, kd.transaction_id, kd.surat_jalan_number, kd.delivery_date, kd.vehicle_number,
              kd.recipient_name, kd.hospital_staff, kd.valet_id, kd.signature_valet, kd.signature_hospital,
              kd.notes, kd.created_at,
              tr.form_number AS original_form_number, tr.pickup_date AS original_pickup_date,
              tr.hospital_id, h.hospital_name,
              COALESCE(agg.total_pcs, 0) AS total_pcs, COALESCE(agg.item_count, 0) AS item_count
       ${fromSql}
       ORDER BY kd.delivery_date DESC, kd.id DESC
       LIMIT ? OFFSET ?`, [...params, lm, offset]);

    const vm = await valetNameMap(rows.map((r) => r.valet_id));
    res.json({
      success: true,
      data: rows.map((r) => ({ ...r, valet_name: vm.get(r.valet_id) || "-" })),
      summary: {
        total: Number(summary.total) || 0,
        total_pcs: Number(summary.total_pcs) || 0,
        total_hospital: Number(summary.total_hospital) || 0,
      },
      pagination: { page: pg, limit: lm, total: Number(summary.total) || 0, totalPages: Math.ceil((Number(summary.total) || 0) / lm) },
    });
  } catch (err) {
    console.error("getKurangKirimDeliveries error:", err);
    res.status(500).json({ success: false, message: "Gagal memuat surat jalan kurang kirim" });
  }
};

export const getKurangKirimDeliveryById = async (req, res) => {
  try {
    const id = toPositiveInt(req.params.deliveryId);
    if (!id) return res.status(400).json({ success: false, message: "ID surat jalan tidak valid" });
    const [[delivery]] = await safeIKMQuery(
      `SELECT kd.*, tr.form_number AS original_form_number, tr.pickup_date AS original_pickup_date,
              tr.hospital_id, h.hospital_name,
              tr.total_kg_valet, tr.is_express, h.kg_agreement,
              CASE WHEN tr.total_kg_valet IS NULL THEN NULL ELSE GREATEST(tr.total_kg_valet, COALESCE(h.kg_agreement, 0)) END AS kg_total
         FROM tr_kurang_kirim_delivery kd
         INNER JOIN tr_linen_transaction tr ON tr.id = kd.transaction_id
         LEFT JOIN mst_hospital h ON h.id = tr.hospital_id
        WHERE kd.id = ?`, [id]);
    if (!delivery) return res.status(404).json({ success: false, message: "Surat jalan tidak ditemukan" });
    const [details] = await safeIKMQuery(`${KK_DETAIL_SQL} WHERE kdd.delivery_id = ? ORDER BY r.room_name, kdd.id`, [id]);
    const vm = await valetNameMap([delivery.valet_id]);
    res.json({ success: true, data: { ...delivery, valet_name: vm.get(delivery.valet_id) || "-", details } });
  } catch (err) {
    console.error("getKurangKirimDeliveryById error:", err);
    res.status(500).json({ success: false, message: "Gagal memuat detail surat jalan" });
  }
};

// ─── Sisa Kurang Kirim (form SELESAI yang masih ada linen belum dikirim) ─────
const draftMapFor = async (txIds) => {
  if (!txIds.length) return new Map();
  try {
    const [rows] = await safeIKMQuery(
      `SELECT transaction_id, DATE_FORMAT(saved_at, '%Y-%m-%d %H:%i:%s') AS saved_at, saved_by_name
         FROM tr_kurang_kirim_draft WHERE transaction_id IN (${txIds.map(() => "?").join(",")})`, txIds);
    return new Map(rows.map((r) => [r.transaction_id, r]));
  } catch {
    return new Map(); // tabel draft dibuat oleh LMS saat start
  }
};

export const getKurangKirimPending = async (req, res) => {
  try {
    const { hospital_id, startDate, endDate, search, page, limit } = req.query;
    const pg = toPositiveInt(page) ?? 1;
    const lm = Math.min(toPositiveInt(limit) ?? 25, 100);
    const offset = (pg - 1) * lm;

    const where = ["t.status = 'SELESAI'"];
    const params = [];
    if (hospital_id) { where.push("t.hospital_id = ?"); params.push(Number(hospital_id)); }
    if (startDate) { where.push("t.pickup_date >= ?"); params.push(startDate + " 00:00:00"); }
    if (endDate) { where.push("t.pickup_date <= ?"); params.push(endDate + " 23:59:59"); }
    if (search?.trim()) {
      const like = `%${search.trim()}%`;
      where.push("(t.form_number LIKE ? OR h.hospital_name LIKE ?)");
      params.push(like, like);
    }
    const fromSql = `
      FROM tr_linen_transaction t
      INNER JOIN mst_hospital h ON h.id = t.hospital_id
      INNER JOIN (
        SELECT transaction_id, COUNT(*) AS shortage_items_count,
               SUM(qty_kotor - COALESCE(qty_bersih, 0)) AS total_shortage_qty
          FROM tr_linen_transaction_detail
         WHERE qty_kotor > COALESCE(qty_bersih, 0) AND is_commercial = 0
         GROUP BY transaction_id
      ) s ON s.transaction_id = t.id
      WHERE ${where.join(" AND ")}`;

    const [[summary]] = await safeIKMQuery(
      `SELECT COUNT(*) AS total, COALESCE(SUM(s.total_shortage_qty), 0) AS total_pcs, COUNT(DISTINCT t.hospital_id) AS total_hospital ${fromSql}`, params);
    const [rows] = await safeIKMQuery(
      `SELECT t.id, t.form_number, t.pickup_date, t.delivery_date, t.hospital_id, h.hospital_name,
              t.user_pickup, t.total_kg_valet, t.is_express,
              s.shortage_items_count, s.total_shortage_qty
       ${fromSql}
       ORDER BY t.pickup_date DESC, t.id DESC
       LIMIT ? OFFSET ?`, [...params, lm, offset]);

    const vm = await valetNameMap(rows.map((r) => r.user_pickup));
    const dm = await draftMapFor(rows.map((r) => r.id));
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        user_pickup_name: vm.get(r.user_pickup) || "-",
        shortage_items_count: Number(r.shortage_items_count) || 0,
        total_shortage_qty: Number(r.total_shortage_qty) || 0,
        draft_saved_at: dm.get(r.id)?.saved_at || null,
        draft_saved_by: dm.get(r.id)?.saved_by_name || null,
      })),
      summary: {
        total: Number(summary.total) || 0,
        total_pcs: Number(summary.total_pcs) || 0,
        total_hospital: Number(summary.total_hospital) || 0,
      },
      pagination: { page: pg, limit: lm, total: Number(summary.total) || 0, totalPages: Math.ceil((Number(summary.total) || 0) / lm) },
    });
  } catch (err) {
    console.error("getKurangKirimPending error:", err);
    res.status(500).json({ success: false, message: "Gagal memuat sisa kurang kirim" });
  }
};

export const getKurangKirimPendingDetail = async (req, res) => {
  try {
    const id = toPositiveInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "ID transaksi tidak valid" });
    const [[tx]] = await safeIKMQuery(
      `SELECT t.id, t.form_number, t.pickup_date, t.delivery_date, t.status, t.hospital_id, h.hospital_name,
              t.user_pickup, t.user_delivery, t.total_kg_valet, t.is_express
         FROM tr_linen_transaction t
         INNER JOIN mst_hospital h ON h.id = t.hospital_id
        WHERE t.id = ?`, [id]);
    if (!tx) return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan" });
    const [details] = await safeIKMQuery(
      `SELECT td.id, td.hospital_linen_id, td.room_id, r.room_name, td.qty_kotor, td.qty_bersih,
              hl.hospital_linen_name, l.linen_name, sz.size_name, cl.color_name, mt.material_name,
              COALESCE((
                SELECT SUM(dd.qty_delivered)
                  FROM tr_kurang_kirim_delivery_detail dd
                  INNER JOIN tr_kurang_kirim_delivery d ON dd.delivery_id = d.id
                 WHERE d.transaction_id = td.transaction_id
                   AND dd.hospital_linen_id = td.hospital_linen_id
                   AND COALESCE(dd.room_id, 0) = COALESCE(td.room_id, 0)
              ), 0) AS qty_delivered_so_far
         FROM tr_linen_transaction_detail td
         INNER JOIN mst_hospital_linen hl ON hl.id = td.hospital_linen_id
         INNER JOIN mst_linen l ON l.id = hl.linen_id
         LEFT JOIN mst_size sz ON l.size_id = sz.id
         LEFT JOIN mst_color cl ON l.color_id = cl.id
         LEFT JOIN mst_material mt ON l.material_id = mt.id
         LEFT JOIN mst_rooms_rs r ON r.id = td.room_id
        WHERE td.transaction_id = ? AND td.qty_kotor > COALESCE(td.qty_bersih, 0) AND td.is_commercial = 0
        ORDER BY r.room_name, l.linen_name`, [id]);
    const vm = await valetNameMap([tx.user_pickup, tx.user_delivery]);
    const dm = await draftMapFor([id]);
    res.json({
      success: true,
      data: {
        ...tx,
        user_pickup_name: vm.get(tx.user_pickup) || "-",
        user_delivery_name: tx.user_delivery ? vm.get(tx.user_delivery) || "-" : null,
        draft_saved_at: dm.get(id)?.saved_at || null,
        draft_saved_by: dm.get(id)?.saved_by_name || null,
        details: details.map((d) => {
          const remaining = Math.max(0, Number(d.qty_kotor) - Number(d.qty_bersih || 0));
          const sent = Number(d.qty_delivered_so_far) || 0;
          return { ...d, qty_delivered_so_far: sent, initial_shortage: remaining + sent, remaining_shortage: remaining };
        }),
      },
    });
  } catch (err) {
    console.error("getKurangKirimPendingDetail error:", err);
    res.status(500).json({ success: false, message: "Gagal memuat rincian kurang kirim" });
  }
};
