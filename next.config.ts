import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,

  // Next.js writes a managed block into AGENTS.md on `next dev` / `next build`
  // (see node_modules/next/dist/server/lib/generate-agent-files.js). Both
  // blocks are tool-generated instructions aimed at coding agents, and the
  // upgrade block tells agents to act on the CLI's upgrade reminders —
  // dependency upgrades are a maintainer decision here, so neither block is
  // allowed to appear and silently dirty the tree.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
};

export default nextConfig;
