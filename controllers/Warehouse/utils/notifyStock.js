// Realtime stok: kabari POS My Waschen (socket 'stock:updated') dan Waschen Mobile (domain 'stock')
// setelah SuperApp mengubah stok / kiriman outlet. Gagal kirim tidak membatalkan simpan.
// Env: WASCHEN_POS_PUBLIC_BASE_URL + WASCHEN_POS_TOKEN (POS), WASCHEN_MOBILE_API_URL + WASCHEN_MOBILE_REALTIME_SECRET (Mobile).

import { notifyWaschenRealtime } from "../../../utils/notifyWaschenRealtime.js";

async function notifyPos(outletIds, kind) {
    const token = process.env.WASCHEN_POS_TOKEN || "";
    if (!token) return;
    const base = (process.env.WASCHEN_POS_PUBLIC_BASE_URL || "https://pos.mywaschen.com").replace(/\/$/, "");
    try {
        const res = await fetch(`${base}/api/internal/stock-updated`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Complaint-Sync-Token": token },
            body: JSON.stringify({ outletIds, kind, source: "superapp" }),
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) console.warn("[notifyStock POS]", res.status, await res.text().catch(() => ""));
    } catch (err) {
        console.warn("[notifyStock POS] skipped:", err.cause?.code || err.message);
    }
}

/** kind: 'incoming' (kiriman baru/batal) | 'stock' (angka stok berubah) */
export function notifyStockChanged(outletIds, kind = "stock") {
    const ids = [...new Set((outletIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return;
    // fire-and-forget: respons ke user tidak menunggu
    notifyPos(ids, kind);
    for (const outletId of ids) {
        notifyWaschenRealtime({ domain: "stock", outletId, action: kind, meta: { source: "superapp" } });
    }
}
