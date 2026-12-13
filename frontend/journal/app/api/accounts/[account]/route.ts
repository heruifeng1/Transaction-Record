import { isAccountStatus } from "@/lib/accounts";
import { deleteAccountProfile, getDb, upsertAccountProfile } from "@/lib/db";
import type { AccountStatus } from "@/lib/types";

export const runtime = "nodejs";

async function handleUpsert(
  request: Request,
  context: { params: Promise<{ account: string }> },
) {
  const { account: rawAccount } = await context.params;
  const account = decodeURIComponent(rawAccount).trim();
  if (!account) {
    return Response.json({ error: "账户名不能为空" }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "请求体需要是 JSON" }, { status: 400 });
  }

  let status: AccountStatus = "active";
  if (body.status !== undefined) {
    if (!isAccountStatus(body.status)) {
      return Response.json({ error: "账户状态值无效" }, { status: 400 });
    }
    status = body.status;
  }

  const profile = upsertAccountProfile(getDb(), {
    account,
    platform: typeof body.platform === "string" ? body.platform : undefined,
    accountType: typeof body.accountType === "string" ? body.accountType : undefined,
    accountSize: typeof body.accountSize === "string" ? body.accountSize : undefined,
    status,
    note: typeof body.note === "string" ? body.note : undefined,
  });

  return Response.json({ profile });
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ account: string }> },
) {
  return handleUpsert(request, context);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ account: string }> },
) {
  return handleUpsert(request, context);
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ account: string }> },
) {
  const { account: rawAccount } = await context.params;
  const account = decodeURIComponent(rawAccount).trim();
  if (!account) {
    return Response.json({ error: "账户名不能为空" }, { status: 400 });
  }
  const deleted = deleteAccountProfile(getDb(), account);
  return Response.json({ deleted });
}
