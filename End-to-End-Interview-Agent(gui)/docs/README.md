# Institute AI Interview & Placement Portal (v7 — Gemini AI + PostgreSQL + VS Code Ready)

## 1. Unified `.env` Configuration

Open `.env` in the root folder and set your values:

```dotenv
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL_NAME=gemini-2.5-flash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/institute_ai_interview
GOOGLE_CLIENT_ID=
ADMIN_EMAIL=admin@institute.edu.in
ADMIN_INITIAL_PASSWORD=Admin@2026
MAX_STORAGE_MB=1024
PORT=3000
```

## 2. Database Setup (PostgreSQL) & Starting the Server

1. Create the database in your local PostgreSQL instance (if not already created):
   ```bash
   psql -U postgres -c "CREATE DATABASE institute_ai_interview;"
   ```
   *(When `python3 server.py` starts, it automatically runs `schema.sql` to create all tables! If PostgreSQL is offline, it automatically falls back to a local SQLite database file so the app never crashes.)*

2. Install dependencies and start the server:
   ```bash
   pip install -r requirements.txt
   python3 server.py
   ```
3. Open `http://localhost:3000` in Chrome or Edge.
