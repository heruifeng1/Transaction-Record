import DailyReviewView from "@/components/DailyReviewView";
import { getDb, getReviewWindow, listDictGroups, listOrders, listReviewWindows } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function ReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string }>;
}) {
  const { id } = await searchParams;
  const db = getDb();
  const windows = listReviewWindows(db);
  const dictGroups = listDictGroups(db);
  const selectedId = id || windows[0]?.id;
  const selected = selectedId ? getReviewWindow(db, selectedId) : null;
  const catalogOrders = listOrders(db);
  const orders = selected
    ? catalogOrders.filter((order) => selected.orderLinks.some((link) => link.orderId === order.id))
    : [];
  return (
    <DailyReviewView
      initialWindows={windows}
      dictGroups={dictGroups}
      initialWindow={selected}
      initialOrders={orders}
      catalogOrders={catalogOrders}
    />
  );
}
