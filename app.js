/* SMP offline szolgálati modul
 * Szolgálatok felvétele internet nélkül (IndexedDB), majd szinkronizálás
 * az SMP-DNYR Apps Script végpontjára (OfflineSync.js). */
(function () {
  "use strict";

  var CFG = (typeof window !== "undefined" && window.SMP_CONFIG) || {};

  var SERVICE_TYPES = ["Figyelő-Járőrszolgálat", "Rendezvénybiztosítás", "Közlekedésbiztosítás",
    "Adminisztráció", "Kiküldetés", "Szervíz", "Egyéb"];
  var SERVICE_MODES = ["Gyalog", "Kerékpár", "Roller", "Ló", "Otthon", "Egyesületi jármű", "Saját jármű"];
  var MODE_VEHICLE = "Egyesületi jármű";
  var MODE_PRIVATE = "Saját jármű";
  var STATUS_LABEL = { draft: "Piszkozat", queued: "Küldésre vár", synced: "Szinkronizálva", closed: "Lezárva", error: "Hiba" };

  var S = {
    ref: null,            // letöltött törzsadatok
    profile: null,        // { name, memberId, role } – az utolsó belépő (nem titkos adat)
    token: "",            // munkamenet token (csak sessionStorage)
    services: [],
    view: "home",
    draft: null,
    busy: false,
    saveTimer: null
  };

  /* ---------------------------------------------------------- segédek */

  function $(sel, root) { return (root || document).querySelector(sel); }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function uuid() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function nowIso() { return new Date().toISOString(); }

  function pad(n) { return String(n).padStart(2, "0"); }

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function fmtDateTime(iso) {
    if (!iso) return "–";
    var d = new Date(iso);
    if (isNaN(d)) return "–";
    return d.getFullYear() + "." + pad(d.getMonth() + 1) + "." + pad(d.getDate()) + " " +
      pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  var toastTimer;
  function toast(msg, isErr) {
    var t = $("#toast");
    if (!t) return;
    t.textContent = msg;
    t.className = "show" + (isErr ? " err" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = ""; }, isErr ? 6000 : 3000);
  }

  /* ---------------------------------------------------------- IndexedDB */

  var dbPromise;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = indexedDB.open("smp-offline", 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          db.createObjectStore("meta");
          db.createObjectStore("services", { keyPath: "clientId" });
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    return dbPromise;
  }

  function idb(store, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode);
        var request = fn(tx.objectStore(store));
        tx.oncomplete = function () { resolve(request ? request.result : undefined); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  function metaGet(key) { return idb("meta", "readonly", function (s) { return s.get(key); }); }
  function metaSet(key, val) { return idb("meta", "readwrite", function (s) { return s.put(val, key); }); }
  function svcAll() { return idb("services", "readonly", function (s) { return s.getAll(); }); }
  function svcPut(v) { return idb("services", "readwrite", function (s) { return s.put(v); }); }
  function svcDel(id) { return idb("services", "readwrite", function (s) { return s.delete(id); }); }

  /* ---------------------------------------------------------- API */

  function api(action, payload) {
    if (!CFG.API_URL || /IDE_KERUL/.test(CFG.API_URL)) {
      return Promise.reject(new Error("Nincs beállítva az API_URL a config.js fájlban."));
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 90000);
    var body = Object.assign({ action: action }, payload || {});

    return fetch(CFG.API_URL, {
      method: "POST",
      // text/plain: egyszerű kérés, nincs CORS preflight az Apps Script felé
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      signal: ctrl.signal
    }).then(function (resp) {
      clearTimeout(timer);
      return resp.json();
    }).then(function (json) {
      if (!json || !json.ok) {
        var err = new Error((json && json.error) || "Ismeretlen szerverhiba.");
        err.session = /munkamenet/i.test(err.message);
        err.server = true;
        throw err;
      }
      return json.data;
    }, function (e) {
      clearTimeout(timer);
      var err = new Error("Nem érhető el a szerver (nincs internet vagy időtúllépés).");
      err.network = true;
      throw err;
    });
  }

  /* ---------------------------------------------------------- belépés */

  function askLogin() {
    return new Promise(function (resolve) {
      var dlg = $("#loginDlg"), input = $("#cardInput"), errEl = $("#loginErr");
      var form = $("#loginForm"), cancel = $("#loginCancel"), go = $("#loginGo");
      input.value = ""; errEl.textContent = "";
      var hint = $("#loginHint");
      if (hint) {
        var closing = S.services.some(function (v) { return v.closeRequested && (v.status === "queued" || v.status === "error"); });
        hint.textContent = closing ? "Lezárásra váró szolgálat van: a szolgálatvezető igazolványszámával lépj be." : "";
      }
      if (!dlg.open) dlg.showModal();
      input.focus();

      function finish(ok) {
        input.value = "";
        if (dlg.open) dlg.close();
        form.onsubmit = null; cancel.onclick = null;
        resolve(ok);
      }

      cancel.onclick = function () { finish(false); };
      form.onsubmit = function (ev) {
        ev.preventDefault();
        var card = input.value.trim();
        if (!card) { errEl.textContent = "Add meg az igazolványszámot."; return; }
        go.disabled = true; errEl.textContent = "";
        api("login", { guardCardNumber: card }).then(function (data) {
          S.token = data.token;
          sessionStorage.setItem("smpToken", data.token);
          S.profile = { name: data.name, memberId: data.memberId, role: data.role };
          return metaSet("profile", S.profile);
        }).then(function () {
          go.disabled = false; finish(true);
        }, function (e) {
          go.disabled = false; errEl.textContent = e.message;
        });
      };
    });
  }

  function ensureLogin() {
    if (S.token) return Promise.resolve(true);
    if (!navigator.onLine) { toast("Belépéshez internetkapcsolat kell.", true); return Promise.resolve(false); }
    return askLogin();
  }

  function dropSession() {
    S.token = "";
    sessionStorage.removeItem("smpToken");
  }

  /* ---------------------------------------------------------- törzsadatok */

  function refreshRef(silent) {
    return ensureLogin().then(function (ok) {
      if (!ok) return false;
      return api("bootstrap", { token: S.token }).then(function (data) {
        S.ref = data;
        return metaSet("ref", data).then(function () {
          if (!silent) toast("Törzsadatok frissítve.");
          return true;
        });
      }, function (e) {
        if (e.session) { dropSession(); if (!silent) toast("A munkamenet lejárt, próbáld újra.", true); }
        else if (!silent) toast(e.message, true);
        return false;
      });
    });
  }

  /* ---------------------------------------------------------- piszkozat */

  function newDraft() {
    return {
      clientId: uuid(),
      status: "draft",
      serverId: "",
      error: "",
      createdAtClient: nowIso(),
      updatedAtClient: nowIso(),
      persisted: false,
      revision: 0,
      closeRequested: false,
      closedAtClient: "",
      returns: {},
      data: {
        date: todayStr(), city: (S.ref && S.ref.defaultCity) || "", tik: "", startTime: "", endTime: "",
        serviceType: "Figyelő-Járőrszolgálat", serviceMode: "Gyalog",
        vehicleId: "", privatePlate: "", startKm: "", endKm: "",
        leaderId: "", eventName: "", extraordinary: "Nem", extraordinaryNote: "",
        note: "", equipmentChecked: false, fixedChecked: false
      },
      autoKm: "",
      members: [],
      students: [],
      orgs: {},
      equipment: [],
      issues: {}
    };
  }

  function isActiveFlag(v) {
    return v !== false && String(v).toUpperCase() !== "FALSE";
  }

  function fixedItemsFor(s) {
    var x = s.data;
    if (x.serviceMode !== MODE_VEHICLE || !x.vehicleId) return [];
    return ((S.ref && S.ref.fixedEquipmentByVehicle) || {})[String(x.vehicleId)] || [];
  }

  /* A webes lezárás visszavételi naplójának megfelelő tételek:
   * kiegészítő eszközök + a fix felszerelés eltérései (vagy egy összesítő sor). */
  function buildReturns(s) {
    var items = [];

    (s.equipment || []).forEach(function (e) {
      var r = (s.returns || {})[e.inventoryId] || {};
      var issued = Number(e.quantity || 1);
      var qty = (r.qty === undefined || r.qty === "") ? issued : Number(r.qty);
      items.push({
        inventoryId: String(e.inventoryId || ""),
        equipmentName: String(e.equipmentName || ""),
        issuedQuantity: issued,
        returnedQuantity: qty,
        condition: r.condition || "Rendben",
        note: String(r.note || "").trim()
      });
    });

    var fixed = fixedItemsFor(s);
    if (fixed.length && s.data.fixedChecked) {
      var withIssue = fixed.filter(function (f) {
        return s.issues && s.issues[f.inventoryId] && s.issues[f.inventoryId].issueType;
      });
      if (withIssue.length) {
        withIssue.forEach(function (f) {
          var is = s.issues[f.inventoryId];
          var missing = is.issueType === "Hiányzik";
          var issued = Math.max(1, Number(f.quantity || 1));
          items.push({
            inventoryId: String(f.inventoryId),
            equipmentName: String(f.equipmentName || is.equipmentName || ""),
            issuedQuantity: issued,
            returnedQuantity: missing ? 0 : issued,
            condition: missing ? "Hiányzik" : "Hibás",
            note: String(is.note || "").trim() || (missing
              ? "A fix szolgálati eszköz a visszavételkor hiányzott."
              : "A fix szolgálati eszköz a visszavételkor sérült vagy hibás volt.")
          });
        });
      } else {
        items.push({
          inventoryId: "FIX-ALAPFELSZERELÉS",
          equipmentName: "Fix szolgálati alapfelszerelés – összesítő ellenőrzés",
          issuedQuantity: fixed.length,
          returnedQuantity: fixed.length,
          condition: "Rendben",
          note: "A szolgálatvezető ellenőrizte: minden fix szolgálati eszköz hiánytalanul megvan és működőképes."
        });
      }
    }
    return items;
  }

  function buildPayload(s) {
    var x = s.data;
    var isVeh = x.serviceMode === MODE_VEHICLE;
    var isPriv = x.serviceMode === MODE_PRIVATE;
    var kmUsed = isVeh;

    var orgs = Object.keys(s.orgs || {}).map(function (id) {
      var o = s.orgs[id];
      var meta = ((S.ref && S.ref.supportOrganizations) || []).filter(function (r) {
        return String(r.id) === String(id);
      })[0] || {};
      return {
        organizationId: id,
        organizationName: meta.name || "",
        count: o.count || "",
        contact: meta.president || o.contact || ""
      };
    });

    // Eltérés csak a jármű fix eszközeihez rögzíthető (a webes felülettel azonos).
    var fixedIds = {};
    fixedItemsFor(s).forEach(function (f) { fixedIds[f.inventoryId] = true; });

    var issues = Object.keys(s.issues || {}).filter(function (inv) {
      return fixedIds[inv] && s.issues[inv] && s.issues[inv].issueType;
    }).map(function (inv) {
      return {
        inventoryId: inv,
        equipmentName: s.issues[inv].equipmentName || "",
        issueType: s.issues[inv].issueType,
        note: s.issues[inv].note || ""
      };
    });

    return {
      clientId: s.clientId,
      createdAtClient: s.createdAtClient,
      revision: s.revision || 1,
      close: s.closeRequested
        ? { requested: true, closedAtClient: s.closedAtClient || nowIso(), returns: buildReturns(s) }
        : undefined,
      service: {
        date: x.date, city: x.city, tik: x.tik, startTime: x.startTime, endTime: x.endTime,
        serviceType: x.serviceType, serviceMode: x.serviceMode,
        vehicleId: isVeh ? x.vehicleId : "",
        privatePlate: isPriv ? x.privatePlate : "",
        startKm: kmUsed ? x.startKm : "",
        endKm: kmUsed ? x.endKm : "",
        leaderId: x.leaderId,
        eventName: x.eventName,
        extraordinary: x.extraordinary,
        extraordinaryNote: x.extraordinary === "Igen" ? (x.extraordinaryNote || "").trim() : "",
        note: x.note,
        equipmentChecked: x.equipmentChecked ? "Igen" : "",
        student: (s.students || []).join("; "),
        serviceMembers: (s.members || []).map(function (m) { return { tagId: m.tagId, role: "POLGAROR" }; }),
        supportOrganizations: orgs
      },
      equipment: (s.equipment || []).map(function (e) {
        return {
          inventoryId: e.inventoryId, equipmentName: e.equipmentName,
          type: "KIEGÉSZÍTŐ", quantity: Number(e.quantity) || 1, note: e.note || ""
        };
      }),
      issues: issues
    };
  }

  function validateDraft(s) {
    var x = s.data, errs = [];
    if (!x.date) errs.push("A dátum kötelező.");
    if (!x.city) errs.push("A település kötelező.");
    if (!x.startTime) errs.push("A szolgálat kezdete kötelező.");
    if (!x.leaderId) errs.push("A szolgálatvezető kiválasztása kötelező.");
    if (x.serviceMode === MODE_VEHICLE) {
      if (!x.vehicleId) errs.push("Egyesületi járműhöz ki kell választani a járművet.");
      if (x.startKm === "" || x.startKm == null) errs.push("Az induló kilométeróra állása kötelező.");
      if (x.endKm !== "" && Number(x.endKm) < Number(x.startKm)) {
        errs.push("Az érkező km nem lehet kisebb az indulónál.");
      }
    }
    if (x.serviceMode === MODE_PRIVATE && !String(x.privatePlate || "").trim()) {
      errs.push("Saját járműnél add meg a rendszámot.");
    }
    if (x.extraordinary === "Igen" && !String(x.extraordinaryNote || "").trim()) {
      errs.push("Rendkívüli esemény esetén add meg a leírást.");
    }
    return errs;
  }

  // Már szinkronizált (szerveren létező) szolgálat módosítása legalább 2. revízió,
  // így a szerver az első verzióban feltöltött sorokat sem tekinti duplikátumnak.
  function nextRevision(d) {
    return Math.max((d.revision || 0) + 1, d.serverId ? 2 : 1);
  }

  function validateClose(s) {
    var errs = validateDraft(s), x = s.data;
    if (!x.endTime) errs.push("A lezáráshoz meg kell adni a szolgálat végét.");
    if (x.serviceMode === MODE_VEHICLE) {
      if (x.endKm === "" || x.endKm == null) errs.push("A lezáráshoz meg kell adni az érkező kilométeróra állását.");
      if (fixedItemsFor(s).length && !x.fixedChecked) {
        errs.push("Lezárás előtt jelöld be a fix szolgálati eszközök ellenőrzését.");
      }
    }
    (s.equipment || []).forEach(function (e) {
      var r = (s.returns || {})[e.inventoryId] || {};
      var issued = Number(e.quantity || 1);
      var q = (r.qty === undefined || r.qty === "") ? issued : Number(r.qty);
      var label = e.equipmentName || e.inventoryId;
      if (!Number.isInteger(q) || q < 0 || q > issued) errs.push("Ellenőrizd a visszahozott darabszámot: " + label);
      var c = r.condition || "Rendben";
      if ((c === "Hibás" || c === "Hiányzik") && !String(r.note || "").trim()) {
        errs.push("Hiány vagy hiba esetén adj meg megjegyzést: " + label);
      }
    });
    return errs;
  }

  function persistDraft() {
    var d = S.draft;
    if (!d) return Promise.resolve();
    d.updatedAtClient = nowIso();
    d.persisted = true;
    var i = S.services.findIndex(function (s) { return s.clientId === d.clientId; });
    if (i >= 0) S.services[i] = d; else S.services.push(d);
    return svcPut(clone(d));
  }

  function scheduleSave() {
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(function () { persistDraft(); }, 500);
  }

  /* ---------------------------------------------------------- nézetek */

  function render() {
    renderNet();
    var app = $("#app");
    if (S.view === "form") renderForm(app); else renderHome(app);
  }

  function renderNet() {
    var b = $("#netBadge");
    if (!b) return;
    var on = navigator.onLine;
    b.textContent = on ? "online" : "offline";
    b.className = "badge " + (on ? "on" : "off");
    var org = (S.ref && S.ref.organizationName) || "SMP Szolgálat";
    $("#orgName").textContent = org;
  }

  function sortedServices() {
    return S.services.slice().sort(function (a, b) {
      return String(b.data.date + (b.data.startTime || "")).localeCompare(String(a.data.date + (a.data.startTime || "")));
    });
  }

  function leaderName(id) {
    var l = ((S.ref && S.ref.leaders) || []).filter(function (x) { return String(x.id) === String(id); })[0];
    return l ? l.name : "";
  }

  function renderHome(app) {
    var pending = S.services.filter(function (s) { return s.status === "queued" || s.status === "error"; }).length;
    var refInfo = S.ref ? "Törzsadatok: " + fmtDateTime(S.ref.fetchedAt) : "Még nincsenek törzsadatok letöltve.";
    var closePending = S.services.some(function (s) { return s.closeRequested && (s.status === "queued" || s.status === "error"); });
    var closeHint = closePending
      ? '<div class="hint">🔒 Lezárásra váró szolgálat van: ezt a szolgálatvezető igazolványszámával belépve kell szinkronizálni.</div>' : "";
    var cfgWarn = (!CFG.API_URL || /IDE_KERUL/.test(CFG.API_URL))
      ? '<div class="errbox">Az API_URL még nincs beállítva a config.js fájlban.</div>' : "";

    var list = sortedServices().map(function (s) {
      var x = s.data;
      var who = leaderName(x.leaderId);
      return '<div class="item"><div class="item-main"><div>' +
        "<strong>" + esc(x.date || "–") + " " + esc(x.startTime || "") + "</strong> · " + esc(x.city || "–") +
        '<div class="muted">' + esc(x.serviceType) + " · " + esc(x.serviceMode) +
        (who ? " · " + esc(who) : "") + "</div>" +
        (s.serverId ? '<div class="muted">Azonosító: ' + esc(s.serverId) + "</div>" : "") +
        (s.error ? '<div class="err">' + esc(s.error) + "</div>" : "") +
        '</div>' +
        '<span class="chip ' + esc(s.status) + '">' + esc(STATUS_LABEL[s.status] || s.status) + "</span></div>" +
        '<div class="row" style="margin-top:10px">' +
        '<button class="btn small" data-act="open" data-id="' + esc(s.clientId) + '">' +
        (s.status === "closed" ? "Megnyitás" : (s.status === "synced" ? "Szerkesztés / lezárás" : "Szerkesztés")) + "</button>" +
        '<button class="btn small danger" data-act="del" data-id="' + esc(s.clientId) + '">Törlés</button>' +
        "</div></div>";
    }).join("");

    var links = extraLinks();
    var linksHtml = links.length
      ? '<div class="panel"><h2>További oldalak</h2>' + links.map(function (l) {
          return '<a class="btn block" style="margin-top:8px" href="' + esc(l.u) + '" target="_blank" rel="noopener">' + esc(l.t) + "</a>";
        }).join("") + '<div class="hint">Ezekhez internetkapcsolat kell.</div></div>'
      : "";

    var memberBanner = (S.token && S.profile && S.profile.name)
      ? '<div class="member">Azonosított tag: ' + esc(S.profile.name) + "</div>" : "";

    app.innerHTML = cfgWarn + memberBanner +
      '<div class="panel">' +
      '<button class="btn primary block" style="margin-top:0" data-act="new">➕ Új szolgálat</button>' +
      '<button class="btn primary block" data-act="sync"' + (S.busy ? " disabled" : "") + ">" +
      (S.busy ? "⏳ Szinkronizálás…" : "🔄 Szinkronizálás" + (pending ? " (" + pending + ")" : "")) + "</button>" +
      closeHint +
      '<div class="hint">' + esc(refInfo) + "</div>" +
      '<div class="row" style="margin-top:12px">' +
      '<button class="btn small" data-act="refresh">Törzsadatok frissítése</button>' +
      '<button class="btn small" data-act="export">Mentés fájlba</button>' +
      (S.token ? '<button class="btn small" data-act="logout">Kilépés</button>' : "") +
      "</div></div>" +
      '<div class="panel"><h2>Szolgálatok ezen az eszközön</h2>' +
      (list || '<div class="muted">Még nincs rögzített szolgálat.</div>') + "</div>" +
      linksHtml +
      '<div class="hint">A szinkronizált szolgálatok a webes SMP-DNYR-ben „Tervezet” állapotban jelennek meg, ' +
      "a lezártak pedig lezárva. A hitelesítést a webes felületen kell elvégezni.</div>";
  }

  /* További oldalak: a webes rendszer oldalai ugyanazon az /exec címen érhetők el.
   * A config.js-ben a LINKS tömbbel bővíthető (pl. a WordPress honlap címével). */
  function extraLinks() {
    var base = String(CFG.API_URL || "");
    var list = [];
    if (base && !/IDE_KERUL/.test(base)) {
      list.push({ t: "SMP-DNYR – teljes webes felület", u: base });
      list.push({ t: "Szolgálatkérés", u: base + "?page=service-request" });
      list.push({ t: "Rendezvény-szolgálatkérés", u: base + "?page=event-service-request" });
    }
    (Array.isArray(CFG.LINKS) ? CFG.LINKS : []).forEach(function (l) {
      if (l && l.u && l.t) list.push({ t: String(l.t), u: String(l.u) });
    });
    return list;
  }

  function fld(label, inner) { return '<label class="fld"><span>' + label + "</span>" + inner + "</label>"; }

  function inp(path, type, val, extra) {
    return '<input data-f="' + path + '" type="' + type + '" value="' + esc(val) + '" ' + (extra || "") + ">";
  }

  function sel(path, options, val, opts) {
    opts = opts || {};
    var html = '<select data-f="' + path + '"' + (opts.rerender ? ' data-rerender="1"' : "") + ">";
    if (opts.blank !== undefined) html += '<option value="">' + esc(opts.blank) + "</option>";
    options.forEach(function (o) {
      var v = typeof o === "object" ? o.v : o, t = typeof o === "object" ? o.t : o;
      html += '<option value="' + esc(v) + '"' + (String(v) === String(val) ? " selected" : "") + ">" + esc(t) + "</option>";
    });
    return html + "</select>";
  }

  function renderForm(app) {
    var d = S.draft, x = d.data, ref = S.ref || {};
    var locked = d.status === "closed";
    d.returns = d.returns || {};
    var isVeh = x.serviceMode === MODE_VEHICLE, isPriv = x.serviceMode === MODE_PRIVATE;

    var leaders = (ref.leaders || []).slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name), "hu"); });
    var vehicles = (ref.vehicles || []).filter(function (v) { return isActiveFlag(v.active); });
    var events = (ref.events || []).map(function (e) { return typeof e === "object" ? (e.name || e.eventName || "") : e; })
      .filter(Boolean);

    var taken = {};
    d.members.forEach(function (m) { taken[m.tagId] = true; });
    var memberChoices = leaders.filter(function (l) { return !taken[l.id]; })
      .map(function (l) { return { v: l.id, t: l.name }; });

    var membersHtml = d.members.map(function (m, i) {
      return '<span class="tag">' + esc(m.name) + '<button type="button" data-act="rmMember" data-i="' + i + '">×</button></span>';
    }).join("");

    var studentsHtml = d.students.map(function (n, i) {
      return '<span class="tag">' + esc(n) + '<button type="button" data-act="rmStudent" data-i="' + i + '">×</button></span>';
    }).join("");

    var orgsHtml = (ref.supportOrganizations || []).map(function (o) {
      var on = !!d.orgs[o.id];
      return '<div class="orgrow"><label class="lbl"><input type="checkbox" data-act="toggleOrg" data-id="' + esc(o.id) + '"' +
        (on ? " checked" : "") + ">" + esc(o.name) + "</label>" +
        (on ? '<div class="grid" style="margin-top:6px">' +
          fld("Létszám", '<input type="number" min="0" data-org-count="' + esc(o.id) + '" value="' + esc(d.orgs[o.id].count || "") + '">') +
          fld("Kapcsolattartó", '<input type="text" readonly value="' + esc(o.president || "") + '">') + "</div>" : "") + "</div>";
    }).join("") || '<p class="muted">Nincs kisegítő szervezet.</p>';

    // eszközök
    var fixed = isVeh && x.vehicleId ? ((ref.fixedEquipmentByVehicle || {})[String(x.vehicleId)] || []) : [];
    function equipRow(e) {
      var is = d.issues[e.inventoryId] || {};
      return '<div class="orgrow"><div class="row" style="justify-content:space-between">' +
        "<span>" + esc(e.inventoryId) + " – " + esc(e.equipmentName) +
        (e.quantity && Number(e.quantity) > 1 ? " (" + esc(e.quantity) + " db)" : "") + "</span>" +
        '<select data-issue="' + esc(e.inventoryId) + '" data-name="' + esc(e.equipmentName) + '" style="width:auto">' +
        '<option value="">Rendben</option>' +
        '<option value="Hiányzik"' + (is.issueType === "Hiányzik" ? " selected" : "") + ">Hiányzik</option>" +
        '<option value="Sérült"' + (is.issueType === "Sérült" ? " selected" : "") + ">Sérült</option></select></div>" +
        (is.issueType ? '<input type="text" placeholder="Megjegyzés az eltéréshez" data-issue-note="' + esc(e.inventoryId) +
          '" value="' + esc(is.note || "") + '" style="margin-top:6px">' : "") + "</div>";
    }
    var fixedHtml = fixed.length ? fixed.map(equipRow).join("")
      : '<p class="muted">' + (isVeh ? (x.vehicleId ? "Ehhez a járműhöz nincs fix eszköz rögzítve." : "Válaszd ki a járművet.") :
        "Fix eszközök csak egyesületi járműnél vannak.") + "</p>";

    var addedHtml = d.equipment.map(function (e, i) {
      return '<div class="orgrow"><div class="row" style="justify-content:space-between">' +
        "<span>" + esc(e.inventoryId) + " – " + esc(e.equipmentName) + " (" + esc(e.quantity) + " db)</span>" +
        '<button type="button" class="btn small danger" data-act="rmEq" data-i="' + i + '">Eltávolítás</button></div></div>';
    }).join("") || '<p class="muted">Nincs kiegészítő eszköz.</p>';

    // Lezárás kártya
    var returnsHtml = d.equipment.map(function (e) {
      var r = d.returns[e.inventoryId] || {};
      var issued = Number(e.quantity || 1);
      var qty = (r.qty === undefined || r.qty === "") ? issued : r.qty;
      var cond = r.condition || "Rendben";
      function opt(v, t) { return '<option value="' + v + '"' + (cond === v ? " selected" : "") + ">" + t + "</option>"; }
      return '<div class="orgrow"><strong>' + esc(e.inventoryId) + " – " + esc(e.equipmentName) + "</strong>" +
        '<div class="grid" style="margin-top:6px">' +
        fld("Visszahozott darab (kiadva: " + issued + ")",
          '<input type="number" min="0" max="' + issued + '" step="1" data-ret="' + esc(e.inventoryId) + '" data-retf="qty" value="' + esc(qty) + '">') +
        fld("Állapot", '<select data-ret="' + esc(e.inventoryId) + '" data-retf="condition">' +
          opt("Rendben", "Rendben") + opt("Hibás", "Hibás / sérült") + opt("Hiányzik", "Hiányzik") + "</select>") +
        '</div><input type="text" placeholder="Hiba vagy hiány rövid leírása" data-ret="' + esc(e.inventoryId) +
        '" data-retf="note" value="' + esc(r.note || "") + '"></div>';
    }).join("");

    var closeHtml = '<div class="panel"><h2>Lezárás</h2>' +
      '<p class="muted">A lezáráshoz add meg a szolgálat végét' + (isVeh ? " és az érkező km-et" : "") +
      ", majd rögzítsd az eszközök visszavételét. A tényleges lezárás a szinkronizáláskor történik, " +
      "és csak a kijelölt szolgálatvezető belépésével sikerülhet.</p>" +
      (fixed.length ? '<label class="lbl" style="margin:8px 0"><input type="checkbox" data-f="data.fixedChecked"' +
        (x.fixedChecked ? " checked" : "") + ">A fix szolgálati eszközök visszavételét ellenőriztem</label>" : "") +
      (returnsHtml ? "<h3>Kiegészítő eszközök visszavétele</h3>" + returnsHtml : "") + "</div>";

    var eqOptions = (ref.availableEquipment || []).map(function (e) {
      return '<option value="' + esc(e.inventoryId + " – " + e.equipmentName) + '"></option>';
    }).join("");

    var errBox = d.error ? '<div class="errbox">' + esc(d.error) + "</div>" : "";
    var noRef = S.ref ? "" : '<div class="errbox">Nincsenek törzsadatok. Online állapotban frissítsd őket a főoldalon.</div>';

    app.innerHTML = errBox + noRef +
      '<fieldset' + (locked ? " disabled" : "") + ">" +
      '<div class="panel"><h2>Alapadatok</h2><div class="grid">' +
      fld("Dátum *", inp("data.date", "date", x.date)) +
      fld("Település *", inp("data.city", "text", x.city)) +
      fld("Szolgálat kezdete *", inp("data.startTime", "time", x.startTime)) +
      fld("TIK bejelentkezés", inp("data.tik", "time", x.tik)) +
      fld("Szolgálat vége", inp("data.endTime", "time", x.endTime)) +
      fld("Szolgálatvezető *", sel("data.leaderId", leaders.map(function (l) { return { v: l.id, t: l.name }; }), x.leaderId, { blank: "– válassz –" })) +
      fld("Szolgálat fajtája", sel("data.serviceType", SERVICE_TYPES, x.serviceType)) +
      fld("Szolgálat módja *", sel("data.serviceMode", SERVICE_MODES, x.serviceMode, { rerender: true })) +
      "</div>" +
      (isVeh ? '<div class="grid">' +
        fld("Jármű *", sel("data.vehicleId", vehicles.map(function (v) { return { v: v.id, t: (v.registration || "") + " – " + (v.name || "") }; }),
          x.vehicleId, { blank: "– válassz –", rerender: true })) +
        fld("Induló km *", inp("data.startKm", "number", x.startKm, 'inputmode="numeric" min="0"')) +
        fld("Érkező km", inp("data.endKm", "number", x.endKm, 'inputmode="numeric" min="0"')) + "</div>" : "") +
      (isPriv ? fld("Saját jármű rendszáma *", inp("data.privatePlate", "text", x.privatePlate, 'autocapitalize="characters"')) : "") +
      "</div>" +

      '<div class="panel"><h2>Szolgálatot teljesítők</h2>' + (membersHtml || '<p class="muted">Még nincs hozzáadva tag.</p>') +
      '<div class="row"><select id="memberPick" style="flex:1"><option value="">– tag kiválasztása –</option>' +
      memberChoices.map(function (o) { return '<option value="' + esc(o.v) + '">' + esc(o.t) + "</option>"; }).join("") +
      '</select><button type="button" class="btn" data-act="addMember">Hozzáad</button></div>' +
      '<h3 style="margin-top:14px">Közösségi szolgálatosok</h3>' + studentsHtml +
      '<div class="row"><input id="studentPick" type="text" placeholder="Név" style="flex:1">' +
      '<button type="button" class="btn" data-act="addStudent">Hozzáad</button></div></div>' +

      '<div class="panel"><h2>Kisegítő szervezetek</h2>' + orgsHtml + "</div>" +

      '<div class="panel"><h2>Rendezvény, rendkívüli esemény</h2>' +
      fld("Rendezvény", sel("data.eventName", events, x.eventName, { blank: "– nincs –" })) +
      fld("Rendkívüli esemény", sel("data.extraordinary", ["Nem", "Igen"], x.extraordinary, { rerender: true })) +
      (x.extraordinary === "Igen" ? fld("Rendkívüli esemény leírása", '<textarea data-f="data.extraordinaryNote">' + esc(x.extraordinaryNote) + "</textarea>") : "") +
      fld("Megjegyzés", '<textarea data-f="data.note">' + esc(x.note) + "</textarea>") + "</div>" +

      '<div class="panel"><h2>Eszközök</h2>' +
      '<label class="lbl" style="margin-bottom:8px"><input type="checkbox" data-f="data.equipmentChecked"' + (x.equipmentChecked ? " checked" : "") +
      ">Az alapfelszerelést ellenőriztem</label>" +
      "<h3>Fix szolgálati eszközök</h3>" + fixedHtml +
      '<h3 style="margin-top:14px">Kiegészítő eszközök</h3>' + addedHtml +
      '<div class="row" style="margin-top:8px"><input id="eqPick" list="eqList" placeholder="Eszköz keresése…" style="flex:2">' +
      '<datalist id="eqList">' + eqOptions + "</datalist>" +
      '<input id="eqQty" type="number" min="1" value="1" style="flex:0 0 80px">' +
      '<button type="button" class="btn" data-act="addEq">Hozzáad</button></div></div>' +
      (locked ? "" : closeHtml) +
      "</fieldset>" +

      '<div class="bar"><div class="bar-in"><button class="btn" data-act="back">← Vissza</button>' +
      (locked ? "" : '<button class="btn" data-act="saveDraft">Piszkozat</button>' +
        '<button class="btn" data-act="saveQueue">Küldésre kész</button>' +
        '<button class="btn primary" data-act="saveClose">🔒 Lezárás</button>') + "</div></div>";
  }

  /* ---------------------------------------------------------- mezőkezelés */

  function setField(path, el) {
    var key = path.split(".")[1];
    var val = el.type === "checkbox" ? el.checked : el.value;
    S.draft.data[key] = val;

    if (key === "startTime") {
      var tik = $('[data-f="data.tik"]');
      if (tik && (S.draft.data.tik === "" || S.draft.data.tik === S.draft.lastStart)) {
        S.draft.data.tik = val; tik.value = val;
      }
      S.draft.lastStart = val;
    }
    markEdited();
  }

  function markEdited() {
    var d = S.draft;
    if (d.status === "queued" || d.status === "error" || d.status === "synced") d.status = "draft";
    d.closeRequested = false;
    scheduleSave();
  }

  function onVehicleChanged() {
    var d = S.draft, x = d.data;
    if (x.serviceMode !== MODE_VEHICLE || !x.vehicleId) return;
    var last = ((S.ref && S.ref.lastEndKm) || {})[String(x.vehicleId)];
    if (last !== "" && last != null && (x.startKm === "" || String(x.startKm) === String(d.autoKm))) {
      x.startKm = last; d.autoKm = last;
    }
  }

  function addNamed(list, val) { if (val && list.indexOf(val) < 0) list.push(val); }

  /* ---------------------------------------------------------- műveletek */

  function openService(id) {
    var s = S.services.filter(function (v) { return v.clientId === id; })[0];
    if (!s) return;
    S.draft = clone(s);
    S.draft.returns = S.draft.returns || {};
    S.draft.revision = S.draft.revision || 0;
    if (S.draft.data.fixedChecked === undefined) S.draft.data.fixedChecked = false;
    S.view = "form";
    render(); window.scrollTo(0, 0);
  }

  function actions(act, el) {
    var d = S.draft;
    switch (act) {
      case "new":
        if (!S.ref) { toast("Először online töltsd le a törzsadatokat.", true); return; }
        S.draft = newDraft(); S.view = "form"; render(); window.scrollTo(0, 0); break;
      case "open": openService(el.dataset.id); break;
      case "del":
        if (confirm("Biztosan törlöd ezt a szolgálatot az eszközről?\n(A szerveren már szinkronizált adat nem törlődik.)")) {
          S.services = S.services.filter(function (s) { return s.clientId !== el.dataset.id; });
          svcDel(el.dataset.id).then(render);
        }
        break;
      case "sync": syncAll(); break;
      case "refresh": refreshRef(false).then(render); break;
      case "export": exportBackup(); break;
      case "logout": dropSession(); render(); toast("Kiléptél."); break;
      case "back":
        clearTimeout(S.saveTimer);
        (d && d.persisted ? persistDraft() : Promise.resolve()).then(function () { S.view = "home"; S.draft = null; render(); });
        break;
      case "addMember":
        var pick = $("#memberPick");
        if (pick && pick.value) {
          var l = S.ref.leaders.filter(function (v) { return String(v.id) === pick.value; })[0];
          if (l) { d.members.push({ tagId: l.id, name: l.name }); markEdited(); render(); }
        }
        break;
      case "rmMember": d.members.splice(Number(el.dataset.i), 1); markEdited(); render(); break;
      case "addStudent":
        var sp = $("#studentPick");
        if (sp && sp.value.trim()) { addNamed(d.students, sp.value.trim()); markEdited(); render(); }
        break;
      case "rmStudent": d.students.splice(Number(el.dataset.i), 1); markEdited(); render(); break;
      case "toggleOrg":
        if (el.checked) d.orgs[el.dataset.id] = { count: "" }; else delete d.orgs[el.dataset.id];
        markEdited(); render(); break;
      case "addEq":
        var raw = ($("#eqPick").value || "").trim();
        var qty = Number($("#eqQty").value) || 1;
        var item = ((S.ref && S.ref.availableEquipment) || []).filter(function (e) {
          return (e.inventoryId + " – " + e.equipmentName) === raw || String(e.inventoryId) === raw;
        })[0];
        if (!item) { toast("Válassz eszközt a listából.", true); return; }
        if (d.equipment.some(function (e) { return e.inventoryId === item.inventoryId; })) { toast("Ez az eszköz már hozzá van adva.", true); return; }
        d.equipment.push({ inventoryId: item.inventoryId, equipmentName: item.equipmentName, quantity: qty });
        markEdited(); render(); break;
      case "rmEq":
        var removed = d.equipment.splice(Number(el.dataset.i), 1)[0];
        if (removed) delete d.issues[removed.inventoryId];
        markEdited(); render(); break;
      case "saveDraft":
        d.status = "draft"; d.error = ""; d.closeRequested = false;
        persistDraft().then(function () { toast("Piszkozat mentve."); S.view = "home"; S.draft = null; render(); });
        break;
      case "saveQueue":
        var errs = validateDraft(d);
        if (errs.length) { toast(errs[0], true); alert("Hiányzó vagy hibás adatok:\n\n• " + errs.join("\n• ")); return; }
        d.status = "queued"; d.error = ""; d.closeRequested = false;
        d.revision = nextRevision(d);
        persistDraft().then(function () {
          toast("Elmentve – szinkronizáláskor feltöltődik.");
          S.view = "home"; S.draft = null; render();
          if (navigator.onLine && S.token) syncAll();
        });
        break;
      case "saveClose":
        var cerrs = validateClose(d);
        if (cerrs.length) { toast(cerrs[0], true); alert("A lezáráshoz hiányzó vagy hibás adatok:\n\n• " + cerrs.join("\n• ")); return; }
        if (!confirm("Lezárod a szolgálatot?\n\nA tényleges lezárás a szinkronizáláskor történik (ekkor megy ki az elnöki értesítés is). Lezárás után a szolgálat nem módosítható.")) return;
        d.status = "queued"; d.error = ""; d.closeRequested = true; d.closedAtClient = nowIso();
        d.revision = nextRevision(d);
        persistDraft().then(function () {
          toast("Lezárásra előkészítve – szinkronizáláskor zárul.");
          S.view = "home"; S.draft = null; render();
          if (navigator.onLine && S.token) syncAll();
        });
        break;
    }
  }

  /* ---------------------------------------------------------- szinkron */

  function syncAll() {
    if (S.busy) return Promise.resolve();
    var queue = S.services.filter(function (s) { return s.status === "queued" || s.status === "error"; });
    if (!queue.length) { toast("Nincs küldésre váró szolgálat."); return Promise.resolve(); }
    if (!navigator.onLine) { toast("Nincs internetkapcsolat – később próbáld újra.", true); return Promise.resolve(); }

    S.busy = true; render();
    var ok = 0, failed = 0, stop = false;

    function next(i) {
      if (i >= queue.length || stop) return Promise.resolve();
      var s = queue[i];
      return ensureLogin().then(function (loggedIn) {
        if (!loggedIn) { stop = true; return; }
        return api("sync", { token: S.token, items: [buildPayload(s)] }).then(function (data) {
          var r = (data.results || [])[0] || {};
          if (r.serviceId) s.serverId = r.serviceId;
          if (r.ok) {
            s.status = r.closed ? "closed" : "synced"; s.error = ""; s.syncedAt = nowIso();
            s.closeRequested = false; ok++;
          } else { s.status = "error"; s.error = r.error || "Ismeretlen hiba."; failed++; }
          return svcPut(clone(s));
        }, function (e) {
          if (e.session) { dropSession(); return next(i); }   // újra belépést kér, majd folytatja
          if (e.network) { stop = true; toast(e.message, true); return; }
          s.status = "error"; s.error = e.message; failed++;
          return svcPut(clone(s));
        });
      }).then(function () { return stop ? undefined : next(i + 1); });
    }

    return next(0).then(function () {
      S.busy = false; render();
      if (ok) toast(ok + " szolgálat feltöltve" + (failed ? ", " + failed + " hibás." : "."), failed > 0);
      else if (failed) toast(failed + " szolgálat feltöltése nem sikerült.", true);
      if (ok) refreshRef(true).then(render);
    }, function (e) { S.busy = false; render(); toast(e.message, true); });
  }

  function exportBackup() {
    var blob = new Blob([JSON.stringify({ exportedAt: nowIso(), services: S.services }, null, 2)], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "smp-szolgalatok-" + todayStr() + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ---------------------------------------------------------- indítás */

  function bindEvents() {
    document.addEventListener("click", function (ev) {
      var el = ev.target.closest("[data-act]");
      if (!el || el.tagName === "INPUT") return;
      ev.preventDefault();
      actions(el.dataset.act, el);
    });

    document.addEventListener("input", function (ev) {
      var el = ev.target, d = S.draft;
      if (!d) return;
      if (el.dataset.f) setField(el.dataset.f, el);
      else if (el.dataset.orgCount) { d.orgs[el.dataset.orgCount].count = el.value; markEdited(); }
      else if (el.dataset.issueNote) { d.issues[el.dataset.issueNote].note = el.value; markEdited(); }
      else if (el.dataset.ret) {
        var rid = el.dataset.ret;
        d.returns = d.returns || {};
        d.returns[rid] = d.returns[rid] || {};
        d.returns[rid][el.dataset.retf] = el.value;
        markEdited();
      }
    });

    document.addEventListener("change", function (ev) {
      var el = ev.target, d = S.draft;
      if (el.dataset.act === "toggleOrg") { actions("toggleOrg", el); return; }
      if (!d) return;
      if (el.dataset.f) {
        setField(el.dataset.f, el);
        if (el.dataset.f === "data.vehicleId") onVehicleChanged();
        if (el.dataset.f === "data.serviceMode" && el.value !== MODE_VEHICLE) { d.data.vehicleId = ""; }
        if (el.dataset.rerender) render();
      } else if (el.dataset.issue) {
        var inv = el.dataset.issue;
        if (el.value) d.issues[inv] = { issueType: el.value, note: (d.issues[inv] || {}).note || "", equipmentName: el.dataset.name || "" };
        else delete d.issues[inv];
        markEdited(); render();
      }
    });

    window.addEventListener("online", function () { renderNet(); });
    window.addEventListener("offline", function () { renderNet(); });
  }

  function init() {
    S.token = sessionStorage.getItem("smpToken") || "";
    bindEvents();

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    }

    return Promise.all([metaGet("ref"), metaGet("profile"), svcAll()]).then(function (r) {
      S.ref = r[0] || null;
      S.profile = r[1] || null;
      S.services = r[2] || [];
      render();
    }).catch(function (e) {
      $("#app").innerHTML = '<div class="errbox">A helyi adattár nem érhető el: ' + esc(e && e.message) +
        "<br>Privát böngészési módban az offline tárolás nem működik.</div>";
    });
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { buildPayload: buildPayload, validateDraft: validateDraft, validateClose: validateClose, nextRevision: nextRevision, newDraft: newDraft, S: S };
  }
})();
