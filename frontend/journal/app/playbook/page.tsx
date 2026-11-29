import PlaybookView from "@/components/PlaybookView";
import { listDictGroups, listOrders } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function PlaybookPage() {
  const orders = listOrders();
  const dictGroups = listDictGroups();
  return <PlaybookView initialOrders={orders} dictGroups={dictGroups} />;
}
