import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import type { BridgeConfig } from './config.js';
import { buildArgs } from './args.js';
import { readToken, buildChildEnv, looksLikeAuthFailure, AuthError, RENEW_HINT } from './auth.js';
import { toClientToolName, type ExposedTool } from './toolmap.js';
import { log } from './logger.js';
import { BridgeRunError, type RateLimitEvidence } from './errors.js';

export { BridgeRunError } from './errors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DUMMY_MCP = join(HERE, 'mcp-dummy.js');

export interface CapturedToolCall {
  id: string;
  name: string; // client's original tool name
  argumentsJson: string;
}

export interface RunResult {
  kind: 'text' | 'tool_calls';
  text: string;
  toolCalls: CapturedToolCall[];
  usage: { promptTokens: number; completionTokens: number };
  /** From the stream-json init event. "none" means no API key — subscription auth. */
  apiKeySource: string | null;
  exposedBuiltinTools: string[] | null;
  sessionId: string | null;
  /** Model id echoed by system/init — the requested route, not always the answerer. */
  initModel: string | null;
  /** Latest non-synthetic assistant-message model — the model that answered. */
  resolvedModel: string | null;
  /** Effective child context window reported by Claude Code, when available. */
  contextWindow: number | null;
  /** Context windows keyed by every model reported in result.modelUsage. */
  contextWindows: Record<string, number>;
  /** Claude Code emitted system/model_refusal_fallback during this run. */
  modelRefusalFallback: boolean;
  /** From the stream-json rate_limit_event. The authoritative quota signal. */
  rateLimit: RateLimitInfo | null;
}

/**
 * Emitted by claude as `{"type":"rate_limit_event","rate_limit_info":{...}}`.
 * This is the only machine-readable proof of which billing lane a call used.
 *   isUsingOverage=false  -> the call came out of the included subscription quota
 *   status!=="allowed"    -> quota exhausted; the client should fail over
 */
export type RateLimitInfo = RateLimitEvidence;

export type CancellationState = 'running' | 'aborting' | 'settled';

/** Idempotent lifecycle state used by abort, timeout, close, and success paths. */
export class RunCancellation {
  private current: CancellationState = 'running';

  get state(): CancellationState {
    return this.current;
  }

  requestAbort(): boolean {
    if (this.current !== 'running') return false;
    this.current = 'aborting';
    return true;
  }

  settle(): boolean {
    if (this.current === 'settled') return false;
    this.current = 'settled';
    return true;
  }
}

export interface ProcessKillDeps {
  platform?: NodeJS.Platform;
  /** Supports signal 0 for a group-existence probe. */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** Bounded TERM grace period before the KILL attempt. */
  graceMs?: number;
  /** Bounded wait after KILL; teardown never waits indefinitely. */
  killWaitMs?: number;
  /** Poll interval for group-existence probes. */
  pollMs?: number;
}

/** A detached POSIX child owns a process group whose id is its pid. */
export function terminationTarget(pid: number, platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? pid : -Math.abs(pid);
}

