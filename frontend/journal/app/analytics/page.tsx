import AnalyticsDashboard from "@/components/AnalyticsDashboard";
import { listAccountProfiles, listDictGroups, listOrders } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function AnalyticsPage() {
  const orders = listOrders();
  const dictGroups = listDictGroups();
  const accountProfiles = listAccountProfiles();
  return (
    <AnalyticsDashboard
      initialOrders={orders}
      dictGroups={dictGroups}
      accountProfiles={accountProfiles}
    />
  );
}
