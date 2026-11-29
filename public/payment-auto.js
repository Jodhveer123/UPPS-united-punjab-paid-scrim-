/* UPPS automatic payment (PayZapi / FamPay) - player side.

   Loaded after tournament.js. It wraps the existing payment helpers and leaves the manual
   QR + UTR form untouched; that form stays available as a fallback ("Paid with the manual QR
   instead?"). If automatic payment is switched off by the admin, nothing here appears at all. */
(function () {
  "use strict";

  if (typeof paymentFormHTML !== "function" || typeof attachPaymentForm !== "function") return;

  var originalFormHTML = paymentFormHTML;
  var originalAttach = attachPaymentForm;
  var POLL_MS = 6000;

  paymentFormHTML = function (registration) {
    return '<div class="auto-pay" hidden></div><div class="manual-pay-wrap">' + originalFormHTML(registration) + "</div>";
  };

  attachPaymentForm = function (modal, registration) {
    originalAttach(modal, registration);
    try {
      initAutoPayment(modal, registration).catch(function () {});
    } catch (error) {
      /* the manual flow keeps working */
    }
  };

  function money(value) {
    return "\u20B9" + Number(value || 0).toFixed(2);
  }

  /* Put the old static QR + UTR form inside a collapsed section so players use the automatic QR first. */
  function tuckManualAway(modal) {
    var wrap = modal.querySelector(".manual-pay-wrap");
    if (!wrap || !wrap.parentNode || wrap.parentNode.classList.contains("manual-pay-fallback")) return;
    var details = document.createElement("details");
    details.className = "manual-pay-fallback";
    var summary = document.createElement("summary");
    summary.textContent = "Paid with the manual QR instead? Submit your payment details";
    wrap.parentNode.insertBefore(details, wrap);
    details.appendChild(summary);
    var staticQr = modal.querySelector("img.whatsapp-qr:not(.auto-pay-qr-img)");
    if (staticQr) {
      var hint = document.createElement("p");
      hint.className = "muted";
      hint.textContent = "Manual payment: scan this QR, then enter your details below.";
      details.appendChild(hint);
      details.appendChild(staticQr);
    }
    details.appendChild(wrap);
  }

  async function initAutoPayment(modal, registration) {
    var box = modal.querySelector(".auto-pay");
    if (!box) return;

    var config = null;
    try {
      var response = await fetch("/api/payment-config", { credentials: "same-origin", cache: "no-store" });
      config = await response.json();
    } catch (error) {
      return;
    }
    if (!config || !config.ok || !config.autoPayment) return;

    tuckManualAway(modal);
    box.hidden = false;
    var ui = createUi(modal, box, registration);
    await ui.refresh(true, false);
  }

  function createUi(modal, box, registration) {
    var regId = registration.public_id;
    var url = "/api/registrations/" + encodeURIComponent(regId) + "/auto-payment";
    var pollTimer = null;
    var tickTimer = null;
    var shownOrder = "";
    var busy = false;

    function alive() {
      return document.body.contains(modal);
    }

    function stop() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    }

    function setMessage(text) {
      var el = box.querySelector(".auto-pay-message");
      if (el) el.textContent = text || "";
    }

    function renderIdle(note) {
      stop();
      shownOrder = "";
      var fee = Number(typeof currentTournament !== "undefined" && currentTournament ? currentTournament.entry_fee : 0);
      box.innerHTML =
        "<h3>Pay automatically</h3>" +
        '<p class="muted">Scan the QR with any UPI app (PhonePe, Google Pay, Paytm, FamPay...). We detect your payment automatically and confirm your slot. No UTR needed.</p>' +
        '<button class="btn primary" type="button" data-act="start">Pay ' + esc(money(fee)) + " with UPI</button>" +
        '<p class="muted auto-pay-message" role="status" aria-live="polite">' + esc(note || "") + "</p>";
    }

    function renderManualUnderReview() {
      stop();
      shownOrder = "";
      box.innerHTML =
        "<h3>Payment under review</h3>" +
        '<p class="muted">You already submitted manual payment details. The organizer is reviewing them, so you do not need to pay again.</p>';
    }

    function startCountdown(expiresAt) {
      if (tickTimer) clearInterval(tickTimer);
      var end = new Date(expiresAt).getTime();
      var el = box.querySelector(".auto-pay-timer");
      function update() {
        if (!el) return;
        if (Number.isNaN(end)) { el.textContent = ""; return; }
        var left = Math.max(0, Math.floor((end - Date.now()) / 1000));
        el.textContent = Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
      }
      update();
      tickTimer = setInterval(function () {
        if (!alive()) { stop(); return; }
        update();
      }, 1000);
    }

    function startPolling() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(function () {
        if (!alive()) { stop(); return; }
        refresh(false, false);
      }, POLL_MS);
    }

    function renderPending(order) {
      shownOrder = order.orderId;
      var offset = Math.abs(Number(order.payableAmount) - Number(order.amount)) > 0.004;
      box.innerHTML =
        "<h3>Scan and pay</h3>" +
        '<p class="auto-pay-amount">Pay exactly <b>' + esc(money(order.payableAmount)) + "</b></p>" +
        (offset ? '<p class="muted">The few extra paise identify your payment. Please pay the exact amount shown.</p>' : "") +
        '<div class="auto-pay-qr"></div>' +
        '<div class="auto-pay-actions"></div>' +
        '<p class="muted">Waiting for your payment. This page checks automatically. Time left: <b class="auto-pay-timer"></b></p>' +
        '<button class="btn ghost" type="button" data-act="check">I have paid - check now</button>' +
        '<p class="muted auto-pay-message" role="status" aria-live="polite"></p>';

      var qrBox = box.querySelector(".auto-pay-qr");
      if (order.qr) {
        var img = new Image();
        img.className = "whatsapp-qr auto-pay-qr-img";
        img.alt = "Payment QR code for " + money(order.payableAmount);
        img.src = order.qr;
        qrBox.appendChild(img);
      }
      var actions = box.querySelector(".auto-pay-actions");
      if (order.upiLink) {
        var upi = document.createElement("a");
        upi.className = "btn primary";
        upi.href = order.upiLink;
        upi.textContent = "Open UPI app";
        actions.appendChild(upi);
      }
      if (order.paymentUrl) {
        var page = document.createElement("a");
        page.className = "btn ghost";
        page.href = order.paymentUrl;
        page.target = "_blank";
        page.rel = "noopener noreferrer";
        page.textContent = "Open payment page";
        actions.appendChild(page);
      }
      startCountdown(order.expiresAt);
      startPolling();
    }

    function renderPaid(reg) {
      stop();
      shownOrder = "";
      var approved = reg && reg.status === "VERIFIED";
      box.innerHTML =
        '<div class="auto-pay-done"><div class="modal-icon">\u2713</div>' +
        "<h3>Payment verified</h3>" +
        (approved
          ? "<p>You are approved and eligible to play. Room details appear in your Player Dashboard when the organizer releases them.</p>"
          : "<p>Your payment is verified. Your slot status is <b>" + esc(reg ? reg.status : "") + "</b>. The organizer will contact you if anything else is needed.</p>") +
        "</div>";
      var badges = modal.querySelectorAll(".modal-status b");
      if (badges[1] && reg) badges[1].textContent = reg.status;
      var manual = modal.querySelector(".manual-pay-fallback");
      if (manual) manual.hidden = true;
    }

    function renderExpired() {
      stop();
      shownOrder = "";
      box.innerHTML =
        "<h3>Payment session expired</h3>" +
        '<p class="muted">If you already paid, wait a minute and press check. Otherwise start a new payment. If money was deducted and nothing changes, contact the Help Centre with registration ID <b>' + esc(regId) + "</b>.</p>" +
        '<div class="auto-pay-actions"><button class="btn ghost" type="button" data-act="check">Check my payment</button>' +
        '<button class="btn primary" type="button" data-act="start">Start a new payment</button></div>' +
        '<p class="muted auto-pay-message" role="status" aria-live="polite"></p>';
    }

    function renderReview() {
      stop();
      shownOrder = "";
      box.innerHTML =
        "<h3>Payment received - organizer review needed</h3>" +
        '<p class="muted">We received your payment but could not confirm your slot automatically. Please do not pay again. Contact the Help Centre with registration ID <b>' + esc(regId) + "</b> and the organizer will sort it out.</p>";
    }

    function applyState(data, initial, manual) {
      var order = data.order;
      var reg = data.registration || null;
      if (!order) {
        if (reg && reg.paymentStatus === "VERIFIED") return renderPaid(reg);
        if (reg && reg.paymentStatus === "SUBMITTED") return renderManualUnderReview();
        if (initial) renderIdle("");
        return;
      }
      if (order.status === "PAID") return renderPaid(reg);
      if (order.status === "NEEDS_REVIEW") return renderReview();
      if (order.status === "PENDING") {
        if (shownOrder !== order.orderId) renderPending(order);
        else if (manual) setMessage("No payment detected yet. It can take up to a minute after you pay.");
        return;
      }
      if (order.status === "EXPIRED") {
        renderExpired();
        if (manual) setMessage("No payment detected yet.");
      }
    }

    async function refresh(initial, manual) {
      if (busy) return;
      busy = true;
      try {
        var response = await fetch(url, { credentials: "same-origin", cache: "no-store" });
        if (response.status === 401) { location.href = "/login.html"; return; }
        var data = await response.json().catch(function () { return {}; });
        if (!response.ok || !data.ok) {
          if (initial) renderIdle(data.error || "");
          else setMessage(data.error || "Could not check the payment. Retrying...");
          return;
        }
        applyState(data, initial, manual);
      } catch (error) {
        if (initial) renderIdle("");
        else setMessage("Network problem. Retrying...");
      } finally {
        busy = false;
      }
    }

    async function start() {
      if (busy) return;
      busy = true;
      var button = box.querySelector('[data-act="start"]');
      if (button) { button.disabled = true; button.textContent = "Creating payment..."; }
      try {
        var response = await fetch(url, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });
        if (response.status === 401) { location.href = "/login.html"; return; }
        var data = await response.json().catch(function () { return {}; });
        if (!response.ok || !data.ok) {
          renderIdle(data.error || "Could not start the payment. Please try again.");
          return;
        }
        applyState(data, false, false);
      } catch (error) {
        renderIdle("Network problem. Please try again.");
      } finally {
        busy = false;
      }
    }

    box.addEventListener("click", function (event) {
      var target = event.target.closest("[data-act]");
      if (!target) return;
      if (target.dataset.act === "start") start();
      if (target.dataset.act === "check") refresh(false, true);
    });

    return { refresh: refresh };
  }
})();
