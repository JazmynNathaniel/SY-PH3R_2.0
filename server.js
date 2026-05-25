import crypto from "node:crypto";
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 3000);
const MAX_USERS = 6;
const ADMIN_CODE = process.env.ADMIN_CODE || "082368";
const USER_TTL_MS = 45_000;
const MESSAGE_LIMIT = 100;
const MAX_MEDIA_BYTES = 750_000;
const DB_KEY = process.env.DB_KEY || "lounge";
const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const ALLOWED_MEDIA_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL or POSTGRES_URL is required for Neon-backed storage.");
}

const sql = neon(DATABASE_URL);

const defaultDb = {
  accounts: [],
  users: [],
  messages: []
};

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function nowIso() {
  return new Date().toISOString();
}

function parseCookies(header = "") {
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([key, value]) => key && value)
      .map(([key, value]) => [key, decodeURIComponent(value)])
  );
}

function getSessionId(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.sid) {
    return cookies.sid;
  }

  const sid = crypto.randomUUID();
  res.setHeader("Set-Cookie", `sid=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax`);
  return sid;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function ensureSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

function normalizeDb(value) {
  const db = { ...defaultDb, ...(value || {}) };
  db.accounts = Array.isArray(db.accounts) ? db.accounts : [];
  db.users = Array.isArray(db.users) ? db.users : [];
  db.messages = Array.isArray(db.messages) ? db.messages : [];

  for (const account of db.accounts) {
    account.muted = Boolean(account.muted);
    account.silenced = Boolean(account.silenced);
    account.lastPasswordResetAt = account.lastPasswordResetAt || null;
    if (!account.credentialHash && account.password) {
      account.credentialHash = hashCredential(String(account.password));
    }
    delete account.password;
  }

  return db;
}

async function loadDb() {
  await ensureSchema();
  const rows = await sql`SELECT data FROM app_state WHERE key = ${DB_KEY} LIMIT 1`;
  return normalizeDb(rows[0]?.data || defaultDb);
}

async function saveDb(db) {
  const body = JSON.stringify(normalizeDb(db));
  await ensureSchema();
  await sql`
    INSERT INTO app_state (key, data, updated_at)
    VALUES (${DB_KEY}, ${body}::jsonb, NOW())
    ON CONFLICT (key)
    DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()
  `;
}

function cleanName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 24);
}

function cleanMessage(value) {
  return String(value || "")
    .trim()
    .slice(0, 500);
}

function cleanMediaAttachment(value) {
  if (!value) {
    return null;
  }

  const type = String(value.type || "").toLowerCase();
  const dataUrl = String(value.dataUrl || "");
  if (!ALLOWED_MEDIA_TYPES.has(type)) {
    throw Object.assign(new Error("Only GIF, JPG, PNG, and WEBP images can be posted."), { status: 400 });
  }

  const match = dataUrl.match(/^data:(image\/(?:gif|jpeg|png|webp));base64,([a-z0-9+/=]+)$/i);
  if (!match || match[1].toLowerCase() !== type) {
    throw Object.assign(new Error("The selected image could not be read."), { status: 400 });
  }

  const size = Buffer.from(match[2], "base64").length;
  if (size > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error("Images must be 750 KB or smaller."), { status: 413 });
  }

  return {
    type,
    dataUrl,
    name: String(value.name || "attachment").trim().slice(0, 80),
    size
  };
}

function cleanCode(value) {
  return String(value || "").trim().slice(0, 64);
}

function accountKey(name) {
  return name.toLocaleLowerCase();
}

