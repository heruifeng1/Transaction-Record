import type { NextConfig } from "next";

const marketOrigin = process.env.MARKET_API_ORIGIN || "http://127.0.0.1:5001";

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      { source: "/chart/api/:path*", destination: `${marketOrigin}/api/:path*` },
      { source: "/chart/ws/:path*", destination: `${marketOrigin}/ws/:path*` },
    ];
  },
};

export default nextConfig;
