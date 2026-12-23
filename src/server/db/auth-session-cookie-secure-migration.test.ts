/**
 * Migration 0023: a session row that exists before the upgrade reads `cookie_secure = false` afterwards,
 * which is what retires it once on a server that issues Secure cookies. Built the way an upgrading install
 * is: a database migrated through 0022, a row inserted, then the full set applied.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./__test_db.js";
import { describePostgresOnly, describeSqliteOnly } from "../test-utils/backend.js";
import {
	MIGRATIONS_DIR,
	drizzleBornThrough,
	truncatedFolder,
} from "../test-utils/ledger-fixtures.js";

const PG_MIGRATIONS_DIR = resolve(import.meta.dir, "../../../drizzle/postgres");
/** Entries 0000 through 0022. */
const THROUGH_0022 = 23;

const TMP = mkdtempSync(join(tmpdir(), "ap-cookie-secure-mig-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describeSqliteOnly("SQLite, through the Drizzle migrator", () => {
	test("a pre-0023 auth_sessions row reads cookie_secure = 0 after 0023 is applied", async () => {
		const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");
		const { drizzle } = await import("drizzle-orm/bun-sqlite");
		const db = drizzleBornThrough(THROUGH_0022, join(TMP, "upgrade.db"));
		const before = db
			.prepare("SELECT name FROM pragma_table_info('auth_sessions')")
			.all() as Array<{ name: string }>;
		expect(before.map((c) => c.name)).not.toContain("cookie_secure");

		db.prepare(
			"INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ('old-session', 'u1', '2999-01-01 00:00:00')",
		).run();

		migrate(drizzle(db), { migrationsFolder: MIGRATIONS_DIR });

		const row = db
			.prepare("SELECT cookie_secure AS cs FROM auth_sessions WHERE token_hash = 'old-session'")
			.get() as { cs: number } | null;
		expect(row?.cs).toBe(0);
		db.close();
	});
});

describePostgresOnly("Postgres, through the Drizzle migrator", () => {
	test("a pre-0023 auth_sessions row reads cookie_secure = false after 0023 is applied", async () => {
		const { default: postgres } = await import("postgres");
		const { drizzle } = await import("drizzle-orm/postgres-js");
		const { migrate } = await import("drizzle-orm/postgres-js/migrator");

		const url = new URL(process.env.DATABASE_URL as string);
		const scratchDb = `ap_cookie_secure_${process.pid}_${Date.now()}`;
		const admin = postgres(url.toString(), { max: 1, idle_timeout: 5 });
		await admin.unsafe(`CREATE DATABASE ${scratchDb}`);
		url.pathname = `/${scratchDb}`;
		const sql = postgres(url.toString(), { max: 1, idle_timeout: 5, onnotice: () => {} });
		try {
			await migrate(drizzle(sql), {
				migrationsFolder: truncatedFolder(THROUGH_0022, PG_MIGRATIONS_DIR),
			});
			const before = await sql`
				SELECT column_name FROM information_schema.columns
				WHERE table_name = 'auth_sessions' AND column_name = 'cookie_secure'`;
			expect(before).toHaveLength(0);

			await sql`INSERT INTO auth_sessions (token_hash, user_id, expires_at)
				VALUES ('old-session', 'u1', '2999-01-01 00:00:00')`;

			await migrate(drizzle(sql), { migrationsFolder: PG_MIGRATIONS_DIR });

			const rows =
				await sql`SELECT cookie_secure FROM auth_sessions WHERE token_hash = 'old-session'`;
			expect(rows).toHaveLength(1);
			expect(rows[0]?.cookie_secure).toBe(false);
		} finally {
			await sql.end({ timeout: 5 });
			await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`);
			await admin.end({ timeout: 5 });
		}
	});
});