function groupExists(target: number, kill: (pid: number, signal: NodeJS.Signals | 0) => void): boolean {
  try {
    kill(target, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // EPERM means the group exists but is not signalable by this process. It is
    // still unsafe to treat that as gone and risk a later PID/group reuse.
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    log.debug('process-group existence probe failed; treating group as present', {
      target,
      error: (e as Error).message,
    });
    // Unknown probe failures are not proof that the group is gone. Keep the
    // conservative TERM/KILL path rather than risking skipped descendant cleanup.
    return true;
  }
}

async function waitForGroupGone(
  target: number,
  kill: (pid: number, signal: NodeJS.Signals | 0) => void,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    if (!groupExists(target, kill)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  } while (Date.now() <= deadline);
  return !groupExists(target, kill);
}

/**
 * TERM the whole detached group, then KILL it only if the same group still
 * exists after a bounded grace period. The existence probes are deliberate:
 * once a leader/group disappears, blindly sending delayed KILL can target a
 * different process group after PID reuse. The post-KILL wait is bounded too,
 * so callers can safely use this in request and service shutdown paths.
 */
export async function terminateProcessTree(pid: number, deps: ProcessKillDeps = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const target = terminationTarget(pid, deps.platform ?? process.platform);
  const kill = deps.kill ?? ((targetPid, signal) => process.kill(targetPid, signal));
  const graceMs = deps.graceMs ?? 250;
  const killWaitMs = deps.killWaitMs ?? 250;
  const pollMs = Math.max(1, deps.pollMs ?? 10);

  // A child can close before a descendant does. Probe the group, not just the
  // leader, so leader-close never skips descendant cleanup.
  if (!groupExists(target, kill)) return;

  try {
    kill(target, 'SIGTERM');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return;
    log.debug('process-group TERM failed', { pid, error: (e as Error).message });
  }

  if (await waitForGroupGone(target, kill, graceMs, pollMs)) return;

  // Re-probe immediately before KILL. This is the PID-reuse guard and avoids a
  // blind delayed KILL after the original group has already gone away.
  if (groupExists(target, kill)) {
    try {
      kill(target, 'SIGKILL');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') {
        log.debug('process-group KILL failed after TERM grace period', {
          pid,
          error: (e as Error).message,
        });
      }
    }
  }

  if (!(await waitForGroupGone(target, kill, killWaitMs, pollMs))) {
    throw new BridgeRunError(
      `claude process group ${target} remained resident after bounded TERM/KILL teardown`,
      502,
    );
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new BridgeRunError('request cancelled', 499);
}

export function terminalResultError(evt: Record<string, any>): Error | null {
  const finalText = typeof evt.result === 'string' ? evt.result : '';
  const apiStatus = typeof evt.api_error_status === 'number' ? evt.api_error_status : null;
  if (evt.is_error !== true && apiStatus === null) return null;

  const detail = finalText.trim().slice(0, 300) || String(evt.terminal_reason ?? 'unknown');
  if (apiStatus === 401 || apiStatus === 403 || looksLikeAuthFailure(finalText)) {
    return new AuthError(`claude could not authenticate (HTTP ${apiStatus ?? 'unknown'}): ${detail}`, RENEW_HINT);
  }
  if (apiStatus === 429) {
    return new BridgeRunError(
      `subscription quota exhausted or rate limited (HTTP 429): ${detail}`,
      429,
      'The client should fail over to its fallback provider until the quota window resets.',
    );
  }
  return new BridgeRunError(`claude reported an error: ${detail}`, 502);
}

/**
 * Enforce the bridge's subscription-only contract at the response boundary.
 * Logging unsafe evidence is not fail-closed: ordinary OpenAI clients ignore
 * bridge diagnostics and accept HTTP 200 responses.
 */
export function subscriptionEvidenceError(r: RunResult): BridgeRunError | null {
  if (r.apiKeySource !== 'none') {
    return new BridgeRunError(
      r.apiKeySource === null
        ? 'claude omitted apiKeySource; refusing a response without subscription-auth proof'
        : `claude reported apiKeySource=${r.apiKeySource}; refusing a possibly metered response`,
      502,
    );
  }
  if (!r.rateLimit) {
    return new BridgeRunError(
      'claude omitted rate_limit_event; refusing a response without included-quota proof',
      502,
    );
  }
  return rateLimitEvidenceError(r.rateLimit);
}

/** Validate one quota event so an unsafe event cannot be erased by a later event. */
export function rateLimitEvidenceError(rateLimit: RateLimitInfo): BridgeRunError | null {
  if (rateLimit.status !== 'allowed' && rateLimit.status !== 'allowed_warning') {
    return new BridgeRunError(
      `subscription quota is not allowed (status=${rateLimit.status ?? 'missing'})`,
      429,
      'The client may select an explicitly configured fallback provider until the quota resets.',
      { rateLimit },
    );
  }
  if (rateLimit.isUsingOverage !== false) {
    return new BridgeRunError(
      rateLimit.isUsingOverage === true
        ? 'claude reports isUsingOverage=true; refusing a metered response'
        : 'claude omitted isUsingOverage=false; refusing a response without included-quota proof',
      429,
      undefined,
      { rateLimit },
    );
  }
  return null;
}

/** Extract only non-sensitive model -> context-window telemetry. */
export function contextWindowsFromEvent(evt: Record<string, any>): Record<string, number> {
  const out: Record<string, number> = {};
  const usage = evt.modelUsage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return out;
  for (const [model, row] of Object.entries(usage)) {
    const value = (row as Record<string, unknown>)?.contextWindow;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      out[model] = value;
    }
  }
  return out;
}

