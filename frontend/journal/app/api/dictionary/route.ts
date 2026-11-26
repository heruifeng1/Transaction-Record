import { createDictGroup, getDb, listDictGroups } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  return Response.json({ groups: listDictGroups() });
}

export async function POST(request: Request) {
  const body = (await request.json()) as {
    name?: unknown;
    trigger?: unknown;
    multiSelect?: unknown;
    showAsColumn?: unknown;
  };
  if (typeof body.name !== "string" || !body.name.trim()) {
    return Response.json({ error: "请输入字段名称" }, { status: 400 });
  }
  const trigger = typeof body.trigger === "string" ? body.trigger : undefined;
  const multiSelect = typeof body.multiSelect === "boolean" ? body.multiSelect : true;
  const showAsColumn = typeof body.showAsColumn === "boolean" ? body.showAsColumn : true;

  try {
    const group = createDictGroup(getDb(), {
      name: body.name,
      trigger,
      multiSelect,
      showAsColumn,
    });
    return Response.json(group, { status: 201 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("UNIQUE")) {
      return Response.json({ error: "该斜杠触发词已存在" }, { status: 409 });
    }
    return Response.json({ error: msg || "创建字段失败" }, { status: 500 });
  }
}
