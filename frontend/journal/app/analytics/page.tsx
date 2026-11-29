import AnalyticsDashboard from "@/components/AnalyticsDashboard";
import { listDictGroups, listOrders } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function AnalyticsPage() {
  const orders = listOrders();
  const dictGroups = listDictGroups();
  return <AnalyticsDashboard initialOrders={orders} dictGroups={dictGroups} />;
}
