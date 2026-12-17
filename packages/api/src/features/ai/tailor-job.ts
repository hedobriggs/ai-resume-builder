import type { getModel } from "./service";
import type { AiTask } from "@reactive-resume/ai/task-models";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { APICallError, RetryError } from "ai";
import { z } from "zod";
import { tailorSystemPrompt, tailorUserPromptTemplate } from "@reactive-resume/ai/prompts";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import {
	applyTailoring,
	MAX_JOB_DESCRIPTION_CHARS,
	resumeText,
	scoreResumeAgainstJob,
	tailorPassages,
} from "@reactive-resume/resume/tailor";
import { inertMarkers } from "./data-block";
import { generateJson } from "./generate-json";

export const tailorToJobInputSchema = z.object({
	aiProviderId: z.string().optional(),
	resumeId: z.string().min(1),
	/** Used for this request only: never stored, logged or sent anywhere but the AI provider. */
	jobDescription: z.string().trim().min(40).max(MAX_JOB_DESCRIPTION_CHARS),
});

const jobMatchSchema = z.object({
	score: z.number().int().min(0).max(100),
	matched: z.array(z.string()),
	missing: z.array(z.string()),
	totalTerms: z.number().int().min(0),
});

export const tailorToJobOutputSchema = z.object({
	/** The new resume holding the tailored copy; the original is never changed. */
	resumeId: z.string(),
	before: jobMatchSchema,
	after: jobMatchSchema,
	changed: z.array(z.object({ id: z.string(), where: z.string() })),
	rejected: z.array(
		z.object({
			where: z.string(),
			reason: z.enum(["unknown-passage", "new-number", "new-keyword", "new-name", "too-long", "empty"]),
			detail: z.string().optional(),
		}),
	),
	skillsReordered: z.boolean(),
	model: z.string(),
});

export type TailorToJobOutput = z.infer<typeof tailorToJobOutputSchema>;

/**
 * Streamed, so a slow CPU model can't trip a proxy's response timeout (Cloudflare closes a request that sends nothing
 * for 100 seconds): progress events go out at once and the stream's keep-alive comments follow while the model works.
 */
export const tailorToJobEventSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("progress"), step: z.enum(["scoring", "rewriting", "saving"]) }),
	z.object({ type: z.literal("result"), result: tailorToJobOutputSchema }),
]);

/** Tolerant of small models: a malformed entry costs that entry, never the whole answer. */
const modelOutputSchema = z.object({
	rewrites: z
		.array(
			z
				.object({
					id: z.string(),
					lines: z.array(z.coerce.string()).catch([]),
				})
				.nullable()
				.catch(null),
		)
		.catch([])
		.transform((rewrites) => rewrites.filter((rewrite) => rewrite !== null).slice(0, 40)),
});

/** Keeps the prompt inside what a small local model reads well. */
const MAX_RESUME_PROMPT_CHARS = 12_000;

export function buildTailorPrompt(data: ResumeData, jobDescription: string) {
	const match = scoreResumeAgainstJob(data, jobDescription);
	const missing = new Set(match.missing);
	const terms = [...match.matched, ...match.missing]
		.map((term) => `- ${term}${missing.has(term) ? " (missing)" : ""}`)
		.join("\n");
	const passages = tailorPassages(data).map(({ id, where, lines }) => ({ id, where, lines }));
	const values: Record<string, string> = {
		POSTING: `<<<POSTING_START>>>\n${inertMarkers(jobDescription)}\n<<<POSTING_END>>>`,
		TERMS: terms || "None found",
		PASSAGES: `<<<PASSAGES_START>>>\n${inertMarkers(JSON.stringify(passages, null, 1))}\n<<<PASSAGES_END>>>`,
		RESUME: `<<<RESUME_START>>>\n${inertMarkers(resumeText(data).slice(0, MAX_RESUME_PROMPT_CHARS))}\n<<<RESUME_END>>>`,
	};
	return {
		before: match,
		prompt: tailorUserPromptTemplate.replace(
			/\{\{([A-Z_]+)\}\}/g,
			(placeholder, name: string) => values[name] ?? placeholder,
		),
	};
}

type ProviderForTailor = {
	provider: Parameters<typeof getModel>[0]["provider"];
	model: string;
	fastModel?: string | null;
	capableModel?: string | null;
	apiKey: string;
	baseURL?: string | null;
};

const isProviderFailure = (error: unknown) =>
	APICallError.isInstance(error) ||
	RetryError.isInstance(error) ||
	(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));

/**
 * Asks the capable model for rewrites. On a CPU-only server the larger model can time out or run out of memory, so a
 * provider failure on it is retried once on the fast model when that is a different one. A cancelled request is not.
 */
export async function proposeRewrites(input: {
	provider: ProviderForTailor;
	modelFor: (task: AiTask, model: string) => Parameters<typeof generateJson>[0];
	prompt: string;
	signal?: AbortSignal | undefined;
}) {
	const capable = aiModelForTask(input.provider, "capable");
	const fast = aiModelForTask(input.provider, "fast");
	const ask = (task: AiTask, model: string) =>
		generateJson(
			input.modelFor(task, model),
			{ system: tailorSystemPrompt, prompt: input.prompt },
			modelOutputSchema,
			input.signal,
			0,
		).then((output) => ({ output, task, model }));

	try {
		return await ask("capable", capable);
	} catch (error) {
		if (fast === capable || input.signal?.aborted || !isProviderFailure(error)) throw error;
		return ask("fast", fast);
	}
}

/** The deterministic half: applies what passes the fact check, and scores the result against the same posting. */
export function finishTailoring(data: ResumeData, jobDescription: string, rewrites: { id: string; lines: string[] }[]) {
	const result = applyTailoring(data, rewrites, jobDescription);
	const where = new Map(tailorPassages(data).map((passage) => [passage.id, passage.where]));
	return {
		data: result.data,
		after: scoreResumeAgainstJob(result.data, jobDescription),
		changed: result.applied.map((id) => ({ id, where: where.get(id) ?? id })),
		rejected: result.rejected.map(({ where: at, reason, detail }) => ({
			where: at,
			reason,
			...(detail ? { detail } : {}),
		})),
		skillsReordered: result.skillsReordered,
	};
}
