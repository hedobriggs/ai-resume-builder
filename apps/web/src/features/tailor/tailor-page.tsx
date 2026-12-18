import type { ExportFormat } from "@/features/resume/export/use-resume-export";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { MAX_JOB_DESCRIPTION_CHARS } from "@reactive-resume/resume/tailor";
import { Alert, AlertDescription, AlertTitle } from "@reactive-resume/ui/components/alert";
import { Badge } from "@reactive-resume/ui/components/badge";
import { Button } from "@reactive-resume/ui/components/button";
import { NativeSelect } from "@reactive-resume/ui/components/native-select";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { toast } from "@reactive-resume/ui/components/toast";
import { downloadWithAnchor } from "@reactive-resume/utils/file";
import { Page, PageBody, RootHeader } from "@/components/calm/page";
import { createExportFile, getExportFileName } from "@/features/resume/export/use-resume-export";
import { getReadableErrorMessage } from "@/libs/error-message";
import { orpc, streamClient } from "@/libs/orpc/client";

type TailorEvent =
	Awaited<ReturnType<typeof streamClient.ai.tailorToJob>> extends AsyncIterable<infer Event> ? Event : never;
type TailorResult = Extract<TailorEvent, { type: "result" }>["result"];
type TailorStep = Extract<TailorEvent, { type: "progress" }>["step"];

const MIN_JOB_DESCRIPTION_CHARS = 40;

/**
 * Paste a job description, get a copy of a resume tailored to it, with its ATS match score before and after and the
 * keywords still missing, then download it as PDF or Word. The job description lives in this page's state only.
 */
export function TailorPage() {
	const { t, i18n } = useLingui();
	const queryClient = useQueryClient();
	const resumes = useQuery(orpc.resume.list.queryOptions());
	const allowance = useQuery(orpc.ai.tailorAllowance.queryOptions());
	const [resumeId, setResumeId] = useState("");
	const [jobDescription, setJobDescription] = useState("");
	const [result, setResult] = useState<TailorResult | null>(null);
	const [exporting, setExporting] = useState<ExportFormat | null>(null);
	const resumeFieldId = useId();
	const jobFieldId = useId();

	const selectedId = resumeId || resumes.data?.[0]?.id || "";
	const [step, setStep] = useState<TailorStep | null>(null);
	const tailor = useMutation({
		mutationFn: async (input: { resumeId: string; jobDescription: string }) => {
			const stream = await streamClient.ai.tailorToJob(input);
			for await (const event of stream) {
				if (event.type === "progress") setStep(event.step);
				else return event.result;
			}
			throw new Error(t`The server stopped before the tailored resume was ready. Try again.`);
		},
		onSuccess: (data) => {
			setResult(data);
			void queryClient.invalidateQueries({ queryKey: orpc.resume.list.key() });
			void queryClient.invalidateQueries({ queryKey: orpc.ai.tailorAllowance.key() });
			void queryClient.invalidateQueries({ queryKey: orpc.documents.key() });
		},
		onSettled: () => setStep(null),
	});
	const stepLabel: Record<TailorStep, string> = {
		scoring: t`Scoring your resume against the job…`,
		rewriting: t`Rewording your resume. On the free server this can take a few minutes…`,
		saving: t`Saving the tailored copy…`,
	};

	const limit = allowance.data?.limit ?? null;
	const left = limit === null ? null : Math.max(0, limit - (allowance.data?.used ?? 0));
	const resetsAt = allowance.data
		? new Intl.DateTimeFormat(i18n.locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(
				allowance.data.resetsAt,
			)
		: "";
	const canRun =
		left !== 0 && !!selectedId && jobDescription.trim().length >= MIN_JOB_DESCRIPTION_CHARS && !tailor.isPending;

	const download = async (format: ExportFormat) => {
		if (!result) return;
		setExporting(format);
		try {
			const resume = await queryClient.fetchQuery(orpc.resume.getById.queryOptions({ input: { id: result.resumeId } }));
			const blob = await createExportFile(resume, format);
			downloadWithAnchor(blob, `${getExportFileName(resume)}.${format}`);
		} catch (error) {
			toast.add({
				type: "error",
				description: getReadableErrorMessage(error, t`Couldn't create the file. Try again.`),
			});
		}
		setExporting(null);
	};

	return (
		<Page>
			<RootHeader
				title={t`Tailor to a job`}
				subtitle={t`Paste a job description to get a tailored copy of your resume and its ATS match score.`}
			/>
			<PageBody className="flex max-w-3xl flex-col gap-6">
				<form
					className="flex flex-col gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!canRun) return;
						setResult(null);
						tailor.mutate({ resumeId: selectedId, jobDescription });
					}}
				>
					<div className="flex flex-col gap-1.5">
						<label htmlFor={resumeFieldId} className="text-sm font-medium">
							<Trans>Resume</Trans>
						</label>
						<NativeSelect
							id={resumeFieldId}
							value={selectedId}
							disabled={!resumes.data?.length}
							onChange={(event) => setResumeId(event.target.value)}
						>
							{resumes.data?.length ? (
								resumes.data.map((resume) => (
									<option key={resume.id} value={resume.id}>
										{resume.name}
									</option>
								))
							) : (
								<option value="">{resumes.isPending ? t`Loading…` : t`Create or import a resume first`}</option>
							)}
						</NativeSelect>
					</div>

					<div className="flex flex-col gap-1.5">
						<label htmlFor={jobFieldId} className="text-sm font-medium">
							<Trans>Job description</Trans>
						</label>
						<Textarea
							id={jobFieldId}
							value={jobDescription}
							rows={12}
							maxLength={MAX_JOB_DESCRIPTION_CHARS}
							placeholder={t`Paste the whole job post here`}
							onChange={(event) => setJobDescription(event.target.value)}
						/>
						<span className="text-xs text-ink-3">
							<Trans>Used only for this request. It isn't saved.</Trans>
						</span>
					</div>

					<div>
						<Button type="submit" disabled={!canRun} aria-busy={tailor.isPending}>
							{tailor.isPending ? t`Tailoring…` : t`Tailor my resume`}
						</Button>
						{left !== null && (
							<p className="pt-2 text-xs text-ink-3">
								{left === 0
									? t`You've used today's tailoring. You can tailor again after ${resetsAt}.`
									: t`Tailorings left today: ${left} of ${limit}`}
							</p>
						)}
					</div>
				</form>

				{tailor.isPending && step && (
					<p className="text-sm text-ink-3" aria-live="polite">
						{stepLabel[step]}
					</p>
				)}

				{tailor.isError && (
					<Alert variant="error">
						<AlertTitle>
							<Trans>Couldn't tailor the resume</Trans>
						</AlertTitle>
						<AlertDescription>{getReadableErrorMessage(tailor.error, t`Try again.`)}</AlertDescription>
					</Alert>
				)}

				{result && (
					<TailorResultView result={result} exporting={exporting} onDownload={(format) => void download(format)} />
				)}
			</PageBody>
		</Page>
	);
}

