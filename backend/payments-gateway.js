"use strict";

/*
  UPPS automatic payment gateway: PayZapi (FamPay).

  Flow
  1. The player presses "Pay with UPI" on a PAID tournament
       POST /api/registrations/:publicId/auto-payment
     The server creates a PayZapi order for the tournament's entry fee. The player never chooses the amount.
  2. The player scans the QR with any UPI app and pays the exact amount shown.
  3. PayZapi detects the FamPay credit. We learn about it in two ways:
       - signed webhook : POST /api/payments/payzapi/webhook
       - polling        : GET  /api/registrations/:publicId/auto-payment (player browser)
                          POST /api/admin/gateway-orders/:id/recheck     (admin button)
     Neither is trusted on its own. Every "paid" signal is re-confirmed server-to-server with
     GET {PAYZAPI_BASE_URL}/check?order_id=... using the secret API key.
  4. finalizePaidOrder() marks the payment VERIFIED, claims the UTR so it can never be reused, and
     approves the registration automatically when a slot is free.

  Environment variables (Vercel -> Project -> Settings -> Environment Variables)
    PAYZAPI_API_KEY               required     fam_live_...  (secret, server only)
    PAYZAPI_WEBHOOK_SECRET        recommended  whsec_...     (verifies webhook signatures)
    PAYZAPI_BASE_URL              optional     default https://payzapi.in/api/v1
    PAYZAPI_ORDER_EXPIRY_MINUTES  optional     default 15 (allowed 5-60)
*/

const crypto = require("crypto");

const SETTING_AUTO_ENABLED = "auto_payment_enabled";
const REGISTRATION_OPEN_STATUSES = ["REGISTRATION OPEN", "PUBLISHED"];
const PAID_STATES = new Set(["paid", "completed", "success", "successful"]);
const DEAD_STATES = new Set(["expired", "failed", "cancelled", "canceled"]);
const GATEWAY_TIMEOUT_MS = 9000;

const apiKey = () => String(process.env.PAYZAPI_API_KEY || "").trim();
const webhookSecret = () => String(process.env.PAYZAPI_WEBHOOK_SECRET || "").trim();
const baseUrl = () =>
  String(process.env.PAYZAPI_BASE_URL || "https://payzapi.in/api/v1").trim().replace(/\/+$/, "");
const expiryMinutes = () => {
  const n = Math.round(Number(process.env.PAYZAPI_ORDER_EXPIRY_MINUTES || 15));
  return Number.isFinite(n) ? Math.min(60, Math.max(5, n)) : 15;
};
const money = (value) => Math.round(Number(value) * 100) / 100;

const SCHEMA_SQL = `
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS payment_submitted_at TIMESTAMPTZ;
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMPTZ;
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS payment_note TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by BIGINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_reference_claims (
  normalized_utr TEXT PRIMARY KEY,
  registration_id BIGINT NOT NULL,
  original_utr TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_events (
  id BIGSERIAL PRIMARY KEY,
  registration_id BIGINT NOT NULL,
  tournament_id BIGINT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('PLAYER','ADMIN','SYSTEM')),
  actor_id BIGINT,
  event_type TEXT NOT NULL,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  utr TEXT,
  amount NUMERIC(12,2),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_gateway_orders (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'PAYZAPI',
  provider_order_id TEXT UNIQUE NOT NULL,
  registration_id BIGINT NOT NULL,
  tournament_id BIGINT NOT NULL,
  player_id BIGINT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  payable_amount NUMERIC(12,2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','EXPIRED','NEEDS_REVIEW')),
  upi_link TEXT,
  qr_data TEXT,
  payment_url TEXT,
  utr TEXT,
  review_reason TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_one_pending_per_registration
  ON payment_gateway_orders(registration_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_gateway_orders_registration
  ON payment_gateway_orders(registration_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_orders_status_created
  ON payment_gateway_orders(status, created_at DESC);
`;

