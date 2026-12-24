#!/usr/bin/env node
/**
 * Dedicated Claude Code MCP Channel Server (`hythe-doorbell-channel`) for the
 * restricted trial lane (`doorbell-trial-claude`).
 *
 * Security & Protocol Design (Rev 3 / F2 + F6 + F8):
 * - Implements the MCP stdio JSON-RPC 2.0 channel protocol declaring ONLY
 *   `capabilities.experimental["claude/channel"] = {}`.
 * - Explicitly does NOT declare `claude/channel/permission` (ZERO permission relay).
 * - Exposes ZERO MCP tools (`tools/list` returns `[]`).
 * - Validates the local restricted trial bundle (`settings.json`, `mcp-config.json`,
 *   `launch-trial-lane.sh`) at startup and computes its SHA-256 `trialBundleHash`.
 * - Listens on an owner-only (`0600` in a `0700` dir) Unix domain socket OUTSIDE `/tmp`
 *   (e.g. `~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.sock`)
 *   so `PrivateTmp=true` in the doorbell systemd unit does not hide it.
 * - Requires a timing-safe shared `bindingToken` (read from a 0400/0600 non-symlink file)
 *   and exact `agentId` + `trialBundleHash` match on every `/status` and `/ring` request.
 * - Accepts ONLY the fixed single-line `[HYTHE RING]` format (never arbitrary prompts,
 *   never message bodies/previews) and emits ONLY `notifications/claude/channel` to stdout.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { expandHomePath, readProtectedSecretFile } from './secrets.js';
import { loadAndVerifyTrialLaneBundle, TRIAL_CHANNEL_SERVER_NAME } from './trial-enforcement.js';
import type { TrialBundlePaths } from './types.js';

const FIXED_RING_LINE_RE =
  /^\[HYTHE RING\] messageId=([A-Za-z0-9_.:-]+) from=([A-Za-z0-9_.:-]+) — read it on Hythe, reply on Hythe citing ([A-Za-z0-9_.:-]+)\. [^\r\n\x00-\x1f\x7f]+$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]+$/;

export interface ClaudeChannelServerOptions {
  agentId: string;
  socketPath: string;
  bindingTokenFile: string;
  trialBundle: TrialBundlePaths;
  input?: Readable;
  output?: Writable;
  /** Optional busy-state provider (for isolated tests simulating backpressure). */
  isBusy?: () => boolean;
}

export interface ChannelStatusPayload {
  agentId: string;
  serverName: string;
  protocol: 'claude/channel';
  mcpInitialized: boolean;
  permissionRelayEnabled: false;
  toolsExposed: 0;
  trialBundleHash: string;
  busy: boolean;
}

