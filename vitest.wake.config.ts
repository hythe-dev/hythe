import { defineConfig } from 'vitest/config';

// This suite never uses NEURAL_URL or boots the global contract server.
export default defineConfig({ test: {
  include: ['tests/wake-outbox*.test.ts'], environment: 'node', testTimeout: 15_000, silent: true,
  pool: 'forks', poolOptions: { forks: { singleFork: true } },
} });
