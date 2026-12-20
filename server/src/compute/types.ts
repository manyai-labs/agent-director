export type ComputeTier = 'headless' | 'browser' | 'desktop';

export interface SandboxHandle {
  botId: string;
  tier: ComputeTier;
  externalId: string;
  cdpSocketPath?: string;  // Host Unix socket (0700 dir, 0600 sock) to Chromium CDP
  vncSocketPath?: string;  // Host Unix socket (0700 dir, 0600 sock) to x11vnc/websockify (Tier 3 only)
  workspaceDir: string;    // Host bind-mounted workspace ($DATA_DIR/files/<botId>)
}

export interface ComputeProvider {
  readonly id: 'docker' | 'orgo' | 'e2b';
  acquire(botId: string, userId: string, tier: Exclude<ComputeTier, 'headless'>): Promise<SandboxHandle>;
  execShell(
    botId: string,
    cmd: string[],
    opts: { timeoutMs: number; cwd?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  screenshot(botId: string): Promise<Buffer>;
  sleep(botId: string): Promise<void>;
  destroy(botId: string): Promise<void>;
  status(botId: string): Promise<'absent' | 'sleeping' | 'running'>;
}
