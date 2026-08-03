import { randomBytes } from "node:crypto";
import { copyProxyKey, revokeProxyKey, rotateProxyKey, setMode } from "./commands.ts";
import { applyCursorConfiguration, inspectCursorConfiguration } from "./cursor-api-mode.ts";
import { AppError, securityHeaders } from "./errors.ts";
import { defaultProviderControls } from "./provider-cli.ts";
import {
  ProviderControls,
  type AddModelInput,
  type AddProviderInput,
  type EditModelInput,
  type EditProviderInput,
} from "./provider-controls.ts";
import { MODEL_CAPABILITY_SOURCES, type ModelCapabilities } from "./provider-config.ts";
import { readRuntimeState, runtimeSnapshotForConfig } from "./runtime.ts";
import type { JsonObject } from "./types.ts";
import type { RuntimeState } from "./types.ts";

const MAX_APP_BODY_BYTES = 64 * 1024;
const MAX_APP_JSON_DEPTH = 16;
const MAX_APP_JSON_NODES = 2_048;
const APP_POST_ROUTES = new Set([
  "/api/provider/add", "/api/provider/edit", "/api/provider/remove", "/api/provider/test",
  "/api/credential/set", "/api/credential/remove", "/api/model/add", "/api/model/remove",
  "/api/model/edit",
  "/api/default/set", "/api/cursor/apply", "/api/mode", "/api/key/copy", "/api/key/rotate", "/api/key/revoke",
]);

export interface LocalAppOptions {
  controls?: ProviderControls;
  openBrowser?: boolean;
  browserLauncher?: (url: string) => Promise<void>;
  readRuntime?: () => Promise<RuntimeState | null>;
  runtimeActions?: {
    setMode: typeof setMode;
    copyProxyKey: typeof copyProxyKey;
    rotateProxyKey: typeof rotateProxyKey;
    revokeProxyKey: typeof revokeProxyKey;
  };
  cursorActions?: {
    inspect: typeof inspectCursorConfiguration;
    apply: typeof applyCursorConfiguration;
  };
}

export interface StartedLocalApp {
  server: ReturnType<typeof Bun.serve>;
  origin: string;
  stop(): Promise<void>;
}

export async function startLocalApp(options: LocalAppOptions = {}): Promise<StartedLocalApp> {
  const controls = options.controls ?? defaultProviderControls();
  const runtimeReader = options.readRuntime ?? (() => readRuntimeState());
  const runtimeActions = options.runtimeActions ?? { setMode, copyProxyKey, rotateProxyKey, revokeProxyKey };
  const cursorActions = options.cursorActions ?? {
    inspect: inspectCursorConfiguration,
    apply: applyCursorConfiguration,
  };
  let server: ReturnType<typeof Bun.serve>;
  const handler = async (request: Request): Promise<Response> => {
    const port = server.port;
    if (typeof port !== "number") return appError("local app is not bound", 503);
    const expectedHost = `127.0.0.1:${port}`;
    const origin = `http://${expectedHost}`;
    const nonce = randomBytes(18).toString("base64url");
    if (request.headers.get("host") !== expectedHost) return appError("invalid Host", 403, nonce);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(appHtml(nonce), {
        headers: appHeaders(nonce, { "content-type": "text/html; charset=utf-8" }),
      });
    }
    if (!url.pathname.startsWith("/api/")) return appError("not found", 404, nonce);
    if (request.method === "OPTIONS") return appError("CORS preflight is not allowed", 403, nonce);
    const mutation = request.method !== "GET";
    if (mutation && request.headers.get("origin") !== origin) return appError("invalid Origin", 403, nonce);
    if (url.pathname === "/api/snapshot" && request.method !== "GET") return appError("method not allowed", 405, nonce);
    if (url.pathname !== "/api/snapshot" && !APP_POST_ROUTES.has(url.pathname)) return appError("not found", 404, nonce);
    if (APP_POST_ROUTES.has(url.pathname) && request.method !== "POST") return appError("method not allowed", 405, nonce);
    try {
      if (request.method === "GET" && url.pathname === "/api/snapshot") {
        const [config, rawRuntime] = await Promise.all([controls.config(), runtimeReader()]);
        const runtime = runtimeSnapshotForConfig(config, rawRuntime);
        const cursor = await cursorActions.inspect(config, runtime);
        return appJson({
          config,
          runtime,
          cursor,
          commands: {
            activate: "bun run activate",
            uninstall: "cursor-codex-local uninstall",
          },
        }, 200, nonce);
      }
      const body = await readAppBody(request);
      switch (url.pathname) {
        case "/api/provider/add":
          return appJson(await controls.addProvider(addProviderInput(body)), 200, nonce);
        case "/api/provider/edit": {
          exactKeys(body, ["provider", "input"], "body");
          return appJson(await controls.editProvider(string(body.provider, "provider"), editProviderInput(body.input)), 200, nonce);
        }
        case "/api/provider/remove":
          exactKeys(body, ["provider", "replacementDefault"], "body");
          return appJson(await controls.removeProvider(
            string(body.provider, "provider"),
            optionalString(body.replacementDefault, "replacementDefault"),
          ), 200, nonce);
        case "/api/provider/test":
          exactKeys(body, ["provider"], "body");
          return appJson(await controls.testProvider(string(body.provider, "provider")), 200, nonce);
        case "/api/credential/set": {
          exactKeys(body, ["provider", "credentialId", "label", "secret"], "body");
          const credentialId = optionalString(body.credentialId, "credentialId");
          const label = optionalString(body.label, "label");
          return appJson(await controls.setCredential(
            string(body.provider, "provider"),
            {
              ...(credentialId ? { credentialId } : {}),
              ...(label ? { label } : {}),
              secret: string(body.secret, "secret"),
            },
          ), 200, nonce);
        }
        case "/api/credential/remove":
          exactKeys(body, ["provider", "credentialId"], "body");
          return appJson(await controls.removeCredential(string(body.provider, "provider"), string(body.credentialId, "credentialId")), 200, nonce);
        case "/api/model/add": {
          exactKeys(body, ["provider", "input"], "body");
          return appJson(await controls.addModel(string(body.provider, "provider"), addModelInput(body.input)), 200, nonce);
        }
        case "/api/model/edit": {
          exactKeys(body, ["alias", "input"], "body");
          return appJson(await controls.editModel(string(body.alias, "alias"), editModelInput(body.input)), 200, nonce);
        }
        case "/api/model/remove":
          exactKeys(body, ["alias", "replacementDefault"], "body");
          return appJson(await controls.removeModel(
            string(body.alias, "alias"),
            optionalString(body.replacementDefault, "replacementDefault"),
          ), 200, nonce);
        case "/api/default/set":
          exactKeys(body, ["alias"], "body");
          return appJson(await controls.setDefault(string(body.alias, "alias")), 200, nonce);
        case "/api/cursor/apply": {
          exactKeys(body, [], "body");
          const [config, rawRuntime] = await Promise.all([controls.config(), runtimeReader()]);
          const runtime = runtimeSnapshotForConfig(config, rawRuntime);
          const status = await cursorActions.inspect(config, runtime);
          if (!status.available) {
            throw new AppError(status.reason ?? "Cursor configuration is unavailable", 409, "cursor_configuration_unavailable");
          }
          await runtimeActions.setMode("local");
          const result = await cursorActions.apply(config, runtime);
          return appJson({
            ok: true,
            ...result,
            message: result.cursorRestarted
              ? "Cursor configuration saved and Cursor restarted with the active bridge."
              : "Cursor configuration saved. Cursor will load the active bridge when it next opens.",
          }, 200, nonce);
        }
        case "/api/mode": {
          exactKeys(body, ["mode"], "body");
          const mode = enumValue(body.mode, "mode", ["local", "builtins"]);
          await runtimeActions.setMode(mode);
          return appJson({
            ok: true,
            message: mode === "local" ? "Cursor local-provider mode enabled" : "Cursor built-in model mode enabled",
          }, 200, nonce);
        }
        case "/api/key/copy":
          exactKeys(body, [], "body");
          await runtimeActions.copyProxyKey();
          return appJson({ ok: true, message: "Proxy key copied by the local process" }, 200, nonce);
        case "/api/key/rotate": {
          exactKeys(body, [], "body");
          const restart = await runtimeActions.rotateProxyKey();
          const outcome = restart === "restarted" ? "Managed daemon restarted"
            : restart === "stopped" ? "Manual daemon stopped; start it again"
            : "No daemon was running";
          return appJson({ ok: true, message: `Proxy key rotated. ${outcome}`, restart }, 200, nonce);
        }
        case "/api/key/revoke": {
          exactKeys(body, [], "body");
          const deleted = await runtimeActions.revokeProxyKey();
          return appJson({
            ok: true,
            message: deleted
              ? "Proxy key revoked and the managed daemon stopped"
              : "Proxy key was already absent; the managed daemon is stopped",
          }, 200, nonce);
        }
        default:
          return appError("not found", 404, nonce);
      }
    } catch (error) {
      const status = error instanceof AppError ? error.status : 400;
      return appJson({ error: { message: safeError(error) } }, status, nonce);
    }
  };
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: MAX_APP_BODY_BYTES, fetch: handler });
  const port = server.port;
  if (typeof port !== "number") throw new Error("local app did not bind a TCP port");
  const origin = `http://127.0.0.1:${port}`;
  try {
    if (options.openBrowser !== false) {
      await (options.browserLauncher ?? launchBrowser)(`${origin}/`);
    }
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  return {
    server,
    origin,
    async stop() {
      await server.stop(true);
    },
  };
}

