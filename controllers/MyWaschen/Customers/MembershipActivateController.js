import { posOrigin } from "../utils/waschenPosUpload.js";

/**
 * POST /waschen/memberships/activate — Tambah / top up member dari Alora SuperApp.
 * Diteruskan ke POS (/api/internal/memberships) supaya logikanya sama persis dengan aktivasi di POS:
 * bonus saldo, tier tertinggi dipertahankan, kelebihan bayar, bukti bayar tersimpan di server POS.
 * Body multipart: customerId, packageId, outletId, paymentMethod, paidAmount, overpaymentAction,
 * cashierEmployeeId, proof (file, wajib).
 */
export const activateMembership = (req, res) => forwardToPos(req, res, "/api/internal/memberships");

/** POST /waschen/deposit-requests/paid — deposit berbayar non-member dari admin (langsung masuk saldo). */
export const createPaidDepositAdmin = (req, res) => forwardToPos(req, res, "/api/internal/memberships/deposit");

async function forwardToPos(req, res, endpoint) {
  try {
    const token = process.env.WASCHEN_POS_TOKEN || "";
    if (!token) return res.status(500).json({ success: false, message: "WASCHEN_POS_TOKEN belum di-set di server API." });
    if (!req.file) return res.status(400).json({ success: false, message: "Bukti pembayaran wajib dilampirkan." });

    const body = new FormData();
    for (const key of ["customerId", "packageId", "outletId", "paymentMethod", "paidAmount", "overpaymentAction", "cashierEmployeeId", "amount", "notes"]) {
      const v = req.body?.[key];
      if (v !== undefined && v !== null && v !== "") body.append(key, String(v));
    }
    body.append("proof", new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || "bukti");

    let posRes;
    try {
      posRes = await fetch(`${posOrigin()}${endpoint}`, {
        method: "POST",
        headers: { "X-Complaint-Sync-Token": token },
        body,
      });
    } catch (err) {
      return res.status(502).json({ success: false, message: `Server POS tidak bisa dihubungi (${err.cause?.code || err.message}).` });
    }
    const json = await posRes.json().catch(() => ({}));
    if (posRes.status === 401) return res.status(502).json({ success: false, message: "Token POS ditolak." });
    return res.status(posRes.status).json(json);
  } catch (err) {
    console.error("forwardToPos error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/** GET /waschen/memberships/payment-methods — metode bayar aktif (tanpa Potong Saldo Member). */
export const getMembershipPaymentMethods = async (_req, res) => {
  try {
    const { safeMyWaschenQuery } = await import("../../../db/pool.js");
    const [rows] = await safeMyWaschenQuery(
      `SELECT id, \`group\`, code, name, label FROM mst_payment_method
       WHERE is_active = 1 AND COALESCE(requires_member_balance, 0) = 0 AND name NOT LIKE '%Saldo Member%'
       ORDER BY \`group\`, id`
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("getMembershipPaymentMethods error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
