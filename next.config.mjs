import { buildSecurityHeaders } from "./src/lib/security-headers.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  webpack: (config) => {
    // unzipper 0.12.5 loads @aws-sdk/client-s3 only inside Open.s3_v3.
    // ExcelJS calls unzipper.Parse and never that path. The client import
    // page bundles ExcelJS, so webpack must ignore the optional SDK.
    config.resolve.alias = {
      ...config.resolve.alias,
      "@aws-sdk/client-s3": false,
    };
    return config;
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: buildSecurityHeaders(process.env.NODE_ENV),
      },
    ];
  },
};

export default nextConfig;
