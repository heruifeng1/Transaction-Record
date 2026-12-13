import { getDb, listAccountProfiles } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ accounts: listAccountProfiles(getDb()) });
}
