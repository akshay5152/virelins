import type { NextConfig } from "next";

// The browser only ever talks to this Next.js server. /api/* is proxied to Express,
// so the session cookie is same-origin and there is no CORS to configure.
const apiUrl = process.env.API_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  experimental: {
    // default proxy body limit is 10 MB; the API enforces its own limit (MAX_UPLOAD_MB, 25 by default)
    proxyClientMaxBodySize: "30mb",
  },
  rewrites() {
    return Promise.resolve([{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }]);
  },
};

export default nextConfig;
