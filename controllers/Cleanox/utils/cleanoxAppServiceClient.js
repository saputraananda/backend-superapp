import crypto from "crypto";

/**
 * Klien server-ke-server untuk API internal slip gaji di cleanox-app.
 * Env (di .env backend-superapp, jangan ditulis di kode):
 *   CLEANOX_APP_API_URL     alamat cleanox-app tanpa path, mis. https://host (tanpa "/" di akhir)
 *   CLEANOX_SERVICE_KEY_ID  "current" (default) atau "next"; harus cocok dengan slot kunci di cleanox-app
 *   CLEANOX_SERVICE_KEY     kunci rahasia (minimal 32 karakter)
 * Tanda tangan: HMAC-SHA256 atas "METHOD\nPATH\nTIMESTAMP\nSHA256(isi berkas)"; format harus sama dengan
 * api/shared/middleware/serviceAuth.middleware.js di cleanox-app.
 */
const REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_KEY_ID = "current";

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");

function createServiceError(statusCode, message) {
	const error = new Error(message);
	error.statusCode = statusCode;
	return error;
}

function readServiceConfig() {
	const apiUrl = String(process.env.CLEANOX_APP_API_URL || "").trim().replace(/\/+$/, "");
	const key = String(process.env.CLEANOX_SERVICE_KEY || "").trim();
	if (!apiUrl || !key) {
		throw createServiceError(500, "CLEANOX_APP_API_URL / CLEANOX_SERVICE_KEY belum dikonfigurasi");
	}
	const keyId = String(process.env.CLEANOX_SERVICE_KEY_ID || DEFAULT_KEY_ID).trim();
	return { apiUrl, key, keyId };
}

function buildSignedHeaders({ key, keyId, method, servicePath, fileBuffer, actorEmployeeId }) {
	const timestamp = String(Date.now());
	const contentSha256 = sha256Hex(fileBuffer ?? "");
	const canonicalString = [method.toUpperCase(), servicePath, timestamp, contentSha256].join("\n");
	const headers = {
		"X-Service-Key-Id": keyId,
		"X-Service-Timestamp": timestamp,
		"X-Content-Sha256": contentSha256,
		"X-Service-Signature": crypto.createHmac("sha256", key).update(canonicalString).digest("hex"),
	};
	if (actorEmployeeId) headers["X-Actor-Employee-Id"] = String(actorEmployeeId);
	return headers;
}

async function sendSignedRequest({ method = "GET", servicePath, file = null, json = null, actorEmployeeId = null }) {
	const { apiUrl, key, keyId } = readServiceConfig();
	const jsonBuffer = json ? Buffer.from(JSON.stringify(json)) : null;
	const headers = buildSignedHeaders({
		key, keyId, method, servicePath, fileBuffer: file?.buffer ?? jsonBuffer, actorEmployeeId,
	});

	let body;
	if (jsonBuffer) {
		headers["Content-Type"] = "application/json";
		body = jsonBuffer;
	} else if (file) {
		body = new FormData();
		body.append("file", new Blob([file.buffer], { type: "application/pdf" }), file.originalname || "slip-gaji.pdf");
	}

	let upstream;
	try {
		upstream = await fetch(`${apiUrl}${servicePath}`, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	} catch (error) {
		console.error("[cleanoxAppService] koneksi gagal:", error.message);
		throw createServiceError(504, "Server Cleanox tidak merespons");
	}

	if (upstream.status === 401) {
		throw createServiceError(502, "Server Cleanox menolak koneksi (kunci layanan tidak cocok)");
	}
	if (upstream.status === 503) {
		throw createServiceError(502, "Layanan slip gaji di server Cleanox belum dikonfigurasi");
	}
	if (!upstream.ok) {
		const errorBody = await upstream.json().catch(() => ({}));
		throw createServiceError(upstream.status, errorBody.message || "Permintaan ke server Cleanox gagal");
	}
	return upstream;
}

/** @returns {Promise<object>} isi JSON dari cleanox-app; melempar error ber-statusCode bila gagal */
export async function callCleanoxAppService(options) {
	const upstream = await sendSignedRequest(options);
	return upstream.json().catch(() => ({}));
}

/** Meneruskan PDF dari cleanox-app ke browser (berkas maksimal 10 MB, dibaca utuh ke memori). */
export async function streamCleanoxAppFile(options, response) {
	const upstream = await sendSignedRequest(options);
	response.set({
		"Content-Type": upstream.headers.get("content-type") || "application/pdf",
		"Content-Disposition": upstream.headers.get("content-disposition") || "inline",
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "private, no-store",
	});
	return response.send(Buffer.from(await upstream.arrayBuffer()));
}