export interface RunInput {
  model: string;
  systemPrompt?: string;
  prompt: string;
  tools: ExposedTool[];
  reverseToolMap: Record<string, string>;
  effort?: string;
  signal?: AbortSignal;
}

/** Injectable only for deterministic lifecycle tests; production uses node:child_process.spawn. */
export interface RunDeps {
  spawn?: typeof spawn;
}

export async function runClaude(
  cfg: BridgeConfig,
  input: RunInput,
  deps: RunDeps = {},
): Promise<RunResult> {
  if (input.signal?.aborted) throw abortError(input.signal);
  const token = readToken(cfg); // throws AuthError; re-read every spawn
  mkdirSync(cfg.workspace.cwd, { recursive: true });

  const tempDir = mkdtempSync(join(tmpdir(), 'claude-max-bridge-'));
  let mcpConfigPath: string | undefined;
  const childEnv = buildChildEnv(cfg, token);

  if (input.tools.length > 0) {
    const toolDefsPath = join(tempDir, 'tools.json');
    writeFileSync(toolDefsPath, JSON.stringify(input.tools), { mode: 0o600 });
    mcpConfigPath = join(tempDir, 'mcp.json');
    writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            [cfg.toolLoop.mcpServerName]: {
              command: process.execPath,
              args: [DUMMY_MCP],
              env: { CMB_TOOL_DEFINITIONS_FILE: toolDefsPath },
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }

  const args = buildArgs(cfg, {
    model: input.model,
    systemPrompt: input.systemPrompt,
    mcpConfigPath,
    effort: input.effort,
  });

  const started = Date.now();
  log.info('spawning claude', {
    model: input.model,
    tools: input.tools.length,
    builtinTools: cfg.toolLoop.builtinTools,
    systemPromptChars: input.systemPrompt?.length ?? 0,
    promptChars: input.prompt.length,
  });

  return await new Promise<RunResult>((resolvePromise, rejectPromise) => {
    const child = (deps.spawn ?? spawn)(cfg.claude.path, args, {
      cwd: cfg.workspace.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // On POSIX this makes the Claude process the leader of its own group so
      // the group signal below also reaches the generated dummy-MCP child.
      detached: process.platform !== 'win32',
    });

    const result: RunResult = {
      kind: 'text',
      text: '',
      toolCalls: [],
      usage: { promptTokens: 0, completionTokens: 0 },
      apiKeySource: null,
      exposedBuiltinTools: null,
      sessionId: null,
      initModel: null,
      resolvedModel: null,
      contextWindow: null,
      contextWindows: {},
      modelRefusalFallback: false,
      rateLimit: null,
    };

    const lifecycle = new RunCancellation();
    const isSettled = () => lifecycle.state === 'settled';
    let stdoutBuf = '';
    let stderrBuf = '';
    let rawBytes = 0;
    let lines = 0;

    let timer: NodeJS.Timeout | undefined;
    let cleaned = false;
    let hooksReleased = false;
    let finalizationStarted = false;
    let terminalResultSeen = false;
    let naturalExitError: Error | null = null;
    let resolveChildClose!: () => void;
    const childClosePromise = new Promise<void>((resolve) => {
      resolveChildClose = resolve;
    });
    let teardownPromise: Promise<void> | null = null;

    const releaseHooks = () => {
      if (hooksReleased) return;
      hooksReleased = true;
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    };
    const cleanup = () => {
      releaseHooks();
      // Keep the stdin listener for the lifetime of the child stream. A write-
      // side EPIPE can arrive after bounded teardown and promise settlement;
      // removing the listener here would make that late event process-fatal.
      // The child and its streams are collectible together.
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };

    const stopChildTree = (): Promise<void> => {
      if (teardownPromise) return teardownPromise;
      if (typeof child.pid === 'number') {
        // Do not skip this just because the leader has already closed: a
        // descendant can keep the detached process group resident.
        teardownPromise = terminateProcessTree(child.pid);
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        // A spawn error may leave no pid. Keep the promise bounded while giving
        // Node a chance to deliver the child close event before cleanup.
        teardownPromise = Promise.race([
          childClosePromise,
          new Promise<void>((resolve) => setTimeout(resolve, 250)),
        ]);
      }
      return teardownPromise;
    };

    const finalize = (r: RunResult | null, e: Error | null, waitForNaturalExit = false) => {
      if (finalizationStarted) return;
      finalizationStarted = true;
      lifecycle.settle();
      releaseHooks();
      void (async () => {
        // A terminal result normally precedes the leader's natural exit by only
        // a turn of the event loop. Observe that exit briefly before sending
        // TERM, so a genuine nonzero code cannot be converted into our signal.
        if (r && waitForNaturalExit) {
          await Promise.race([
            childClosePromise,
            new Promise<void>((resolve) => setTimeout(resolve, 100)),
          ]);
        }
        await stopChildTree();
        // The group probe is authoritative for descendant residency. Give the
        // leader's close event a short bounded opportunity to publish its exit
        // code so a natural nonzero exit cannot be mistaken for success.
        await Promise.race([
          childClosePromise,
          new Promise<void>((resolve) => setTimeout(resolve, 100)),
        ]);
        cleanup();

        const finalError = e ?? naturalExitError;
        if (finalError) {
          rejectPromise(finalError);
          return;
        }
        if (!r) {
          rejectPromise(new BridgeRunError('claude ended without a result', 502));
          return;
        }
        log.info('run finished', {
          kind: r.kind,
          toolCalls: r.toolCalls.length,
          apiKeySource: r.apiKeySource,
          ms: Date.now() - started,
        });
        resolvePromise(r);
      })().catch((error: Error) => {
        cleanup();
        rejectPromise(error);
      });
    };

    const finish = (r: RunResult, waitForNaturalExit = false) => {
      if (isSettled()) return;
      const evidenceError = subscriptionEvidenceError(r);
      if (evidenceError) {
        fail(evidenceError);
        return;
      }
      finalize(r, null, waitForNaturalExit);
    };

    const fail = (e: Error) => {
      if (finalizationStarted) return;
      finalize(null, e);
    };

    const onAbort = () => {
      if (!lifecycle.requestAbort()) return;
      fail(abortError(input.signal!));
    };

    timer = setTimeout(() => {
      fail(new BridgeRunError(`claude did not finish within ${cfg.limits.requestTimeoutMs} ms`, 504));
    }, cfg.limits.requestTimeoutMs);

    if (input.signal) {
      input.signal.addEventListener('abort', onAbort, { once: true });
      if (input.signal.aborted) onAbort();
    }

    child.on('error', (err) => {
      fail(new BridgeRunError(`failed to spawn ${cfg.claude.path}: ${err.message}`, 502));
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (d: string) => {
      stderrBuf += d;
      if (stderrBuf.length > 64_000) stderrBuf = stderrBuf.slice(-64_000);
    });

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      rawBytes += chunk.length;
      if (rawBytes > cfg.limits.maxTurnRawBytes) {
        fail(new BridgeRunError('claude output exceeded limits.maxTurnRawBytes', 502));
        return;
      }
      stdoutBuf += chunk;
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        lines += 1;
        if (lines > cfg.limits.maxTurnLines) {
          fail(new BridgeRunError('claude output exceeded limits.maxTurnLines', 502));
          return;
        }
        if (line) handleLine(line);
      }
    });

    child.on('close', (code, signal) => {
      resolveChildClose();

      // Assistant stdout can contain arbitrary model text. Only stderr is a
      // trusted natural-exit auth signal; residual stdout is not.
      if (signal === null && code !== 0 && looksLikeAuthFailure(stderrBuf)) {
        naturalExitError = new AuthError(
          `claude rejected the subscription OAuth token (exit ${code}). ${firstLine(stderrBuf)}`,
          RENEW_HINT,
        );
      } else if (code !== 0 && signal === null) {
        // A real nonzero exit is terminal even when Claude emitted partial text
        // or tool_use before it exited. Only a signal caused by our bounded
        // teardown is allowed to preserve an already captured result.
        naturalExitError = new BridgeRunError(
          `claude exited ${code}: ${firstLine(stderrBuf) || 'no output'}`,
          502,
        );
      }

      if (finalizationStarted) return;
      if (naturalExitError) {
        fail(naturalExitError);
        return;
      }
      if (!terminalResultSeen) {
        fail(new BridgeRunError('claude exited without a terminal result event', 502));
        return;
      }
      finish(result);
    });

    function handleLine(line: string): void {
      // Once we have settled (typically on a captured tool_use), stop parsing.
      // Without this, the dummy MCP server's placeholder response comes back,
      // the model summarises it, and that text leaks into the already-resolved
      // result — and, when streaming, gets written after res.end().
      if (isSettled()) return;

      let evt: Record<string, any>;
      try {
        evt = JSON.parse(line);
      } catch {
        return;
      }

      switch (evt.type) {
        case 'system': {
          if (evt.subtype === 'init') {
            result.apiKeySource = evt.apiKeySource ?? null;
            result.exposedBuiltinTools = Array.isArray(evt.tools) ? evt.tools : null;
            result.sessionId = evt.session_id ?? null;
            result.initModel = evt.model ?? null;
            result.resolvedModel = evt.model ?? null;
            // Loud, because this is the whole point of the bridge.
            if (result.apiKeySource && result.apiKeySource !== 'none') {
              log.warn('claude reports an API key source — this may bill to API credits, not the subscription', {
                apiKeySource: result.apiKeySource,
              });
            }
            const leaked = (result.exposedBuiltinTools ?? []).filter(
              (t) => !cfg.toolLoop.builtinTools.includes(t),
            );
            if (leaked.length) {
              log.warn('native tools are exposed beyond toolLoop.builtinTools', { leaked });
            }
          }
          if (evt.subtype === 'model_refusal_fallback') {
            result.modelRefusalFallback = true;
            log.warn('claude emitted model_refusal_fallback');
          }
          return;
        }

        case 'assistant': {
          // Claude Code surfaces API failures as a synthetic assistant message
          // (model:"<synthetic>", is_api_error_message:true). Never let that
          // become the assistant's reply — the client must fail over instead.
          if (evt.is_api_error_message === true || evt.message?.model === '<synthetic>') {
            log.warn('synthetic API-error message from claude — not treating it as a reply', {
              error: evt.error,
            });
            return;
          }
          if (typeof evt.message?.model === 'string' && evt.message.model) {
            result.resolvedModel = evt.message.model;
          }
          // Buffer text and tool calls until the terminal result or captured tool
          // call has passed the response-boundary evidence checks. Event order is
          // intentionally fail-closed: missing quota/auth evidence is rejected
          // by finish(), never exposed as a partial response.
          // Capture usage here too: when we stop at tool_use we never reach the
          // `result` event, and a client that budgets context off token counts
          // would otherwise see zeros on every tool round-trip.
          const au = evt.message?.usage;
          if (au) {
            result.usage.promptTokens =
              (au.input_tokens ?? 0) +
              (au.cache_read_input_tokens ?? 0) +
              (au.cache_creation_input_tokens ?? 0);
            result.usage.completionTokens = au.output_tokens ?? 0;
          }
          const content = evt.message?.content ?? [];
          const calls: CapturedToolCall[] = [];
          for (const block of content) {
            if (block?.type === 'text' && typeof block.text === 'string') {
              result.text += block.text;
            } else if (block?.type === 'tool_use') {
              let clientName: string | null;
              try {
                clientName = toClientToolName(
                  String(block.name ?? ''),
                  cfg.toolLoop.mcpServerName,
                  input.reverseToolMap,
                );
              } catch (e) {
                fail(e as Error);
                return;
              }
              if (clientName) {
                calls.push({
                  id: String(block.id ?? `call_${calls.length}`),
                  name: clientName,
                  argumentsJson: JSON.stringify(block.input ?? {}),
                });
              } else {
                // A built-in tool. Should be impossible with --tools ToolSearch,
                // except ToolSearch itself, which is Claude's own discovery step.
                if (block.name !== 'ToolSearch') {
                  log.warn('claude attempted a non-client tool — ignoring', { tool: block.name });
                }
              }
            }
          }
          if (calls.length > 0) {
            result.kind = 'tool_calls';
            result.toolCalls = calls;
            // Stop here: the client owns execution.
            finish(result);
          }
          return;
        }

        case 'rate_limit_event': {
          const info = (evt.rate_limit_info ?? {}) as RateLimitInfo;
          result.rateLimit = info;
          if (info.isUsingOverage === true) {
            log.error('BILLED AS OVERAGE — this call did NOT come out of the subscription quota', {
              rateLimitType: info.rateLimitType,
              overageStatus: info.overageStatus,
            });
          } else {
            log.debug('quota', {
              status: info.status,
              type: info.rateLimitType,
              isUsingOverage: info.isUsingOverage,
              resetsAt: info.resetsAt,
            });
          }
          if (info.status === 'allowed_warning') {
            log.warn('subscription quota is approaching its limit', {
              status: info.status,
              resetsAt: info.resetsAt,
            });
          } else if (info.status && info.status !== 'allowed') {
            log.warn('subscription quota not in "allowed" state', {
              status: info.status,
              resetsAt: info.resetsAt,
              overageDisabledReason: info.overageDisabledReason,
            });
          }
          // Validate each event immediately. Otherwise a later safe-looking
          // event could overwrite unsafe billing evidence before finish().
          const evidenceError = rateLimitEvidenceError(info);
          if (evidenceError) fail(evidenceError);
          return;
        }

        case 'result': {
          terminalResultSeen = true;
          // Claude Code exits 0 even when the API call failed. The failure is
          // structured: is_error, api_error_status, terminal_reason. Without
          // this the client would treat "Failed to authenticate. API Error:
          // 401 ..." as a valid reply from the model and never fail over.
          const terminalError = terminalResultError(evt);
          if (terminalError) {
            fail(terminalError);
            return;
          }

          const u = evt.usage ?? {};
          result.usage.promptTokens =
            (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          result.usage.completionTokens = u.output_tokens ?? 0;
          result.contextWindows = contextWindowsFromEvent(evt);
          if (result.resolvedModel && result.contextWindows[result.resolvedModel]) {
            result.contextWindow = result.contextWindows[result.resolvedModel];
          }
          if (typeof evt.result === 'string' && !result.text) result.text = evt.result;

          finish(result, true);
          return;
        }

        default:
          return;
      }
    }

    const onStdinError = (error: Error) => {
      fail(new BridgeRunError(`failed to write prompt to claude stdin: ${error.message}`, 502));
    };
    // Attach the listener before either write or end. EPIPE and every other
    // stdin failure must become a bounded request failure, never an uncaught
    // process-level error in the bridge.
    child.stdin.on('error', onStdinError);
    if (!isSettled()) {
      try {
        child.stdin.write(input.prompt, (error) => {
          if (error) onStdinError(error);
        });
        child.stdin.end();
      } catch (error) {
        onStdinError(error as Error);
      }
    }
  });
}

function firstLine(s: string): string {
  return (s || '').split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? '';
}
