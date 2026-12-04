/* Coloring Cart — in-app purchase layer (cordova-plugin-purchase v13).
 *
 * One product: "coloringcart.full.unlock" — non-consumable, $4.99,
 * unlocks all worlds + the full palette/tools. The entitlement is cached
 * in the app's existing localStorage flag (cw_unlocked_v1, owned by
 * app.js); this module only ever SETS it via the callback given to
 * init(), after the store confirms ownership.
 *
 * Safety: on web (phone preview / browser) there is no store — every
 * call resolves gracefully with status "unavailable" and the app shows a
 * friendly toast. Nothing here throws into the app.
 *
 * To go live, the product must exist in App Store Connect (and Play
 * Console) with the exact id above — see store-metadata-draft.md.
 */
(function () {
  "use strict";

  var PRODUCT_ID = "coloringcart.full.unlock";
  var initPromise = null;
  var ready = false;
  var entitlementCb = null;
  var pendingPurchase = null; // {resolve} while a purchase sheet is open
  var initFailure = null; // why the store is not ready (diagnosable reason)
  var initializeCalled = false; // plugin store.initialize() is one-shot
  var handlersRegistered = false;

  function isNative() {
    return !!(window.Capacitor && window.Capacitor.isNativePlatform &&
      window.Capacitor.isNativePlatform());
  }
  function store() {
    try {
      if (typeof CdvPurchase !== "undefined" && CdvPurchase.store) return CdvPurchase.store;
    } catch (e) {}
    return null;
  }
  function owned() {
    var s = store();
    if (!s) return false;
    try {
      if (typeof s.owned === "function") return !!s.owned(PRODUCT_ID);
      var p = s.get(PRODUCT_ID);
      return !!(p && p.owned);
    } catch (e) { return false; }
  }
  function notifyIfOwned() {
    if (owned() && entitlementCb) {
      try { entitlementCb(true); } catch (e) {}
    }
  }
  /* Success buzz via the Capacitor Haptics plugin when a purchase
   * completes. Defensive guard: native only, silently no-ops on web /
   * missing plugin, never throws into the purchase flow. */
  function purchaseSuccessHaptic() {
    try {
      var H = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
      if (!H) return;
      var p = H.notification({ type: "SUCCESS" }); /* NotificationType.Success */
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }
  function settlePurchase(result) {
    if (pendingPurchase) {
      var p = pendingPurchase;
      pendingPurchase = null;
      if (result && result.ok && result.status === "purchased") purchaseSuccessHaptic();
      try { p.resolve(result); } catch (e) {}
    }
  }

  function errMsg(e) {
    if (!e) return "unknown error";
    if (typeof e === "string") return e;
    if (e.message) return String(e.message);
    if (e.code != null) return "code " + e.code;
    try { return String(e); } catch (x) { return "unknown error"; }
  }

  /* CdvPurchase is injected by the Capacitor/Cordova bridge and is NOT
   * guaranteed to exist yet when app.js calls init() at DOMContentLoaded.
   * The old code checked once and cached the failure forever, so one
   * unlucky boot left the store dead for the whole session ("Purchases
   * work in the App Store version" on a real App Store build). Wait for
   * the bridge (deviceready / poll) before concluding anything. */
  function waitForStoreJs(timeoutMs) {
    return new Promise(function (resolve) {
      if (store()) { resolve(true); return; }
      var done = false;
      function finish(ok) {
        if (done) return;
        done = true;
        resolve(ok);
      }
      try {
        document.addEventListener("deviceready", function () {
          finish(!!store());
        }, { once: true });
      } catch (e) {}
      var waited = 0;
      var iv = setInterval(function () {
        if (store()) { clearInterval(iv); finish(true); return; }
        waited += 100;
        if (waited >= timeoutMs) { clearInterval(iv); finish(false); }
      }, 100);
    });
  }

  function withTimeout(promise, ms, tag) {
    return Promise.race([
      Promise.resolve(promise),
      new Promise(function (resolve) {
        setTimeout(function () { resolve(tag); }, ms);
      })
    ]);
  }

  /* Poll until the store serves a purchasable offer for the product
   * (an offer only exists once the adapter has loaded store pricing). */
  function waitForOffer(timeoutMs) {
    var s = store();
    return new Promise(function (resolve) {
      var waited = 0;
      var iv = setInterval(function () {
        var product = null, offer = null;
        try { product = s.get(PRODUCT_ID); } catch (e) {}
        try {
          offer = (product && typeof product.getOffer === "function")
            ? product.getOffer() : null;
        } catch (e) {}
        if (offer) { clearInterval(iv); resolve(true); return; }
        waited += 250;
        if (waited >= timeoutMs) { clearInterval(iv); resolve(false); }
      }, 250);
    });
  }

  function registerHandlers(s) {
    if (handlersRegistered) return;
    handlersRegistered = true;
    s.register([{
      id: PRODUCT_ID,
      type: CdvPurchase.ProductType.NON_CONSUMABLE
    }]);
    var when = s.when();
    when.approved(function (tx) {
      try { tx.verify(); } catch (e) {}
    });
    when.verified(function (receipt) {
      try { receipt.finish(); } catch (e) {}
      notifyIfOwned();
      settlePurchase({ ok: true, status: "purchased" });
    });
    when.finished(function () {
      notifyIfOwned();
      if (owned()) settlePurchase({ ok: true, status: "purchased" });
    });
    when.productUpdated(function () { notifyIfOwned(); });
    when.receiptUpdated(function () { notifyIfOwned(); });
  }

  /* One initialization attempt. Records the precise failure reason in
   * initFailure instead of swallowing it, and never rejects. Retries
   * are possible because a failed attempt clears initPromise (below);
   * since the plugin's store.initialize() is one-shot per page load, a
   * retry after it was already called nudges store.update() and waits
   * for the product offer instead of initializing again. (The plugin
   * can also wedge initialize() forever: its Apple loadProducts error
   * callback never resolves its promise — hence the timeout.) */
  function attemptInit() {
    return waitForStoreJs(6000).then(function (haveJs) {
      var s = store();
      if (!isNative()) { initFailure = "not-native"; return false; }
      if (!haveJs || !s) {
        initFailure = "store-js-missing (CdvPurchase undefined)";
        return false;
      }
      try { registerHandlers(s); } catch (e) {
        initFailure = "register-failed: " + errMsg(e);
        return false;
      }
      if (!initializeCalled) {
        initializeCalled = true;
        var platforms = [];
        if (CdvPurchase.Platform) {
          if (CdvPurchase.Platform.APPLE_APPSTORE) platforms.push(CdvPurchase.Platform.APPLE_APPSTORE);
          if (CdvPurchase.Platform.GOOGLE_PLAY) platforms.push(CdvPurchase.Platform.GOOGLE_PLAY);
        }
        var p;
        try {
          p = platforms.length ? s.initialize(platforms) : s.initialize();
        } catch (e) {
          initFailure = "initialize-threw: " + errMsg(e);
          return false;
        }
        return withTimeout(p, 15000, "__init_timeout__").then(function (r) {
          if (r === "__init_timeout__") {
            initFailure = "init-timeout (store.initialize never settled)";
            return false;
          }
          ready = true;
          initFailure = null;
          try { s.update(); } catch (e) {}
          notifyIfOwned();
          return true;
        }, function (e) {
          initFailure = "init-failed: " + errMsg(e);
          return false;
        });
      }
      // Retry path: initialize() was already called; refresh and wait
      // for the offer to appear.
      try { s.update(); } catch (e) {}
      return waitForOffer(8000).then(function (ok) {
        if (ok) {
          ready = true;
          initFailure = null;
          notifyIfOwned();
          return true;
        }
        if (!initFailure) initFailure = "product-not-loaded after retry";
        return false;
      });
    });
  }

  /* Register the product + transaction pipeline, then initialize the
   * store. Resolves true when a real store is ready, false on web /
   * when initialization failed (see initFailure for why). Never
   * rejects. A failed attempt is NOT cached: the next call retries. */
  function init(onEntitlement) {
    if (onEntitlement) entitlementCb = onEntitlement;
    if (ready) return Promise.resolve(true);
    if (initPromise) return initPromise;
    initPromise = attemptInit().then(function (ok) {
      if (!ok) initPromise = null; // allow a later call to retry
      return ok;
    }, function (e) {
      initPromise = null;
      initFailure = initFailure || ("init-error: " + errMsg(e));
      return false;
    });
    return initPromise;
  }

  /* Buy the unlock. Resolves {ok, status} where status is one of
   * "purchased" | "owned" | "cancelled" | "unavailable" | "error".
   * Never rejects. */
  function purchase() {
    return init().then(function (storeReady) {
      var s = store();
      if (!storeReady || !s) {
        return { ok: false, status: "unavailable", reason: "store-not-ready",
                 message: initFailure || "store did not become ready" };
      }
      if (owned()) return { ok: true, status: "owned" };
      var product = null;
      try { product = s.get(PRODUCT_ID); } catch (e) {}
      if (!product) {
        // Store is up but the product isn't (not created in the store
        // console yet, or metadata still propagating).
        try { s.update(); } catch (e) {}
        return { ok: false, status: "error", reason: "product-not-found",
                 message: "Product not returned by the store" };
      }
      // v13 orders OFFERS, not products: store.order() expects an Offer.
      // Passing the Product itself makes the Apple adapter mistake the
      // product id for a discount-offer id (any id !== "$", the default
      // offer id) and fail instantly with MISSING_OFFER_PARAMS — before
      // StoreKit is ever contacted, so no payment sheet appears.
      var offer = null;
      try { offer = (typeof product.getOffer === "function") ? product.getOffer() : null; } catch (e) {}
      if (!offer) {
        // Product is registered locally but the store hasn't loaded a
        // purchasable offer for it yet (still fetching / not served).
        try { s.update(); } catch (e) {}
        return { ok: false, status: "error", reason: "product-not-loaded",
                 message: "Product loaded without a purchasable offer" };
      }
      return new Promise(function (resolve) {
        pendingPurchase = { resolve: resolve };
        var orderResult;
        try {
          orderResult = s.order(offer);
        } catch (e) {
          settlePurchase({ ok: false, status: "error",
                           message: (e && e.message) ? String(e.message) : "Order threw an exception" });
          return;
        }
        Promise.resolve(orderResult).then(function (err) {
          if (err) {
            var cancelled = !!(CdvPurchase.ErrorCode &&
              err.code === CdvPurchase.ErrorCode.PAYMENT_CANCELLED);
            settlePurchase({ ok: false, status: cancelled ? "cancelled" : "error",
                             code: (err.code != null ? err.code : undefined),
                             message: err.message ? String(err.message) : undefined });
          } else if (owned()) {
            settlePurchase({ ok: true, status: "purchased" });
          }
          // Otherwise the approved -> verified -> finished chain
          // settles the pending purchase.
        }).catch(function (e) {
          settlePurchase({ ok: false, status: "error",
                           message: (e && e.message) ? String(e.message) : "Order promise rejected" });
        });
      });
    });
  }

  /* Restore purchases. Resolves {ok, unlocked, status}. Never rejects. */
  function restore() {
    return init().then(function (storeReady) {
      var s = store();
      if (!storeReady || !s) {
        return { ok: false, unlocked: false, status: "unavailable",
                 reason: "store-not-ready",
                 message: initFailure || "store did not become ready" };
      }
      var attempt = (typeof s.restorePurchases === "function")
        ? Promise.resolve(s.restorePurchases()).catch(function () {})
        : Promise.resolve();
      return attempt.then(function () {
        try { s.update(); } catch (e) {}
        return new Promise(function (resolve) {
          setTimeout(function () {
            var has = owned();
            if (has) notifyIfOwned();
            resolve({ ok: true, unlocked: has, status: has ? "restored" : "nothing" });
          }, 900);
        });
      });
    });
  }

  window.CC_Purchases = {
    PRODUCT_ID: PRODUCT_ID,
    init: init,
    purchase: purchase,
    restore: restore,
    owned: owned,
    isAvailable: function () { return isNative() && !!store(); },
    isReady: function () { return ready; },
    lastInitFailure: function () { return initFailure; }
  };
})();