export async function runLocalApp(options: LocalAppOptions = {}): Promise<void> {
  const app = await startLocalApp(options);
  process.stdout.write(`Local provider app: ${app.origin}/\nPress Ctrl-C to stop.\n`);
  await waitForTermination();
  await app.stop();
}

async function launchBrowser(url: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("the local app browser launcher currently supports macOS only");
  const launch = browserLaunchCommand(url);
  const child = Bun.spawn(launch.command, { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  child.stdin.write(launch.stdin);
  child.stdin.end();
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exitCode !== 0) throw new Error(`could not open the local app browser: ${stderr.trim().slice(0, 256) || `osascript exited ${exitCode}`}`);
}

export function browserLaunchCommand(url: string): { command: string[]; stdin: string } {
  return {
    command: ["/usr/bin/osascript", "-"],
    stdin: `open location ${appleScriptString(url)}\n`,
  };
}

function appleScriptString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

async function readAppBody(request: Request): Promise<JsonObject> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_APP_BODY_BYTES) throw new AppError("request body is too large", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new AppError("JSON body is required", 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  let complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_APP_BODY_BYTES) throw new AppError("request body is too large", 413);
      chunks.push(value);
    }
    complete = true;
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new AppError("invalid JSON body", 400);
  }
  validateAppJson(parsed);
  return object(parsed, "body");
}

function validateAppJson(value: unknown): void {
  let nodes = 0;
  const stack = [{ value, depth: 1 }];
  while (stack.length) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_APP_JSON_NODES) throw new AppError("JSON body is too complex", 400);
    if (!current.value || typeof current.value !== "object") continue;
    if (current.depth > MAX_APP_JSON_DEPTH) throw new AppError("JSON body is nested too deeply", 400);
    for (const child of Array.isArray(current.value) ? current.value : Object.values(current.value)) {
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
}

function appHeaders(nonce: string, additional: Record<string, string> = {}): HeadersInit {
  return {
    ...securityHeaders(),
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "referrer-policy": "no-referrer",
    ...additional,
  };
}

function appJson(value: unknown, status: number, nonce: string): Response {
  return Response.json(value, { status, headers: appHeaders(nonce) });
}

function appError(message: string, status: number, nonce = "invalid"): Response {
  return appJson({ error: { message } }, status, nonce);
}

function object(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(`${name} must be an object`, 400);
  return value as JsonObject;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new AppError(`${name} must be a non-empty string`, 400);
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return string(value, name);
}

function enumValue<T extends string>(value: unknown, name: string, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) throw new AppError(`${name} is invalid`, 400);
  return value as T;
}

function exactKeys(value: JsonObject, allowed: readonly string[], name: string): void {
  const expected = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) throw new AppError(`${name} contains unknown field: ${key}`, 400);
  }
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new AppError(`${name} must be boolean`, 400);
  return value;
}

function addProviderInput(body: JsonObject): AddProviderInput {
  const type = enumValue(body.type, "type", ["codex_subscription", "openai_responses", "openai_chat_completions"]);
  const common = {
    name: string(body.name, "name"),
    alias: string(body.alias, "alias"),
    upstreamModel: string(body.upstreamModel, "upstreamModel"),
  };
  if (type === "codex_subscription") {
    exactKeys(body, ["name", "type", "codexHome", "alias", "upstreamModel", "reasoningEffort", "nativeWebSearch", "capabilities", "cursorMaxMode"], "body");
    const reasoningEffort = optionalString(body.reasoningEffort, "reasoningEffort");
    const nativeWebSearch = optionalBoolean(body.nativeWebSearch, "nativeWebSearch");
    return {
      ...common,
      type,
      codexHome: string(body.codexHome, "codexHome"),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(nativeWebSearch === undefined ? {} : { nativeWebSearch }),
      ...modelMetadataInput(body),
    };
  }
  exactKeys(body, [
    "name", "type", "baseUrl", "credentialLabel", "credentialSecret", "alias", "upstreamModel", "capabilities", "cursorMaxMode",
    ...(type === "openai_chat_completions" ? ["chatCompatibility"] : []),
  ], "body");
  const baseUrl = optionalString(body.baseUrl, "baseUrl");
  const chatCompatibility = type === "openai_chat_completions"
    ? optionalString(body.chatCompatibility, "chatCompatibility")
    : undefined;
  if (chatCompatibility !== undefined && chatCompatibility !== "kimi_preserved_thinking") {
    throw new AppError("chatCompatibility is invalid", 400);
  }
  return {
    ...common,
    type,
    ...(baseUrl ? { baseUrl } : {}),
    credentialLabel: string(body.credentialLabel, "credentialLabel"),
    credentialSecret: string(body.credentialSecret, "credentialSecret"),
    ...(chatCompatibility ? { chatCompatibility } : {}),
    ...modelMetadataInput(body),
  };
}

