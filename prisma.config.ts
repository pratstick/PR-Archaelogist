import "dotenv/config";
import { defineConfig } from "prisma/config";

// The Prisma CLI (migrate, validate, studio) uses DIRECT_URL when present.
// Supabase's pooled connection (DATABASE_URL, pgbouncer) cannot run migrations.
// At runtime the app connects through the pg driver adapter with DATABASE_URL (see src/lib/db/client.ts).
// A placeholder lets `prisma validate` / `prisma generate` run without a database.
const url =
  process.env.DIRECT_URL ??
  process.env.DATABASE_URL ??
  "postgresql://placeholder:placeholder@localhost:5432/placeholder";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url },
});
