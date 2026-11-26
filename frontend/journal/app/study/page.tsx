import StudyLibrary from "@/components/StudyLibrary";
import { loadStudyDocs } from "@/lib/study";

export const dynamic = "force-dynamic";

export default async function StudyPage({
  searchParams,
}: {
  searchParams: Promise<{ doc?: string }>;
}) {
  const params = await searchParams;
  const docs = loadStudyDocs();
  return <StudyLibrary docs={docs} initialSlug={params.doc ?? ""} />;
}
