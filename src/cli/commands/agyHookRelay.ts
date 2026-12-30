/**
 * src/cli/commands/agyHookRelay.ts
 *
 * Internal (hidden) CLI subcommand invoked by Antigravity CLI (`agy`) via a
 * managed `.agents/hooks.json` `PreInvocation` hook during live steering turns.
 *
 * Contract:
 *   - Reads one JSON hook payload from stdin.
 *   - Forwards minimal ownership/routing fields (`conversationId`,
 *     `hookEventName`, `transcriptPath`, `invocationNum`) to the run's
 *     token-protected loopback HTTP endpoint (`127.0.0.1`).
 *   - Prints exactly one JSON object line to stdout and always exits 0.
 *   - Fails open to `{}` on any missing env, non-loopback URL, timeout,
 *     unreachable server, invalid JSON, or non-200 status so stale hooks or
 *     unrelated runs never block or disrupt `agy`.
 */

import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { isIPv4 } from "node:net";
import process from "node:process";
import type { CliContext } from "../types.js";

export const AGY_HOOK_RELAY_SUBCOMMAND = "agy-hook-relay";
export const AGY_HOOK_URL_ENV = "LARKWAY_AGY_HOOK_URL";
export const AGY_HOOK_ENDPOINT_FILE_ENV = "LARKWAY_AGY_HOOK_ENDPOINT_FILE";
export const AGY_HOOK_TOKEN_ENV = "LARKWAY_AGY_HOOK_TOKEN";
export const AGY_HOOK_EMPTY_REPLY = "{}";

const DEFAULT_HOOK_RELAY_TIMEOUT_MS = 5_000;
const DEFAULT_ENDPOINT_FILE_WAIT_MS = 200;
const ENDPOINT_FILE_POLL_MS = 20;
const HOOK_RELAY_STDIN_LIMIT_BYTES = 16 * 1024 * 1024;
const HOOK_RELAY_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;

export interface AgyHookForwardPayload {
  conversationId: string;
  hookEventName?: string;
  transcriptPath?: string;
  invocationNum?: number;
}

export type HookRelayPostFn = (
  endpoint: string,
  token: string,
  body: string,
  timeoutMs: number,
) => Promise<{ status: number; body: string }>;

export interface RelayAgyHookOptions {
  stdin: AsyncIterable<Buffer | string> | string;
  env?: NodeJS.ProcessEnv;
  post?: HookRelayPostFn;
  readEndpointFile?: (filePath: string) => Promise<string | undefined>;
  timeoutMs?: number;
  endpointFileWaitMs?: number;
}

/**
 * Only literal loopback HTTP URLs (`http://127.x.y.z:<port>/...` or
 * `http://[::1]:<port>/...`) with no embedded credentials are accepted so a
 * relay process can never transmit its bearer token off-host.
 */
export function isLoopbackHttpUrl(raw: string): boolean {
  if (!raw) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  if (host === "::1") return true;
  return isIPv4(host) && host.startsWith("127.");
}

async function readStdinBounded(
  input: AsyncIterable<Buffer | string> | string,
  limitBytes: number,
): Promise<string | undefined> {
  if (typeof input === "string") {
    return Buffer.byteLength(input, "utf8") <= limitBytes ? input : undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of input) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.length;
    if (total > limitBytes) return undefined;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractForwardPayload(rawText: string): AgyHookForwardPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const conversationId = typeof obj.conversationId === "string" ? obj.conversationId.trim() : "";
  if (!conversationId) return undefined;

  const payload: AgyHookForwardPayload = { conversationId };
  if (typeof obj.hookEventName === "string" && obj.hookEventName.trim()) {
    payload.hookEventName = obj.hookEventName.trim();
  }
  if (typeof obj.transcriptPath === "string" && obj.transcriptPath.trim()) {
    payload.transcriptPath = obj.transcriptPath.trim();
  }
  if (typeof obj.invocationNum === "number" && Number.isFinite(obj.invocationNum)) {
    payload.invocationNum = obj.invocationNum;
  }
  return payload;
}

