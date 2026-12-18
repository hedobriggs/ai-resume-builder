import { describe, expect, it } from "vite-plus/test";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import {
	applyTailoring,
	checkRewrite,
	htmlToLines,
	linesToHtml,
	scoreResumeAgainstJob,
	tailorPassages,
} from "./tailor";

const JOB = `Senior Gameplay Engineer

Requirements
- 5+ years building gameplay systems in Unreal Engine 5 and C++
- Combat systems, enemy AI and behavior trees
- Performance optimization on consoles
- Experience with Kubernetes and Terraform is a plus
`;

const experienceId = sampleResumeData.sections.experience.items[0]?.id ?? "";

describe("htmlToLines / linesToHtml", () => {
	it("reads paragraphs and list items as lines and decodes entities", () => {
		expect(htmlToLines("<ul><li><p>Built A &amp; B</p></li><li><p>Ran C</p></li></ul><p></p>")).toEqual([
			"Built A & B",
			"Ran C",
		]);
	});

	it("round-trips lines through escaped HTML", () => {
		expect(htmlToLines(linesToHtml(["<script> & co"], true))).toEqual(["<script> & co"]);
	});
});

describe("scoreResumeAgainstJob", () => {
	it("is deterministic and lists missing terms", () => {
		const first = scoreResumeAgainstJob(sampleResumeData, JOB);
		expect(scoreResumeAgainstJob(sampleResumeData, JOB)).toEqual(first);
		expect(first.score).toBeGreaterThan(0);
		expect(first.score).toBeLessThanOrEqual(100);
		expect(first.missing).toContain("kubernetes");
		expect(first.matched.length).toBeGreaterThan(0);
	});
});

describe("tailorPassages", () => {
	it("offers the summary and visible descriptions", () => {
		const ids = tailorPassages(sampleResumeData).map((passage) => passage.id);
		expect(ids).toContain("summary");
		expect(ids).toContain(`experience:${experienceId}`);
	});
});

describe("checkRewrite", () => {
	const passage = { id: "x", where: "x", list: true, lines: ["Cut build time by 40% for 12 engineers using Jenkins"] };
	const terms = ["kubernetes", "terraform", "jenkins"];

	it("accepts a reworded line that states nothing new", () => {
		expect(checkRewrite(passage, ["Reduced build time by 40% for 12 engineers with Jenkins"], terms)).toBeNull();
	});

	it("rejects a new number", () => {
		expect(checkRewrite(passage, ["Cut build time by 60% for 12 engineers using Jenkins"], terms)).toEqual({
			reason: "new-number",
			detail: "60%",
		});
	});

	it("rejects a posting keyword the passage never mentioned", () => {
		expect(
			checkRewrite(passage, ["Cut build time by 40% for 12 engineers using Jenkins and terraform"], terms),
		).toEqual({ reason: "new-keyword", detail: "terraform" });
	});

	it("rejects a new name", () => {
		expect(checkRewrite(passage, ["Cut build time by 40% for 12 engineers at Google using Jenkins"], terms)).toEqual({
			reason: "new-name",
			detail: "Google",
		});
	});

	it("rejects empty and padded rewrites", () => {
		expect(checkRewrite(passage, ["  "], terms)).toEqual({ reason: "empty" });
		expect(checkRewrite(passage, ["word ".repeat(200)], terms)).toEqual({ reason: "too-long" });
	});
});

describe("applyTailoring", () => {
	it("applies honest rewrites, keeps the original where a rewrite invents, and never changes the input", () => {
		const before = structuredClone(sampleResumeData);
		const summary = tailorPassages(sampleResumeData).find((passage) => passage.id === "summary");
		const result = applyTailoring(
			sampleResumeData,
			[
				{ id: "summary", lines: summary?.lines ?? [] },
				{
					id: `experience:${experienceId}`,
					lines: ["Ran Kubernetes clusters for 2 million players"],
				},
				{ id: "projects:missing", lines: ["Anything"] },
			],
			JOB,
		);

		expect(sampleResumeData).toEqual(before);
		expect(result.rejected.map((entry) => entry.reason).sort()).toEqual(["new-number", "unknown-passage"]);
		expect(result.data.sections.experience.items[0]?.description).toBe(
			sampleResumeData.sections.experience.items[0]?.description,
		);
	});

	it("rewrites a passage and keeps its list format", () => {
		const passage = tailorPassages(sampleResumeData).find((entry) => entry.id === `experience:${experienceId}`);
		const lines = [...(passage?.lines ?? [])].reverse();
		const result = applyTailoring(sampleResumeData, [{ id: `experience:${experienceId}`, lines }], JOB);
		expect(result.applied).toEqual([`experience:${experienceId}`]);
		const html = result.data.sections.experience.items[0]?.description ?? "";
		expect(html.startsWith("<ul>")).toBe(true);
		expect(htmlToLines(html)).toEqual(lines);
	});

	it("puts the skills the posting asks for first without adding any", () => {
		const result = applyTailoring(sampleResumeData, [], JOB);
		const names = result.data.sections.skills.items.map((item) => item.name);
		expect(names.toSorted()).toEqual(sampleResumeData.sections.skills.items.map((item) => item.name).toSorted());
		expect(names[0]).toBe("Unreal Engine");
	});
});
