import "./globals.css";
import type { ReactNode } from "react";
import Nav from "@/components/Nav";

export const metadata = {
  title: "交易日志",
  description: "成交单导入与图表",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <Nav />
        <main className="main">{children}</main>
      </body>
    </html>
  );
}