async function defaultReadEndpointFile(filePath: string): Promise<string | undefined> {
  try {
    const text = (await readFile(filePath, "utf8")).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

async function resolveHookEndpoint(
  env: NodeJS.ProcessEnv,
  readEndpointFile: (filePath: string) => Promise<string | undefined>,
  waitMs: number,
): Promise<string | undefined> {
  const direct = env[AGY_HOOK_URL_ENV]?.trim();
  if (direct) return direct;

  const endpointFile = env[AGY_HOOK_ENDPOINT_FILE_ENV]?.trim();
  if (!endpointFile) return undefined;

  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const content = (await readEndpointFile(endpointFile))?.trim();
    if (content) return content;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(ENDPOINT_FILE_POLL_MS, remaining));
      timer.unref?.();
    });
  }
}

/**
 * Direct `node:http` POST to a loopback endpoint — intentionally avoids
 * `fetch` / proxy environment variables (`HTTP_PROXY`) so local hook calls
 * never route through an outbound proxy.
 */
export function postLoopbackHook(
  endpoint: string,
  token: string,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const bodyBuf = Buffer.from(body, "utf8");
    let settled = false;

    const finish = (err?: Error, value?: { status: number; body: string }): void => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value!);
    };

    const req = httpRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname.startsWith("[") && url.hostname.endsWith("]")
          ? url.hostname.slice(1, -1)
          : url.hostname,
        port: url.port ? Number(url.port) : 80,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": String(bodyBuf.length),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > HOOK_RELAY_RESPONSE_LIMIT_BYTES) {
            req.destroy();
            finish(new Error("hook relay response exceeded size limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish(undefined, {
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => finish(err));
      },
    );

    req.on("timeout", () => {
      req.destroy();
      finish(new Error("hook relay request timed out"));
    });
    req.on("error", (err) => finish(err));
    req.end(bodyBuf);
  });
}

/**
 * Pure, testable core of the `agy-hook-relay` subcommand.
 * Always returns a valid JSON object string (falling back to `{}`).
 */
export async function relayAgyHook(opts: RelayAgyHookOptions): Promise<string> {
  const env = opts.env ?? process.env;
  const token = env[AGY_HOOK_TOKEN_ENV]?.trim() ?? "";
  if (!token) return AGY_HOOK_EMPTY_REPLY;

  let rawStdin: string | undefined;
  try {
    rawStdin = await readStdinBounded(opts.stdin, HOOK_RELAY_STDIN_LIMIT_BYTES);
  } catch {
    return AGY_HOOK_EMPTY_REPLY;
  }
  if (!rawStdin) return AGY_HOOK_EMPTY_REPLY;

  const payload = extractForwardPayload(rawStdin);
  if (!payload) return AGY_HOOK_EMPTY_REPLY;

  const endpoint = await resolveHookEndpoint(
    env,
    opts.readEndpointFile ?? defaultReadEndpointFile,
    opts.endpointFileWaitMs ?? DEFAULT_ENDPOINT_FILE_WAIT_MS,
  );
  if (!endpoint || !isLoopbackHttpUrl(endpoint)) return AGY_HOOK_EMPTY_REPLY;

  const post = opts.post ?? postLoopbackHook;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HOOK_RELAY_TIMEOUT_MS;

  try {
    const res = await post(endpoint, token, JSON.stringify(payload), timeoutMs);
    if (res.status !== 200) return AGY_HOOK_EMPTY_REPLY;
    const trimmed = res.body.trim();
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return AGY_HOOK_EMPTY_REPLY;
    }
    return trimmed;
  } catch {
    return AGY_HOOK_EMPTY_REPLY;
  }
}

/**
 * CLI command entry point registered in `src/cli/index.ts` as hidden
 * subcommand `agy-hook-relay`. Never prints non-JSON output and always exits 0.
 */
export async function run(_ctx: CliContext, _args: string[]): Promise<number> {
  let reply = AGY_HOOK_EMPTY_REPLY;
  try {
    reply = await relayAgyHook({ stdin: process.stdin, env: process.env });
  } catch {
    reply = AGY_HOOK_EMPTY_REPLY;
  }
  process.stdout.write(`${reply}\n`);
  return 0;
}