/* ---------- small pure helpers (unit-tested) ---------- */

function safeImageSrc(value) {
  const s = String(value || "").trim();
  if (s.length > 300000) return "";
  return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s) ? s : "";
}

function safeUpiLink(value) {
  const s = String(value || "").trim();
  return /^upi:\/\/pay\?[^\s"'<>]{1,1500}$/.test(s) ? s : "";
}

function safeHttpsUrl(value) {
  const s = String(value || "").trim();
  return /^https:\/\/[^\s"'<>]{1,500}$/.test(s) ? s : "";
}

function validSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const given = Buffer.from(String(signature).trim().toLowerCase(), "utf8");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/* PayZapi's landing page and docs use slightly different field names; accept both. */
function normalizeCheck(data) {
  const raw = data && typeof data === "object" ? data : {};
  const body = raw.data && typeof raw.data === "object" ? { ...raw, ...raw.data } : raw;
  const status = String(body.status || body.order_status || "").trim().toLowerCase();
  const amount = body.amount === undefined || body.amount === null ? NaN : Number(body.amount);
  const payable = body.payable_amount === undefined || body.payable_amount === null ? NaN : Number(body.payable_amount);
  const paidAt = body.paid_at ? new Date(body.paid_at) : null;
  return {
    status,
    paid: PAID_STATES.has(status),
    dead: DEAD_STATES.has(status),
    orderId: body.order_id ? String(body.order_id).trim() : "",
    utr: body.utr ? String(body.utr).replace(/[^A-Za-z0-9-]/g, "").slice(0, 60) : "",
    amount: Number.isFinite(amount) ? amount : null,
    payable: Number.isFinite(payable) ? payable : null,
    paidAt: paidAt && !Number.isNaN(paidAt.getTime()) ? paidAt : null
  };
}

function amountMatches(order, check) {
  const reported = [check.payable, check.amount].filter((v) => v !== null);
  return reported.every(
    (v) =>
      Math.abs(v - Number(order.payable_amount)) < 0.005 ||
      Math.abs(v - Number(order.amount)) < 0.005
  );
}

function publicOrder(row) {
  if (!row) return null;
  const pending = row.status === "PENDING";
  return {
    orderId: row.provider_order_id,
    status: row.status,
    amount: Number(row.amount),
    payableAmount: Number(row.payable_amount),
    qr: pending ? row.qr_data || "" : "",
    upiLink: pending ? row.upi_link || "" : "",
    paymentUrl: pending ? row.payment_url || "" : "",
    expiresAt: row.expires_at,
    paidAt: row.paid_at
  };
}

/* ---------- installer ---------- */

module.exports = function installPaymentsGateway(deps) {
  const { app, pool, query, auth, requireRole, audit, sendError, rateLimit } = deps || {};
  if (!app || !pool || !query || !auth || !requireRole || !audit || !sendError || !rateLimit) {
    throw new Error("payments-gateway: missing dependencies.");
  }

  const createLimit = rateLimit({
    key: "auto-payment-create", windowMs: 15 * 60 * 1000, max: 20,
    message: "Too many payment attempts. Please wait a few minutes and try again."
  });
  const statusLimit = rateLimit({
    key: "auto-payment-status", windowMs: 60 * 1000, max: 150,
    message: "Checking too often. Please wait a moment."
  });

  let tablesReady;
  function ensureTables() {
    if (!tablesReady) {
      tablesReady = query(SCHEMA_SQL).catch((error) => {
        tablesReady = null;
        throw error;
      });
    }
    return tablesReady;
  }

  async function autoSettingOn() {
    await ensureTables();
    const r = await query("SELECT value FROM site_settings WHERE key=$1", [SETTING_AUTO_ENABLED]);
    return r.rowCount > 0 && r.rows[0].value === "true";
  }

  async function autoEnabled() {
    return Boolean(apiKey()) && (await autoSettingOn());
  }

  /* ----- PayZapi HTTP client ----- */

  async function payzapiRequest(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);
    try {
      const response = await fetch(baseUrl() + path, {
        method,
        headers: { "Content-Type": "application/json", "x-api-key": apiKey() },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      const text = await response.text();
      let data = {};
      try { data = JSON.parse(text); } catch { data = {}; }
      if (!response.ok || data.ok === false) {
        const error = new Error(String(data.error || data.message || `PayZapi request failed (${response.status}).`).slice(0, 200));
        error.status = response.status;
        throw error;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function payzapiCheck(providerOrderId) {
    const data = await payzapiRequest("GET", "/check?order_id=" + encodeURIComponent(providerOrderId));
    return normalizeCheck(data);
  }

  /* ----- order lookups ----- */

  async function latestOrder(registrationId) {
    const r = await query(
      "SELECT * FROM payment_gateway_orders WHERE registration_id=$1 ORDER BY id DESC LIMIT 1",
      [registrationId]
    );
    return r.rows[0] || null;
  }

  async function loadOwnRegistration(publicId, playerId) {
    const r = await query(
      `SELECT r.id, r.public_id, r.status, r.payment_status,
              t.id AS tournament_id, t.title, t.entry_type, t.entry_fee, t.capacity,
              t.status AS tournament_status, p.status AS player_status
       FROM registrations r
       JOIN tournaments t ON t.id=r.tournament_id
       JOIN players p ON p.id=r.player_id
       WHERE r.public_id=$1 AND r.player_id=$2`,
      [publicId, playerId]
    );
    return r.rows[0] || null;
  }

  /* ----- settle: ask PayZapi, then update our records ----- */

  async function finalizePaidOrder(orderId, check, source) {
    const client = await pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;

      const o = await client.query("SELECT * FROM payment_gateway_orders WHERE id=$1 FOR UPDATE", [orderId]);
      if (!o.rowCount) {
        await client.query("ROLLBACK");
        open = false;
        return { result: "missing" };
      }
      const order = o.rows[0];
      if (order.status === "PAID") {
        await client.query("COMMIT");
        open = false;
        return { result: "already_paid" };
      }
      if (order.status === "NEEDS_REVIEW") {
        await client.query("COMMIT");
        open = false;
        return { result: "needs_review" };
      }

      const rr = await client.query(
        `SELECT r.id, r.status, r.payment_status, t.id AS tournament_id, t.capacity,
                p.status AS player_status
         FROM registrations r
         JOIN tournaments t ON t.id=r.tournament_id
         JOIN players p ON p.id=r.player_id
         WHERE r.id=$1
         FOR UPDATE OF t, r`,
        [order.registration_id]
      );
      const reg = rr.rows[0] || null;

      // Money arrived but we must not approve automatically: park the order for an admin.
      const flag = async (reason) => {
        const previous = reg ? reg.payment_status : "UNKNOWN";
        await client.query(
          `UPDATE payment_gateway_orders
           SET status='NEEDS_REVIEW', review_reason=$2, utr=COALESCE(NULLIF($3,''), utr),
               paid_at=COALESCE(paid_at, $4), updated_at=NOW()
           WHERE id=$1`,
          [order.id, reason, check.utr, check.paidAt]
        );
        await client.query(
          `INSERT INTO payment_events(registration_id,tournament_id,actor_type,actor_id,event_type,previous_status,new_status,utr,amount,note)
           VALUES($1,$2,'SYSTEM',NULL,'AUTO_PAYMENT_NEEDS_REVIEW',$3,$3,$4,$5,$6)`,
          [order.registration_id, order.tournament_id, previous, check.utr || null, order.amount, reason]
        );
        await client.query(
          `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,details)
           VALUES('SYSTEM',NULL,'AUTO_PAYMENT_NEEDS_REVIEW','REGISTRATION',$1,$2::jsonb)`,
          [order.registration_id, JSON.stringify({ orderId: order.provider_order_id, reason, source })]
        );
        await client.query("COMMIT");
        open = false;
        return { result: "needs_review" };
      };

      if (!reg) return await flag("The registration no longer exists. A refund may be required.");
      if (!amountMatches(order, check)) {
        return await flag(`PayZapi reported a different amount than the order (order Rs ${Number(order.payable_amount).toFixed(2)}). Check the payment manually.`);
      }
      if (reg.player_status !== "ACTIVE") {
        return await flag(`Payment received but the player account is ${reg.player_status}. Review before approving or refunding.`);
      }
      if (["REJECTED", "CANCELLED"].includes(reg.status)) {
        return await flag(`Payment received but the registration is ${reg.status}. Refund or restore it manually.`);
      }
      if (reg.payment_status === "VERIFIED") {
        return await flag("Duplicate payment: this registration was already verified. A refund may be required.");
      }

      // Claim the UTR so the manual flow can never reuse it for someone else.
      const utr = check.utr || order.provider_order_id;
      const claim = await client.query(
        `INSERT INTO payment_reference_claims(normalized_utr, registration_id, original_utr)
         VALUES($1,$2,$3) ON CONFLICT (normalized_utr) DO NOTHING RETURNING registration_id`,
        [utr.toUpperCase(), reg.id, utr]
      );
      if (!claim.rowCount) {
        const owner = await client.query(
          "SELECT registration_id FROM payment_reference_claims WHERE normalized_utr=$1",
          [utr.toUpperCase()]
        );
        if (!owner.rowCount || String(owner.rows[0].registration_id) !== String(reg.id)) {
          return await flag("This UTR was already used for another registration. Check the transaction manually.");
        }
      }

      const verifiedNote = `Auto-verified by PayZapi (${source}).`;
      await client.query(
        `UPDATE registrations
         SET utr=$1, payment_status='VERIFIED',
             payment_submitted_at=COALESCE(payment_submitted_at, NOW()),
             payment_verified_at=NOW(), payment_note=$2,
             payment_id=COALESCE(payment_id, $3)
         WHERE id=$4`,
        [utr, verifiedNote, order.provider_order_id, reg.id]
      );

      let newStatus = reg.status;
      let reviewNote = "";
      if (["PENDING", "PAYMENT_PENDING"].includes(reg.status)) {
        const count = await client.query(
          "SELECT COUNT(*)::int AS n FROM registrations WHERE tournament_id=$1 AND status='VERIFIED'",
          [reg.tournament_id]
        );
        if (Number(count.rows[0].n) < Number(reg.capacity)) {
          newStatus = "VERIFIED";
          await client.query(
            "UPDATE registrations SET status='VERIFIED', verified_at=COALESCE(verified_at, NOW()) WHERE id=$1",
            [reg.id]
          );
        } else {
          newStatus = "WAITLISTED";
          reviewNote = "Tournament was full when the payment arrived, so the player was waitlisted. Approve manually or refund.";
          await client.query("UPDATE registrations SET status='WAITLISTED' WHERE id=$1", [reg.id]);
        }
      }

      const paid = await client.query(
        `UPDATE payment_gateway_orders
         SET status='PAID', utr=$2, paid_at=COALESCE($3, NOW()), review_reason=$4, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [order.id, utr, check.paidAt, reviewNote]
      );
      await client.query(
        `INSERT INTO payment_events(registration_id,tournament_id,actor_type,actor_id,event_type,previous_status,new_status,utr,amount,note)
         VALUES($1,$2,'SYSTEM',NULL,'AUTO_PAYMENT_VERIFIED',$3,'VERIFIED',$4,$5,$6)`,
        [reg.id, order.tournament_id, reg.payment_status, utr, order.amount, `${verifiedNote} Registration: ${newStatus}.${reviewNote ? " " + reviewNote : ""}`]
      );
      await client.query(
        `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,details)
         VALUES('SYSTEM',NULL,'AUTO_PAYMENT_VERIFIED','REGISTRATION',$1,$2::jsonb)`,
        [reg.id, JSON.stringify({ orderId: order.provider_order_id, utr, amount: order.amount, registrationStatus: newStatus, source })]
      );
      await client.query("COMMIT");
      open = false;
      return { result: "paid", order: paid.rows[0], registrationStatus: newStatus };
    } catch (error) {
      if (open) { try { await client.query("ROLLBACK"); } catch { /* ignore */ } }
      throw error;
    } finally {
      client.release();
    }
  }

  async function settleOrder(order, source) {
    const check = await payzapiCheck(order.provider_order_id);
    if (check.orderId && check.orderId !== order.provider_order_id) {
      throw new Error("PayZapi returned a different order id than requested.");
    }
    if (check.paid) return finalizePaidOrder(order.id, check, source);

    const stale = order.expires_at && Date.now() > new Date(order.expires_at).getTime() + 120000;
    if (order.status === "PENDING" && (check.dead || stale)) {
      await query(
        "UPDATE payment_gateway_orders SET status='EXPIRED', updated_at=NOW() WHERE id=$1 AND status='PENDING'",
        [order.id]
      );
      return { result: "expired" };
    }
    return { result: "pending" };
  }

  const lastGatewayCheck = new Map();
  function throttled(orderId, ms) {
    const now = Date.now();
    if (now - (lastGatewayCheck.get(orderId) || 0) < ms) return true;
    lastGatewayCheck.set(orderId, now);
    if (lastGatewayCheck.size > 2000) lastGatewayCheck.clear();
    return false;
  }

  const worthPolling = (order) =>
    order.status === "PENDING" ||
    (order.status === "EXPIRED" && Date.now() - new Date(order.updated_at).getTime() < 30 * 60 * 1000);

  /* =========================================================
     PUBLIC: is automatic payment available?
  ========================================================= */

  app.get("/api/payment-config", async (_req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, autoPayment: await autoEnabled() });
    } catch (e) {
      console.error("Payment config error:", e.message);
      return res.json({ ok: true, autoPayment: false });
    }
  });

  /* =========================================================
     PLAYER: start / resume an automatic payment
  ========================================================= */

  app.post("/api/registrations/:publicId/auto-payment", createLimit, auth("PLAYER"), async (req, res) => {
    try {
      await ensureTables();
      if (!(await autoEnabled())) {
        return sendError(res, 403, "Automatic payment is not available right now. Please use the manual QR payment and submit your payment details.");
      }
      const reg = await loadOwnRegistration(req.params.publicId, req.auth.id);
      if (!reg) return sendError(res, 404, "Registration not found for your account.");
      if (reg.entry_type !== "PAID" || !(Number(reg.entry_fee) > 0)) {
        return sendError(res, 400, "This is a free tournament; payment is not required.");
      }
      if (reg.player_status !== "ACTIVE") return sendError(res, 403, `Your account is ${String(reg.player_status).toLowerCase()}.`);
      if (reg.payment_status === "VERIFIED") return sendError(res, 409, "Your payment is already verified.");
      if (reg.payment_status === "SUBMITTED") {
        return sendError(res, 409, "You already submitted a payment reference that is waiting for organizer review. Please wait for the decision.");
      }
      if (!["PENDING", "PAYMENT_PENDING"].includes(reg.status)) {
        return sendError(res, 400, reg.status === "VERIFIED" ? "Your registration is already approved." : `This registration is ${reg.status.toLowerCase()}, so it cannot be paid for.`);
      }
      if (!REGISTRATION_OPEN_STATUSES.includes(reg.tournament_status)) {
        return sendError(res, 400, "Registration for this tournament is closed. Please contact the organizer.");
      }
      const full = await query(
        "SELECT COUNT(*)::int AS n FROM registrations WHERE tournament_id=$1 AND status='VERIFIED'",
        [reg.tournament_id]
      );
      if (Number(full.rows[0].n) >= Number(reg.capacity)) {
        return sendError(res, 409, "This tournament is full. Please do not pay; contact the organizer.");
      }

      await query(
        "UPDATE payment_gateway_orders SET status='EXPIRED', updated_at=NOW() WHERE registration_id=$1 AND status='PENDING' AND expires_at <= NOW()",
        [reg.id]
      );
      const review = await query(
        "SELECT 1 FROM payment_gateway_orders WHERE registration_id=$1 AND status='NEEDS_REVIEW' LIMIT 1",
        [reg.id]
      );
      if (review.rowCount) {
        return sendError(res, 409, "We already received a payment for this registration that needs organizer review. Please contact the Help Centre instead of paying again.");
      }
      const existing = await query(
        "SELECT * FROM payment_gateway_orders WHERE registration_id=$1 AND status='PENDING' AND expires_at > NOW() ORDER BY id DESC LIMIT 1",
        [reg.id]
      );
      const respond = (row, status) =>
        res.status(status).json({
          ok: true,
          order: publicOrder(row),
          registration: { status: reg.status, paymentStatus: reg.payment_status }
        });
      if (existing.rowCount) return respond(existing.rows[0], 200);

      const amount = money(reg.entry_fee);
      let created;
      try {
        created = await payzapiRequest("POST", "/create", {
          amount,
          payment_provider: "fampay",
          client_order_id: `${reg.public_id}-${Date.now().toString(36)}`,
          description: `UPPS entry fee - ${String(reg.title).slice(0, 60)}`,
          expiry_minutes: expiryMinutes()
        });
      } catch (e) {
        console.error("PayZapi create order failed:", e.message);
        return sendError(res, 502, "Could not start the automatic payment right now. Please try again shortly or use the manual QR option.");
      }

      const providerOrderId = String(created.order_id || "").trim();
      const payable = money(created.payable_amount ?? created.amount ?? amount);
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(providerOrderId) || !Number.isFinite(payable) || payable < amount - 0.005 || payable > amount + 5) {
        console.error("PayZapi returned an unexpected order:", JSON.stringify({ order_id: created.order_id, amount: created.amount, payable_amount: created.payable_amount }));
        return sendError(res, 502, "The payment provider returned an unexpected response. Please use the manual QR option or try again later.");
      }
      let expiresAt = created.expires_at ? new Date(created.expires_at) : null;
      if (!expiresAt || Number.isNaN(expiresAt.getTime())) expiresAt = new Date(Date.now() + expiryMinutes() * 60000);

      try {
        const inserted = await query(
          `INSERT INTO payment_gateway_orders(provider_order_id, registration_id, tournament_id, player_id,
             amount, payable_amount, upi_link, qr_data, payment_url, expires_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [
            providerOrderId, reg.id, reg.tournament_id, req.auth.id, amount, payable,
            safeUpiLink(created.upi_link) || null,
            safeImageSrc(created.qr_data || created.qr_image_url) || null,
            safeHttpsUrl(created.payment_url) || null,
            expiresAt
          ]
        );
        await audit("PLAYER", req.auth.id, "AUTO_PAYMENT_ORDER_CREATED", "REGISTRATION", reg.id, {
          orderId: providerOrderId, amount, payable
        });
        return respond(inserted.rows[0], 201);
      } catch (e) {
        if (e.code === "23505") {
          // A parallel request created the open order first; use that one.
          const winner = await query(
            "SELECT * FROM payment_gateway_orders WHERE registration_id=$1 AND status='PENDING' ORDER BY id DESC LIMIT 1",
            [reg.id]
          );
          if (winner.rowCount) return respond(winner.rows[0], 200);
        }
        throw e;
      }
    } catch (e) {
      console.error("Auto payment start error:", e.message);
      return sendError(res, 500, "Could not start the automatic payment. Please try again or use the manual QR option.");
    }
  });

  /* =========================================================
     PLAYER: payment status (also checks PayZapi while pending)
  ========================================================= */

  app.get("/api/registrations/:publicId/auto-payment", statusLimit, auth("PLAYER"), async (req, res) => {
    try {
      await ensureTables();
      let reg = await loadOwnRegistration(req.params.publicId, req.auth.id);
      if (!reg) return sendError(res, 404, "Registration not found for your account.");
      let order = await latestOrder(reg.id);
      if (order && apiKey() && worthPolling(order) && !throttled(order.id, 4000)) {
        try {
          await settleOrder(order, "player-poll");
        } catch (e) {
          console.error("PayZapi status check failed:", e.message);
        }
        order = await latestOrder(reg.id);
        reg = (await loadOwnRegistration(req.params.publicId, req.auth.id)) || reg;
      }
      res.set("Cache-Control", "no-store");
      return res.json({
        ok: true,
        order: publicOrder(order),
        registration: { status: reg.status, paymentStatus: reg.payment_status }
      });
    } catch (e) {
      console.error("Auto payment status error:", e.message);
      return sendError(res, 500, "Could not check the payment status.");
    }
  });

  /* =========================================================
     PAYZAPI WEBHOOK (HMAC-SHA256 signed; raw body captured in server.js)
     Stays active even if the admin switches automatic payment off,
     so a payment already in flight is never lost.
  ========================================================= */

  app.post("/api/payments/payzapi/webhook", async (req, res) => {
    const secret = webhookSecret();
    if (!secret) return res.status(503).json({ ok: false, error: "Webhook secret is not configured." });
    const signature = String(req.get("x-payzapi-signature") || req.get("x-fampay-signature") || "")
      .trim()
      .replace(/^sha256=/i, "");
    if (!Buffer.isBuffer(req.rawBody) || !validSignature(req.rawBody, signature, secret)) {
      return res.status(401).json({ ok: false, error: "Invalid signature." });
    }
    const payload = req.body && typeof req.body === "object" ? req.body : {};
    const data = payload.data && typeof payload.data === "object" ? payload.data : {};
    const providerOrderId = String(payload.order_id || data.order_id || "").trim();
    if (!providerOrderId) return res.json({ ok: true, ignored: true });
    try {
      await ensureTables();
      const found = await query("SELECT * FROM payment_gateway_orders WHERE provider_order_id=$1", [providerOrderId]);
      if (!found.rowCount) return res.json({ ok: true, ignored: true });
      if (found.rows[0].status === "PAID") return res.json({ ok: true, alreadyProcessed: true });
      await settleOrder(found.rows[0], "webhook");
      return res.json({ ok: true });
    } catch (e) {
      console.error("PayZapi webhook processing error:", e.message);
      // 5xx makes PayZapi retry later.
      return res.status(502).json({ ok: false, error: "Could not confirm the payment yet. Please retry." });
    }
  });

  /* =========================================================
     ADMIN: settings, order list, manual re-check
  ========================================================= */

  app.get("/api/admin/payment-settings", auth("ADMIN"), async (req, res) => {
    try {
      return res.json({
        ok: true,
        settings: {
          autoPaymentEnabled: await autoSettingOn(),
          apiKeyConfigured: Boolean(apiKey()),
          webhookConfigured: Boolean(webhookSecret()),
          provider: "PayZapi (FamPay)",
          webhookUrl: `${req.protocol}://${req.get("host")}/api/payments/payzapi/webhook`
        }
      });
    } catch (e) {
      console.error("Payment settings load error:", e.message);
      return sendError(res, 500, "Could not load payment settings.");
    }
  });

  app.patch("/api/admin/payment-settings", auth("ADMIN"), requireRole("OWNER"), async (req, res) => {
    const enabled = req.body && req.body.autoPaymentEnabled;
    if (typeof enabled !== "boolean") return sendError(res, 400, "autoPaymentEnabled must be true or false.");
    if (enabled && !apiKey()) {
      return sendError(res, 400, "PAYZAPI_API_KEY is not set. Add it in Vercel Environment Variables and redeploy before enabling automatic payment.");
    }
    try {
      await ensureTables();
      await query(
        `INSERT INTO site_settings(key,value,updated_by,updated_at) VALUES($1,$2,$3,NOW())
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
        [SETTING_AUTO_ENABLED, enabled ? "true" : "false", req.auth.id]
      );
      await audit("ADMIN", req.auth.id, enabled ? "AUTO_PAYMENT_ENABLED" : "AUTO_PAYMENT_DISABLED", "SETTING", null, {});
      return res.json({ ok: true, autoPaymentEnabled: enabled });
    } catch (e) {
      console.error("Payment settings save error:", e.message);
      return sendError(res, 500, "Could not save the payment setting.");
    }
  });

  app.get("/api/admin/gateway-orders", auth("ADMIN"), async (_req, res) => {
    try {
      await ensureTables();
      const r = await query(
        `SELECT o.id, o.provider_order_id, o.status, o.amount, o.payable_amount, o.utr, o.review_reason,
                o.expires_at, o.paid_at, o.created_at,
                r.public_id AS registration_public_id, r.status AS registration_status, r.payment_status,
                p.username, p.display_name, p.free_fire_uid, t.title
         FROM payment_gateway_orders o
         LEFT JOIN registrations r ON r.id=o.registration_id
         LEFT JOIN players p ON p.id=o.player_id
         LEFT JOIN tournaments t ON t.id=o.tournament_id
         ORDER BY o.id DESC
         LIMIT 200`
      );
      return res.json({ ok: true, orders: r.rows });
    } catch (e) {
      console.error("Gateway orders load error:", e.message);
      return sendError(res, 500, "Could not load automatic payments.");
    }
  });

  app.post("/api/admin/gateway-orders/:id/recheck", auth("ADMIN"), async (req, res) => {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId < 1) return sendError(res, 400, "Invalid order ID.");
    if (!apiKey()) return sendError(res, 400, "PAYZAPI_API_KEY is not set.");
    try {
      await ensureTables();
      const found = await query("SELECT * FROM payment_gateway_orders WHERE id=$1", [orderId]);
      if (!found.rowCount) return sendError(res, 404, "Order not found.");
      const order = found.rows[0];
      if (order.status === "PAID") return res.json({ ok: true, result: "already_paid", message: "This payment is already verified." });
      if (order.status === "NEEDS_REVIEW") {
        return res.json({ ok: true, result: "needs_review", message: "This payment needs a manual decision. See the note in the table." });
      }
      let outcome;
      try {
        outcome = await settleOrder(order, "admin-recheck");
      } catch (e) {
        console.error("Admin recheck failed:", e.message);
        return sendError(res, 502, "PayZapi could not be reached. Try again in a moment.");
      }
      await audit("ADMIN", req.auth.id, "AUTO_PAYMENT_RECHECK", "REGISTRATION", order.registration_id, {
        orderId: order.provider_order_id, result: outcome.result
      });
      const messages = {
        paid: "Payment confirmed and the registration was approved automatically.",
        needs_review: "Payment received but it needs a manual decision. See the note in the table.",
        expired: "PayZapi reports this order expired without a payment.",
        pending: "No payment detected yet.",
        already_paid: "This payment is already verified."
      };
      return res.json({ ok: true, result: outcome.result, message: messages[outcome.result] || "Checked." });
    } catch (e) {
      console.error("Admin recheck error:", e.message);
      return sendError(res, 500, "Could not re-check this payment.");
    }
  });
};

module.exports._internals = {
  validSignature, normalizeCheck, amountMatches, safeImageSrc, safeUpiLink, safeHttpsUrl, publicOrder, money
};