function editProviderInput(value: unknown): EditProviderInput {
  const input = object(value, "input");
  exactKeys(input, ["name", "codexHome", "baseUrl", "nativeWebSearch"], "input");
  const name = optionalString(input.name, "input.name");
  const codexHome = optionalString(input.codexHome, "input.codexHome");
  const baseUrl = optionalString(input.baseUrl, "input.baseUrl");
  const nativeWebSearch = optionalBoolean(input.nativeWebSearch, "input.nativeWebSearch");
  return {
    ...(name ? { name } : {}),
    ...(codexHome ? { codexHome } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(nativeWebSearch === undefined ? {} : { nativeWebSearch }),
  };
}

function addModelInput(value: unknown): AddModelInput {
  const input = object(value, "input");
  exactKeys(input, ["alias", "upstreamModel", "reasoningEffort", "chatCompatibility", "capabilities", "cursorMaxMode"], "input");
  const reasoningEffort = optionalString(input.reasoningEffort, "input.reasoningEffort");
  const chatCompatibility = optionalString(input.chatCompatibility, "input.chatCompatibility");
  if (chatCompatibility !== undefined && chatCompatibility !== "kimi_preserved_thinking") {
    throw new AppError("input.chatCompatibility is invalid", 400);
  }
  return {
    alias: string(input.alias, "input.alias"),
    upstreamModel: string(input.upstreamModel, "input.upstreamModel"),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(chatCompatibility ? { chatCompatibility } : {}),
    ...modelMetadataInput(input),
  };
}

function editModelInput(value: unknown): EditModelInput {
  const input = object(value, "input");
  exactKeys(input, ["capabilities", "cursorMaxMode"], "input");
  const cursorMaxMode = optionalBoolean(input.cursorMaxMode, "input.cursorMaxMode");
  return {
    ...(input.capabilities === undefined
      ? {}
      : { capabilities: input.capabilities === null ? null : modelCapabilities(input.capabilities, "input.capabilities") }),
    ...(cursorMaxMode === undefined ? {} : { cursorMaxMode }),
  };
}

function modelMetadataInput(value: JsonObject): { capabilities?: ModelCapabilities; cursorMaxMode?: boolean } {
  const cursorMaxMode = optionalBoolean(value.cursorMaxMode, "cursorMaxMode");
  return {
    ...(value.capabilities === undefined ? {} : { capabilities: modelCapabilities(value.capabilities, "capabilities") }),
    ...(cursorMaxMode === undefined ? {} : { cursorMaxMode }),
  };
}

function modelCapabilities(value: unknown, name: string): ModelCapabilities {
  const capabilities = object(value, name);
  exactKeys(capabilities, ["contextWindowTokens", "maxOutputTokens", "source", "verifiedAt"], name);
  if (!Number.isSafeInteger(capabilities.contextWindowTokens)) throw new AppError(`${name}.contextWindowTokens must be an integer`, 400);
  if (capabilities.maxOutputTokens !== undefined && !Number.isSafeInteger(capabilities.maxOutputTokens)) {
    throw new AppError(`${name}.maxOutputTokens must be an integer`, 400);
  }
  const source = enumValue(capabilities.source, `${name}.source`, MODEL_CAPABILITY_SOURCES);
  return {
    contextWindowTokens: capabilities.contextWindowTokens as number,
    ...(capabilities.maxOutputTokens === undefined ? {} : { maxOutputTokens: capabilities.maxOutputTokens as number }),
    source,
    verifiedAt: string(capabilities.verifiedAt, `${name}.verifiedAt`),
  };
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 500);
}

