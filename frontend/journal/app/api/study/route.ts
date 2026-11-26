import { NextResponse } from "next/server";
import { loadStudyDocs, searchStudyDocs } from "@/lib/study";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const query = searchParams.get("q") ?? "";
  const includeBlocks = searchParams.get("full") === "1";

  const allDocs = loadStudyDocs();
  const filtered = query ? searchStudyDocs(allDocs, query) : allDocs;

  const docs = filtered.map((doc) => {
    if (includeBlocks) return doc;
    return {
      slug: doc.slug,
      relativePath: doc.relativePath,
      title: doc.title,
      kind: doc.kind,
      author: doc.author,
      category: doc.category,
      tags: doc.tags,
      thesis: doc.thesis,
      evidence: doc.evidence,
      date: doc.date,
      visibility: doc.visibility,
      notebook: doc.notebook,
      excerpt: doc.excerpt,
      headings: doc.headings,
    };
  });

  return NextResponse.json({ docs, total: docs.length });
}
