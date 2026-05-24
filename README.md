# SY-PH3R Lounge Chat

Private six-person chat app with profile login, confidential credentials, admin account controls, theme selection, animated background, and notification sounds.

## Architecture

- `public/` contains the static browser client.
- `server.js` runs the local Node server.
- `api/[...path].js` provides the Vercel serverless API.
- Neon Postgres stores app state in the `app_state` table as JSONB.
- Profile passwords are stored as salted scrypt hashes only; admins can reset passwords but cannot view them.
- The browser polls `GET /api/state` for presence and message updates.

## Environment

Set one Neon connection string:

```powershell
DATABASE_URL="postgresql://user:password@host/db?sslmode=require"
```

Optional:

```powershell
ADMIN_CODE="082368"
DB_KEY="lounge"
```

Local `.env` files are loaded with `dotenv` and ignored by Git.

## Run Locally

```powershell
npm install
npm run dev
```

Open `http://localhost:3000`.

## Build

```powershell
npm run build
```

This app serves static browser files directly, so the build step validates the server, Vercel API handler, and browser script syntax.

## Deploy On Vercel

Set `DATABASE_URL` or `POSTGRES_URL` in the Vercel project environment. The Neon table is created automatically on first API/server request.
