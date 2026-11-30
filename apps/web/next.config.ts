import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";

// One shared .env at the repo root for web + worker.
try {
  process.loadEnvFile(fileURLToPath(new URL("../../.env", import.meta.url)));
} catch {
  // in production the host provides env vars
}

const nextConfig: NextConfig = {
  transpilePackages: ["@autoapply/db"],
  serverExternalPackages: ["@node-rs/argon2", "pg-boss", "pg", "unpdf", "imapflow", "mailparser"],
  experimental: {
    serverActions: { bodySizeLimit: "6mb" }, // resume uploads
  },
};

export default nextConfig;
