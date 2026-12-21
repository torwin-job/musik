const $ = (id) => document.getElementById(id);

const WEEKDAY_RU = {
  weekday_mon: "пн",
  weekday_tue: "вт",
  weekday_wed: "ср",
  weekday_thu: "чт",
  weekday_fri: "пт",
  weekday_sat: "сб",
  weekday_sun: "вс",
};

function closeEventId(trackId) {
  const id = Number(trackId) || 0;
  if (!closeEvent || closeEvent.trackId !== id) {
    closeEvent = { trackId: id, eventId: randomId() };
  }
  return closeEvent.eventId;
}

function randomId() {
  // crypto.randomUUID() exists only in a secure context: over http on a LAN
  // address — the setup docs/DEPLOY.md recommends for phones — it is undefined,
  // and every event threw a TypeError. getRandomValues works there, so the
  // fallback keeps the randomness and only formats the UUID by hand.
  if (globalThis.crypto?.randomUUID) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function clientId() {
  let id = localStorage.getItem("musik_client_id");
  if (!id) {
    id = randomId();
    localStorage.setItem("musik_client_id", id);
  }
  return id;
}

function deviceId() {
  return navigator.userAgentData?.platform || navigator.platform || "web";
}

// Stable per-browser id for MCP/remote control. Unlike syncTabId (one per page
// load), this survives reloads and identifies the device in /api/devices.
function persistentDeviceId() {
  let id = localStorage.getItem("musik_device_id");
  if (!id) {
    id = "web-" + randomId();
    localStorage.setItem("musik_device_id", id);
  }
  return id;
}

function browserDeviceName() {
  const platform = navigator.userAgentData?.platform || navigator.platform || "Web";
  const ua = navigator.userAgent || "";
  let browser = "";
  if (ua.includes("YaBrowser")) browser = "Яндекс Браузер";
  else if (ua.includes("Edg/")) browser = "Edge";
  else if (ua.includes("Firefox/")) browser = "Firefox";
  else if (ua.includes("Chrome/")) browser = "Chrome";
  else if (ua.includes("Safari/")) browser = "Safari";
  const name = [browser, platform].filter(Boolean).join(" · ") || "Браузер";
  return name.slice(0, 100);
}

// localStorage, not sessionStorage: the session must survive closing the tab.
let sessionId = localStorage.getItem("musik_session") || null;
let current = null;
let playlist = [];
let currentQueue = [];
let queueKind = "queue"; // "queue" (radio) or "playlist" (fixed list)
let fixedMode = false;
// Mix and saved-playlist order for "play the next list". Not used by radio.
let mixShelf = [];
let listChain = null;
let listLoop = localStorage.getItem("musik-list-loop") === "1";
let trackLoop = localStorage.getItem("musik-track-loop") === "1";
let trackLoopReported = false;
let suppressRowClick = false;
let radioAnchor = null;
let lastProgressAt = 0;
let listenedAccum = 0;
let lastPos = 0;
let library = [];
let libTab = "tracks";
let libArtist = null; // artist page open inside the "artists" tab
let libSort = "artist";
let plAddTab = "tracks";
let plAddSort = "artist";
let libTimer = null;
let libCountText = "";
let seeking = false;
let playbackGen = 0;
let closeEvent = null; // one event_id for track_end/skip of the track now closing
let unplayableRun = 0; // tracks in a row that failed to play
let toastTimer = null;
let jobPollTimer = null;
let backgroundJobsTimer = null;
let uploadQueue = Promise.resolve();
let uploadQueueDepth = 0;
const knownJobStatuses = new Map();
let favoriteIds = new Set();
let favoriteArtists = new Set();
let favoriteAlbums = new Set(); // "artist\0album"
const trackRatings = new Map(); // track_id -> "like" | "dislike" (this browser)
let homeHydrated = false;
const wiredShelves = new WeakSet();
const shelfAnim = new WeakMap();

function albumKey(artist, album) {
  return `${artist || ""}\0${album || ""}`;
}

let authEnabled = false;
let authReady = false;
let multiUser = false;
let account = null;

function csrfHeaders() {
  const cookie = document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("musik_csrf="));
  return cookie ? { "X-CSRF-Token": decodeURIComponent(cookie.slice("musik_csrf=".length)) } : {};
}

function renderAccount(me) {
  multiUser = !!me.multi_user;
  account = me.authenticated ? me : null;
  const invitation = new URLSearchParams(location.search).get("invitation");
  $("login-username").hidden = !multiUser;
  $("login-username").required = multiUser;
  $("login-password").autocomplete = invitation ? "new-password" : "current-password";
  $("login-submit").textContent = multiUser && invitation ? "Создать аккаунт" : "Войти";
  $("oidc-login").hidden = !multiUser || !me.oidc;
  $("oidc-login").href = "/api/auth/oidc/default/start" + (invitation ? `?invitation=${encodeURIComponent(invitation)}` : "");
  $("login-tagline").textContent = !multiUser ? "Введи пароль, чтобы открыть библиотеку"
    : invitation ? "Придумай имя и пароль (от 8 символов)" : "Войди по имени и паролю";
  $("account-box").hidden = !account;
  if ($("mcp-box")) $("mcp-box").hidden = !(account || (!multiUser && me.ok));
  $("profile-switch-wrap").hidden = !account;
  const admin = !!account?.user?.roles?.includes("admin");
  $("invitation-box").hidden = !admin;
  $("settings-box").hidden = multiUser && !admin;
  $("oidc-link").hidden = !multiUser || !account || !me.oidc;
  $("password-form").hidden = !account?.local_account;
  document.querySelector('[data-view="upload"]').hidden = multiUser && !admin;
  if (!multiUser || admin) loadPluginTabs().catch(() => clearPluginTabs());
  else clearPluginTabs();
  if (admin) refreshAdminLists().catch((error) => toast(error.message));
  if (!account) return;
  refreshDeviceTokenProfiles();
  refreshDeviceTokens().catch((error) => toast(error.message));
  const identity = `${account.user.id}/${account.active_profile.id}`;
  if (sessionStorage.getItem("musik_identity") !== identity) {
    sessionStorage.removeItem("musik_session");
    sessionId = null;
    sessionStorage.setItem("musik_identity", identity);
  }
  document.querySelectorAll("[data-profile-switch]").forEach((select) => {
    select.replaceChildren();
    for (const profile of account.profiles) {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = profile.name;
      option.selected = profile.id === account.active_profile.id;
      select.append(option);
    }
  });
  $("account-display").textContent = account.user.display_name;
  $("profile-active-name").value = account.active_profile.name;
  $("profile-delete").disabled = account.profiles.length < 2;
}

function adminRow(label, detail) {
  const row = document.createElement("div");
  row.className = "admin-row";
  const title = document.createElement("strong");
  title.textContent = label;
  const subtitle = document.createElement("span");
  subtitle.textContent = detail;
  row.append(title, subtitle);
  return row;
}

function refreshDeviceTokenProfiles() {
  const select = $("device-token-profile");
  if (!select || !account) return;
  select.replaceChildren();
  for (const profile of account.profiles) {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.is_default ? `${profile.name} · основной` : profile.name;
    option.selected = profile.is_default;
    select.append(option);
  }
}

function deviceDate(value) {
  if (!value) return "ещё не использовался";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function showDeviceTokenSecret(secret, qr) {
  $("device-token-secret").value = secret;
  // The server renders the QR (musik://connect with this token) as SVG.
  $("device-token-qr").innerHTML = qr || "";
  $("device-token-qr").hidden = !qr;
  $("device-token-created").hidden = false;
  $("device-token-created").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function deviceTokenRow(token) {
  const row = adminRow(token.name || "Устройство", `Профиль: ${token.profile_name}\nСоздан: ${deviceDate(token.created_at)}\nПоследнее использование: ${deviceDate(token.last_used_at)}\nДействует до: ${deviceDate(token.expires_at)}${token.revoked_at ? `\nОтозван: ${deviceDate(token.revoked_at)}` : ""}`);
  row.classList.add("device-token-row");
  if (!token.revoked_at) {
    const replace = document.createElement("button");
    replace.className = "btn";
    replace.type = "button";
    replace.textContent = "Заменить";
    replace.onclick = async () => {
      if (!confirm(`Выпустить новый токен для «${token.name}»? Текущий перестанет работать.`)) return;
      replace.disabled = true;
      try {
        const result = await api(`/api/account/device-tokens/${encodeURIComponent(token.id)}/replace`, { method: "POST", body: "{}" });
        showDeviceTokenSecret(result.token, result.qr);
        await refreshDeviceTokens();
      } catch (error) { toast(error.message); }
      finally { replace.disabled = false; }
    };
    const revoke = document.createElement("button");
    revoke.className = "btn danger";
    revoke.type = "button";
    revoke.textContent = "Отозвать";
    revoke.onclick = async () => {
      if (!confirm(`Отозвать токен устройства «${token.name}»?`)) return;
      revoke.disabled = true;
      try {
        await api(`/api/account/device-tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
        await refreshDeviceTokens();
      } catch (error) { toast(error.message); }
      finally { revoke.disabled = false; }
    };
    row.append(replace, revoke);
  }
  return row;
}

async function refreshDeviceTokens() {
  if (!multiUser || !account) return;
  const data = await api("/api/account/device-tokens");
  const list = $("device-token-list");
  list.replaceChildren();
  for (const token of data.tokens || []) list.append(deviceTokenRow(token));
  if (!list.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "sub";
    empty.textContent = "Пока нет выданных токенов.";
    list.append(empty);
  }
}

let mcpEndpoint = "/mcp";
const MCP_SCOPE_LABELS = {
  read: "чтение",
  control: "управление плеером",
  edit: "плейлисты и избранное",
  plugins: "плагины: поиск, импорт и задания",
};

function mcpTokenRow(token) {
  const scopes = (token.scopes || []).map((s) => MCP_SCOPE_LABELS[s] || s).join(", ") || "—";
  const profile = token.profile_name && multiUser ? `\nПрофиль: ${token.profile_name}` : "";
  const row = adminRow(token.name || "MCP-токен", `Права: ${scopes}${profile}\nСоздан: ${deviceDate(token.created_at)}\nПоследнее использование: ${deviceDate(token.last_used_at)}\nДействует до: ${deviceDate(token.expires_at)}${token.revoked_at ? `\nОтозван: ${deviceDate(token.revoked_at)}` : ""}`);
  row.classList.add("device-token-row");
  if (!token.revoked_at) {
    const revoke = document.createElement("button");
    revoke.className = "btn danger";
    revoke.type = "button";
    revoke.textContent = "Отозвать";
    revoke.onclick = async () => {
      if (!confirm(`Отозвать MCP-токен «${token.name}»?`)) return;
      revoke.disabled = true;
      try {
        await api(`/api/mcp/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
        await refreshMCPTokens();
      } catch (error) {
        toast(error.message || String(error));
      } finally {
        revoke.disabled = false;
      }
    };
    row.append(revoke);
  }
  return row;
}

function showMCPTokenSecret(secret) {
  $("mcp-token-secret").value = secret;
  $("mcp-token-created").hidden = false;
  $("mcp-token-created").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function refreshMCPTokens() {
  const box = $("mcp-box");
  const list = $("mcp-token-list");
  if (!box || !list || !authReady) return;
  let data;
  try {
    data = await api("/api/mcp/tokens");
  } catch (_) {
    return;
  }
  box.hidden = false;
  mcpEndpoint = data.endpoint || "/mcp";
  const endpoint = $("mcp-endpoint");
  if (endpoint) endpoint.textContent = /^https?:\/\//.test(mcpEndpoint) ? mcpEndpoint : `${location.origin}${mcpEndpoint}`;
  list.replaceChildren();
  for (const token of data.tokens || []) list.append(mcpTokenRow(token));
  if (!list.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "sub";
    empty.textContent = "Пока нет MCP-токенов.";
    list.append(empty);
  }
}

async function refreshAdminLists() {
  if (!multiUser || !account?.user?.roles?.includes("admin")) return;
  const [users, invitations] = await Promise.all([
    api("/api/admin/users"),
    api("/api/admin/invitations"),
  ]);
  const userList = $("admin-users");
  userList.replaceChildren();
  for (const user of users) {
    const row = adminRow(user.display_name || "Пользователь", `${user.id} · профилей: ${user.profiles}`);
    const status = document.createElement("select");
    status.setAttribute("aria-label", `Статус ${user.display_name || user.id}`);
    for (const [value, label] of [["active", "Активен"], ["disabled", "Отключён"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      status.append(option);
    }
    status.value = user.status;
    const adminLabel = document.createElement("label");
    const admin = document.createElement("input");
    admin.type = "checkbox";
    admin.checked = user.admin;
    adminLabel.append(admin, document.createTextNode(" Администратор"));
    const save = document.createElement("button");
    save.className = "btn";
    save.type = "button";
    save.textContent = "Сохранить";
    save.onclick = async () => {
      try {
        await api(`/api/admin/users/${encodeURIComponent(user.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: status.value, admin: admin.checked }),
        });
        await ensureAuth();
        await refreshAdminLists();
        toast("Доступ обновлён");
      } catch (error) { toast(error.message); }
    };
    row.append(status, adminLabel, save);
    userList.append(row);
  }
  const inviteList = $("admin-invitations");
  inviteList.replaceChildren();
  for (const invitation of invitations) {
    const pending = !invitation.consumed_at && !invitation.revoked_at && Date.parse(invitation.expires_at) > Date.now();
    const state = invitation.consumed_at ? "Использовано" : invitation.revoked_at ? "Отозвано" : pending ? "Ожидает входа" : "Истекло";
    const row = adminRow(invitation.email || "Без привязки к email", `${state} · до ${new Date(invitation.expires_at).toLocaleString()}`);
    if (pending) {
      const revoke = document.createElement("button");
      revoke.className = "btn danger";
      revoke.type = "button";
      revoke.textContent = "Отозвать";
      revoke.onclick = async () => {
        try {
          await api(`/api/admin/invitations/${encodeURIComponent(invitation.id)}`, { method: "DELETE" });
          await refreshAdminLists();
        } catch (error) { toast(error.message); }
      };
      row.append(revoke);
    }
    inviteList.append(row);
  }
  if (!users.length) userList.textContent = "Пользователей пока нет";
  if (!invitations.length) inviteList.textContent = "Приглашений пока нет";
}

function showLogin(message) {
  const gate = $("login-gate");
  if (!gate) return;
  gate.hidden = false;
  document.body.classList.add("locked");
  const err = $("login-error");
  if (message) {
    err.hidden = false;
    err.textContent = message;
  } else {
    err.hidden = true;
  }
  $("login-password")?.focus();
}

function hideLogin() {
  const gate = $("login-gate");
  if (gate) gate.hidden = true;
  document.body.classList.remove("locked");
  $("btn-logout").hidden = !authEnabled;
  $("btn-logout-profile").hidden = !authEnabled;
}

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...csrfHeaders(), ...(opts.headers || {}) };
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers,
  });
  if (res.status === 401 && !path.startsWith("/api/auth/")) {
    showLogin("Нужен вход");
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        msg = j.error || t || msg;
      } catch (_) {
        msg = t || msg;
      }
    } catch (_) {}
    throw new Error(msg);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("json")) return res.json();
  return null;
}

async function ensureAuth() {
  const me = await api("/api/auth/me");
  renderAccount(me);
  authEnabled = !!me.auth_enabled;
  if (!authEnabled || me.ok) {
    hideLogin();
    authReady = true;
    return true;
  }
  showLogin();
  authReady = false;
  return false;
}

async function doLogin(password) {
  const invitation = multiUser && new URLSearchParams(location.search).get("invitation");
  await api(invitation ? "/api/auth/register" : "/api/auth/login", {
    method: "POST",
    body: JSON.stringify(multiUser ? { username: $("login-username").value, password, invitation } : { password }),
  });
  if (multiUser) { location.replace("/"); return; }
  hideLogin();
  authReady = true;
  await bootApp();
}

async function doLogout() {
  stopDeviceControl();
  await api("/api/auth/logout", { method: "POST", body: "{}" });
  setSession(null);
  $("audio")?.pause();
  if (multiUser) { sessionStorage.removeItem("musik_identity"); location.reload(); return; }
  if (authEnabled) {
    showLogin();
    authReady = false;
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function toast(msg) {
  const el = $("toast");
  const raine = document.documentElement.dataset.ui === "rainedev";
  el.textContent = raine && typeof window.rainedevToastMessage === "function"
    ? window.rainedevToastMessage(msg) : msg;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => {
      el.hidden = true;
    }, 220);
  }, raine ? Math.min(7000, Math.max(3200, el.textContent.length * 55)) : 2200);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function setSession(id) {
  sessionId = id || null;
  try {
    if (id) localStorage.setItem("musik_session", id);
    else localStorage.removeItem("musik_session");
  } catch (_) {}
}

function setSeekPct(pct) {
  $("seek").style.setProperty("--seek-pct", `${Math.max(0, Math.min(100, pct))}%`);
}

const NAV_OF_VIEW = { home: "listen", library: "collection", map: "map", collections: "collection", profile: "me", upload: "me", player: "now" };

function setView(name, nav = NAV_OF_VIEW[name]) {
  document.body.dataset.nav = nav || "";
  const title = $("lib-title");
  if (title) {
    title.textContent = nav === "search" ? "Поиск" : nav === "map" ? "Карта" : title.dataset.defaultTitle || "Коллекция";
  }
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.querySelectorAll(".tab[data-view]").forEach((b) => {
    // In Mozgolika edition primary tabs light up for their whole section and
    // secondary ones only for their own screen; the original tabs have no
    // sections and light up for their view.
    const active = !b.dataset.nav || b.classList.contains("tab-secondary") ? b.dataset.view === name : b.dataset.nav === nav;
    b.classList.toggle("active", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  const el = document.getElementById("view-" + name);
  if (el) el.classList.add("active");
  if (name === "home" && !homeHydrated) {
    loadMixes().catch(console.error);
    loadHomeCatalog().catch(console.error);
  }
  if (name === "library") loadLibrary().catch(console.error);
  if (name === "collections") loadPlaylists().catch(console.error);
  if (name === "profile") {
    loadSettings().catch(console.error);
    loadInstalledThemes();
    loadProfile().catch(console.error);
    loadShares().catch(console.error);
    loadContexts().catch(console.error);
    loadRules().catch(console.error);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function shelfMax(el) {
  return Math.max(0, el.scrollWidth - el.clientWidth);
}

function shelfPos(el) {
  const state = shelfAnim.get(el);
  if (state && state.raf) return state.target;
  return el.scrollLeft;
}

function animateShelfTo(el, target) {
  if (!el) return;
  const max = shelfMax(el);
  target = Math.max(0, Math.min(max, target));
  let state = shelfAnim.get(el);
  if (!state) {
    state = { target: el.scrollLeft, raf: 0 };
    shelfAnim.set(el, state);
  }
  state.target = target;
  updateShelfNav(el);
  if (state.raf) return;

  const tick = () => {
    const cur = el.scrollLeft;
    const diff = state.target - cur;
    if (Math.abs(diff) < 0.75) {
      el.scrollLeft = state.target;
      state.raf = 0;
      updateShelfNav(el);
      return;
    }
    // smooth ease — faster on long jumps, gentle near end
    const t = Math.min(1, Math.abs(diff) / 280);
    const ease = 0.14 + t * 0.18;
    el.scrollLeft = cur + diff * ease;
    updateShelfNav(el);
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

function nudgeShelf(el, delta) {
  if (!el) return;
  animateShelfTo(el, shelfPos(el) + delta);
}

function updateShelfNav(el) {
  if (!el?.id) return;
  const max = shelfMax(el);
  const pos = shelfPos(el);
  document.querySelectorAll(`.shelf-nav[data-for="${el.id}"]`).forEach((btn) => {
    const isPrev = btn.classList.contains("prev");
    btn.disabled = max < 8 || (isPrev ? pos <= 1 : pos >= max - 1);
  });
}

function wireShelfScroll(el) {
  if (!el || wiredShelves.has(el)) return;
  wiredShelves.add(el);
  shelfAnim.set(el, { target: el.scrollLeft, raf: 0 });

  el.addEventListener(
    "wheel",
    (e) => {
      const max = shelfMax(el);
      if (max < 8) return;
      const dy = e.deltaY;
      const dx = e.deltaX;
      // prefer vertical wheel → horizontal shelf
      const dominant = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
      if (Math.abs(dominant) < 0.2) return;
      e.preventDefault();
      e.stopPropagation();
      // line/page modes → pixel-ish
      let delta = dominant;
      if (e.deltaMode === 1) delta *= 16;
      if (e.deltaMode === 2) delta *= el.clientWidth;
      animateShelfTo(el, shelfPos(el) + delta * 1.35);
    },
    { passive: false }
  );

  el.addEventListener(
    "scroll",
    () => {
      const state = shelfAnim.get(el);
      if (!state?.raf) {
        if (state) state.target = el.scrollLeft;
        updateShelfNav(el);
      }
    },
    { passive: true }
  );

  // resize / content changes
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => updateShelfNav(el));
    ro.observe(el);
  }
  updateShelfNav(el);
}

function wireAllShelves() {
  document.querySelectorAll(".shelf-row").forEach((el) => {
    wireShelfScroll(el);
    // content may have changed width after render
    requestAnimationFrame(() => {
      const state = shelfAnim.get(el);
      if (state && !state.raf) state.target = el.scrollLeft;
      updateShelfNav(el);
    });
  });
  document.querySelectorAll(".shelf-nav").forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const el = document.getElementById(btn.dataset.for);
      if (!el) return;
      const step = Math.max(240, Math.round(el.clientWidth * 0.85));
      const dir = btn.classList.contains("prev") ? -1 : 1;
      nudgeShelf(el, dir * step);
    });
  });
}

// Collaborator segments are parsed once at scan time and delivered by the API
// (row.artists). The UI never re-splits a credit — it only shows what it got.
function trackArtists(t) {
  const list = Array.isArray(t?.artists)
    ? t.artists.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  if (list.length) return list;
  const raw = String(t?.artist || "").trim();
  return raw ? [raw] : [];
}

function primaryArtist(t) {
  return trackArtists(t)[0] || String(t?.artist || "").trim();
}

// Who the track's album is listed under: the album credit of a compilation
// ("Various Artists"), else the primary artist. Same rule as the server.
function albumOwner(t) {
  return String(t?.album_artist || "").trim() || primaryArtist(t);
}

async function loadFavorites() {
  try {
    const data = await api("/api/favorites");
    favoriteIds = new Set((data.ids || []).map(Number));
    favoriteArtists = new Set(
      (data.artists || []).map((a) => String(a.artist || "").trim()).filter(Boolean)
    );
    favoriteAlbums = new Set(
      (data.albums || [])
        .map((a) => albumKey(String(a.artist || "").trim(), a.album))
        .filter((k) => !k.startsWith("\0"))
    );
    return data;
  } catch (_) {
    favoriteIds = new Set();
    favoriteArtists = new Set();
    favoriteAlbums = new Set();
    return { tracks: [], artists: [], albums: [], ids: [], count: 0 };
  }
}

function setFavoriteUI(on) {
  const btn = $("btn-like");
  if (!btn) return;
  btn.classList.toggle("active-rate", !!on);
  btn.textContent = on ? "в любимых" : "любимое";
  btn.title = on ? "Убрать из любимых песен" : "Любимая песня";
}

function setEntityFavChips() {
  const a = $("btn-fav-artist");
  const b = $("btn-fav-album");
  if (!current) {
    if (a) a.classList.remove("on");
    if (b) b.classList.remove("on");
    return;
  }
  const artistOn = trackArtists(current).some((s) => favoriteArtists.has(s));
  if (a) a.classList.toggle("on", artistOn);
  if (b) b.classList.toggle("on", favoriteAlbums.has(albumKey(albumOwner(current), current.album)));
}

async function toggleFavorite(payload, { withLike = true } = {}) {
  const body =
    typeof payload === "number" || typeof payload === "string"
      ? { type: "track", track_id: Number(payload) }
      : payload;
  if (!body.type) body.type = "track";
  if (body.type === "artist" || body.type === "album") {
    body.artist = String(body.artist || "").trim();
  }
  const data = await api("/api/favorites/toggle", {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (data.type === "track" || body.type === "track") {
    const id = data.track_id || body.track_id;
    if (data.favorited) favoriteIds.add(id);
    else favoriteIds.delete(id);
    if (current?.id === id) setFavoriteUI(data.favorited);
    toast(data.favorited ? "Любимая песня" : "Песня убрана из любимых");
    if (data.favorited && withLike) postEvent("like").catch(() => {});
  } else if (data.type === "artist" || body.type === "artist") {
    const name = String(data.artist || body.artist || "").trim();
    if (data.favorited) favoriteArtists.add(name);
    else favoriteArtists.delete(name);
    toast(data.favorited ? "Любимый артист" : "Артист убран");
  } else if (data.type === "album" || body.type === "album") {
    const key = albumKey(
      String(data.artist || body.artist || "").trim(),
      data.album || body.album
    );
    if (data.favorited) favoriteAlbums.add(key);
    else favoriteAlbums.delete(key);
    toast(data.favorited ? "Любимый альбом" : "Альбом убран");
  }
  setEntityFavChips();
  loadHomeFavorites().catch(() => {});
  loadSimilarRecs().catch(() => {});
  return data;
}

function groupCatalog(tracks) {
  const artists = new Map();
  const albums = new Map();
  for (const t of tracks) {
    const segments = trackArtists(t);
    for (const artist of segments.length ? segments : ["Unknown"]) {
      if (!artists.has(artist)) {
        artists.set(artist, { artist, tracks: 0, cover: t.artwork || null, sampleId: t.id });
      }
      const a = artists.get(artist);
      a.tracks += 1;
      if (!a.cover && t.artwork) a.cover = t.artwork;
    }

    const album = (t.album || "").trim();
    if (!album) continue;
    const albumArtist = albumOwner(t) || "Unknown";
    const key = albumArtist + "\0" + album;
    if (!albums.has(key)) {
      albums.set(key, {
        artist: albumArtist,
        album,
        tracks: 0,
        cover: t.artwork || null,
        sampleId: t.id,
      });
    }
    const al = albums.get(key);
    al.tracks += 1;
    if (!al.cover && t.artwork) al.cover = t.artwork;
  }
  return {
    artists: sortArtists([...artists.values()], "tracks"),
    albums: sortAlbums([...albums.values()], "tracks"),
  };
}

const GAME_ALBUM_RE = /(^|[^a-zа-я])(o\.?s\.?t\.?|soundtrack|sound track|original (game )?score|game music|саундтрек)([^a-zа-я]|$)/i;

// Server flag `game` (files under "Steam OST" / "GOG OST") is the source of truth;
// the title check only helps albums added some other way.
let gameAlbumKeys = new Set();

function isGameAlbum(al) {
  return !!al.game || gameAlbumKeys.has(albumKey(al.artist, al.album)) || GAME_ALBUM_RE.test(al.album || "");
}

// Soundtracks credit a different artist on almost every track, so artist+album grouping
// splits one game into many cards. Merge game albums by title; artist "" plays the whole album.
function mergeGameAlbums(albums) {
  const by = new Map();
  for (const al of albums) {
    const key = (al.album || "").trim().toLowerCase();
    const g = by.get(key);
    if (!g) {
      by.set(key, { ...al, artists: new Set([al.artist]) });
      continue;
    }
    g.tracks = (g.tracks || 0) + (al.tracks || 0);
    g.artists.add(al.artist);
    if (!g.cover && al.cover) g.cover = al.cover;
    if (!g.artwork && al.artwork) g.artwork = al.artwork;
    g.game = g.game || al.game;
  }
  return [...by.values()]
    .map(({ artists, ...g }) => (artists.size > 1 ? { ...g, artist: "", artistLabel: "разные исполнители" } : g))
    .sort((a, b) => (b.tracks || 0) - (a.tracks || 0));
}

async function loadGameAlbumKeys() {
  const res = await api("/api/albums?limit=500");
  const albums = res.albums || [];
  gameAlbumKeys = new Set(albums.filter((a) => a.game).map((a) => albumKey(a.artist, a.album)));
  return albums;
}

function cmpText(a, b) {
  return String(a || "").localeCompare(String(b || ""), "ru", { sensitivity: "base" });
}

function sortTracks(list, sort) {
  const out = [...list];
  out.sort((a, b) => {
    if (sort === "title") return cmpText(a.title, b.title) || cmpText(a.artist, b.artist);
    if (sort === "album") return cmpText(a.album, b.album) || cmpText(a.artist, b.artist) || cmpText(a.title, b.title);
    if (sort === "plays") return (b.plays || 0) - (a.plays || 0) || cmpText(a.artist, b.artist);
    if (sort === "stale") return cmpLastPlayed(a, b);
    if (sort === "never") return ((a.plays || 0) === 0 ? 0 : 1) - ((b.plays || 0) === 0 ? 0 : 1) || cmpText(a.artist, b.artist);
    return cmpText(a.artist, b.artist) || cmpText(a.album, b.album) || cmpText(a.title, b.title);
  });
  return out;
}

function cmpLastPlayed(a, b) {
  const ap = a.last_played_at || "";
  const bp = b.last_played_at || "";
  if (!ap && !bp) return cmpText(a.title, b.title);
  if (!ap) return 1;
  if (!bp) return -1;
  return ap < bp ? -1 : ap > bp ? 1 : cmpText(a.title, b.title);
}

function listenMark(t) {
  const plays = Number(t?.plays) || 0;
  const skips = Number(t?.early_skips) || 0;
  if (plays <= 0) return "ни разу";
  if (plays >= 3 && skips / plays >= 0.5) return `${plays} · часто бросаешь`;
  return String(plays);
}

function sortArtists(list, sort) {
  const out = [...list];
  out.sort((a, b) => {
    if (sort === "tracks") return (b.tracks || 0) - (a.tracks || 0) || cmpText(a.artist, b.artist);
    return cmpText(a.artist, b.artist);
  });
  return out;
}

function sortAlbums(list, sort) {
  const out = [...list];
  out.sort((a, b) => {
    if (sort === "tracks") return (b.tracks || 0) - (a.tracks || 0) || cmpText(a.album, b.album);
    if (sort === "artist") return cmpText(a.artist, b.artist) || cmpText(a.album, b.album);
    return cmpText(a.album, b.album) || cmpText(a.artist, b.artist);
  });
  return out;
}

function catalogSortOptions(tab) {
  if (tab === "artist-page") {
    return [
      ["album", "по альбому"],
      ["title", "по песне"],
      ["plays", "чаще"],
      ["stale", "давно не играло"],
      ["never", "ни разу"],
    ];
  }
  if (tab === "artists") {
    return [
      ["name", "по имени"],
      ["tracks", "у кого больше песен"],
    ];
  }
  if (tab === "albums") {
    return [
      ["album", "по альбому"],
      ["artist", "по артисту"],
      ["tracks", "по числу песен"],
    ];
  }
  return [
    ["artist", "по артисту"],
    ["title", "по песне"],
    ["album", "по альбому"],
    ["plays", "чаще"],
    ["stale", "давно не играло"],
    ["never", "ни разу"],
  ];
}

function fillSortSelect(el, tab, current) {
  if (!el) return current;
  const opts = catalogSortOptions(tab);
  const allowed = new Set(opts.map((o) => o[0]));
  const value = allowed.has(current) ? current : opts[0][0];
  el.innerHTML = opts.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
  el.value = value;
  return value;
}

function tracksOfArtist(artist) {
  const name = (artist || "Unknown").trim() || "Unknown";
  return library.filter((t) =>
    trackArtists(t).some((seg) => seg.toLowerCase() === name.toLowerCase())
  );
}

function tracksOfAlbum(artist, album) {
  const a = (artist || "").trim().toLowerCase();
  const al = (album || "").trim();
  // artist "" = a merged soundtrack album: every artist on it
  return library.filter((t) => {
    if ((t.album || "").trim() !== al) return false;
    if (!a) return true;
    if (String(t.album_artist || "").trim().toLowerCase() === a) return true;
    return trackArtists(t).some((seg) => seg.toLowerCase() === a);
  });
}

function coverImgHTML(src, width = 256, height = 256) {
  if (!src) return "";
  return `<img src="${escapeHtml(src)}" alt="" width="${width}" height="${height}" loading="lazy" decoding="async" onerror="this.remove()">`;
}

// Stable hue per name, so a cover-less album still gets its own colour tile.
function coverHue(name) {
  let h = 0;
  for (const ch of String(name || "")) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function letterTileHTML(name) {
  const first = escapeHtml((name || "?").slice(0, 1).toUpperCase());
  return `<div class="letter" style="--cover-h:${coverHue(name)}">${first}</div>`;
}

function entityCoverHtml(cover, letter, round) {
  if (cover) {
    return `<div class="entity-art${round ? " round" : ""}">${coverImgHTML(thumbURL(cover, 256))}</div>`;
  }
  return letterTileHTML(letter);
}

// Artist photos found online (musik artist-photos): normalized name -> URL.
let artistPhotos = new Map();

function artistKey(name) {
  return String(name || "").trim().split(/\s+/).join(" ").toLowerCase();
}

function artistPhoto(name) {
  return artistPhotos.get(artistKey(name)) || "";
}

async function loadArtistPhotos() {
  try {
    const data = await api("/api/artist-photos");
    artistPhotos = new Map(Object.entries(data?.photos || {}));
  } catch (_) {}
}

function tileArtHTML(cover, letter) {
  if (cover) {
    return `<div class="tile-art">${coverImgHTML(thumbURL(cover, 256))}</div>`;
  }
  return letterTileHTML(letter);
}

function setCoverImg(img, src, host) {
  if (!img) return;
  if (!src) {
    img.removeAttribute("src");
    host?.classList.remove("has-art");
    return;
  }
  const show = () => host?.classList.add("has-art");
  img.onload = show;
  img.onerror = () => {
    img.removeAttribute("src");
    host?.classList.remove("has-art");
  };
  if (img.getAttribute("src") === src) {
    if (img.complete && img.naturalWidth) show();
    return;
  }
  host?.classList.remove("has-art");
  img.src = src;
}

function renderMaturity(m) {
  const el = $("maturity");
  if (!el) return;
  const map = {
    discovering: "изучаем вкус · слушай и скипай",
    forming: "вкус формируется",
    ready: "вкус готов",
  };
  el.textContent = map[m] || "твой локальный микс";
}

function setRatingUI(rating) {
  const dislike = $("btn-dislike");
  if (!dislike) return;
  dislike.classList.toggle("active-rate", rating === "dislike");
  dislike.disabled = rating === "dislike";
  // heart = favorites state (not session like lock)
  if (current?.id) setFavoriteUI(favoriteIds.has(current.id));
}

const PLAY_ICON = `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8.75 5.5v13l10-6.5z"/></svg>`;
const PAUSE_ICON = `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.8 5.5h3.4v13H6.8zm7 0h3.4v13h-3.4z"/></svg>`;

function setPlayIcon(playing) {
  const icon = playing ? PAUSE_ICON : PLAY_ICON;
  for (const id of ["btn-play", "mini-play"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.innerHTML = icon;
    btn.setAttribute("aria-label", playing ? "Пауза" : "Играть");
  }
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.playbackState = playing ? "playing" : "paused";
    } catch (_) {}
  }
}

function trackArtAbsolute(t, width = 512) {
  const raw = t?.artwork || (t?.id ? `/api/artwork/${t.id}` : "");
  if (!raw) return "";
  try {
    return new URL(thumbURL(raw, width), location.href).href;
  } catch (_) {
    return raw;
  }
}

// Push the now-playing track to the OS (lock screen / notification / headset).
function updateMediaSession(track) {
  if (!("mediaSession" in navigator)) return;
  try {
    if (!track) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const art = trackArtAbsolute(track, 512);
    const meta = {
      title: track.title || "#" + (track.id || ""),
      artist: track.artist || "",
      album: track.album || "",
    };
    if (art) meta.artwork = [{ src: art, sizes: "512x512", type: "image/jpeg" }];
    if (typeof MediaMetadata !== "undefined") {
      navigator.mediaSession.metadata = new MediaMetadata(meta);
    }
  } catch (_) {}
}

function updatePositionState() {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  const audio = $("audio");
  if (!audio || !audio.duration || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate || 1,
      position: Math.max(0, Math.min(audio.currentTime, audio.duration)),
    });
  } catch (_) {}
}

function wireMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  const guard = (fn) => (...args) => {
    try {
      const r = fn(...args);
      if (r && r.catch) r.catch(() => {});
    } catch (_) {}
  };
  const set = (action, fn) => {
    try {
      ms.setActionHandler(action, guard(fn));
    } catch (_) {}
  };
  set("play", () => {
    if ($("audio").paused) togglePlay();
  });
  set("pause", () => {
    if (!$("audio").paused) togglePlay();
  });
  set("previoustrack", () => backTrack());
  set("nexttrack", () => skipTrack());
  set("seekto", (d) => {
    const audio = $("audio");
    if (!d || typeof d.seekTime !== "number" || !Number.isFinite(d.seekTime)) return;
    const t = Math.max(0, Math.min(d.seekTime, audio.duration || d.seekTime));
    if (d.fastSeek && typeof audio.fastSeek === "function") audio.fastSeek(t);
    else audio.currentTime = t;
    updatePositionState();
  });
  set("seekbackward", (d) => {
    const audio = $("audio");
    audio.currentTime = Math.max(0, audio.currentTime - ((d && d.seekOffset) || 10));
  });
  set("seekforward", (d) => {
    const audio = $("audio");
    const step = (d && d.seekOffset) || 10;
    audio.currentTime = Math.min(audio.duration || audio.currentTime + step, audio.currentTime + step);
  });
}

function updateMini(track) {
  const mini = $("mini");
  document.body.classList.toggle("has-mini", !!track);
  if (!track) {
    mini.hidden = true;
    return;
  }
  mini.hidden = false;
  $("mini-title").textContent = track.title || "—";
  $("mini-artist").textContent = track.artist || "";
  setCoverImg($("mini-art-img"), track.artwork ? thumbURL(track.artwork, 96) : "", $("mini-art"));
}

function applyPlayPayload(data, { autoplay = true } = {}) {
  if (data.session_id) setSession(data.session_id);
  if (data.maturity) renderMaturity(data.maturity);
  fixedMode = !!data.fixed || (Array.isArray(data.tracks) && data.tracks.length > 0);
  if (data.name || data.mode) {
    const MODE_LABELS = { radio: "Играет радио", fixed: "Играет подборка" };
    $("mode-label").textContent = data.name || MODE_LABELS[data.mode] || data.mode || "";
  }
  if (Array.isArray(data.tracks) && data.tracks.length > 0) {
    playlist = data.tracks;
    renderPlaylist(playlist, data.index);
    $("queue").hidden = true;
    $("playlist").hidden = false;
  } else if (data.queue) {
    listChain = null;
    playlist = [];
    renderQueue(data.queue);
    $("playlist").hidden = true;
    $("queue").hidden = false;
  }
  syncListChrome();
  if (data.current) {
    if (autoplay) renderNow(data.current);
    // Restoring: load the track paused and do not announce a new listen.
    else renderNow(data.current, { autoplay: false, announce: false });
  }
  syncRadioChrome(data);
}

// autoplay=false loads the track paused (resume after reload / from another
// device); startAt and listened restore the position and the listened time so
// the eventual track_end reports the whole listen; announce=false skips
// track_start because that listen was already started elsewhere.
function renderNow(track, { autoplay = true, startAt = 0, listened = 0, announce = true } = {}) {
  current = track;
  const art = $("art");
  if (!track) {
    $("title").textContent = "Выбери микс";
    $("artist").textContent = "или трек в библиотеке";
    art.classList.remove("has-art");
    setCoverImg($("art-img"), "", art);
    setNowSource("");
    updateMini(null);
    updateMediaSession(null);
    setPlayIcon(false);
    clearCoverTint();
    return;
  }
  $("title").textContent = track.title || "#" + track.id;
  $("artist").textContent = [track.artist, track.album].filter(Boolean).join(" · ");
  setNowSource(track.source);
  $("art-fallback").textContent = (track.title || "").slice(0, 1).toUpperCase();
  if (track.artwork) {
    setCoverImg($("art-img"), thumbURL(track.artwork, 640), art);
  } else {
    setCoverImg($("art-img"), "", art);
  }
  updateMini(track);
  renderWhy(track);
  applyCoverAccent(track);
  updateMediaSession(track);
  const audio = $("audio");
  const url = track.stream || `/api/stream/${track.id}`;
  if (audio.dataset.trackId !== String(track.id)) {
    closeEvent = null;
    const gen = bumpPlayback();
    audio.dataset.trackId = String(track.id);
    delete audio.dataset.compatibleRetry;
    audio.dataset.retryAutoplay = String(autoplay);
    audio.dataset.gen = String(gen);
    // Only a track meant to play moves on by itself when it fails (see "error").
    audio.dataset.autoplay = autoplay ? "1" : "";
    audio.dataset.cueAt = String(Date.now());
    audio.src = url;
    const at = Math.max(0, Number(startAt) || 0);
    if (at > 0) {
      audio.addEventListener(
        "loadedmetadata",
        () => {
          if (audio.dataset.gen !== String(gen)) return;
          // lastPos first, so timeupdate does not count the jump as listening.
          lastPos = Math.min(at, audio.duration || at);
          audio.currentTime = lastPos;
        },
        { once: true }
      );
    }
    if (autoplay) audio.play().then(() => setPlayIcon(true)).catch(() => setPlayIcon(false));
    else setPlayIcon(false);
    listenedAccum = Math.max(0, Number(listened) || 0);
    lastPos = at;
    const dur = track.duration || 0;
    const pctAt = dur > 0 ? (at / dur) * 100 : 0;
    $("seek").value = Math.round(pctAt * 10);
    setSeekPct(pctAt);
    $("time-cur").textContent = fmtTime(at);
    $("time-dur").textContent = fmtTime(dur);
    setRatingUI(null);
    setFavoriteUI(favoriteIds.has(track.id));
    setEntityFavChips();
    if (announce) postEvent("track_start", { track_id: track.id }).catch(() => {});
    loadLyrics(track.id);
    loadPassport(track.id);
    noteMapListen(track);
  } else {
    setFavoriteUI(favoriteIds.has(track.id));
    setEntityFavChips();
  }
  highlightPlaylist(track.id);
}

// ---------- now playing: passport, "why", colour from the cover ----------

function keyLabel(key, mode) {
  if (!key) return "";
  return mode ? `${key} ${mode === "minor" ? "minor" : "major"}` : key;
}

function playedOn(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("ru", { day: "numeric", month: "short" });
}

async function loadPassport(trackId) {
  const box = $("now-passport");
  if (!box) return;
  box.innerHTML = "";
  try {
    const t = await api(`/api/tracks/${trackId}`);
    if (current?.id !== trackId || !t?.passport) return;
    const p = t.passport;
    const chips = [];
    if (p.format) chips.push(p.bitrate ? `${p.format} · ${Math.round(p.bitrate / 1000)} кбит/с` : p.format);
    if (p.sample_rate) chips.push(`${(p.sample_rate / 1000).toFixed(p.sample_rate % 1000 ? 1 : 0)} кГц`);
    if (p.bpm) chips.push(`${Math.round(p.bpm)} BPM`);
    if (p.key) chips.push(keyLabel(p.key, p.mode));
    if (p.lufs != null) chips.push(`${p.lufs.toFixed(0).replace("-", "−")} LUFS`);
    if (p.year) chips.push(String(p.year));
    if (p.duration) chips.push(fmtTime(p.duration));
    if (p.genres?.length) chips.push(p.genres.join(" · "));
    if (!p.plays) chips.push("ни разу");
    else chips.push(`${p.plays} ${ruPlural(p.plays, "раз", "раза", "раз")}`);
    if (p.finishes) chips.push(`${p.finishes} дослушано`);
    if (p.early_skips) chips.push(`${p.early_skips} ${ruPlural(p.early_skips, "ранний скип", "ранних скипа", "ранних скипов")}`);
    if (p.rating === "like") chips.push("лайк");
    if (p.rating === "dislike") chips.push("дизлайк");
    const last = playedOn(p.last_played_at);
    if (last) chips.push(`последний раз ${last}`);
    box.innerHTML = chips.map((c) => `<span>${escapeHtml(c)}</span>`).join("");
  } catch {
    /* passport is decorative; ignore */
  }
}

// Ranker features that read as "reasons" when high (see queue.FeatureNames).
const queueFeatures = new Map();

const WHY_FEATURES = [
  ["sim_taste", "похоже на твой вкус"],
  ["sim_current", "звучит как предыдущий трек"],
  ["sim_session", "в духе этой сессии"],
  ["sim_mood", "под выбранное настроение"],
  ["sim_activity", "под занятие"],
  ["sim_place", "под место"],
  ["sim_daypart", "подходит ко времени суток"],
  ["sim_centroid_max", "рядом с одним из твоих «островов» вкуса"],
  ["transition_score", "часто звучит после этого"],
];

function parseFeatures(item) {
  try {
    const f = typeof item?.features_json === "string" ? JSON.parse(item.features_json) : item?.features_json;
    if (!f?.names || !f?.values) return null;
    const out = {};
    f.names.forEach((n, i) => (out[n] = f.values[i]));
    return out;
  } catch {
    return null;
  }
}

function setQueueWhy(text) {
  const el = $("queue-why");
  if (!el) return;
  el.hidden = !text;
  el.innerHTML = text || "";
}

function renderWhy(item) {
  const box = $("now-why");
  if (!box) return;
  const remembered = queueFeatures.get(item?.id || item?.track_id);
  const source = sourceLabel(item?.source || remembered?.source);
  const f = parseFeatures(item) || parseFeatures(remembered);
  if (!f) {
    const lead = fixedMode
      ? "Ты выбрал это сам — микс, альбом или плейлист."
      : item?.source === "radio_start"
        ? "С этого трека радио стартовало. Следующие подбираются от него и от твоего вкуса — открой «Почему» на них."
        : `Радио: ${source || "подбор"}.`;
    box.innerHTML = `<p class="np-why-lead">${escapeHtml(lead)}</p>`;
    setQueueWhy(fixedMode ? "" : escapeHtml(lead));
    return;
  }
  const bars = WHY_FEATURES.map(([k, label]) => [label, Math.max(0, Math.min(1, f[k] || 0))])
    .filter(([, v]) => v >= 0.05)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);
  const flags = [];
  if (bars.length) {
    const top = bars.slice(0, 2).map(([label]) => label);
    setQueueWhy(`Этот трек: <strong>${escapeHtml(top.join(" и "))}</strong>. Следом радио подмешает немного нового.`);
  } else setQueueWhy("");
  if (f.key_compat > 0) flags.push("совместим по тональности");
  if (!f.bpm_missing && f.bpm_distance < 0.1) flags.push("близкий темп");
  if (f.never_played > 0) flags.push("ещё ни разу не звучал");
  if (f.new_boost > 0) flags.push("новое в библиотеке");
  box.innerHTML = `
    <p class="np-why-lead">Радио: <strong>${escapeHtml(source || "подбор")}</strong>. Вот что сработало сильнее всего:</p>
    ${bars
      .map(
        ([label, v]) => `<div class="taste-row"><span>${escapeHtml(label)}</span><span class="taste-pct">${Math.round(v * 100)}%</span>
          <div class="taste-bar"><i style="width:${Math.round(v * 100)}%"></i></div></div>`
      )
      .join("")}
    ${flags.length ? `<div class="np-why-flags">${flags.map((x) => `<span>${escapeHtml(x)}</span>`).join("")}</div>` : ""}
    <p class="np-why-note">Жми «Больше такого» или «Не то» — это сразу меняет вкус радио.</p>`;
}

function setNowTab(tab) {
  document.querySelectorAll(".np-tab").forEach((b) => {
    const on = b.dataset.npTab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll("[data-np-pane]").forEach((p) => (p.hidden = p.dataset.npPane !== tab));
}

async function loadLyrics(trackId) {
  const el = $("lyrics-text");
  if (!el) return;
  el.textContent = "…";
  try {
    const ly = await api(`/api/tracks/${trackId}/lyrics`);
    if (!ly || ly.status === "absent" || ly.status === "missing") {
      el.textContent = "Текста нет (musik lyrics)";
      return;
    }
    if (ly.instrumental) {
      el.textContent = "(instrumental)";
      return;
    }
    el.textContent = ly.plain_lyrics || ly.synced_lyrics || "—";
  } catch {
    el.textContent = "не удалось загрузить";
  }
}

function bumpPlayback() {
  playbackGen += 1;
  return playbackGen;
}

function trackArtURL(t) {
  if (t?.artwork) return thumbURL(t.artwork, 96);
  const id = t?.id || t?.track_id;
  return id ? `/api/artwork/${id}?w=96` : "";
}

function queueRowHTML(t, i, { why = false, now = false } = {}) {
  const id = t.id || t.track_id;
  const art = trackArtURL(t);
  const letter = escapeHtml((t.title || t.artist || "?").slice(0, 1).toUpperCase());
  const reason = why ? whyLabel(t) : "";
  return `
    <span class="q-art" data-letter="${letter}">${
      art ? `<img src="${escapeHtml(art)}" alt="" width="96" height="96" loading="lazy" decoding="async" onerror="this.remove()">` : ""
    }</span>
    <span class="q-body">
      <strong>${escapeHtml(t.title || "#" + id)}</strong>
      <span class="meta">
        ${escapeHtml(t.artist || "")}
        ${reason ? `<em class="q-why">${escapeHtml(reason)}</em>` : ""}
      </span>
    </span>
    <span class="dur">${fmtTime(t.duration || 0)}</span>
    <span class="pos">${i + 1}</span>`;
}

function bindRowRate(btn, trackId) {
  btn.querySelectorAll(".rate-btn").forEach((el) => {
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    el.addEventListener("pointerdown", stop);
    el.addEventListener("click", (e) => {
      stop(e);
      rateTrack(Number(trackId), el.dataset.rate).catch(() => {});
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        stop(e);
        rateTrack(Number(trackId), el.dataset.rate).catch(() => {});
      }
    });
  });
}

async function rateTrack(trackId, type) {
  if (!trackId) return;
  if (type === "like") {
    await toggleFavorite({ type: "track", track_id: trackId }, { withLike: false });
    trackRatings.set(trackId, "like");
  } else {
    if (!sessionId) toast("Сначала запусти трек");
    trackRatings.set(trackId, "dislike");
    postEvent("dislike", { track_id: trackId }).catch(() => {});
  }
  refreshRatedRows(trackId);
}

function refreshRatedRows(trackId) {
  document.querySelectorAll(`.playlist-item[data-track-id="${trackId}"]`).forEach((btn) => {
    const rated = trackRatings.get(Number(trackId));
    btn.querySelector(".rate-btn.like")?.classList.toggle("on", favoriteIds.has(Number(trackId)));
    btn.querySelector(".rate-btn.dislike")?.classList.toggle("on", rated === "dislike");
  });
}

function renderQueue(queue) {
  const ol = $("queue");
  ol.innerHTML = "";
  const list = queue || [];
  // The server drops features_json once a queued track becomes current; keep them for "Почему".
  list.forEach((q) => {
    const id = q.track_id || q.id;
    if (id && q.features_json) queueFeatures.set(id, { source: q.source, features_json: q.features_json });
  });
  currentQueue = list;
  queueKind = "queue";
  updateQueueOpenButton();
  syncListChrome();
  $("playlist-label").textContent = "Дальше в радио";
  const next = list[0];
  setNextSource(next);
  setQueueHint(next ? `Дальше: ${sourceLabel(next.source)}` : "Нажми песню — сразу она");
  $("queue-count").textContent = list.length ? `${list.length}` : "";
  list.forEach((q, i) => {
    const id = q.track_id || q.id;
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "playlist-item";
    if (id) btn.dataset.trackId = String(id);
    btn.innerHTML = queueRowHTML(q, i, { why: true });
    bindTrackButton(btn, () => jumpTo(id, i).catch((e) => toast(e.message || String(e))));
    li.appendChild(btn);
    ol.appendChild(li);
  });
}

function renderPlaylist(tracks, currentIndex) {
  const ol = $("playlist");
  ol.innerHTML = "";
  const list = tracks || [];
  playlist = list;
  currentQueue = list;
  queueKind = "playlist";
  updateQueueOpenButton();
  syncListChrome();
  $("playlist-label").textContent = "В этом списке";
  setNextSource(null);
  setQueueHint(listHint());
  $("queue-count").textContent = list.length ? `${list.length}` : "";
  list.forEach((t, i) => {
    const id = t.id || t.track_id;
    const now = !!(t.current || i === currentIndex || (current && Number(id) === Number(current.id)));
    appendLocalRow(ol, t, i, now);
  });
}

function localListActive() {
  return fixedMode && queueKind === "playlist" && Array.isArray(playlist) && playlist.length > 0;
}

function listHint() {
  const drag = "Тяни строку, чтобы переставить";
  if (trackLoop) return "Трек по кругу. " + drag;
  if (listLoop) return "Список по кругу. " + drag;
  return drag;
}

function syncListChrome() {
  const on = localListActive();
  const loop = $("btn-list-loop");
  const track = $("btn-track-loop");
  const restart = $("btn-list-restart");
  if (loop) {
    loop.hidden = !on;
    loop.classList.toggle("on", on && listLoop);
    loop.setAttribute("aria-pressed", String(on && listLoop));
  }
  if (track) {
    track.hidden = !on;
    track.classList.toggle("on", on && trackLoop);
    track.setAttribute("aria-pressed", String(on && trackLoop));
  }
  if (restart) restart.hidden = !on;
}

function setListLoop(on) {
  listLoop = !!on;
  localStorage.setItem("musik-list-loop", listLoop ? "1" : "0");
  if (localListActive()) setQueueHint(listHint());
  syncListChrome();
}

function setTrackLoop(on) {
  trackLoop = !!on;
  localStorage.setItem("musik-track-loop", trackLoop ? "1" : "0");
  if (!trackLoop) trackLoopReported = false;
  if (localListActive()) setQueueHint(listHint());
  syncListChrome();
}

function localListIndex(id) {
  return playlist.findIndex((t) => Number(t.id || t.track_id) === Number(id));
}

function localNextTrack(fromId) {
  const idx = localListIndex(fromId);
  if (idx < 0) return null;
  if (trackLoop) return normalizeQueueTrack(playlist[idx]);
  let next = idx + 1;
  if (next >= playlist.length) {
    if (!listLoop) return null;
    next = 0;
  }
  return normalizeQueueTrack(playlist[next]);
}

function playLocalTrack(track, opts) {
  if (!track) return;
  if (!current || Number(current.id) !== Number(track.id)) trackLoopReported = false;
  const audio = $("audio");
  if (audio && Number(audio.dataset.trackId) === Number(track.id)) audio.dataset.trackId = "";
  renderNow(track, opts);
}

async function reportClosing(type, reason, fromId, impression, listened, duration) {
  try {
    await postEvent(type, {
      reason,
      track_id: fromId,
      impression_id: impression,
      listened_sec: listened,
      duration_sec: duration,
    }, { hold: true });
  } catch (_) {}
}

async function stepLocal(fromId, delta) {
  const gen = playbackGen;
  const idx = localListIndex(fromId);
  if (idx < 0) return;
  let next = idx + delta;
  if (delta > 0 && next >= playlist.length) {
    if (listLoop) next = 0;
    else {
      let moved = false;
      try {
        moved = await playListSuccessor();
      } catch (e) {
        setPlayIcon(false);
        toast(e.message || "Конец плейлиста");
        return;
      }
      if (!moved) {
        setPlayIcon(false);
        toast("Конец плейлиста");
      }
      return;
    }
  }
  if (next < 0) next = 0;
  if (gen !== playbackGen) return;
  playLocalTrack(normalizeQueueTrack(playlist[next]));
}

function rememberMixChain(kind) {
  const order = mixShelf.length ? mixShelf.slice() : [kind];
  if (!order.includes(kind)) order.push(kind);
  listChain = { family: "mix", order, index: Math.max(0, order.indexOf(kind)) };
}

function rememberUserChain(id) {
  const order = (playlistCache || []).map((p) => p.id);
  if (!order.some((item) => Number(item) === Number(id))) order.push(id);
  const index = order.findIndex((item) => Number(item) === Number(id));
  listChain = { family: "playlist", order, index: index < 0 ? 0 : index };
}

async function playUserPlaylist(id) {
  const data = await api(`/api/playlists/${id}/play`, { method: "POST", body: "{}" });
  rememberUserChain(id);
  applyPlayPayload(data);
  setView("player");
  return data;
}

async function playListSuccessor() {
  if (!listChain) return false;
  const next = listChain.order[listChain.index + 1];
  if (next == null || next === "") return false;
  if (listChain.family === "mix") {
    await playMix(next);
    return true;
  }
  if (listChain.family === "playlist") {
    await playUserPlaylist(next);
    return true;
  }
  return false;
}

function restartList() {
  if (!localListActive()) return;
  const first = normalizeQueueTrack(playlist[0]);
  if (!first) return;
  const audio = $("audio");
  if (current && Number(current.id) === first.id && audio) {
    audio.currentTime = 0;
    lastPos = 0;
    listenedAccum = 0;
    const seek = $("seek");
    if (seek) seek.value = 0;
    setSeekPct(0);
    $("time-cur").textContent = "0:00";
    if (audio.paused) audio.play().then(() => setPlayIcon(true)).catch(() => {});
    return;
  }
  playLocalTrack(first);
}

function movePlaylistItem(from, to) {
  if (!localListActive()) return;
  if (from === to || from < 0 || to < 0 || from >= playlist.length || to >= playlist.length) return;
  const [item] = playlist.splice(from, 1);
  playlist.splice(to, 0, item);
  renderPlaylist(playlist);
  const modal = $("queue-modal");
  if (modal && !modal.hidden) openQueueModal();
}

function appendLocalRow(ol, track, index, now, closeModal) {
  const id = track.id || track.track_id;
  const li = document.createElement("li");
  li.className = "playlist-row";
  li.draggable = true;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "playlist-item";
  if (id) btn.dataset.trackId = String(id);
  if (now) btn.classList.add("current");
  btn.innerHTML = queueRowHTML(track, index, { now });
  bindTrackButton(btn, () => {
    if (closeModal) closeQueueModal();
    jumpTo(id, track.position ?? index).catch((e) => toast(e.message || String(e)));
  });
  li.append(btn);
  li.addEventListener("dragstart", (e) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(index));
    li.classList.add("dragging");
  });
  li.addEventListener("dragend", () => {
    li.classList.remove("dragging");
    suppressRowClick = true;
    setTimeout(() => {
      suppressRowClick = false;
    }, 0);
  });
  li.addEventListener("dragover", (e) => {
    e.preventDefault();
    li.classList.add("drop-target");
  });
  li.addEventListener("dragleave", () => li.classList.remove("drop-target"));
  li.addEventListener("drop", (e) => {
    e.preventDefault();
    li.classList.remove("drop-target");
    const raw = e.dataTransfer.getData("text/plain");
    if (raw === "") return;
    const from = Number(raw);
    if (!Number.isInteger(from)) return;
    movePlaylistItem(from, index);
  });
  ol.appendChild(li);
}

function updateQueueOpenButton() {
  const btn = $("btn-queue-open");
  if (!btn) return;
  btn.hidden = currentQueue.length === 0;
  btn.textContent = queueKind === "playlist" ? "Список" : "Дальше в радио";
}

function openQueueModal() {
  const modal = $("queue-modal");
  const list = $("queue-modal-list");
  if (!modal || !list) return;
  $("queue-modal-title").textContent =
    queueKind === "playlist" ? "В этом списке" : "Дальше в радио";
  list.innerHTML = "";
  if (queueKind === "playlist") {
    playlist.forEach((t, i) => {
      const id = t.id || t.track_id;
      const now = !!(current && Number(id) === Number(current.id));
      appendLocalRow(list, t, i, now, true);
    });
    modal.hidden = false;
    return;
  }
  currentQueue.forEach((t, i) => {
    const id = t.track_id || t.id;
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "playlist-item";
    if (id) btn.dataset.trackId = String(id);
    const isNow = !!(current && id === current.id);
    if (isNow) btn.classList.add("current");
    btn.innerHTML = queueRowHTML(t, i, { why: queueKind === "queue", now: isNow });
    bindTrackButton(btn, () => {
      closeQueueModal();
      jumpTo(id, t.position ?? i).catch((e) => toast(e.message || String(e)));
    });
    li.appendChild(btn);
    list.appendChild(li);
  });
  modal.hidden = false;
}

function closeQueueModal() {
  const modal = $("queue-modal");
  if (modal) modal.hidden = true;
}

function highlightPlaylist(trackId) {
  for (const sel of ["#playlist", "#queue-modal-list"]) {
    const ol = document.querySelector(sel);
    if (!ol) continue;
    ol.querySelectorAll(".playlist-item").forEach((btn, i) => {
      const on = Number(btn.dataset.trackId) === Number(trackId);
      btn.classList.toggle("current", on);
      const pos = btn.querySelector(".pos");
      if (pos) pos.textContent = String(i + 1);
    });
  }
}

async function postEvent(type, extra = {}, opts = {}) {
  if (!sessionId && type !== "track_start") {
    toast("Сначала запусти микс или трек");
    throw new Error("no session");
  }
  const startedGen = playbackGen;
  const audio = $("audio");
  const closing = type === "track_end" || type === "skip";
  const body = {
    type,
    event_id: extra.event_id || (closing ? closeEventId(extra.track_id ?? current?.id) : randomId()),
    track_id: current?.id,
    session_id: sessionId,
    impression_id: extra.impression_id || current?.impression_id,
    client_id: clientId(),
    device_id: deviceId(),
    position_sec: audio.currentTime || 0,
    duration_sec: audio.duration || current?.duration || 0,
    listened_sec: listenedAccum,
    ...extra,
  };
  const startedAt = performance.now();
  let data;
  try {
    data = await api("/api/events", { method: "POST", body: JSON.stringify(body) });
  } catch (error) {
    const ms = Math.round(performance.now() - startedAt);
    const line = `${type} ${ms} мс: ${error.message || error}`;
    console.warn("playback", line);
    toast(line);
    throw error;
  }
  const spent = Math.round(performance.now() - startedAt);
  if (spent >= 800) {
    const line = `${type} ${spent} мс`;
    console.warn("playback", line);
    toast(line);
  }
  if (data.session_id) setSession(data.session_id);
  if (data.maturity) renderMaturity(data.maturity);
  if (data.name) $("mode-label").textContent = data.name;
  syncRadioChrome(data);
  // A fixed list is played from the array already on screen. The server's
  // next track and original order would undo a local move, loop, or skip.
  const steer = !opts.hold && !localListActive();
  const refreshList = type === "skip" || type === "track_end" || type === "like" || type === "dislike";
  if (refreshList && steer) {
    if (Array.isArray(data.tracks) && data.tracks.length > 0) {
      playlist = data.tracks;
      renderPlaylist(playlist, data.index);
      $("queue").hidden = true;
      $("playlist").hidden = false;
    } else if (data.queue) {
      listChain = null;
      renderQueue(data.queue);
      $("playlist").hidden = true;
      $("queue").hidden = false;
    }
  }
  if (!steer) {
    if (type === "dislike") {
      if (data.ignored) toast("Уже дизлайк");
      else toast("Дизлайк");
      setRatingUI(data.rating || type);
    }
    return data;
  }
  if (closing && data.ignored) {
    const nextId = Number(data.next?.id || data.next_id || 0);
    if (!nextId || nextId === Number(current?.id)) return data;
  }
  if (data.next) {
    if (startedGen !== playbackGen) return data;
    renderNow(data.next);
    setRatingUI(null);
  } else if (data.ended) {
    setPlayIcon(false);
    toast("Конец плейлиста");
  }
  if (type === "dislike") {
    if (data.ignored) toast("Уже дизлайк");
    else toast("Дизлайк");
    setRatingUI(data.rating || type);
  }
  return data;
}

function setViewPlayerUnlessMap() {
  // Playing from the map (or while already on it) should keep the graph in view.
  if (mapVisible() || (libTab === "map" && $("view-library")?.classList.contains("active"))) {
    noteMapListen(current);
    requestMap();
    return;
  }
  setView("player");
}

async function startDeezerEnrich() {
  const button = $("btn-deezer");
  const listed = await api("/api/jobs?limit=20").catch(() => null);
  const active = (listed?.jobs || []).some(
    (job) => job.kind === "deezer" && (job.status === "pending" || job.status === "running")
  );
  if (active) {
    toast("Уже ищу обложки и тексты");
    return;
  }
  if (button) button.disabled = true;
  try {
    const job = await api("/api/jobs/deezer", { method: "POST", body: "{}" });
    const id = job?.id || job?.job_id;
    toast(id ? `Ищу обложки и тексты, задача #${id}` : "Ищу обложки и тексты");
    await refreshBackgroundJobs().catch(() => {});
  } finally {
    if (button) button.disabled = false;
  }
}

async function startRadio(seed) {
  const body = {};
  if (seed && typeof seed === "object") {
    if (seed.track_id) body.seed_track_id = seed.track_id;
    if (seed.artist) body.seed_artist = seed.artist;
    if (seed.album) body.seed_album = seed.album;
    if (seed.proximity) body.proximity = seed.proximity;
    if (seed.session_id) body.session_id = seed.session_id;
    if (seed.station) body.station = seed.station;
    if (seed.allow_track_ids) body.allow_track_ids = seed.allow_track_ids;
  } else if (seed) {
    body.seed_track_id = seed;
  }
  const data = await api("/api/radio/start", { method: "POST", body: JSON.stringify(body) });
  applyPlayPayload(data);
  setViewPlayerUnlessMap();
  return data;
}

async function tuneRadio(proximity) {
  if (!sessionId || !radioAnchor?.kind) return;
  return startRadio({ session_id: sessionId, proximity });
}

function syncRadioChrome(data) {
  if (data && Object.prototype.hasOwnProperty.call(data, "anchor")) {
    radioAnchor = data.anchor || null;
  } else if (data && (data.fixed || (data.mode && data.mode !== "radio"))) {
    radioAnchor = null;
  }
  const on = !!(radioAnchor && radioAnchor.kind) && !fixedMode;
  const closer = $("btn-radio-closer");
  const wider = $("btn-radio-wider");
  if (closer) {
    closer.hidden = !on;
    closer.disabled = !on || radioAnchor?.proximity === "close";
  }
  if (wider) {
    wider.hidden = !on;
    wider.disabled = !on || radioAnchor?.proximity === "wide";
  }
  if (data?.mode === "radio" && data.name) $("mode-label").textContent = data.name;
}

async function playFixed(body) {
  const data = await api("/api/play", { method: "POST", body: JSON.stringify(body) });
  listChain = null;
  applyPlayPayload(data);
  setViewPlayerUnlessMap();
  return data;
}

async function playMix(kind, cardEl, opts = {}) {
  if (cardEl) cardEl.classList.add("busy");
  try {
    const data = await api(`/api/mixes/${encodeURIComponent(kind)}/play`, {
      method: "POST",
      body: JSON.stringify(opts),
    });
    rememberMixChain(kind);
    applyPlayPayload(data);
    setViewPlayerUnlessMap();
  } finally {
    if (cardEl) cardEl.classList.remove("busy");
  }
}

function bindTrackButton(btn, onClick) {
  let startY = 0;
  let moved = false;
  btn.addEventListener("pointerdown", (e) => {
    startY = e.clientY;
    moved = false;
  });
  btn.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientY - startY) > 8) moved = true;
  });
  btn.addEventListener("click", (e) => {
    if (suppressRowClick) {
      suppressRowClick = false;
      e.preventDefault();
      return;
    }
    if (moved) {
      e.preventDefault();
      return;
    }
    onClick();
  });
}

async function jumpTo(trackId, index) {
  if (localListActive()) {
    const found = localListIndex(trackId);
    const at = found >= 0 ? found : index;
    const track = normalizeQueueTrack(playlist[at]);
    if (!track || (current && track.id === Number(current.id))) return;
    playLocalTrack(track);
    return;
  }
  if (!sessionId) throw new Error("no session");
  if (current && Number(trackId) === Number(current.id)) {
    return;
  }
  bumpPlayback();
  const audio = $("audio");
  audio.pause();
  const data = await api("/api/session/jump", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      track_id: trackId,
      index: typeof index === "number" ? index : undefined,
    }),
  });
  // force reload even if same src logic — clear dataset
  $("audio").dataset.trackId = "";
  applyPlayPayload(data);
}

function thumbURL(url, width = 256) {
  if (!url) return "";
  const u = String(url);
  if (/[?&]w=/.test(u)) return u;
  return u.includes("?") ? `${u}&w=${width}` : `${u}?w=${width}`;
}

function coverStyle(m) {
  if (m.cover_track_id) {
    return `<div class="cover-photo">${coverImgHTML(`/api/artwork/${m.cover_track_id}?w=256`)}</div>`;
  }
  const blobs = ["blob-a", "blob-b", "blob-c", "blob-d"];
  const b = blobs[(m.kind || "").length % blobs.length];
  return `<div class="cover-blob ${b}"></div>`;
}

function metaLabel(m) {
  if (m.kind === "later") return m.tracks ? `${m.tracks} в очереди` : "пусто — добавь с плеера";
  if (m.kind === "favorites") return m.tracks ? `${m.tracks} в любимых` : "жми «любимое» на треке";
  if (!m.ready) return "нажми «Обновить миксы»";
  return `${m.tracks} треков`;
}

async function loadMixes() {
  const main = $("mix-cards");
  const week = $("weekday-cards");
  main.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
  week.innerHTML = "";

  const data = await api("/api/mixes");
  mixShelf = (data.mixes || []).map((m) => m.kind);
  main.innerHTML = "";
  const todayKey = data.today_weekday;
  $("mix-hint").textContent = todayKey
    ? `сегодня · ${WEEKDAY_RU[todayKey] || todayKey}`
    : "";

  (data.mixes || []).forEach((m) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mix-card";
    if (m.kind === "for_you" || m.kind === "daily" || m.kind === "favorites") btn.classList.add("highlight");
    if (m.kind === "new_releases") btn.classList.add("tone-b");
    if (m.kind === "later") btn.classList.add("tone-c");
    if (m.kind === "favorites") btn.classList.add("tone-fav");
    if (m.today) btn.classList.add("today-card", "highlight");
    if (!m.ready && m.kind !== "later" && m.kind !== "favorites") btn.classList.add("dim");
    btn.innerHTML = `
      ${coverStyle(m)}
      <strong>${escapeHtml(m.title)}</strong>
      <span>${escapeHtml(m.subtitle || "")}</span>
      <div class="mix-meta">${escapeHtml(metaLabel(m))}</div>`;
    btn.onclick = () => {
      playMix(m.kind, btn).catch((e) => toast(e.message || String(e)));
    };
    if (String(m.kind).startsWith("weekday_")) week.appendChild(btn);
    else main.appendChild(btn);
  });
  wireAllShelves();
}

async function ensureLibrary() {
  if (library.length) return library;
  library = await api("/api/library");
  return library;
}

function makeHeart(on, onClick) {
  const h = document.createElement("button");
  h.type = "button";
  h.className = "card-heart" + (on ? " on" : "");
  h.textContent = on ? "в любимых" : "любимое";
  h.title = on ? "Убрать из любимых" : "В любимые";
  h.onclick = (e) => {
    e.stopPropagation();
    onClick();
  };
  return h;
}

function renderEntityShelf(el, items, kind) {
  if (!el) return;
  el.innerHTML = "";
  items.forEach((item) => {
    const btn = document.createElement("button");
    btn.type = "button";
    if (kind === "artist") {
      const on = favoriteArtists.has(item.artist);
      btn.className = "mix-card entity-card artist-card";
      btn.innerHTML = `
        ${entityCoverHtml(artistPhoto(item.artist) || item.cover || item.artwork, item.artist, true)}
        <strong>${escapeHtml(item.artist)}</strong>
        <span>артист</span>
        <div class="mix-meta">${item.tracks} треков</div>`;
      btn.appendChild(
        makeHeart(on, () =>
          toggleFavorite({ type: "artist", artist: item.artist }, { withLike: false }).then(() =>
            renderEntityShelf(el, items, kind)
          )
        )
      );
      btn.onclick = () => openArtist(item.artist);
    } else if (kind === "album") {
      const on = favoriteAlbums.has(albumKey(item.artist, item.album));
      btn.className = "mix-card entity-card";
      btn.innerHTML = `
        ${entityCoverHtml(item.cover || item.artwork, item.album)}
        <strong>${escapeHtml(item.album)}</strong>
        <span>${escapeHtml(item.artistLabel || item.artist)}</span>
        <div class="mix-meta">${item.tracks || ""} ${item.explanation ? "" : "треков"}</div>
        ${item.explanation ? `<div class="why-line">${escapeHtml(item.explanation)}</div>` : ""}`;
      btn.appendChild(
        makeHeart(on, () =>
          toggleFavorite(
            { type: "album", artist: item.artist, album: item.album },
            { withLike: false }
          ).then(() => renderEntityShelf(el, items, kind))
        )
      );
      btn.onclick = () =>
        playFixed({ artist: item.artist, album: item.album }).catch((e) =>
          toast(e.message || String(e))
        );
    } else {
      btn.className = "mix-card entity-card track-card";
      const id = item.id || item.track_id;
      const fav = favoriteIds.has(id);
      btn.innerHTML = `
        ${entityCoverHtml(item.artwork, item.title)}
        <strong>${escapeHtml(item.title)}</strong>
        <span>${escapeHtml(item.artist || "")}</span>
        <div class="mix-meta">${
          item.explanation ? escapeHtml(item.explanation) : fmtTime(item.duration || 0)
        }</div>`;
      btn.appendChild(
        makeHeart(fav, () =>
          toggleFavorite({ type: "track", track_id: id }, { withLike: false }).then(() =>
            renderEntityShelf(el, items, kind)
          )
        )
      );
      btn.onclick = () =>
        playFixed({ track_id: id, name: item.title }).catch((e) =>
          toast(e.message || String(e))
        );
    }
    el.appendChild(btn);
  });
  requestAnimationFrame(() => updateShelfNav(el));
}

function emptyShelfCard(el, title, sub) {
  el.innerHTML = "";
  const empty = document.createElement("button");
  empty.type = "button";
  empty.className = "mix-card entity-card track-card dim";
  empty.innerHTML = `
    <div class="cover-blob blob-b"></div>
    <strong>${escapeHtml(title)}</strong>
    <span>${escapeHtml(sub)}</span>
    <div class="mix-meta">любимое</div>`;
  el.appendChild(empty);
  updateShelfNav(el);
}

async function loadHomeFavorites() {
  const data = await loadFavorites();
  const hint = $("fav-hint");
  const c = data.counts || {};
  if (hint) {
    hint.textContent = `${c.tracks || 0} песен · ${c.artists || 0} артистов · ${c.albums || 0} альбомов`;
  }

  const songs = $("home-favorites");
  if (songs) {
    if (!data.tracks?.length) {
      emptyShelfCard(songs, "Пока пусто", "Жми «любимое» в плеере — песня появится здесь");
    } else {
      const items = data.tracks.map((row) => {
        const t = row.track || row;
        return {
          id: t.id || row.track_id,
          title: t.title,
          artist: t.artist || row.artist,
          artwork: t.artwork,
          duration: t.duration || row.duration,
        };
      });
      renderEntityShelf(songs, items, "track");
      // play as favorites mix when clicking — override
      [...songs.querySelectorAll(".mix-card")].forEach((btn, i) => {
        const id = items[i].id;
        btn.onclick = () =>
          playMix("favorites", null, { track_id: id }).catch((e) =>
            toast(e.message || String(e))
          );
      });
    }
  }

  const arts = $("home-fav-artists");
  if (arts) {
    if (!data.artists?.length) {
      emptyShelfCard(arts, "Нет любимых артистов", "кнопка «любимое» на карточке");
    } else {
      renderEntityShelf(
        arts,
        data.artists.map((a) => ({
          artist: a.artist,
          tracks: a.tracks,
          cover: a.artwork,
        })),
        "artist"
      );
    }
  }

  const albs = $("home-fav-albums");
  if (albs) {
    if (!data.albums?.length) {
      emptyShelfCard(albs, "Нет любимых альбомов", "кнопка «любимое» на карточке");
    } else {
      renderEntityShelf(
        albs,
        data.albums.map((a) => ({
          artist: a.artist,
          album: a.album,
          tracks: a.tracks,
          cover: a.artwork,
        })),
        "album"
      );
    }
  }
}

async function loadSimilarRecs() {
  const el = $("home-similar");
  const hint = $("rec-hint");
  if (!el) return;
  const data = await api("/api/recommend/favorites");
  if (hint) {
    hint.textContent = data.empty
      ? "сначала добавь любимое"
      : data.explanation || "по звучанию";
  }
  if (data.empty || !data.tracks?.length) {
    emptyShelfCard(el, "Мало данных", "Добавь любимые песни / артистов / альбомы");
    return;
  }
  // mix tracks + a few artists/albums in one shelf
  const items = [];
  (data.tracks || []).slice(0, 16).forEach((t) => items.push({ ...t, _kind: "track" }));
  (data.artists || []).slice(0, 6).forEach((a) =>
    items.push({
      artist: a.artist,
      tracks: a.tracks,
      cover: a.artwork,
      explanation: a.explanation,
      _kind: "artist",
    })
  );
  (data.albums || []).slice(0, 6).forEach((a) =>
    items.push({
      artist: a.artist,
      album: a.album,
      tracks: a.tracks,
      cover: a.artwork,
      explanation: a.explanation,
      _kind: "album",
    })
  );
  el.innerHTML = "";
  items.forEach((item) => {
    if (item._kind === "artist") {
      const wrap = document.createElement("div");
      wrap.style.display = "contents";
      renderEntityShelf(el, [item], "artist");
    } else if (item._kind === "album") {
      renderEntityShelf(el, [item], "album");
    } else {
      renderEntityShelf(el, [item], "track");
    }
  });
  // re-render cleanly once
  el.innerHTML = "";
  items.forEach((item) => {
    const tmp = document.createElement("div");
    if (item._kind === "artist") renderEntityShelf(tmp, [item], "artist");
    else if (item._kind === "album") renderEntityShelf(tmp, [item], "album");
    else renderEntityShelf(tmp, [item], "track");
    while (tmp.firstChild) el.appendChild(tmp.firstChild);
  });
  requestAnimationFrame(() => updateShelfNav(el));
}

async function loadHomeCatalog() {
  const favsP = loadFavorites();
  const [artistsRes, albumsRes, tracks] = await Promise.all([
    api("/api/artists?limit=28"),
    api("/api/albums?limit=28"),
    api("/api/library?limit=36"),
  ]);
  await favsP;
  renderEntityShelf($("home-artists"), artistsRes.artists || [], "artist");
  renderEntityShelf($("home-albums"), albumsRes.albums || [], "album");
  loadGamesShelf().catch(console.error);
  loadHomeHero().catch(console.error);
  loadOnThisDay().catch(console.error);
  renderEntityShelf($("home-tracks"), Array.isArray(tracks) ? tracks : [], "track");
  homeHydrated = true;
  wireAllShelves();
  loadHomeFavorites().catch(console.error);
  loadSimilarRecs().catch(console.error);
  ensureLibrary().catch(console.error);
}

async function loadGamesShelf() {
  const games = mergeGameAlbums((await loadGameAlbumKeys()).filter(isGameAlbum));
  const section = $("games-shelf");
  if (section) section.hidden = !games.length;
  renderEntityShelf($("home-games"), games, "album");
}

const HOME_MOODS = ["Фокус", "Эпик", "Ночь", "Джаз", "Спокойно"];

async function startMood(name, btn) {
  btn?.classList.add("busy");
  try {
    const list = (await api("/api/contexts")).contexts || [];
    let ctx = list.find((c) => (c.name || "").toLowerCase() === name.toLowerCase());
    if (!ctx) {
      ctx = await api("/api/contexts", {
        method: "POST",
        body: JSON.stringify({ name, kind: "mood", influence: 1, learning_enabled: true }),
      });
    }
    await startRadio();
    if (sessionId && ctx?.context_id) {
      await api(`/api/contexts/${ctx.context_id}/activate`, {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      });
    }
    toast(`Радио: ${name}`);
  } catch (e) {
    toast(e.message || String(e));
  } finally {
    btn?.classList.remove("busy");
  }
}

async function loadHomeHero() {
  const moods = $("home-moods");
  if (moods && !moods.childElementCount) {
    HOME_MOODS.forEach((name) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mood-chip";
      b.textContent = name;
      b.onclick = () => startMood(name, b);
      moods.appendChild(b);
    });
  }
  const box = $("home-taste");
  if (!box) return;
  const p = await api("/api/profile");
  const top = (p.top_artists || []).slice(0, 4);
  const total = top.reduce((n, a) => n + (a.count || 0), 0);
  if (!total) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML =
    `<div class="taste-kicker">Сейчас в профиле</div>` +
    top
      .map((a) => {
        const pctv = Math.round((100 * a.count) / total);
        return `<div class="taste-row"><span>${escapeHtml(a.artist)}</span><span class="taste-pct">${pctv}%</span>
          <div class="taste-bar"><i style="width:${pctv}%"></i></div></div>`;
      })
      .join("");
}

async function showTips(kind) {
  const path = kind === "new" ? "/api/discover/albums" : "/api/discover/resurfaced";
  const panel = $("tips-panel");
  panel.classList.remove("hidden");
  panel.innerHTML = '<p class="sub">Загрузка…</p>';
  const data = await api(path);
  panel.innerHTML = "";
  if (!data.tips?.length) {
    panel.innerHTML = '<p class="sub">Пусто. Обнови миксы или добавь музыку в библиотеку.</p>';
    return;
  }
  data.tips.forEach((t) => {
    const div = document.createElement("div");
    div.className = "tip";
    const ids = t.track_ids || [];
    div.innerHTML = `<div>
        <h4>${escapeHtml(t.artist || "")} — ${escapeHtml(t.album || "")}</h4>
        <p>${escapeHtml(t.explanation || "")}</p>
      </div>
      <button type="button" class="btn primary">Слушать альбом</button>`;
    div.querySelector("button").onclick = () => {
      if (!ids.length) return;
      playFixed({
        track_ids: ids,
        name: `${t.artist || ""} — ${t.album || "альбом"}`.trim(),
      }).catch((e) => toast(e.message || String(e)));
    };
    panel.appendChild(div);
  });
}

// Library map (Mozgolika "Карта"): the worker job library_map lays the CLAP
// embeddings out with UMAP into [0,1]² and adds mood labels and sound
// neighbours. Everything else is data the player already keeps per profile:
// plays and k-means clusters from /api/library, favourites, and listened
// transitions (sent with the map). The view is a scale plus a pan in CSS px.
const MAP_PLAY_LIMIT = 500;
const MAP_REFRESH_MS = 120000;
const MAP_LAYERS_KEY = "musik_map_layers";
const MAP_LAYERS = [
  ["similar", "Связи звучания"],
  ["transitions", "Мои переходы"],
  ["favorites", "Любимое"],
  ["focus", "Подсветка узла"],
  ["artists", "Цепочки артистов"],
  ["islands", "Подписи островов"],
];
const MAP_LAYERS_DEFAULT = {
  similar: true,
  transitions: true,
  favorites: true,
  focus: true,
  artists: false,
  islands: false,
  heat: false,
};
const MAP_TASTE_KEY = "musik_map_taste";
const MAP_TASTE_DEFAULT = {
  mode: "global",
  colorBy: "mood",
  sizeBy: "plays",
  taste: "all",
  density: 55,
};
// Denser than this many points on screen, neighbour lines are only noise.
const MAP_SIMILAR_MAX = 20000;
// Transitions drawn at once: the strongest of those touching the screen.
const MAP_TRANSITIONS_SHOWN = 250;
const MAP_COVER_START = 1.5;
const MAP_COVER_END = 8;
const MAP_COVER_CACHE_LIMIT = 256;
const libMap = {
  data: null,
  loading: null,
  loadedAt: 0,
  genre: -1,
  lasso: false,
  path: null,
  selected: null,
  zones: [],
  lassoSubtract: false,
  focus: -1,
  focusNbrs: null,
  view: { s: 1, tx: 0, ty: 0 },
  w: 0,
  h: 0,
  dpr: 1,
  dirty: true,
  raf: 0,
  idle: 0,
  pointers: new Map(),
  gesture: null,
  wired: false,
  layers: loadMapLayers(),
  taste: loadMapTaste(),
  localSet: null,
  labelItems: [],
  sprite: null,
  covers: new Map(),
  coverProgress: 0,
  coverTime: 0,
  coverAnimating: false,
  tastePos: null,
  tasteTarget: null,
  tasteTrail: [],
  tasteMoving: false,
};

function loadMapLayers() {
  try {
    const saved = JSON.parse(localStorage.getItem(MAP_LAYERS_KEY) || "null");
    if (saved && typeof saved === "object") return { ...MAP_LAYERS_DEFAULT, ...saved };
  } catch {
    // Storage may be blocked; defaults are fine.
  }
  return { ...MAP_LAYERS_DEFAULT };
}

function saveMapLayers() {
  try {
    localStorage.setItem(MAP_LAYERS_KEY, JSON.stringify(libMap.layers));
  } catch {
    // Not remembered, still applied.
  }
}

function loadMapTaste() {
  try {
    const saved = JSON.parse(localStorage.getItem(MAP_TASTE_KEY) || "null");
    if (saved && typeof saved === "object") return { ...MAP_TASTE_DEFAULT, ...saved };
  } catch {}
  return { ...MAP_TASTE_DEFAULT };
}

function saveMapTaste() {
  try {
    localStorage.setItem(MAP_TASTE_KEY, JSON.stringify(libMap.taste));
  } catch {}
}

function syncMapTasteControls() {
  const t = libMap.taste;
  const set = (id, value) => { const el = $(id); if (el) el.value = value; };
  set("map-mode", t.mode);
  set("map-color-by", t.colorBy);
  set("map-size-by", t.sizeBy);
  set("map-taste", t.taste);
  const density = $("map-density");
  if (density) density.value = String(t.density);
  syncMapDensitySeg();
}

function mapDensityHint(density) {
  if (density <= 25) return "Мало линий: только самые близкие по звучанию соседи.";
  if (density <= 70) return "Обычный граф: у каждого трека несколько похожих связей.";
  return "Много линий: почти все ближайшие соседи — граф гуще.";
}

function syncMapDensitySeg() {
  const density = Number(libMap.taste.density) || 55;
  const nearest = [15, 55, 90].reduce((a, b) => Math.abs(b - density) < Math.abs(a - density) ? b : a);
  document.querySelectorAll("#map-density-seg .map-seg-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.density) === nearest));
  });
  const hint = $("map-density-hint");
  if (hint) hint.textContent = mapDensityHint(density);
}

function drawMapAtmosphere(t) {
  const canvas = $("map-bg");
  if (!canvas || !libMap.w) return;
  const ctx = canvas.getContext("2d");
  const col = mapColors();
  const { w, h, dpr } = libMap;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  const time = (t || performance.now()) * 0.00004;
  const blobs = [
    { x: 0.22 + Math.sin(time) * 0.04, y: 0.28 + Math.cos(time * 0.8) * 0.03, r: 0.42, c: col.accent, a: 0.14 },
    { x: 0.78 + Math.cos(time * 0.7) * 0.05, y: 0.62 + Math.sin(time * 0.9) * 0.04, r: 0.38, c: col.accent2, a: 0.12 },
    { x: 0.52 + Math.sin(time * 1.1) * 0.03, y: 0.82 + Math.cos(time) * 0.02, r: 0.34, c: col.fg, a: 0.05 },
    { x: 0.12 + Math.cos(time * 0.5) * 0.02, y: 0.78, r: 0.28, c: col.accent2, a: 0.07 },
  ];
  for (const b of blobs) {
    const x = b.x * w, y = b.y * h, R = b.r * Math.max(w, h);
    const g = ctx.createRadialGradient(x, y, 0, x, y, R);
    g.addColorStop(0, b.c);
    g.addColorStop(1, "transparent");
    ctx.globalAlpha = b.a;
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, R, 0, Math.PI * 2);
    ctx.fill();
  }

  // Fine drifting dust — constellation feel.
  ctx.fillStyle = col.fg;
  const seed = Math.floor(time * 20);
  for (let i = 0; i < 90; i++) {
    const px = ((i * 97 + seed * 3) % 1000) / 1000 * w;
    const py = ((i * 57 + seed * 5) % 1000) / 1000 * h;
    ctx.globalAlpha = 0.035 + (i % 5) * 0.01;
    ctx.beginPath();
    ctx.arc(px, py, i % 4 === 0 ? 1.4 : 0.8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Soft vignette so the graph sinks into the page.
  const vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.2, w / 2, h / 2, Math.max(w, h) * 0.72);
  vig.addColorStop(0, "transparent");
  vig.addColorStop(1, col.bg);
  ctx.globalAlpha = 0.55;
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = 1;
}

async function loadMapExplore() {
  try {
    const p = await api("/api/profile");
    const lo = Number(p.explore_lo ?? 0.1);
    const hi = Number(p.explore_hi ?? 0.4);
    const mid = Math.round(((lo + hi) / 2) * 100);
    const el = $("map-explore");
    if (el) el.value = String(Math.max(5, Math.min(70, mid)));
    updateMapExploreLabels();
  } catch {}
}

function updateMapExploreLabels() {
  const el = $("map-explore");
  if (!el) return;
  const v = Number(el.value) || 25;
  const val = $("map-explore-val");
  if (val) val.textContent = `${v}%`;
  const hint = $("map-explore-hint");
  if (hint) {
    hint.textContent = v < 20
      ? "Радио держится ближе к уже знакомому"
      : v < 40
        ? "Смесь знакомого и немного нового"
        : "Радио чаще уходит в незнакомое";
  }
}

async function saveMapExplore() {
  const el = $("map-explore");
  if (!el) return;
  const mid = (Number(el.value) || 25) / 100;
  const lo = Math.max(0, Math.min(0.6, +(mid * 0.7).toFixed(2)));
  const hi = Math.max(0.1, Math.min(0.8, +(mid * 1.35).toFixed(2)));
  const data = await api("/api/profile/explore", {
    method: "PUT",
    body: JSON.stringify({ explore_lo: lo, explore_hi: Math.max(hi, lo + 0.05) }),
  });
  const next = Math.round((((data.explore_lo || lo) + (data.explore_hi || hi)) / 2) * 100);
  el.value = String(next);
  updateMapExploreLabels();
  toast("Вкус радио обновлён");
}

function renderMapMoods() {
  const box = $("map-moods");
  if (!box || !libMap.data) return;
  box.replaceChildren();
  const labels = (libMap.data.labels || []).slice(0, 8);
  if (!labels.length) {
    const empty = document.createElement("p");
    empty.className = "map-help";
    empty.textContent = "Настроения появятся после пересчёта карты.";
    box.append(empty);
    return;
  }
  for (const l of labels) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "map-mood";
    b.style.setProperty("--c", l.color || "var(--accent)");
    b.textContent = l.name;
    b.title = "Включить как вкус радио и подсветить на карте";
    b.onclick = () => applyMapMood(l, b).catch((e) => toast(e.message || String(e)));
    box.append(b);
  }
}

async function applyMapMood(label, btn) {
  document.querySelectorAll("#map-moods .map-mood").forEach((el) => el.setAttribute("aria-pressed", "false"));
  btn?.setAttribute("aria-pressed", "true");
  // Visual filter: highlight tracks of this mood on the map.
  if (libMap.data) {
    const set = new Set();
    for (const id of label.track_ids || []) {
      const i = libMap.data.index.get(id);
      if (i !== undefined) set.add(i);
    }
    libMap.zones = [];
    libMap.selected = set.size ? set : null;
    renderMapSelection();
    libMap.dirty = true;
    requestMap();
  }
  // Real taste: create/activate mood context for radio.
  const list = (await api("/api/contexts")).contexts || [];
  let ctx = list.find((c) => (c.name || "").toLowerCase() === String(label.name || "").toLowerCase());
  if (!ctx) {
    ctx = await api("/api/contexts", {
      method: "POST",
      body: JSON.stringify({
        name: label.name,
        kind: "mood",
        influence: 1,
        learning_enabled: true,
        seeds: { schema_version: 1, tracks: (label.track_ids || []).slice(0, 40) },
      }),
    });
  }
  if (!sessionId) await startRadio().catch(() => {});
  if (sessionId && ctx?.context_id) {
    await api(`/api/contexts/${ctx.context_id}/activate`, {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId }),
    });
  }
  toast(`Вкус: ${label.name}`);
}

async function mapSelectionToTaste() {
  const ids = mapSelectionIds(false);
  if (!ids.length) {
    toast("Сначала выдели область на карте");
    return;
  }
  const name = `С карты · ${ids.length}`;
  const ctx = await api("/api/contexts", {
    method: "POST",
    body: JSON.stringify({
      name,
      kind: "mood",
      influence: 1.2,
      learning_enabled: true,
      seeds: { schema_version: 1, tracks: ids.slice(0, 60) },
    }),
  });
  if (!sessionId) await startRadio().catch(() => {});
  if (sessionId && ctx?.context_id) {
    await api(`/api/contexts/${ctx.context_id}/activate`, {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId }),
    });
  }
  toast(`Вкус из выделения: ${ids.length} треков`);
}

function refreshMapLocalSet() {
  const d = libMap.data;
  if (!d || libMap.taste.mode !== "local") {
    libMap.localSet = null;
    return;
  }
  const seed = current ? d.index.get(current.id) : (libMap.focus >= 0 ? libMap.focus : undefined);
  if (seed === undefined) {
    libMap.localSet = null;
    return;
  }
  const set = new Set([seed]);
  if (d.k) {
    for (let j = 0; j < d.k; j++) {
      const t = d.nbrs[seed * d.k + j];
      if (t >= 0) set.add(t);
    }
  }
  for (const [a, b] of d.trans) {
    if (a === seed) set.add(b);
    if (b === seed) set.add(a);
  }
  libMap.localSet = set;
}

function mapVisible() {
  const el = $("lib-map");
  return !!el && !el.hidden && !!$("view-library")?.classList.contains("active");
}

function noteMapListen(track) {
  if (!track?.id || !libMap.data) return;
  const i = libMap.data.index.get(Number(track.id));
  if (i === undefined) return;
  const x = libMap.data.xs[i];
  const y = libMap.data.ys[i];
  const prev = libMap.tasteTrail[libMap.tasteTrail.length - 1];
  if (!prev || prev.id !== track.id) {
    libMap.tasteTrail.push({ x, y, id: track.id, at: performance.now() });
    if (libMap.tasteTrail.length > 28) libMap.tasteTrail.shift();
  }
  libMap.tasteTarget = { x, y, i };
  if (!libMap.tastePos) libMap.tastePos = { x, y };
  libMap.tasteMoving = true;
  if (mapVisible()) mapSoftFollow(x, y);
}

function mapSoftFollow(wx, wy) {
  if (!libMap.w || !libMap.h) return;
  const [sx, sy] = mapToScreen(wx, wy);
  const mx = libMap.w * 0.42;
  const my = libMap.h * 0.5;
  const dx = sx - mx;
  const dy = sy - my;
  const reach = Math.min(libMap.w, libMap.h) * 0.3;
  if (Math.hypot(dx, dy) < reach) return;
  libMap.view.tx -= dx * 0.32;
  libMap.view.ty -= dy * 0.32;
  libMap.dirty = true;
}

function mapTasteHome() {
  const d = libMap.data;
  if (!d?.ids.length) return null;
  let sx = 0, sy = 0, w = 0;
  for (let i = 0; i < d.ids.length; i++) {
    const weight = (d.plays[i] || 0) + (favoriteIds.has(d.ids[i]) ? 4 : 0);
    if (weight <= 0) continue;
    sx += d.xs[i] * weight;
    sy += d.ys[i] * weight;
    w += weight;
  }
  if (w < 1) return null;
  return [sx / w, sy / w];
}

function updateMapTastePos(dt) {
  if (!libMap.tasteTarget) {
    libMap.tasteMoving = false;
    return false;
  }
  if (!libMap.tastePos) {
    libMap.tastePos = { x: libMap.tasteTarget.x, y: libMap.tasteTarget.y };
    libMap.tasteMoving = false;
    return true;
  }
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const k = reduce ? 1 : (1 - Math.exp(-(dt || 16) / 260));
  libMap.tastePos.x += (libMap.tasteTarget.x - libMap.tastePos.x) * k;
  libMap.tastePos.y += (libMap.tasteTarget.y - libMap.tastePos.y) * k;
  const dist = Math.hypot(libMap.tasteTarget.x - libMap.tastePos.x, libMap.tasteTarget.y - libMap.tastePos.y);
  libMap.tasteMoving = dist > 0.0008;
  return true;
}

function drawMapTasteCursor(ctx, t) {
  const col = mapColors();
  const home = mapTasteHome();
  if (home) {
    const [hx, hy] = mapToScreen(home[0], home[1]);
    const pulse = 0.5 + 0.5 * Math.sin((t || 0) * 0.0015);
    ctx.globalAlpha = 0.1 + 0.06 * pulse;
    ctx.fillStyle = col.accent2;
    ctx.beginPath();
    ctx.arc(hx, hy, 26 + pulse * 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = col.accent2;
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.arc(hx, hy, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.75;
    ctx.fillStyle = col.fg;
    ctx.font = "600 10px var(--font, sans-serif)";
    ctx.textAlign = "center";
    ctx.fillText("вкус", hx, hy - 18);
  }

  const trail = libMap.tasteTrail;
  if (trail.length > 1) {
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = col.accent;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    trail.forEach((p, k) => {
      const [x, y] = mapToScreen(p.x, p.y);
      if (k) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    ctx.globalAlpha = 0.28;
    ctx.stroke();
    for (let k = 0; k < trail.length; k++) {
      const [x, y] = mapToScreen(trail[k].x, trail[k].y);
      ctx.globalAlpha = 0.12 + 0.55 * (k / (trail.length - 1));
      ctx.fillStyle = col.accent;
      ctx.beginPath();
      ctx.arc(x, y, 2.2 + 2.2 * (k / (trail.length - 1)), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (libMap.tastePos) {
    const [px, py] = mapToScreen(libMap.tastePos.x, libMap.tastePos.y);
    const phase = ((t || 0) % 1800) / 1800;
    const g = ctx.createRadialGradient(px, py, 0, px, py, 34);
    g.addColorStop(0, col.accent);
    g.addColorStop(1, "transparent");
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(px, py, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = col.accent;
    ctx.beginPath();
    ctx.arc(px, py, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1 - phase;
    ctx.strokeStyle = col.fg;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(px, py, 8 + phase * 16, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = col.fg;
    ctx.font = "600 10px var(--font, sans-serif)";
    ctx.textAlign = "center";
    ctx.fillText("сейчас", px, py + 22);
  }
  ctx.globalAlpha = 1;
  ctx.textAlign = "start";
}

function prepareMap(d) {
  const pts = d.points || [];
  const n = pts.length;
  const k = pts.reduce((m, p) => Math.max(m, p.length - 4), 0);
  const out = {
    ready: !!d.ready,
    total: d.total || 0,
    genres: d.genres || [],
    labels: d.labels || [],
    ids: new Array(n),
    xs: new Float32Array(n),
    ys: new Float32Array(n),
    gs: new Int16Array(n),
    index: new Map(),
    k,
    nbrs: new Int32Array(n * k).fill(-1),
    trans: [],
    maxTrans: 0,
    bbox: [0, 0, 1, 1],
    plays: new Float32Array(n),
    maxPlays: 0,
    clusters: new Int16Array(n).fill(-1),
    artists: new Array(n).fill(""),
    artwork: new Array(n).fill(""),
    artistGroups: [],
    islands: [],
  };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  pts.forEach(([id, x, y, g], i) => {
    out.ids[i] = id;
    out.xs[i] = x;
    out.ys[i] = y;
    out.gs[i] = g;
    out.index.set(id, i);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  });
  if (n) out.bbox = [x0, y0, x1, y1];
  pts.forEach((p, i) => {
    for (let j = 0; j < k; j++) {
      const t = p[4 + j] >= 0 ? out.index.get(p[4 + j]) : undefined;
      if (t !== undefined) out.nbrs[i * k + j] = t;
    }
  });
  for (const [from, to, count] of d.transitions || []) {
    const a = out.index.get(from);
    const b = out.index.get(to);
    if (a === undefined || b === undefined) continue;
    out.trans.push([a, b, count]);
    out.maxTrans = Math.max(out.maxTrans, count);
  }
  return out;
}

// Per-profile data from /api/library: plays, clusters and artists. Rerun
// whenever the library reloads; the layout itself does not change.
function joinMapProfile(d) {
  const byId = new Map(library.map((t) => [t.id, t]));
  const groups = new Map();
  d.maxPlays = 0;
  for (let i = 0; i < d.ids.length; i++) {
    const t = byId.get(d.ids[i]);
    d.plays[i] = t?.plays || 0;
    d.clusters[i] = t && t.cluster_id >= 0 ? t.cluster_id : -1;
    d.artists[i] = (t?.artist || "").trim();
    d.artwork[i] = t?.artwork || "";
    d.maxPlays = Math.max(d.maxPlays, d.plays[i]);
    const key = d.artists[i].toLowerCase();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  d.artistGroups = [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => g.sort((a, b) => d.xs[a] - d.xs[b]));
  d.islands = mapIslands(d);
}

function mapDensestSpot(d, members) {
  // The densest point of a sample, then the mean of the members around it, so
  // a cluster split over two islands is labelled on its main part.
  const step = Math.max(1, Math.floor(members.length / 300));
  const sample = members.filter((_, k) => k % step === 0);
  let best = sample[0];
  let bestN = -1;
  for (const a of sample) {
    let near = 0;
    for (const b of sample) if (Math.hypot(d.xs[a] - d.xs[b], d.ys[a] - d.ys[b]) < 0.06) near++;
    if (near > bestN) {
      bestN = near;
      best = a;
    }
  }
  let sx = 0, sy = 0, m = 0;
  for (const i of members) {
    if (Math.hypot(d.xs[i] - d.xs[best], d.ys[i] - d.ys[best]) > 0.1) continue;
    sx += d.xs[i];
    sy += d.ys[i];
    m++;
  }
  return [sx / m, sy / m];
}

// Islands are the existing k-means clusters (features.cluster_id): labelled
// with their main genre and their "capital", the artist played most there.
function mapIslands(d) {
  const by = new Map();
  for (let i = 0; i < d.ids.length; i++) {
    const c = d.clusters[i];
    if (c < 0) continue;
    if (!by.has(c)) by.set(c, []);
    by.get(c).push(i);
  }
  const minSize = Math.max(d.ids.length < 200 ? 4 : 8, d.ids.length * (d.ids.length < 200 ? 0.015 : 0.02));
  const islands = [];
  for (const members of by.values()) {
    if (members.length < minSize) continue;
    const genreCount = new Map();
    const artistPlays = new Map();
    const artistTracks = new Map();
    for (const i of members) {
      if (d.gs[i] >= 0) genreCount.set(d.gs[i], (genreCount.get(d.gs[i]) || 0) + 1);
      const a = d.artists[i];
      if (!a) continue;
      artistPlays.set(a, (artistPlays.get(a) || 0) + d.plays[i]);
      artistTracks.set(a, (artistTracks.get(a) || 0) + 1);
    }
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0];
    const g = top(genreCount);
    const genre = g && g[1] >= members.length * 0.25 ? d.genres[g[0]] : "";
    const played = top(artistPlays);
    const most = top(artistTracks);
    const artist = played && played[1] > 0 ? played[0] : most && most[1] >= 3 ? most[0] : "";
    if (!genre && !artist) continue;
    const [x, y] = mapDensestSpot(d, members);
    const order = [...members].sort((a, b) => d.plays[b] - d.plays[a]);
    islands.push({ x, y, genre, artist, ids: order.map((i) => d.ids[i]) });
  }
  return islands;
}

async function loadLibraryMap() {
  libMap.loading ||= api("/api/library/map")
    .then((d) => {
      libMap.data = prepareMap(d);
      joinMapProfile(libMap.data);
      libMap.loadedAt = Date.now();
      libMap.selected = null;
      libMap.zones = [];
      libMap.focus = -1;
      renderMapChrome();
    })
    .finally(() => {
      libMap.loading = null;
    });
  return libMap.loading;
}

async function showLibraryMap() {
  wireLibraryMap();
  syncMapTasteControls();
  refreshMapLocalSet();
  const stale = Date.now() - libMap.loadedAt > MAP_REFRESH_MS;
  if (!libMap.data || stale) {
    try {
      if (libMap.data) loadLibraryMap().catch(console.error);
      else await loadLibraryMap();
    } catch (e) {
      const empty = $("map-empty");
      empty.hidden = false;
      empty.textContent = `Не удалось загрузить карту: ${e.message || e}`;
      return;
    }
  } else {
    // Plays may have changed since the map came in.
    joinMapProfile(libMap.data);
    renderMapChrome();
  }
  resizeMap();
}

function renderMapChrome() {
  const d = libMap.data;
  if (!d || !$("lib-map")) return;
  const n = d.ids.length;
  const empty = $("map-empty");
  empty.hidden = n > 0;
  empty.textContent = !d.ready
    ? "Граф ещё строится — подожди пересчёт или задачу «Карта библиотеки»."
    : "Пока пусто: нужны эмбеддинги треков.";

  const meta = $("map-panel-meta");
  if (meta) meta.textContent = n ? `${n.toLocaleString("ru-RU")} узлов` : "";

  const select = $("map-genre");
  const keep = select.value;
  select.innerHTML = '<option value="">Все</option>';
  d.genres.forEach((g, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = g;
    select.appendChild(opt);
  });
  select.value = keep && +keep < d.genres.length ? keep : "";
  libMap.genre = select.value === "" ? -1 : +select.value;
  select.disabled = !d.genres.length;

  syncMapTasteControls();
  refreshMapLocalSet();
  renderMapLayers();
  renderMapLabels();
  renderMapMoods();
  renderMapSelection();
  loadMapExplore().catch(() => {});
  libMap.dirty = true;
  requestMap();
}

function renderMapLayers() {
  const box = $("map-layers");
  if (!box) return;
  const d = libMap.data;
  const unavailable = {
    favorites: !favoriteIds.size && "В избранном пусто",
    transitions: !d.trans.length && "Переходов пока нет",
    similar: !d.k && "Связи появятся после пересчёта",
    artists: !d.artistGroups.length && "Нет артистов с несколькими треками",
    islands: !d.islands.length && "Острова появятся после пересчёта",
  };
  box.innerHTML = "";
  for (const [key, name] of MAP_LAYERS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "map-chip";
    b.textContent = name;
    b.setAttribute("aria-pressed", String(!!libMap.layers[key]));
    if (unavailable[key]) {
      b.disabled = true;
      b.title = unavailable[key];
    }
    b.onclick = () => {
      libMap.layers[key] = !libMap.layers[key];
      saveMapLayers();
      b.setAttribute("aria-pressed", String(libMap.layers[key]));
      if (key === "islands") renderMapLabels();
      libMap.dirty = true;
      requestMap();
    };
    box.appendChild(b);
  }
}

function playMapIds(ids, name) {
  return playFixed({ track_ids: ids.slice(0, MAP_PLAY_LIMIT), name }).catch((e) => toast(e.message || String(e)));
}

const MAP_ZONE_MIN = 8;

async function playZoneRadio() {
  const ids = mapSelectionIds(false);
  if (ids.length < MAP_ZONE_MIN) {
    toast(`Для радио нужно хотя бы ${MAP_ZONE_MIN} треков — обведи шире или нажми «Играть»`);
    return;
  }
  await startRadio({ allow_track_ids: ids });
  toast("Радио только из выделенных зон");
}

function renderMapLabels() {
  const d = libMap.data;
  const box = $("map-labels");
  box.innerHTML = "";
  libMap.labelItems = [];
  // Moods go down first; island labels fill the room that is left.
  const add = (el, x, y, rank) => {
    box.appendChild(el);
    libMap.labelItems.push({ el, x, y, rank });
  };
  if (libMap.layers.islands) {
    for (const isl of d.islands) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "map-island";
      b.innerHTML = `${isl.genre ? `<b>${escapeHtml(isl.genre)}</b>` : ""}${isl.artist ? `<span>${escapeHtml(isl.artist)}</span>` : ""}`;
      const title = isl.genre || isl.artist;
      b.title = `Включить остров «${title}» — ${isl.ids.length} ${ruPlural(isl.ids.length, "трек", "трека", "треков")}, сначала любимые`;
      b.onclick = () => playMapIds(isl.ids, `Карта · ${title}`);
      add(b, isl.x, isl.y, 1);
    }
  }
  for (const l of d.labels) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "map-label";
    b.style.setProperty("--c", l.color);
    b.textContent = l.name;
    b.title = `Включить «${l.name}» — ${l.track_ids.length} ${ruPlural(l.track_ids.length, "трек", "трека", "треков")}`;
    b.onclick = () => playMapIds(l.track_ids, `Карта · ${l.name}`);
    add(b, l.x, l.y, 0);
  }
}

function resizeMap() {
  const stage = $("map-stage");
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  libMap.w = rect.width;
  libMap.h = rect.height;
  libMap.dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (const c of [$("map-bg"), $("map-canvas"), $("map-overlay")]) {
    if (!c) continue;
    c.width = Math.round(rect.width * libMap.dpr);
    c.height = Math.round(rect.height * libMap.dpr);
  }
  libMap.dirty = true;
  requestMap();
}

// The view fits the points' bounding box, so a wide map fills a wide screen.
function mapFrame() {
  const n = libMap.data?.ids.length || 0;
  const [x0, y0, x1, y1] = libMap.data?.bbox || [0, 0, 1, 1];
  // Small libraries: keep a wider frame so a tight UMAP clump does not look
  // like a lonely speck in the middle of nowhere.
  const minSpan = n > 0 && n < 220 ? 0.16 : n < 600 ? 0.09 : 0.05;
  const pad = n > 0 && n < 220 ? 84 : n < 600 ? 64 : 48;
  const bw = Math.max(x1 - x0, minSpan);
  const bh = Math.max(y1 - y0, minSpan);
  const base = Math.min((libMap.w - pad) / bw, (libMap.h - pad) / bh);
  return { b: Math.max(base, 1) * libMap.view.s, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

function mapToScreen(x, y) {
  const { b, cx, cy } = mapFrame();
  return [(x - cx) * b + libMap.w / 2 + libMap.view.tx, (y - cy) * b + libMap.h / 2 + libMap.view.ty];
}

function mapToWorld(px, py) {
  const { b, cx, cy } = mapFrame();
  return [(px - libMap.w / 2 - libMap.view.tx) / b + cx, (py - libMap.h / 2 - libMap.view.ty) / b + cy];
}

function mapZoomAt(px, py, k) {
  const [wx, wy] = mapToWorld(px, py);
  libMap.view.s = Math.min(40, Math.max(0.6, libMap.view.s * k));
  const [nx, ny] = mapToScreen(wx, wy);
  libMap.view.tx += px - nx;
  libMap.view.ty += py - ny;
  libMap.dirty = true;
  requestMap();
}

function mapPointRadius() {
  const n = libMap.data?.ids.length || 0;
  const boost = n > 0 && n < 180 ? 1.7 : n < 450 ? 1.3 : 1;
  return Math.min(10, Math.max(2.8, 2.35 * Math.sqrt(libMap.view.s) * boost));
}

function mapCoverTarget(scale) {
  const p = Math.max(0, Math.min(1, Math.log(scale / MAP_COVER_START) / Math.log(MAP_COVER_END / MAP_COVER_START)));
  return p * p * (3 - 2 * p);
}

function mapHighlighted(i) {
  if (libMap.selected) return libMap.selected.has(i);
  if (libMap.genre >= 0 && libMap.data.gs[i] !== libMap.genre) return false;
  if (libMap.localSet) return libMap.localSet.has(i);
  return null;
}

function mapGenrePalette(n) {
  const hues = [18, 42, 160, 198, 268, 320, 8, 72];
  return Array.from({ length: n }, (_, i) => `hsl(${hues[i % hues.length]} 42% 62%)`);
}

function mapFamiliarity(i) {
  const d = libMap.data;
  const plays = d.plays[i] || 0;
  const fav = favoriteIds.has(d.ids[i]);
  if (libMap.taste.taste === "familiar") return fav || plays > 0 ? 1 : 0.18;
  if (libMap.taste.taste === "fresh") return fav || plays > 2 ? 0.22 : 1;
  return 1;
}

function mapNodeRadius(i, base) {
  const d = libMap.data;
  const mode = libMap.taste.sizeBy;
  if (mode === "favorites" && favoriteIds.has(d.ids[i])) return base * 1.55;
  if (mode === "plays" && d.maxPlays > 0) {
    const k = Math.log1p(d.plays[i]) / Math.log1p(d.maxPlays);
    return base * (0.75 + 1.1 * k);
  }
  return base;
}

function mapColors() {
  const css = getComputedStyle(document.body);
  const c = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  return {
    muted: c("--muted", "#9a968e"),
    fg: c("--fg", "#ece8e1"),
    bg: c("--bg", "#12131a"),
    accent: c("--accent", "#e8a33d"),
    accent2: c("--accent2", "#5fb3a8"),
  };
}

// A soft round brush for the heat layer, recoloured with the theme accent.
function mapHeatSprite(color) {
  if (libMap.sprite?.color === color) return libMap.sprite.canvas;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, color);
  grad.addColorStop(1, "transparent");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  libMap.sprite = { color, canvas: c };
  return c;
}

// Only request covers for visible, non-overlapping points at close zoom.
function mapCover(url) {
  let entry = libMap.covers.get(url);
  if (entry) return entry;
  const img = new Image();
  entry = { img, ready: false };
  libMap.covers.set(url, entry);
  while (libMap.covers.size > MAP_COVER_CACHE_LIMIT) {
    libMap.covers.delete(libMap.covers.keys().next().value);
  }
  img.onload = () => { entry.ready = true; entry.readyAt = performance.now(); libMap.dirty = true; requestMap(); };
  img.onerror = () => { entry.failed = true; };
  img.src = thumbURL(url, 96);
  return entry;
}

function drawMapLayer(t) {
  const d = libMap.data;
  const ctx = $("map-canvas").getContext("2d");
  const col = mapColors();
  const { w, h, dpr, layers } = libMap;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  // Leave the canvas clear: atmosphere lives on #map-bg underneath.

  const n = d.ids.length;
  const sx = new Float32Array(n);
  const sy = new Float32Array(n);
  const baseR = mapPointRadius();
  const margin = Math.max(18, baseR * 4);
  for (let i = 0; i < n; i++) [sx[i], sy[i]] = mapToScreen(d.xs[i], d.ys[i]);
  const off = (i, m = margin) => sx[i] < -m || sy[i] < -m || sx[i] > w + m || sy[i] > h + m;
  const visible = (i) => mapHighlighted(i) !== false;

  const moodColor = new Array(n);
  if (libMap.taste.colorBy === "mood") {
    for (const l of d.labels) {
      for (const id of l.track_ids || []) {
        const i = d.index.get(id);
        if (i !== undefined && !moodColor[i]) moodColor[i] = l.color;
      }
    }
    // Labels only carry a mix-sized sample; paint the rest by nearest mood island.
    if (d.labels.length) {
      for (let i = 0; i < n; i++) {
        if (moodColor[i]) continue;
        let best = null, bestD = Infinity;
        for (const l of d.labels) {
          const dd = (d.xs[i] - l.x) ** 2 + (d.ys[i] - l.y) ** 2;
          if (dd < bestD) { bestD = dd; best = l.color; }
        }
        if (best) moodColor[i] = best;
      }
    }
  }
  const genreColors = libMap.taste.colorBy === "genre" ? mapGenrePalette(d.genres.length || 1) : null;
  const nodeColor = (i) => {
    if (libMap.taste.colorBy === "mood" && moodColor[i]) return moodColor[i];
    if (genreColors && d.gs[i] >= 0) return genreColors[d.gs[i]];
    return col.muted;
  };

  // Edges first — Obsidian graph style.
  const density = Math.max(0, Math.min(1, (libMap.taste.density || 0) / 100));
  // Tiny graphs look nicer with fewer lines even at the same UI density.
  const densityScale = n < 140 ? 0.55 : n < 320 ? 0.75 : 1;
  const maxNbr = d.k ? Math.max(0, Math.ceil(d.k * density * densityScale)) : 0;
  if (layers.similar && maxNbr && density > 0) {
    ctx.lineCap = "round";
    ctx.strokeStyle = col.fg;
    ctx.lineWidth = n < 220 ? 1.15 : 1;
    ctx.beginPath();
    let strokes = 0;
    for (let i = 0; i < n; i++) {
      if (!visible(i) || off(i)) continue;
      for (let j = 0; j < maxNbr; j++) {
        const t = d.nbrs[i * d.k + j];
        if (t < i || t < 0 || !visible(t)) continue;
        ctx.moveTo(sx[i], sy[i]);
        ctx.lineTo(sx[t], sy[t]);
        strokes++;
      }
    }
    ctx.globalAlpha = strokes > 8000 ? 0.04 : n < 220 ? 0.12 : 0.075;
    ctx.stroke();
  }

  if (layers.artists) {
    ctx.strokeStyle = col.accent2;
    ctx.globalAlpha = 0.14;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    for (const g of d.artistGroups) {
      if (!g.some(visible)) continue;
      ctx.moveTo(sx[g[0]], sy[g[0]]);
      for (let k = 1; k < g.length; k++) ctx.lineTo(sx[g[k]], sy[g[k]]);
    }
    ctx.stroke();
  }

  if (layers.transitions && d.trans.length) {
    let left = MAP_TRANSITIONS_SHOWN;
    const lmax = Math.log1p(d.maxTrans || 1);
    ctx.strokeStyle = col.accent;
    for (const [a, b, c] of d.trans) {
      if (!visible(a) || !visible(b)) continue;
      if (off(a) && off(b)) continue;
      if (left-- <= 0) break;
      const k = Math.log1p(c) / lmax;
      ctx.globalAlpha = 0.05 + 0.22 * k;
      ctx.lineWidth = 0.7 + 1.4 * k;
      mapArc(ctx, sx[a], sy[a], sx[b], sy[b]);
    }
  }

  // Soft node glow then core — like Obsidian nodes.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      if (!visible(i) || off(i)) continue;
      const hl = mapHighlighted(i);
      const fam = mapFamiliarity(i);
      if (fam < 0.05) continue;
      const color = nodeColor(i);
      const rr = mapNodeRadius(i, baseR);
      const fav = layers.favorites && favoriteIds.has(d.ids[i]);
      if (pass === 0) {
        const glow = rr * (fav ? 3.2 : 2.4);
        const g = ctx.createRadialGradient(sx[i], sy[i], 0, sx[i], sy[i], glow);
        g.addColorStop(0, color);
        g.addColorStop(1, "transparent");
        ctx.globalAlpha = (hl === false ? 0.03 : 0.16) * fam;
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], glow, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalAlpha = (hl === false ? 0.12 : hl === true ? 0.98 : 0.82) * fam;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], fav ? rr + 0.8 : rr, 0, Math.PI * 2);
        ctx.fill();
        if (fav) {
          ctx.globalAlpha = 0.7 * fam;
          ctx.strokeStyle = col.fg;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }
  }

  libMap.coverAnimating = false;
  if (libMap.coverProgress > 0) {
    const size = Math.min(44, 34 + Math.max(0, Math.log2(libMap.view.s / MAP_COVER_END)) * 4);
    const occupied = [];
    for (let i = 0; i < n; i++) {
      if (!d.artwork[i] || !visible(i) || off(i, size / 2) || mapHighlighted(i) === false) continue;
      const x = sx[i] - size / 2, y = sy[i] - size / 2;
      if (occupied.some((p) => Math.abs(p[0] - x) < size + 3 && Math.abs(p[1] - y) < size + 3)) continue;
      if (occupied.length >= 80) break;
      occupied.push([x, y]);
      const cover = mapCoverTarget(libMap.view.s) > 0 ? mapCover(d.artwork[i]) : libMap.covers.get(d.artwork[i]);
      if (!cover?.ready) continue;
      const fade = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : Math.min(1, Math.max(0, (t - cover.readyAt) / 250));
      if (fade < 1) libMap.coverAnimating = true;
      const progress = libMap.coverProgress * fade * mapFamiliarity(i);
      const radius = mapNodeRadius(i, baseR) + (size / 2 - baseR) * progress;
      const side = Math.min(cover.img.naturalWidth, cover.img.naturalHeight);
      if (!side) continue;
      ctx.save();
      ctx.globalAlpha = progress;
      ctx.beginPath();
      ctx.arc(sx[i], sy[i], radius, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(cover.img, (cover.img.naturalWidth - side) / 2, (cover.img.naturalHeight - side) / 2, side, side,
        sx[i] - radius, sy[i] - radius, radius * 2, radius * 2);
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;
}

// Curved, so A→B and B→A stay two visible lines.
function mapArc(ctx, ax, ay, bx, by) {
  const mx = (ax + bx) / 2 - (by - ay) * 0.18;
  const my = (ay + by) / 2 + (bx - ax) * 0.18;
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.quadraticCurveTo(mx, my, bx, by);
  ctx.stroke();
}

// Labels are DOM buttons over the canvas. Each tries its own spot, then one
// step below, above or to a side. A label with no room that close is hidden
// rather than pushed away from its points; zooming in brings it back.
function placeMapLabels() {
  const placed = [];
  const items = libMap.labelItems.map((it) => {
    const [sx, sy] = mapToScreen(it.x, it.y);
    return { ...it, sx, sy, bw: it.el.offsetWidth, bh: it.el.offsetHeight };
  });
  items.sort((a, b) => a.rank - b.rank || a.sy - b.sy);
  const hits = (x, y, it) =>
    placed.some((p) => x < p.x + p.bw + 4 && p.x < x + it.bw + 4 && y < p.y + p.bh + 4 && p.y < y + it.bh + 4);
  for (const it of items) {
    const cx = it.sx - it.bw / 2;
    const cy = it.sy - it.bh / 2;
    const dy = it.bh + 4;
    const dx = it.bw / 2 + 6;
    let spot = null;
    for (const [ox, oy] of [[0, 0], [0, dy], [0, -dy], [dx, 0], [-dx, 0], [dx, dy], [-dx, dy], [dx, -dy], [-dx, -dy]]) {
      const x = cx + ox;
      const y = cy + oy;
      const inside = x >= 4 && y >= 4 && x + it.bw <= libMap.w - 4 && y + it.bh <= libMap.h - 4;
      if (inside && !hits(x, y, it)) {
        spot = [x, y];
        break;
      }
    }
    it.el.style.visibility = spot ? "" : "hidden";
    if (!spot) continue;
    placed.push({ x: spot[0], y: spot[1], bw: it.bw, bh: it.bh });
    it.el.style.transform = `translate(${Math.round(spot[0])}px, ${Math.round(spot[1])}px)`;
  }
}

// Points go on the base canvas (redrawn only when the view changes); the
// focused track's links, the lasso and the now-playing pulse go on an overlay
// above the labels.
function drawMapFrame(t) {
  const d = libMap.data;
  if (libMap.dirty) {
    drawMapLayer(t);
    placeMapLabels();
    libMap.dirty = false;
  }
  const overlay = $("map-overlay");
  const ctx = overlay.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.setTransform(libMap.dpr, 0, 0, libMap.dpr, 0, 0);
  const col = mapColors();
  const r = mapPointRadius();

  const f = libMap.focus;
  if (f >= 0 && libMap.layers.focus) {
    // Dim the field so the focused node and its edges read like a local graph.
    ctx.globalAlpha = 0.62;
    ctx.fillStyle = col.bg;
    ctx.fillRect(0, 0, libMap.w, libMap.h);
    const [fx, fy] = mapToScreen(d.xs[f], d.ys[f]);
    const ends = [];
    ctx.lineWidth = 1.6;
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = col.accent2;
    const nbrs = d.k ? Array.from(d.nbrs.subarray(f * d.k, f * d.k + d.k)) : libMap.focusNbrs || [];
    for (const nb of nbrs) {
      if (nb < 0) continue;
      const [x, y] = mapToScreen(d.xs[nb], d.ys[nb]);
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.lineTo(x, y);
      ctx.stroke();
      ends.push([x, y, col.accent2]);
    }
    ctx.strokeStyle = col.accent;
    for (const [a, b] of d.trans) {
      if (a !== f && b !== f) continue;
      const o = a === f ? b : a;
      const [x, y] = mapToScreen(d.xs[o], d.ys[o]);
      const [ax, ay, bx, by] = a === f ? [fx, fy, x, y] : [x, y, fx, fy];
      mapArc(ctx, ax, ay, bx, by);
      ends.push([x, y, col.accent]);
    }
    for (const [x, y, c] of ends) {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(x, y, r + 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = col.fg;
    ctx.beginPath();
    ctx.arc(fx, fy, r + 2, 0, Math.PI * 2);
    ctx.fill();
  }

  drawMapZones(ctx, col);

  if (libMap.path && libMap.path.length > 1) {
    ctx.beginPath();
    libMap.path.forEach(([x, y], k) => {
      const [px, py] = mapToScreen(x, y);
      if (k) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
    });
    ctx.closePath();
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = col.accent;
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = col.accent;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const i = current ? d.index.get(current.id) : undefined;
  if (i !== undefined) {
    const [px, py] = mapToScreen(d.xs[i], d.ys[i]);
    const phase = (t % 1600) / 1600;
    ctx.fillStyle = col.accent;
    ctx.strokeStyle = col.accent;
    ctx.globalAlpha = 0.3;
    ctx.beginPath();
    ctx.arc(px, py, r + 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1 - phase;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(px, py, r + 4 + phase * 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(px, py, r + 1.5, 0, Math.PI * 2);
    ctx.fill();
  }
  drawMapTasteCursor(ctx, t);
  ctx.globalAlpha = 1;
  return i !== undefined || libMap.tasteMoving || !!libMap.tastePos;
}

function drawMapZones(ctx, col) {
  const zones = libMap.zones || [];
  for (const zone of zones) {
    if (!zone.poly || zone.poly.length < 3) continue;
    ctx.beginPath();
    zone.poly.forEach(([x, y], k) => {
      const [px, py] = mapToScreen(x, y);
      if (k) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
    });
    ctx.closePath();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = col.accent;
    ctx.fill();
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = col.accent;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function mapTick(t) {
  libMap.raf = 0;
  if (!mapVisible() || !libMap.data || !libMap.w) {
    clearTimeout(libMap.idle);
    libMap.idle = 0;
    return;
  }
  if (libMap.taste.mode === "local") {
    const seed = current ? libMap.data.index.get(current.id) : undefined;
    if (seed !== libMap._localSeed) {
      libMap._localSeed = seed;
      refreshMapLocalSet();
      libMap.dirty = true;
    }
  }
  drawMapAtmosphere(t);
  const target = mapCoverTarget(libMap.view.s);
  const elapsed = libMap.coverTime ? Math.min(50, t - libMap.coverTime) : 16;
  libMap.coverTime = t;
  updateMapTastePos(elapsed);
  const previous = libMap.coverProgress;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) libMap.coverProgress = target;
  else {
    libMap.coverProgress += (target - libMap.coverProgress) * (1 - Math.exp(-elapsed / 110));
    if (Math.abs(target - libMap.coverProgress) < 0.005) libMap.coverProgress = target;
  }
  if (previous !== libMap.coverProgress || libMap.coverAnimating) libMap.dirty = true;
  const pulsing = drawMapFrame(t);
  // Animate only while something moves; otherwise look for a track change twice a second.
  if (pulsing || libMap.path || libMap.coverProgress !== target || libMap.coverAnimating || libMap.tasteMoving) {
    libMap.raf = requestAnimationFrame(mapTick);
  } else {
    // Quiet graph: keep atmosphere alive, but not at full 60fps.
    libMap.idle = setTimeout(() => requestMap(), 40);
  }
}

function requestMap() {
  if (libMap.raf) return;
  clearTimeout(libMap.idle);
  libMap.idle = 0;
  libMap.raf = requestAnimationFrame(mapTick);
}

function mapPointerPos(e) {
  const rect = $("map-canvas").getBoundingClientRect();
  return [e.clientX - rect.left, e.clientY - rect.top];
}

function mapHit(px, py) {
  const d = libMap.data;
  let best = -1;
  let bestD = Math.max(16, mapPointRadius() + 8, 24 * libMap.coverProgress) ** 2;
  for (let i = 0; i < d.ids.length; i++) {
    if (mapHighlighted(i) === false) continue;
    const [sx, sy] = mapToScreen(d.xs[i], d.ys[i]);
    const dd = (sx - px) ** 2 + (sy - py) ** 2;
    if (dd < bestD) {
      bestD = dd;
      best = i;
    }
  }
  return best;
}

let libraryById = null;
function mapTrackInfo(id) {
  if (!libraryById || libraryById.size !== library.length) libraryById = new Map(library.map((t) => [t.id, t]));
  const t = libraryById.get(id);
  if (t) return Promise.resolve(t);
  return api(`/api/tracks/${id}`);
}

function closeMapCard() {
  $("map-card").hidden = true;
  if (libMap.focus >= 0) {
    libMap.focus = -1;
    libMap.focusNbrs = null;
    requestMap();
  }
}

async function showMapCard(i, px, py) {
  const card = $("map-card");
  const d = libMap.data;
  const id = d.ids[i];
  card.dataset.id = String(id);
  libMap.focus = i;
  libMap.focusNbrs = null;
  requestMap();
  if (!d.k) {
    // A map built before sound neighbours: ask the live index instead.
    api(`/api/similar/${id}`)
      .then((hits) => {
        if (libMap.focus !== i) return;
        libMap.focusNbrs = hits.slice(0, 5).map((h) => d.index.get(h.id)).filter((x) => x !== undefined);
        requestMap();
      })
      .catch(() => {});
  }
  let t;
  try {
    t = await mapTrackInfo(id);
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  if (card.dataset.id !== String(id)) return;
  const art = t.artwork || `/api/artwork/${id}`;
  const plays = d.plays[i];
  const sub = [t.artist, t.album].filter(Boolean).join(" · ");
  const heard = plays ? `слушал ${plays} ${ruPlural(plays, "раз", "раза", "раз")}` : "ещё не слушал";
  card.innerHTML = `
    <img class="map-card-art" src="${escapeHtml(art)}" alt="" loading="lazy" />
    <div class="map-card-text">
      <b>${escapeHtml(t.title || "Без названия")}</b>
      <span>${escapeHtml(sub)}</span>
      <small>${heard}${favoriteIds.has(id) ? " · в избранном" : ""}</small>
    </div>
    <div class="map-card-actions">
      <button type="button" class="btn primary" data-act="play">Играть</button>
      <button type="button" class="btn" data-act="radio">Радио</button>
    </div>
    <button type="button" class="map-icon map-card-close" data-act="close" aria-label="Закрыть">×</button>`;
  card.querySelector(".map-card-art").onerror = (e) => {
    const stub = document.createElement("div");
    stub.className = "map-card-art";
    stub.textContent = (t.title || "?").trim().charAt(0).toUpperCase();
    e.target.replaceWith(stub);
  };
  card.onclick = (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "close") closeMapCard();
    if (act === "play") playFixed({ track_id: id, name: t.title }).catch((err) => toast(err.message || String(err)));
    if (act === "radio") startRadio({ track_id: id }).catch((err) => toast(err.message || String(err)));
  };
  card.hidden = false;
  const cw = card.offsetWidth;
  const ch = card.offsetHeight;
  const x = Math.min(libMap.w - cw - 8, Math.max(8, px - cw / 2));
  const y = py + 14 + ch < libMap.h - 8 ? py + 14 : Math.max(8, py - ch - 14);
  card.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

function finishMapLasso() {
  const poly = libMap.path;
  const subtract = !!libMap.lassoSubtract;
  libMap.path = null;
  libMap.lassoSubtract = false;
  if (!poly || poly.length < 3) {
    requestMap();
    return;
  }
  const d = libMap.data;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of poly) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const inside = (x, y) => {
    let hit = false;
    for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
      const [ax, ay] = poly[a];
      const [bx, by] = poly[b];
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit;
    }
    return hit;
  };
  const picked = new Set();
  for (let i = 0; i < d.ids.length; i++) {
    const x = d.xs[i];
    const y = d.ys[i];
    if (x < x0 || x > x1 || y < y0 || y > y1) continue;
    if (libMap.genre >= 0 && d.gs[i] !== libMap.genre) continue;
    if (inside(x, y)) picked.add(i);
  }
  if (!picked.size) {
    toast("В выделенной области нет треков");
    requestMap();
    return;
  }
  if (!libMap.zones) libMap.zones = [];
  if (subtract) {
    if (!libMap.selected) libMap.selected = new Set();
    for (const i of picked) libMap.selected.delete(i);
    for (const zone of libMap.zones) zone.indices = zone.indices.filter((i) => !picked.has(i));
    libMap.zones = libMap.zones.filter((z) => z.indices.length);
  } else if (!libMap.zones.length) {
    libMap.zones = [{ poly, indices: [...picked] }];
    libMap.selected = picked;
  } else {
    libMap.zones.push({ poly, indices: [...picked] });
    if (!libMap.selected) libMap.selected = new Set();
    for (const i of picked) libMap.selected.add(i);
  }
  if (libMap.selected && !libMap.selected.size) libMap.selected = null;
  renderMapSelection();
  libMap.dirty = true;
  requestMap();
}

function renderMapSelection() {
  const bar = $("map-selection");
  const n = libMap.selected?.size || 0;
  bar.hidden = !n;
  if (n) {
    const zones = libMap.zones?.length || 0;
    const zoneBit = zones > 1 ? ` · ${zones} ${ruPlural(zones, "зона", "зоны", "зон")}` : "";
    $("map-sel-count").textContent = `${n} ${ruPlural(n, "трек", "трека", "треков")}${zoneBit}`;
  }
  const fromSel = $("map-taste-from-sel");
  if (fromSel) fromSel.hidden = !n;
}

function mapSelectionIds(shuffle) {
  const d = libMap.data;
  // Left to right across the selection, so a stretched lasso plays as a walk.
  const rows = [...libMap.selected].sort((a, b) => d.xs[a] - d.xs[b]);
  if (shuffle) {
    for (let k = rows.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [rows[k], rows[j]] = [rows[j], rows[k]];
    }
  }
  return rows.slice(0, MAP_PLAY_LIMIT).map((i) => d.ids[i]);
}

function setMapFull(on) {
  const el = $("lib-map");
  if (!el) return;
  el.classList.toggle("is-full", on);
  $("map-full").setAttribute("aria-pressed", String(on));
  $("map-full").setAttribute("aria-label", on ? "Выйти из полноэкранного режима" : "На весь экран");
  document.body.style.overflow = on ? "hidden" : "";
  if (on && !document.fullscreenElement) el.requestFullscreen?.().catch(() => {});
  if (!on && document.fullscreenElement === el) document.exitFullscreen?.().catch(() => {});
  resizeMap();
}

function setMapLasso(on) {
  libMap.lasso = on;
  $("map-lasso").setAttribute("aria-pressed", String(on));
  $("map-stage").classList.toggle("lasso", on);
}

function wireLibraryMap() {
  if (libMap.wired || !$("lib-map")) return;
  libMap.wired = true;
  const canvas = $("map-canvas");
  const stage = $("map-stage");
  new ResizeObserver(() => resizeMap()).observe(stage);
  // Right and middle buttons pan the map, so no browser menu over it.
  stage.addEventListener("contextmenu", (e) => e.preventDefault());

  $("map-genre").onchange = (e) => {
    libMap.genre = e.target.value === "" ? -1 : +e.target.value;
    libMap.dirty = true;
    requestMap();
  };
  const bindTaste = (id, key, cast = (v) => v) => {
    const el = $(id);
    if (!el) return;
    el.onchange = () => {
      libMap.taste[key] = cast(el.value);
      saveMapTaste();
      if (key === "mode") refreshMapLocalSet();
      if (key === "density") {
        const densVal = $("map-density-val");
        if (densVal) densVal.textContent = `${libMap.taste.density}%`;
      }
      libMap.dirty = true;
      requestMap();
    };
  };
  bindTaste("map-mode", "mode");
  bindTaste("map-color-by", "colorBy");
  bindTaste("map-size-by", "sizeBy");
  bindTaste("map-taste", "taste");
  document.querySelectorAll("#map-density-seg .map-seg-btn").forEach((btn) => {
    btn.onclick = () => {
      libMap.taste.density = Number(btn.dataset.density) || 55;
      saveMapTaste();
      syncMapDensitySeg();
      const hidden = $("map-density");
      if (hidden) hidden.value = String(libMap.taste.density);
      libMap.dirty = true;
      requestMap();
    };
  });
  const explore = $("map-explore");
  if (explore) {
    explore.oninput = updateMapExploreLabels;
    explore.onchange = () => saveMapExplore().catch((e) => toast(e.message || String(e)));
  }
  $("map-taste-from-sel")?.addEventListener("click", () => {
    mapSelectionToTaste().catch((e) => toast(e.message || String(e)));
  });
  $("map-sel-taste")?.addEventListener("click", () => {
    mapSelectionToTaste().catch((e) => toast(e.message || String(e)));
  });
  $("map-lasso").onclick = () => setMapLasso(!libMap.lasso);
  $("map-zoom-in").onclick = () => mapZoomAt(libMap.w / 2, libMap.h / 2, 1.5);
  $("map-zoom-out").onclick = () => mapZoomAt(libMap.w / 2, libMap.h / 2, 1 / 1.5);
  $("map-full").onclick = () => setMapFull(!$("lib-map").classList.contains("is-full"));
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && $("lib-map").classList.contains("is-full")) setMapFull(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (mapVisible() && ((libMap.zones && libMap.zones.length) || libMap.selected || libMap.path)) {
      libMap.zones = [];
      libMap.selected = null;
      libMap.path = null;
      renderMapSelection();
      libMap.dirty = true;
      requestMap();
      return;
    }
    if ($("lib-map")?.classList.contains("is-full")) setMapFull(false);
  });
  $("map-fit").onclick = () => {
    libMap.view = { s: 1, tx: 0, ty: 0 };
    libMap.dirty = true;
    requestMap();
  };
  $("map-sel-clear").onclick = () => {
    libMap.selected = null;
    libMap.zones = [];
    libMap.path = null;
    renderMapSelection();
    libMap.dirty = true;
    requestMap();
  };
  const playSelection = (shuffle) => playMapIds(mapSelectionIds(shuffle), "Карта · выделение");
  $("map-sel-play").onclick = () => playSelection(false);
  $("map-sel-shuffle").onclick = () => playSelection(true);
  $("map-sel-radio")?.addEventListener("click", () => {
    playZoneRadio().catch((e) => toast(e.message || String(e)));
  });

  canvas.addEventListener("pointerdown", (e) => {
    if (!libMap.data) return;
    // No text selection or image drag while panning with the mouse.
    if (e.pointerType === "mouse") e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const p = mapPointerPos(e);
    libMap.pointers.set(e.pointerId, p);
    closeMapCard();
    if (libMap.pointers.size === 2) {
      // A second finger turns any drag or lasso into a pinch.
      libMap.path = null;
      const [a, b] = [...libMap.pointers.values()];
      libMap.gesture = { pinch: Math.hypot(a[0] - b[0], a[1] - b[1]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    } else if (libMap.lasso && e.button === 0) {
      libMap.lassoSubtract = !!e.altKey;
      libMap.path = [mapToWorld(...p)];
      libMap.gesture = null;
    } else {
      libMap.gesture = { start: p, last: p, moved: e.button !== 0 };
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!libMap.pointers.has(e.pointerId)) return;
    const p = mapPointerPos(e);
    libMap.pointers.set(e.pointerId, p);
    const g = libMap.gesture;
    if (g?.pinch && libMap.pointers.size === 2) {
      const [a, b] = [...libMap.pointers.values()];
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      libMap.view.tx += mid[0] - g.mid[0];
      libMap.view.ty += mid[1] - g.mid[1];
      mapZoomAt(mid[0], mid[1], dist / Math.max(g.pinch, 1));
      g.pinch = dist;
      g.mid = mid;
    } else if (libMap.path) {
      const [lx, ly] = mapToScreen(...libMap.path[libMap.path.length - 1]);
      if (Math.hypot(p[0] - lx, p[1] - ly) > 3) libMap.path.push(mapToWorld(...p));
      requestMap();
    } else if (g?.start) {
      if (Math.hypot(p[0] - g.start[0], p[1] - g.start[1]) > 6) g.moved = true;
      if (g.moved) {
        libMap.view.tx += p[0] - g.last[0];
        libMap.view.ty += p[1] - g.last[1];
        libMap.dirty = true;
        requestMap();
      }
      g.last = p;
    }
  });
  const release = (e) => {
    if (!libMap.pointers.has(e.pointerId)) return;
    libMap.pointers.delete(e.pointerId);
    if (libMap.pointers.size) return;
    const g = libMap.gesture;
    libMap.gesture = null;
    if (libMap.path) {
      finishMapLasso();
    } else if (g?.start && !g.moved && e.type === "pointerup") {
      const i = mapHit(...g.start);
      if (i >= 0) showMapCard(i, ...mapToScreen(libMap.data.xs[i], libMap.data.ys[i]));
    }
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!libMap.data) return;
      e.preventDefault();
      mapZoomAt(...mapPointerPos(e), Math.exp(-e.deltaY * 0.0015));
    },
    { passive: false }
  );
}

function setLibTab(tab) {
  libTab = tab;
  document.querySelectorAll("#view-library .seg-btn").forEach((b) => {
    const active = b.dataset.lib === tab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  const ph = $("lib-filter");
  if (ph) {
    ph.placeholder =
      tab === "artists" && libArtist
        ? "Поиск по трекам артиста…"
        : tab === "artists"
        ? "Поиск артиста…"
        : tab === "albums"
          ? "Поиск альбома…"
          : tab === "games"
            ? "Поиск игры…"
          : tab === "favorites"
            ? "Поиск в избранном…"
            : "Артист, трек, альбом…";
  }
  libSort = fillSortSelect($("lib-sort"), tab === "games" ? "albums" : tab === "artists" && libArtist ? "artist-page" : tab, libSort);
  renderLib(ph?.value || "");
}

async function loadLibrary() {
  if (!gameAlbumKeys.size) await loadGameAlbumKeys().catch(() => {});
  library = await api("/api/library");
  await Promise.all([loadFavorites(), loadArtistPhotos()]);
  const { artists, albums } = groupCatalog(library);
  libCountText = `${library.length} треков · ${artists.length} артистов · ${albums.length} альбомов · ${favoriteIds.size} в любимых`;
  $("lib-count").textContent = libCountText;
  setLibTab(libTab);
}

function renderLib(q) {
  const qq = q.trim().toLowerCase();
  const ul = $("lib-list");
  const grid = $("lib-grid");
  if (!ul || !grid) return;
  const mapEl = $("lib-map");
  if (mapEl) {
    const onMap = libTab === "map";
    mapEl.hidden = !onMap;
    const tools = document.querySelector("#view-library .lib-tools");
    if (tools) tools.style.display = onMap ? "none" : "";
    if (onMap) {
      ul.hidden = true;
      grid.hidden = true;
      $("lib-artist-head").hidden = true;
      showLibraryMap();
      return;
    }
    if (libCountText) $("lib-count").textContent = libCountText;
    if (mapEl.classList.contains("is-full")) setMapFull(false);
  }
  const artistPage = libTab === "artists" && !!libArtist;
  $("lib-artist-head").hidden = !artistPage;
  if (artistPage) {
    renderArtistPage(qq);
    return;
  }

  if (libTab === "tracks" || libTab === "favorites") {
    ul.hidden = false;
    grid.hidden = true;
    grid.innerHTML = "";
    ul.innerHTML = "";
    const source =
      libTab === "favorites" ? library.filter((t) => favoriteIds.has(t.id)) : library;
    if (libTab === "tracks" && !source.length && !qq) {
      ul.innerHTML =
        '<li class="sub" style="padding:.8rem 0">Пока пусто. Добавь музыку во вкладке «Загрузка».</li>';
      return;
    }
    if (libTab === "favorites" && !source.length) {
      ul.innerHTML = '<li class="sub" style="padding:.8rem 0">Избранное пусто — жми «любимое» в плеере</li>';
      return;
    }
    renderTrackRows(
      ul,
      sortTracks(
        source.filter((t) => !qq || `${t.artist} ${t.title} ${t.album}`.toLowerCase().includes(qq)),
        libSort
      ).slice(0, 400)
    );
    return;
  }

  ul.hidden = true;
  ul.innerHTML = "";
  grid.hidden = false;
  grid.innerHTML = "";
  const { artists, albums } = groupCatalog(library);

  if (libTab === "artists") {
    sortArtists(
      artists.filter((a) => !qq || a.artist.toLowerCase().includes(qq)),
      libSort
    ).forEach((a) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lib-tile artist";
        btn.innerHTML = `
          ${tileArtHTML(artistPhoto(a.artist) || a.cover, a.artist)}
          <strong>${escapeHtml(a.artist)}</strong>
          <span>${a.tracks} ${ruTracks(a.tracks)}</span>
          <div class="tile-actions">
            <span class="tile-act" data-act="radio">радио</span>
            <span class="tile-act" data-act="playlist">в плейлист</span>
          </div>`;
        btn.onclick = (e) => {
          if (e.target.closest("[data-act=radio]")) {
            e.preventDefault();
            startRadio({ artist: a.artist }).catch((err) => toast(err.message || String(err)));
            return;
          }
          if (e.target.closest("[data-act=playlist]")) {
            e.preventDefault();
            pickPlaylistForTracks(tracksOfArtist(a.artist).map((t) => t.id)).catch((err) =>
              toast(err.message || String(err))
            );
            return;
          }
          // Opening an artist only shows the tracks; playback is an explicit button.
          openArtist(a.artist);
        };
        grid.appendChild(btn);
      });
    return;
  }

  const pool = libTab === "games" ? mergeGameAlbums(albums.filter(isGameAlbum)) : albums;
  const shown = sortAlbums(
    pool.filter((al) => !qq || `${al.artist} ${al.album}`.toLowerCase().includes(qq)),
    libSort
  );
  if (libTab === "games" && !shown.length && !qq) {
    grid.innerHTML =
      '<p class="sub" style="padding:.8rem 0">Саундтреков пока нет. Купленные в Steam и GOG подтянутся сами.</p>';
    return;
  }
  shown.forEach((al) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lib-tile";
      btn.innerHTML = `
        ${tileArtHTML(al.cover, al.album)}
        <strong>${escapeHtml(al.album)}</strong>
        <span>${escapeHtml(al.artistLabel || al.artist)}</span>
        <div class="mix-meta">${al.tracks} ${ruTracks(al.tracks)}</div>
        <div class="tile-actions">
          <span class="tile-act" data-act="radio">радио</span>
          <span class="tile-act" data-act="playlist">в плейлист</span>
        </div>`;
      btn.onclick = (e) => {
        if (e.target.closest("[data-act=radio]")) {
          e.preventDefault();
          startRadio({ artist: al.artist, album: al.album }).catch((err) =>
            toast(err.message || String(err))
          );
          return;
        }
        if (e.target.closest("[data-act=playlist]")) {
          e.preventDefault();
          pickPlaylistForTracks(tracksOfAlbum(al.artist, al.album).map((t) => t.id)).catch((err) =>
            toast(err.message || String(err))
          );
          return;
        }
        playFixed({ artist: al.artist, album: al.album }).catch((err) => toast(err.message || String(err)));
      };
      grid.appendChild(btn);
    });
}

// Artist page inside the library: header with explicit play/radio buttons and
// the artist's tracks. Nothing starts playing until the user picks something.
function ruPlural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function renderArtistPage(qq) {
  const ul = $("lib-list");
  const grid = $("lib-grid");
  const tracks = tracksOfArtist(libArtist);
  const albumCount = new Set(tracks.map((t) => (t.album || "").trim()).filter(Boolean)).size;
  $("lib-artist-name").textContent = libArtist;
  const photo = artistPhoto(libArtist);
  const photoBox = $("lib-artist-photo");
  photoBox.hidden = !photo;
  photoBox.innerHTML = photo ? coverImgHTML(thumbURL(photo, 256), 256, 256) : "";
  $("lib-artist-meta").textContent = `${tracks.length} ${ruPlural(tracks.length, "трек", "трека", "треков")}${albumCount ? ` · ${albumCount} ${ruPlural(albumCount, "альбом", "альбома", "альбомов")}` : ""}`;
  grid.hidden = true;
  grid.innerHTML = "";
  ul.hidden = false;
  ul.innerHTML = "";
  if (!tracks.length) {
    ul.innerHTML = '<li class="sub" style="padding:.8rem 0">У артиста нет треков в библиотеке</li>';
    return;
  }
  renderTrackRows(
    ul,
    sortTracks(
      tracks.filter((t) => !qq || `${t.title} ${t.album}`.toLowerCase().includes(qq)),
      libSort
    ),
    { listName: libArtist }
  );
}

function openArtist(name) {
  libTab = "artists";
  libArtist = name;
  const filter = $("lib-filter");
  if (filter) filter.value = "";
  setView("library");
  window.scrollTo(0, 0);
}

// listName: when set, clicking a title plays the whole shown list starting at
// that track (artist page) instead of the single track.
function renderTrackRows(ul, tracks, { listName = "" } = {}) {
  const playRow = (t) =>
    listName
      ? playFixed({ track_ids: tracks.map((x) => x.id), start_track_id: t.id, name: listName })
      : playFixed({ track_id: t.id, name: t.title });
  tracks.forEach((t) => {
    const li = document.createElement("li");
    li.className = "track-row";
    const isFav = favoriteIds.has(t.id);
    li.innerHTML = `
      <button type="button" class="linkish">${t.ready === false ? "… " : ""}${escapeHtml(t.artist)} — ${escapeHtml(t.title)}</button>
      <span class="listen-mark">${escapeHtml(listenMark(t))}</span>
      <span class="dur">${fmtTime(t.duration || 0)}</span>
      <span class="row-actions">
        <button type="button" class="tiny" data-act="track">Трек</button>
        <button type="button" class="tiny" data-act="fav">${isFav ? "убрать" : "любимое"}</button>
        <button type="button" class="tiny" data-act="album">Альбом</button>
        <button type="button" class="tiny" data-act="artist">Артист</button>
        <button type="button" class="tiny" data-act="later">Потом</button>
        <button type="button" class="tiny" data-act="playlist">Плейлист</button>
        <button type="button" class="tiny" data-act="radio">Радио</button>
      </span>`;
    li.querySelector(".linkish").onclick = () =>
      playRow(t).catch((e) => toast(e.message || String(e)));
    li.querySelectorAll("[data-act]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const act = btn.dataset.act;
        try {
          if (act === "track") await playFixed({ track_id: t.id, name: t.title });
          else if (act === "fav") {
            await toggleFavorite({ type: "track", track_id: t.id }, { withLike: false });
            renderLib($("lib-filter").value || "");
          } else if (act === "album") {
            if (!t.album) return toast("У трека нет альбома");
            await playFixed({ artist: t.artist, album: t.album });
          } else if (act === "artist") {
            if (!t.artist) return toast("Нет артиста");
            await playFixed({ artist: t.artist });
          } else if (act === "later") {
            await api("/api/later", { method: "POST", body: JSON.stringify({ track_id: t.id }) });
            toast("В «Потом»");
          } else if (act === "playlist") {
            await pickPlaylistForTrack(t.id);
          } else if (act === "radio") {
            await startRadio(t.id);
          }
        } catch (err) {
          toast(err.message || String(err));
        }
      };
    });
    ul.appendChild(li);
  });
}

const SOURCE_LABELS = {
  exploit: "похоже на тебя",
  transition: "часто после этой",
  explore_adjacent: "чуть в сторону",
  resurface: "давно не звучало",
  new_in_library: "новое в библиотеке",
  wildcard: "для разнообразия",
  explore: "чуть в сторону",
  radio_start: "старт радио",
  refill: "добор очереди",
  manual: "ты выбрал",
};

function sourceLabel(source) {
  if (source === "aggregate") return "общая доля";
  return SOURCE_LABELS[source] || source || "—";
}

function whyLabel(item) {
  const reason = sourceLabel(item?.source);
  if (item?.new_boost && item.source !== "new_in_library") {
    return `${reason} · свежее`;
  }
  return reason;
}

function setQueueHint(text) {
  const el = $("queue-hint");
  if (el) el.textContent = text;
}

function setNextSource(item) {
  const el = $("next-source");
  if (!el) return;
  if (!item || fixedMode) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  const label = sourceLabel(item.source);
  if (!label || label === "—") {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = "дальше · " + label;
}

function setNowSource(source) {
  const sourceEl = $("now-source");
  if (!sourceEl) return;
  if (source) {
    sourceEl.hidden = false;
    sourceEl.className = `tag source-${source}`;
    sourceEl.textContent = sourceLabel(source);
    return;
  }
  sourceEl.hidden = true;
  sourceEl.textContent = "";
  sourceEl.className = "tag";
}

function pct(value) {
  return `${Math.round((Number(value) || 0) * 100)}%`;
}

// ---- Profile → Settings: listen address, music folder, phone connection ----
// Values are saved to .env on the server and take effect after a restart; the
// panel shows what is saved and offers the restart.
let settingsData = null;
let settingsDirPath = "";
let settingsExternalIp = "";

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    // http on a LAN address is not a secure context: no clipboard API there.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch (_) {}
    ta.remove();
  }
  toast("Скопировано");
}

function splitListenAddr(addr) {
  const m = String(addr || "").match(/^(.*):(\d+)$/);
  const host = m ? m[1] : "";
  const port = m ? Number(m[2]) : 8787;
  if (!host || host === "0.0.0.0" || host === "::") return { mode: "lan", host: "", port };
  if (host === "127.0.0.1" || host === "localhost") return { mode: "local", host, port };
  return { mode: "ip", host, port };
}

async function loadSettings() {
  const box = $("settings-box");
  if (!box || (multiUser && !account?.user?.roles?.includes("admin"))) return;
  try {
    settingsData = await api("/api/settings");
  } catch (e) {
    box.innerHTML = `<p class="profile-empty">${escapeHtml(e.message || String(e))}</p>`;
    return;
  }
  renderSettings();
}

function renderSettings() {
  const box = $("settings-box");
  const s = settingsData;
  const saved = splitListenAddr(s.saved.addr);
  const ips = s.local_ips || [];
  const phone = s.phone || {};
  box.innerHTML = `
    <div class="settings-banner" id="settings-pending" ${s.restart_pending ? "" : "hidden"}>
      <span>Изменения сохранены и заработают после перезапуска сервера.</span>
      <button type="button" class="btn primary" id="settings-restart">Перезапустить сервер</button>
    </div>

    <div class="settings-section">
      <h3>Адрес сервера</h3>
      <label class="settings-radio"><input type="radio" name="listen" value="lan"> Вся домашняя сеть — открывается с телефона по Wi-Fi</label>
      <label class="settings-radio"><input type="radio" name="listen" value="internet"> Интернет — откуда угодно (мобильный интернет, другой город)</label>
      <label class="settings-radio"><input type="radio" name="listen" value="local"> Только этот компьютер</label>
      <label class="settings-radio" ${ips.length ? "" : "hidden"}><input type="radio" name="listen" value="ip"> Только адрес
        <select id="settings-ip">${ips.map((ip) => `<option>${escapeHtml(ip)}</option>`).join("")}</select></label>
      <div class="form-row">
        <label class="settings-field">Порт <input id="settings-port" type="number" min="1" max="65535"></label>
      </div>
      <label class="settings-field settings-wide"><span id="settings-public-label">Адрес для телефона и ссылок «Поделиться»</span>
        <input id="settings-public" type="text" placeholder="http://192.168.1.5:8787" autocomplete="off">
      </label>
      <div class="settings-suggest" id="settings-public-suggest"></div>
      <div class="settings-internet" id="settings-internet" hidden>
        <p>Сервер будет слушать все сети, но из интернета его откроет не он, а один из вариантов:</p>
        <ul>
          <li><b>Tailscale</b> (проще и безопаснее всего): поставь его на компьютер и телефон, войди в один аккаунт. Порт открывать не нужно, адрес — <code>http://&lt;Tailscale-IP компьютера&gt;:${saved.port}</code>.</li>
          <li><b>Cloudflare Tunnel</b>: даёт домен с HTTPS даже без белого IP. Адрес — <code>https://твой-домен</code>.</li>
          <li><b>Белый IP</b>: на роутере пробрось TCP-порт ${saved.port} на этот компьютер. Адрес — <code>http://&lt;внешний IP&gt;:${saved.port}</code>; лучше поставить перед сервером Caddy с HTTPS.</li>
        </ul>
        <p>${multiUser ? "Вход в аккаунт включён; для multi-user нужен HTTPS." : s.phone?.auth_enabled ? "Пароль включён — без него в интернет выходить нельзя." : "<b>Сейчас сервер без пароля — в интернет так выходить нельзя.</b> Задай MUSIK_PASSWORD в .env."}
          Работаешь по HTTPS — добавь в .env <code>MUSIK_SECURE_COOKIE=1</code>.</p>
      </div>
    </div>

    <div class="settings-section">
      <h3>Папка с музыкой</h3>
      <div class="form-row settings-folder-row">
        <input id="settings-library" type="text" autocomplete="off">
        <button type="button" class="btn" id="settings-browse">Выбрать…</button>
      </div>
      <div class="settings-browser" id="settings-browser" hidden></div>
      <p class="sub">После смены папки нужно пересканирование: треки из старой папки пропадут из библиотеки, история прослушиваний останется.</p>
    </div>

    <div class="profile-actions settings-save-row">
      <button type="button" class="btn primary" id="settings-save">Сохранить</button>
      <span class="sub" id="settings-hint">${escapeHtml(s.env_path || "")}</span>
    </div>

    <div class="settings-section">
      <h3>Подключение телефона</h3>
      ${
        (phone.urls || []).length
          ? `<p class="sub">Адрес сервера для приложения или браузера на телефоне:</p>
             <ul class="settings-list">${phone.urls
               .map(
                 (u) => `<li><code>${escapeHtml(u)}</code>
                   <button type="button" class="tiny" data-copy="${escapeAttr(u)}">копировать</button></li>`
               )
               .join("")}</ul>`
          : `<p class="sub">Сейчас сервер открыт только на этом компьютере — выбери «Вся домашняя сеть» выше и перезапусти.</p>`
      }
      ${
        phone.auth_enabled && phone.token
          ? `<p class="sub">API-токен (вход в приложении, заголовок <code>Authorization: Bearer …</code>):</p>
             <div class="settings-token">
               <code id="settings-token">••••••••••••••••</code>
               <button type="button" class="tiny" id="settings-token-show">показать</button>
               <button type="button" class="tiny" id="settings-token-copy">копировать</button>
             </div>`
          : multiUser
            ? `<p class="sub">Создай персональный токен и QR в блоке «Устройства» выше. Он привязан к выбранному профилю.</p>`
            : phone.auth_enabled
            ? `<p class="sub">API-токен не задан — в приложении входи по паролю.</p>`
            : `<p class="sub">Сервер работает без пароля: токен не нужен.</p>`
      }
      <div class="settings-qr" ${multiUser ? "hidden" : ""}>
        <h4>QR-код для приложения</h4>
        <div class="form-row">
          <select id="settings-qr-url"></select>
          <button type="button" class="btn" id="settings-qr-show">Показать QR</button>
        </div>
        <p class="sub" id="settings-qr-note"></p>
        <div class="settings-qr-box" id="settings-qr-box" hidden>
          <img id="settings-qr-img" alt="QR-код для подключения" width="240" height="240">
          <p class="sub">Открой приложение musik (iPhone) или Sirin Music (Android) → «Сканировать QR».
            В коде есть токен доступа — не показывай его посторонним.</p>
        </div>
      </div>
      <div class="settings-token settings-external">
        <span class="sub">Внешний IP (так компьютер виден из интернета):</span>
        <code id="settings-external-ip">…</code>
        <button type="button" class="tiny" id="settings-external-copy" hidden>копировать</button>
        <button type="button" class="tiny" id="settings-external-refresh">обновить</button>
      </div>
      <p class="sub" id="settings-external-hint"></p>
      <p class="sub">Описание API: <a href="${escapeAttr(phone.openapi || "/api/openapi.json")}" target="_blank" rel="noopener">openapi.json</a>
        · проверка: <code>curl ${escapeHtml((phone.urls || [])[0] || location.origin)}/api/health</code></p>
    </div>`;

  // 0.0.0.0 plus a public address outside the LAN is the "internet" setup.
  if (saved.mode === "lan" && s.saved.public_base_url && !isLanUrl(s.saved.public_base_url)) saved.mode = "internet";
  box.querySelectorAll('input[name="listen"]').forEach((r) => {
    r.checked = r.value === saved.mode;
    r.onchange = renderPublicSuggest;
  });
  if (saved.mode === "ip") $("settings-ip").value = saved.host;
  $("settings-ip").onchange = () => {
    box.querySelector('input[name="listen"][value="ip"]').checked = true;
    renderPublicSuggest();
  };
  $("settings-port").value = saved.port;
  $("settings-port").oninput = renderPublicSuggest;
  $("settings-public").value = s.saved.public_base_url || "";
  $("settings-library").value = s.saved.library || "";
  renderPublicSuggest();

  $("settings-browse").onclick = () => {
    const el = $("settings-browser");
    if (!el.hidden) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    browseSettingsDir($("settings-library").value.trim()).catch(() => browseSettingsDir(""));
  };
  $("settings-save").onclick = () => saveSettings().catch((e) => toast(e.message || String(e)));
  $("settings-restart").onclick = () => restartServer().catch((e) => toast(e.message || String(e)));
  box.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
  $("settings-external-refresh").onclick = () => loadExternalIp(true);
  $("settings-qr-url").onchange = () => showQr(!$("settings-qr-box").hidden);
  $("settings-qr-show").onclick = () => showQr($("settings-qr-box").hidden);
  $("settings-public").addEventListener("input", renderQrOptions);
  renderQrOptions();
  $("settings-external-copy").onclick = () => copyText(settingsExternalIp);
  loadExternalIp(false);
  const show = $("settings-token-show");
  if (show) {
    show.onclick = () => {
      const code = $("settings-token");
      const open = code.dataset.open === "1";
      code.textContent = open ? "••••••••••••••••" : phone.token;
      code.dataset.open = open ? "0" : "1";
      show.textContent = open ? "показать" : "скрыть";
    };
    $("settings-token-copy").onclick = () => copyText(phone.token);
  }
}

// The external address from the settings field (a domain or an IP outside the
// home network), or "" when none is set.
function externalAddress() {
  const pub = ($("settings-public")?.value || "").trim().replace(/\/+$/, "");
  return pub && !isLanUrl(pub) ? pub : "";
}

// Addresses the QR can carry. A configured external address is the address:
// the QR carries only it, in any mode. In the "internet" mode without one the
// external IP is offered; a phone on mobile data cannot reach 192.168.x.x.
function qrUrlOptions() {
  const mode = document.querySelector('#settings-box input[name="listen"]:checked')?.value;
  const port = Number($("settings-port")?.value) || 8787;
  const external = externalAddress();
  if (external) return [external];
  const out = [];
  const add = (u) => {
    if (u && !out.includes(u)) out.push(u);
  };
  if (mode === "internet") {
    if (settingsExternalIp) add(`http://${settingsExternalIp.includes(":") ? `[${settingsExternalIp}]` : settingsExternalIp}:${port}`);
    return out;
  }
  (settingsData.phone?.urls || []).forEach(add);
  return out.filter((u) => !/^https?:\/\/(127\.|localhost|\[::1\])/.test(u));
}

function renderQrOptions() {
  const sel = $("settings-qr-url");
  if (!sel) return;
  const prev = sel.value;
  const opts = qrUrlOptions();
  sel.innerHTML = opts.map((u) => `<option>${escapeHtml(u)}</option>`).join("");
  if (opts.includes(prev)) sel.value = prev;
  const internet = document.querySelector('#settings-box input[name="listen"]:checked')?.value === "internet";
  const note = $("settings-qr-note");
  sel.disabled = !opts.length;
  $("settings-qr-show").disabled = !opts.length;
  note.textContent = opts.length
    ? externalAddress()
      ? "В QR — внешний адрес из настроек: телефон подключится к нему откуда угодно."
      : internet
      ? "Режим «Интернет»: в QR только внешний адрес (домен или внешний IP)."
      : "Телефон должен быть в той же сети Wi-Fi, что и компьютер."
    : internet
      ? "Укажи внешний адрес выше (домен или IP в интернете) — без него QR не сделать."
      : "Нет адреса для телефона: выбери «Вся домашняя сеть» и перезапусти сервер.";
  if (!opts.length) $("settings-qr-box").hidden = true;
  else if (!$("settings-qr-box").hidden) showQr(true);
}

function showQr(visible) {
  const box = $("settings-qr-box");
  const url = $("settings-qr-url").value;
  box.hidden = !visible || !url;
  $("settings-qr-show").textContent = box.hidden ? "Показать QR" : "Скрыть QR";
  if (!box.hidden) $("settings-qr-img").src = `/api/settings/qr?url=${encodeURIComponent(url)}`;
}

// The server asks api.ipify.org (cached on the server for 10 minutes).
async function loadExternalIp(refresh) {
  const code = $("settings-external-ip");
  const hint = $("settings-external-hint");
  if (!code) return;
  code.textContent = "…";
  try {
    const data = await api(`/api/settings/external-ip${refresh ? "?refresh=1" : ""}`);
    settingsExternalIp = data.ip || "";
  } catch (e) {
    settingsExternalIp = "";
    code.textContent = "не удалось узнать";
    hint.textContent = "Нет связи с интернетом или сервис недоступен — нажми «обновить» позже.";
    $("settings-external-copy").hidden = true;
    return;
  }
  code.textContent = settingsExternalIp;
  $("settings-external-copy").hidden = !settingsExternalIp;
  renderQrOptions();
  const own = (settingsData.local_ips || []).includes(settingsExternalIp);
  hint.textContent = own
    ? "Этот IP назначен самому компьютеру — роутер не нужен, достаточно открыть порт в брандмауэре."
    : "Это адрес роутера. Чтобы открыть сервер из интернета, пробрось на роутере порт на этот компьютер. " +
      "Если провайдер даёт «серый» IP (общий на многих), проброс не поможет — используй Tailscale или Cloudflare Tunnel.";
  renderPublicSuggest();
}

function settingsListenAddr() {
  const mode = document.querySelector('#settings-box input[name="listen"]:checked')?.value || "lan";
  const port = Number($("settings-port").value) || 8787;
  if (mode === "local") return `127.0.0.1:${port}`;
  if (mode === "ip") return `${$("settings-ip").value}:${port}`;
  return `0.0.0.0:${port}`;
}

function isLanUrl(raw) {
  let host = "";
  try {
    host = new URL(raw).hostname;
  } catch (_) {
    return true;
  }
  if (host === "localhost" || host.endsWith(".local")) return true;
  const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

// One-click values for the phone address: http://<this computer's IP>:<port>.
function renderPublicSuggest() {
  const el = $("settings-public-suggest");
  if (!el) return;
  const port = Number($("settings-port").value) || 8787;
  const mode = document.querySelector('#settings-box input[name="listen"]:checked')?.value;
  const internet = mode === "internet";
  $("settings-internet").hidden = !internet;
  renderQrOptions();
  $("settings-public-label").textContent = internet
    ? "Внешний адрес сервера (домен или IP в интернете)"
    : "Адрес для телефона и ссылок «Поделиться»";
  $("settings-public").placeholder = internet ? "https://music.example.com" : "http://192.168.1.5:8787";
  const ips =
    mode === "ip"
      ? [$("settings-ip").value]
      : mode === "local"
        ? []
        : internet
          ? settingsExternalIp ? [settingsExternalIp] : []
          : settingsData.local_ips || [];
  el.innerHTML = ips
    .map((ip) => {
      const url = `http://${ip.includes(":") ? `[${ip}]` : ip}:${port}`; // IPv6 needs brackets
      return `<button type="button" class="chip" data-url="${escapeAttr(url)}">${escapeHtml(url)}</button>`;
    })
    .join("");
  el.querySelectorAll("[data-url]").forEach((b) => (b.onclick = () => ($("settings-public").value = b.dataset.url)));
}

async function browseSettingsDir(path) {
  const el = $("settings-browser");
  const data = await api(`/api/settings/dirs?path=${encodeURIComponent(path || "")}`);
  settingsDirPath = data.path || "";
  el.innerHTML = `
    <div class="settings-browser-head">
      <button type="button" class="tiny" data-dir="${escapeAttr(data.parent || "")}" ${data.path ? "" : "disabled"}>↑ выше</button>
      <code>${escapeHtml(data.path || "Диски")}</code>
      <button type="button" class="tiny primary-tiny" id="settings-pick" ${data.path ? "" : "disabled"}>Выбрать эту папку</button>
    </div>
    <div class="settings-roots">${(data.roots || [])
      .map((r) => `<button type="button" class="chip" data-dir="${escapeAttr(r.path)}">${escapeHtml(r.name)}</button>`)
      .join("")}</div>
    <ul class="settings-dirs">${
      (data.dirs || []).length
        ? data.dirs
            .map((d) => `<li><button type="button" class="linkish" data-dir="${escapeAttr(d.path)}">📁 ${escapeHtml(d.name)}</button></li>`)
            .join("")
        : '<li class="sub">Вложенных папок нет</li>'
    }</ul>`;
  el.querySelectorAll("[data-dir]").forEach((b) => {
    b.onclick = () => browseSettingsDir(b.dataset.dir).catch((e) => toast(e.message || String(e)));
  });
  $("settings-pick").onclick = () => {
    $("settings-library").value = settingsDirPath;
    el.hidden = true;
  };
}

async function saveSettings() {
  const mode = document.querySelector('#settings-box input[name="listen"]:checked')?.value;
  const publicUrl = $("settings-public").value.trim();
  if (mode === "internet" && (!publicUrl || isLanUrl(publicUrl))) {
    toast("Для доступа из интернета укажи внешний адрес: домен, Tailscale-IP или белый IP");
    $("settings-public").focus();
    return;
  }
  const body = {
    addr: settingsListenAddr(),
    public_base_url: $("settings-public").value.trim(),
    library: $("settings-library").value.trim(),
  };
  const libraryChanged = body.library !== settingsData.saved.library;
  settingsData = await api("/api/settings", { method: "PUT", body: JSON.stringify(body) });
  if (libraryChanged) settingsData.rescan_after_restart = true;
  renderSettings();
  toast(settingsData.restart_pending ? "Сохранено — нужен перезапуск" : "Сохранено");
}

// Where this page will live after the restart: the listen address or port may
// have changed.
function urlAfterRestart(s) {
  const next = splitListenAddr(s.saved.addr);
  const loopbackPage = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  if (loopbackPage || next.mode === "local") return `http://127.0.0.1:${next.port}`;
  if (next.mode === "ip") return `http://${next.host}:${next.port}`;
  return `${location.protocol}//${location.hostname}:${next.port}`;
}

async function restartServer() {
  const s = settingsData;
  if (!s.restart_supported) {
    toast("Перезапусти сервер вручную: scripts/start-musik.ps1 -Restart или scripts/musik.sh restart");
    return;
  }
  const target = urlAfterRestart(s);
  const sameOrigin = target === location.origin;
  const rescan = !!s.rescan_after_restart;
  const btn = $("settings-restart");
  btn.disabled = true;
  btn.textContent = "Перезапуск…";
  pushPlaybackState({ playing: false, keepalive: true });
  await api("/api/settings/restart", { method: "POST", body: "{}" });
  if (!sameOrigin) {
    // Another address or port: the new server is not reachable from here.
    setTimeout(() => (location.href = target), 8000);
    toast(`Сервер переезжает на ${target}`);
    return;
  }
  await new Promise((r) => setTimeout(r, 3000));
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (res.ok) {
        if (rescan) await api("/api/library/rescan", { method: "POST", body: "{}" }).catch(() => {});
        location.reload();
        return;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  btn.disabled = false;
  btn.textContent = "Перезапустить сервер";
  toast("Сервер не ответил за минуту — проверь логи в папке data");
}

async function loadProfile() {
  const [p, week, memory] = await Promise.all([
    api("/api/profile"),
    api("/api/metrics/weekly"),
    api("/api/metrics/listening"),
  ]);
  renderMaturity(p.maturity);
  renderTasteCard(p);
  renderMonitor(week, memory);
  bindExploreBounds();
  loadShares().catch(console.error);
}

function renderTasteCard(p) {
  const readyAt = Math.max(1, p.ready_at || 8);
  const likes = p.n_positive || 0;
  const skips = p.n_negative || 0;
  const progress = Math.min(100, Math.round((likes / readyAt) * 100));
  const status = tasteStatus(p.maturity);
  const artists = (p.top_artists || []).map((a) =>
    `<span class="artist-chip">${escapeHtml(a.artist)}</span>`
  ).join("") || `<span class="profile-detail">Появятся после нескольких прослушиваний</span>`;
  $("profile-box").innerHTML = `
    <header class="panel-head">
      <div class="panel-title-row">
        <h3>${escapeHtml(status.title)}</h3>
        <span class="chip ${p.maturity === "ready" ? "on" : ""}">${escapeHtml(status.chip)}</span>
      </div>
      <p>${escapeHtml(status.lead)}</p>
    </header>
    <div class="taste-meter" aria-hidden="true"><i style="width:${progress}%"></i></div>
    <div class="stat-grid">
      <div class="stat"><b>${likes}</b><span>лайков</span></div>
      <div class="stat"><b>${skips}</b><span>скипов</span></div>
      <div class="stat"><b>${pct(p.explore_ratio)}</b><span>нового сейчас</span></div>
    </div>
    <div class="profile-block explore-bounds">
      <h4>Сколько нового в радио</h4>
      <p class="profile-detail">Знакомое — похожее на лайки. Новое — соседнее, забытое и случайное.</p>
      <label class="bound-row">
        <span class="bound-name">не меньше</span>
        <input class="slider" id="explore-lo" type="range" min="0" max="0.6" step="0.05" value="${Number(p.explore_lo ?? 0.1)}">
        <span class="bound-val" id="explore-lo-val"></span>
      </label>
      <label class="bound-row">
        <span class="bound-name">не больше</span>
        <input class="slider" id="explore-hi" type="range" min="0.1" max="0.8" step="0.05" value="${Number(p.explore_hi ?? 0.4)}">
        <span class="bound-val" id="explore-hi-val"></span>
      </label>
      <p class="profile-detail" id="explore-bounds-label"></p>
      <div class="profile-actions">
        <button type="button" class="btn" id="btn-explore-save">Сохранить</button>
      </div>
    </div>
    <div class="profile-block profile-artists">
      <h4>Часто играет</h4>
      <div class="artist-row">${artists}</div>
    </div>`;
}

function tasteStatus(value) {
  return {
    discovering: {
      title: "Радио ещё знакомится",
      chip: "начало",
      lead: "Слушай и скипай — так оно запоминает, что тебе заходит.",
    },
    forming: {
      title: "Вкус уже проявляется",
      chip: "учится",
      lead: "Ещё несколько лайков — и подбор станет увереннее.",
    },
    ready: {
      title: "Радио знает твой вкус",
      chip: "готово",
      lead: "Дальше оно опирается на лайки и то, что ты дослушиваешь.",
    },
  }[value] || { title: "Твой вкус", chip: "—", lead: "" };
}


function fmtListen(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин`;
  return "0 мин";
}

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

function monthName(month) {
  return MONTHS[(Number(month) || 1) - 1] || "";
}

function memoryLabel(t) {
  return t.artist ? `${t.artist} — ${t.title}` : t.title || "#" + t.track_id;
}

function memoryButton(t, list) {
  return `<button type="button" class="collection-item" data-track="${t.track_id}" data-list="${list}">
    <span>${escapeHtml(memoryLabel(t))}</span>
    <span class="listen-mark">${t.plays || 0}</span>
  </button>`;
}

function playMemoryList(tracks, startId, name) {
  const ids = (tracks || []).map((t) => Number(t.track_id)).filter(Boolean);
  if (!ids.length) return Promise.resolve();
  return playFixed({ track_ids: ids, start_track_id: startId || ids[0], name });
}

async function loadOnThisDay() {
  const shelf = $("on-this-day-shelf");
  const list = $("on-this-day-list");
  if (!shelf || !list) return;
  const memory = await api("/api/metrics/listening");
  const day = memory?.on_this_day || {};
  const tracks = day.tracks || [];
  if (!tracks.length) {
    shelf.hidden = true;
    list.innerHTML = "";
    return;
  }
  shelf.hidden = false;
  const hint = $("on-this-day-hint");
  if (hint) hint.textContent = `${day.day} ${monthName(day.month)}, прошлые годы`;
  list.innerHTML = tracks
    .map(
      (t) => `<li class="track-row">
        <button type="button" class="linkish" data-track="${t.track_id}">${escapeHtml(memoryLabel(t))}</button>
        <span class="listen-mark">${t.plays || 0}</span>
      </li>`
    )
    .join("");
  list.querySelectorAll("[data-track]").forEach((btn) => {
    btn.onclick = () =>
      playMemoryList(tracks, Number(btn.dataset.track), "В этот день").catch((e) => toast(e.message || String(e)));
  });
}

function renderMonitor(week, memory) {
  const box = $("monitor-box");
  if (!box) return;
  const listen = week?.listening || {};
  const tracks = listen.top_tracks || [];
  const artists = listen.top_artists || [];
  const day = memory?.on_this_day || {};
  const dayTracks = day.tracks || [];
  const year = memory?.year || {};
  const yearTracks = year.top_tracks || [];
  const yearArtists = year.top_artists || [];
  const trackRows = tracks.length
    ? tracks.map((t) => memoryButton(t, "week")).join("")
    : `<p class="profile-detail">За неделю ещё ничего не запускалось.</p>`;
  const artistRows = artists.length
    ? `<div class="artist-row">${artists
        .map((a) => `<span class="artist-chip">${escapeHtml(a.artist)} · ${a.count || 0}</span>`)
        .join("")}</div>`
    : "";
  const dayBlock = dayTracks.length
    ? `<div class="profile-block">
        <h4>В этот день</h4>
        <p class="profile-detail">${day.day} ${escapeHtml(monthName(day.month))}, прошлые годы</p>
        ${dayTracks.map((t) => memoryButton(t, "day")).join("")}
      </div>`
    : "";
  const yearArtistRow = yearArtists.length
    ? `<div class="artist-row">${yearArtists
        .map((a) => `<span class="artist-chip">${escapeHtml(a.artist)} · ${a.count || 0}</span>`)
        .join("")}</div>`
    : "";
  const yearBlock = `<div class="profile-block">
      <h4>${year.year || ""} в музыке</h4>
      <div class="stat-grid">
        <div class="stat"><b>${fmtListen(year.listened_sec)}</b><span>время</span></div>
        <div class="stat"><b>${pct(year.finish_rate)}</b><span>дослушано</span></div>
        <div class="stat"><b>${year.plays || 0}</b><span>запусков</span></div>
      </div>
      ${yearTracks.length ? yearTracks.map((t) => memoryButton(t, "year")).join("") : `<p class="profile-detail">В этом году ещё ничего не запускалось.</p>`}
      ${yearArtistRow}
    </div>`;
  box.innerHTML = `
    <header class="panel-head">
      <h3>За неделю</h3>
      <p>Время, дослушивания и то, что звучало чаще. Это твои прослушивания, не служебные метрики подбора.</p>
    </header>
    <div class="stat-grid">
      <div class="stat"><b>${fmtListen(listen.listened_sec)}</b><span>время</span></div>
      <div class="stat"><b>${pct(listen.finish_rate)}</b><span>дослушано</span></div>
      <div class="stat"><b>${listen.plays || 0}</b><span>запусков</span></div>
    </div>
    <div class="profile-block">
      <h4>Треки</h4>
      ${trackRows}
    </div>
    ${artists.length ? `<div class="profile-block profile-artists"><h4>Артисты</h4>${artistRows}</div>` : ""}
    ${dayBlock}
    ${yearBlock}`;
  box.querySelectorAll("[data-track]").forEach((btn) => {
    btn.onclick = () => {
      const id = Number(btn.dataset.track);
      const play = btn.dataset.list === "day" ? playMemoryList(dayTracks, id, "В этот день") : playFixed({ track_id: id });
      play.catch((e) => toast(e.message || String(e)));
    };
  });
}

function paintRange(input) {
  if (!input) return;
  const min = Number(input.min);
  const max = Number(input.max);
  const span = max - min;
  const pct = span > 0 ? ((Number(input.value) - min) / span) * 100 : 0;
  input.style.setProperty("--fill", `${Math.max(0, Math.min(100, pct))}%`);
}

function bindExploreBounds() {
  const lo = $("explore-lo");
  const hi = $("explore-hi");
  const label = $("explore-bounds-label");
  const save = $("btn-explore-save");
  const loVal = $("explore-lo-val");
  const hiVal = $("explore-hi-val");
  if (!lo || !hi || !label || !save) return;
  const render = () => {
    let a = Number(lo.value);
    let b = Number(hi.value);
    if (a >= b) {
      a = Math.max(0, b - 0.05);
      lo.value = String(a);
    }
    if (loVal) loVal.textContent = pct(a);
    if (hiVal) hiVal.textContent = pct(b);
    label.textContent = `Нового будет от ${pct(a)} до ${pct(b)}`;
    paintRange(lo);
    paintRange(hi);
  };
  lo.oninput = render;
  hi.oninput = render;
  save.onclick = async () => {
    const data = await api("/api/profile/explore", {
      method: "PUT",
      body: JSON.stringify({
        explore_lo: Number(lo.value),
        explore_hi: Number(hi.value),
      }),
    });
    lo.value = data.explore_lo;
    hi.value = data.explore_hi;
    render();
    toast("Сохранено");
  };
  render();
}

async function createShareLink() {
  const data = await api("/api/share/radio", {
    method: "POST",
    body: JSON.stringify({ name: "musik radio" }),
  });
  const url = data.url || data.url_bare;
  try {
    await navigator.clipboard.writeText(url);
    toast("Ссылка скопирована");
  } catch (_) {
    toast("Ссылка создана");
  }
  const line = $("share-url-line");
  if (line) {
    line.hidden = false;
    line.innerHTML = `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a>`;
  }
  await loadShares().catch(() => {});
  return url;
}

async function loadShares() {
  const list = $("share-list");
  if (!list) return;
  const data = await api("/api/share/radio");
  const shares = data.shares || [];
  if (!shares.length) {
    list.innerHTML = `<li class="share-empty">Пока нет ссылок — нажми «Создать»</li>`;
    return;
  }
  list.innerHTML = shares
    .map((sh) => {
      const active = sh.active !== false;
      return `<li class="share-item ${active ? "" : "revoked"}">
        <div class="share-main">
          <a href="${escapeHtml(sh.url)}" target="_blank" rel="noopener">${escapeHtml(sh.url)}</a>
          <span class="shelf-hint">${active ? `слушали ${sh.listen_count || 0}` : "отозвана"}</span>
        </div>
        ${
          active
            ? `<button type="button" class="chip" data-revoke="${escapeHtml(sh.token)}">отозвать</button>
               <button type="button" class="chip" data-copy="${escapeHtml(sh.url)}">копировать</button>`
            : ""
        }
      </li>`;
    })
    .join("");
  list.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/share/radio/${encodeURIComponent(btn.dataset.revoke)}`, {
          method: "DELETE",
        });
        toast("Ссылка отозвана");
        loadShares().catch(console.error);
      } catch (e) {
        toast(e.message || String(e));
      }
    };
  });
  list.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        toast("Скопировано");
      } catch (_) {
        toast(btn.dataset.copy);
      }
    };
  });
}

function togglePlay() {
  const audio = $("audio");
  if (!audio.src) {
    // A session restored after a reload shows its track but has no audio attached yet.
    if (current?.id) return renderNow(current);
    toast("Сначала выбери микс или трек");
    return;
  }
  if (audio.paused) {
    audio.play().then(() => setPlayIcon(true)).catch(() => toast("Не удалось начать воспроизведение"));
  } else {
    audio.pause();
    setPlayIcon(false);
  }
}

function normalizeQueueTrack(item) {
  const id = Number(item?.id || item?.track_id || 0);
  if (!id) return null;
  return {
    id,
    title: item.title || "",
    artist: item.artist || "",
    album: item.album || "",
    duration: item.duration || 0,
    artwork: item.artwork || `/api/artwork/${id}`,
    stream: item.stream || `/api/stream/${id}`,
    impression_id: item.impression_id || "",
    source: item.source || "",
    features_json: item.features_json,
  };
}

// Next track already shown in the local queue/playlist — used to bridge the
// gap while track_end finishes taste writes on the server.
function peekLocalNext(fromId) {
  const list = currentQueue || [];
  if (!list.length) return null;
  if (queueKind === "playlist") {
    const idx = list.findIndex((t) => Number(t.id || t.track_id) === Number(fromId));
    if (idx < 0 || idx + 1 >= list.length) return null;
    return normalizeQueueTrack(list[idx + 1]);
  }
  return normalizeQueueTrack(list[0]);
}

async function skipTrack() {
  const audio = $("audio");
  const fromId = current?.id;
  const impression = current?.impression_id;
  if (localListActive()) {
    const listened = listenedAccum;
    const duration = audio.duration || current?.duration || 0;
    bumpPlayback();
    audio.pause();
    await reportClosing("skip", "skipped", fromId, impression, listened, duration);
    await stepLocal(fromId, 1);
    return;
  }
  bumpPlayback();
  audio.pause();
  const data = await postEvent("skip", {
    reason: "skipped",
    track_id: fromId,
    impression_id: impression,
    listened_sec: listenedAccum,
    duration_sec: audio.duration || current?.duration || 0,
  });
  const nextId = data?.next?.id || data?.next_id;
  if (audio.paused && (!nextId || Number(nextId) === Number(fromId))) {
    audio.play().catch(() => {});
  }
}

let volumeOn = 1;

function savedVolume(key, fallback) {
  const n = Number(localStorage.getItem(key));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function setVolume(level) {
  const audio = $("audio");
  const value = Math.max(0, Math.min(1, Number(level) || 0));
  if (audio) audio.volume = value;
  for (const id of ["volume", "mini-volume"]) {
    const input = $(id);
    if (!input) continue;
    input.value = String(value);
    paintRange(input);
  }
  const mute = $("btn-mute");
  if (mute) {
    mute.textContent = value <= 0.001 ? "тихо" : "звук";
    mute.title = value <= 0.001 ? "Включить звук" : "Выключить звук";
  }
  localStorage.setItem("musik_volume", String(value));
  if (value > 0.001) {
    volumeOn = value;
    localStorage.setItem("musik_volume_on", String(value));
  }
}

function toggleMute() {
  const audio = $("audio");
  if (!audio) return;
  if (audio.volume > 0.001) setVolume(0);
  else setVolume(volumeOn > 0.001 ? volumeOn : 1);
}

async function backTrack() {
  const audio = $("audio");
  if (!audio?.src || !current) {
    toast("Сейчас ничего не играет");
    return;
  }
  if ((audio.currentTime || 0) > 3) {
    audio.currentTime = 0;
    lastPos = 0;
    listenedAccum = 0;
    const seek = $("seek");
    if (seek) seek.value = 0;
    setSeekPct(0);
    $("time-cur").textContent = "0:00";
    if (audio.paused) audio.play().then(() => setPlayIcon(true)).catch(() => {});
    return;
  }
  if (localListActive()) {
    const idx = localListIndex(current.id);
    if (idx <= 0) {
      audio.currentTime = 0;
      return;
    }
    playLocalTrack(normalizeQueueTrack(playlist[idx - 1]));
    return;
  }
  const data = await api("/api/session/back", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId }),
  });
  audio.dataset.trackId = "";
  applyPlayPayload(data);
}

let resumeAfterSeek = false;

function finishSeek() {
  const audio = $("audio");
  seeking = false;
  lastPos = audio.currentTime || 0;
  if (resumeAfterSeek && audio.paused && audio.src) {
    audio.play().catch(() => {});
  }
  resumeAfterSeek = false;
}

function commitSeek() {
  const audio = $("audio");
  const seek = $("seek");
  if (!seeking) return;
  if (!audio.duration || !Number.isFinite(audio.duration)) {
    finishSeek();
    return;
  }
  const t = Math.max(0, Math.min(audio.duration - 0.05, (Number(seek.value) / 1000) * audio.duration));
  if (!audio.paused) resumeAfterSeek = true;
  audio.currentTime = t;
  lastPos = t;
  setSeekPct((t / audio.duration) * 100);
  if (Math.abs((audio.currentTime || 0) - t) < 0.05 && !audio.seeking) finishSeek();
}

// ---- Playback sync (reload resume + hand-off between devices) ----
// The server keeps one "where am I listening" row. Only the tab that is
// actually playing writes it (syncOwner); every other tab or device reads it,
// pauses itself when someone else starts playing, and keeps its paused player
// cued to the latest track and position, so pressing play continues there.
const syncTabId = randomId(); // per page load: two tabs are two players
const SYNC_WRITE_MS = 5000;
const SYNC_POLL_MS = 5000;
let syncOwner = false;
let lastSyncWrite = 0;
let lastSyncSeen = 0; // ms timestamp of the newest state already applied/written

function syncStamp(st) {
  const t = Date.parse(st?.updated_at || "");
  return Number.isFinite(t) ? t : 0;
}

// claim=true when playback starts on this tab (takes the state over); other
// writes are heartbeats the server accepts only while this tab still owns it.
function pushPlaybackState({ playing, keepalive = false, claim = false } = {}) {
  const audio = $("audio");
  if (!syncOwner || !current?.id) return Promise.resolve(null);
  lastSyncWrite = Date.now();
  const body = JSON.stringify({
    session_id: sessionId || "",
    track_id: current.id,
    position_sec: audio.currentTime || 0,
    listened_sec: listenedAccum,
    playing: typeof playing === "boolean" ? playing : !audio.paused,
    client_id: syncTabId,
    device_id: persistentDeviceId(),
    claim,
  });
  return fetch("/api/playback/state", {
    method: "PUT",
    credentials: "same-origin",
    // Multi-user routes reject writes without the session CSRF header; this
    // direct fetch bypasses api(), so include it explicitly like other writes.
    headers: { "Content-Type": "application/json", ...csrfHeaders() },
    body,
    keepalive,
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d?.state) return null;
      if (d.ok) {
        const at = syncStamp(d.state);
        if (at > lastSyncSeen) lastSyncSeen = at;
      } else {
        // Another device claimed playback in the meantime.
        lastSyncSeen = syncStamp(d.state);
        yieldPlayback(d.state).catch(() => {});
      }
      return d;
    })
    .catch(() => null);
}

// Another device owns playback now: stop here (ownership first, so the pause
// handler does not write back) and cue its track and position.
async function yieldPlayback(st, track) {
  const audio = $("audio");
  syncOwner = false;
  if (st.playing && !audio.paused) {
    audio.pause();
    setPlayIcon(false);
    toast("Играет на другом устройстве");
  }
  if (audio.paused) await cuePlaybackState(st, track);
}

// Cue the given state into this (paused) player: same session, same track,
// same position and listened time. Refreshes the queue/playlist when the
// track changed, so next/prev continue the same list.
async function cuePlaybackState(st, track) {
  const audio = $("audio");
  if (st.session_id && st.session_id !== sessionId) setSession(st.session_id);
  if (current?.id === st.track_id && audio.src) {
    if (Math.abs((audio.currentTime || 0) - st.position_sec) > 2) {
      lastPos = st.position_sec;
      audio.currentTime = st.position_sec;
    }
    listenedAccum = st.listened_sec || 0;
    return;
  }
  let cueTrack = track;
  if (sessionId) {
    try {
      const now = await api(`/api/now?session_id=${encodeURIComponent(sessionId)}`);
      applyPlayPayload({ ...now, current: null }, { autoplay: false });
      // /api/now carries impression_id for the session's current track, which
      // ties the resumed listen to the original recommendation.
      if (now?.current?.id === st.track_id) cueTrack = now.current;
    } catch (_) {
      setSession(null);
    }
  }
  if (!cueTrack) return;
  audio.dataset.trackId = "";
  renderNow(cueTrack, {
    autoplay: false,
    announce: false,
    startAt: st.position_sec,
    listened: st.listened_sec,
  });
}

// Boot: resume where the owner last listened (this or another device).
async function restorePlayback() {
  let data = null;
  try {
    data = await api("/api/playback/state");
  } catch (_) {}
  const st = data?.state;
  if (st?.track_id) {
    lastSyncSeen = syncStamp(st);
    await cuePlaybackState(st, data.track);
    return;
  }
  // No saved position yet: fall back to the session this browser remembers.
  if (!sessionId) return;
  try {
    const now = await api(`/api/now?session_id=${encodeURIComponent(sessionId)}`);
    if (now?.current) applyPlayPayload(now, { autoplay: false });
  } catch (_) {
    setSession(null);
  }
}

async function pollPlaybackState() {
  const audio = $("audio");
  if (!authReady) return;
  if (document.hidden && audio.paused) return;
  let data;
  try {
    data = await api("/api/playback/state");
  } catch (_) {
    return;
  }
  const st = data?.state;
  if (!st?.track_id || st.client_id === syncTabId) return;
  const at = syncStamp(st);
  if (at <= lastSyncSeen) return;
  lastSyncSeen = at;
  await yieldPlayback(st, data.track);
}

// After a deploy an open tab (a phone keeps them for days) would go on running
// the old app.js, which knows nothing about new features such as the sync
// above. /api/health reports a hash of the UI files; when it changes the page
// reloads itself as soon as nothing is playing, and resumes where it was.
const VERSION_CHECK_MS = 60000;
let loadedStaticVersion = "";
let reloadPending = false;

async function checkStaticVersion() {
  let health;
  try {
    const res = await fetch("/api/health", { cache: "no-store", credentials: "same-origin" });
    health = await res.json();
  } catch (_) {
    return;
  }
  const v = health?.static || "";
  if (!v) return;
  if (!loadedStaticVersion) {
    loadedStaticVersion = v;
    return;
  }
  if (v !== loadedStaticVersion) {
    reloadPending = true;
    reloadIfIdle();
  }
}

function reloadIfIdle() {
  const audio = $("audio");
  // "ended" and a skip also pause for a moment before the next track starts.
  if (!reloadPending || (audio && (!audio.paused || audio.ended))) return;
  pushPlaybackState({ playing: false, keepalive: true });
  location.reload();
}

function wireSync() {
  setInterval(() => pollPlaybackState().catch(() => {}), SYNC_POLL_MS);
  checkStaticVersion();
  setInterval(() => checkStaticVersion(), VERSION_CHECK_MS);
  // iOS restores pages from the back/forward cache without a reload.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      checkStaticVersion();
      pollPlaybackState().catch(() => {});
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pushPlaybackState({ keepalive: true });
    else {
      checkStaticVersion();
      pollPlaybackState().catch(() => {});
    }
  });
  window.addEventListener("focus", () => pollPlaybackState().catch(() => {}));
  // Closing the tab stops the music: save the position as paused.
  window.addEventListener("pagehide", () => pushPlaybackState({ playing: false, keepalive: true }));
}

// ---- MCP / remote device control ----
// Every open tab registers this browser as a controllable device and long-polls
// the command queue. The MCP backend creates/updates the session and sends
// play_session/pause/resume/seek/next/previous/volume; this tab executes the
// command on the real <audio> element and acknowledges it.
const DEVICE_CAPABILITIES = ["play_session", "pause", "resume", "seek", "next", "previous", "volume"];
let deviceControlWanted = false;
let deviceControlRunning = false;
const seenDeviceCommands = new Map();

function deviceCommandError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function deviceSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function registerBrowserDevice() {
  await api("/api/devices/register", {
    method: "POST",
    body: JSON.stringify({
      device_id: persistentDeviceId(),
      name: browserDeviceName(),
      kind: "web",
      controllable: true,
      capabilities: DEVICE_CAPABILITIES,
    }),
  });
}

function stopDeviceControl() {
  deviceControlWanted = false;
}

function startDeviceControl() {
  if (!$("audio")) return;
  deviceControlWanted = true;
  if (deviceControlRunning) return;
  deviceControlRunning = true;
  runDeviceControlLoop()
    .catch((e) => console.warn("device control", e))
    .finally(() => {
      deviceControlRunning = false;
      if (deviceControlWanted) setTimeout(() => { if (deviceControlWanted) startDeviceControl(); }, 3000);
    });
}

async function runDeviceControlLoop() {
  while (deviceControlWanted) {
    try {
      await registerBrowserDevice();
      break;
    } catch (e) {
      if (String(e?.message || e) === "unauthorized") { deviceControlWanted = false; return; }
      await deviceSleep(3000);
    }
  }
  while (deviceControlWanted) {
    let data;
    try {
      data = await api(`/api/devices/${encodeURIComponent(persistentDeviceId())}/commands?wait=25`);
    } catch (e) {
      if (String(e?.message || e) === "unauthorized") { deviceControlWanted = false; return; }
      await deviceSleep(3000);
      continue;
    }
    for (const cmd of data?.commands || []) {
      if (!deviceControlWanted) break;
      await handleDeviceCommand(cmd);
    }
  }
}

async function handleDeviceCommand(cmd) {
  const id = String(cmd?.id || "");
  if (!id) return;
  if (seenDeviceCommands.has(id)) {
    await ackDeviceCommand(id, seenDeviceCommands.get(id)).catch(() => {});
    return;
  }
  let ack;
  try {
    ack = await executeDeviceCommand(cmd);
  } catch (e) {
    ack = { ok: false, error: (e && e.code) ? e.code : String(e?.message || e) };
  }
  if (seenDeviceCommands.size > 100) {
    seenDeviceCommands.delete(seenDeviceCommands.keys().next().value);
  }
  seenDeviceCommands.set(id, ack);
  try {
    await ackDeviceCommand(id, ack);
  } catch (e) {
    console.warn("device command ack failed", e);
  }
}

async function ackDeviceCommand(id, ack) {
  await api(`/api/devices/${encodeURIComponent(persistentDeviceId())}/commands/${encodeURIComponent(id)}/ack`, {
    method: "POST",
    body: JSON.stringify({ ok: !!ack.ok, error: ack.error || "", result: ack.result || null }),
  });
}

async function executeDeviceCommand(cmd) {
  const payload = cmd?.payload && typeof cmd.payload === "object" ? cmd.payload : {};
  const audio = $("audio");
  if (!audio) throw deviceCommandError("no_audio");
  switch (cmd.action) {
    case "play_session": {
      if (!payload.session_id) throw deviceCommandError("bad_payload");
      const now = await api(`/api/now?session_id=${encodeURIComponent(payload.session_id)}`);
      const wasSame = Number(current?.id) === Number(now?.current?.id) && !!audio.src;
      applyPlayPayload(now, { autoplay: false });
      setView("player");
      if (payload.autoplay === false) {
        syncOwner = true;
        await pushPlaybackState({ playing: false, claim: true });
        return { ok: true, result: { session_id: payload.session_id, track_id: current?.id || 0, playing: false } };
      }
      try {
        await audio.play();
      } catch (_) {
        setPlayIcon(false);
        throw deviceCommandError("autoplay_blocked");
      }
      setPlayIcon(true);
      syncOwner = true;
      await pushPlaybackState({ playing: true, claim: true });
      if (!wasSame && current?.id) {
        postEvent("track_start", { track_id: current.id, impression_id: current?.impression_id }).catch(() => {});
      }
      toast(`MCP: ${current?.title || "воспроизведение"}`);
      return { ok: true, result: { session_id: payload.session_id, track_id: current?.id || 0, playing: true, position_sec: audio.currentTime || 0 } };
    }
    case "pause": {
      audio.pause();
      setPlayIcon(false);
      await pushPlaybackState({ playing: false });
      return { ok: true, result: { playing: false, track_id: current?.id || 0, position_sec: audio.currentTime || 0 } };
    }
    case "resume": {
      if (!audio.src || !current?.id) throw deviceCommandError("nothing_playing");
      try {
        await audio.play();
      } catch (_) {
        throw deviceCommandError("autoplay_blocked");
      }
      setPlayIcon(true);
      syncOwner = true;
      await pushPlaybackState({ playing: true, claim: true });
      return { ok: true, result: { playing: true, track_id: current.id, position_sec: audio.currentTime || 0 } };
    }
    case "seek": {
      if (!audio.src || !current?.id) throw deviceCommandError("nothing_playing");
      let pos = Number(payload.position_sec);
      if (!Number.isFinite(pos) || pos < 0) pos = 0;
      if (Number.isFinite(audio.duration) && audio.duration > 0) pos = Math.min(pos, audio.duration);
      audio.currentTime = pos;
      lastPos = pos;
      if (audio.duration && Number.isFinite(audio.duration)) {
        setSeekPct((pos / audio.duration) * 100);
        const seek = $("seek");
        if (seek) seek.value = Math.round((pos / audio.duration) * 1000);
        $("time-cur").textContent = fmtTime(pos);
      }
      await pushPlaybackState({ playing: !audio.paused });
      return { ok: true, result: { position_sec: pos, track_id: current.id } };
    }
    case "next": {
      if (!sessionId || !current?.id) throw deviceCommandError("nothing_playing");
      await skipTrack();
      return { ok: true, result: { track_id: current?.id || 0 } };
    }
    case "previous": {
      if (!sessionId || !current?.id) throw deviceCommandError("nothing_playing");
      await backTrack();
      return { ok: true, result: { track_id: current?.id || 0 } };
    }
    case "volume": {
      let level = Number(payload.level);
      if (!Number.isFinite(level)) level = 0;
      setVolume(level);
      return { ok: true, result: { volume: Number($("audio")?.volume ?? level) } };
    }
    default:
      throw deviceCommandError("unknown_action");
  }
}

function wireAudio() {
  const audio = $("audio");
  const seek = $("seek");

  audio.addEventListener("timeupdate", () => {
    const pos = audio.currentTime || 0;
    if (pos > lastPos) listenedAccum += pos - lastPos;
    lastPos = pos;
    if (!seeking && !audio.seeking && audio.duration && Number.isFinite(audio.duration)) {
      const pct = (pos / audio.duration) * 100;
      seek.value = Math.round((pos / audio.duration) * 1000);
      setSeekPct(pct);
      $("time-cur").textContent = fmtTime(pos);
      $("time-dur").textContent = fmtTime(audio.duration);
    }
    const now = Date.now();
    if (!audio.paused && now - lastSyncWrite > SYNC_WRITE_MS) pushPlaybackState();
    if (!audio.paused && now - lastProgressAt > 4000 && current) {
      lastProgressAt = now;
      postEvent("progress", {
        position_sec: pos,
        duration_sec: audio.duration || current.duration || 0,
        listened_sec: listenedAccum,
      }).catch(() => {});
    }
  });
  audio.addEventListener("loadedmetadata", () => {
    $("time-dur").textContent = fmtTime(audio.duration || 0);
    updatePositionState();
  });
  audio.addEventListener("play", () => {
    audio.dataset.retryAutoplay = "true";
    setPlayIcon(true);
    updatePositionState();
    // Playing here takes the shared state over from any other device.
    syncOwner = true;
    pushPlaybackState({ playing: true, claim: true });
  });
  audio.addEventListener("pause", () => {
    if (!audio.error) audio.dataset.retryAutoplay = "false";
    if (seeking || audio.seeking) return;
    setPlayIcon(false);
    updatePositionState();
    // Natural end also fires pause. Don't publish playing:false for the
    // finished track — auto-advance is about to claim the next one, and a
    // false write here makes other devices / sync think we stopped.
    if (!audio.ended) pushPlaybackState({ playing: false });
    if (reloadPending) setTimeout(reloadIfIdle, 3000);
  });
  audio.addEventListener("seeked", () => {
    finishSeek();
    updatePositionState();
    pushPlaybackState();
  });
  // A file the browser cannot play (a broken or unusual rip) fires "error" and
  // would leave the radio standing on it, silently in a background tab. Close
  // it as an ended track with no verdict, so taste is untouched, and move on.
  // Several failures in a row stop, so a dead server does not loop.
  audio.addEventListener("error", () => {
    const id = Number(audio.dataset.trackId || 0);
    const gen = Number(audio.dataset.gen || 0);
    if (!id || gen !== playbackGen || id !== current?.id || !sessionId) return;
    // A track cued paused (resume, another device playing) is not skipped.
    if (!audio.dataset.autoplay && audio.paused) return;
    if (audio.error?.code === MediaError.MEDIA_ERR_ABORTED) return;
    // Some browsers cannot decode ALAC or other valid library formats.
    // Retry this impression once through the compatible stream before skipping.
    if ((audio.error?.code === MediaError.MEDIA_ERR_DECODE || audio.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)
        && audio.dataset.compatibleRetry !== "true") {
      audio.dataset.compatibleRetry = "true";
      const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const resume = audio.dataset.retryAutoplay === "true";
      const url = new URL(`/api/stream/${id}`, location.origin);
      url.searchParams.set("q", "mp3");
      audio.src = url.href;
      if (position > 0) audio.addEventListener("loadedmetadata", () => {
        if (Number(audio.dataset.gen) !== gen || current?.id !== id) return;
        audio.currentTime = position;
        lastPos = position;
      }, { once: true });
      if (resume) audio.play().catch(() => setPlayIcon(false));
      return;
    }
    unplayableRun += 1;
    if (unplayableRun > 3) {
      toast("Не получается воспроизвести треки подряд");
      return;
    }
    const cueAt = Number(audio.dataset.cueAt || 0);
    const waited = cueAt ? Math.round((Date.now() - cueAt) / 1000) : 0;
    toast(`Не удалось воспроизвести «${current.title || "трек"}» за ${waited} с, дальше`);
    if (localListActive()) {
      const listened = listenedAccum;
      const duration = current?.duration || 0;
      reportClosing("track_end", "unplayable", id, current?.impression_id, listened, duration)
        .finally(() => stepLocal(id, 1));
      return;
    }
    postEvent("track_end", {
      reason: "unplayable",
      track_id: id,
      impression_id: current?.impression_id,
      listened_sec: listenedAccum,
      duration_sec: current?.duration || 0,
    }).catch(console.error);
  });
  audio.addEventListener("playing", () => {
    unplayableRun = 0;
  });
  audio.addEventListener("ended", () => {
    const id = Number(audio.dataset.trackId || 0);
    const gen = Number(audio.dataset.gen || 0);
    if (!id || gen !== playbackGen || id !== current?.id) return;
    const impression = current?.impression_id;
    const listened = listenedAccum;
    const duration = audio.duration || current?.duration || 0;
    // Cue the locally known next track immediately. Manual skip feels fast
    // because the tap starts the request; natural end used to sit silent for
    // the whole track_end round-trip (taste persist + queue refill).
    if (localListActive()) {
      const impression = current?.impression_id;
      const listened = listenedAccum;
      const duration = audio.duration || current?.duration || 0;
      const nextTrack = localNextTrack(id);
      const replaying = trackLoop && nextTrack && Number(nextTrack.id) === id;
      if (nextTrack) playLocalTrack(nextTrack, { announce: false });
      if (!(replaying && trackLoopReported)) {
        if (replaying) trackLoopReported = true;
        reportClosing("track_end", "completed", id, impression, listened, duration).then(() => {
          if (!replaying && nextTrack && Number(current?.id) === Number(nextTrack.id)) {
            postEvent("track_start", { track_id: nextTrack.id }).catch(() => {});
          }
        });
      }
      if (!nextTrack) {
        playListSuccessor().then((ok) => {
          if (!ok) {
            setPlayIcon(false);
            toast("Конец плейлиста");
          }
        }).catch((e) => {
          setPlayIcon(false);
          toast(e.message || "Конец плейлиста");
        });
      }
      return;
    }
    const localNext = peekLocalNext(id);
    if (localNext) renderNow(localNext, { announce: false });
    postEvent("track_end", {
      reason: "completed",
      track_id: id,
      impression_id: impression,
      listened_sec: listened,
      duration_sec: duration,
    })
      .then((data) => {
        const nextId = Number(data?.next?.id || data?.next_id || 0);
        // renderNow above skipped track_start; record it once the server
        // confirms the same next track (a different next already announced).
        if (
          localNext &&
          nextId &&
          Number(localNext.id) === nextId &&
          Number(current?.id) === nextId
        ) {
          postEvent("track_start", { track_id: nextId }).catch(() => {});
        }
      })
      .catch(console.error);
  });

  const startSeek = () => {
    seeking = true;
  };
  seek.addEventListener("pointerdown", startSeek);
  seek.addEventListener("mousedown", startSeek);
  seek.addEventListener("touchstart", startSeek, { passive: true });
  seek.addEventListener("pointerup", commitSeek);
  seek.addEventListener("mouseup", commitSeek);
  seek.addEventListener("touchend", commitSeek);
  seek.addEventListener("change", commitSeek);
  seek.addEventListener("input", () => {
    seeking = true;
    if (audio.duration) {
      const t = (Number(seek.value) / 1000) * audio.duration;
      $("time-cur").textContent = fmtTime(t);
      setSeekPct((Number(seek.value) / 1000) * 100);
    }
  });
  seek.addEventListener("keydown", (e) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      seeking = true;
      setTimeout(commitSeek, 0);
    }
  });
}

const AUDIO_EXTS = new Set([".mp3", ".flac", ".m4a", ".wav", ".ogg", ".opus"]);
const ARCHIVE_EXTS = [".zip", ".tar", ".tar.gz", ".tgz"];
const UPLOAD_BATCH = 8;

function uploadSupported(name) {
  const lower = String(name || "").toLowerCase();
  return AUDIO_EXTS.has(audioExt(lower)) || ARCHIVE_EXTS.some((ext) => lower.endsWith(ext));
}

function audioExt(name) {
  const i = String(name || "").lastIndexOf(".");
  return i < 0 ? "" : String(name).slice(i).toLowerCase();
}

function fileRelPath(file) {
  return String(file._relPath || file.webkitRelativePath || file.name || "").replaceAll("\\", "/");
}

function withRelPath(file, rel) {
  try {
    Object.defineProperty(file, "_relPath", { value: rel.replaceAll("\\", "/"), configurable: true });
  } catch (_) {}
  return file;
}

function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const out = [];
    const tick = () => {
      reader.readEntries((entries) => {
        if (!entries.length) {
          resolve(out);
          return;
        }
        out.push(...entries);
        tick();
      }, reject);
    };
    tick();
  });
}

async function filesFromEntry(entry, prefix = "") {
  if (!entry) return [];
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [withRelPath(file, prefix + file.name)];
  }
  if (!entry.isDirectory) return [];
  const nextPrefix = prefix + entry.name + "/";
  const children = await readAllEntries(entry.createReader());
  const nested = await Promise.all(children.map((child) => filesFromEntry(child, nextPrefix)));
  return nested.flat();
}

async function filesFromDataTransfer(dt) {
  const items = [...(dt.items || [])];
  if (items.some((item) => typeof item.webkitGetAsEntry === "function" && item.webkitGetAsEntry())) {
    const groups = await Promise.all(
      items
        .filter((item) => item.kind === "file")
        .map((item) => filesFromEntry(item.webkitGetAsEntry()))
    );
    return groups.flat();
  }
  return [...(dt.files || [])];
}

function setUploadBusy(busy) {
  ["btn-upload-file", "btn-upload-files", "btn-upload-folder"].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.disabled = busy;
    btn.classList.toggle("loading", busy);
  });
  $("upload-drop")?.classList.toggle("is-busy", busy);
}

function setOpBar({ state = "idle", title, detail, pct } = {}) {
  const bar = $("op-bar");
  const fill = $("op-fill");
  const titleEl = $("op-title");
  const detailEl = $("op-detail");
  const pctEl = $("op-pct");
  const track = $("op-track");
  if (!bar) return;
  const value = Math.max(0, Math.min(100, Number(pct) || 0));
  bar.dataset.state = state;
  if (titleEl && title) titleEl.textContent = title;
  if (detailEl && detail != null) detailEl.textContent = detail;
  if (pctEl) pctEl.textContent = `${Math.round(value)}%`;
  if (fill) fill.style.setProperty("--op-pct", `${value}%`);
  if (track) track.setAttribute("aria-valuenow", String(Math.round(value)));
}

function jobProgress(job) {
  const prog = job?.progress || job?.result?.progress || {};
  const pct = Number(prog.pct);
  const bits = [prog.phase, prog.message].filter(Boolean);
  return {
    pct: Number.isFinite(pct) ? pct : null,
    detail: bits.join(" · ") || "",
  };
}

const JOB_NAMES = {
  full_rescan: "Обновление библиотеки",
  scan: "Сканирование",
  embed: "Аудиоэмбеддинги",
  clusters: "Кластеры",
  library_map: "Карта библиотеки",
  daily: "Daily Mix",
  album_tips: "Подсказки альбомов",
  mix_pack: "Набор миксов",
  deezer: "Обложки и тексты",
};

const JOB_STATES = {
  pending: "В очереди",
  running: "Выполняется",
  done: "Готово",
  failed: "Ошибка",
};

function renderBackgroundJobs(jobs) {
  const list = $("jobs-list");
  const badge = $("jobs-badge");
  if (!list || !badge) return;
  const active = jobs.filter((job) => job.status === "pending" || job.status === "running");
  badge.textContent = active.length ? `${active.length} активн.` : "нет активных";
  list.replaceChildren();
  if (!jobs.length) {
    const empty = document.createElement("p");
    empty.className = "jobs-empty";
    empty.textContent = "Фоновых задач пока нет.";
    list.append(empty);
    return;
  }
  jobs.slice(0, 12).forEach((job) => {
    const progress = jobProgress(job);
    const pct = job.status === "done"
      ? 100
      : Math.max(0, Math.min(100, progress.pct ?? 0));
    const row = document.createElement("article");
    row.className = "job-row";
    row.dataset.status = job.status || "";

    const head = document.createElement("div");
    head.className = "job-row-head";
    const title = document.createElement("strong");
    title.textContent = `${JOB_NAMES[job.kind] || job.kind || "Задача"} #${job.id}`;
    const state = document.createElement("span");
    state.className = "job-state";
    state.textContent = JOB_STATES[job.status] || job.status || "—";
    head.append(title, state);

    const track = document.createElement("div");
    track.className = "job-progress";
    const fill = document.createElement("span");
    fill.style.setProperty("--job-pct", `${pct}%`);
    track.append(fill);

    const meta = document.createElement("div");
    meta.className = "job-row-meta";
    const message = document.createElement("span");
    message.className = "job-message";
    message.textContent = job.error || progress.detail || (job.status === "pending" ? "Ожидает запуска" : "—");
    const percent = document.createElement("span");
    percent.textContent = `${Math.round(pct)}%`;
    meta.append(message, percent);
    row.append(head, track, meta);
    list.append(row);
  });
}

async function refreshBackgroundJobs({ initial = false } = {}) {
  const out = await api("/api/jobs?limit=20");
  const jobs = Array.isArray(out?.jobs) ? out.jobs : [];
  if (!initial) {
    let libraryChanged = false;
    jobs.forEach((job) => {
      const previous = knownJobStatuses.get(job.id);
      if (previous && previous !== job.status && job.status === "done") {
        toast(`${JOB_NAMES[job.kind] || job.kind} завершено`);
        if (["full_rescan", "scan", "embed", "clusters", "deezer"].includes(job.kind)) {
          libraryChanged = true;
        }
      } else if (previous && previous !== job.status && job.status === "failed") {
        toast(`${JOB_NAMES[job.kind] || job.kind}: ошибка`);
      }
    });
    if (libraryChanged) {
      library = [];
      homeHydrated = false;
      loadLibrary().catch(() => {});
      loadHomeCatalog().catch(() => {});
    }
  }
  jobs.forEach((job) => knownJobStatuses.set(job.id, job.status));
  renderBackgroundJobs(jobs);
  return jobs;
}

function startBackgroundJobsMonitor() {
  clearInterval(backgroundJobsTimer);
  refreshBackgroundJobs({ initial: true }).catch(console.error);
  backgroundJobsTimer = setInterval(() => {
    if (!document.hidden) refreshBackgroundJobs().catch(() => {});
  }, 3000);
}

function queueMusicUpload(fileList) {
  const files = [...fileList];
  if (!files.length) return Promise.resolve();
  const waiting = uploadQueueDepth;
  uploadQueueDepth++;
  if (waiting > 0) {
    toast(`Добавлено в очередь загрузки: ${files.length}`);
  }
  uploadQueue = uploadQueue
    .catch(() => {})
    .then(() => uploadMusicFiles(files))
    .finally(() => {
      uploadQueueDepth = Math.max(0, uploadQueueDepth - 1);
    });
  return uploadQueue;
}

async function uploadMusicFiles(fileList) {
  const all = [...fileList];
  const files = all.filter((f) => uploadSupported(f.name));
  const skippedExt = all.length - files.length;
  if (!files.length) {
    setOpBar({
      state: "error",
      title: "Нет музыки или поддерживаемых архивов",
      detail: skippedExt
        ? `Пропущено ${skippedExt}: нужны аудиофайлы, ZIP, TAR или TAR.GZ.`
        : "Файлы не выбраны.",
      pct: 0,
    });
    return;
  }
  setUploadBusy(true);
  setOpBar({
    state: "run",
    title: "Загрузка на диск",
    detail: `0 из ${files.length}`,
    pct: 0,
  });
  let saved = 0;
  let skipped = skippedExt;
  try {
    for (let i = 0; i < files.length; i += UPLOAD_BATCH) {
      const batch = files.slice(i, i + UPLOAD_BATCH);
      const fd = new FormData();
      batch.forEach((file) => {
        fd.append("file", file);
        fd.append("path", fileRelPath(file));
      });
      const res = await fetch("/api/library/upload", {
        method: "POST",
        credentials: "same-origin",
        headers: csrfHeaders(),
        body: fd,
      });
      if (res.status === 401) {
        showLogin("Нужен вход");
        throw new Error("unauthorized");
      }
      if (!res.ok) {
        let msg = res.statusText;
        try {
          const j = await res.json();
          msg = j.error || msg;
        } catch (_) {}
        throw new Error(msg);
      }
      const out = await res.json();
      saved += Number(out.count || 0);
      skipped += Array.isArray(out.skipped) ? out.skipped.length : 0;
      const done = Math.min(i + batch.length, files.length);
      setOpBar({
        state: "run",
        title: "Загрузка на диск",
        detail: `${done} из ${files.length} · треков сохранено ${saved}${skipped ? ` · пропущено ${skipped}` : ""}`,
        pct: (done / files.length) * 55,
      });
    }
    if (!saved) {
      setOpBar({
        state: "error",
        title: "Ничего не сохранено",
        detail: skipped ? `Пропущено ${skipped} файлов.` : "Сервер не принял файлы.",
        pct: 0,
      });
      return;
    }
    setOpBar({
      state: "run",
      title: "Постановка в очередь",
      detail: `На диске ${saved} файлов. Создаём фоновую задачу…`,
      pct: 95,
    });
    const job = await api("/api/library/rescan", { method: "POST", body: "{}" });
    const id = job.id || job.job_id;
    await refreshBackgroundJobs().catch(() => {});
    setOpBar({
      state: "done",
      title: "Файлы загружены",
      detail: skipped
        ? `Добавлено ${saved}, пропущено ${skipped}. Обработка идёт в задаче #${id || "—"}.`
        : `Добавлено ${saved}. Обработка идёт в задаче #${id || "—"}.`,
      pct: 100,
    });
    toast(`Фоновая задача #${id || "—"} добавлена`);
  } catch (e) {
    setOpBar({
      state: "error",
      title: "Операция прервалась",
      detail: e.message || String(e),
      pct: 0,
    });
  } finally {
    setUploadBusy(false);
    ["upload-file", "upload-files", "upload-folder"].forEach((id) => {
      const el = $(id);
      if (el) el.value = "";
    });
  }
}

function wireUploads() {
  const bind = (btnId, inputId) => {
    const btn = $(btnId);
    const input = $(inputId);
    if (!btn || !input) return;
    btn.onclick = () => input.click();
    input.onchange = () => {
      if (input.files?.length) queueMusicUpload(input.files).catch((e) => {
        setOpBar({ state: "error", title: "Ошибка", detail: e.message || String(e), pct: 0 });
      });
    };
  };
  bind("btn-upload-file", "upload-file");
  bind("btn-upload-files", "upload-files");
  bind("btn-upload-folder", "upload-folder");

  const zone = $("upload-drop");
  const view = $("view-upload");
  if (!zone || !view) return;
  zone.onclick = () => $("upload-files")?.click();
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      $("upload-files")?.click();
    }
  });

  let dragDepth = 0;
  const highlight = (on) => zone.classList.toggle("is-drag", on);
  const onDragOver = (e) => {
    if (![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragEnter = (e) => {
    if (![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    highlight(true);
  };
  const onDragLeave = () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) highlight(false);
  };
  const onDrop = (e) => {
    if (![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    dragDepth = 0;
    highlight(false);
    filesFromDataTransfer(e.dataTransfer)
      .then((files) => queueMusicUpload(files))
      .catch((err) => setOpBar({ state: "error", title: "Ошибка", detail: err.message || String(err), pct: 0 }));
  };
  [view].forEach((el) => {
    el.addEventListener("dragenter", onDragEnter);
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
  });
}

async function refreshMixes() {
  const btn = $("btn-refresh-mixes");
  const label = $("refresh-label");
  const status = $("job-status");
  btn.disabled = true;
  btn.classList.add("loading");
  label.textContent = "Собираем…";
  status.hidden = false;
  status.textContent = "Миксы генерируются в фоне";
  try {
    const job = await api("/api/jobs/mix_pack", { method: "POST", body: "{}" });
    const id = job.id || job.job_id;
    toast("Миксы поставлены в очередь");
    clearInterval(jobPollTimer);
    let tries = 0;
    jobPollTimer = setInterval(async () => {
      tries++;
      try {
        if (id) {
          const j = await api(`/api/jobs/${id}`);
          const prog = j.progress || j.result?.progress;
          if (prog?.message) {
            status.textContent = prog.message;
          } else if (prog?.pct != null) {
            status.textContent = `${prog.phase || "job"} ${prog.pct}%`;
          }
          if (j.status === "done") {
            clearInterval(jobPollTimer);
            status.textContent = "Готово";
            toast("Миксы обновлены");
            await Promise.all([loadMixes(), loadSimilarRecs()]);
            setTimeout(() => {
              status.hidden = true;
            }, 1500);
            btn.disabled = false;
            btn.classList.remove("loading");
            label.textContent = "Обновить миксы";
            return;
          }
          if (j.status === "failed") {
            clearInterval(jobPollTimer);
            status.hidden = true;
            btn.disabled = false;
            btn.classList.remove("loading");
            label.textContent = "Обновить миксы";
            toast(j.error || "Не удалось обновить миксы");
            return;
          }
        }
      } catch (e) {
        console.warn("mix job poll failed", e);
      }
      if (tries > 40) {
        clearInterval(jobPollTimer);
        await Promise.all([loadMixes(), loadSimilarRecs()]);
        status.hidden = true;
        btn.disabled = false;
        btn.classList.remove("loading");
        label.textContent = "Обновить миксы";
        toast("Проверь полки — возможно уже готово");
      }
    }, 2000);
  } catch (e) {
    status.hidden = true;
    btn.disabled = false;
    btn.classList.remove("loading");
    label.textContent = "Обновить миксы";
    toast(e.message || String(e));
  }
}

let selectedPlaylistId = null;
let playlistCache = [];
let plAddTimer = null;
let playlistPickTrackId = null;
let playlistPickTrackIds = [];

function isCustomPlaylist(pl) {
  return pl && (pl.type === "manual" || pl.type === "smart" || pl.kind === "user");
}

function playlistKindLabel(pl) {
  if (!pl) return "свой список";
  if (typeof pl === "string") {
    if (pl === "smart") return "собирается сам";
    if (pl === "generated") return "микс";
    return "свой список";
  }
  if (pl.type === "smart") return "собирается сам";
  if (isCustomPlaylist(pl)) return "свой список";
  return "микс";
}

async function addTracksToPlaylist(playlistId, trackIds) {
  const ids = [...new Set((trackIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return toast("Нечего добавить");
  try {
    const data = await api(`/api/playlists/${playlistId}/tracks`, {
      method: "POST",
      body: JSON.stringify({ track_ids: ids, source: "manual" }),
    });
    const added = data.added ?? ids.length;
    const skipped = data.skipped || 0;
    if (added && skipped) toast(`Добавлено ${added}, уже были ${skipped}`);
    else if (added) toast(added === 1 ? "Добавлено в плейлист" : `Добавлено ${added} ${ruTracks(added)}`);
    else toast("Это уже есть в плейлисте");
    if (selectedPlaylistId === Number(playlistId) && $("pl-detail") && !$("pl-detail").hidden) {
      await refreshPlaylistTracks(playlistId);
    }
    loadPlaylists().catch(() => {});
  } catch (e) {
    const msg = e.message || String(e);
    toast(/duplicate/i.test(msg) ? "Эта песня уже в плейлисте" : msg);
  }
}

async function addTrackToPlaylist(playlistId, trackId) {
  return addTracksToPlaylist(playlistId, [trackId]);
}

function closePlaylistPicker() {
  playlistPickTrackId = null;
  playlistPickTrackIds = [];
  const box = $("pl-picker");
  if (box) box.hidden = true;
}

async function pickPlaylistForTracks(trackIds) {
  const ids = [...new Set((trackIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return toast("Нечего добавить");
  playlistPickTrackIds = ids;
  playlistPickTrackId = ids[0];
  if (!playlistCache.length) {
    const data = await api("/api/playlists");
    playlistCache = data.playlists || [];
  }
  const box = $("pl-picker");
  const list = $("pl-picker-list");
  if (!box || !list) return;
  const manuals = playlistCache.filter((p) => isCustomPlaylist(p) && p.type !== "smart");
  list.innerHTML = manuals.length
    ? manuals
        .map(
          (p) =>
            `<button type="button" data-pick-pl="${p.id}">${escapeHtml(p.name)} · ${p.track_count || 0}</button>`
        )
        .join("")
    : '<p class="sub">Пока нет своего плейлиста — создай ниже.</p>';
  list.querySelectorAll("[data-pick-pl]").forEach((btn) => {
    btn.onclick = async () => {
      const id = Number(btn.dataset.pickPl);
      const tracks = playlistPickTrackIds.length ? playlistPickTrackIds : [playlistPickTrackId];
      closePlaylistPicker();
      await addTracksToPlaylist(id, tracks);
    };
  });
  box.hidden = false;
}

async function pickPlaylistForTrack(trackId) {
  return pickPlaylistForTracks([trackId]);
}

async function hideNow(targetType, preset) {
  if (!current?.id) return toast("Сейчас ничего не играет");
  const body = {
    target_type: targetType,
    action: "block",
    scope: preset === "session" ? "session" : "global",
    session_id: sessionId || undefined,
    preset,
    track_id: current.id,
    artist: current.artist,
    album: current.album,
  };
  const data = await api("/api/rules", { method: "POST", body: JSON.stringify(body) });
  toast(targetType === "artist" ? "Артист скрыт" : "Трек скрыт");
  if (data.playback) applyPlayPayload(data.playback);
  loadSimilarRecs().catch(() => {});
  loadMixes().catch(() => {});
  if ($("rules-box")) loadRules().catch(() => {});
}

async function loadContexts() {
  const box = $("contexts-box");
  if (!box) return;
  const data = await api("/api/contexts");
  const items = data.contexts || [];
  const kindLabel = { mood: "настроение", place: "место", activity: "занятие" };
  box.innerHTML = `<header class="panel-head">
      <h3>Настроение</h3>
      <p>Подсказка радио: ночь, дорога, уборка. Можно включить несколько сразу.</p>
    </header>
    <div class="profile-compose">
      <input id="ctx-name" type="text" placeholder="Ночная дорога" aria-label="Название настроения" />
      <select id="ctx-kind" aria-label="Тип">
        <option value="mood">настроение</option>
        <option value="place">место</option>
        <option value="activity">занятие</option>
      </select>
      <button type="button" class="btn" id="btn-ctx-create">Добавить</button>
    </div>
    <div id="ctx-list">${items.map((c) => `
      <div class="collection-item">
        <span>${escapeHtml(c.name)}<small> · ${escapeHtml(kindLabel[c.kind] || c.kind)}</small></span>
        <span class="profile-row-actions">
          <button type="button" class="chip context-chip" data-ctx="${c.context_id}" data-on="1">в радио</button>
          <button type="button" class="chip" data-ctx="${c.context_id}" data-on="0">выкл</button>
          <button type="button" class="chip" data-archive-ctx="${c.context_id}">удалить</button>
        </span>
      </div>`).join("") || "<p class='profile-empty'>Пока пусто — добавь, если хочешь сменить настроение</p>"}</div>`;
  $("btn-ctx-create").onclick = async () => {
    await api("/api/contexts", {
      method: "POST",
      body: JSON.stringify({
        name: $("ctx-name").value,
        kind: $("ctx-kind").value,
        influence: 1,
        learning_enabled: true,
      }),
    });
    toast("Добавлено");
    loadContexts();
  };
  box.querySelectorAll("[data-ctx]").forEach((btn) => {
    btn.onclick = async () => {
      if (!sessionId) return toast("Сначала запусти радио");
      const on = btn.dataset.on === "1";
      await api(`/api/contexts/${btn.dataset.ctx}/${on ? "activate" : "deactivate"}`, {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      });
      toast(on ? "Включено в радио" : "Выключено");
    };
  });
  box.querySelectorAll("[data-archive-ctx]").forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/contexts/${btn.dataset.archiveCtx}`, { method: "DELETE" });
      loadContexts();
    };
  });
}

async function loadRules() {
  const box = $("rules-box");
  if (!box) return;
  const data = await api("/api/rules?all=1");
  const items = data.rules || [];
  const actionLabel = { block: "скрыто", downrank: "реже", cooldown: "пауза" };
  const targetLabel = { track: "трек", artist: "артист", album: "альбом", genre: "жанр", cluster: "похожее" };
  box.innerHTML = `<header class="panel-head">
      <h3>Скрыто</h3>
      <p>Не попадает в радио, миксы и рекомендации, пока запрет не кончится.</p>
    </header>
    <div class="profile-actions">
      <button type="button" class="btn" id="btn-rule-undo">Вернуть последнее</button>
    </div>
    ${items.map((r) => `
      <div class="collection-item">
        <span>${escapeHtml(actionLabel[r.action] || r.action)} · ${escapeHtml(targetLabel[r.target_type] || r.target_type)} «${escapeHtml(r.target_key)}»</span>
        <button type="button" class="chip" data-archive-rule="${r.rule_id}">вернуть</button>
      </div>`).join("") || "<p class='profile-empty'>Ничего не скрыто</p>"}`;
  $("btn-rule-undo").onclick = async () => {
    await api("/api/rules/undo", { method: "POST", body: "{}" });
    loadRules();
  };
  box.querySelectorAll("[data-archive-rule]").forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/rules/${btn.dataset.archiveRule}`, { method: "DELETE" });
      loadRules();
    };
  });
}

async function loadPlaylists() {
  const host = $("pl-list");
  if (!host) return;
  try {
    const data = await api("/api/playlists");
    playlistCache = data.playlists || [];
  } catch (e) {
    host.innerHTML = `<p class="sub">Не удалось загрузить плейлисты: ${escapeHtml(e.message || String(e))}</p>`;
    return;
  }
  if (!playlistCache.length) {
    host.innerHTML = '<p class="sub">Пока пусто. Создай сверху или нажми «Из библиотеки».</p>';
    return;
  }
  host.innerHTML = playlistCache
    .map(
      (p) => `
    <article class="pl-card" data-open-pl="${p.id}">
      <strong>${escapeHtml(p.name)}</strong>
      <div class="pl-meta">${p.track_count || 0} ${ruTracks(p.track_count || 0)} · ${playlistKindLabel(p)}</div>
      <div class="pl-card-actions">
        <button type="button" class="tiny" data-del-pl="${p.id}">убрать</button>
        <button type="button" class="pl-card-play" data-play-pl="${p.id}" title="Играть">играть</button>
      </div>
    </article>`
    )
    .join("");
  host.querySelectorAll("[data-open-pl]").forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest("[data-play-pl], [data-del-pl]")) return;
      openPlaylist(Number(card.dataset.openPl)).catch((err) => toast(err.message || String(err)));
    };
  });
  host.querySelectorAll("[data-play-pl]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      playUserPlaylist(b.dataset.playPl).catch((err) => toast(err.message || String(err)));
    };
  });
  host.querySelectorAll("[data-del-pl]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.delPl);
      const pl = playlistCache.find((p) => p.id === id);
      deletePlaylist(id, pl?.name || "плейлист").catch((err) => toast(err.message || String(err)));
    };
  });
}

async function deletePlaylist(id, name) {
  if (!confirm(`Удалить плейлист «${name}»?`)) return;
  await api(`/api/playlists/${id}?hard=1`, { method: "DELETE" });
  if (selectedPlaylistId === Number(id)) {
    const box = $("pl-detail");
    if (box) box.hidden = true;
    selectedPlaylistId = null;
  }
  toast("Плейлист убран");
  await loadPlaylists();
}

function ruTracks(n) {
  const abs = Math.abs(n) % 100;
  const d = abs % 10;
  if (abs > 10 && abs < 20) return "песен";
  if (d === 1) return "песня";
  if (d >= 2 && d <= 4) return "песни";
  return "песен";
}

function playlistTrackHTML(tracks, canEdit) {
  if (!tracks.length) {
    return '<p class="sub">Пусто. Ниже — вся библиотека: треки, артисты и альбомы. Нажми, чтобы добавить.</p>';
  }
  return tracks
    .map(
      (t, i) => `
      <div class="pl-track">
        <span class="sub">${i + 1}</span>
        <button type="button" class="linkish" data-play-item="${t.track_id || ""}">${escapeHtml(t.artist || t.unresolved_artist || "")} — ${escapeHtml(t.title || t.unresolved_title || "не найден")}</button>
        <span class="sub">${fmtTime(t.duration || 0)}</span>
        ${canEdit && (t.item_id || t.track_id) ? `<button type="button" class="tiny" data-del-item="${escapeHtml(t.item_id || String(t.track_id))}">убрать</button>` : "<span></span>"}
      </div>`
    )
    .join("");
}

function bindPlaylistTrackRows(box, playlistId) {
  box.querySelectorAll("[data-play-item]").forEach((btn) => {
    btn.onclick = () => {
      const tid = Number(btn.dataset.playItem);
      if (!tid) return;
      playFixed({ track_id: tid, name: btn.textContent }).catch((e) => toast(e.message || String(e)));
    };
  });
  box.querySelectorAll("[data-del-item]").forEach((b) => {
    b.onclick = async () => {
      await api(`/api/playlists/${playlistId}/tracks/${encodeURIComponent(b.dataset.delItem)}`, { method: "DELETE" });
      refreshPlaylistTracks(playlistId);
    };
  });
}

async function refreshPlaylistTracks(id) {
  const pl = await api(`/api/playlists/${id}`);
  const tracks = pl.tracks || [];
  const canEdit = isCustomPlaylist(pl);
  const count = $("pl-count");
  if (count) count.textContent = `${tracks.length} ${ruTracks(tracks.length)} · ${playlistKindLabel(pl)}`;
  const host = $("pl-now-list");
  if (host) {
    host.innerHTML = playlistTrackHTML(tracks, canEdit);
    bindPlaylistTrackRows(host, id);
  }
}

function renderPlaylistBrowser(playlistId) {
  const q = ($("pl-add-q")?.value || "").trim().toLowerCase();
  const ul = $("pl-add-list");
  const grid = $("pl-add-grid");
  if (!ul || !grid) return;
  const { artists, albums } = groupCatalog(library);

  document.querySelectorAll("#pl-add-tabs .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.plTab === plAddTab);
  });

  if (plAddTab === "tracks" || plAddTab === "favorites") {
    ul.hidden = false;
    grid.hidden = true;
    grid.innerHTML = "";
    ul.innerHTML = "";
    const source = plAddTab === "favorites" ? library.filter((t) => favoriteIds.has(t.id)) : library;
    const rows = sortTracks(
      source.filter((t) => !q || `${t.artist} ${t.title} ${t.album}`.toLowerCase().includes(q)),
      plAddSort
    ).slice(0, 400);
    if (!rows.length) {
      ul.innerHTML = `<li class="sub" style="padding:.8rem 0">${q ? "Ничего не нашлось" : "Пусто"}</li>`;
      return;
    }
    rows.forEach((t) => {
      const li = document.createElement("li");
      li.className = "track-row";
      li.innerHTML = `
        <button type="button" class="linkish">${escapeHtml(t.artist || "")} — ${escapeHtml(t.title || "")}</button>
        <span class="dur">${fmtTime(t.duration || 0)}</span>
        <span class="row-actions"><button type="button" class="tiny">добавить</button></span>`;
      const add = () => addTrackToPlaylist(playlistId, t.id);
      li.querySelector(".linkish").onclick = add;
      li.querySelector(".tiny").onclick = add;
      ul.appendChild(li);
    });
    return;
  }

  ul.hidden = true;
  ul.innerHTML = "";
  grid.hidden = false;
  grid.innerHTML = "";

  if (plAddTab === "artists") {
    sortArtists(
      artists.filter((a) => !q || a.artist.toLowerCase().includes(q)),
      plAddSort
    ).forEach((a) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lib-tile artist";
      btn.innerHTML = `
        ${tileArtHTML(a.cover, a.artist)}
        <strong>${escapeHtml(a.artist)}</strong>
        <span>${a.tracks} ${ruTracks(a.tracks)}</span>
        <div class="mix-meta">добавить всё</div>`;
      btn.onclick = () =>
        addTracksToPlaylist(
          playlistId,
          tracksOfArtist(a.artist).map((t) => t.id)
        );
      grid.appendChild(btn);
    });
    return;
  }

  sortAlbums(
    albums.filter((al) => !q || `${al.artist} ${al.album}`.toLowerCase().includes(q)),
    plAddSort
  ).forEach((al) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lib-tile";
    btn.innerHTML = `
      ${tileArtHTML(al.cover, al.album)}
      <strong>${escapeHtml(al.album)}</strong>
      <span>${escapeHtml(al.artist)}</span>
      <div class="mix-meta">добавить ${al.tracks} ${ruTracks(al.tracks)}</div>`;
    btn.onclick = () =>
      addTracksToPlaylist(
        playlistId,
        tracksOfAlbum(al.artist, al.album).map((t) => t.id)
      );
    grid.appendChild(btn);
  });
}

async function openPlaylist(id) {
  selectedPlaylistId = Number(id);
  const pl = await api(`/api/playlists/${id}`);
  const box = $("pl-detail");
  box.hidden = false;
  const tracks = pl.tracks || [];
  const canEdit = isCustomPlaylist(pl);
  box.innerHTML = `
    <div class="pl-detail-head">
      <div>
        <button type="button" class="text-link" id="btn-pl-back">← ко всем</button>
        <h2 style="margin:.25rem 0 0">${escapeHtml(pl.name)}</h2>
        <p class="sub" id="pl-count">${tracks.length} ${ruTracks(tracks.length)} · ${playlistKindLabel(pl)}</p>
      </div>
      <div class="form-row" style="margin:0">
        <button type="button" class="btn primary" id="btn-pl-play-here">Играть</button>
        <button type="button" class="btn" id="btn-pl-radio">Радио отсюда</button>
        ${canEdit ? `<button type="button" class="btn quiet" id="btn-pl-del">Убрать плейлист</button>` : ""}
      </div>
    </div>
    <div id="pl-now-list">${playlistTrackHTML(tracks, canEdit)}</div>
    ${
      canEdit
        ? `<div class="pl-browser">
      <h3>Добавить из библиотеки</h3>
      <div class="seg" id="pl-add-tabs" role="tablist">
        <button type="button" class="seg-btn active" data-pl-tab="tracks">Треки</button>
        <button type="button" class="seg-btn" data-pl-tab="artists">Артисты</button>
        <button type="button" class="seg-btn" data-pl-tab="albums">Альбомы</button>
        <button type="button" class="seg-btn" data-pl-tab="favorites">Избранное</button>
      </div>
      <div class="lib-tools">
        <input id="pl-add-q" type="search" placeholder="Поиск…" autocomplete="off" />
        <select id="pl-add-sort" aria-label="Сортировка"></select>
      </div>
      <ul id="pl-add-list" class="track-list"></ul>
      <div id="pl-add-grid" class="lib-grid" hidden></div>
      <div class="form-row">
        <button type="button" class="btn" id="btn-pl-now">Добавить то, что играет</button>
        <button type="button" class="btn" id="btn-pl-queue">Добавить очередь радио</button>
      </div>
    </div>`
        : ""
    }
    <div class="form-row">
      <button type="button" class="btn quiet" id="btn-pl-dup">Копия</button>
      <button type="button" class="btn quiet" id="btn-pl-export">Скачать</button>
    </div>`;
  box.scrollIntoView({ behavior: "smooth", block: "start" });
  $("btn-pl-back").onclick = () => {
    box.hidden = true;
    selectedPlaylistId = null;
  };
  $("btn-pl-play-here").onclick = async () => {
    await playUserPlaylist(id);
  };
  $("btn-pl-radio").onclick = async () => {
    const data = await api(`/api/playlists/${id}/radio`, { method: "POST", body: "{}" });
    applyPlayPayload(data);
    setView("player");
  };
  bindPlaylistTrackRows($("pl-now-list") || box, id);
  const addQ = $("pl-add-q");
  if (addQ) {
    await ensureLibrary().catch(() => {});
    plAddSort = fillSortSelect($("pl-add-sort"), plAddTab, plAddSort);
    renderPlaylistBrowser(id);
    addQ.oninput = () => {
      clearTimeout(plAddTimer);
      plAddTimer = setTimeout(() => renderPlaylistBrowser(id), 80);
    };
    $("pl-add-sort").onchange = () => {
      plAddSort = $("pl-add-sort").value;
      renderPlaylistBrowser(id);
    };
    $("pl-add-tabs").querySelectorAll("[data-pl-tab]").forEach((btn) => {
      btn.onclick = () => {
        plAddTab = btn.dataset.plTab;
        plAddSort = fillSortSelect($("pl-add-sort"), plAddTab, plAddSort);
        addQ.placeholder =
          plAddTab === "artists" ? "Поиск артиста…" : plAddTab === "albums" ? "Поиск альбома…" : "Артист, трек, альбом…";
        renderPlaylistBrowser(id);
      };
    });
  }
  const addNow = $("btn-pl-now");
  if (addNow) {
    addNow.onclick = () => {
      if (!current?.id) return toast("Сейчас ничего не играет");
      addTrackToPlaylist(id, current.id);
    };
  }
  const addQueue = $("btn-pl-queue");
  if (addQueue) {
    addQueue.onclick = async () => {
      if (!sessionId) return toast("Сначала запусти радио");
      await api(`/api/playlists/${id}/from-queue`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) });
      toast("Очередь добавлена");
      openPlaylist(id);
    };
  }
  $("btn-pl-dup").onclick = async () => {
    const copy = await api(`/api/playlists/${id}/duplicate`, { method: "POST", body: "{}" });
    toast("Сделана копия");
    await loadPlaylists();
    if (copy?.id) openPlaylist(copy.id);
  };
  $("btn-pl-export").onclick = () => {
    window.location.href = `/api/playlists/${id}/export`;
  };
  const delBtn = $("btn-pl-del");
  if (delBtn) {
    delBtn.onclick = () => deletePlaylist(id, pl.name).catch((e) => toast(e.message || String(e)));
  }
}

const SMART_PRESETS = {
  often: {
    name: "Часто слушаю",
    rule: {
      schema_version: 1,
      limit: 100,
      sort: "plays_desc",
      all: [{ field: "plays", op: "gte", value: 3 }],
    },
  },
  forgotten: {
    name: "Забытое",
    rule: {
      schema_version: 1,
      limit: 100,
      sort: "last_played",
      all: [
        { field: "last_played", op: "older_than_days", value: 60 },
        { field: "plays", op: "gte", value: 1 },
      ],
    },
  },
};

async function openSmartPreset(key) {
  const preset = SMART_PRESETS[key];
  if (!preset) return;
  await loadPlaylists();
  const existing = (playlistCache || []).find((p) => p.type === "smart" && p.name === preset.name);
  if (existing) {
    await openPlaylist(existing.id);
    return;
  }
  const pl = await api("/api/playlists", {
    method: "POST",
    body: JSON.stringify({
      name: preset.name,
      type: "smart",
      kind: "user",
      rule_json: JSON.stringify(preset.rule),
    }),
  });
  toast(preset.name);
  await loadPlaylists();
  if (pl?.id) await openPlaylist(pl.id);
}

async function createEmptyPlaylist() {
  const name = ($("pl-name").value || "").trim();
  if (!name) return toast("Напиши название");
  const pl = await api("/api/playlists", {
    method: "POST",
    body: JSON.stringify({ name, type: "manual", kind: "user" }),
  });
  $("pl-name").value = "";
  const pending = playlistPickTrackIds.length
    ? playlistPickTrackIds.slice()
    : playlistPickTrackId
      ? [playlistPickTrackId]
      : [];
  playlistPickTrackId = null;
  playlistPickTrackIds = [];
  toast("Готово — добавь песни из библиотеки ниже");
  await loadPlaylists();
  if (pl?.id) {
    await openPlaylist(pl.id);
    if (pending.length) await addTracksToPlaylist(pl.id, pending);
  }
}

async function startFromLibrary() {
  let name = ($("pl-name").value || "").trim();
  if (!name) name = "Из библиотеки";
  const pl = await api("/api/playlists", {
    method: "POST",
    body: JSON.stringify({ name, type: "manual", kind: "user" }),
  });
  $("pl-name").value = "";
  toast("Открыл библиотеку — жми трек, артиста или альбом");
  await loadPlaylists();
  if (pl?.id) {
    plAddTab = "tracks";
    await openPlaylist(pl.id);
    $("pl-add-q")?.focus();
  }
}

const COVER_TINT_KEY = "musik_cover_tint";
let coverAccentActive = false;
let coverAccentSnapshot = "";

function coverTintEnabled() {
  return localStorage.getItem(COVER_TINT_KEY) === "1";
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, sat = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, sat, l];
}

function clearCoverTint() {
  const root = document.documentElement;
  root.classList.remove("cover-tint");
  root.style.removeProperty("--np-tint");
  root.style.removeProperty("--np-cover");
  if (!coverAccentActive) return;
  if (coverAccentSnapshot) root.style.setProperty("--accent", coverAccentSnapshot);
  else root.style.removeProperty("--accent");
  coverAccentSnapshot = "";
  coverAccentActive = false;
}

function setAccentHue(h, sat = 0.62) {
  const root = document.documentElement;
  if (!coverAccentActive) {
    coverAccentSnapshot = root.style.getPropertyValue("--accent");
    coverAccentActive = true;
  }
  const s = Math.round(Math.max(0.35, Math.min(0.75, sat)) * 100);
  const hue = Math.round(h);
  root.style.setProperty("--accent", `hsl(${hue} ${s}% 60%)`);
  root.style.setProperty("--np-tint", `hsl(${hue} ${Math.round(s * 0.45)}% 11%)`);
  root.style.setProperty("--np-cover", `hsl(${hue} ${Math.round(s * 0.5)}% 26%)`);
  root.classList.add("cover-tint");
}

function applyCoverAccent(track) {
  if (!coverTintEnabled() || !track) {
    clearCoverTint();
    return;
  }
  const fallback = () => setAccentHue(coverHue(track.album || track.title || ""));
  const img = $("art-img");
  if (!track.artwork || !img) return fallback();
  const sample = () => {
    if (!coverTintEnabled()) return clearCoverTint();
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 16;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 16, 16);
      const d = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [, sat, l] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
        if (l < 0.08 || l > 0.92) continue;
        const w = 0.2 + sat;
        r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; n += w;
      }
      if (!n) return fallback();
      const [h, sat] = rgbToHsl(r / n, g / n, b / n);
      setAccentHue(h, sat);
    } catch {
      fallback();
    }
  };
  if (img.complete && img.naturalWidth) sample();
  else {
    img.addEventListener("load", sample, { once: true });
    img.addEventListener("error", fallback, { once: true });
  }
}

function wireCoverTint() {
  const input = $("cover-tint");
  if (!input) return;
  input.checked = coverTintEnabled();
  input.onchange = () => {
    localStorage.setItem(COVER_TINT_KEY, input.checked ? "1" : "0");
    if (input.checked && current) applyCoverAccent(current);
    else clearCoverTint();
  };
}

const THEME_ACTIVE_KEY = "musik_theme";
const THEME_CUSTOM_KEY = "musik_custom_themes";
const THEME_TOKEN_KEYS = [
  "--bg", "--fg", "--accent", "--accent2", "--on-accent",
  "--radius", "--radius-sm", "--radius-pill",
  "--font", "--display", "--brand-font", "--mono",
];
const FONT_PRESETS = {
  ember: {
    "--font": '"Manrope", system-ui, sans-serif',
    "--display": '"Syne", "Manrope", sans-serif',
    "--brand-font": '"Syne", "Manrope", sans-serif',
    "--mono": '"DM Mono", ui-monospace, monospace',
  },
  grotesk: {
    "--font": '"Space Grotesk", "Manrope", system-ui, sans-serif',
    "--display": '"Space Grotesk", "Manrope", sans-serif',
    "--brand-font": '"Space Grotesk", "Manrope", sans-serif',
    "--mono": '"DM Mono", "Manrope", ui-monospace, monospace',
  },
  pixel: {
    "--font": '"Manrope", system-ui, sans-serif',
    "--display": '"Manrope", system-ui, sans-serif',
    "--brand-font": '"Press Start 2P", "Manrope", sans-serif',
    "--mono": '"DM Mono", ui-monospace, monospace',
  },
  system: {
    "--font": "system-ui, sans-serif",
    "--display": "system-ui, sans-serif",
    "--brand-font": "system-ui, sans-serif",
    "--mono": "ui-monospace, monospace",
  },
};
const THEME_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
let installedThemes = [
  { id: "ember", name: "Ember", blurb: "Тёплая", swatch: ["#100c0a", "#e07a3a", "#3d8f7a"], color: "#1a120c", installed: true },
  { id: "retro", name: "Retro", blurb: "Пиксели", swatch: ["#080a0c", "#d6ff3f", "#ff4f9a"], color: "#080a0c", installed: true },
];

function hexLuma(hex) {
  const n = String(hex || "").replace("#", "");
  if (n.length !== 6) return 0;
  const ch = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const f = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(ch[0]) + 0.7152 * f(ch[1]) + 0.0722 * f(ch[2]);
}

function safeThemeValue(value) {
  return typeof value === "string" && value.length > 0 && value.length < 180 && !/[;{}]|url\s*\(|expression\s*\(/i.test(value);
}

function readCustomThemes() {
  try {
    const list = JSON.parse(localStorage.getItem(THEME_CUSTOM_KEY) || "[]");
    return Array.isArray(list) ? list.filter((t) => t && t.id && t.tokens) : [];
  } catch {
    return [];
  }
}

function readActiveTheme() {
  try {
    const saved = JSON.parse(localStorage.getItem(THEME_ACTIVE_KEY) || "null");
    if (saved && saved.id === "omarchy") {
      saved.id = "retro";
      localStorage.setItem(THEME_ACTIVE_KEY, JSON.stringify(saved));
    }
    return saved;
  } catch {
    return null;
  }
}

let appliedThemeId = readActiveTheme()?.id || "ember";

function radiusTokens(px) {
  const r = Math.max(0, Math.min(28, Number(px) || 0));
  return {
    "--radius": `${r}px`,
    "--radius-sm": `${Math.round(r * 0.66)}px`,
    "--radius-pill": r < 4 ? "0px" : "999px",
  };
}

function fontPresetId(tokens) {
  const brand = tokens["--brand-font"] || "";
  const font = tokens["--font"] || "";
  if (brand.includes("Press Start")) return "pixel";
  if (font.includes("Space Grotesk")) return "grotesk";
  if (font.startsWith("system-ui")) return "system";
  return "ember";
}

function fillThemeForm(theme) {
  if (!theme?.tokens || !$("theme-bg")) return;
  const tokens = theme.tokens;
  $("theme-name").value = theme.name || "";
  $("theme-bg").value = tokens["--bg"] || "#100c0a";
  $("theme-fg").value = tokens["--fg"] || "#f7f0e8";
  $("theme-accent").value = tokens["--accent"] || "#e07a3a";
  $("theme-accent2").value = tokens["--accent2"] || "#3d8f7a";
  const radius = parseInt(tokens["--radius"], 10);
  if (Number.isFinite(radius)) {
    $("theme-radius").value = String(radius);
    $("theme-radius-val").textContent = String(radius);
  }
  $("theme-font").value = fontPresetId(tokens);
}

function tokensFromForm() {
  const bg = $("theme-bg").value;
  const fg = $("theme-fg").value;
  const accent = $("theme-accent").value;
  const accent2 = $("theme-accent2").value;
  const preset = FONT_PRESETS[$("theme-font").value] || FONT_PRESETS.ember;
  return {
    "--bg": bg,
    "--fg": fg,
    "--accent": accent,
    "--accent2": accent2,
    "--on-accent": hexLuma(accent) > 0.45 ? "#090b08" : "#ffffff",
    ...radiusTokens($("theme-radius").value),
    ...preset,
  };
}

function ensureThemeStylesheet(id) {
  if (!THEME_ID_RE.test(id) || id === "ember") return;
  const href = `/themes/${id}.css?v=retro5`;
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => link.getAttribute("href") === href)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

function applyTheme(theme, { persist = true } = {}) {
  const root = document.documentElement;
  coverAccentActive = false;
  coverAccentSnapshot = "";
  THEME_TOKEN_KEYS.forEach((key) => root.style.removeProperty(key));
  root.classList.remove("theme-light");
  root.style.colorScheme = "";
  const id = theme?.id || "ember";
  appliedThemeId = id;
  if (id === "ember") delete root.dataset.theme;
  else if (theme.installed && THEME_ID_RE.test(id)) {
    root.dataset.theme = id;
    ensureThemeStylesheet(id);
  } else {
    root.dataset.theme = "custom";
    const tokens = theme.tokens || {};
    THEME_TOKEN_KEYS.forEach((key) => {
      if (safeThemeValue(tokens[key])) root.style.setProperty(key, tokens[key]);
    });
    const scheme = hexLuma(tokens["--bg"]) > 0.55 ? "light" : "dark";
    if (scheme === "light") {
      root.classList.add("theme-light");
      root.style.colorScheme = "light";
    }
    theme = { ...theme, scheme };
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  const color = theme?.color || theme?.tokens?.["--bg"] || "#1a120c";
  if (meta) meta.setAttribute("content", color);
  if (persist) {
    const stored = { id, color };
    if (!theme?.installed && id !== "ember") {
      stored.tokens = theme.tokens;
      stored.scheme = theme.scheme;
    }
    localStorage.setItem(THEME_ACTIVE_KEY, JSON.stringify(stored));
  }
  renderThemeList();
  syncRetroField();
  if (coverTintEnabled() && current) applyCoverAccent(current);
  else clearCoverTint();
}

let retroField = null;

function syncRetroField() {
  if (document.documentElement.dataset.theme === "retro") startRetroField();
  else stopRetroField();
}

function stopRetroField() {
  if (!retroField) return;
  cancelAnimationFrame(retroField.raf);
  retroField.canvas.remove();
  window.removeEventListener("resize", retroField.resize);
  document.removeEventListener("visibilitychange", retroField.onHide);
  window.removeEventListener("pointermove", retroField.onMove);
  retroField = null;
}

function startRetroField() {
  if (retroField || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const canvas = document.createElement("canvas");
  canvas.className = "retro-field";
  canvas.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas);
  const ctx = canvas.getContext("2d");
  const colors = ["#d6ff3f", "#ff4f9a", "#62d9ff", "#ffb23e"];
  let dots = [];
  let w = 0;
  let h = 0;
  let glowX = 0;
  let glowY = 0;
  let aimX = 0;
  let aimY = 0;
  const resize = () => {
    w = canvas.width = window.innerWidth;
    h = canvas.height = window.innerHeight;
    aimX = glowX = w * 0.62;
    aimY = glowY = h * 0.16;
    const count = Math.min(78, Math.max(28, Math.floor(w * h / 22000)));
    dots = Array.from({ length: count }, () => {
      const s = Math.random() < 0.82 ? 2 : 4;
      return {
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * (s === 2 ? 0.35 : 0.18),
        vy: (Math.random() - 0.5) * 0.22,
        s,
        a: 0.18 + Math.random() * 0.55,
        color: colors[Math.floor(Math.random() * colors.length)],
        blink: Math.random() < 0.35 ? 400 + Math.random() * 900 : 0,
      };
    });
  };
  const onMove = (event) => {
    aimX = event.clientX;
    aimY = event.clientY;
  };
  const step = (now) => {
    if (!retroField) return;
    if (document.hidden) {
      retroField.raf = requestAnimationFrame(step);
      return;
    }
    glowX += (aimX - glowX) * 0.04;
    glowY += (aimY - glowY) * 0.04;
    ctx.clearRect(0, 0, w, h);
    const glow = ctx.createRadialGradient(glowX, glowY, 0, glowX, glowY, Math.min(w, h) * 0.42);
    glow.addColorStop(0, "rgba(214,255,63,0.09)");
    glow.addColorStop(1, "rgba(214,255,63,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    for (const dot of dots) {
      dot.x += dot.vx;
      dot.y += dot.vy;
      if (dot.x < 0 || dot.x > w) dot.vx *= -1;
      if (dot.y < 0 || dot.y > h) dot.vy *= -1;
      const on = !dot.blink || Math.floor(now / dot.blink) % 2 === 0;
      ctx.globalAlpha = on ? dot.a : 0.04;
      ctx.fillStyle = dot.color;
      ctx.fillRect(Math.round(dot.x / 2) * 2, Math.round(dot.y / 2) * 2, dot.s, dot.s);
    }
    ctx.globalAlpha = 1;
    retroField.raf = requestAnimationFrame(step);
  };
  retroField = { canvas, raf: 0, resize, onMove, onHide: () => {} };
  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onMove);
  resize();
  retroField.raf = requestAnimationFrame(step);
}

async function loadInstalledThemes() {
  try {
    const data = await api("/api/themes");
    if (!Array.isArray(data.themes) || !data.themes.length) return;
    installedThemes = data.themes.filter((theme) => theme && THEME_ID_RE.test(theme.id)).map((theme) => ({
      id: theme.id,
      name: theme.name,
      blurb: theme.blurb,
      swatch: theme.swatch,
      color: theme.color,
      installed: true,
    }));
    installedThemes.forEach((theme) => ensureThemeStylesheet(theme.id));
    renderThemeList();
  } catch (err) {
    console.error(err);
  }
}

function renderThemeList() {
  const box = $("theme-list");
  if (!box) return;
  const activeId = appliedThemeId || "ember";
  const cards = [
    ...installedThemes.map((theme) => ({ ...theme, builtin: true })),
    ...readCustomThemes().map((theme) => ({
      ...theme,
      blurb: "Своя",
      swatch: [theme.tokens["--bg"], theme.tokens["--accent"], theme.tokens["--accent2"]],
      builtin: false,
    })),
  ];
  box.replaceChildren();
  cards.forEach((theme) => {
    const row = document.createElement("div");
    row.className = "theme-card-row";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "theme-card" + (theme.id === activeId ? " active" : "");
    btn.setAttribute("aria-pressed", theme.id === activeId ? "true" : "false");
    const swatch = document.createElement("span");
    swatch.className = "theme-swatches";
    (theme.swatch || []).forEach((color) => {
      const bit = document.createElement("i");
      bit.style.background = safeThemeValue(color) ? color : "transparent";
      swatch.appendChild(bit);
    });
    const name = document.createElement("strong");
    name.textContent = theme.name || "Тема";
    const blurb = document.createElement("span");
    blurb.textContent = theme.blurb || "";
    btn.append(swatch, name, blurb);
    btn.onclick = () => {
      if (theme.tokens) fillThemeForm(theme);
      applyTheme(theme);
    };
    row.appendChild(btn);
    if (!theme.builtin) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "theme-delete";
      del.textContent = "×";
      del.title = "Удалить тему";
      del.setAttribute("aria-label", `Удалить тему ${theme.name || ""}`);
      del.onclick = () => deleteCustomTheme(theme.id);
      row.appendChild(del);
    }
    box.appendChild(row);
  });
}

function deleteCustomTheme(id) {
  const next = readCustomThemes().filter((theme) => theme.id !== id);
  localStorage.setItem(THEME_CUSTOM_KEY, JSON.stringify(next));
  if (readActiveTheme()?.id === id) applyTheme({ id: "ember" });
  else renderThemeList();
}

function saveCustomTheme(event) {
  event.preventDefault();
  const name = $("theme-name").value.trim();
  if (!name) return;
  const tokens = tokensFromForm();
  const theme = {
    id: `custom:${Date.now().toString(36)}`,
    name,
    tokens,
    color: tokens["--bg"],
  };
  const list = readCustomThemes();
  list.push(theme);
  localStorage.setItem(THEME_CUSTOM_KEY, JSON.stringify(list.slice(-12)));
  applyTheme(theme);
  toast("Тема сохранена");
}

// The server picks the page by the musik_ui cookie (MUSIK_UI sets the
// default); all editions share this script.
function wireUiChoice() {
  const select = $("ui-choice");
  if (!select) return;
  select.value = document.documentElement.dataset.ui === "rainedev" ? "rainedev"
    : document.querySelector('link[href^="/redesign.css"]') ? "mozgolika" : "original";
  if (document.documentElement.dataset.ui === "rainedev") {
    document.addEventListener("keydown", (event) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey
          || event.target?.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      libTab = "tracks";
      libArtist = null;
      setView("library", "collection");
      $("lib-filter")?.focus();
    });
  }
  select.onchange = () => {
    document.cookie = `musik_ui=${select.value}; path=/; max-age=31536000; SameSite=Lax`;
    location.reload();
  };
}

function wireTheme() {
  renderThemeList();
  loadInstalledThemes();
  const radius = $("theme-radius");
  const radiusVal = $("theme-radius-val");
  if (radius && radiusVal) {
    radius.oninput = () => { radiusVal.textContent = radius.value; };
  }
  $("theme-preview")?.addEventListener("click", () => {
    const tokens = tokensFromForm();
    applyTheme({ id: "custom:preview", name: "Preview", tokens, color: tokens["--bg"] }, { persist: false });
  });
  $("theme-form")?.addEventListener("submit", saveCustomTheme);
  syncRetroField();
}

/* plugin-panels */
const pluginJobWatch = {};
const pluginAuthPoll = {};

function isOriginalPluginUI() {
  const ui = document.documentElement.dataset.ui || "";
  return ui !== "rainedev" && ui !== "mozgolika";
}

function clearPluginTabs() {
  document.querySelectorAll("[data-plugin-tab], [data-plugin-view]").forEach((el) => el.remove());
  stopAllPluginAuthPolls();
}

async function loadPluginTabs() {
  if (multiUser && !account?.user?.roles?.includes("admin")) {
    clearPluginTabs();
    return;
  }
  const catalog = await api("/api/plugins");
  renderPluginTabs(catalog.plugins || []);
}

function pluginHasWork(plugin) {
  if (!plugin || !/^[a-z][a-z0-9-]{0,62}$/.test(plugin.id || "")) return false;
  const caps = plugin.capabilities || [];
  return caps.includes("library.import_url")
    || caps.includes("library.search")
    || caps.includes("account.auth");
}

function renderPluginTabs(plugins) {
  clearPluginTabs();
  const usable = (plugins || []).filter((plugin) => pluginHasWork(plugin));
  if (!usable.length) return;
  if (isOriginalPluginUI()) {
    renderImportHub(usable);
    return;
  }
  renderLegacyPluginTabs(usable);
}

function renderLegacyPluginTabs(plugins) {
  const navs = document.querySelectorAll("nav.tabs, nav.mobile-nav");
  const main = document.querySelector("main");
  if (!main) return;
  for (const plugin of plugins) {
    const canSearch = (plugin.capabilities || []).includes("library.search");
    const canImport = (plugin.capabilities || []).includes("library.import_url");
    const canAuth = (plugin.capabilities || []).includes("account.auth");
    const label = plugin.name || plugin.id;
    const viewName = "plugin-" + plugin.id;
    navs.forEach((nav) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tab";
      button.dataset.view = viewName;
      button.dataset.pluginTab = plugin.id;
      button.textContent = label;
      button.addEventListener("click", () => setView(viewName));
      const foot = nav.querySelector(".nav-foot");
      if (foot) nav.insertBefore(button, foot);
      else nav.append(button);
    });
    const section = document.createElement("section");
    section.id = "view-" + viewName;
    section.className = "view";
    section.dataset.pluginView = plugin.id;
    const title = document.createElement("h1");
    title.className = "page-title";
    title.textContent = label;
    section.append(title);
    if (plugin.description) {
      const hint = document.createElement("p");
      hint.className = "sub";
      hint.textContent = plugin.description;
      section.append(hint);
    }
    const status = document.createElement("p");
    status.className = "status-line plugin-status";
    status.hidden = true;
    const panel = document.createElement("div");
    panel.className = "plugin-import";
    panel.hidden = true;
    if (canAuth) {
      section.append(buildPluginAuthCard(plugin));
      refreshPluginAuth(section).catch(console.error);
    }
    if (canSearch) section.append(pluginSearchForm(plugin, status, panel));
    if (canImport) section.append(pluginAddressForm(plugin, status, panel));
    section.append(status, panel);
    if (canSearch) {
      const list = document.createElement("ul");
      list.className = "plugin-results";
      list.dataset.pluginResults = plugin.id;
      section.append(list);
    }
    main.append(section);
  }
}

function renderImportHub(plugins) {
  const navs = document.querySelectorAll("nav.tabs, nav.mobile-nav");
  const main = document.querySelector("main");
  if (!main) return;
  const viewName = "import";
  navs.forEach((nav) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab";
    button.dataset.view = viewName;
    button.dataset.pluginTab = "hub";
    button.textContent = "Импорт";
    button.addEventListener("click", () => setView(viewName));
    const foot = nav.querySelector(".nav-foot");
    if (foot) nav.insertBefore(button, foot);
    else nav.append(button);
  });

  const section = document.createElement("section");
  section.id = "view-" + viewName;
  section.className = "view import-hub";
  section.dataset.pluginView = "hub";

  const head = document.createElement("div");
  head.className = "import-hub-head";
  head.innerHTML = `
    <h1 class="page-title">Импорт</h1>
    <p class="sub">Найди трек или вставь ссылку — musik скачает в библиотеку и просканирует сам.</p>`;
  section.append(head);

  const sources = document.createElement("div");
  sources.className = "import-sources";
  sources.setAttribute("role", "tablist");
  sources.setAttribute("aria-label", "Источник");

  const panes = document.createElement("div");
  panes.className = "import-panes";

  plugins.forEach((plugin, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "import-source" + (index === 0 ? " active" : "");
    btn.dataset.source = plugin.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", index === 0 ? "true" : "false");
    btn.textContent = plugin.name || plugin.id;
    sources.append(btn);

    const pane = document.createElement("div");
    pane.className = "import-pane" + (index === 0 ? " active" : "");
    pane.dataset.pane = plugin.id;
    pane.hidden = index !== 0;
    pane.append(buildImportPane(plugin));
    panes.append(pane);

    btn.addEventListener("click", () => {
      sources.querySelectorAll(".import-source").forEach((el) => {
        el.classList.toggle("active", el === btn);
        el.setAttribute("aria-selected", el === btn ? "true" : "false");
      });
      panes.querySelectorAll(".import-pane").forEach((el) => {
        const on = el.dataset.pane === plugin.id;
        el.classList.toggle("active", on);
        el.hidden = !on;
      });
      pane.querySelector("input")?.focus();
      if ((plugin.capabilities || []).includes("account.auth")) refreshPluginAuth(pane).catch(console.error);
    });
  });

  section.append(sources, panes);
  main.append(section);
  const first = plugins[0];
  if ((first?.capabilities || []).includes("account.auth")) {
    const pane = panes.querySelector(`[data-pane="${first.id}"]`);
    if (pane) refreshPluginAuth(pane).catch(console.error);
  }
}

function buildImportPane(plugin) {
  const wrap = document.createElement("div");
  wrap.className = "import-pane-body";
  wrap.dataset.pluginId = plugin.id;

  if ((plugin.capabilities || []).includes("account.auth")) {
    wrap.append(buildPluginAuthCard(plugin));
  }

  const status = document.createElement("p");
  status.className = "status-line plugin-status";
  status.hidden = true;
  const panel = document.createElement("div");
  panel.className = "plugin-import import-progress";
  panel.hidden = true;

  const canSearch = (plugin.capabilities || []).includes("library.search");
  const canImport = (plugin.capabilities || []).includes("library.import_url");
  wrap.append(status);
  if (canSearch) {
    const searchBlock = document.createElement("div");
    searchBlock.className = "import-block";
    const label = document.createElement("h2");
    label.className = "import-block-title";
    label.textContent = "Поиск";
    searchBlock.append(label, pluginSearchForm(plugin, status, panel, true));
    const list = document.createElement("ul");
    list.className = "plugin-results import-results";
    list.dataset.pluginResults = plugin.id;
    searchBlock.append(list);
    wrap.append(searchBlock);
  }

  if (canImport) {
    const linkBlock = document.createElement("div");
    linkBlock.className = "import-block";
    const linkTitle = document.createElement("h2");
    linkTitle.className = "import-block-title";
    linkTitle.textContent = "Ссылка";
    const hint = document.createElement("p");
    hint.className = "sub import-hint";
    hint.textContent = plugin.description || "Адрес, который понимает этот источник";
    linkBlock.append(linkTitle, hint, pluginAddressForm(plugin, status, panel, true));
    wrap.append(linkBlock);
  }
  wrap.append(panel);
  return wrap;
}

function stopAllPluginAuthPolls() {
  Object.keys(pluginAuthPoll).forEach((id) => stopPluginAuthPoll(id));
}

function stopPluginAuthPoll(pluginId) {
  const poll = pluginAuthPoll[pluginId];
  if (!poll) return;
  if (poll.timer) clearInterval(poll.timer);
  delete pluginAuthPoll[pluginId];
}

function buildPluginAuthCard(plugin) {
  const card = document.createElement("section");
  card.className = "plugin-auth";
  card.dataset.pluginAuth = plugin.id;
  card.innerHTML = `
    <div class="plugin-auth-top">
      <div>
        <h2 class="import-block-title">Аккаунт</h2>
        <p class="sub plugin-auth-state">Проверяем вход…</p>
      </div>
      <div class="plugin-auth-actions"></div>
    </div>
    <div class="plugin-auth-body" hidden></div>
    <p class="plugin-auth-warn sub" hidden></p>`;
  return card;
}

function refreshPluginAuth(root) {
  const card = root?.querySelector?.("[data-plugin-auth]");
  if (!card) return;
  return refreshPluginAuthCard(card);
}

async function refreshPluginAuthCard(card) {
  const pluginId = card.dataset.pluginAuth;
  const state = card.querySelector(".plugin-auth-state");
  const actions = card.querySelector(".plugin-auth-actions");
  const body = card.querySelector(".plugin-auth-body");
  const warn = card.querySelector(".plugin-auth-warn");
  if (!pluginId || !state || !actions || !body || !warn) return;
  stopPluginAuthPoll(pluginId);
  body.hidden = true;
  body.replaceChildren();
  actions.replaceChildren();
  warn.hidden = true;
  warn.textContent = "";
  state.textContent = "Проверяем вход…";
  try {
    const status = await api(`/api/plugins/${encodeURIComponent(pluginId)}/auth`);
    const methods = new Set(status.methods || []);
    if (status.connected) {
      const who = status.account ? `Вошли: ${status.account}` : "Вход выполнен";
      state.textContent = status.detail ? `${who} · ${status.detail}` : who;
      const logout = document.createElement("button");
      logout.type = "button";
      logout.className = "btn";
      logout.textContent = "Выйти";
      logout.addEventListener("click", async () => {
        logout.disabled = true;
        try {
          await api(`/api/plugins/${encodeURIComponent(pluginId)}/auth`, { method: "DELETE" });
          await refreshPluginAuthCard(card);
        } catch (error) {
          toast(error.message);
          logout.disabled = false;
        }
      });
      actions.append(logout);
    } else {
      state.textContent = methods.size ? "Нужен вход" : "Плагин не описал способ входа";
      if (methods.has("device")) {
        const login = document.createElement("button");
        login.type = "button";
        login.className = "btn primary";
        login.textContent = "Войти по коду";
        login.addEventListener("click", () => startPluginDeviceLogin(card).catch((error) => toast(error.message)));
        actions.append(login);
      }
      if (methods.has("secret")) {
        const paste = document.createElement("button");
        paste.type = "button";
        paste.className = "btn";
        paste.textContent = "Вставить секрет";
        paste.addEventListener("click", () => showPluginSecretForm(card));
        actions.append(paste);
      }
    }
    if (status.warning) {
      warn.hidden = false;
      warn.textContent = status.warning;
    }
  } catch (error) {
    state.textContent = "Вход недоступен";
    warn.hidden = false;
    warn.textContent = error.message || "Плагин не ответил";
  }
}

function showPluginSecretForm(card) {
  const pluginId = card.dataset.pluginAuth;
  const body = card.querySelector(".plugin-auth-body");
  body.hidden = false;
  body.replaceChildren();
  const form = document.createElement("form");
  form.className = "plugin-secret-form";
  const input = document.createElement("input");
  input.type = "password";
  input.required = true;
  input.maxLength = 4096;
  input.autocomplete = "off";
  input.placeholder = "Секрет";
  input.setAttribute("aria-label", "Секрет");
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "btn primary";
  save.textContent = "Сохранить";
  form.append(input, save);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    save.disabled = true;
    api(`/api/plugins/${encodeURIComponent(pluginId)}/auth/secret`, {
      method: "POST",
      body: JSON.stringify({ secret: input.value.trim() }),
    }).then(() => refreshPluginAuthCard(card)).catch((error) => {
      toast(error.message);
      save.disabled = false;
    });
  });
  body.append(form);
}

async function startPluginDeviceLogin(card) {
  const pluginId = card.dataset.pluginAuth;
  stopPluginAuthPoll(pluginId);
  const body = card.querySelector(".plugin-auth-body");
  const state = card.querySelector(".plugin-auth-state");
  state.textContent = "Запрашиваем код…";
  const start = await api(`/api/plugins/${encodeURIComponent(pluginId)}/auth/start`, { method: "POST", body: "{}" });
  body.hidden = false;
  body.replaceChildren();
  const box = document.createElement("div");
  box.className = "plugin-device";
  box.innerHTML = `
    <div class="plugin-device-code" aria-live="polite">${escapeHtml(start.user_code || "")}</div>
    <div class="plugin-device-actions"></div>
    <p class="sub plugin-device-wait">${escapeHtml(start.message || "Ждём подтверждение…")}</p>`;
  const actions = box.querySelector(".plugin-device-actions");
  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn primary";
  open.textContent = "Открыть подтверждение";
  open.addEventListener("click", () => {
    const url = start.verification_url;
    if (typeof url === "string" && url.startsWith("https://")) window.open(url, "_blank", "noopener");
  });
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Отмена";
  cancel.addEventListener("click", () => {
    stopPluginAuthPoll(pluginId);
    refreshPluginAuthCard(card).catch(console.error);
  });
  actions.append(open, cancel);
  body.append(box);
  state.textContent = "Подтвердите вход";
  pluginAuthPoll[pluginId] = {
    handle: start.handle || "",
    intervalMs: Math.max(3000, (Number(start.interval) || 5) * 1000),
    timer: 0,
  };
  const tick = async () => {
    const pollState = pluginAuthPoll[pluginId];
    if (!pollState) return;
    try {
      const poll = await api(`/api/plugins/${encodeURIComponent(pluginId)}/auth/poll`, {
        method: "POST",
        body: JSON.stringify({ handle: pollState.handle }),
      });
      if (poll.status === "authorized") {
        stopPluginAuthPoll(pluginId);
        await refreshPluginAuthCard(card);
        return;
      }
      if (poll.status === "error") {
        stopPluginAuthPoll(pluginId);
        box.querySelector(".plugin-device-wait").textContent = poll.error || "Код устарел — начните вход снова";
      }
    } catch (error) {
      stopPluginAuthPoll(pluginId);
      box.querySelector(".plugin-device-wait").textContent = error.message || "Ошибка входа";
    }
  };
  pluginAuthPoll[pluginId].timer = setInterval(tick, pluginAuthPoll[pluginId].intervalMs);
  tick();
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function pluginSearchForm(plugin, status, panel, rich = false) {
  const form = document.createElement("form");
  form.className = rich ? "import-search form-row" : "form-row";
  const input = document.createElement("input");
  input.type = "text";
  input.required = true;
  input.maxLength = 500;
  input.autocomplete = "off";
  input.placeholder = "Запрос";
  input.setAttribute("aria-label", "Запрос");
  const button = document.createElement("button");
  button.className = "btn primary";
  button.type = "submit";
  button.textContent = "Найти";
  form.append(input, button);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const list = form.closest(".import-pane-body, .view")?.querySelector("[data-plugin-results]");
    runPluginSearch(plugin, input.value.trim(), list, status, button, panel).catch((error) => {
      status.hidden = false;
      status.classList.add("is-error");
      status.textContent = error.message || "Не получилось";
      toast(error.message);
    });
  });
  return form;
}

function pluginAddressForm(plugin, status, panel, rich = false) {
  const form = document.createElement("form");
  form.className = rich ? "import-link form-row" : "form-row";
  const input = document.createElement("input");
  input.type = "text";
  input.required = true;
  input.maxLength = 4096;
  input.autocomplete = "off";
  input.placeholder = "Адрес";
  input.setAttribute("aria-label", "Адрес");
  const button = document.createElement("button");
  button.className = "btn primary";
  button.type = "submit";
  button.textContent = "В библиотеку";
  form.append(input, button);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    button.disabled = true;
    importPluginURL(plugin.id, pluginAddress(input.value), status, panel)
      .catch((error) => {
        status.hidden = false;
        status.classList.add("is-error");
        status.textContent = error.message || "Не получилось";
        toast(error.message);
      })
      .finally(() => { button.disabled = false; });
  });
  return form;
}

async function runPluginSearch(plugin, query, list, status, button, panel) {
  if (!query || !list) return;
  button.disabled = true;
  status.hidden = false;
  status.classList.remove("is-error");
  status.textContent = "Ищем…";
  list.replaceChildren();
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(plugin.id)}/search`, {
      method: "POST",
      body: JSON.stringify({ query, limit: 20 }),
    });
    const items = data.items || [];
    if (!items.length) {
      status.textContent = "Ничего не нашлось";
      return;
    }
    status.hidden = true;
    renderPluginResults(list, plugin, items, status, panel);
  } finally {
    button.disabled = false;
  }
}

function pluginKindLabel(kind) {
  return ({ track: "Трек", album: "Альбом", artist: "Исполнитель", playlist: "Плейлист" })[kind] || "";
}

function pluginImportButton(kind) {
  return ({
    track: "Трек в библиотеку",
    album: "Альбом в библиотеку",
    artist: "Артиста в библиотеку",
    playlist: "Плейлист в библиотеку",
  })[kind] || "В библиотеку";
}

function pluginSentLabel(kind) {
  return ({
    track: "Трек в библиотеке",
    album: "Альбом в библиотеке",
    artist: "Артист в библиотеке",
    playlist: "Плейлист в библиотеке",
  })[kind] || "В библиотеке";
}

function pluginSourceLabel(item) {
  const kind = pluginKindLabel(item?.kind) || "Трек";
  const title = String(item?.title || "").trim();
  return title ? `${kind} · ${title}` : kind;
}

const PLUGIN_RESULT_GROUPS = [
  ["artist", "Артисты"],
  ["album", "Альбомы"],
  ["track", "Треки"],
  ["playlist", "Плейлисты"],
];

function renderPluginResults(list, plugin, items, status, panel) {
  list.replaceChildren();
  const used = new Set();
  for (const [kind, label] of PLUGIN_RESULT_GROUPS) {
    const group = items.filter((item) => (item.kind || "track") === kind);
    if (!group.length) continue;
    used.add(kind);
    const head = document.createElement("li");
    head.className = "import-result-kind";
    head.textContent = label;
    list.append(head);
    for (const item of group) list.append(pluginResultRow(plugin, item, status, panel));
  }
  const rest = items.filter((item) => !used.has(item.kind || "track"));
  for (const item of rest) list.append(pluginResultRow(plugin, item, status, panel));
}

function setImportMark(text, message) {
  let mark = text.querySelector(".import-sent");
  if (!message) {
    mark?.remove();
    return;
  }
  if (!mark) {
    mark = document.createElement("span");
    mark.className = "import-sent";
    text.append(mark);
  }
  mark.textContent = message;
}

function pluginResultRow(plugin, item, status, panel) {
  const row = document.createElement("li");
  row.className = "plugin-result" + (isOriginalPluginUI() ? " import-result" : "");
  if (isOriginalPluginUI()) {
    const art = document.createElement("div");
    art.className = "import-result-art";
    if (item.cover) {
      const img = document.createElement("img");
      img.src = item.cover;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      art.append(img);
    } else {
      art.textContent = (item.title || "?").slice(0, 1).toUpperCase();
    }
    row.append(art);
  }
  const text = document.createElement("div");
  text.className = "plugin-result-text";
  const title = document.createElement("strong");
  title.textContent = item.title || "";
  const meta = document.createElement("span");
  const bits = [];
  const kind = pluginKindLabel(item.kind);
  if (kind) bits.push(kind);
  if (item.artist && item.artist !== item.title) bits.push(item.artist);
  if (item.album && item.album !== item.title) bits.push(item.album);
  if (Number.isFinite(item.duration)) bits.push(fmtTime(item.duration));
  meta.textContent = bits.join(" · ");
  text.append(title, meta);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn";
  button.textContent = pluginImportButton(item.kind);
  button.addEventListener("click", () => {
    const label = button.textContent;
    button.disabled = true;
    row.dataset.import = "running";
    setImportMark(text, "Уходит в библиотеку…");
    importPluginURL(plugin.id, item.url, status, panel, item)
      .then((job) => {
        if (!job) return;
        if (job.status === "done") {
          row.dataset.import = "done";
          button.textContent = "В библиотеке";
          setImportMark(text, pluginSentLabel(item.kind));
          return;
        }
        row.dataset.import = job.status === "cancelled" ? "cancelled" : "error";
        button.disabled = false;
        button.textContent = label;
        setImportMark(text, job.status === "cancelled" ? "Отменено" : "Не ушло в библиотеку");
      })
      .catch((error) => {
        row.dataset.import = "error";
        button.disabled = false;
        button.textContent = label;
        setImportMark(text, "Не ушло в библиотеку");
        status.hidden = false;
        status.classList.add("is-error");
        status.textContent = error.message || "Не получилось";
        toast(error.message);
      });
  });
  row.append(text, button);
  return row;
}

function pluginAddress(value) {
  const text = String(value || "").trim();
  const match = text.match(/https?:\/+/i);
  if (!match) return text;
  const tail = text.slice(match.index + match[0].length).replace(/^\/+/, "");
  return `${match[0].split(":")[0].toLowerCase()}://${tail}`;
}

async function importPluginURL(pluginId, url, status, panel, source) {
  status.hidden = false;
  status.classList.remove("is-error");
  status.textContent = source ? `${pluginSourceLabel(source)} · ставим в очередь…` : "Ставим в очередь…";
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
  const job = await api(`/api/plugins/${encodeURIComponent(pluginId)}/import`, {
    method: "POST",
    body: JSON.stringify({ url }),
  });
  return watchPluginJob(pluginId, job.id, status, panel, source);
}

async function watchPluginJob(pluginId, jobId, status, panel, source) {
  const token = (pluginJobWatch[pluginId] || 0) + 1;
  pluginJobWatch[pluginId] = token;
  for (;;) {
    if (pluginJobWatch[pluginId] !== token) return null;
    const job = await api(`/api/plugin-jobs/${encodeURIComponent(jobId)}`);
    if (pluginJobWatch[pluginId] !== token) return null;
    renderPluginImport(status, panel, job, jobId, source);
    if (job.status === "done" || job.status === "error" || job.status === "cancelled") return job;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

const PLUGIN_JOB_NAMES = {
  pending: "Ждём",
  running: "Скачиваем",
  done: "В библиотеке",
  error: "Не получилось",
  cancelled: "Отменено",
};

const PLUGIN_TRACK_NAMES = {
  pending: "Ждёт",
  running: "Качается",
  done: "Готово",
  error: "Ошибка",
};

function pluginImportItems(job) {
  const items = Array.isArray(job?.progress?.items) ? job.progress.items : [];
  if (job?.status !== "done") return items;
  return items.map((item) => (
    item?.status === "error" ? item : { ...item, status: "done", pct: 100 }
  ));
}

function pluginJobLabel(job, source) {
  const progress = job.progress || {};
  const items = pluginImportItems(job);
  let text = source ? pluginSourceLabel(source) : "";
  text = text ? `${text} · ${PLUGIN_JOB_NAMES[job.status] || "Скачиваем"}` : (PLUGIN_JOB_NAMES[job.status] || "Скачиваем");
  if (items.length > 1) {
    const finished = items.filter((item) => item.status === "done" || item.status === "error").length;
    const current = items.some((item) => item.status === "running") ? finished + 1 : finished;
    text += ` · ${Math.min(items.length, Math.max(current, 1))} из ${items.length}`;
  } else if (progress.message && !source) {
    text += ` · ${progress.message}`;
  }
  if (job.error) text += ` · ${job.error}`;
  return text;
}

function renderPluginImport(status, panel, job, jobId, source) {
  status.textContent = pluginJobLabel(job, source);
  if (!panel) {
    status.hidden = false;
    return;
  }
  status.hidden = true;
  const items = pluginImportItems(job);
  const pct = job.status === "done"
    ? 100
    : Math.max(0, Math.min(100, Number(job.progress?.pct) || 0));
  panel.hidden = false;
  panel.replaceChildren();

  const head = document.createElement("div");
  head.className = "plugin-import-head";
  const label = document.createElement("span");
  label.textContent = status.textContent;
  const percent = document.createElement("span");
  percent.textContent = `${Math.round(pct)}%`;
  head.append(label, percent);

  const bar = document.createElement("div");
  bar.className = "plugin-import-bar";
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(Math.round(pct)));
  bar.setAttribute("aria-label", status.textContent);
  const fill = document.createElement("span");
  fill.style.setProperty("--plugin-pct", `${pct}%`);
  bar.append(fill);
  panel.append(head, bar);

  if (job.status === "running" || job.status === "pending") {
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn import-cancel";
    cancel.textContent = "Отменить";
    cancel.addEventListener("click", async () => {
      cancel.disabled = true;
      try {
        await api(`/api/plugin-jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", body: "{}" });
      } catch (error) {
        toast(error.message);
        cancel.disabled = false;
      }
    });
    panel.append(cancel);
  }

  if (!items.length) return;
  const list = document.createElement("ol");
  list.className = "plugin-import-tracks";
  items.forEach((item, index) => {
    const state = PLUGIN_TRACK_NAMES[item.status] ? item.status : "pending";
    const row = document.createElement("li");
    row.className = "plugin-import-track";
    row.dataset.status = state;
    const title = document.createElement("strong");
    title.textContent = item.title || `Песня ${index + 1}`;
    const note = document.createElement("span");
    note.className = "plugin-import-state";
    note.textContent = state === "running" && Number.isFinite(Number(item.pct))
      ? `${PLUGIN_TRACK_NAMES[state]} ${Math.round(item.pct)}%`
      : PLUGIN_TRACK_NAMES[state];
    row.append(title, note);
    if (state === "running") {
      const trackBar = document.createElement("span");
      trackBar.className = "plugin-track-bar";
      const trackFill = document.createElement("span");
      const trackPct = Math.max(0, Math.min(100, Number(item.pct) || 0));
      trackFill.style.setProperty("--plugin-pct", `${trackPct}%`);
      trackBar.append(trackFill);
      row.append(trackBar);
    }
    list.append(row);
  });
  panel.append(list);
}
/* /plugin-panels */

function wire() {
  wireTheme();
  wireUiChoice();
  wireCoverTint();
  wireMediaSession();
  document.querySelectorAll(".tab[data-view]").forEach((b) => {
    b.onclick = () => {
      if (b.dataset.libDefault) libTab = b.dataset.libDefault;
      setView(b.dataset.view, b.dataset.nav);
      if (b.dataset.nav === "search") setTimeout(() => $("lib-filter")?.focus(), 60);
    };
  });
  document.querySelectorAll("[data-lib-tab]").forEach((b) => {
    b.onclick = () => {
      libTab = b.dataset.libTab;
      libArtist = null;
      setView("library", "collection");
    };
  });
  document.querySelectorAll("#view-library .seg-btn[data-lib]").forEach((b) => {
    b.onclick = () => {
      libArtist = null;
      setLibTab(b.dataset.lib);
    };
  });
  if ($("seg-playlists")) $("seg-playlists").onclick = () => setView("collections", "collection");
  $("lib-artist-back").onclick = () => {
    libArtist = null;
    setLibTab("artists");
  };
  $("lib-artist-play").onclick = () => {
    if (libArtist) playFixed({ artist: libArtist }).catch((e) => toast(e.message || String(e)));
  };
  $("lib-artist-radio").onclick = () => {
    if (libArtist) startRadio({ artist: libArtist }).catch((e) => toast(e.message || String(e)));
  };
  $("lib-artist-playlist").onclick = () => {
    const ids = tracksOfArtist(libArtist).map((t) => t.id);
    if (ids.length) pickPlaylistForTracks(ids).catch((e) => toast(e.message || String(e)));
  };
  $("lib-sort").onchange = () => {
    libSort = $("lib-sort").value;
    renderLib($("lib-filter").value || "");
  };
  wireAllShelves();
  $("btn-radio").onclick = () => startRadio().catch((e) => toast(e.message || String(e)));
  if ($("btn-deezer")) {
    $("btn-deezer").onclick = () => startDeezerEnrich().catch((e) => toast(e.message || String(e)));
  }
  $("btn-radio-forgotten") &&
    ($("btn-radio-forgotten").onclick = () =>
      startRadio({ station: "forgotten" }).catch((e) =>
        toast(e.message === "nothing forgotten yet" ? "Пока нечего вспоминать: нужно несколько дослушиваний и пауза в пару месяцев" : e.message || String(e))
      ));
  $("btn-radio-closer") &&
    ($("btn-radio-closer").onclick = () => tuneRadio("closer").catch((e) => toast(e.message || String(e))));
  $("btn-radio-wider") &&
    ($("btn-radio-wider").onclick = () => tuneRadio("wider").catch((e) => toast(e.message || String(e))));
  $("btn-share-radio").onclick = () => createShareLink().catch((e) => toast(e.message || String(e)));
  $("btn-share-radio-profile").onclick = () => createShareLink().catch((e) => toast(e.message || String(e)));
  $("btn-refresh-mixes").onclick = () => refreshMixes();
  wireUploads();
  $("btn-play").onclick = togglePlay;
  $("mini-play").onclick = (e) => {
    e.stopPropagation();
    togglePlay();
  };
  $("btn-like").onclick = () => {
    if (!current?.id) return toast("Сейчас ничего не играет");
    toggleFavorite({ type: "track", track_id: current.id }).catch((e) =>
      toast(e.message || String(e))
    );
  };
  $("btn-fav-artist").onclick = () => {
    if (!current?.artist) return toast("Нет артиста");
    toggleFavorite({ type: "artist", artist: current.artist }, { withLike: false }).catch((e) =>
      toast(e.message || String(e))
    );
  };
  $("btn-fav-album").onclick = () => {
    if (!current?.album) return toast("Нет альбома");
    toggleFavorite(
      { type: "album", artist: albumOwner(current), album: current.album },
      { withLike: false }
    ).catch((e) => toast(e.message || String(e)));
  };
  $("btn-similar-now").onclick = async () => {
    if (!current?.id) return toast("Сейчас ничего не играет");
    try {
      const [arts, albs, tracks] = await Promise.all([
        current.artist
          ? api(`/api/similar/artists?artist=${encodeURIComponent(current.artist)}`)
          : { artists: [] },
        current.album
          ? api(
              `/api/similar/albums?artist=${encodeURIComponent(current.artist || "")}&album=${encodeURIComponent(current.album)}`
            )
          : { albums: [] },
        api(`/api/similar/${current.id}`),
      ]);
      const ids = (Array.isArray(tracks) ? tracks : []).map((t) => t.id);
      if (ids.length) {
        await playFixed({
          track_ids: ids,
          name: `Похоже на «${current.title}»`,
        });
        toast("Похожие треки");
      } else if (arts.artists?.[0]) {
        await playFixed({ artist: arts.artists[0].artist });
      } else if (albs.albums?.[0]) {
        await playFixed({ artist: albs.albums[0].artist, album: albs.albums[0].album });
      } else toast("Мало похожего в библиотеке");
      // refresh similar shelf in background
      loadSimilarRecs().catch(() => {});
    } catch (e) {
      toast(e.message || String(e));
    }
  };
  $("btn-hide-track").onclick = () => hideNow("track", "day").catch((e) => toast(e.message || String(e)));
  $("btn-hide-artist").onclick = () => hideNow("artist", "week").catch((e) => toast(e.message || String(e)));
  $("btn-pl-create").onclick = () => createEmptyPlaylist().catch((e) => toast(e.message || String(e)));
  $("pl-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      createEmptyPlaylist().catch((err) => toast(err.message || String(err)));
    }
  });
  $("btn-pl-from-lib").onclick = () => startFromLibrary().catch((e) => toast(e.message || String(e)));
  $("btn-pl-from-fav").onclick = () =>
    api("/api/playlists/from-favorites", { method: "POST", body: "{}" })
      .then(async (pl) => {
        toast("Скопировал любимое");
        await loadPlaylists();
        if (pl?.id) openPlaylist(pl.id);
      })
      .catch((e) => toast(e.message || String(e)));
  $("btn-pl-often") &&
    ($("btn-pl-often").onclick = () => openSmartPreset("often").catch((e) => toast(e.message || String(e))));
  $("btn-pl-forgotten") &&
    ($("btn-pl-forgotten").onclick = () =>
      openSmartPreset("forgotten").catch((e) => toast(e.message || String(e))));
  $("btn-pl-from-later").onclick = () =>
    api("/api/playlists/from-later", { method: "POST", body: "{}" })
      .then(async (pl) => {
        toast("Скопировал «Потом»");
        await loadPlaylists();
        if (pl?.id) openPlaylist(pl.id);
      })
      .catch((e) => toast(e.message || String(e)));
  $("btn-add-pl").onclick = () => {
    if (!current?.id) return toast("Сначала включи песню");
    pickPlaylistForTrack(current.id).catch((e) => toast(e.message || String(e)));
  };
  $("btn-pl-picker-cancel").onclick = closePlaylistPicker;
  $("btn-pl-picker-new").onclick = () => {
    const trackId = playlistPickTrackId;
    $("pl-picker").hidden = true;
    playlistPickTrackId = trackId;
    setView("collections");
    $("pl-name").focus();
  };
  $("pl-picker").addEventListener("click", (e) => {
    if (e.target.id === "pl-picker") closePlaylistPicker();
  });
  $("btn-pl-import").onclick = () => $("pl-import-file").click();
  $("pl-import-file").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const ct = file.name.endsWith(".json") ? "application/json" : "audio/x-mpegurl";
      const res = await fetch("/api/playlists/import?name=" + encodeURIComponent(file.name), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": ct, ...csrfHeaders() },
        body: text,
      });
      if (!res.ok) throw new Error((await res.json()).error || res.statusText);
      toast("Импортировано");
      await loadPlaylists();
    } catch (err) {
      toast(err.message || String(err));
    }
    e.target.value = "";
  };
  $("btn-dislike").onclick = () => postEvent("dislike").catch((e) => toast(e.message || String(e)));
  if ($("btn-more")) $("btn-more").onclick = () => {
    if (!current?.id) return toast("Сейчас ничего не играет");
    postEvent("like")
      .then(() => toast("Понял — больше такого"))
      .catch((e) => toast(e.message || String(e)));
  };
  if ($("btn-notthis")) $("btn-notthis").onclick = async () => {
    if (!current?.id) return toast("Сейчас ничего не играет");
    try {
      await postEvent("dislike");
      await skipTrack();
    } catch (e) {
      toast(e.message || String(e));
    }
  };
  document.querySelectorAll(".np-tab").forEach((b) => (b.onclick = () => setNowTab(b.dataset.npTab)));
  if ($("btn-np-share")) $("btn-np-share").onclick = () => createShareLink().catch((e) => toast(e.message || String(e)));
  if ($("btn-np-more")) $("btn-np-more").onclick = () => {
    const extra = document.querySelector("#view-player .fav-extra");
    const open = !extra.classList.contains("open");
    extra.classList.toggle("open", open);
    $("btn-np-more").setAttribute("aria-expanded", String(open));
  };
  if ($("btn-list-loop")) {
    $("btn-list-loop").onclick = () => setListLoop(!listLoop);
  }
  if ($("btn-track-loop")) {
    $("btn-track-loop").onclick = () => setTrackLoop(!trackLoop);
  }
  if ($("btn-list-restart")) {
    $("btn-list-restart").onclick = () => restartList();
  }
  $("btn-skip").onclick = () => skipTrack().catch((e) => toast(e.message || String(e)));
  $("mini-skip").onclick = (e) => {
    e.stopPropagation();
    skipTrack().catch((e2) => toast(e2.message || String(e2)));
  };
  $("btn-back").onclick = () => backTrack().catch((e) => toast(e.message || String(e)));
  $("mini-back").onclick = (e) => {
    e.stopPropagation();
    backTrack().catch((e2) => toast(e2.message || String(e2)));
  };
  volumeOn = savedVolume("musik_volume_on", 1) || 1;
  setVolume(savedVolume("musik_volume", 1));
  $("volume").oninput = () => setVolume($("volume").value);
  $("mini-volume").oninput = () => setVolume($("mini-volume").value);
  $("btn-mute").onclick = toggleMute;
  $("mini-open").onclick = () => setView("player");
  $("btn-queue-open").onclick = openQueueModal;
  $("btn-queue-close").onclick = closeQueueModal;
  $("queue-modal").addEventListener("click", (e) => {
    if (e.target === $("queue-modal")) closeQueueModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeQueueModal();
  });
  $("btn-discover-new").onclick = () => showTips("new").catch((e) => toast(e.message || String(e)));
  $("btn-discover-old").onclick = () => showTips("old").catch((e) => toast(e.message || String(e)));
  $("lib-filter").oninput = (e) => {
    clearTimeout(libTimer);
    libTimer = setTimeout(() => renderLib(e.target.value), 120);
  };

  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.code === "Space") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "b" || e.key === "B") {
      backTrack().catch(() => {});
    } else if (e.key === "n" || e.key === "N") {
      skipTrack().catch(() => {});
    } else if (e.key === "l" || e.key === "L") {
      if (current?.id) toggleFavorite({ type: "track", track_id: current.id }).catch(() => {});
    }
  });
}

const RECAP_MONTHS = ["", "январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const RECAP_SHORT = ["", "янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const RECAP_DAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
const RECAP_DAYS_FULL = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const RECAP_PARTS = { morning: "Утро", afternoon: "День", evening: "Вечер", night: "Ночь" };
const RECAP_MS = 5600;
const RECAP_HOLD_MS = 320;
let recapSlides = [];
let recapIndex = 0;
let recapHold = null;

function recapClock(duration) {
  if (!duration) return "0 мин";
  const parts = [];
  if (duration.days) parts.push(`${duration.days} д`);
  if (duration.hours) parts.push(`${duration.hours} ч`);
  if (duration.minutes || !parts.length) parts.push(`${duration.minutes} мин`);
  return parts.join(" ");
}

function recapSpan(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  if (hours && minutes) return `${hours} ч ${minutes} мин`;
  if (hours) return `${hours} ч`;
  return `${minutes} мин`;
}

function recapDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!match) return iso || "";
  const month = RECAP_MONTHS[Number(match[2])] || "";
  return `${Number(match[3])} ${month}`.trim();
}

function recapArt(id, width = 640) {
  return id ? `/api/artwork/${id}?w=${width}` : "";
}

const recapWarm = new Map();
const recapQueue = [];
let recapBusy = 0;

function warmRecapUrl(url, urgent = false) {
  if (!url) return Promise.resolve();
  const existing = recapWarm.get(url);
  if (existing) {
    if (urgent && existing.pending) {
      const at = recapQueue.indexOf(existing);
      if (at > 0) {
        recapQueue.splice(at, 1);
        recapQueue.unshift(existing);
      }
    }
    return existing.promise;
  }
  let resolve;
  const job = {
    url,
    pending: true,
    promise: new Promise((done) => { resolve = done; }),
    resolve,
  };
  recapWarm.set(url, job);
  if (urgent) recapQueue.unshift(job);
  else recapQueue.push(job);
  pumpRecapQueue();
  return job.promise;
}

function pumpRecapQueue() {
  while (recapBusy < 2 && recapQueue.length) {
    const job = recapQueue.shift();
    if (!job?.pending) continue;
    job.pending = false;
    recapBusy += 1;
    const img = new Image();
    img.onload = img.onerror = () => {
      recapBusy -= 1;
      job.resolve();
      pumpRecapQueue();
    };
    img.src = job.url;
  }
}

function recapSlideUrls(slide) {
  if (!slide) return [];
  const urls = [];
  if (slide.sharp) urls.push(recapArt(slide.sharp, 640));
  else (slide.wash || []).forEach((id, index, list) => urls.push(recapArt(id, list.length === 1 ? 640 : 256)));
  (slide.ranks || []).slice(0, 6).forEach((row) => {
    if (row.id) urls.push(recapArt(row.id, 96));
  });
  (slide.grid || []).forEach((item) => urls.push(recapArt(item.id, 256)));
  (slide.fan || []).forEach((item) => urls.push(recapArt(item.id, 256)));
  if (slide.shift) {
    [slide.shift.from, slide.shift.to].forEach((pole) => {
      if (pole?.track_id) urls.push(recapArt(pole.track_id, 256));
    });
  }
  if (slide.artist) {
    const photo = artistPhoto(slide.artist);
    urls.push(photo ? thumbURL(photo, 640) : recapArt(slide.artistTrack, 640));
  }
  return [...new Set(urls.filter(Boolean))];
}

function recapCoverUrl(slides) {
  for (const slide of slides || []) {
    if (slide.sharp) return recapArt(slide.sharp, 96);
    if (slide.artistTrack) return recapArt(slide.artistTrack, 96);
    if (slide.wash?.[0]) return recapArt(slide.wash[0], 96);
    if (slide.ranks?.[0]?.id) return recapArt(slide.ranks[0].id, 96);
  }
  return "";
}

function paintRecapRing(button, slides) {
  const art = button?.querySelector(".recap-ring-art");
  const src = recapCoverUrl(slides);
  if (!art || !src) {
    button?.classList.remove("has-art", "warming");
    if (art) art.removeAttribute("src");
    return;
  }
  button.classList.add("warming");
  art.onload = () => button.classList.remove("warming");
  art.onerror = () => {
    button.classList.remove("has-art", "warming");
    art.removeAttribute("src");
  };
  art.src = src;
  button.classList.add("has-art");
  warmRecapUrl(src);
}

function warmRecapSlides(slides) {
  const list = (slides || []).slice(0, 2);
  const first = recapSlideUrls(list[0]);
  first.forEach((url) => warmRecapUrl(url, true));
  recapSlideUrls(list[1]).forEach((url) => warmRecapUrl(url, false));
  return Promise.race([
    Promise.all(first.map((url) => warmRecapUrl(url, true))),
    new Promise((resolve) => setTimeout(resolve, 700)),
  ]);
}

function recapTrackForArtist(name, period) {
  const key = artistKey(name);
  if (!key) return 0;
  const pools = [...(period.top_by_time || []), ...(period.top_tracks || []), ...(period.playlist || []), ...(period.discoveries || [])];
  const hit = pools.find((row) => {
    const artist = artistKey(row.artist);
    return artist === key || artist.startsWith(`${key} `);
  });
  return hit?.track_id || 0;
}

function recapTastePole(pole) {
  if (!pole) return "";
  return [pole.artist, pole.genre].filter(Boolean).join(" · ");
}

function recapTasteWhen(pole, yearCard) {
  if (pole?.label) return pole.label;
  if (yearCard && pole?.month) return RECAP_MONTHS[pole.month] || "";
  return "";
}

function recapTasteSlide(period, yearCard) {
  const taste = period.taste;
  if (!taste) return null;
  const from = taste.from || {};
  const to = taste.to || {};
  const fromLine = recapTastePole(from);
  const toLine = recapTastePole(to);
  if (!fromLine && !toLine) return null;
  const fromWhen = recapTasteWhen(from, yearCard);
  const toWhen = recapTasteWhen(to, yearCard);
  const movedArtist = to.artist && to.artist !== from.artist;
  const movedGenre = to.genre && to.genre !== from.genre;
  const title = taste.held
    ? (to.artist || from.artist || "тот же вкус")
    : (movedArtist ? to.artist : movedGenre ? to.genre : to.artist || to.genre || "вкус");
  const fromBit = [fromWhen, fromLine].filter(Boolean).join(" · ");
  const toBit = [toWhen, toLine].filter(Boolean).join(" · ");
  const text = taste.held
    ? (fromWhen && toWhen ? `${fromWhen} и ${toWhen} — ${toLine}` : toLine)
    : `${fromBit} → ${toBit}`;
  return {
    kicker: yearCard ? "как менялся вкус" : "вкус за месяц",
    title,
    text,
    sub: taste.held ? "артист и жанр не сдвинулись" : "",
    shift: { from, to },
    wash: [from.track_id, to.track_id].filter(Boolean),
  };
}

function recapNoun(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function recapPeriodSlides(period, kicker) {
  const slides = [];
  const yearCard = /^\d{4}$/.test(String(kicker));
  const covers = (period.top_by_time || []).map((row) => row.track_id).filter(Boolean);
  const wash = covers.slice(0, 4);
  slides.push({
    kicker,
    title: recapClock(period.duration),
    text: `${period.plays || 0} запусков · дослушано ${period.finishes || 0}`,
    sub: `${period.active_days || 0} дн. · ${period.distinct_tracks || 0} треков · ${period.distinct_artists || 0} артистов`,
    wash: wash.slice(0, 1),
  });
  if (period.opener?.track_id) {
    slides.push({
      kicker: yearCard ? "с этого начался год" : "с этого начался месяц",
      title: period.opener.title || "трек",
      text: period.opener.artist || "",
      sharp: period.opener.track_id,
    });
  }
  const artist = (period.top_artists || [])[0];
  if (artist) {
    const artistTrack = recapTrackForArtist(artist.artist, period);
    slides.push({
      kicker: yearCard ? "артист года" : "артист месяца",
      title: artist.artist,
      text: `${artist.count} запусков`,
      artist: artist.artist,
      artistTrack,
      wash: artistTrack ? [artistTrack] : wash.slice(0, 1),
    });
  }
  const genre = (period.top_genres || [])[0];
  if (genre?.genre) {
    const rest = (period.top_genres || []).slice(1, 3).map((row) => row.genre).filter(Boolean);
    slides.push({
      kicker: yearCard ? "жанр года" : "жанр месяца",
      title: genre.genre,
      text: rest.length ? `ещё ${rest.join(" · ")}` : `${genre.plays} запусков`,
      wash: wash.slice(0, 1),
    });
  }
  const hit = (period.top_tracks || [])[0];
  if (hit?.track_id) {
    slides.push({
      kicker: yearCard ? "трек года" : "трек месяца",
      title: hit.title || "трек",
      text: `${hit.artist || ""} · ${hit.plays} ${recapNoun(hit.plays || 0, "запуск", "запуска", "запусков")}`.replace(/^ · /, ""),
      sharp: hit.track_id,
    });
  }
  const songs = (period.top_tracks || []).filter((row) => row.track_id).slice(0, 5);
  if (songs.length >= 2) {
    slides.push({
      kicker: yearCard ? "топ песен" : "топ месяца",
      title: "",
      ranks: songs.map((row) => ({ id: row.track_id, label: row.title || "трек", detail: String(row.plays) })),
      wash: songs.slice(0, 4).map((row) => row.track_id),
    });
  }
  const artists = (period.top_artists || []).filter((row) => row.artist).slice(0, 5);
  if (artists.length >= 2) {
    slides.push({
      kicker: yearCard ? "топ артистов" : "артисты месяца",
      title: "",
      ranks: artists.map((row) => ({
        id: recapTrackForArtist(row.artist, period),
        label: row.artist,
        detail: String(row.count),
      })),
    });
  }
  if (period.rare?.artist) {
    const catalog = period.rare.catalog_tracks || 0;
    slides.push({
      kicker: "редкий артист",
      title: period.rare.artist,
      text: `в библиотеке ${catalog} ${recapNoun(catalog, "трек", "трека", "треков")} · ${period.rare.plays || 0} ${recapNoun(period.rare.plays || 0, "запуск", "запуска", "запусков")}`,
      artist: period.rare.artist,
      artistTrack: period.rare.track_id,
      wash: period.rare.track_id ? [period.rare.track_id] : wash.slice(0, 1),
    });
  }
  const found = period.discoveries || [];
  if (found.length === 1) {
    slides.push({
      kicker: yearCard ? "открытие года" : "открытие месяца",
      title: found[0].artist || found[0].title || "трек",
      text: found[0].title || "",
      sharp: found[0].track_id,
    });
  } else if (found.length > 1) {
    slides.push({
      kicker: yearCard ? "открытия года" : "открытия месяца",
      title: found[0].artist || "новые имена",
      text: found.slice(1, 4).map((row) => row.artist).filter(Boolean).join(" · "),
      grid: found.slice(0, 5).map((row) => ({ id: row.track_id })),
      wash: found.slice(0, 4).map((row) => row.track_id),
    });
  }
  const taste = recapTasteSlide(period, yearCard);
  if (taste) slides.push(taste);
  const track = (period.top_by_time || [])[0];
  if (track) {
    slides.push({
      kicker: "дольше всего звучал",
      title: track.title || "трек",
      text: `${track.artist || ""} · ${recapSpan(track.listened_sec)}`.replace(/^ · /, ""),
      sharp: track.track_id,
    });
  }
  const more = (period.top_by_time || []).slice(1, 4).filter((row) => row.track_id);
  if (more.length >= 2) {
    slides.push({
      kicker: "ещё звучали",
      title: "",
      fan: more.map((row) => ({ id: row.track_id, title: row.title || row.artist || "" })),
      wash: more.map((row) => row.track_id),
    });
  }
  const days = period.weekdays || [];
  const peak = days.reduce((best, row) => (row.listened_sec > (best?.listened_sec || 0) ? row : best), null);
  if (peak && peak.listened_sec > 0) {
    const max = Math.max(...days.map((row) => row.listened_sec || 0), 1);
    slides.push({
      kicker: "по дням недели",
      title: RECAP_DAYS_FULL[peak.weekday] || "день",
      text: recapSpan(peak.listened_sec),
      meters: days.map((row) => ({
        label: RECAP_DAYS[row.weekday] || "",
        width: Math.round(((row.listened_sec || 0) / max) * 100),
      })),
      wash: wash.slice(0, 1),
    });
  }
  const parts = (period.dayparts || []).filter((row) => (row.listened_sec || 0) > 0);
  if (parts.length) {
    const top = [...parts].sort((a, b) => b.listened_sec - a.listened_sec)[0];
    slides.push({
      kicker: "часть суток · UTC",
      title: RECAP_PARTS[top.daypart] || top.daypart,
      text: recapSpan(top.listened_sec),
      wash: wash.slice(0, 1),
    });
  }
  if (period.busiest_day) {
    slides.push({
      kicker: "самый долгий день",
      title: recapDate(period.busiest_day.date),
      text: recapSpan(period.busiest_day.listened_sec),
      wash: wash.slice(0, 1),
    });
  }
  return slides;
}

function recapTail(year) {
  const tail = [];
  const months = (year.months || []).filter((row) => (row.listened_sec || 0) > 0);
  if (months.length) {
    const top = months.reduce((best, row) => (row.listened_sec > best.listened_sec ? row : best));
    const hit = [top.title, top.artist].filter(Boolean).join(" · ");
    tail.push({
      kicker: "самый музыкальный месяц",
      title: RECAP_MONTHS[top.month] || "месяц",
      text: hit ? `${recapSpan(top.listened_sec)} · ${hit}` : recapSpan(top.listened_sec),
      sharp: top.track_id || 0,
      soundTitle: top.title || "",
    });
  }
  const monthHits = (year.months || []).filter((row) => row.track_id);
  if (monthHits.length >= 2) {
    tail.push({
      kicker: "песня месяца",
      title: "",
      text: "какая песня звучала чаще",
      scrollRanks: monthHits.length > 5,
      ranks: monthHits.map((row) => ({
        id: row.track_id,
        label: `${RECAP_MONTHS[row.month] || "месяц"} · ${row.title || "трек"}`,
        detail: String(row.plays || ""),
      })),
      wash: monthHits.slice(0, 1).map((row) => row.track_id),
    });
  }
  const list = year.playlist || [];
  if (list.length) {
    const trailer = list.slice(0, 10);
    tail.push({
      kicker: "плейлист",
      title: `Мой ${year.year || ""}`.trim(),
      text: `${list.length} ${recapNoun(list.length, "трек", "трека", "треков")} по числу запусков`,
      sub: "Трейлер — первые десять",
      scrollRanks: true,
      ranks: list.map((row) => ({
        id: row.track_id,
        label: row.title || "трек",
        detail: String(row.plays || ""),
      })),
      playlist: list,
      trailer,
      wash: trailer.slice(0, 4).map((row) => row.track_id),
    });
  }
  return tail;
}

function monthRecapSlides(month) {
  const name = RECAP_MONTHS[month?.month] || "месяц";
  const rich = (month?.listened_sec || 0) > 0 || (month?.top_by_time || []).length > 0;
  if (rich) return recapPeriodSlides(month, name);
  return [{
    kicker: name,
    title: (month?.plays || 0) > 0 ? "Только старты" : "Пока тихо",
    text: (month?.plays || 0) > 0
      ? `${month.plays} запуска, дослушиваний ещё нет.`
      : "В этом месяце запусков ещё нет.",
  }];
}

function yearRecapSlides(year) {
  const rich = (year?.plays || 0) > 0 || (year?.listened_sec || 0) > 0;
  if (!rich) {
    return [{
      kicker: String(year?.year || "год"),
      title: "Пока тихо",
      text: "За этот год запусков ещё нет.",
    }];
  }
  return recapPeriodSlides(year, String(year.year || "год")).concat(recapTail(year));
}

function recapDay(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

// Local and ?recap=test keep both rings visible. On the live server the
// calendar windows below decide when they appear.
function recapTestMode() {
  try {
    if (new URLSearchParams(location.search).get("recap") === "test") return true;
  } catch (_) {}
  const host = location.hostname;
  return host === "127.0.0.1" || host === "localhost";
}

function recapMonthSeason(now) {
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
  return {
    kind: "month",
    at: recapDay(prev),
    key: `${prev.getFullYear()}-${prev.getMonth() + 1}`,
  };
}

function recapYearSeason(now) {
  const year = now.getMonth() === 0 && now.getDate() <= 10 ? now.getFullYear() - 1 : now.getFullYear();
  return { kind: "year", at: `${year}-12-15`, key: `year-${year}` };
}

// Month recap is shown on local days 1–10 and covers the previous month.
// Year recap is shown from 15 December through 10 January and covers that year.
function recapSeasons(now) {
  const day = now.getDate();
  const seasons = [];
  if (day >= 1 && day <= 10) seasons.push(recapMonthSeason(now));
  if ((now.getMonth() === 11 && day >= 15) || (now.getMonth() === 0 && day <= 10)) {
    seasons.push(recapYearSeason(now));
  }
  if (!recapTestMode()) return seasons;
  if (!seasons.some((season) => season.kind === "month")) seasons.unshift(recapMonthSeason(now));
  if (!seasons.some((season) => season.kind === "year")) seasons.push(recapYearSeason(now));
  return seasons;
}

function recapImage(src, className, lazy = false) {
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  if (lazy) img.loading = "lazy";
  if (className) img.className = className;
  img.addEventListener("error", () => img.remove());
  img.src = src;
  return img;
}

function renderRecapArt(slide) {
  const art = $("recap-art");
  const card = art?.closest(".recap-story-card");
  if (!art) return;
  const ids = slide.sharp ? [slide.sharp] : (slide.wash || []).filter(Boolean);
  const width = ids.length === 1 ? 640 : 256;
  let urls = ids.map((id) => recapArt(id, width)).filter(Boolean);
  if (!slide.sharp && urls.length === 3) urls = urls.concat(urls[0]);
  art.replaceChildren();
  art.className = "recap-art";
  if (!urls.length) {
    card?.classList.remove("has-art");
    return;
  }
  if (slide.sharp) art.classList.add("sharp");
  else if (urls.length > 1) art.classList.add("mosaic");
  else art.classList.add("wash");
  urls.forEach((src) => art.append(recapImage(src)));
  card?.classList.add("has-art");
}

function renderRecapSlide() {
  const slide = recapSlides[recapIndex];
  const root = $("recap-slide");
  const bars = $("recap-bars");
  if (!slide || !root || !bars) return;
  renderRecapArt(slide);
  root.closest(".recap-story-card")?.classList.toggle("show-list", Boolean(slide.scrollRanks));
  bars.replaceChildren();
  recapSlides.forEach((_, index) => {
    const bar = document.createElement("span");
    bar.className = "recap-bar" + (index < recapIndex ? " done" : index === recapIndex ? " now" : "");
    const fill = document.createElement("i");
    if (index === recapIndex) {
      fill.addEventListener("animationend", () => {
        if (fill.isConnected && !$("recap-story")?.classList.contains("paused")) recapNext();
      });
    }
    bar.append(fill);
    bars.append(bar);
  });
  root.replaceChildren();
  if (slide.artist) {
    const photo = artistPhoto(slide.artist);
    const src = photo ? thumbURL(photo, 640) : recapArt(slide.artistTrack);
    if (src) root.append(recapImage(src, photo ? "recap-portrait round" : "recap-portrait"));
  }
  if (slide.grid?.length) {
    const grid = document.createElement("div");
    grid.className = "recap-grid";
    slide.grid.forEach((item) => grid.append(recapImage(recapArt(item.id, 256))));
    root.append(grid);
  }
  if (slide.ranks?.length) {
    const list = document.createElement("ol");
    list.className = "recap-ranks" + (slide.scrollRanks ? " full" : "");
    slide.ranks.forEach((row, index) => {
      const item = document.createElement("li");
      const art = document.createElement("span");
      art.className = "recap-rank-art";
      if (row.id) art.append(recapImage(recapArt(row.id, 96), "", index >= 4));
      const name = document.createElement("span");
      name.textContent = row.label || "";
      const meta = document.createElement("small");
      meta.textContent = row.detail || "";
      item.append(art, name, meta);
      list.append(item);
    });
    root.append(list);
  }
  if (slide.shift) {
    const row = document.createElement("div");
    row.className = "recap-shift";
    [slide.shift.from, slide.shift.to].forEach((pole, index) => {
      const figure = document.createElement("figure");
      if (pole?.track_id) figure.append(recapImage(recapArt(pole.track_id, 256)));
      const caption = document.createElement("figcaption");
      const when = document.createElement("small");
      when.textContent = recapTasteWhen(pole, true) || (index ? "потом" : "сначала");
      const name = document.createElement("span");
      name.textContent = pole?.artist || pole?.genre || "";
      caption.append(when, name);
      figure.append(caption);
      row.append(figure);
    });
    root.append(row);
  }
  if (slide.fan?.length) {
    const fan = document.createElement("div");
    fan.className = "recap-fan";
    slide.fan.forEach((item) => {
      const figure = document.createElement("figure");
      figure.append(recapImage(recapArt(item.id, 256)));
      const caption = document.createElement("figcaption");
      caption.textContent = item.title || "";
      figure.append(caption);
      fan.append(figure);
    });
    root.append(fan);
  }
  const now = document.createElement("p");
  now.className = "recap-now";
  now.id = "recap-now";
  now.hidden = true;
  const kicker = document.createElement("p");
  kicker.className = "recap-kicker";
  kicker.id = "recap-kicker";
  kicker.textContent = slide.kicker;
  const title = document.createElement("h2");
  title.textContent = slide.title || "";
  const text = document.createElement("p");
  text.textContent = slide.text || "";
  root.append(now, kicker, title, text);
  if (slide.sub) {
    const sub = document.createElement("p");
    sub.className = "recap-muted";
    sub.textContent = slide.sub;
    root.append(sub);
  }
  if (slide.meters) {
    const list = document.createElement("div");
    list.className = "recap-list";
    slide.meters.forEach((meter) => {
      const row = document.createElement("div");
      row.className = "recap-meter";
      const label = document.createElement("span");
      label.textContent = meter.label;
      const track = document.createElement("span");
      const fill = document.createElement("i");
      fill.style.width = `${meter.width}%`;
      track.append(fill);
      row.append(label, track);
      list.append(row);
    });
    root.append(list);
  }
  renderRecapActions(slide);
  renderRecapNow(slide);
}

function playRecapTrailer(tracks) {
  const list = (tracks || []).map((row) => normalizeQueueTrack({
    id: row.track_id,
    title: row.title,
    artist: row.artist,
  })).filter(Boolean);
  if (!list.length) return;
  closeRecap();
  fixedMode = true;
  renderPlaylist(list, 0);
  const queue = $("queue");
  const listEl = $("playlist");
  if (queue) queue.hidden = true;
  if (listEl) listEl.hidden = false;
  const label = $("mode-label");
  if (label) label.textContent = "Играет подборка";
  syncListChrome();
  playLocalTrack(list[0]);
  setView("player");
}

async function saveRecapPlaylist(name, tracks) {
  const ids = (tracks || []).map((row) => row.track_id).filter(Boolean);
  if (!ids.length) return;
  const created = await api("/api/playlists", {
    method: "POST",
    body: JSON.stringify({ name, type: "manual" }),
  });
  await api(`/api/playlists/${created.id}/tracks`, {
    method: "POST",
    body: JSON.stringify({ track_ids: ids, source: "manual" }),
  });
  toast(`Плейлист «${name}» сохранён`);
}

function renderRecapActions(slide) {
  const box = $("recap-actions");
  const card = box?.closest(".recap-story-card");
  if (!box) return;
  box.replaceChildren();
  card?.classList.remove("has-actions");
  if (!slide?.trailer?.length) return;
  card?.classList.add("has-actions");
  const play = document.createElement("button");
  play.type = "button";
  play.className = "recap-action";
  play.textContent = "Трейлер";
  play.addEventListener("click", (event) => {
    event.stopPropagation();
    playRecapTrailer(slide.trailer);
  });
  const save = document.createElement("button");
  save.type = "button";
  save.className = "recap-action quiet";
  save.textContent = "Сохранить";
  save.addEventListener("click", (event) => {
    event.stopPropagation();
    save.disabled = true;
    saveRecapPlaylist(slide.title || "Мой год", slide.playlist)
      .catch((err) => toast(err.message || "Не вышло"))
      .finally(() => { save.disabled = false; });
  });
  box.append(play, save);
}

const RECAP_SOUND_MS = 15000;
let recapMainVolume = null;
let recapSoundToken = 0;
let recapSoundList = [];
let recapSoundAt = -1;
let recapSoundLabel = "";
let recapSoundTimer = 0;
let recapSoundLeft = 0;
let recapSoundTick = 0;

function recapAudioEl() {
  return $("recap-audio");
}

function recapSoundMuted() {
  return sessionStorage.getItem("musik-recap-mute") === "1";
}

function recapSoundId(slide, opening) {
  if (!slide) return 0;
  const featured = slide.sharp || slide.artistTrack || slide.shift?.to?.track_id || 0;
  if (featured) return featured;
  if (opening) return slide.wash?.[0] || 0;
  return 0;
}

function recapSoundTitle(slide, id) {
  if (!slide || !id) return "";
  if (slide.soundTitle && slide.sharp === id) return slide.soundTitle;
  if (slide.sharp === id || slide.artistTrack === id) return slide.title || "";
  if (slide.shift?.to?.track_id === id) return slide.shift.to.title || slide.shift.to.artist || "";
  const row = (slide.ranks || []).find((item) => item.id === id);
  if (row) return row.label || "";
  const fan = (slide.fan || []).find((item) => item.id === id);
  if (fan) return fan.title || "";
  return "";
}

function duckRecapMain() {
  const main = $("audio");
  if (!main || recapMainVolume != null) return;
  recapMainVolume = main.volume;
  if (!main.paused) main.volume = Math.min(main.volume, 0.12);
}

function restoreRecapMain() {
  const main = $("audio");
  if (main && recapMainVolume != null) main.volume = recapMainVolume;
  recapMainVolume = null;
}

function recapSoundtrack(slides) {
  const list = [];
  const add = (id, label) => {
    if (!id) return;
    const prev = list.find((row) => row.id === id);
    if (prev) {
      if (!prev.label && label) prev.label = label;
      return;
    }
    list.push({ id, label: label || "" });
  };
  (slides || []).forEach((slide) => {
    const id = recapSoundId(slide, false);
    if (id) add(id, recapSoundTitle(slide, id));
  });
  if (!list.length && slides?.[0]) add(recapSoundId(slides[0], true), "");
  return list;
}

function stopRecapSound() {
  recapSoundToken += 1;
  clearTimeout(recapSoundTimer);
  recapSoundTimer = 0;
  recapSoundList = [];
  recapSoundAt = -1;
  recapSoundLabel = "";
  recapSoundLeft = 0;
  const audio = recapAudioEl();
  if (!audio) return;
  audio.pause();
  audio.removeAttribute("src");
  audio.dataset.track = "";
}

function renderRecapNow() {
  const now = $("recap-now");
  if (!now) return;
  now.hidden = recapSoundMuted() || !recapSoundLabel;
  now.textContent = recapSoundLabel ? `звучит · ${recapSoundLabel}` : "";
}

function armRecapSound() {
  clearTimeout(recapSoundTimer);
  if (recapSoundMuted() || recapSoundAt < 0 || recapSoundAt >= recapSoundList.length - 1) return;
  recapSoundTick = Date.now();
  recapSoundTimer = setTimeout(() => playRecapSoundAt(recapSoundAt + 1), recapSoundLeft);
}

function pauseRecapSoundClock() {
  if (!recapSoundTimer) return;
  clearTimeout(recapSoundTimer);
  recapSoundTimer = 0;
  recapSoundLeft -= Date.now() - recapSoundTick;
  if (recapSoundLeft < 0) recapSoundLeft = 0;
}

function resumeRecapSoundClock() {
  if (recapSoundMuted() || recapSoundAt < 0) return;
  const audio = recapAudioEl();
  if (audio?.paused && audio.src) audio.play().catch(() => {});
  if (recapSoundLeft <= 0) playRecapSoundAt(recapSoundAt + 1);
  else armRecapSound();
}

function playRecapSoundAt(index) {
  const audio = recapAudioEl();
  const row = recapSoundList[index];
  if (!audio || !row || recapSoundMuted()) return;
  recapSoundAt = index;
  recapSoundLabel = row.label || "";
  recapSoundLeft = RECAP_SOUND_MS;
  if (audio.dataset.track === String(row.id)) {
    if (audio.paused) audio.play().catch(() => {});
    armRecapSound();
    renderRecapNow();
    return;
  }
  const token = ++recapSoundToken;
  audio.dataset.track = String(row.id);
  audio.src = `/api/stream/${row.id}`;
  audio.volume = 0;
  audio.play().catch(() => {});
  audio.onloadedmetadata = () => {
    if (token !== recapSoundToken) return;
    const dur = audio.duration;
    if (Number.isFinite(dur) && dur > 45 && audio.currentTime < 1) {
      try { audio.currentTime = Math.min(dur * 0.28, 48); } catch (_) {}
    }
  };
  const rise = () => {
    if (token !== recapSoundToken || recapSoundMuted()) return;
    audio.volume = Math.min(0.85, (audio.volume || 0) + 0.14);
    if (audio.volume < 0.85) requestAnimationFrame(rise);
  };
  requestAnimationFrame(rise);
  armRecapSound();
  renderRecapNow();
}

function startRecapSoundtrack(slides) {
  recapSoundList = recapSoundtrack(slides);
  recapSoundAt = -1;
  playRecapSoundAt(0);
}

function toggleRecapMute() {
  const mute = !recapSoundMuted();
  sessionStorage.setItem("musik-recap-mute", mute ? "1" : "0");
  const button = $("recap-mute");
  if (button) {
    button.textContent = mute ? "звук" : "тихо";
    button.setAttribute("aria-pressed", mute ? "true" : "false");
  }
  if (mute) {
    pauseRecapSoundClock();
    recapAudioEl()?.pause();
  } else if (recapSoundAt < 0) {
    playRecapSoundAt(0);
  } else {
    resumeRecapSoundClock();
  }
  renderRecapNow();
}

function recapNext() {
  if (recapIndex >= recapSlides.length - 1) {
    closeRecap();
    return;
  }
  recapIndex += 1;
  recapSlideUrls(recapSlides[recapIndex]).forEach((url) => warmRecapUrl(url, true));
  recapSlideUrls(recapSlides[recapIndex + 1]).forEach((url) => warmRecapUrl(url, true));
  renderRecapSlide();
}

function recapPrev() {
  recapIndex = Math.max(0, recapIndex - 1);
  renderRecapSlide();
}

async function openRecapFrom(button) {
  const kind = button?.dataset.kind || "month";
  recapSlides = recapPack[kind] || [];
  const layer = $("recap-story");
  if (!layer || !recapSlides.length) return;
  recapIndex = 0;
  recapSlideUrls(recapSlides[0]).forEach((url) => warmRecapUrl(url, true));
  duckRecapMain();
  startRecapSoundtrack(recapSlides);
  await warmRecapSlides(recapSlides.slice(0, 2));
  layer.hidden = false;
  layer.classList.remove("paused");
  button?.classList.add("seen");
  const key = button?.dataset.key || "";
  if (key) sessionStorage.setItem(`musik-recap-seen-${kind}`, key);
  renderRecapSlide();
}

function closeRecap() {
  clearTimeout(recapHold?.timer);
  recapHold = null;
  const layer = $("recap-story");
  if (!layer) return;
  layer.classList.remove("paused", "holding");
  layer.hidden = true;
  renderRecapActions(null);
  stopRecapSound();
  restoreRecapMain();
}

function clearRecapHold(advance) {
  if (!recapHold) return;
  const held = performance.now() - recapHold.at;
  const dir = recapHold.dir;
  clearTimeout(recapHold.timer);
  recapHold = null;
  $("recap-story")?.classList.remove("paused", "holding");
  resumeRecapSoundClock();
  if (advance && held < RECAP_HOLD_MS) {
    if (dir > 0) recapNext();
    else recapPrev();
  }
}

function wireRecapHold(button, dir) {
  if (!button) return;
  button.addEventListener("pointerdown", (event) => {
    if (event.button) return;
    clearRecapHold(false);
    const layer = $("recap-story");
    layer?.classList.add("paused");
    recapAudioEl()?.pause();
    pauseRecapSoundClock();
    recapHold = {
      dir,
      at: performance.now(),
      timer: setTimeout(() => layer?.classList.add("holding"), 160),
    };
    button.setPointerCapture?.(event.pointerId);
  });
  button.addEventListener("pointerup", () => clearRecapHold(true));
  button.addEventListener("pointercancel", () => clearRecapHold(false));
  button.addEventListener("contextmenu", (event) => event.preventDefault());
}

function wireRecap() {
  $("btn-recap")?.addEventListener("click", (event) => openRecapFrom(event.currentTarget));
  $("btn-recap-year")?.addEventListener("click", (event) => openRecapFrom(event.currentTarget));
  $("recap-close")?.addEventListener("click", closeRecap);
  $("recap-mute")?.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleRecapMute();
  });
  if ($("recap-mute") && recapSoundMuted()) {
    $("recap-mute").textContent = "звук";
    $("recap-mute").setAttribute("aria-pressed", "true");
  }
  wireRecapHold($("recap-next"), 1);
  wireRecapHold($("recap-prev"), -1);
  document.addEventListener("keydown", (event) => {
    if ($("recap-story")?.hidden) return;
    if (event.key === "Escape") closeRecap();
    if (event.key === "ArrowRight") recapNext();
    if (event.key === "ArrowLeft") recapPrev();
  });
}

let recapPack = { month: [], year: [] };

async function loadRecapRing(now = new Date()) {
  const monthBtn = $("btn-recap");
  const yearBtn = $("btn-recap-year");
  if (!monthBtn && !yearBtn) return;
  if (monthBtn) monthBtn.hidden = true;
  if (yearBtn) yearBtn.hidden = true;
  recapPack = { month: [], year: [] };
  const seasons = recapSeasons(now);
  if (!seasons.length) return;
  const memories = {};
  for (const at of new Set(seasons.map((season) => season.at))) {
    memories[at] = await api(`/api/metrics/listening?at=${at}`);
  }
  seasons.forEach((season) => {
    const memory = memories[season.at] || {};
    const button = season.kind === "year" ? yearBtn : monthBtn;
    const label = $(season.kind === "year" ? "recap-ring-year" : "recap-ring-mon");
    if (!button || !label) return;
    const period = season.kind === "year" ? memory.year || {} : memory.month || {};
    label.textContent = season.kind === "year"
      ? String(period.year || season.key.slice(5))
      : (RECAP_SHORT[period.month] || "мес");
    button.dataset.kind = season.kind;
    button.dataset.key = season.key;
    button.classList.toggle("seen", sessionStorage.getItem(`musik-recap-seen-${season.kind}`) === season.key);
    button.setAttribute("aria-label", season.kind === "year"
      ? `Итоги ${period.year || ""}`.trim()
      : `Итоги ${RECAP_MONTHS[period.month] || "месяца"}`);
    recapPack[season.kind] = season.kind === "year" ? yearRecapSlides(period) : monthRecapSlides(period);
    paintRecapRing(button, recapPack[season.kind]);
    warmRecapSlides(recapPack[season.kind]);
    button.hidden = false;
  });
}

async function bootApp() {
  if (!multiUser || account?.user?.roles?.includes("admin")) {
    startBackgroundJobsMonitor();
    loadPluginTabs().catch(() => clearPluginTabs());
  }
  api("/api/profile")
    .then((p) => renderMaturity(p.maturity))
    .catch(console.error);
  loadMixes().catch(console.error);
  loadArtistPhotos().finally(() => {
    loadRecapRing().catch(console.error);
    loadHomeCatalog().catch(console.error);
  });
  restorePlayback().catch(console.error);
  refreshMCPTokens().catch(console.error);
  startDeviceControl();
}

wireAudio();
wireSync();
wire();
wireRecap();

$("login-form").onsubmit = (e) => {
  e.preventDefault();
  const pw = $("login-password").value;
  doLogin(pw).catch((err) => showLogin(err.message || "Ошибка входа"));
};
$("btn-logout").onclick = () => doLogout().catch((e) => toast(e.message || String(e)));
$("btn-logout-profile").onclick = () => doLogout().catch((e) => toast(e.message || String(e)));
$("password-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    await api("/api/account/password", { method: "POST", body: JSON.stringify({ current: $("password-current").value, new: $("password-new").value }) });
    event.target.reset();
    toast("Пароль изменён");
  } catch (error) { toast(error.message); }
};
$("oidc-link").onclick = async () => {
  try {
    const result = await api("/api/auth/oidc/default/link", { method: "POST", body: "{}" });
    location.assign(result.authorization_url);
  } catch (error) { toast(error.message); }
};

function reloadProfile() {
  $("audio")?.pause();
  sessionStorage.removeItem("musik_session");
  location.reload();
}
document.querySelectorAll("[data-profile-switch]").forEach((select) => select.onchange = async (event) => {
  try { await api(`/api/profiles/${encodeURIComponent(event.target.value)}/activate`, { method: "POST", body: "{}" }); reloadProfile(); }
  catch (error) { toast(error.message); await ensureAuth(); }
});
$("profile-create-form").onsubmit = async (event) => {
  event.preventDefault();
  try { await api("/api/profiles", { method: "POST", body: JSON.stringify({ name: $("profile-new-name").value }) }); $("profile-new-name").value = ""; await ensureAuth(); toast("Профиль создан"); }
  catch (error) { toast(error.message); }
};
$("profile-rename-form").onsubmit = async (event) => {
  event.preventDefault();
  try { await api(`/api/profiles/${account.active_profile.id}`, { method: "PATCH", body: JSON.stringify({ name: $("profile-active-name").value }) }); await ensureAuth(); toast("Название сохранено"); }
  catch (error) { toast(error.message); }
};
$("profile-delete").onclick = async () => {
  if (!confirm(`Удалить профиль «${account.active_profile.name}»? Его данные будут сохранены в архиве.`)) return;
  try { await api(`/api/profiles/${account.active_profile.id}`, { method: "DELETE" }); reloadProfile(); }
  catch (error) { toast(error.message); }
};
$("device-token-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    const result = await api("/api/account/device-tokens", {
      method: "POST",
      body: JSON.stringify({ name: $("device-token-name").value, profile_id: $("device-token-profile").value }),
    });
    $("device-token-name").value = "";
    showDeviceTokenSecret(result.token, result.qr);
    await refreshDeviceTokens();
  } catch (error) { toast(error.message); }
};
$("device-token-copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("device-token-secret").value);
    toast("Токен скопирован");
  } catch (_) {
    $("device-token-secret").select();
    toast("Выдели токен и скопируй его вручную");
  }
};
$("device-token-dismiss").onclick = () => {
  $("device-token-secret").value = "";
  $("device-token-qr").replaceChildren();
  $("device-token-created").hidden = true;
};
if ($("mcp-token-form")) $("mcp-token-form").onsubmit = async (event) => {
  event.preventDefault();
  const scopes = [...document.querySelectorAll('input[name="mcp-scope"]:checked')].map((el) => el.value);
  if (!scopes.length) {
    toast("Выбери хотя бы одно право токена");
    return;
  }
  const days = Number($("mcp-token-days").value) || 90;
  try {
    const result = await api("/api/mcp/tokens", {
      method: "POST",
      body: JSON.stringify({ name: $("mcp-token-name").value, scopes, expires_in_days: days }),
    });
    $("mcp-token-name").value = "";
    showMCPTokenSecret(result.secret);
    await refreshMCPTokens();
  } catch (error) {
    toast(error.message || String(error));
  }
};
if ($("mcp-token-copy")) $("mcp-token-copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("mcp-token-secret").value);
    toast("MCP-токен скопирован");
  } catch (_) {
    $("mcp-token-secret").select();
    toast("Выдели токен и скопируй его вручную");
  }
};
if ($("mcp-token-dismiss")) $("mcp-token-dismiss").onclick = () => {
  $("mcp-token-secret").value = "";
  $("mcp-token-created").hidden = true;
};
$("invitation-form").onsubmit = async (event) => {
  event.preventDefault();
  try { const invite = await api("/api/admin/invitations", { method: "POST", body: JSON.stringify({ email: $("invitation-email").value, ttl_hours: Number($("invitation-hours").value) }) }); $("invitation-url").value = invite.url; $("invitation-result").hidden = false; }
  catch (error) { toast(error.message); }
};
window.addEventListener("focus", async () => {
  if (!multiUser || !account) return;
  try {
    const me = await api("/api/auth/me");
    if (!me.authenticated || me.user.id !== account.user.id || me.active_profile.id !== account.active_profile.id) reloadProfile();
    await refreshDeviceTokens();
  }
  catch (_) {}
});
window.addEventListener("focus", () => {
  if (authReady) refreshMCPTokens().catch(() => {});
});

ensureAuth()
  .then((ok) => {
    if (ok) return bootApp();
  })
  .catch((e) => {
    console.error(e);
    showLogin();
  });
