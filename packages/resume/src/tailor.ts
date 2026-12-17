import type { JdMatchReport } from "./ats-pdf/types";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { escapeHtml } from "@reactive-resume/utils/string";
import { matchJobDescription, termsMentioned } from "./ats-pdf/jd/match";
import { buildMarkdown } from "./markdown";

/**
 * Tailoring a resume to one job posting, without inventing anything.
 *
 * The model only proposes rewrites of text the person already wrote. Everything here is deterministic: the
 * keyword score, which passages may be rewritten, the check that throws out a rewrite stating something its
 * source did not, and the skills order. Nothing in this module keeps the posting.
 */

/** A passage the model may rewrite: one summary or one description, as plain lines. */
export type TailorPassage = {
	/** `summary`, or `<section>:<itemId>`, or `experience:<itemId>:role:<roleId>`. */
	id: string;
	/** Where it is, for the prompt: "Experience · Acme Ltd · Site Reliability Engineer". */
	where: string;
	lines: string[];
	/** The stored HTML used a list, so the rewrite goes back as one. */
	list: boolean;
};

export type TailorRewrite = { id: string; lines: string[] };

export type RejectedRewrite = {
	id: string;
	where: string;
	/** Why it was thrown out; the original text was kept. */
	reason: "unknown-passage" | "new-number" | "new-keyword" | "new-name" | "too-long" | "empty";
	/** The number, keyword or name the rewrite added, when there is one. */
	detail?: string;
};

export type JobMatch = {
	/** 0–100: the weighted share of the posting's key terms the resume mentions. */
	score: number;
	matched: string[];
	missing: string[];
	totalTerms: number;
};

/** The posting is capped like every other pasted posting in the app. */
export const MAX_JOB_DESCRIPTION_CHARS = 20_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** Stored rich text as plain lines: one per paragraph or list item. */
export function htmlToLines(html: string): string[] {
	return html
		.replace(/<\s*br\s*\/?>/gi, "\n")
		.replace(/<\/\s*(p|li|h[1-6]|div)\s*>/gi, "\n")
		.replace(/<[^<>]*>/g, "")
		.replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (entity, name: string) => {
			const lower = name.toLowerCase();
			if (lower in ENTITIES) return ENTITIES[lower] ?? entity;
			if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
			if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
			return entity;
		})
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter(Boolean);
}

export function linesToHtml(lines: readonly string[], list: boolean): string {
	if (list) return `<ul>${lines.map((line) => `<li><p>${escapeHtml(line)}</p></li>`).join("")}</ul>`;
	return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

const isList = (html: string) => /<li[\s>]/i.test(html);

/** Every passage the model may touch, in reading order. Hidden items and empty text are left alone. */
export function tailorPassages(data: ResumeData): TailorPassage[] {
	const passages: TailorPassage[] = [];
	const push = (id: string, where: string, html: string) => {
		const lines = htmlToLines(html);
		if (lines.length > 0) passages.push({ id, where, lines, list: isList(html) });
	};

	if (!data.summary.hidden) push("summary", "Summary", data.summary.content);

	if (!data.sections.experience.hidden) {
		for (const item of data.sections.experience.items) {
			if (item.hidden) continue;
			const at = [item.company, item.position].filter(Boolean).join(" · ");
			push(`experience:${item.id}`, `Experience · ${at}`, item.description);
			for (const role of item.roles)
				push(
					`experience:${item.id}:role:${role.id}`,
					`Experience · ${item.company} · ${role.position}`,
					role.description,
				);
		}
	}

	if (!data.sections.projects.hidden) {
		for (const item of data.sections.projects.items) {
			if (item.hidden) continue;
			push(`projects:${item.id}`, `Projects · ${item.name}`, item.description);
		}
	}

	return passages;
}

/** Plain text of the whole resume, as an ATS reads it. */
export function resumeText(data: ResumeData): string {
	return buildMarkdown(data);
}

function toJobMatch(report: JdMatchReport): JobMatch {
	return {
		score: Math.round(report.weightedCoverage * 100),
		matched: [...report.matchedTerms],
		missing: [...report.missingTerms],
		totalTerms: report.totalTerms,
	};
}

/** How well the resume covers the posting's key terms. Deterministic: the same inputs always give the same score. */
export function scoreResumeAgainstJob(data: ResumeData, jobDescription: string): JobMatch {
	return toJobMatch(matchJobDescription({ jobDescription, resumeText: resumeText(data) }));
}

/** The posting's key terms, most important first. */
export function jobTerms(jobDescription: string, data: ResumeData): string[] {
	return matchJobDescription({ jobDescription, resumeText: resumeText(data) }).terms.map((term) => term.term);
}

const NUMBER = /\d[\d,.]*(?:\s?(?:%|k|m|bn|x))?/gi;

function numbersIn(text: string): string[] {
	return [...text.matchAll(NUMBER)].map((match) => match[0].replace(/[,.]$/, "").replace(/[\s,]/g, "").toLowerCase());
}

/** Capitalised words that are not the first word of a sentence: the names of employers, products and tools. */
function namesIn(text: string): string[] {
	const names: string[] = [];
	for (const sentence of text.split(/(?<=[.!?:;])\s+|\n/)) {
		const words = sentence.split(/\s+/).filter(Boolean);
		for (const [index, raw] of words.entries()) {
			const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#.]+$/gu, "").replace(/\.$/, "");
			if (index === 0 || word.length < 2) continue;
			if (/^\p{Lu}/u.test(word) || /\p{Ll}\p{Lu}/u.test(word)) names.push(word);
		}
	}
	return names;
}

const lowerWords = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}+#.%]+/gu, " ")} `;

