import { getDb, listOrders } from "@/lib/db";
import { planOrderImport } from "@/lib/importDiff";
import { buildOrders } from "@/lib/orders";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json({ error: "请上传成交文件" }, { status: 400 });
  }
  const name = file.name.toLowerCase();
  if (!name.endsWith(".xlsx") && !name.endsWith(".xls") && !name.endsWith(".csv")) {
    return Response.json({ error: "只接受 .xlsx、.xls 或 .csv" }, { status: 400 });
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const incoming = buildOrders(bytes);
    const existing = listOrders(getDb());
    const preview = planOrderImport(existing, incoming);
    return Response.json(preview);
  } catch (error) {
    const message = error instanceof Error ? error.message : "预览失败";
    return Response.json({ error: message }, { status: 400 });
  }
}