function waitForTermination(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      process.removeListener("SIGINT", done);
      process.removeListener("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}

function appHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Cursor Codex Local</title>
  <style nonce="${nonce}">
    :root{--bg:#f4f5f7;--surface:#fff;--surface-2:#fafbfc;--line:#e3e6ea;--line-soft:#edeff2;--text:#1c2330;--text-2:#5a6474;--text-3:#8a93a3;--accent:#2563eb;--accent-soft:#eff4fe;--accent-line:#c7d9fb;--ok:#15803d;--ok-soft:#edf7f0;--ok-line:#bfe3cb;--warn:#b45309;--warn-soft:#fdf4e7;--warn-line:#f0ddb8;--bad:#b91c1c;--bad-soft:#fdeeee;--bad-line:#f3c8c8;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;--r:.6rem;--shadow:0 1px 2px #1c23300d,0 1px 3px #1c23300a}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
    code{font-family:var(--mono);font-size:.9em;background:var(--surface-2);border:1px solid var(--line);border-radius:.3rem;padding:.05em .35em}
    header.top{background:var(--surface);border-bottom:1px solid var(--line);padding:.9rem 1.6rem;display:flex;align-items:center;gap:1rem;position:sticky;top:0;z-index:20}
    .top .mark{width:1.7rem;height:1.7rem;border-radius:.45rem;background:var(--accent);color:#fff;display:grid;place-items:center;font:700 .78rem var(--mono);flex:none}
    .top h1{font-size:.98rem;margin:0;font-weight:650;letter-spacing:-.01em}
    .top .sub{color:var(--text-3);font-size:.78rem;margin:0}
    .top-spacer{flex:1}
    #status-pill{display:inline-flex;align-items:center;gap:.45rem;font-size:.8rem;font-weight:600;padding:.32rem .7rem;border-radius:2rem;border:1px solid var(--line);background:var(--surface-2);color:var(--text-2);max-width:34rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #status-pill::before{content:"";width:.45rem;height:.45rem;border-radius:50%;background:var(--ok);flex:none}
    #status-pill.error{color:var(--bad);border-color:var(--bad-line);background:var(--bad-soft)}
    #status-pill.error::before{background:var(--bad)}
    .layout{display:grid;grid-template-columns:23rem 1fr;gap:1.4rem;max-width:80rem;margin:0 auto;padding:1.4rem 1.6rem 4rem;align-items:start}
    .rail{display:grid;gap:1.4rem;position:sticky;top:4.4rem}
    .main{display:grid;gap:1.4rem;min-width:0}
    .panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow);overflow:hidden}
    .panel-head{padding:.85rem 1.1rem;border-bottom:1px solid var(--line-soft);display:flex;align-items:center;justify-content:space-between;gap:.8rem}
    .panel-head h2{margin:0;font-size:.82rem;font-weight:650;letter-spacing:-.005em}
    .panel-head .hint{font-size:.74rem;color:var(--text-3)}
    .panel-body{padding:1.1rem}
    .panel-body.tight{padding:0}
    .stat-row{display:grid;grid-template-columns:repeat(3,1fr);border-bottom:1px solid var(--line-soft)}
    .stat{padding:.9rem 1.1rem;border-right:1px solid var(--line-soft)}
    .stat:last-child{border-right:0}
    .stat .k{font-size:.68rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3);font-weight:650}
    .stat .v{font-size:1.3rem;font-weight:700;letter-spacing:-.03em;margin-top:.15rem}
    .stat .v .u{font-size:.78rem;font-weight:500;color:var(--text-3)}
    .pill{display:inline-flex;align-items:center;gap:.35rem;font-size:.68rem;font-weight:650;text-transform:uppercase;letter-spacing:.04em;padding:.18em .55em;border-radius:2rem;border:1px solid}
    .pill.ok{color:var(--ok);background:var(--ok-soft);border-color:var(--ok-line)}
    .pill.warn{color:var(--warn);background:var(--warn-soft);border-color:var(--warn-line)}
    .pill.bad{color:var(--bad);background:var(--bad-soft);border-color:var(--bad-line)}
    .pill.neutral{color:var(--text-2);background:var(--surface-2);border-color:var(--line)}
    .kv{display:grid;grid-template-columns:auto 1fr;gap:.35rem 1rem;font-size:.83rem}
    .kv dt{color:var(--text-3);font-weight:550}
    .kv dd{margin:0;overflow-wrap:anywhere;text-align:right;font-weight:500}
    .kv dd.mono{font-family:var(--mono);font-size:.78rem}
    .banner{margin:0 1.1rem 1rem;border-radius:.5rem;padding:.65rem .85rem;font-size:.82rem;border:1px solid;display:flex;gap:.6rem;align-items:flex-start}
    .banner.ok{background:var(--ok-soft);border-color:var(--ok-line);color:#0f5132}
    .banner.warn{background:var(--warn-soft);border-color:var(--warn-line);color:#7a4a06}
    .banner.bad{background:var(--bad-soft);border-color:var(--bad-line);color:#8a1d1d}
    .banner.neutral{background:var(--accent-soft);border-color:var(--accent-line);color:#1e3f8f}
    .actions{display:flex;flex-wrap:wrap;gap:.5rem}
    button{font:inherit;font-size:.8rem;font-weight:600;padding:.42rem .8rem;border-radius:.45rem;border:1px solid var(--line);background:var(--surface);color:var(--text);cursor:pointer;box-shadow:var(--shadow)}
    button:hover:not(:disabled){border-color:#b9c2cf;background:var(--surface-2)}
    button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
    button.primary:hover:not(:disabled){background:#1d55d0;border-color:#1d55d0}
    button.ghost{box-shadow:none;background:transparent}
    button.danger{color:var(--bad)}
    button.danger:hover:not(:disabled){border-color:var(--bad-line);background:var(--bad-soft)}
    button:disabled{cursor:default;opacity:.45;box-shadow:none}
    button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    button.sm{padding:.28rem .6rem;font-size:.74rem;box-shadow:none}
    .provider{border-bottom:1px solid var(--line-soft)}
    .provider:last-child{border-bottom:0}
    .provider-main{padding:.9rem 1.1rem;display:grid;gap:.55rem;cursor:pointer;user-select:none}
    .provider-main:hover{background:var(--surface-2)}
    .provider-top{display:flex;align-items:center;gap:.6rem}
    .provider-top .name{font-weight:650;font-size:.9rem;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .provider-meta{display:flex;gap:.5rem;align-items:center;font-size:.74rem;color:var(--text-3);flex-wrap:wrap}
    .provider-meta .type{font-weight:600;color:var(--text-2)}
    .provider-detail{border-top:1px solid var(--line-soft);padding:.9rem 1.1rem;background:var(--surface-2);display:grid;gap:.9rem}
    .provider-detail h4{margin:0 0 .4rem;font-size:.68rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3);font-weight:650}
    .model-line{display:flex;align-items:center;gap:.5rem;padding:.3rem 0;font-size:.8rem}
    .model-line .alias{font-family:var(--mono);font-size:.76rem;font-weight:600}
    .model-line .arrow{color:var(--text-3)}
    .model-line .up{font-family:var(--mono);font-size:.74rem;color:var(--text-2)}
    .model-line .hidden-tag{font-size:.66rem;color:var(--text-3)}
    .model-line .spacer{flex:1}
    .cred-line{display:flex;align-items:center;gap:.5rem;padding:.28rem 0;font-size:.8rem}
    .cred-line .label{font-weight:600}
    .cred-line .cid{font-family:var(--mono);font-size:.72rem;color:var(--text-3)}
    .cred-line .spacer{flex:1}
    .inline-form{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center}
    .empty{padding:1.6rem 1.1rem;text-align:center;color:var(--text-3);font-size:.83rem;display:grid;gap:.6rem;justify-items:center}
    form{display:grid;gap:.6rem}
    .form-grid{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
    .form-grid .full{grid-column:1/-1}
    label{display:grid;gap:.25rem;font-size:.72rem;font-weight:600;color:var(--text-2)}
    input,select{font:inherit;font-size:.82rem;padding:.42rem .6rem;border-radius:.45rem;border:1px solid var(--line);background:var(--surface);color:var(--text)}
    input:focus,select:focus{border-color:var(--accent);outline:none}
    input::placeholder{color:var(--text-3)}
    input[type="checkbox"]{width:.95rem;height:.95rem;accent-color:var(--accent)}
    .check{display:flex;align-items:center;gap:.45rem;font-size:.8rem;color:var(--text);font-weight:500;padding-top:.4rem}
    .form-actions{display:flex;gap:.45rem;justify-content:flex-end;margin-top:.2rem}
    .tabs{display:flex;border-bottom:1px solid var(--line-soft);background:var(--surface-2)}
    .tabs button{flex:1;border:0;border-radius:0;box-shadow:none;background:transparent;padding:.6rem;font-size:.76rem;font-weight:650;color:var(--text-3);border-bottom:2px solid transparent}
    .tabs button.active{color:var(--accent);border-bottom-color:var(--accent);background:var(--surface)}
    table{border-collapse:collapse;width:100%;font-size:.78rem}
    th{font-size:.66rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3);font-weight:650;text-align:left;padding:.5rem .9rem;border-bottom:1px solid var(--line);background:var(--surface-2)}
    td{padding:.55rem .9rem;border-bottom:1px solid var(--line-soft);vertical-align:top;overflow-wrap:anywhere}
    tbody tr:last-child td{border-bottom:0}
    tbody tr:hover{background:var(--surface-2)}
    td .mono{font-family:var(--mono);font-size:.72rem;color:var(--text-2)}
    td.num{font-variant-numeric:tabular-nums;text-align:right}
    .toast-wrap{position:fixed;bottom:1.2rem;right:1.2rem;display:grid;gap:.5rem;z-index:50;max-width:24rem}
    .toast{background:#1c2330;color:#fff;border-radius:.5rem;padding:.6rem .9rem;font-size:.8rem;box-shadow:0 4px 12px #0003;display:flex;gap:.5rem;align-items:flex-start;animation:slide-in .18s ease-out}
    .toast.error{background:var(--bad)}
    @keyframes slide-in{from{transform:translateY(.5rem);opacity:0}to{transform:none;opacity:1}}
    .muted{color:var(--text-3)}
    .section-note{font-size:.74rem;color:var(--text-3);padding:0 1.1rem .8rem;margin:0}
    @media(max-width:64rem){.layout{grid-template-columns:1fr}.rail{position:static}.stat .v{font-size:1.1rem}}
    @media(max-width:40rem){.form-grid{grid-template-columns:1fr}.stat-row{grid-template-columns:1fr 1fr}table{display:block;overflow-x:auto}}
    @media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
  </style>
</head>
<body>
  <header class="top">
    <span class="mark">CCL</span>
    <div>
      <h1>Cursor Codex Local</h1>
      <p class="sub">Local bridge console</p>
    </div>
    <span class="top-spacer"></span>
    <span id="status-pill" role="status" aria-live="polite">Loading…</span>
  </header>
  <div class="layout">
    <div class="rail">
      <section class="panel" aria-labelledby="routing-head">
        <div class="panel-head"><h2 id="routing-head">Routing & providers</h2><button class="sm" data-action="show-add">+ Add</button></div>
        <div class="panel-body tight"><div id="providers"></div></div>
      </section>
      <section class="panel" aria-labelledby="editor-head" id="editor-panel" hidden>
        <div class="panel-head"><h2 id="editor-head">Editor</h2><button class="sm ghost" data-action="hide-editor">Close</button></div>
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="add" class="active">Add provider</button>
          <button role="tab" data-tab="credential">Credential</button>
          <button role="tab" data-tab="model">Model</button>
          <button role="tab" data-tab="model-edit">Model settings</button>
        </div>
        <div class="panel-body">
          <form id="provider-add" data-tabpanel="add">
            <div class="form-grid">
              <label class="full">Name<input name="name" required maxlength="128" placeholder="Personal Codex"></label>
              <label class="full">Type<select name="type"><option value="codex_subscription">Codex subscription</option><option value="openai_responses">OpenAI Responses</option><option value="openai_chat_completions">OpenAI Chat Completions</option></select></label>
              <label class="full"><span data-location-label>Base URL / Codex home</span><input name="location" required></label>
              <label>Public alias<input name="alias" required></label>
              <label>Upstream model<input name="upstreamModel" required></label>
              <label data-codex-only>Fixed Codex effort<input name="reasoningEffort"></label>
              <label data-openai-only>Credential label<input name="credentialLabel" value="Primary"></label>
              <label class="full" data-openai-only>API credential<input name="credentialSecret" type="password" autocomplete="off"></label>
              <label class="full" data-chat-only>Chat compatibility<select name="chatCompatibility"><option value="">Standard</option><option value="kimi_preserved_thinking">Kimi preserved thinking</option></select></label>
              <label class="check full" data-codex-only><input name="nativeWebSearch" type="checkbox"><span>Codex native web search</span></label>
            </div>
            <div class="form-actions"><button class="primary" type="submit">Add provider</button></div>
          </form>
          <form id="provider-edit" data-tabpanel="edit" hidden>
            <div class="form-grid">
              <label class="full">Provider<input name="provider" required readonly data-edit-provider></label>
              <label>New name<input name="name"></label>
              <label data-openai-edit>Base URL<input name="baseUrl"></label>
              <label data-codex-edit>Codex home<input name="codexHome"></label>
              <label>Native search<select name="nativeWebSearch"><option value="">Unchanged</option><option value="true">On</option><option value="false">Off</option></select></label>
            </div>
            <div class="form-actions"><button class="primary" type="submit">Save changes</button></div>
          </form>
          <form id="credential-set" data-tabpanel="credential">
            <div class="form-grid">
              <label class="full">Provider<select name="provider" required data-provider-picker></select></label>
              <label>Credential ID (blank to add)<input name="credentialId"></label>
              <label>Label<input name="label"></label>
              <label class="full">API credential<input name="secret" type="password" autocomplete="off" required></label>
            </div>
            <div class="form-actions"><button class="primary" type="submit">Add or replace credential</button></div>
          </form>
          <form id="model-add" data-tabpanel="model">
            <div class="form-grid">
              <label class="full">Provider<select name="provider" required data-provider-picker></select></label>
              <label>Public alias<input name="alias" required></label>
              <label>Upstream model<input name="upstreamModel" required></label>
              <label>Fixed Codex effort<input name="reasoningEffort"></label>
              <label>Chat compatibility<select name="chatCompatibility"><option value="">Standard</option><option value="kimi_preserved_thinking">Kimi preserved thinking</option></select></label>
            </div>
            <div class="form-actions"><button class="primary" type="submit">Add model</button></div>
          </form>
          <form id="model-edit" data-tabpanel="model-edit" hidden>
            <div class="form-grid">
              <label class="full">Public alias<input name="alias" required readonly></label>
              <label>Context window tokens<input name="contextWindowTokens" inputmode="numeric" placeholder="1000000"></label>
              <label>Maximum output tokens<input name="maxOutputTokens" inputmode="numeric" placeholder="optional"></label>
              <label>Capability source<select name="source"><option value="live_probe">Live probe</option><option value="provider_documented">Provider documented</option><option value="operator_override">Operator override</option></select></label>
              <label>Verified date<input name="verifiedAt" type="date"></label>
              <label class="check full"><input name="cursorMaxMode" type="checkbox"><span>Request Cursor Max Mode when this is the default model</span></label>
              <label class="check full"><input name="clearCapabilities" type="checkbox"><span>Clear capability metadata and disable Cursor Max Mode</span></label>
            </div>
            <p class="muted" style="font-size:.74rem">Cursor currently caps custom models at 200K even with this private Max Mode flag. The bridge synchronizes the flag for compatibility, but cannot raise Cursor's client-managed context limit.</p>
            <div class="form-actions"><button class="primary" type="submit">Save model settings</button></div>
          </form>
        </div>
      </section>
      <section class="panel" aria-labelledby="runtime-head">
        <div class="panel-head"><h2 id="runtime-head">Proxy key</h2></div>
        <div class="panel-body">
          <p class="muted" style="margin-top:0;font-size:.78rem">Authorizes local clients against the bridge. Rotate or revoke if it may have leaked.</p>
          <div class="actions">
            <button class="sm" data-action="key-copy">Copy</button>
            <button class="sm" data-action="key-rotate">Rotate</button>
            <button class="sm danger" data-action="key-revoke">Revoke</button>
          </div>
          <p class="muted" style="font-size:.74rem;margin-bottom:0">Activate / uninstall run in terminal: <code>bun run activate</code>, <code>cursor-codex-local uninstall</code>.</p>
        </div>
      </section>
    </div>
    <div class="main">
      <section class="panel" aria-labelledby="health-head" id="cursor-controls">
        <div class="panel-head">
          <h2 id="health-head">Bridge health</h2>
          <div class="actions" style="margin:0">
            <button class="sm" data-action="cursor-refresh">Refresh</button>
            <button class="sm" data-action="mode-builtins">Use built-ins</button>
            <button class="sm primary" data-action="cursor-apply">Use local bridge</button>
          </div>
        </div>
        <div class="stat-row" id="stat-row"></div>
        <div id="cursor-banner"></div>
        <div class="panel-body">
          <dl class="kv" id="cursor-kv"></dl>
        </div>
      </section>
      <section class="panel" aria-labelledby="activity-head">
        <div class="panel-head"><h2 id="activity-head">Recent activity</h2><span class="hint">Safe telemetry only — prompts and content never shown</span></div>
        <div class="panel-body tight"><div id="activity"></div></div>
      </section>
      <section class="panel" aria-labelledby="telemetry-head">
        <div class="panel-head"><h2 id="telemetry-head">Usage & endpoints</h2></div>
        <div class="panel-body"><dl class="kv" id="overview"></dl></div>
      </section>
    </div>
  </div>
  <div class="toast-wrap" id="toasts"></div>
  <script nonce="${nonce}">
    (()=>{'use strict';const statusPill=document.querySelector('#status-pill');let snapshot=null;let expandedProvider=null;const testResults={};
    const say=(message,error=false)=>{statusPill.textContent=message;statusPill.className=error?'error':''};
    const toast=(message,error=false)=>{const wrap=document.querySelector('#toasts');const item=document.createElement('div');item.className='toast'+(error?' error':'');item.textContent=message;wrap.append(item);setTimeout(()=>item.remove(),error?6000:4000);say(message,error)};
    const api=async(path,body)=>{const response=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});const value=await response.json();if(!response.ok)throw new Error(value.error?.message||'Request failed');return value};
    const el=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node};
    const hiddenAliases=(provider,model)=>provider.type==='codex_subscription'&&model.alias==='ccl-gpt-5.6-sol-max'&&model.upstreamModel==='gpt-5.6-sol'&&model.reasoningEffort==='max'?['ccl-gpt-5.6-sol','gpt-5.6-sol','ccl/gpt-5.6-sol']:provider.type==='openai_chat_completions'&&model.alias==='ccl-kimi-k3'&&model.upstreamModel==='cline-pass/kimi-k3'?['cline-pass/kimi-k3']:[];
    const typeLabel=type=>type==='codex_subscription'?'Codex':type==='openai_responses'?'OpenAI Responses':'OpenAI Chat';
    const stat=(host,label,value,unit)=>{const box=el('div','stat');box.append(el('div','k',label));const v=el('div','v',String(value));if(unit)v.append(el('span','u',' '+unit));box.append(v);host.append(box)};
    const kv=(host,label,value,mono)=>{host.append(el('dt',null,label));host.append(el('dd',mono?'mono':null,value))};
    const runtimeFor=id=>snapshot.runtime?.providers?.find(p=>p.id===id);
    const renderStats=runtime=>{const host=document.querySelector('#stat-row');host.replaceChildren();const t=runtime?.telemetry;const cursor=snapshot.cursor;const ready=runtime?.providers?.filter(p=>p.ready).length||0;stat(host,'Daemon',runtime?.status||'not running');stat(host,'Cursor',cursor?.synchronized?'synced':cursor?.available?'needs apply':'unavailable');stat(host,'Providers ready',ready+'/'+snapshot.config.providers.length);stat(host,'In flight',runtime?.inFlightRequests||0);stat(host,'Responses',(t?.completedResponses||0).toLocaleString()+' / '+(t?.terminalRequests??t?.completedResponses??0).toLocaleString()+' terminal');stat(host,'Tokens in/out',((t?.inputTokens||0)/1000).toFixed(0)+'k / '+((t?.outputTokens||0)/1000).toFixed(0)+'k')};
    const renderCursor=runtime=>{const cursor=snapshot.cursor;const banner=document.querySelector('#cursor-banner');banner.replaceChildren();const state=cursor?.synchronized?'ok':cursor?.available?'warn':'bad';const box=el('p','banner '+state);box.textContent=cursor?.synchronized?'Cursor is using the active bridge. Tunnel recovery is applied automatically once no bridge request is active.':cursor?.available?'Cursor settings are stale — it is protected with custom API mode off. Use "Use local bridge" to repair; later tunnel rotations are handled automatically.':cursor?.reason||'Cursor configuration is unavailable.';banner.append(box);const host=document.querySelector('#cursor-kv');host.replaceChildren();kv(host,'Mode',runtime?.customApiMode?'Local providers':'Cursor built-ins');kv(host,'Active bridge URL',cursor?.expectedBaseUrl||'unavailable',true);kv(host,'Saved Cursor URL',cursor?.configuredBaseUrl||'unavailable',true);kv(host,'Custom OpenAI mode',cursor?.useOpenAIKey===true?'Enabled':cursor?.useOpenAIKey===false?'Disabled':'Unavailable');kv(host,'Default selection',(cursor?.defaultModel||'none')+(cursor?.defaultSelected?' (selected)':' (not selected)'));kv(host,'Cursor Max Mode',cursor?.configuredMaxMode==null?'Unavailable':(cursor.configuredMaxMode?'Enabled':'Disabled')+(cursor.configuredMaxMode===cursor.expectedMaxMode?'':' · expected '+(cursor.expectedMaxMode?'enabled':'disabled')));const missing=cursor?.missingModels;if(missing?.length)kv(host,'Missing in Cursor',missing.join(', '));const apply=document.querySelector('[data-action="cursor-apply"]');apply.disabled=!cursor?.available||cursor?.synchronized;apply.textContent=cursor?.synchronized?'Cursor synced':'Use local bridge'};
    const percentile=(values,p)=>{if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*p)-1)]};
    const renderOverview=runtime=>{const host=document.querySelector('#overview');host.replaceChildren();const t=runtime?.telemetry;const quota=runtime?.rateLimit;const qp=quota&&(runtime?.providers||[]).find(p=>p.id===quota.providerId);const records=t?.recentResponses||[];const last=t?.lastResponse;const completed=records.filter(r=>(r.terminalOutcome||'completed')==='completed');const latencies=completed.map(r=>r.elapsedMs);const run=last?.runNumber==null?[]:records.filter(r=>r.runNumber===last.runNumber);const runCompleted=run.filter(r=>(r.terminalOutcome||'completed')==='completed');const runInput=runCompleted.reduce((sum,r)=>sum+(r.usage?.prompt_tokens||0),0);const runPeak=Math.max(0,...runCompleted.map(r=>r.usage?.prompt_tokens||0));const runBytes=run.reduce((sum,r)=>sum+(r.requestBytes||0),0);const branches=new Set(run.map(r=>r.branchNumber).filter(Number.isFinite));const context=last?.contextWindowTokens&&last.usage?Math.round(last.usage.prompt_tokens/last.contextWindowTokens*1000)/10:null;const costKnown=(t?.providerCostResponses||0)>0;kv(host,'Local endpoint',runtime?.port?'http://127.0.0.1:'+runtime.port+'/v1':'unavailable',true);kv(host,'Tunnel endpoint',runtime?.tunnelUrl?runtime.tunnelUrl+'/v1':'not active',true);kv(host,'Build',runtime?.buildId||'unavailable',true);kv(host,'Default model',snapshot.config.defaultModel||'none',true);kv(host,'Request outcomes','completed '+(t?.completedResponses||0)+' · aborted '+(t?.clientAbortedRequests||0)+' · request errors '+(t?.requestErrorResponses||0)+' · upstream errors '+(t?.upstreamErrorResponses||0)+' · terminal '+(t?.terminalRequests??t?.completedResponses??0));kv(host,'Request bytes',(t?.requestBytes||0).toLocaleString());kv(host,'Tokens','in '+(t?.inputTokens||0).toLocaleString()+' · cached '+(t?.cacheUsageResponses?(t.cachedTokens||0).toLocaleString():'unavailable')+' · out '+(t?.outputTokens||0).toLocaleString()+' · reasoning '+(t?.reasoningUsageResponses?(t.reasoningTokens||0).toLocaleString():'unavailable'));kv(host,'Provider cost',costKnown&&typeof t?.providerCost==='number'?t.providerCost.toFixed(6):'unavailable (provider did not report cost)');kv(host,'Tools / search','calls '+(t?.clientToolCalls||0)+' · results '+(t?.clientToolResults||0)+' · web '+(t?.webSearchCalls||0)+' · citations '+(t?.urlCitations||0));kv(host,'Latency distribution',latencies.length?'p50 '+Math.round(percentile(latencies,.5))+' ms · p95 '+Math.round(percentile(latencies,.95))+' ms · max '+Math.round(Math.max(...latencies))+' ms':'unavailable');kv(host,'Latest latency',last?Math.round(last.elapsedMs)+' ms'+(last.firstOutputMs==null?' · first output unavailable':' · first output '+Math.round(last.firstOutputMs)+' ms'):'none');kv(host,'Latest context',last?.usage?(last.usage.prompt_tokens.toLocaleString()+(last.contextWindowTokens?' / '+last.contextWindowTokens.toLocaleString()+(context==null?'':' · '+context+'%'):' / limit unavailable')):'unavailable');kv(host,'Latest run',run.length?'run '+last.runNumber+' · '+branches.size+' branch'+(branches.size===1?'':'es')+' · '+run.length+' terminal requests · '+runInput.toLocaleString()+' cumulative input · '+runPeak.toLocaleString()+' peak · '+(runPeak?Math.round(runInput/runPeak*10)/10:0)+'× amplification · '+runBytes.toLocaleString()+' request bytes':'unavailable');kv(host,'Upstream attempts','failed '+(t?.failedUpstreamAttempts||0));kv(host,'Latest quota',quota?(qp?.name||quota.providerType||'provider')+' / '+(quota.limitName||'primary')+': '+quota.primary.usedPercent+'% used':'unavailable');if(runtime?.lastError)kv(host,'Latest safe error',runtime.lastError)};
    const renderProviders=runtime=>{const host=document.querySelector('#providers');host.replaceChildren();const providers=snapshot.config.providers;if(!providers.length){const empty=el('div','empty');empty.append(el('p',null,'No providers yet.'));const b=el('button','sm primary','Add your first provider');b.dataset.action='show-add';empty.append(b);host.append(empty);return}for(const provider of providers){const state=runtimeFor(provider.id);const card=el('div','provider');const main=el('div','provider-main');const top=el('div','provider-top');top.append(el('span','name',provider.name));const ready=state?state.ready:null;top.append(el('span','pill '+(ready===true?'ok':ready===false?'bad':'neutral'),state?(state.ready?'ready':'unready'):'unknown'));main.append(top);const meta=el('div','provider-meta');meta.append(el('span','type',typeLabel(provider.type)));meta.append(el('span',null,provider.models.length+' model'+(provider.models.length===1?'':'s')));if(provider.models.some(m=>m.alias===snapshot.config.defaultModel))meta.append(el('span','pill neutral','default route'));if(state&&!state.ready&&state.reason)meta.append(el('span',null,state.reason));const test=testResults[provider.id];if(test)meta.append(el('span',null,test));main.append(meta);main.addEventListener('click',()=>{expandedProvider=expandedProvider===provider.id?null:provider.id;renderProviders(snapshot.runtime)});card.append(main);if(expandedProvider===provider.id)card.append(providerDetail(provider,state));host.append(card)}};
    const providerDetail=(provider,state)=>{const detail=el('div','provider-detail');const actions=el('div','actions');actions.style.margin='0';const mk=(label,action,cls)=>{const b=el('button','sm'+(cls?' '+cls:''),label);b.dataset.providerAction=action;b.dataset.provider=provider.id;return b};actions.append(mk('Test','test'));if(provider.type!=='codex_subscription')actions.append(mk('+ Credential','add-cred'));actions.append(mk('+ Model','add-model'));actions.append(mk('Edit','edit'));if(provider.models.some(m=>m.alias!==snapshot.config.defaultModel))actions.append(mk('Set default','set-default'));actions.append(mk('Remove','remove','danger'));detail.append(actions);if(provider.models.length){const block=el('div');block.append(el('h4',null,'Models'));for(const model of provider.models){const line=el('div','model-line');line.append(el('span','alias',model.alias));line.append(el('span','arrow','→'));line.append(el('span','up',model.upstreamModel));const hidden=hiddenAliases(provider,model);if(hidden.length)line.append(el('span','hidden-tag','hidden: '+hidden.join(', ')));if(model.capabilities)line.append(el('span','hidden-tag',model.capabilities.contextWindowTokens.toLocaleString()+' ctx · '+model.capabilities.source+' '+model.capabilities.verifiedAt));if(model.cursorMaxMode)line.append(el('span','pill neutral','Cursor Max'));line.append(el('span','spacer'));if(model.alias===snapshot.config.defaultModel)line.append(el('span','pill ok','default'));const settings=el('button','sm ghost','Settings');settings.dataset.modelAction='edit';settings.dataset.alias=model.alias;line.append(settings);if(model.alias!==snapshot.config.defaultModel){const rm=el('button','sm ghost danger','Remove');rm.dataset.modelAction='remove';rm.dataset.alias=model.alias;line.append(rm)}block.append(line)}detail.append(block)}if(provider.type==='codex_subscription'){const block=el('div');block.append(el('h4',null,'Codex home'));const line=el('div','cred-line');line.append(el('span','cid',provider.codexHome));block.append(line);detail.append(block)}else{const block=el('div');block.append(el('h4',null,'Credentials ('+(state?.availableCredentials??provider.credentials.length)+'/'+(state?.totalCredentials??provider.credentials.length)+' available)'));if(!provider.credentials.length)block.append(el('p','muted','No credentials.'));for(const cred of provider.credentials){const line=el('div','cred-line');line.append(el('span','label',cred.label));line.append(el('span','cid',cred.id));line.append(el('span','spacer'));const rm=el('button','sm ghost danger','Remove');rm.dataset.credentialAction='remove';rm.dataset.provider=provider.id;rm.dataset.credentialId=cred.id;line.append(rm);block.append(line)}detail.append(block)}return detail};
    const renderActivity=runtime=>{const host=document.querySelector('#activity');host.replaceChildren();const records=runtime?.telemetry?.recentResponses||[];if(!records.length){host.append(el('p','empty','No terminal requests recorded.'));return}const names=new Map(snapshot.config.providers.map(p=>[p.id,p.name]));const table=el('table');table.innerHTML='<thead><tr><th>Time / run</th><th>Model</th><th>Outcome / attempts</th><th class="num">Tokens (in/out)</th><th class="num">Cached</th><th class="num">Tools/results</th><th class="num">Latency / TTFT</th></tr></thead>';const body=el('tbody');for(const r of [...records].reverse()){const row=el('tr');const time=el('td');time.append(el('span','mono',new Date(r.observedAt).toLocaleTimeString()));if(r.runNumber!=null)time.append(el('div','mono','run '+r.runNumber+' · branch '+(r.branchNumber||1)+' · req '+r.requestNumber));row.append(time);const model=el('td');model.append(el('div',null,(names.get(r.providerId)||r.providerType||'unknown')));model.append(el('span','mono',r.model+' → '+r.upstreamModel));if(r.contextWindowTokens)model.append(el('div','mono',(r.usage?Math.round(r.usage.prompt_tokens/r.contextWindowTokens*1000)/10+'% of ':'')+r.contextWindowTokens.toLocaleString()));row.append(model);const attempts=r.upstreamAttempts||[];const failed=attempts.filter(a=>a.outcome!=='succeeded'&&a.outcome!=='fallback');const tr=el('td');tr.append(el('span','mono',(r.terminalOutcome||'completed')+' · '+(r.transport||'no transport')+(r.errorCode?' · '+r.errorCode:'')+(r.httpFallbackReason?' · fb:'+r.httpFallbackReason:'')));tr.append(el('div','mono',attempts.length+' attempt'+(attempts.length===1?'':'s')+(failed.length?' · '+failed.map(a=>(a.credentialPosition?'key '+a.credentialPosition+' ':'')+(a.status||a.outcome)).join(', '):'')));row.append(tr);const u=r.usage;row.append(el('td','num',u?(u.prompt_tokens.toLocaleString()+' / '+u.completion_tokens.toLocaleString()):'—'));row.append(el('td','num',u?.prompt_tokens_details?.cached_tokens===undefined?'—':u.prompt_tokens_details.cached_tokens.toLocaleString()));row.append(el('td','num',r.output.clientToolCalls+' / '+r.clientToolResults));row.append(el('td','num',Math.round(r.elapsedMs)+' ms / '+(r.firstOutputMs==null?'—':Math.round(r.firstOutputMs)+' ms')));body.append(row)}table.append(body);host.append(table)};
    const render=()=>{const runtime=snapshot.runtime;renderStats(runtime);renderCursor(runtime);renderOverview(runtime);renderProviders(runtime);renderActivity(runtime);syncEditorVisibility();syncProviderPickers()};
    const mutationMessage=result=>{const outcome=result?.outcome||(result&&typeof result.restart==='string'?result:null);if(!outcome)return'Completed';const restart=outcome.restart==='restarted'?'Managed daemon restarted.':outcome.restart==='stopped'?'Manual daemon stopped; start it again.':'No daemon was running.';const warning=outcome.inFlightRequests>0?' '+outcome.inFlightRequests+' request'+(outcome.inFlightRequests===1?' was':'s were')+' active and received the bounded drain window.':'';return restart+warning+' Provider continuity state was cleared.'};
    const focusError=(form,message)=>{const controls=[...form.querySelectorAll('input[name],select[name]')].filter(c=>!c.disabled);const normalized=String(message).toLowerCase().replace(/[^a-z0-9]/g,'');const matches=controls.map(control=>({control,index:normalized.lastIndexOf(control.name.toLowerCase())})).filter(m=>m.index>=0).sort((l,r)=>r.index-l.index||r.control.name.length-l.control.name.length);const named=matches[0]?.control;const location=!named&&/(baseurl|codexhome|location)/.test(normalized)?controls.find(c=>c.name==='location'):null;(named||location||controls[0])?.focus()};
    const refresh=async(message)=>{snapshot=await api('/api/snapshot');render();if(message)say(message)};
    const editor=document.querySelector('#editor-panel');
    const selectTab=tab=>{for(const b of editor.querySelectorAll('[role="tab"]'))b.classList.toggle('active',b.dataset.tab===tab);for(const p of editor.querySelectorAll('[data-tabpanel]'))p.hidden=p.dataset.tabpanel!==tab};
    const showEditor=tab=>{editor.hidden=false;selectTab(tab);editor.scrollIntoView({behavior:'smooth',block:'nearest'})};
    const syncEditorVisibility=()=>{if(!snapshot.config.providers.length)editor.hidden=false};
    const syncProviderPickers=()=>{for(const picker of document.querySelectorAll('[data-provider-picker]')){const current=picker.value;picker.replaceChildren();for(const p of snapshot.config.providers){const opt=document.createElement('option');opt.value=p.id;opt.textContent=p.name;picker.append(opt)}if(current)picker.value=current}};
    const addForm=document.querySelector('#provider-add');
    const syncAddFields=()=>{const type=addForm.elements.type.value;const codex=type==='codex_subscription';const chat=type==='openai_chat_completions';for(const n of addForm.querySelectorAll('[data-codex-only]'))n.style.display=codex?'':'none';for(const n of addForm.querySelectorAll('[data-openai-only]'))n.style.display=codex?'none':'';for(const n of addForm.querySelectorAll('[data-chat-only]'))n.style.display=chat?'':'none';addForm.querySelector('[data-location-label]').textContent=codex?'Codex home path':'Base URL';addForm.elements.location.placeholder=codex?'/Users/you/.codex':'https://api.example.com/v1'};
    addForm.elements.type.addEventListener('change',syncAddFields);syncAddFields();
    editor.addEventListener('click',event=>{const tab=event.target.closest('[role="tab"]');if(tab)selectTab(tab.dataset.tab);if(event.target.closest('[data-action="hide-editor"]'))editor.hidden=true});
    let polling=false;setInterval(()=>{if(polling||document.visibilityState!=='visible')return;polling=true;api('/api/snapshot').then(value=>{snapshot=value;renderStats(snapshot.runtime);renderCursor(snapshot.runtime);renderOverview(snapshot.runtime);renderProviders(snapshot.runtime);renderActivity(snapshot.runtime)}).catch(()=>{}).finally(()=>{polling=false})},5000);
    addForm.addEventListener('submit',async event=>{event.preventDefault();const data=Object.fromEntries(new FormData(addForm));const common={name:data.name,type:data.type,alias:data.alias,upstreamModel:data.upstreamModel};const input=data.type==='codex_subscription'?{...common,codexHome:data.location,nativeWebSearch:data.nativeWebSearch==='on',...(data.reasoningEffort?{reasoningEffort:data.reasoningEffort}:{})}:{...common,baseUrl:data.location,credentialLabel:data.credentialLabel,credentialSecret:data.credentialSecret,...(data.chatCompatibility?{chatCompatibility:data.chatCompatibility}:{})};try{const result=await api('/api/provider/add',input);addForm.reset();syncAddFields();await refresh();toast('Provider added. '+mutationMessage(result))}catch(error){toast(error.message,true);focusError(addForm,error.message)}});
    const formAction=(selector,path,build)=>document.querySelector(selector).addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget;const data=Object.fromEntries(new FormData(form));try{const result=await api(path,build(data));form.reset();await refresh();toast(mutationMessage(result))}catch(error){toast(error.message,true);focusError(form,error.message)}});
    formAction('#provider-edit','/api/provider/edit',data=>({provider:data.provider,input:{...(data.name?{name:data.name}:{}),...(data.baseUrl?{baseUrl:data.baseUrl}:{}),...(data.codexHome?{codexHome:data.codexHome}:{}),...(data.nativeWebSearch?{nativeWebSearch:data.nativeWebSearch==='true'}:{})}}));
    formAction('#credential-set','/api/credential/set',data=>({provider:data.provider,secret:data.secret,...(data.credentialId?{credentialId:data.credentialId}:{}),...(data.label?{label:data.label}:{})}));
    const providerById=id=>snapshot.config.providers.find(p=>p.id===id);
    const modelByAlias=alias=>snapshot.config.providers.flatMap(p=>p.models).find(m=>m.alias===alias);
    formAction('#model-add','/api/model/add',data=>({provider:data.provider,input:{alias:data.alias,upstreamModel:data.upstreamModel,...(data.reasoningEffort?{reasoningEffort:data.reasoningEffort}:{}),...(data.chatCompatibility?{chatCompatibility:data.chatCompatibility}:{})}}));
    formAction('#model-edit','/api/model/edit',data=>({alias:data.alias,input:data.clearCapabilities==='on'?{capabilities:null,cursorMaxMode:false}:{capabilities:{contextWindowTokens:Number(data.contextWindowTokens),...(data.maxOutputTokens?{maxOutputTokens:Number(data.maxOutputTokens)}:{}),source:data.source,verifiedAt:data.verifiedAt},cursorMaxMode:data.cursorMaxMode==='on'}}));
    document.querySelector('#providers').addEventListener('click',async event=>{
      if(event.target.closest('[data-action="show-add"]')){showEditor('add');return}
      const modelButton=event.target.closest('button[data-model-action]');
      if(modelButton){if(modelButton.dataset.modelAction==='edit'){const model=modelByAlias(modelButton.dataset.alias);if(!model)return;showEditor('model-edit');const form=document.querySelector('#model-edit');form.elements.alias.value=model.alias;form.elements.contextWindowTokens.value=model.capabilities?.contextWindowTokens||'';form.elements.maxOutputTokens.value=model.capabilities?.maxOutputTokens||'';form.elements.source.value=model.capabilities?.source||'live_probe';form.elements.verifiedAt.value=model.capabilities?.verifiedAt||new Date().toISOString().slice(0,10);form.elements.cursorMaxMode.checked=model.cursorMaxMode===true;form.elements.clearCapabilities.checked=false;return}if(modelButton.dataset.confirm!=='true'){modelButton.dataset.confirm='true';modelButton.textContent='Confirm';return}try{const result=await api('/api/model/remove',{alias:modelButton.dataset.alias});await refresh();toast(mutationMessage(result))}catch(error){toast(error.message,true)}return}
      const credButton=event.target.closest('button[data-credential-action]');
      if(credButton){if(credButton.dataset.confirm!=='true'){credButton.dataset.confirm='true';credButton.textContent='Confirm';return}try{const result=await api('/api/credential/remove',{provider:credButton.dataset.provider,credentialId:credButton.dataset.credentialId});await refresh();toast(mutationMessage(result))}catch(error){toast(error.message,true)}return}
      const button=event.target.closest('button[data-provider-action]');
      if(!button)return;
      const provider=providerById(button.dataset.provider);
      const action=button.dataset.providerAction;
      try{
        if(action==='edit'){showEditor('edit');const form=document.querySelector('#provider-edit');form.elements.provider.value=provider?provider.name+' ('+provider.id+')':button.dataset.provider;form.elements.provider.dataset.ref=button.dataset.provider;const codex=provider?.type==='codex_subscription';form.querySelector('[data-codex-edit]').style.display=codex?'':'none';form.querySelector('[data-openai-edit]').style.display=codex?'none':'';return}
        if(action==='add-cred'){showEditor('credential');document.querySelector('#credential-set [data-provider-picker]').value=button.dataset.provider;return}
        if(action==='add-model'){showEditor('model');document.querySelector('#model-add [data-provider-picker]').value=button.dataset.provider;return}
        if(action==='set-default'){const model=provider.models.find(m=>m.alias!==snapshot.config.defaultModel)||provider.models[0];if(!model)return;const result=await api('/api/default/set',{alias:model.alias});await refresh();toast('Default route set to '+model.alias+'. '+mutationMessage(result));return}
        if(action==='remove'){if(button.dataset.confirm!=='true'){button.dataset.confirm='true';button.textContent='Confirm remove';return}const body={provider:button.dataset.provider};if(provider?.models.some(m=>m.alias===snapshot.config.defaultModel)){const replacement=prompt('This provider holds the default route. Replacement alias (blank to abort):');if(!replacement){button.dataset.confirm='';button.textContent='Remove';return}body.replacementDefault=replacement}const result=await api('/api/provider/remove',body);delete testResults[button.dataset.provider];await refresh();toast(mutationMessage(result));return}
        if(action==='test'){button.disabled=true;button.textContent='Testing…';const result=await api('/api/provider/test',{provider:button.dataset.provider});button.disabled=false;button.textContent='Test';testResults[button.dataset.provider]=(result.ok?'✓ ':result.limitation?'~ ':'✗ ')+result.message;renderProviders(snapshot.runtime);toast((result.ok?'Ready: ':result.limitation?'Limited: ':'Unready: ')+result.message,!result.ok&&!result.limitation);return}
      }catch(error){toast(error.message,true);button.dataset.confirm='';if(action==='remove')button.textContent='Remove'}
    });
    document.querySelector('#provider-edit').addEventListener('submit',event=>{const input=event.currentTarget.elements.provider;if(input.dataset.ref)input.value=input.dataset.ref});
    document.querySelector('#cursor-controls').addEventListener('click',async event=>{const action=event.target.closest('button')?.dataset.action;if(!action)return;try{if(action==='cursor-refresh'){await refresh('Cursor status refreshed');return}if(action==='cursor-apply'&&!confirm('Cursor will quit and reopen so its private settings cannot overwrite the active bridge URL. Continue?'))return;if(action==='cursor-apply'){const result=await api('/api/cursor/apply',{});await refresh();toast(result.message||'Completed');return}const result=await api('/api/mode',{mode:'builtins'});await refresh();toast(result.message||'Completed')}catch(error){toast(error.message,true)}});
    document.querySelector('.rail').addEventListener('click',async event=>{const action=event.target.closest('button')?.dataset.action;if(!action||!action.startsWith('key-'))return;try{if((action==='key-rotate'||action==='key-revoke')&&!confirm('This changes credentials and restarts or stops the bridge. Continue?'))return;const [,value]=action.split('-');const result=await api('/api/key/'+value,{});toast(result.message||'Completed')}catch(error){toast(error.message,true)}});
    refresh().then(()=>say('Ready')).catch(error=>say(error.message,true));})();
  </script>
</body>
</html>`;
}
