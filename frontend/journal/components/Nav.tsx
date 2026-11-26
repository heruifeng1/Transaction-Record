"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export default function Nav() {
  const pathname = usePathname();
  const journal = pathname === "/";
  const chart = pathname.startsWith("/chart");
  const dict = pathname.startsWith("/dictionary");
  return (
    <header className="nav">
      <span className="brand">交易日志</span>
      <Link href="/" className={journal ? "active" : undefined}>日志</Link>
      <Link href="/chart" className={chart ? "active" : undefined}>图表</Link>
      <Link href="/dictionary" className={dict ? "active" : undefined}>字典维护</Link>
    </header>
  );
}
