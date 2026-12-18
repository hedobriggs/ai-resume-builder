import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { truncateCascade } from "../../test-database";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined, limit: 1 }));

vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return {
		env: new Proxy(actual.env, {
			get: (target, key) => (key === "AI_TAILOR_DAILY_LIMIT" ? fixture.limit : Reflect.get(target, key)),
		}),
	};
});

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

// Real PostgreSQL in a schema of its own: the day boundary is computed in the user's time zone by the database.
describe.skipIf(!databaseUrl)("daily tailoring allowance", () => {
	let limit: typeof import("./tailor-limit");
	let admin: Pool;
	let pool: Pool;
	const schemaName = `tailor_limit_${randomUUID().replaceAll("-", "")}`;
	const db = () => {
		if (!fixture.db) throw new Error("Test database is not initialized.");
		return fixture.db;
	};

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({ connectionString: databaseUrl, max: 4, options: `-c search_path=${schemaName}` });
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (!existsSync(file)) continue;
			await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		limit = await import("./tailor-limit");
	}, 30_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	beforeEach(async () => {
		fixture.limit = 1;
		await truncateCascade(pool, ["user"]);
		await db().insert(tables.user).values({
			id: "ana",
			name: "Ana",
			email: "ana@example.test",
			username: "ana",
			displayUsername: "ana",
			timezone: "Africa/Lagos",
		});
	});

	const tailoring = async (operationId: string, createdAt: Date, saved: boolean, action = "tailor-resume") => {
		await db()
			.insert(tables.aiRequest)
			.values({
				userId: "ana",
				operationId,
				action: action as "tailor-resume",
				providerId: "server",
				label: "Server AI",
				provider: "ollama",
				model: "llama3.2:3b",
				createdAt,
			});
		if (saved)
			await db()
				.insert(tables.resume)
				.values({
					name: `Copy ${operationId}`,
					slug: `copy-${operationId}`,
					userId: "ana",
					aiOperationIds: [operationId],
				});
	};

	// 10:00 in Lagos (UTC+1); the local day runs from 23:00 UTC the day before to 23:00 UTC.
	const now = new Date("2026-12-18T09:00:00Z");

	it("counts only saved tailorings from the user's own calendar day", async () => {
		await tailoring("done-today", new Date("2026-12-18T08:00:00Z"), true);
		await tailoring("timed-out", new Date("2026-12-18T08:30:00Z"), false);
		await tailoring("yesterday", new Date("2026-12-17T22:30:00Z"), true);
		await tailoring("other-action", new Date("2026-12-18T08:45:00Z"), true, "improve");

		const allowance = await limit.readTailorAllowance("ana", undefined, now);
		expect(allowance).toEqual({ limit: 1, used: 1, resetsAt: new Date("2026-12-18T23:00:00Z") });
		await expect(limit.assertTailorAllowed("ana", undefined, now)).rejects.toMatchObject({
			code: "TOO_MANY_REQUESTS",
			data: { resetsAt: "2026-12-18T23:00:00.000Z" },
		});
	});

	it("allows a run while the day has room, and always when there is no limit", async () => {
		await expect(limit.assertTailorAllowed("ana", undefined, now)).resolves.toBeUndefined();
		await tailoring("done-today", new Date("2026-12-18T08:00:00Z"), true);
		fixture.limit = 0;
		await expect(limit.assertTailorAllowed("ana", undefined, now)).resolves.toBeUndefined();
		expect((await limit.readTailorAllowance("ana", undefined, now)).limit).toBeNull();
	});
});
