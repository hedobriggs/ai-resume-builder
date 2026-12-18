import { ORPCError } from "@orpc/client";
import { eventIterator } from "@orpc/server";
import { AISDKError } from "ai";
import { flattenError, ZodError, z } from "zod";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import { aiOperationIdsSchema, aiWeeklyUsageSchema, aiUsageSummarySchema } from "@reactive-resume/schema/ai-usage";
import { resumeDataSchema } from "@reactive-resume/schema/resume/data";
import { protectedProcedure } from "../../context";
import { aiRequestRateLimit } from "../../middleware/rate-limit";
import { aiProvidersService } from "../ai-providers/service";
import { applicationService, assertApplicationVersion } from "../applications/service";
import { assertDocumentVersion } from "../documents/ownership";
import { resumeService } from "../resume/service";
import { atsReviewInputSchema, atsReviewOutputSchema, reviewResumeText } from "./ats-review";
import { improveInputSchema, improveLine, improveOutputSchema } from "./improve";
import { reportAiContent } from "./reports";
import { aiService, fileInputSchema, getModel } from "./service";
import {
	buildTailorPrompt,
	finishTailoring,
	proposeRewrites,
	tailorToJobEventSchema,
	tailorToJobInputSchema,
} from "./tailor-job";
import { assertTailorAllowed, readTailorAllowance, tailorAllowanceSchema } from "./tailor-limit";
import { createAiUsage, readAiUsage, readWeeklyAiUsage } from "./usage";
import { beginWritingReview, readWritingReview, saveWritingReview } from "./writing-review";

/**
 * Every AI procedure fails the same ways: no ENCRYPTION_SECRET, a bad base URL, the provider erroring (its cause kept
 * for upstream error reporters), or the model returning a shape that can't be used, named per procedure.
 */
function rethrowAiError(error: unknown, invalidStructure: string): never {
	if (error instanceof Error && error.message === "AI_CREDENTIAL_ENCRYPTION_UNAVAILABLE")
		throw new ORPCError("PRECONDITION_FAILED", {
			message: "AI providers aren't available on this server. Ask the server administrator to set ENCRYPTION_SECRET.",
		});
	if (error instanceof Error && error.message === "INVALID_AI_BASE_URL")
		throw new ORPCError("BAD_REQUEST", {
			message: "That provider setup isn't valid. Check the base URL and try again.",
		});
	if (error instanceof AISDKError)
		throw new ORPCError("BAD_GATEWAY", {
			message: "Couldn't reach the AI provider. Check its settings and try again.",
			cause: error,
		});
	if (error instanceof ZodError)
		throw new ORPCError("BAD_REQUEST", { message: invalidStructure, cause: flattenError(error) });
	throw error;
}

const aiErrors = {
	BAD_GATEWAY: {
		message: "The AI provider returned an error or couldn't be reached. Try again, or check its settings.",
		status: 502,
	},
	BAD_REQUEST: {
		message: "The AI response wasn't in the expected format. Try again, or choose another model.",
		status: 400,
	},
} as const;

async function getRunnableProvider(userId: string, aiProviderId?: string) {
	const provider = aiProviderId
		? await aiProvidersService.getRunnableById({ id: aiProviderId, userId })
		: await aiProvidersService.getDefaultRunnable({ userId });

	if (!provider)
		throw new ORPCError("BAD_REQUEST", {
			message: "Test and turn on an AI provider in Settings → AI & developer first.",
		});

	return provider;
}