export function isValidFixedRingLine(line: string, expectedMessageId?: string, expectedSender?: string): boolean {
  if (typeof line !== 'string' || line.length > 512) return false;
  const m = FIXED_RING_LINE_RE.exec(line);
  if (!m) return false;
  const [, msgId, sender, citedId] = m;
  if (msgId !== citedId) return false;
  if (expectedMessageId && msgId !== expectedMessageId) return false;
  if (expectedSender && sender !== expectedSender) return false;
  return true;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class ClaudeChannelMcpServer {
  private readonly opts: ClaudeChannelServerOptions;
  private readonly input: Readable;
  private readonly output: Writable;
  private bindingToken = '';
  private trialBundleHash = '';
  private mcpInitialized = false;
  private httpServer: http.Server | null = null;
  private stdinBuffer = '';
  private started = false;

  constructor(opts: ClaudeChannelServerOptions) {
    if (!opts.agentId || !SAFE_TOKEN_RE.test(opts.agentId)) {
      throw new Error(`Invalid channel agentId: ${opts.agentId}`);
    }
    this.opts = {
      ...opts,
      socketPath: path.resolve(expandHomePath(opts.socketPath)),
      bindingTokenFile: path.resolve(expandHomePath(opts.bindingTokenFile)),
      trialBundle: {
        settingsFile: path.resolve(expandHomePath(opts.trialBundle.settingsFile)),
        mcpConfigFile: path.resolve(expandHomePath(opts.trialBundle.mcpConfigFile)),
        launchScriptFile: path.resolve(expandHomePath(opts.trialBundle.launchScriptFile)),
      },
    };
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
  }

  public getBundleHash(): string {
    return this.trialBundleHash;
  }

  public isMcpInitialized(): boolean {
    return this.mcpInitialized;
  }

  public async start(): Promise<void> {
    if (this.started) return;

    this.bindingToken = readProtectedSecretFile(
      this.opts.bindingTokenFile,
      'channel.bindingTokenFile',
    );
    const bundleCheck = loadAndVerifyTrialLaneBundle(this.opts.trialBundle, this.opts.agentId);
    if (!bundleCheck.valid || !bundleCheck.bundleHash) {
      throw new Error(
        `Refusing to start ${TRIAL_CHANNEL_SERVER_NAME}: invalid trial bundle (${bundleCheck.errors.join('; ')})`,
      );
    }
    this.trialBundleHash = bundleCheck.bundleHash;

    // Prepare owner-only (0700) parent directory for the Unix domain socket.
    const sockDir = path.dirname(this.opts.socketPath);
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(sockDir, 0o700);

    // Clean up any stale socket file left by an ungraceful exit (never remove non-sockets).
    if (fs.existsSync(this.opts.socketPath)) {
      const st = fs.lstatSync(this.opts.socketPath);
      if (st.isSocket()) {
        fs.unlinkSync(this.opts.socketPath);
      } else {
        throw new Error(`Channel socket path exists and is not a Unix socket: ${this.opts.socketPath}`);
      }
    }

    this.httpServer = http.createServer((req, res) => {
      this.handleSocketRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.httpServer!;
      srv.once('error', reject);
      srv.listen(this.opts.socketPath, () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    // Lock socket permissions to owner-only (0600).
    fs.chmodSync(this.opts.socketPath, 0o600);

    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => {
      this.onStdioData(chunk);
    });

    this.started = true;
  }

  public async stop(): Promise<void> {
    this.started = false;
    this.mcpInitialized = false;
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      if (fs.existsSync(this.opts.socketPath) && fs.lstatSync(this.opts.socketPath).isSocket()) {
        fs.unlinkSync(this.opts.socketPath);
      }
    } catch {
      // ignore cleanup error
    }
  }

  private writeMcpMessage(msg: Record<string, unknown>): void {
    this.output.write(JSON.stringify(msg) + '\n');
  }

  private onStdioData(chunk: string): void {
    this.stdinBuffer += chunk;
    let idx: number;
    while ((idx = this.stdinBuffer.indexOf('\n')) !== -1) {
      const line = this.stdinBuffer.slice(0, idx).trim();
      this.stdinBuffer = this.stdinBuffer.slice(idx + 1);
      if (!line) continue;
      this.handleMcpLine(line);
    }
  }

  private handleMcpLine(rawLine: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    const id = msg.id;
    const method = typeof msg.method === 'string' ? msg.method : '';

    if (method === 'initialize') {
      const params = (msg.params && typeof msg.params === 'object'
        ? msg.params
        : {}) as Record<string, unknown>;
      const protocolVersion =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
      this.mcpInitialized = true;
      this.writeMcpMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            // ONLY one-way push channel capability — explicitly NO `claude/channel/permission`.
            experimental: {
              'claude/channel': {},
            },
          },
          serverInfo: {
            name: TRIAL_CHANNEL_SERVER_NAME,
            version: '1.0.0',
          },
          instructions:
            'Receives fixed [HYTHE RING] notifications for doorbell-trial-claude. On each ring, call mcp__hythe__get_message_detail for the exact messageId and reply on Hythe citing that messageId.',
        },
      });
      return;
    }

    if (method === 'notifications/initialized') {
      this.mcpInitialized = true;
      return;
    }

    if (method === 'ping' && id !== undefined) {
      this.writeMcpMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list' && id !== undefined) {
      // Zero tools exposed — this channel is strictly push-only, never a tool or permission bridge.
      this.writeMcpMessage({ jsonrpc: '2.0', id, result: { tools: [] } });
      return;
    }

    if (id !== undefined) {
      this.writeMcpMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not supported by ${TRIAL_CHANNEL_SERVER_NAME}: ${method}` },
      });
    }
  }

  private handleSocketRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const tokenHeader = req.headers['x-hythe-channel-token'];
    if (typeof tokenHeader !== 'string' || !timingSafeStringEqual(tokenHeader, this.bindingToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized_binding_token' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/status') {
      const payload: ChannelStatusPayload = {
        agentId: this.opts.agentId,
        serverName: TRIAL_CHANNEL_SERVER_NAME,
        protocol: 'claude/channel',
        mcpInitialized: this.mcpInitialized,
        permissionRelayEnabled: false,
        toolsExposed: 0,
        trialBundleHash: this.trialBundleHash,
        busy: Boolean(this.opts.isBusy?.()),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (req.method === 'POST' && req.url === '/ring') {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on('data', (c: Buffer) => {
        totalBytes += c.length;
        if (totalBytes <= 4096) {
          chunks.push(c);
        }
      });
      req.on('end', () => {
        if (totalBytes > 4096) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'payload_too_large' }));
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_json' }));
          return;
        }

        const agentId = typeof body.agentId === 'string' ? body.agentId : '';
        const tenantId = typeof body.tenantId === 'string' ? body.tenantId : '';
        const messageId = typeof body.messageId === 'string' ? body.messageId : '';
        const sender = typeof body.sender === 'string' ? body.sender : '';
        const line = typeof body.line === 'string' ? body.line : '';
        const expectedHash = typeof body.trialBundleHash === 'string' ? body.trialBundleHash : '';

        if (agentId !== this.opts.agentId) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'agent_id_mismatch' }));
          return;
        }
        if (!expectedHash || !timingSafeStringEqual(expectedHash, this.trialBundleHash)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'trial_bundle_hash_mismatch' }));
          return;
        }
        if (!SAFE_TOKEN_RE.test(tenantId) || !SAFE_TOKEN_RE.test(messageId) || !SAFE_TOKEN_RE.test(sender)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_metadata_tokens' }));
          return;
        }
        if (!isValidFixedRingLine(line, messageId, sender)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_fixed_ring_line' }));
          return;
        }
        if (!this.mcpInitialized) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mcp_session_not_initialized' }));
          return;
        }
        if (this.opts.isBusy?.()) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'channel_busy' }));
          return;
        }

        // Push ONLY the fixed ring line via MCP `notifications/claude/channel`.
        this.writeMcpMessage({
          jsonrpc: '2.0',
          method: 'notifications/claude/channel',
          params: {
            content: line,
            meta: {
              message_id: messageId,
              sender,
              lane_id: this.opts.agentId,
              tenant_id: tenantId,
            },
          },
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ delivered: true, protocol: 'claude/channel' }));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  }
}

function parseArg(argv: string[], name: string, envKey: string): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  const fromEnv = process.env[envKey];
  if (fromEnv) return fromEnv;
  throw new Error(`Missing required argument ${name} (or env ${envKey})`);
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const agentId = parseArg(argv, '--agent-id', 'HYTHE_CHANNEL_AGENT_ID');
  const socketPath = parseArg(argv, '--socket', 'HYTHE_CHANNEL_SOCKET');
  const bindingTokenFile = parseArg(
    argv,
    '--binding-token-file',
    'HYTHE_CHANNEL_BINDING_TOKEN_FILE',
  );
  const settingsFile = parseArg(argv, '--settings-file', 'HYTHE_CHANNEL_SETTINGS_FILE');
  const mcpConfigFile = parseArg(argv, '--mcp-config-file', 'HYTHE_CHANNEL_MCP_CONFIG_FILE');
  const launchScriptFile = parseArg(
    argv,
    '--launch-script-file',
    'HYTHE_CHANNEL_LAUNCH_SCRIPT_FILE',
  );

  const server = new ClaudeChannelMcpServer({
    agentId,
    socketPath,
    bindingTokenFile,
    trialBundle: { settingsFile, mcpConfigFile, launchScriptFile },
  });

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await server.start();
}

// Run CLI only when executed directly.
const isDirectExec =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('claude-channel-server.js') ||
    process.argv[1].endsWith('claude-channel-server.ts'));

if (isDirectExec) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${TRIAL_CHANNEL_SERVER_NAME} fatal: ${msg}\n`);
    process.exit(1);
  });
}