function TailorResultView({
	result,
	exporting,
	onDownload,
}: {
	result: TailorResult;
	exporting: ExportFormat | null;
	onDownload: (format: ExportFormat) => void;
}) {
	const { t } = useLingui();
	const matched = result.after.matched.length;
	const total = result.after.totalTerms;
	const thrownOut = result.rejected.length;
	const model = result.model;
	return (
		<section className="flex flex-col gap-5 rounded-lg border border-line p-5" aria-live="polite">
			<div className="flex flex-wrap items-end gap-6">
				<Score label={t`Before`} value={result.before.score} />
				<Score label={t`After`} value={result.after.score} emphasis />
				<p className="text-sm text-ink-3">
					<Trans>
						{matched} of {total} key terms from the job are in your resume.
					</Trans>
				</p>
			</div>

			<div className="flex flex-wrap gap-2">
				<Button
					variant="primary"
					disabled={exporting !== null}
					aria-busy={exporting === "pdf"}
					onClick={() => onDownload("pdf")}
				>
					<Trans>Download PDF</Trans>
				</Button>
				<Button
					variant="secondary"
					disabled={exporting !== null}
					aria-busy={exporting === "docx"}
					onClick={() => onDownload("docx")}
				>
					<Trans>Download Word</Trans>
				</Button>
				<Button
					variant="ghost"
					nativeButton={false}
					render={<Link to="/builder/$resumeId" params={{ resumeId: result.resumeId }} />}
				>
					<Trans>Open in builder</Trans>
				</Button>
			</div>

			{result.after.missing.length > 0 && (
				<div className="flex flex-col gap-2">
					<h2 className="font-medium">
						<Trans>Missing keywords</Trans>
					</h2>
					<p className="text-sm text-ink-3">
						<Trans>
							The job asks for these and your resume doesn't mention them. Add one in the builder only if you really
							have that experience.
						</Trans>
					</p>
					<div className="flex flex-wrap gap-1.5">
						{result.after.missing.map((term) => (
							<Badge key={term} variant="outline">
								{term}
							</Badge>
						))}
					</div>
				</div>
			)}

			<div className="flex flex-col gap-1 text-sm">
				<h2 className="font-medium">
					<Trans>What changed</Trans>
				</h2>
				{result.changed.length === 0 && !result.skillsReordered ? (
					<p className="text-ink-3">
						<Trans>Nothing needed rewording. The copy matches your original.</Trans>
					</p>
				) : (
					<ul className="list-disc ps-5">
						{result.changed.map((change) => (
							<li key={change.id}>{t`Reworded: ${change.where}`}</li>
						))}
						{result.skillsReordered && (
							<li>
								<Trans>Skills the job asks for now come first</Trans>
							</li>
						)}
					</ul>
				)}
				{result.rejected.length > 0 && (
					<p className="pt-1 text-ink-3">
						<Trans>
							{thrownOut} AI suggestions were thrown out because they added something that isn't in your resume, so your
							original text was kept there.
						</Trans>
					</p>
				)}
				<p className="pt-1 text-xs text-ink-3">
					<Trans>Saved as a new resume; your original is unchanged. Model: {model}</Trans>
				</p>
			</div>
		</section>
	);
}

function Score({ label, value, emphasis = false }: { label: string; value: number; emphasis?: boolean }) {
	return (
		<div className="flex flex-col">
			<span className="text-xs text-ink-3 uppercase">{label}</span>
			<span className={emphasis ? "text-4xl font-semibold" : "text-2xl text-ink-2"}>{value}%</span>
		</div>
	);
}