export const aiRouter = {
	usage: protectedProcedure
		.route({
			method: "GET",
			path: "/ai/usage",
			tags: ["AI"],
			operationId: "getWeeklyAiUsage",
			summary: "Get this week's AI provider request attempts",
		})
		.input(z.object({ includeWebSearch: z.boolean().optional() }).default({}))
		.output(aiWeeklyUsageSchema)
		.handler(({ context, input }) => readWeeklyAiUsage(context.user.id, undefined, input.includeWebSearch)),
	reportContent: reportAiContent,
	capabilities: protectedProcedure
		.route({
			method: "GET",
			path: "/ai/capabilities",
			tags: ["AI"],
			operationId: "getAiCapabilities",
			summary: "Get supported AI consent and web-search capabilities",
		})
		.input(z.object({}).default({}))
		.output(z.object({ recipientApproval: z.literal(1), explicitNoAi: z.literal(true), nativeWebSearch: z.literal(1) }))
		.handler(() => ({ recipientApproval: 1 as const, explicitNoAi: true as const, nativeWebSearch: 1 as const })),
	writingReview: protectedProcedure
		.route({
			method: "GET",
			path: "/ai/writing-review/{resumeId}",
			tags: ["AI"],
			operationId: "getWritingReview",
			summary: "Get the saved writing review for a resume",
		})
		.input(z.object({ resumeId: z.string() }))
		.output(
			z
				.object({
					inputText: z.string(),
					passages: z.array(z.object({ id: z.string(), where: z.string(), text: z.string() })),
					review: atsReviewOutputSchema,
					reviewedAt: z.date(),
					aiOperationIds: aiOperationIdsSchema.optional(),
					aiUsage: aiUsageSummarySchema.nullable().optional(),
				})
				.nullable(),
		)
		.handler(({ context, input }) => readWritingReview(context.user.id, input.resumeId)),
	parsePdf: protectedProcedure
		.route({
			method: "POST",
			path: "/ai/parse-pdf",
			tags: ["AI"],
			operationId: "parseResumePdf",
			summary: "Parse a PDF file into resume data",
			description:
				"Extracts structured resume data from a PDF file with one of the user's saved AI providers: the one named by `aiProviderId`, or their default. Send the file as a base64-encoded string. Returns a complete ResumeData object and saves nothing.",
			successDescription: "The PDF was successfully parsed into structured resume data.",
		})
		.input(
			z.object({
				aiProviderId: z.string().optional(),
				file: fileInputSchema,
				includeProvenance: z.boolean().optional(),
			}),
		)
		.use(aiRequestRateLimit)
		.errors(aiErrors)
		.output(resumeDataSchema.extend({ aiOperationIds: aiOperationIdsSchema.optional() }))
		.handler(async ({ context, input, signal }) => {
			try {
				const provider = await getRunnableProvider(context.user.id, input.aiProviderId);
				await aiProvidersService.authorize({ userId: context.user.id, id: provider.id });
				signal?.throwIfAborted();
				const usage = createAiUsage(context.user.id, "import-pdf", provider);
				const data = await aiService.parsePdf({
					usage,
					provider: provider.provider,
					model: aiModelForTask(provider, "fast"),
					apiKey: provider.apiKey,
					baseURL: provider.baseURL ?? "",
					file: input.file,
					signal,
				});
				return input.includeProvenance ? { ...data, aiOperationIds: [usage.operationId] } : data;
			} catch (error) {
				rethrowAiError(error, "The AI returned resume data in the wrong format. Try again, or choose another model.");
			}
		}),

	parseDocx: protectedProcedure
		.route({
			method: "POST",
			path: "/ai/parse-docx",
			tags: ["AI"],
			operationId: "parseResumeDocx",
			summary: "Parse a DOCX file into resume data",
			description:
				"Extracts structured resume data from a DOCX or DOC file with one of the user's saved AI providers: the one named by `aiProviderId`, or their default. Send the file as a base64-encoded string with the document's media type. Returns a complete ResumeData object and saves nothing.",
			successDescription: "The DOCX was successfully parsed into structured resume data.",
		})
		.input(
			z.object({
				aiProviderId: z.string().optional(),
				file: fileInputSchema,
				includeProvenance: z.boolean().optional(),
				mediaType: z.enum([
					"application/msword",
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				]),
			}),
		)
		.use(aiRequestRateLimit)
		.errors(aiErrors)
		.output(resumeDataSchema.extend({ aiOperationIds: aiOperationIdsSchema.optional() }))
		.handler(async ({ context, input, signal }) => {
			try {
				const provider = await getRunnableProvider(context.user.id, input.aiProviderId);
				await aiProvidersService.authorize({ userId: context.user.id, id: provider.id });
				signal?.throwIfAborted();
				const usage = createAiUsage(context.user.id, "import-docx", provider);
				const data = await aiService.parseDocx({
					usage,
					provider: provider.provider,
					model: aiModelForTask(provider, "fast"),
					apiKey: provider.apiKey,
					baseURL: provider.baseURL ?? "",
					mediaType: input.mediaType,
					file: input.file,
					signal,
				});
				return input.includeProvenance ? { ...data, aiOperationIds: [usage.operationId] } : data;
			} catch (error) {
				rethrowAiError(error, "The AI returned resume data in the wrong format. Try again, or choose another model.");
			}
		}),

	atsReview: protectedProcedure
		.route({
			method: "POST",
			path: "/ai/ats-review",
			tags: ["AI"],
			operationId: "atsReview",
			summary: "Review extracted resume text",
			description:
				"Reviews the plain text extracted from a resume PDF and returns qualitative feedback: a summary, rewrite suggestions, strengths, and — when a job description is supplied — how the candidate's experience lines up with the role. Deliberately returns no score: the deterministic ATS report owns the only number in this feature. Requires authentication and AI credentials.",
			successDescription: "Qualitative review returned successfully.",
		})
		.input(atsReviewInputSchema)
		.use(aiRequestRateLimit)
		.output(atsReviewOutputSchema)
		.errors(aiErrors)
		.handler(async ({ context, input, signal }) => {
			try {
				const requestedAt = new Date();
				const resume = input.resumeId ? await beginWritingReview(context.user.id, input.resumeId) : null;
				const provider = await getRunnableProvider(context.user.id, input.aiProviderId);
				await aiProvidersService.authorize({ userId: context.user.id, id: provider.id }, async (tx) => {
					if (resume) await assertDocumentVersion(tx, context.user.id, { kind: "resume", ...resume });
				});
				signal?.throwIfAborted();

				const usage = createAiUsage(context.user.id, "writing-review", provider, async (tx) => {
					if (resume) await assertDocumentVersion(tx, context.user.id, { kind: "resume", ...resume });
				});
				const review = await reviewResumeText({
					usage,
					...input,
					signal,
					provider: provider.provider,
					model: provider.model,
					apiKey: provider.apiKey,
					baseURL: provider.baseURL ?? "",
				});
				if (input.resumeId && resume)
					await saveWritingReview({
						requestGeneration: resume.generation,
						aiOperationId: usage.operationId,
						resumeId: input.resumeId,
						userId: context.user.id,
						inputText: input.extractedText,
						passages: input.passages,
						review,
						requestedAt,
						reviewedAt: new Date(),
					});
				return review;
			} catch (error) {
				rethrowAiError(error, "The AI returned the review in the wrong format. Try again, or choose another model.");
			}
		}),

	improve: protectedProcedure
		.route({
			method: "POST",
			path: "/ai/improve",
			tags: ["AI"],
			operationId: "improveLine",
			summary: "Suggest a rewrite of one line",
			description:
				"Suggests a rewrite of one line of a resume or cover letter: a stronger verb, an added result, a shorter version, or the user's own request. Returns the new line, a short reason, and whether it states anything the input didn't, so the user can check it. Writes nothing. Requires authentication and AI credentials.",
			successDescription: "The suggested line.",
		})
		.input(improveInputSchema.extend({ includeProvenance: z.boolean().optional() }))
		.use(aiRequestRateLimit)
		.output(
			improveOutputSchema.extend({
				aiOperationIds: aiOperationIdsSchema.optional(),
				aiUsage: aiUsageSummarySchema.nullable().optional(),
			}),
		)
		.errors(aiErrors)
		.handler(async ({ context, input, signal }) => {
			try {
				const provider = await getRunnableProvider(context.user.id, input.aiProviderId);
				await aiProvidersService.authorize({ userId: context.user.id, id: provider.id });
				// The posting comes from the user's own application, never from the client.
				const application =
					input.action === "posting" && input.applicationId
						? await applicationService.getById({ id: input.applicationId, userId: context.user.id })
						: null;
				const posting = application?.jobDescription?.slice(0, 12_000);
				signal?.throwIfAborted();

				const usage = createAiUsage(context.user.id, "improve", provider, async (tx) => {
					if (application) await assertApplicationVersion(tx, context.user.id, application);
				});
				const result = await improveLine({
					usage,
					...input,
					posting,
					signal,
					provider: provider.provider,
					model: aiModelForTask(provider, "fast"),
					apiKey: provider.apiKey,
					baseURL: provider.baseURL ?? "",
				});
				return input.includeProvenance
					? {
							...result,
							aiOperationIds: [usage.operationId],
							aiUsage: await readAiUsage(context.user.id, [usage.operationId]),
						}
					: result;
			} catch (error) {
				rethrowAiError(error, "The AI returned suggestions in the wrong format. Try again, or choose another model.");
			}
		}),
	tailorAllowance: protectedProcedure
		.route({
			method: "GET",
			path: "/ai/tailor-to-job/allowance",
			tags: ["AI"],
			operationId: "getTailorAllowance",
			summary: "Get today's tailoring allowance",
			description:
				"How many resumes the user has tailored to a job today, the server's daily limit (null when there is none), and when the count starts again (the next midnight in the user's time zone). Requires authentication.",
			successDescription: "Today's tailoring allowance.",
		})
		.input(z.object({}).default({}))
		.output(tailorAllowanceSchema)
		.handler(({ context }) => readTailorAllowance(context.user.id)),

	tailorToJob: protectedProcedure
		.route({
			method: "POST",
			path: "/ai/tailor-to-job",
			tags: ["AI"],
			operationId: "tailorResumeToJob",
			summary: "Tailor a resume to a pasted job description",
			description:
				"Scores a resume against a pasted job description (deterministic keyword coverage: a 0-100 match score, matched and missing terms), asks the AI to reword the resume's own summary and descriptions for the job, throws out any rewrite that adds a number, name or job keyword its source didn't have, puts the relevant skills first, and saves the result as a new resume. The original resume is not changed, and the job description is not stored. The server may limit how many tailorings each user finishes per day (see getTailorAllowance); past it the request fails with 429. Streams progress events, then a result with the new resume ID and the score before and after. Requires authentication and AI credentials.",
			successDescription: "The tailored copy was created.",
		})
		.input(tailorToJobInputSchema)
		.use(aiRequestRateLimit)
		.output(eventIterator(tailorToJobEventSchema))
		.errors(aiErrors)
		.handler(async function* ({ context, input, signal }) {
			try {
				yield { type: "progress", step: "scoring" } as const;
				await assertTailorAllowed(context.user.id);
				const resume = await resumeService.getById({ id: input.resumeId, userId: context.user.id });
				const provider = await getRunnableProvider(context.user.id, input.aiProviderId);
				await aiProvidersService.authorize({ userId: context.user.id, id: provider.id });
				signal?.throwIfAborted();

				const { before, prompt } = buildTailorPrompt(resume.data, input.jobDescription);
				yield { type: "progress", step: "rewriting" } as const;
				const usages = new Map<string, ReturnType<typeof createAiUsage>>();
				const { output, task, model } = await proposeRewrites({
					provider: { ...provider, baseURL: provider.baseURL ?? "" },
					prompt,
					signal,
					modelFor: (attempt, name) => {
						// Checked again under the account lock right before the request goes out.
						const usage = createAiUsage(context.user.id, "tailor-resume", provider, (tx) =>
							assertTailorAllowed(context.user.id, tx),
						);
						usages.set(attempt, usage);
						return getModel({
							usage,
							provider: provider.provider,
							model: name,
							apiKey: provider.apiKey,
							baseURL: provider.baseURL ?? "",
						});
					},
				});

				yield { type: "progress", step: "saving" } as const;
				const tailored = finishTailoring(resume.data, input.jobDescription, output.rewrites);
				const operationId = usages.get(task)?.operationId;
				const resumeId = await resumeService.create({
					userId: context.user.id,
					name: `${resume.name} (tailored)`.slice(0, 120),
					tags: resume.tags,
					data: tailored.data,
					...(operationId ? { aiOperationIds: [operationId] } : {}),
				});

				yield {
					type: "result",
					result: {
						resumeId,
						before,
						after: tailored.after,
						changed: tailored.changed,
						rejected: tailored.rejected,
						skillsReordered: tailored.skillsReordered,
						model,
					},
				} as const;
			} catch (error) {
				rethrowAiError(
					error,
					"The AI returned the tailored resume in the wrong format. Try again, or choose another model.",
				);
			}
		}),
};
