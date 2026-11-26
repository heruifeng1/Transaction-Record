import DictionaryManager from "@/components/DictionaryManager";
import { listDictGroups } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function DictionaryPage() {
  const groups = listDictGroups();
  return <DictionaryManager initialGroups={groups} />;
}
