# Lounge Chat

A small chat application designed for a private room with a hard maximum of 5 active users.

## Architecture

- `server.js` is the backend and static file server.
- `public/index.html`, `public/styles.css`, and `public/app.js` are the browser client.
- The browser receives live updates with Server-Sent Events from `GET /api/events`.
- Messages are sent with `POST /api/message`.
- Users join with `POST /api/join`, leave with `POST /api/leave`, and stay active with `POST /api/heartbeat`.
- State is intentionally in memory for this first scaffold: active users, recent messages, and connected event streams.

## 5-user limit

The cap is enforced server-side in `POST /api/join`.

- Returning sessions can rejoin without consuming another slot.
- New sessions are rejected with `409 Conflict` once 5 active users are present.
- A user is considered inactive after 45 seconds without heartbeat and is removed from the active list.

## Run

```powershell
node server.js
```

Open `http://localhost:3000`.

## Next architecture step

If this needs persistence later, keep the public API stable and replace the in-memory maps with a small database-backed room/session store. For a 5-user lounge, SQLite is enough unless deployment requires a managed database.
