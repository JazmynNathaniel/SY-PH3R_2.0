import crypto from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 3000);
const MAX_USERS = 6;
const ADMIN_CODE = process.env.ADMIN_CODE || "admin";
const USER_TTL_MS = 45_000;
const MESSAGE_LIMIT = 100;

const users = new Map();
const messages = [];
const clients = new Set();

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
      joinedAt: new Date(user.joinedAt).toISOString()
    })),
    messages
  };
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
      const role = body.adminCode && String(body.adminCode) === ADMIN_CODE ? "admin" : "member";

      if (!name) {
        sendJson(res, 400, { error: "Name is required." });
        return;
      }

      const existing = users.get(sid);
      if (!existing && activeUsers().length >= MAX_USERS) {
        sendJson(res, 409, { error: "The lounge is full. Try again when someone leaves.", ...snapshot() });
        return;
      }

      users.set(sid, {
        id: sid,
        name,
        role,
        joinedAt: existing?.joinedAt || Date.now(),
        lastSeen: Date.now()
      });

      if (!existing) {
        addSystemMessage(`${name} joined.`);
      }

      broadcast("presence", snapshot());
      sendJson(res, 200, { ...snapshot(), currentUserId: sid, currentRole: role });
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

server.listen(PORT, () => {
  console.log(`Lounge chat running at http://localhost:${PORT}`);
});
