#!/usr/bin/env node
import { loadConfigFile } from './config.js';
import { DirectDoorbellService } from './doorbell-service.js';
import { StructuredLogger } from './logger.js';

function parseConfigPath(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--config=')) {
      return argv[i].slice('--config='.length);
    }
  }
  const fromEnv = process.env.HYTHE_DOORBELL_CONFIG;
  if (fromEnv) return fromEnv;
  throw new Error('Missing config path: pass --config <path> or set HYTHE_DOORBELL_CONFIG');
}

async function main(): Promise<void> {
  const configPath = parseConfigPath(process.argv.slice(2));
  const cfg = loadConfigFile(configPath);
  const logger = new StructuredLogger({ logFile: cfg.logFile, writeToStdout: true });
  const service = new DirectDoorbellService(cfg, logger);

  const shutdown = async (signal: string) => {
    logger.info('signal_received', { detail: signal });
    await service.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  service.start();
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'fatal_startup', error: msg }) + '\n',
  );
  process.exit(1);
});
