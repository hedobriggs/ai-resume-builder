import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@reactive-resume/db/client";
import { aiRequest, resume, user } from "@reactive-resume/db/schema";
import { env } from "@reactive-resume/env/server";

export const tailorAllowanceSchema = z.object({
	/** Runs allowed per day; null when there is no limit. */
	limit: z.number().int().nullable(),
	used: z.number().int(),
	/** When the count starts again: the next midnight in the user's time zone. */
	resetsAt: z.date(),
});

/** The user's current calendar day, in their own time zone, as UTC instants. */
async function today(userId: string, reader: DbOrTx, now: Date) {
	const [owner] = await reader.select({ timezone: user.timezone }).from(user).where(eq(user.id, userId));
	if (!owner) throw new ORPCError("NOT_FOUND");
	const timezone = owner.timezone || "UTC";
	const bounds = await reader.execute<{ start: string | Date; end: string | Date }>(sql`select
		date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${timezone}) at time zone ${timezone} as start,
		(date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${timezone}) + interval '1 day') at time zone ${timezone} as end`);
	const row = bounds.rows[0];
	if (!row) throw new Error("TAILOR_DAY_UNAVAILABLE");
	return { start: new Date(row.start), end: new Date(row.end) };
}

/**
 * How many tailorings the user has finished today. Only a run that saved its tailored copy counts, so a model that
 * timed out or failed doesn't use up the day's allowance. A copy in Trash or Archive still counts.
 */
export async function readTailorAllowance(
	userId: string,
	reader: DbOrTx = db,
	now = new Date(),
	limit = env.AI_TAILOR_DAILY_LIMIT,
): Promise<z.infer<typeof tailorAllowanceSchema>> {
	const day = await today(userId, reader, now);
	const [row] = await reader
		.select({ used: sql<number>`count(distinct ${aiRequest.operationId})::int` })
		.from(aiRequest)
		.where(
			and(
				eq(aiRequest.userId, userId),
				eq(aiRequest.action, "tailor-resume"),
				gte(aiRequest.createdAt, day.start),
				lt(aiRequest.createdAt, day.end),
				sql`exists (select 1 from ${resume} where ${resume.userId} = ${userId} and ${aiRequest.operationId} = any(${resume.aiOperationIds}))`,
			),
		);
	return { limit: limit > 0 ? limit : null, used: row?.used ?? 0, resetsAt: day.end };
}

/** Refuses a new run once today's allowance is used up. */
export async function assertTailorAllowed(userId: string, reader: DbOrTx = db, now = new Date()) {
	if (env.AI_TAILOR_DAILY_LIMIT <= 0) return;
	const allowance = await readTailorAllowance(userId, reader, now);
	if (allowance.limit !== null && allowance.used >= allowance.limit)
		throw new ORPCError("TOO_MANY_REQUESTS", {
			message:
				allowance.limit === 1
					? "You've used today's tailoring. You can tailor another resume tomorrow."
					: `You've used all ${allowance.limit} of today's tailorings. You can tailor more tomorrow.`,
			data: { resetsAt: allowance.resetsAt.toISOString() },
		});
}