function hashCredential(value) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(value, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyCredential(value, storedHash) {
  const [algorithm, salt, hash] = String(storedHash || "").split("$");
  if (algorithm !== "scrypt" || !salt || !hash) {
    return false;
  }

  const expected = Buffer.from(hash, "hex");
  const actual = crypto.scryptSync(value, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function pruneUsers(db) {
  const cutoff = Date.now() - USER_TTL_MS;
  db.users = db.users.filter((user) => user.lastSeen >= cutoff);
}

function activeUsers(db) {
  pruneUsers(db);
  return db.users.sort((a, b) => a.joinedAt - b.joinedAt);
}

function snapshot(db) {
  const active = activeUsers(db);
  return {
    maxUsers: MAX_USERS,
    activeCount: active.length,
    users: active.map((user) => ({
      id: user.id,
      name: user.name,
      role: user.role,
      muted: user.muted,
      silenced: user.silenced,
      joinedAt: new Date(user.joinedAt).toISOString()
    })),
    messages: db.messages
  };
}

function addSystemMessage(db, text) {
  db.messages.push({
    id: crypto.randomUUID(),
    type: "system",
    text,
    createdAt: nowIso()
  });
  db.messages.splice(0, Math.max(0, db.messages.length - MESSAGE_LIMIT));
}

function isAdmin(db, sid) {
  return db.users.find((user) => user.id === sid)?.role === "admin";
}

function listAccounts(db) {
  const activeAccountIds = new Set(db.users.map((user) => user.accountId));
  return db.accounts
    .map((account) => ({
      id: account.id,
      username: account.nameKey,
      displayName: account.displayName,
      role: account.role,
      muted: Boolean(account.muted),
      silenced: Boolean(account.silenced),
      active: activeAccountIds.has(account.id),
      createdAt: account.createdAt,
      lastLoginAt: account.lastLoginAt,
      lastPasswordResetAt: account.lastPasswordResetAt
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

async function authenticateAccount(db, { name, accessCode, adminCode }) {
  const normalizedAdminCode = cleanCode(adminCode);
  const normalizedAccessCode = cleanCode(accessCode);
  const adminLogin = normalizedAdminCode === ADMIN_CODE;
  const credential = normalizedAccessCode || (adminLogin ? normalizedAdminCode : "");

  if (!credential) {
    throw Object.assign(new Error("Enter a password to save or unlock this profile."), { status: 400 });
  }

  const key = accountKey(name);
  const existing = db.accounts.find((account) => account.nameKey === key);
  if (existing) {
    if (!verifyCredential(credential, existing.credentialHash)) {
      throw Object.assign(new Error("Password does not match this profile."), { status: 401 });
    }
    if (existing.silenced && !adminLogin) {
      throw Object.assign(new Error("This account is silenced by admin."), { status: 403 });
    }

    existing.displayName = name;
    existing.role = adminLogin || existing.role === "admin" ? "admin" : "member";
    existing.lastLoginAt = nowIso();
    return existing;
  }

  const account = {
    id: crypto.randomUUID(),
    nameKey: key,
    displayName: name,
    role: adminLogin ? "admin" : "member",
    muted: false,
    silenced: false,
    credentialHash: hashCredential(credential),
    createdAt: nowIso(),
    lastLoginAt: nowIso(),
    lastPasswordResetAt: null
  };
  db.accounts.push(account);
  return account;
}

async function serveStatic(req, res) {
  const requestedPath = req.url === "/" ? "/index.html" : new URL(req.url, `http://${req.headers.host}`).pathname;
  const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(publicDir, safePath);

  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const body = await readFile(filePath);
    res.writeHead(200, { "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const db = await loadDb();

    if (req.method === "GET" && url.pathname === "/api/state") {
      getSessionId(req, res);
      pruneUsers(db);
      await saveDb(db);
      sendJson(res, 200, snapshot(db));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/join") {
      const sid = getSessionId(req, res);
      const body = await readJson(req);
      const name = cleanName(body.name);

      if (!name) {
        sendJson(res, 400, { error: "Name is required." });
        return;
      }

      let account;
      try {
        account = await authenticateAccount(db, {
          name,
          accessCode: body.accessCode,
          adminCode: body.adminCode
        });
      } catch (error) {
        sendJson(res, error.status || 400, { error: error.message });
        return;
      }

      const existing = db.users.find((user) => user.id === sid);
      if (!existing && activeUsers(db).length >= MAX_USERS) {
        sendJson(res, 409, { error: "The lounge is full. Try again when someone leaves.", ...snapshot(db) });
        return;
      }

      const nextUser = {
        id: sid,
        accountId: account.id,
        name,
        role: account.role,
        muted: Boolean(account.muted),
        silenced: Boolean(account.silenced),
        joinedAt: existing?.joinedAt || Date.now(),
        lastSeen: Date.now()
      };
      db.users = db.users.filter((user) => user.id !== sid);
      db.users.push(nextUser);

      if (!existing) {
        addSystemMessage(db, `${name} joined.`);
      }

      await saveDb(db);
      sendJson(res, 200, { ...snapshot(db), currentUserId: sid, currentRole: account.role });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/accounts") {
      const sid = getSessionId(req, res);
      if (!isAdmin(db, sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      sendJson(res, 200, { accounts: listAccounts(db) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/remove-user") {
      const sid = getSessionId(req, res);
      if (!isAdmin(db, sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const user = db.users.find((entry) => entry.id === String(body.userId || ""));
      if (!user) {
        sendJson(res, 404, { error: "User is no longer online." });
        return;
      }

      db.users = db.users.filter((entry) => entry.id !== user.id);
      addSystemMessage(db, `${user.name} was removed by admin.`);
      await saveDb(db);
      sendJson(res, 200, snapshot(db));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/update-account") {
      const sid = getSessionId(req, res);
      if (!isAdmin(db, sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const account = db.accounts.find((entry) => entry.id === String(body.accountId || ""));
      if (!account) {
        sendJson(res, 404, { error: "Account was not found." });
        return;
      }

      const currentAccountId = db.users.find((user) => user.id === sid)?.accountId;
      if (account.id === currentAccountId && body.silenced === true) {
        sendJson(res, 400, { error: "Admin cannot silence the active admin account." });
        return;
      }

      if (typeof body.muted === "boolean") {
        account.muted = body.muted;
      }
      if (typeof body.silenced === "boolean") {
        account.silenced = body.silenced;
      }

      for (const user of db.users) {
        if (user.accountId === account.id) {
          user.muted = Boolean(account.muted);
          user.silenced = Boolean(account.silenced);
        }
      }

      if (account.silenced) {
        db.users = db.users.filter((user) => user.accountId !== account.id || user.accountId === currentAccountId);
      }

      await saveDb(db);
      sendJson(res, 200, { ...snapshot(db), accounts: listAccounts(db) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/reset-password") {
      const sid = getSessionId(req, res);
      if (!isAdmin(db, sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const account = db.accounts.find((entry) => entry.id === String(body.accountId || ""));
      const nextPassword = cleanCode(body.password);
      if (!account) {
        sendJson(res, 404, { error: "Account was not found." });
        return;
      }
      if (!nextPassword) {
        sendJson(res, 400, { error: "Enter a temporary password." });
        return;
      }

      account.credentialHash = hashCredential(nextPassword);
      account.lastPasswordResetAt = nowIso();
      delete account.password;

      await saveDb(db);
      sendJson(res, 200, { ...snapshot(db), accounts: listAccounts(db) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/remove-account") {
      const sid = getSessionId(req, res);
      if (!isAdmin(db, sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const accountId = String(body.accountId || "");
      const currentAccountId = db.users.find((user) => user.id === sid)?.accountId;
      if (accountId === currentAccountId) {
        sendJson(res, 400, { error: "Admin cannot remove the active admin account." });
        return;
      }

      const account = db.accounts.find((entry) => entry.id === accountId);
      if (!account) {
        sendJson(res, 404, { error: "Account was not found." });
        return;
      }

      db.accounts = db.accounts.filter((entry) => entry.id !== accountId);
      db.users = db.users.filter((user) => user.accountId !== accountId);
      addSystemMessage(db, `${account.displayName}'s account was removed by admin.`);
      await saveDb(db);
      sendJson(res, 200, { ...snapshot(db), accounts: listAccounts(db) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/heartbeat") {
      const sid = getSessionId(req, res);
      const user = db.users.find((entry) => entry.id === sid);
      if (user) {
        user.lastSeen = Date.now();
      }
      await saveDb(db);
      sendJson(res, 200, snapshot(db));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/message") {
      const sid = getSessionId(req, res);
      const user = db.users.find((entry) => entry.id === sid);
      if (!user) {
        sendJson(res, 401, { error: "Join the lounge before sending messages." });
        return;
      }
      if (user.silenced) {
        sendJson(res, 403, { error: "This account is silenced by admin." });
        return;
      }
      if (user.muted) {
        sendJson(res, 403, { error: "This account is muted by admin." });
        return;
      }

      const body = await readJson(req);
      const text = cleanMessage(body.text);
      let media = null;
      try {
        media = cleanMediaAttachment(body.media);
      } catch (error) {
        sendJson(res, error.status || 400, { error: error.message });
        return;
      }

      if (!text && !media) {
        sendJson(res, 400, { error: "Message or image is required." });
        return;
      }

      user.lastSeen = Date.now();
      db.messages.push({
        id: crypto.randomUUID(),
        type: "chat",
        userId: user.id,
        userName: user.name,
        text,
        media,
        createdAt: nowIso()
      });
      db.messages.splice(0, Math.max(0, db.messages.length - MESSAGE_LIMIT));
      await saveDb(db);
      sendJson(res, 201, db.messages.at(-1));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/leave") {
      const sid = getSessionId(req, res);
      const user = db.users.find((entry) => entry.id === sid);
      if (user) {
        db.users = db.users.filter((entry) => entry.id !== sid);
        addSystemMessage(db, `${user.name} left.`);
      }
      await saveDb(db);
      sendJson(res, 200, snapshot(db));
      return;
    }

    if (req.method === "GET") {
      await serveStatic(req, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed." });
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: error.message || "Unexpected server error." });
  }
});

await ensureSchema();

server.listen(PORT, () => {
  console.log(`Lounge chat running at http://localhost:${PORT}`);
});
