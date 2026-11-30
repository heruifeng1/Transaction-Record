"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export default function Nav() {
  const pathname = usePathname();
  const journal = pathname === "/";
  const analytics = pathname.startsWith("/analytics");
  const playbook = pathname.startsWith("/playbook");
  const chart = pathname.startsWith("/chart");
  const dict = pathname.startsWith("/dictionary");
  const study = pathname.startsWith("/study");
  const review = pathname.startsWith("/review");
  return (
    <header className="nav">
      <span className="brand">交易日志</span>
      <Link href="/" className={journal ? "active" : undefined}>日志</Link>
      <Link href="/analytics" className={analytics ? "active" : undefined}>统计分析</Link>
      <Link href="/review" className={review ? "active" : undefined}>日度复盘</Link>
      <Link href="/playbook" className={playbook ? "active" : undefined}>错题/范例</Link>
      <Link href="/chart" className={chart ? "active" : undefined}>图表</Link>
      <Link href="/dictionary" className={dict ? "active" : undefined}>字典维护</Link>
      <Link href="/study" className={study ? "active" : undefined}>学习资料</Link>
    </header>
  );
}
