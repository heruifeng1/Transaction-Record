import Journal from "@/components/Journal";
import { JOURNAL_COLUMNS } from "@/lib/columns";
import { getVisibleColumns, listDictGroups, listOrders } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function Page() {
  const orders = listOrders();
  const visibleColumns = getVisibleColumns() ?? JOURNAL_COLUMNS.map((column) => column.id);
  const dictGroups = listDictGroups();
  return (
    <Journal
      initialOrders={orders}
      initialVisibleIds={visibleColumns}
      initialDictGroups={dictGroups}
    />
  );
}
