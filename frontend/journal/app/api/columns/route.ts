import { getDb, setVisibleColumns } from "@/lib/db";

export const runtime = "nodejs";

export async function PUT(request: Request) {
  const body = (await request.json()) as { columns?: unknown };
  const columns = setVisibleColumns(getDb(), body.columns);
  if (!columns) return Response.json({ error: "至少保留一列" }, { status: 400 });
  return Response.json({ columns });
}
