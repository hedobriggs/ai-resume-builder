import { t } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";
import { TailorPage } from "@/features/tailor/tailor-page";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/tailor")({
	head: () => ({ meta: [{ title: getPageTitle(t`Tailor to a job`) }] }),
	component: TailorPage,
});