/**
 * Checks one rewrite against its source and throws it out when it says anything new.
 *
 * - A number (a metric, a team size, a year) must already be in the passage.
 * - A key term from the posting must already be in the passage. A skill listed elsewhere in the resume still doesn't
 *   count: saying it was used in this job would be a claim the person never made.
 * - A name (capitalised word mid-sentence) must already be in the passage.
 * - A rewrite may not grow past twice the source, so it can't pad itself with new claims.
 */
export function checkRewrite(
	source: TailorPassage,
	rewrite: readonly string[],
	terms: readonly string[],
): Omit<RejectedRewrite, "id" | "where"> | null {
	const lines = rewrite.map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
	if (lines.length === 0) return { reason: "empty" };

	const before = source.lines.join("\n");
	const after = lines.join("\n");
	if (after.length > before.length * 2 + 200) return { reason: "too-long" };

	const knownNumbers = new Set(numbersIn(before));
	const newNumber = numbersIn(after).find((number) => !knownNumbers.has(number));
	if (newNumber) return { reason: "new-number", detail: newNumber };

	const had = new Set(termsMentioned(before, terms));
	const newTerm = termsMentioned(after, terms).find((term) => !had.has(term));
	if (newTerm) return { reason: "new-keyword", detail: newTerm };

	const sourceWords = lowerWords(before);
	const newName = namesIn(after).find((name) => !sourceWords.includes(` ${name.toLowerCase()} `));
	if (newName) return { reason: "new-name", detail: newName };

	return null;
}

/** Skills whose name or keywords the posting asks for go first; the rest keep their order. Nothing is added. */
export function orderSkillsForJob(data: ResumeData, terms: readonly string[]) {
	const items = data.sections.skills.items;
	const relevant = (item: (typeof items)[number]) =>
		termsMentioned([item.name, ...item.keywords].join("\n"), terms).length > 0;
	return [...items.filter(relevant), ...items.filter((item) => !relevant(item))];
}

export type TailorResult = {
	data: ResumeData;
	applied: string[];
	rejected: RejectedRewrite[];
	skillsReordered: boolean;
};

/**
 * Applies the rewrites that pass {@link checkRewrite} to a copy of the resume, and puts the relevant skills first.
 * Rewrites of passages that don't exist are dropped; the original text stays wherever a rewrite is thrown out.
 */
export function applyTailoring(
	data: ResumeData,
	rewrites: readonly TailorRewrite[],
	jobDescription: string,
): TailorResult {
	const next = structuredClone(data);
	const terms = jobTerms(jobDescription, data);
	const passages = new Map(tailorPassages(data).map((passage) => [passage.id, passage]));
	const applied: string[] = [];
	const rejected: RejectedRewrite[] = [];
	const seen = new Set<string>();

	for (const rewrite of rewrites) {
		if (seen.has(rewrite.id)) continue;
		seen.add(rewrite.id);
		const passage = passages.get(rewrite.id);
		if (!passage) {
			rejected.push({ id: rewrite.id, where: rewrite.id, reason: "unknown-passage" });
			continue;
		}
		const problem = checkRewrite(passage, rewrite.lines, terms);
		if (problem) {
			rejected.push({ id: passage.id, where: passage.where, ...problem });
			continue;
		}
		const lines = rewrite.lines.map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
		if (lines.join("\n") === passage.lines.join("\n")) continue;
		writePassage(next, passage, linesToHtml(lines, passage.list));
		applied.push(passage.id);
	}

	const ordered = orderSkillsForJob(next, terms);
	const skillsReordered = ordered.some((item, index) => item.id !== next.sections.skills.items[index]?.id);
	next.sections.skills.items = ordered;

	return { data: next, applied, rejected, skillsReordered };
}

function writePassage(data: ResumeData, passage: TailorPassage, html: string) {
	const [section, itemId, , roleId] = passage.id.split(":");
	if (section === "summary") {
		data.summary.content = html;
		return;
	}
	if (section === "experience") {
		const item = data.sections.experience.items.find((entry) => entry.id === itemId);
		if (!item) return;
		if (roleId) {
			const role = item.roles.find((entry) => entry.id === roleId);
			if (role) role.description = html;
		} else item.description = html;
		return;
	}
	if (section === "projects") {
		const item = data.sections.projects.items.find((entry) => entry.id === itemId);
		if (item) item.description = html;
	}
}
