import crypto from "node:crypto";
import "dotenv/config";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const dataDir = process.env.DATA_DIR || path.join(__dirname, "data");
const dbPath = path.join(dataDir, "db.json");

const PORT = Number(process.env.PORT || 3000);
const MAX_USERS = 6;
const ADMIN_CODE = process.env.ADMIN_CODE || "082368";
const USER_TTL_MS = 45_000;
const MESSAGE_LIMIT = 100;

const users = new Map();
const messages = [];
const clients = new Set();
let db = { accounts: [] };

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

function activeUsers() {
  const cutoff = Date.now() - USER_TTL_MS;
  for (const [sid, user] of users) {
    if (user.lastSeen < cutoff) {
      users.delete(sid);
      broadcast("presence", snapshot());
    }
  }

  return [...users.values()].sort((a, b) => a.joinedAt - b.joinedAt);
}

function snapshot() {
  const active = activeUsers();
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
    messages
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function loadDb() {
  await mkdir(dataDir, { recursive: true });
  try {
    db = JSON.parse(await readFile(dbPath, "utf8"));
    if (!Array.isArray(db.accounts)) {
      db.accounts = [];
    }
    for (const account of db.accounts) {
      account.muted = Boolean(account.muted);
      account.silenced = Boolean(account.silenced);
      account.password = String(account.password || "");
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    await saveDb();
  }
}

async function saveDb() {
  await mkdir(dataDir, { recursive: true });
  await writeFile(dbPath, `${JSON.stringify(db, null, 2)}\n`);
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

function broadcast(type, payload) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    res.write(frame);
  }
}

function addSystemMessage(text) {
  const message = {
    id: crypto.randomUUID(),
    type: "system",
    text,
    createdAt: nowIso()
  };
  messages.push(message);
  messages.splice(0, Math.max(0, messages.length - MESSAGE_LIMIT));
  broadcast("message", message);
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

function isAdmin(sid) {
  return users.get(sid)?.role === "admin";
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

function listAccounts() {
  const activeAccountIds = new Set([...users.values()].map((user) => user.accountId));
  return db.accounts
    .map((account) => ({
      id: account.id,
      username: account.nameKey,
      displayName: account.displayName,
      password: account.password || "",
      role: account.role,
      muted: Boolean(account.muted),
      silenced: Boolean(account.silenced),
      active: activeAccountIds.has(account.id),
      createdAt: account.createdAt,
      lastLoginAt: account.lastLoginAt
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

async function authenticateAccount({ name, accessCode, adminCode }) {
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
    existing.password = credential;
    existing.role = adminLogin || existing.role === "admin" ? "admin" : "member";
    existing.lastLoginAt = nowIso();
    await saveDb();
    return existing;
  }

  const account = {
    id: crypto.randomUUID(),
    nameKey: key,
    displayName: name,
    password: credential,
    role: adminLogin ? "admin" : "member",
    muted: false,
    silenced: false,
    credentialHash: hashCredential(credential),
    createdAt: nowIso(),
    lastLoginAt: nowIso()
  };
  db.accounts.push(account);
  await saveDb();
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

    if (req.method === "GET" && url.pathname === "/api/state") {
      getSessionId(req, res);
      sendJson(res, 200, snapshot());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      getSessionId(req, res);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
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
        account = await authenticateAccount({
          name,
          accessCode: body.accessCode,
          adminCode: body.adminCode
        });
      } catch (error) {
        sendJson(res, error.status || 400, { error: error.message });
        return;
      }

      const existing = users.get(sid);
      if (!existing && activeUsers().length >= MAX_USERS) {
        sendJson(res, 409, { error: "The lounge is full. Try again when someone leaves.", ...snapshot() });
        return;
      }

      users.set(sid, {
        id: sid,
        accountId: account.id,
        name,
        role: account.role,
        muted: Boolean(account.muted),
        silenced: Boolean(account.silenced),
        joinedAt: existing?.joinedAt || Date.now(),
        lastSeen: Date.now()
      });

      if (!existing) {
        addSystemMessage(`${name} joined.`);
      }

      broadcast("presence", snapshot());
      sendJson(res, 200, { ...snapshot(), currentUserId: sid, currentRole: account.role });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/accounts") {
      const sid = getSessionId(req, res);
      if (!isAdmin(sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      sendJson(res, 200, { accounts: listAccounts() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/remove-user") {
      const sid = getSessionId(req, res);
      if (!isAdmin(sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const user = users.get(String(body.userId || ""));
      if (!user) {
        sendJson(res, 404, { error: "User is no longer online." });
        return;
      }

      users.delete(user.id);
      addSystemMessage(`${user.name} was removed by admin.`);
      broadcast("presence", snapshot());
      sendJson(res, 200, snapshot());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/update-account") {
      const sid = getSessionId(req, res);
      if (!isAdmin(sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const accountId = String(body.accountId || "");
      const account = db.accounts.find((entry) => entry.id === accountId);
      if (!account) {
        sendJson(res, 404, { error: "Account was not found." });
        return;
      }

      const currentAccountId = users.get(sid)?.accountId;
      if (accountId === currentAccountId && body.silenced === true) {
        sendJson(res, 400, { error: "Admin cannot silence the active admin account." });
        return;
      }

      if (typeof body.muted === "boolean") {
        account.muted = body.muted;
      }
      if (typeof body.silenced === "boolean") {
        account.silenced = body.silenced;
      }

      for (const user of users.values()) {
        if (user.accountId === account.id) {
          user.muted = Boolean(account.muted);
          user.silenced = Boolean(account.silenced);
        }
      }

      if (account.silenced) {
        for (const [userSid, user] of users) {
          if (user.accountId === account.id && user.accountId !== currentAccountId) {
            users.delete(userSid);
          }
        }
      }

      await saveDb();
      broadcast("presence", snapshot());
      sendJson(res, 200, { ...snapshot(), accounts: listAccounts() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/remove-account") {
      const sid = getSessionId(req, res);
      if (!isAdmin(sid)) {
        sendJson(res, 403, { error: "Admin access is required." });
        return;
      }

      const body = await readJson(req);
      const accountId = String(body.accountId || "");
      const currentAccountId = users.get(sid)?.accountId;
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
      for (const [userSid, user] of users) {
        if (user.accountId === accountId) {
          users.delete(userSid);
        }
      }
      await saveDb();
      addSystemMessage(`${account.displayName}'s account was removed by admin.`);
      broadcast("presence", snapshot());
      sendJson(res, 200, { ...snapshot(), accounts: listAccounts() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/heartbeat") {
      const sid = getSessionId(req, res);
      const user = users.get(sid);
      if (user) {
        user.lastSeen = Date.now();
      }
      sendJson(res, 200, snapshot());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/message") {
      const sid = getSessionId(req, res);
      const user = users.get(sid);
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
      if (!text) {
        sendJson(res, 400, { error: "Message cannot be empty." });
        return;
      }

      user.lastSeen = Date.now();
      const message = {
        id: crypto.randomUUID(),
        type: "chat",
        userId: user.id,
        userName: user.name,
        text,
        createdAt: nowIso()
      };
      messages.push(message);
      messages.splice(0, Math.max(0, messages.length - MESSAGE_LIMIT));
      broadcast("message", message);
      sendJson(res, 201, message);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/leave") {
      const sid = getSessionId(req, res);
      const user = users.get(sid);
      if (user) {
        users.delete(sid);
        addSystemMessage(`${user.name} left.`);
        broadcast("presence", snapshot());
      }
      sendJson(res, 200, snapshot());
      return;
    }

    if (req.method === "GET") {
      await serveStatic(req, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed." });
  } catch (error) {
    sendJson(res, 500, { error: "Unexpected server error." });
  }
});

setInterval(() => {
  const before = users.size;
  activeUsers();
  if (users.size !== before) {
    broadcast("presence", snapshot());
  }
}, 10_000).unref();

await loadDb();

server.listen(PORT, () => {
  console.log(`Lounge chat running at http://localhost:${PORT}`);
});
