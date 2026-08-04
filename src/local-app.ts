import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { copyProxyKey, restartManagedProxy, revokeProxyKey, rotateProxyKey } from "./commands.ts";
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
import type { ModelCapabilities } from "./provider-config.ts";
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
  "/api/default/set", "/api/cursor/apply", "/api/bridge/restart", "/api/key/copy", "/api/key/rotate", "/api/key/revoke",
]);

export interface LocalAppOptions {
  controls?: ProviderControls;
  openBrowser?: boolean;
  browserLauncher?: (url: string) => Promise<void>;
  readRuntime?: () => Promise<RuntimeState | null>;
  runtimeActions?: {
    restartProxy: typeof restartManagedProxy;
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
  const runtimeActions = options.runtimeActions ?? { restartProxy: restartManagedProxy, copyProxyKey, rotateProxyKey, revokeProxyKey };
  const cursorActions = options.cursorActions ?? {
    inspect: inspectCursorConfiguration,
    apply: applyCursorConfiguration,
  };
  let operations: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = operations.then(operation, operation);
    operations = pending;
    return pending;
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
    return serialize(async () => {
      try {
      if (request.method === "GET" && url.pathname === "/api/snapshot") {
        const [config, rawRuntime] = await Promise.all([controls.config(), runtimeReader()]);
        const runtime = runtimeSnapshotForConfig(config, rawRuntime);
        const cursor = await cursorActions.inspect(config, runtime);
        return appJson({
          config,
          runtime,
          cursor,
          defaults: { codexHome: join(homedir(), ".codex") },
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
          const result = await cursorActions.apply(config, runtime);
          return appJson({
            ok: true,
            ...result,
            message: result.cursorRestarted
              ? "Cursor configuration saved and Cursor restarted with the active bridge."
              : "Cursor configuration saved. Cursor will load the active bridge when it next opens.",
          }, 200, nonce);
        }
        case "/api/bridge/restart": {
          exactKeys(body, [], "body");
          const restart = await runtimeActions.restartProxy();
          const message = restart === "restarted"
            ? "Bridge restart requested"
            : restart === "stopped"
              ? "The manually started bridge was stopped; run bun run start to activate the managed bridge"
              : "The managed bridge is unavailable; run bun run start";
          return appJson({ ok: restart === "restarted", message, restart }, restart === "restarted" ? 200 : 409, nonce);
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
    });
  };
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, maxRequestBodySize: MAX_APP_BODY_BYTES, fetch: handler });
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
  process.stdout.write(`App: ${app.origin}/\n`);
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
  exactKeys(capabilities, ["contextWindowTokens", "maxOutputTokens"], name);
  if (!Number.isSafeInteger(capabilities.contextWindowTokens)) throw new AppError(`${name}.contextWindowTokens must be an integer`, 400);
  if (capabilities.maxOutputTokens !== undefined && !Number.isSafeInteger(capabilities.maxOutputTokens)) {
    throw new AppError(`${name}.maxOutputTokens must be an integer`, 400);
  }
  return {
    contextWindowTokens: capabilities.contextWindowTokens as number,
    ...(capabilities.maxOutputTokens === undefined ? {} : { maxOutputTokens: capabilities.maxOutputTokens as number }),
    source: "operator_override",
    verifiedAt: new Date().toISOString().slice(0, 10),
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
    :root{color-scheme:light dark;--bg:#f1f3f6;--panel:#fff;--raised:#f6f8fa;--line:#dde1e7;--line-2:#c9ced7;--text:#141821;--text-2:#49525f;--muted:#6b7480;--accent:#1f5fd0;--accent-text:#fff;--accent-soft:#e9f0fd;--ok:#0f7a3d;--ok-soft:#e8f4ec;--warn:#8f5606;--warn-soft:#fbf1e0;--bad:#b8281f;--bad-soft:#fdeceb;--rc:6px;--rp:10px;--pop:0 14px 34px -10px rgb(18 22 30/.26),0 2px 6px -2px rgb(18 22 30/.1);--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
    @media(prefers-color-scheme:dark){:root{--bg:#0b0e12;--panel:#14181e;--raised:#1a1f26;--line:#252b34;--line-2:#39424f;--text:#e7eaef;--text-2:#adb6c2;--muted:#8b95a2;--accent:#7ea6ff;--accent-text:#0b0e12;--accent-soft:#182338;--ok:#4ec27c;--ok-soft:#12271c;--warn:#e0a34a;--warn-soft:#2a2013;--bad:#f4796f;--bad-soft:#2d1715;--pop:0 16px 40px -12px rgb(0 0 0/.7),0 2px 8px -2px rgb(0 0 0/.5)}}
    *{box-sizing:border-box}[hidden]{display:none!important}
    body{margin:0;min-height:100dvh;background:var(--bg);color:var(--text);font-size:13.5px;line-height:1.5;-webkit-font-smoothing:antialiased;display:grid;grid-template-columns:12.75rem minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
    button,input,select{font:inherit;color:inherit}:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
    h2,h3{letter-spacing:-.012em}p{margin:0}
    .mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
    .muted{color:var(--muted);font-size:12px}
    .lbl{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
    .bar{grid-column:1/-1;position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:.7rem;min-height:3rem;padding:.4rem .9rem;background:var(--panel);border-bottom:1px solid var(--line)}
    .brand{font-size:13px;font-weight:700;letter-spacing:-.01em;white-space:nowrap}
    .bar-actions{margin-left:auto;display:flex;gap:.35rem}
    .rail{position:sticky;top:3rem;align-self:start;max-height:calc(100dvh - 3rem);overflow:auto;display:flex;flex-direction:column;gap:.1rem;padding:.8rem .55rem;border-right:1px solid var(--line)}
    .tab{display:flex;align-items:center;gap:.5rem;width:100%;padding:.4rem .55rem;border:0;border-radius:var(--rc);background:none;color:var(--text-2);font-size:13px;font-weight:600;text-align:left;cursor:pointer;transition:background-color .12s,color .12s}
    .tab:hover{background:var(--raised);color:var(--text)}.tab[aria-selected="true"]{background:var(--accent-soft);color:var(--accent)}
    .tab b{margin-left:auto;font-size:11.5px;font-weight:600;color:var(--muted)}.tab[aria-selected="true"] b{color:inherit}
    main{min-width:0;max-width:76rem;padding:1.1rem 1.25rem 4rem}
    .view{display:grid;grid-template-columns:minmax(0,1fr);gap:.85rem}
    .vhead{display:flex;align-items:flex-start;gap:.75rem;flex-wrap:wrap;margin-bottom:.1rem}.vhead h2{margin:0;font-size:16px}
    .panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--rp)}
    .phead{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;padding:.55rem .9rem;border-bottom:1px solid var(--line)}
    .phead h2{margin:0;font-size:13px}.pactions{margin-left:auto;display:flex;gap:.35rem;flex-wrap:wrap}
    .pbody{padding:.85rem .9rem;display:grid;gap:.6rem}
    .btn{display:inline-flex;align-items:center;gap:.35rem;padding:.3rem .6rem;border:1px solid var(--line-2);border-radius:var(--rc);background:var(--panel);color:var(--text-2);font-size:12.5px;font-weight:600;white-space:nowrap;cursor:pointer;transition:background-color .12s,border-color .12s,color .12s}
    .btn:hover{background:var(--raised);color:var(--text)}.btn:active{transform:translateY(1px)}
    .btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}.btn.primary:hover{background:var(--accent);color:var(--accent-text);filter:brightness(1.08)}
    .btn.ghost{border-color:transparent;background:none;padding:.24rem .45rem}.btn.ghost:hover{background:var(--raised)}
    .btn.danger{color:var(--bad)}.btn.danger:hover{background:var(--bad-soft);color:var(--bad)}
    .btn[aria-pressed="false"]{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,var(--line-2))}
    .btn:disabled{opacity:.45;cursor:default;transform:none}
    .actions{display:flex;gap:.35rem;flex-wrap:wrap}
    .chip{display:inline-flex;align-items:center;gap:.4rem;font-size:12.5px;font-weight:600;color:var(--text-2)}
    .chip.ok{color:var(--ok)}.chip.warn{color:var(--warn)}.chip.bad{color:var(--bad)}
    .dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}.chip:not(.ok):not(.warn):not(.bad) .dot{background:var(--line-2)}
    .badge{display:inline-flex;align-items:center;padding:.05rem .45rem;border:1px solid var(--line);border-radius:999px;font-size:11px;font-weight:600;color:var(--muted);white-space:nowrap}
    .badge.solid{border-color:transparent;background:var(--accent-soft);color:var(--accent)}
    .answer{display:grid;gap:.45rem;padding:.85rem .95rem;border:1px solid var(--line);border-left:3px solid var(--line-2);border-radius:var(--rp);background:var(--panel)}
    .answer h2{margin:0;font-size:16px}.answer p{color:var(--text-2);max-width:70ch}
    .answer.ok{border-color:color-mix(in srgb,var(--ok) 32%,var(--line));border-left-color:var(--ok);background:var(--ok-soft)}
    .answer.warn{border-color:color-mix(in srgb,var(--warn) 32%,var(--line));border-left-color:var(--warn);background:var(--warn-soft)}
    .answer.bad{border-color:color-mix(in srgb,var(--bad) 32%,var(--line));border-left-color:var(--bad);background:var(--bad-soft)}
    .answer .actions{margin-top:.2rem}.answer details{margin-top:.15rem;padding:0;border:0;background:none}
    details{border:1px solid var(--line);border-radius:var(--rc);padding:.45rem .6rem;background:var(--panel)}
    summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-2)}
    details p{margin-top:.4rem;color:var(--text-2);font-size:12px;overflow-wrap:anywhere}
    .step{display:grid;grid-template-columns:1.4rem minmax(0,1fr);gap:.15rem .65rem;padding:.7rem .9rem;border-top:1px solid var(--line)}
    .step:first-child{border-top:0}
    .step-n{grid-row:1/span 3;display:flex;align-items:center;justify-content:center;width:1.4rem;height:1.4rem;border:1px solid var(--line-2);border-radius:999px;font-family:var(--mono);font-size:11px;font-weight:600;color:var(--muted)}
    .step.done .step-n{border-color:transparent;background:var(--ok);color:var(--panel)}
    .step h3{margin:0;font-size:13px}.step p{color:var(--text-2);font-size:12.5px;max-width:68ch}
    .step .actions{margin-top:.4rem}
    .rows dt{font-size:12.5px;color:var(--muted)}.rows dd{margin:0;min-width:0}
    .lrow{display:grid;grid-template-columns:minmax(6.5rem,10rem) minmax(0,1fr);align-items:baseline;gap:.15rem .9rem;padding:.5rem .9rem;border-top:1px solid var(--line)}
    .lrow:first-child{border-top:0}.reason{margin-top:.15rem;color:var(--muted);font-size:12px;max-width:66ch}
    .erow{display:grid;grid-template-columns:minmax(6.5rem,10rem) minmax(0,1fr) auto;align-items:center;gap:.5rem .9rem;padding:.45rem .55rem .45rem .9rem;border-top:1px solid var(--line)}
    .erow:first-child{border-top:0}.erow code{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono);font-size:12.25px;color:var(--text-2)}
    .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(8rem,100%),1fr));gap:.75rem .9rem}
    .metric b{display:block;font-family:var(--mono);font-variant-numeric:tabular-nums;font-size:16px;font-weight:600;letter-spacing:-.02em;line-height:1.3}
    .metric b.ok{color:var(--ok)}.metric b.warn{color:var(--warn)}.metric b.bad{color:var(--bad)}
    .metric span{font-size:11.5px;color:var(--muted)}
    .group{padding:.75rem .9rem;border-top:1px solid var(--line)}.group:first-child{border-top:0}.group .metrics{margin-top:.55rem}
    .dl-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(19rem,100%),1fr));gap:1.1rem}
    .dl-groups dl{display:grid;grid-template-columns:minmax(6rem,auto) minmax(0,1fr);gap:.3rem .8rem;margin:.5rem 0 0}
    .dl-groups dt{font-size:12px;color:var(--muted)}.dl-groups dd{margin:0;font-size:12.5px;overflow-wrap:anywhere}
    .prov+.prov{margin-top:.75rem}.prov{overflow:hidden}
    .prov-head{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap;padding:.6rem .9rem;background:var(--raised);border-bottom:1px solid var(--line)}
    .prov-head h3{margin:0;font-size:14px}.prov-head .actions{margin-left:auto}
    .prov-meta{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;padding:.4rem .9rem;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
    .prov-meta code{font-family:var(--mono);font-size:12px;overflow-wrap:anywhere}
    .table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse}
    th{padding:.35rem .9rem;border-bottom:1px solid var(--line);font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--muted);text-align:left;white-space:nowrap}
    td{padding:.45rem .9rem;border-bottom:1px solid var(--line);font-size:12.5px;vertical-align:top}
    tbody tr:last-child td{border-bottom:0}
    .prov th:first-child,.prov th:nth-child(2){width:22%}
    .num{text-align:right;font-family:var(--mono);font-variant-numeric:tabular-nums;white-space:nowrap}
    .cell-actions{padding:.3rem .55rem;white-space:nowrap}.cell-actions .actions{justify-content:flex-end}
    .band{display:flex;align-items:center;gap:.5rem;padding:.4rem .9rem;background:var(--raised);border-top:1px solid var(--line)}
    .crow{display:flex;align-items:center;gap:.55rem;padding:.45rem .55rem .45rem .9rem;border-top:1px solid var(--line);font-size:12.5px}
    .crow .actions{margin-left:auto}
    tr.click{cursor:pointer}tr.click:hover,tr.click:focus-visible{background:var(--raised)}
    .detail td{background:var(--raised);box-shadow:inset 3px 0 0 var(--line-2)}.detail dl{display:grid;grid-template-columns:minmax(5.5rem,auto) minmax(0,1fr);gap:.3rem .8rem;margin:0}
    .detail dt{font-size:12px;color:var(--muted)}.detail dd{margin:0;font-size:12.5px;overflow-wrap:anywhere}
    .route{display:grid;justify-items:start;gap:.2rem;min-width:0}.route-notes{display:flex;gap:.3rem;flex-wrap:wrap}
    .empty{display:grid;justify-items:center;gap:.35rem;padding:2rem 1rem;text-align:center}
    .empty h3{margin:0;font-size:14px}.empty p{color:var(--muted);font-size:12.5px;max-width:34rem}.empty .actions{margin-top:.5rem}
    dialog{position:fixed;inset:0;margin:auto;width:min(38rem,calc(100vw - 1.5rem));max-height:calc(100dvh - 2rem);padding:0;border:1px solid var(--line);border-radius:var(--rp);background:var(--panel);color:var(--text);box-shadow:var(--pop)}
    dialog::backdrop{background:rgb(8 10 14/.5)}
    dialog form{display:flex;flex-direction:column;max-height:calc(100dvh - 2rem)}
    .dlg-head{display:flex;align-items:center;gap:.5rem;padding:.7rem .9rem;border-bottom:1px solid var(--line)}
    .dlg-head h3{margin:0;font-size:14px}.dlg-head .btn{margin-left:auto}
    .dlg-body{padding:.9rem;overflow:auto;display:grid;gap:.8rem}
    .dlg-foot{display:flex;justify-content:flex-end;gap:.4rem;padding:.7rem .9rem;border-top:1px solid var(--line)}
    .fields{display:grid;grid-template-columns:1fr 1fr;gap:.7rem}.full{grid-column:1/-1}
    label{display:grid;gap:.25rem;font-size:12px;font-weight:600;color:var(--text-2)}
    input,select{width:100%;min-width:0;padding:.35rem .5rem;border:1px solid var(--line-2);border-radius:var(--rc);background:var(--panel);color:var(--text);font-size:13px}
    input::placeholder{color:var(--muted)}
    input:focus-visible,select:focus-visible{border-color:var(--accent);outline-offset:0}
    .help{font-size:11.5px;font-weight:400;color:var(--muted)}
    .check{display:flex;align-items:flex-start;gap:.45rem;font-weight:500;color:var(--text)}.check input{width:auto;margin-top:.25rem}
    details .fields{margin-top:.7rem}
    .target{padding:.45rem .6rem;border-radius:var(--rc);background:var(--raised);font-size:12.5px}
    .ferr{padding:.5rem .6rem;border:1px solid color-mix(in srgb,var(--bad) 40%,var(--line));border-radius:var(--rc);background:var(--bad-soft);color:var(--bad);font-size:12.5px;font-weight:600}
    .toasts{position:fixed;right:1rem;bottom:1rem;z-index:40;display:grid;gap:.4rem;max-width:24rem}
    .toast{padding:.55rem .7rem;border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:var(--rc);background:var(--panel);box-shadow:var(--pop);font-size:12.5px;cursor:pointer}
    .toast.bad{border-left-color:var(--bad)}
    @media(max-width:60rem){body{grid-template-columns:minmax(0,1fr)}main{max-width:none;padding:.9rem .85rem 3rem}
      .rail{position:static;flex-direction:row;max-height:none;padding:.4rem .6rem;border-right:0;border-bottom:1px solid var(--line);overflow-x:auto}.tab{width:auto}.tab b{margin-left:.15rem}}
    @media(max-width:42rem){.fields{grid-template-columns:1fr}.full{grid-column:auto}.dl-groups dl,.detail dl,.lrow,.erow{grid-template-columns:minmax(0,1fr)}.erow{gap:.3rem}.prov-head .actions{margin-left:0;width:100%}
      .prov thead{display:none}.prov tbody tr{display:grid;gap:.3rem;padding:.55rem .9rem;border-bottom:1px solid var(--line)}.prov td{padding:0;border:0}.prov .cell-actions{padding:0}.prov .cell-actions .actions{justify-content:flex-start}
      .crow{flex-wrap:wrap}.crow .actions{margin-left:0;width:100%}}
    @media(prefers-reduced-motion:reduce){*{transition:none!important}.btn:active{transform:none}}
  </style>
</head>
<body>
  <header class="bar">
    <span class="brand">Cursor Codex Local</span>
    <span id="status-pill" class="chip" role="status"><i class="dot"></i><span id="status-text">Connecting</span></span>
    <div class="bar-actions">
      <button class="btn" type="button" data-action="toggle-live" aria-pressed="true" title="Pause automatic updates">Live</button>
      <button class="btn" type="button" data-action="refresh">Refresh</button>
    </div>
  </header>
  <nav class="rail" id="tabs" role="tablist" aria-label="App sections">
    <button class="tab" id="tab-status" data-view="status" role="tab" aria-selected="true">Overview</button>
    <button class="tab" id="tab-providers" data-view="providers" role="tab" aria-selected="false" tabindex="-1">Providers<b id="provider-count"></b></button>
    <button class="tab" id="tab-bridge" data-view="bridge" role="tab" aria-selected="false" tabindex="-1">Bridge</button>
  </nav>
  <main>
    <section class="view" id="view-status" role="tabpanel" aria-labelledby="tab-status">
      <div id="status-action" aria-live="polite"></div>
      <section class="panel" id="setup-panel">
        <div class="phead"><h2>Finish setup</h2><span class="muted">One-time steps</span></div>
        <div id="setup"></div>
      </section>
      <section class="panel">
        <div class="phead"><h2>Bridge status</h2><div class="pactions"><button class="btn ghost" type="button" data-action="open-bridge">Bridge details</button></div></div>
        <dl class="rows" id="layers"></dl>
      </section>
      <section class="panel">
        <div class="phead"><h2>Endpoints</h2><span class="muted">Cursor uses the public endpoint</span></div>
        <div id="endpoints"></div>
      </section>
      <section class="panel">
        <div class="phead"><h2>Right now</h2></div>
        <div class="pbody"><div class="metrics" id="live-metrics"></div></div>
      </section>
    </section>
    <section class="view" id="view-providers" role="tabpanel" aria-labelledby="tab-providers" hidden>
      <div class="vhead">
        <div><h2>Providers</h2><p class="muted" id="providers-note"></p></div>
        <div class="pactions"><button class="btn primary" type="button" data-action="show-add">Add provider</button></div>
      </div>
      <div id="providers"></div>
    </section>
    <section class="view" id="view-bridge" role="tabpanel" aria-labelledby="tab-bridge" hidden>
      <section class="panel">
        <div class="phead"><h2>Recent activity</h2><span class="muted">Structure only, no prompt or response content</span></div>
        <div id="activity"></div>
      </section>
      <section class="panel">
        <div class="phead"><h2>Bridge &amp; Cursor</h2><div class="pactions"><button class="btn" type="button" data-action="cursor-apply" data-persistent>Repair Cursor</button><button class="btn" type="button" data-action="bridge-restart" data-persistent>Restart bridge</button></div></div>
        <div class="pbody dl-groups">
          <div><p class="lbl">Bridge</p><dl id="system-bridge"></dl></div>
          <div><p class="lbl">Cursor</p><dl id="system-cursor"></dl></div>
        </div>
      </section>
      <section class="panel">
        <div class="phead"><h2>Counters</h2><span class="muted">Since bridge start</span></div>
        <div class="group"><p class="lbl">Usage</p><div class="metrics" id="usage"></div></div>
        <div class="group"><p class="lbl">Request outcomes</p><div class="metrics" id="outcomes"></div></div>
      </section>
      <section class="panel">
        <div class="phead"><h2>Proxy access</h2></div>
        <div class="pbody">
          <p class="muted">Cursor authenticates to the bridge with this key. It stays in macOS Keychain and is never displayed here.</p>
          <div class="actions" id="key-actions"><button class="btn" data-key="copy">Copy proxy key</button><button class="btn danger" data-key="rotate">Rotate key</button><button class="btn danger" data-key="revoke">Revoke key</button></div>
        </div>
      </section>
    </section>
  </main>

  <dialog id="dlg-provider" aria-labelledby="dlg-provider-title"><form id="provider-add">
    <div class="dlg-head"><h3 id="dlg-provider-title">Add provider</h3><button class="btn ghost" type="button" data-close>Close</button></div>
    <div class="dlg-body"><p class="ferr" data-form-error hidden></p><div class="fields">
      <label>Name<input name="name" required maxlength="128" placeholder="Personal Codex"></label>
      <label>Type<select name="type"><option value="codex_subscription">Codex subscription</option><option value="openai_responses">OpenAI Responses</option><option value="openai_chat_completions">OpenAI Chat Completions</option></select></label>
      <label class="full"><span data-location-label>Codex home</span><input name="location" required><span class="help" data-location-help></span></label>
      <label class="full" data-openai-only>API credential<input name="credentialSecret" type="password" autocomplete="off"><span class="help">Stored only in macOS Keychain.</span></label>
      <label class="full">Upstream model<input name="upstreamModel" required placeholder="gpt-5.6"><span class="help">The model name the provider expects.</span></label>
    </div><details><summary>Advanced</summary><div class="fields">
      <label>Public alias<input name="alias" required placeholder="ccl-gpt-5.6"><span class="help">The name Cursor shows.</span></label>
      <label data-openai-only>Credential label<input name="credentialLabel" value="Primary"></label>
      <label data-codex-only>Fixed reasoning effort<input name="reasoningEffort" placeholder="max"></label>
      <label data-chat-only>Chat compatibility<select name="chatCompatibility"><option value="">Standard</option><option value="kimi_preserved_thinking">Kimi preserved thinking</option></select></label>
      <label>Context window tokens<input name="contextWindowTokens" inputmode="numeric" placeholder="optional"></label>
      <label>Maximum output tokens<input name="maxOutputTokens" inputmode="numeric" placeholder="optional"></label>
      <label class="check full" data-codex-only><input name="nativeWebSearch" type="checkbox"><span>Use native web search</span></label>
      <label class="check full"><input name="cursorMaxMode" type="checkbox"><span>Request Cursor Max Mode</span></label>
    </div></details></div>
    <div class="dlg-foot"><button class="btn" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Add provider</button></div>
  </form></dialog>

  <dialog id="dlg-provider-edit" aria-labelledby="dlg-provider-edit-title"><form id="provider-edit">
    <div class="dlg-head"><h3 id="dlg-provider-edit-title">Edit provider</h3><button class="btn ghost" type="button" data-close>Close</button></div>
    <div class="dlg-body"><p class="ferr" data-form-error hidden></p><p class="target" data-edit-provider></p><input name="provider" type="hidden"><div class="fields">
      <label class="full">Name<input name="name" maxlength="128"></label>
      <label class="full" data-openai-edit>Base URL<input name="baseUrl"></label>
      <label class="full" data-codex-edit>Codex home<input name="codexHome"></label>
      <label class="full" data-codex-edit>Native web search<select name="nativeWebSearch"><option value="">Unchanged</option><option value="true">On</option><option value="false">Off</option></select></label>
    </div></div><div class="dlg-foot"><button class="btn" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Save</button></div>
  </form></dialog>

  <dialog id="dlg-credential" aria-labelledby="dlg-credential-title"><form id="credential-set">
    <div class="dlg-head"><h3 id="dlg-credential-title">Add credential</h3><button class="btn ghost" type="button" data-close>Close</button></div>
    <div class="dlg-body"><p class="ferr" data-form-error hidden></p><input name="credentialId" type="hidden"><div class="fields">
      <label class="full">Provider<select name="provider" required data-provider-picker></select></label>
      <label class="full">API credential<input name="secret" type="password" autocomplete="off" required><span class="help">Added to this provider's pool; the bridge fails over between pooled credentials.</span></label>
      <details class="full"><summary>Advanced</summary><div class="fields"><label class="full">Label<input name="label" value="Primary"></label></div></details>
    </div></div>
    <div class="dlg-foot"><button class="btn" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Save</button></div>
  </form></dialog>

  <dialog id="dlg-model" aria-labelledby="dlg-model-title"><form id="model-add">
    <div class="dlg-head"><h3 id="dlg-model-title">Add model</h3><button class="btn ghost" type="button" data-close>Close</button></div>
    <div class="dlg-body"><p class="ferr" data-form-error hidden></p><div class="fields">
      <label class="full">Provider<select name="provider" required data-provider-picker></select></label>
      <label class="full">Upstream model<input name="upstreamModel" required></label>
    </div><details><summary>Advanced</summary><div class="fields">
      <label>Public alias<input name="alias" required></label><label>Fixed reasoning effort<input name="reasoningEffort"></label><label>Chat compatibility<select name="chatCompatibility"><option value="">Standard</option><option value="kimi_preserved_thinking">Kimi preserved thinking</option></select></label><label>Context window tokens<input name="contextWindowTokens" inputmode="numeric"></label><label>Maximum output tokens<input name="maxOutputTokens" inputmode="numeric"></label><label class="check full"><input name="cursorMaxMode" type="checkbox"><span>Request Cursor Max Mode</span></label>
    </div></details></div><div class="dlg-foot"><button class="btn" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Add model</button></div>
  </form></dialog>

  <dialog id="dlg-model-edit" aria-labelledby="dlg-model-edit-title"><form id="model-edit">
    <div class="dlg-head"><h3 id="dlg-model-edit-title">Model settings</h3><button class="btn ghost" type="button" data-close>Close</button></div>
    <div class="dlg-body"><p class="ferr" data-form-error hidden></p><p class="target" data-edit-alias></p><input name="alias" type="hidden"><div class="fields"><label>Context window tokens<input name="contextWindowTokens" inputmode="numeric"></label><label>Maximum output tokens<input name="maxOutputTokens" inputmode="numeric"></label><label class="check full"><input name="cursorMaxMode" type="checkbox"><span>Request Cursor Max Mode</span></label><label class="check full"><input name="clearCapabilities" type="checkbox"><span>Clear declared limits and disable Max Mode</span></label></div><p class="muted">Cursor may enforce its own context limit independently of the bridge.</p></div>
    <div class="dlg-foot"><button class="btn" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Save</button></div>
  </form></dialog>

  <dialog id="dlg-confirm" aria-labelledby="confirm-title"><form method="dialog">
    <div class="dlg-head"><h3 id="confirm-title">Confirm</h3></div>
    <div class="dlg-body"><p id="confirm-body"></p><label id="confirm-choice" hidden><span id="confirm-choice-label">Replacement default</span><select id="confirm-select"></select></label></div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn danger" id="confirm-ok" value="confirm">Confirm</button></div>
  </form></dialog>
  <div id="toasts" class="toasts" aria-live="polite"></div>

  <script nonce="${nonce}">
    (()=>{'use strict';
    let snapshot=null,askResolve=null,openRoute=null,firstLoad=true,restartPending=false,live=true,seen='';
    const pill=document.querySelector('#status-pill'),pillText=document.querySelector('#status-text');
    const el=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node};
    const toast=(message,error=false)=>{const node=el('div','toast'+(error?' bad':''),message);node.addEventListener('click',()=>node.remove());document.querySelector('#toasts').append(node);setTimeout(()=>node.remove(),error?9000:4500)};
    const say=(message,state='')=>{pillText.textContent=message;pill.className='chip '+state};
    const api=async(path,body)=>{const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw new Error(value.error?.message||'Request failed');return value};
    const short=value=>{const number=Number(value)||0;return Math.abs(number)>=1000000?(number/1000000).toFixed(1)+'m':Math.abs(number)>=1000?(number/1000).toFixed(1)+'k':String(Math.round(number*100)/100)};
    const ms=value=>value==null?'n/a':value<1000?Math.round(value)+'ms':(Math.round(value/100)/10)+'s';
    const time=value=>value?new Date(value).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'n/a';
    const ago=value=>{if(!value)return'n/a';const seconds=Math.max(0,Math.round((Date.now()-value)/1000));return seconds<60?seconds+'s ago':seconds<3600?Math.round(seconds/60)+'m ago':Math.round(seconds/3600)+'h ago'};
    const providerType=value=>value==='codex_subscription'?'Codex subscription':value==='openai_responses'?'Responses API':'Chat Completions';
    const outcome=response=>response.terminalOutcome||'completed';
    const metric=(host,label,value,className='')=>{const item=el('div','metric');item.append(el('b',className,value),el('span',null,label));host.append(item)};
    const pair=(host,label,value,mono=false)=>{host.append(el('dt',null,label),el('dd',mono?'mono':null,value))};
    const chip=(state,text)=>{const node=el('span','chip'+(state?' '+state:''));node.append(el('i','dot'),el('span',null,text));return node};
    const button=(text,action,className='')=>{const node=el('button','btn '+className,text);node.type='button';node.dataset.action=action;return node};
    const copy=async(value,label)=>{try{await navigator.clipboard.writeText(value);toast(label+' copied.')}catch{toast('This browser blocked the copy; select the value manually.',true)}};
    const capability=data=>{const context=data.contextWindowTokens;const max=data.maxOutputTokens;return context?{contextWindowTokens:Number(context),...(max?{maxOutputTokens:Number(max)}:{})}:undefined};
    const aliasFor=value=>{const normalized=String(value||'').toLowerCase().replace(/[^a-z0-9._/-]+/g,'-').replace(/^[-./]+|[-./]+$/g,'').replaceAll('/','-');return normalized?(normalized.startsWith('ccl-')?normalized:'ccl-'+normalized):''};
    const runtimeProvider=id=>snapshot.runtime?.providers?.find(provider=>provider.id===id);
    const providerById=id=>snapshot.config.providers.find(provider=>provider.id===id);
    const modelByAlias=alias=>snapshot.config.providers.flatMap(provider=>provider.models).find(model=>model.alias===alias);
    const routeKey=response=>response.observedAt+'|'+response.model;
    const mutationNote=result=>{const outcome=result?.outcome||result;if(outcome?.inFlightRequests>0)return outcome.inFlightRequests+' active request'+(outcome.inFlightRequests===1?'':'s')+' received the drain window.';if(outcome?.restart==='stopped')return'Manual daemon stopped; restart it.';if(outcome?.restart==='not-running')return'Daemon is not running.';return''};
    const done=async(message,result)=>{await refresh();const note=mutationNote(result);toast(message+(note?' '+note:''))};
    const focusError=(form,message)=>{const controls=[...form.querySelectorAll('input[name]:not([type="hidden"]),select[name]')].filter(control=>!control.disabled);const normalized=String(message).toLowerCase().replace(/[^a-z0-9]/g,'');const match=controls.map(control=>({control,index:normalized.lastIndexOf(control.name.toLowerCase())})).filter(item=>item.index>=0).sort((a,b)=>b.index-a.index)[0]?.control;(match||controls[0])?.focus()};
    const selectView=name=>{for(const id of ['status','providers','bridge']){const active=id===name;const tab=document.querySelector('#tab-'+id);tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;document.querySelector('#view-'+id).hidden=!active}};
    const formNotice=(form,message)=>{const box=form.querySelector('[data-form-error]');if(!box)return;box.textContent=message||'';box.hidden=!message};
    const openDialog=(selector,form)=>{if(form)formNotice(form,'');document.querySelector(selector).showModal()};
    document.querySelector('#tabs').addEventListener('click',event=>{const tab=event.target.closest('[data-view]');if(tab)selectView(tab.dataset.view)});
    document.querySelector('#tabs').addEventListener('keydown',event=>{const step=event.key==='ArrowRight'||event.key==='ArrowDown'?1:event.key==='ArrowLeft'||event.key==='ArrowUp'?-1:0;if(!step)return;event.preventDefault();const views=['status','providers','bridge'];const current=views.findIndex(id=>document.querySelector('#tab-'+id).getAttribute('aria-selected')==='true');const next=views[(current+step+views.length)%views.length];selectView(next);document.querySelector('#tab-'+next).focus()});

    const answerBox=(state,title,body,actions=[],technical='')=>{const box=el('div','answer '+state);box.append(el('h2',null,title),el('p',null,body));if(actions.length){const row=el('div','actions');for(const spec of actions)row.append(button(spec[0],spec[1],spec[2]||''));box.append(row)}if(technical){const detail=el('details');detail.append(el('summary',null,'Technical details'),el('p','mono',technical));box.append(detail)}return box};
    const layer=(host,label,state,value,reason='',mono=false)=>{const row=el('div','lrow');row.append(el('dt',null,label));const cell=el('dd');cell.append(state?chip(state,value):el('span',mono?'mono':null,value));if(reason)cell.append(el('p','reason',reason));row.append(cell);host.append(row)};
    const endpoint=(host,label,value,copyLabel)=>{const row=el('div','erow');row.append(el('span','muted',label),el('code',null,value));if(copyLabel){const action=button('Copy','copy-value','ghost');action.dataset.value=value;action.dataset.label=copyLabel;row.append(action)}else row.append(el('span',''));host.append(row)};
    const step=(host,index,complete,title,body,actions=[])=>{const row=el('div','step'+(complete?' done':''));row.append(el('span','step-n',complete?'✓':String(index)),el('h3',null,title),el('p',null,body));if(actions.length){const bar=el('div','actions');for(const spec of actions)bar.append(button(spec[0],spec[1],spec[2]||''));row.append(bar)}host.append(row)};

    const renderStatus=()=>{
      const runtime=snapshot.runtime;const cursor=snapshot.cursor;const providers=snapshot.config.providers;const telemetry=runtime?.telemetry;
      const ready=runtime?.providers?.filter(provider=>provider.ready).length||0;const tunnelIssue=runtime?.lastErrorCode==='tunnel_unavailable';
      const technicalError=runtime?.lastError?(runtime.lastErrorAt?new Date(runtime.lastErrorAt).toLocaleString()+' · ':'')+runtime.lastError:'';
      const publicEndpoint=runtime?.tunnelUrl?runtime.tunnelUrl+'/v1':'';
      const action=document.querySelector('#status-action');action.replaceChildren();
      if(restartPending)action.append(answerBox('warn','Restarting bridge','The local bridge is restarting. Public connection and Cursor synchronization will follow automatically.'));
      else if(!providers.length)action.append(answerBox('','Add a provider','A provider and model are required before the bridge can be published to Cursor.',[['Add provider','show-add','primary']]));
      else if(!runtime)action.append(answerBox('bad','Bridge is not running','Cursor is paused because no current bridge process is available. Run bun run start, then refresh this page.',[['Refresh','refresh']]));
      else if(tunnelIssue)action.append(answerBox('warn','Public connection interrupted','Providers and the local bridge are healthy, but the temporary Cloudflare URL stopped responding. Cursor is paused so it cannot use a dead endpoint. The bridge is retrying automatically; no configuration was lost.',[['Restart bridge','bridge-restart'],['Refresh','refresh']],technicalError));
      else if(runtime.lastErrorCode==='providers_unavailable'||ready===0)action.append(answerBox('bad','Providers need attention','The bridge is running, but no configured provider can currently serve requests. Open Providers to see the exact failing provider and test it.',[['Open Providers','open-providers','primary'],['Restart bridge','bridge-restart']],technicalError));
      else if(runtime.status==='starting'||runtime.status==='draining')action.append(answerBox('warn','Starting public connection','The local bridge is running and the public Cloudflare endpoint is being created and verified. Cursor will synchronize automatically after verification; no action is needed.'));
      else if(runtime.status!=='ready')action.append(answerBox('bad','Bridge needs attention','The bridge could not finish becoming ready. Restart it once; if the problem returns, use the technical detail below to diagnose the failing layer.',[['Restart bridge','bridge-restart','primary'],['Refresh','refresh']],technicalError));
      else if(cursor.available&&!cursor.synchronized)action.append(answerBox('warn','Cursor needs repair','The bridge is ready, but Cursor has a stale endpoint, model list, default, or Max Mode setting. Repair updates only those bridge-owned settings and safely reopens Cursor.',[['Repair Cursor','cursor-apply','primary']],cursor.reason||''));
      else if(!cursor.synchronized)action.append(answerBox('warn','Cursor is waiting','The bridge is ready, but Cursor cannot be synchronized yet. Open Cursor once if it has not been launched on this Mac, then refresh.',[['Refresh','refresh']],cursor.reason||''));
      else action.append(answerBox('ok','Ready','Cursor Agent is routed through the verified public bridge endpoint. Provider and Cursor recovery remain automatic.'));

      const setup=document.querySelector('#setup');setup.replaceChildren();
      const routed=(telemetry?.completedResponses||0)>0;
      step(setup,1,providers.length>0,'Add a provider and model',providers.length?'Each alias routes to exactly one provider and upstream model.':'Pick Codex subscription to reuse your existing Codex login, or an API provider with its own key.',providers.length?[]:[['Add provider','show-add','primary']]);
      step(setup,2,routed,'Paste the proxy key into Cursor',routed?'Requests are reaching the bridge, so Cursor is sending a valid proxy key.':'Cursor stores its API key in a private format the bridge cannot write. Copy the key, then paste it once into Cursor Settings, Models, OpenAI API key.',[['Copy proxy key','key-copy',routed?'':'primary']]);
      step(setup,3,cursor.synchronized===true,'Point Cursor at the bridge',cursor.synchronized?'Endpoint, model list, default route, and Max Mode match the running bridge.':cursor.available?'Repair writes the verified endpoint, model list, default route, and Max Mode into Cursor, then reopens it.':'Available once the bridge is ready and its public endpoint is verified. Nothing is written to Cursor before then.',cursor.synchronized||!cursor.available?[]:[['Repair Cursor','cursor-apply',routed?'primary':'']]);
      document.querySelector('#setup-panel').hidden=providers.length>0&&routed&&cursor.synchronized===true;

      const layers=document.querySelector('#layers');layers.replaceChildren();
      const failing=runtime?.providers?.find(provider=>!provider.ready);
      layer(layers,'Providers',ready>0?'ok':providers.length?'bad':'warn',ready+' of '+providers.length+' ready',failing?failing.name+': '+(failing.reason||'unready'):'');
      layer(layers,'Local bridge',runtime?.status==='ready'?'ok':runtime?'warn':'bad',restartPending?'Restarting':runtime?.status==='ready'?'Ready':runtime?.status||'Not running',runtime?'PID '+runtime.pid+' · port '+runtime.port+' · build '+runtime.buildId:'Start it with bun run start.');
      layer(layers,'Public connection',publicEndpoint&&runtime?.status==='ready'?'ok':runtime?'warn':'bad',publicEndpoint&&runtime?.status==='ready'?'Connected':tunnelIssue?'Retrying':runtime?'Waiting':'Unavailable',tunnelIssue?'The temporary Cloudflare URL stopped responding and is being recreated.':'');
      layer(layers,'Cursor',cursor.synchronized?'ok':cursor.available?'warn':tunnelIssue?'warn':'bad',cursor.synchronized?'Active':tunnelIssue?'Paused':cursor.available?'Needs repair':'Waiting',cursor.synchronized?'':cursor.reason||'');
      layer(layers,'Default route',snapshot.config.defaultModel?'':'warn',snapshot.config.defaultModel||'None selected',snapshot.config.defaultModel?'':'Set a default so Cursor has a route when no model is chosen.',true);

      const endpoints=document.querySelector('#endpoints');endpoints.replaceChildren();
      endpoint(endpoints,'Public endpoint',publicEndpoint||'Unavailable',publicEndpoint?'Public endpoint':'');
      endpoint(endpoints,'Local endpoint',runtime?'http://127.0.0.1:'+runtime.port+'/v1':'Unavailable',runtime?'Local endpoint':'');
      endpoint(endpoints,'Cursor has saved',cursor.configuredBaseUrl||'Nothing yet','');

      const now=document.querySelector('#live-metrics');now.replaceChildren();
      const errors=(telemetry?.requestErrorResponses||0)+(telemetry?.upstreamErrorResponses||0);
      metric(now,'In flight',short(runtime?.inFlightRequests||0));
      metric(now,'Requests',short(telemetry?.terminalRequests||0));
      metric(now,'Failed requests',short(errors),errors?'bad':'');
      const quota=runtime?.rateLimit;
      metric(now,quota?'Quota used ('+(quota.limitName||'primary')+')':'Quota used',quota?quota.primary.usedPercent+'%':'n/a',quota&&quota.primary.usedPercent>=90?'bad':quota&&quota.primary.usedPercent>=70?'warn':'');
      const last=telemetry?.lastResponse;
      metric(now,last?'Last request · '+outcome(last):'Last request',last?ago(last.observedAt):'none',last&&outcome(last)!=='completed'?'bad':'');

      say(restartPending?'Restarting':runtime?.status==='ready'&&cursor.synchronized?'Ready':tunnelIssue?'Recovering':runtime?.status==='starting'||runtime?.status==='draining'?'Starting':runtime?'Needs attention':'Not running',runtime?.status==='ready'&&cursor.synchronized&&!restartPending?'ok':restartPending||tunnelIssue||runtime?.status==='starting'||runtime?.status==='draining'?'warn':'bad');
    };

    const modelNotes=model=>{const notes=[];if(model.reasoningEffort)notes.push('effort '+model.reasoningEffort);if(model.chatCompatibility)notes.push('Kimi thinking');if(model.capabilities?.contextWindowTokens)notes.push(short(model.capabilities.contextWindowTokens)+' context');if(model.capabilities?.maxOutputTokens)notes.push(short(model.capabilities.maxOutputTokens)+' output');if(model.cursorMaxMode)notes.push('Cursor Max Mode');return notes};
    const routeTable=provider=>{
      const wrap=el('div','table-wrap');const table=el('table');const head=el('tr');
      for(const name of ['Alias','Upstream model','Notes',''])head.append(el('th',null,name));
      const thead=el('thead');thead.append(head);const body=el('tbody');
      for(const model of provider.models){
        const row=el('tr');
        const alias=el('td');const label=el('div','route');const line=el('span','mono',model.alias);label.append(line);
        if(model.alias===snapshot.config.defaultModel)label.append(el('span','badge solid','Default route'));
        alias.append(label);
        const notes=el('td');const tags=el('div','route-notes');for(const note of modelNotes(model))tags.append(el('span','badge',note));notes.append(tags.childNodes.length?tags:el('span','muted','Provider defaults'));
        const cell=el('td','cell-actions');const actions=el('div','actions');
        if(model.alias!==snapshot.config.defaultModel){const setDefault=button('Set default','set-default','ghost');setDefault.dataset.alias=model.alias;actions.append(setDefault)}
        const settings=button('Settings','model-edit','ghost');settings.dataset.alias=model.alias;actions.append(settings);
        if(model.alias!==snapshot.config.defaultModel){const remove=button('Remove','model-remove','ghost danger');remove.dataset.alias=model.alias;actions.append(remove)}
        cell.append(actions);
        row.append(alias,el('td','mono',model.upstreamModel),notes,cell);body.append(row);
      }
      table.append(thead,body);wrap.append(table);return wrap;
    };
    const credentialList=provider=>{
      const block=el('div');const band=el('div','band');band.append(el('span','lbl','Credential pool'),el('span','muted',provider.credentials.length>1?'The bridge fails over in order':'One credential'));block.append(band);
      for(const credential of provider.credentials){
        const row=el('div','crow');row.append(el('span',null,credential.label),el('span','badge',credential.source==='project_keychain'?'macOS Keychain':'External'));
        if(credential.source==='project_keychain'){
          const actions=el('div','actions');
          const replace=button('Replace','credential-replace','ghost');replace.dataset.provider=provider.id;replace.dataset.credentialId=credential.id;replace.dataset.label=credential.label;
          const remove=button('Remove','credential-remove','ghost danger');remove.dataset.provider=provider.id;remove.dataset.credentialId=credential.id;
          actions.append(replace,remove);row.append(actions);
        }
        block.append(row);
      }
      return block;
    };
    const renderProviders=()=>{
      const providers=snapshot.config.providers;const host=document.querySelector('#providers');host.replaceChildren();
      const routes=providers.reduce((total,provider)=>total+provider.models.length,0);
      document.querySelector('#provider-count').textContent=providers.length?String(providers.length):'';
      document.querySelector('#providers-note').textContent=providers.length?providers.length+' provider'+(providers.length===1?'':'s')+', '+routes+' route'+(routes===1?'':'s')+', default '+(snapshot.config.defaultModel||'none'):'Every alias routes to exactly one provider and upstream model.';
      if(!providers.length){
        const empty=el('section','panel');const inner=el('div','empty');
        inner.append(el('h3',null,'No providers yet'),el('p',null,'Add a Codex subscription to reuse your existing Codex login, or an OpenAI-compatible endpoint with its own API key. Cursor sees one alias per model.'));
        const actions=el('div','actions');actions.append(button('Add provider','show-add','primary'));inner.append(actions);empty.append(inner);host.append(empty);return;
      }
      for(const provider of providers){
        const state=runtimeProvider(provider.id);const card=el('section','panel prov');
        const head=el('div','prov-head');
        head.append(el('h3',null,provider.name),el('span','badge',providerType(provider.type)),chip(state?.ready?'ok':'bad',state?.ready?'Ready':state?.reason||'Unready'));
        const actions=el('div','actions');
        for(const spec of [['Test','test',''],['Add model','add-model',''],...(provider.type==='codex_subscription'?[]:[['Add credential','add-credential','']]),['Edit','edit','ghost'],['Remove','remove','ghost danger']]){
          const node=button(spec[0],spec[1],spec[2]);node.dataset.provider=provider.id;actions.append(node);
        }
        head.append(actions);card.append(head);
        const meta=el('div','prov-meta');
        if(provider.type==='codex_subscription'){meta.append(el('span',null,'Codex home'),el('code',null,provider.codexHome));if(provider.experimental?.nativeWebSearch)meta.append(el('span','badge','Native web search'))}
        else{
          meta.append(el('span',null,'Endpoint'),el('code',null,provider.baseUrl));
          const total=state?.totalCredentials??provider.credentials.length;const available=state?.availableCredentials;
          meta.append(el('span','badge',(available==null?total:available+' of '+total)+' credential'+(total===1?'':'s')+(available==null?'':' available')));
        }
        card.append(meta,routeTable(provider));
        if(provider.type!=='codex_subscription')card.append(credentialList(provider));
        host.append(card);
      }
    };

    const activityDetail=response=>{const row=el('tr','detail');const cell=el('td');cell.colSpan=5;const list=el('dl');pair(list,'Route',response.model+' → '+response.upstreamModel,true);pair(list,'Transport',[response.transport||'none',response.httpFallbackReason?('fallback '+response.httpFallbackReason):'',response.websocketContinuation?('continuation '+response.websocketContinuation):''].filter(Boolean).join(' · '));pair(list,'Latency',ms(response.elapsedMs)+' total, '+ms(response.firstOutputMs)+' to first output');pair(list,'Usage',response.usage?short(response.usage.prompt_tokens)+' input, '+short(response.usage.completion_tokens)+' output, '+short(response.usage.prompt_tokens_details?.cached_tokens||0)+' cached, '+short(response.usage.completion_tokens_details?.reasoning_tokens||0)+' reasoning':'not reported');pair(list,'Tools',response.output.clientToolCalls+' calls, '+response.clientToolResults+' results, '+response.output.webSearchCalls+' searches, '+response.output.urlCitations+' citations');pair(list,'Request',[response.contextWindowTokens?short(response.contextWindowTokens)+' context':'context unknown',short(response.requestBytes||0)+' bytes',response.reasoningEffort?response.reasoningEffort+' effort':''].filter(Boolean).join(' · '));const attempts=response.upstreamAttempts||[];pair(list,'Attempts',attempts.length?attempts.map(attempt=>'#'+attempt.attempt+' '+attempt.outcome+' '+(attempt.status||'')+' '+ms(attempt.elapsedMs)).join(' · '):'none');const flags=[];if(response.previousResponseReused)flags.push('previous response reused');if(response.nativeWebSearchFallback)flags.push('native search fallback');if(response.suppressedClientWebSearchTools)flags.push(response.suppressedClientWebSearchTools+' client search tools suppressed');if(response.replayedReasoningItems)flags.push(response.replayedReasoningItems+' reasoning items replayed');if(response.errorCode)flags.push(response.errorCode);if(flags.length)pair(list,'Details',flags.join(' · '));cell.append(list);row.append(cell);return row};
    const renderActivity=()=>{
      const host=document.querySelector('#activity');host.replaceChildren();
      const recent=[...(snapshot.runtime?.telemetry?.recentResponses||[])].reverse();
      if(!recent.length){const empty=el('div','empty');empty.append(el('h3',null,'No requests yet'),el('p',null,'Send a message from Cursor Agent using a bridge model. Each request appears here with route, latency, and token structure.'));host.append(empty);return}
      const table=el('table');const thead=el('thead');const head=el('tr');
      for(const name of ['Time','Outcome','Route','Latency','Tokens in / out'])head.append(el('th',name==='Latency'||name==='Tokens in / out'?'num':null,name));
      thead.append(head);const body=el('tbody');
      for(const response of recent){
        const key=routeKey(response);const row=el('tr','click');row.tabIndex=0;row.dataset.route=key;row.setAttribute('aria-expanded',String(openRoute===key));
        const state=outcome(response);
        const status=el('td');status.append(chip(state==='completed'?'ok':'bad',state.replace('_',' ')));
        row.append(el('td','mono',time(response.observedAt)),status,el('td','mono',response.model),el('td','num',ms(response.elapsedMs)),el('td','num',response.usage?short(response.usage.prompt_tokens)+' / '+short(response.usage.completion_tokens):'n/a'));
        body.append(row);if(openRoute===key)body.append(activityDetail(response));
      }
      table.append(thead,body);const wrap=el('div','table-wrap');wrap.append(table);host.append(wrap);
    };
    const renderBridge=()=>{
      renderActivity();const runtime=snapshot.runtime;const cursor=snapshot.cursor;const telemetry=runtime?.telemetry;
      const usage=document.querySelector('#usage');usage.replaceChildren();
      metric(usage,'Terminal requests',short(telemetry?.terminalRequests||0));
      metric(usage,'Input tokens',short(telemetry?.inputTokens||0));
      metric(usage,'Output tokens',short(telemetry?.outputTokens||0));
      metric(usage,'Cached tokens',short(telemetry?.cachedTokens||0));
      metric(usage,'Tool calls',short(telemetry?.clientToolCalls||0));
      metric(usage,'Web searches',short(telemetry?.webSearchCalls||0));
      const outcomes=document.querySelector('#outcomes');outcomes.replaceChildren();
      metric(outcomes,'Completed',short(telemetry?.completedResponses||0),telemetry?.completedResponses?'ok':'');
      metric(outcomes,'Client aborted',short(telemetry?.clientAbortedRequests||0));
      metric(outcomes,'Request errors',short(telemetry?.requestErrorResponses||0),telemetry?.requestErrorResponses?'bad':'');
      metric(outcomes,'Upstream errors',short(telemetry?.upstreamErrorResponses||0),telemetry?.upstreamErrorResponses?'bad':'');
      metric(outcomes,'Failed attempts',short(telemetry?.failedUpstreamAttempts||0),telemetry?.failedUpstreamAttempts?'warn':'');
      metric(outcomes,'Provider cost',telemetry?.providerCostResponses?'$'+Number(telemetry.providerCost||0).toFixed(4):'Not reported');
      const bridge=document.querySelector('#system-bridge');bridge.replaceChildren();
      pair(bridge,'Local endpoint',runtime?'http://127.0.0.1:'+runtime.port+'/v1':'Unavailable',true);
      pair(bridge,runtime?.status==='ready'?'Public endpoint':'Last public endpoint',runtime?.tunnelUrl?runtime.tunnelUrl+'/v1':'Unavailable',true);
      pair(bridge,'Build',runtime?.buildId||'Unavailable',true);
      pair(bridge,'Process',runtime?'PID '+runtime.pid+', '+(runtime.inFlightRequests||0)+' in flight':'Unavailable');
      const quota=runtime?.rateLimit;
      pair(bridge,'Rate limit',quota?(quota.limitName||'Primary')+': '+quota.primary.usedPercent+'% used':'Not reported');
      if(runtime?.lastError)pair(bridge,'Latest technical error',runtime.lastError);
      const target=document.querySelector('#system-cursor');target.replaceChildren();
      pair(target,'Saved endpoint',cursor.configuredBaseUrl||'Unavailable',true);
      pair(target,'Routing',cursor.useOpenAIKey===true?(runtime?.status==='ready'?'Enabled':'Enabled, safety sync pending'):cursor.useOpenAIKey===false?'Paused':'Unavailable');
      pair(target,'Default model',(cursor.defaultModel||snapshot.config.defaultModel||'None')+(cursor.defaultSelected?', selected in Cursor':''));
      pair(target,'Models',cursor.missingModels?.length?'Missing '+cursor.missingModels.join(', '):cursor.synchronized?'Synchronized':cursor.configuredBaseUrl?'Saved models present':'Waiting');
      pair(target,'Max Mode',cursor.configuredMaxMode==null?'Unavailable':(cursor.configuredMaxMode?'Enabled':'Disabled')+(cursor.configuredMaxMode===cursor.expectedMaxMode?'':', expected '+(cursor.expectedMaxMode?'enabled':'disabled')));
      for(const node of document.querySelectorAll('[data-action="cursor-apply"][data-persistent]')){node.disabled=!cursor.available||cursor.synchronized;node.textContent=cursor.synchronized?'Cursor synchronized':'Repair Cursor'}
      for(const node of document.querySelectorAll('[data-action="bridge-restart"][data-persistent]'))node.disabled=restartPending||runtime?.status==='starting'||runtime?.status==='draining';
    };
    const render=()=>{renderStatus();renderProviders();renderBridge();syncProviderPickers()};
    const load=async()=>{snapshot=await api('/api/snapshot');seen=JSON.stringify(snapshot)};
    const refresh=async()=>{await load();render();if(firstLoad){firstLoad=false;if(!snapshot.config.providers.length){selectView('providers');openProviderDialog()}}};
    const poll=async()=>{const previous=seen;await load();if(seen!==previous)render()};
    const waitForRestart=async previousPid=>{const deadline=Date.now()+15000;while(Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,250));await refresh();if(snapshot.runtime?.pid&&snapshot.runtime.pid!==previousPid)return}};

    const confirmDialog=document.querySelector('#dlg-confirm');const confirmSelect=document.querySelector('#confirm-select');
    const ask=options=>{document.querySelector('#confirm-title').textContent=options.title;document.querySelector('#confirm-body').textContent=options.body;document.querySelector('#confirm-ok').textContent=options.confirm||'Confirm';const choice=document.querySelector('#confirm-choice');choice.hidden=!options.choices;if(options.choices){document.querySelector('#confirm-choice-label').textContent=options.choiceLabel||'Replacement default';confirmSelect.replaceChildren();for(const value of options.choices){const option=el('option',null,value);option.value=value;confirmSelect.append(option)}}confirmDialog.returnValue='cancel';confirmDialog.showModal();return new Promise(resolve=>{askResolve=resolve})};
    confirmDialog.addEventListener('close',()=>{const resolve=askResolve;askResolve=null;if(resolve)resolve({ok:confirmDialog.returnValue==='confirm',value:confirmSelect.value})});
    for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('click',event=>{if(event.target.closest('[data-close]'))dialog.close()});
    const syncProviderPickers=()=>{for(const picker of document.querySelectorAll('[data-provider-picker]')){const current=picker.value;picker.replaceChildren();for(const provider of snapshot.config.providers){const option=el('option',null,provider.name);option.value=provider.id;picker.append(option)}if(current)picker.value=current}};

    const providerForm=document.querySelector('#provider-add');let providerAliasEdited=false;
    const syncProviderFields=()=>{const codex=providerForm.elements.type.value==='codex_subscription';const chat=providerForm.elements.type.value==='openai_chat_completions';for(const field of providerForm.querySelectorAll('[data-codex-only]'))field.hidden=!codex;for(const field of providerForm.querySelectorAll('[data-openai-only]'))field.hidden=codex;for(const field of providerForm.querySelectorAll('[data-chat-only]'))field.hidden=!chat;providerForm.querySelector('[data-location-label]').textContent=codex?'Codex home':'Base URL';providerForm.querySelector('[data-location-help]').textContent=codex?'Uses your existing Codex login.':'HTTPS endpoint, or loopback HTTP.';providerForm.elements.location.value=codex?(providerForm.elements.location.value.startsWith('http')?snapshot?.defaults?.codexHome||'':providerForm.elements.location.value||snapshot?.defaults?.codexHome||''):(providerForm.elements.location.value.startsWith('/')?'https://api.openai.com/v1':providerForm.elements.location.value||'https://api.openai.com/v1');providerForm.elements.credentialSecret.required=!codex};
    const openProviderDialog=()=>{providerForm.reset();providerAliasEdited=false;providerForm.elements.credentialLabel.value='Primary';syncProviderFields();openDialog('#dlg-provider',providerForm)};
    providerForm.elements.type.addEventListener('change',syncProviderFields);providerForm.elements.alias.addEventListener('input',()=>{providerAliasEdited=true});providerForm.elements.upstreamModel.addEventListener('input',()=>{if(!providerAliasEdited)providerForm.elements.alias.value=aliasFor(providerForm.elements.upstreamModel.value)});
    providerForm.addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget;formNotice(form,'');const data=Object.fromEntries(new FormData(form));const capabilities=capability(data);const common={name:data.name,type:data.type,alias:data.alias||aliasFor(data.upstreamModel),upstreamModel:data.upstreamModel,...(capabilities?{capabilities}:{}),cursorMaxMode:data.cursorMaxMode==='on'};const input=data.type==='codex_subscription'?{...common,codexHome:data.location,nativeWebSearch:data.nativeWebSearch==='on',...(data.reasoningEffort?{reasoningEffort:data.reasoningEffort}:{})}:{...common,baseUrl:data.location,credentialLabel:data.credentialLabel||'Primary',credentialSecret:data.credentialSecret,...(data.chatCompatibility?{chatCompatibility:data.chatCompatibility}:{})};try{const result=await api('/api/provider/add',input);form.closest('dialog').close();await done('Provider added.',result)}catch(error){formNotice(form,error.message);focusError(form,error.message)}});

    const formAction=(selector,path,build,message)=>document.querySelector(selector).addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget;formNotice(form,'');const data=Object.fromEntries(new FormData(form));try{const result=await api(path,build(data));form.closest('dialog').close();await done(message,result)}catch(error){formNotice(form,error.message);focusError(form,error.message)}});
    formAction('#provider-edit','/api/provider/edit',data=>({provider:data.provider,input:{...(data.name?{name:data.name}:{}),...(data.baseUrl?{baseUrl:data.baseUrl}:{}),...(data.codexHome?{codexHome:data.codexHome}:{}),...(data.nativeWebSearch?{nativeWebSearch:data.nativeWebSearch==='true'}:{})}}),'Provider saved.');
    formAction('#credential-set','/api/credential/set',data=>({provider:data.provider,secret:data.secret,...(data.credentialId?{credentialId:data.credentialId}:{}),...(data.label?{label:data.label}:{})}),'Credential saved.');
    formAction('#model-add','/api/model/add',data=>({provider:data.provider,input:{alias:data.alias||aliasFor(data.upstreamModel),upstreamModel:data.upstreamModel,...(data.reasoningEffort?{reasoningEffort:data.reasoningEffort}:{}),...(data.chatCompatibility?{chatCompatibility:data.chatCompatibility}:{}),...(capability(data)?{capabilities:capability(data)}:{}),cursorMaxMode:data.cursorMaxMode==='on'}}),'Model added.');
    formAction('#model-edit','/api/model/edit',data=>({alias:data.alias,input:data.clearCapabilities==='on'?{capabilities:null,cursorMaxMode:false}:{...(capability(data)?{capabilities:capability(data)}:{}),cursorMaxMode:data.cursorMaxMode==='on'}}),'Model saved.');
    const modelForm=document.querySelector('#model-add');let modelAliasEdited=false;modelForm.elements.alias.addEventListener('input',()=>{modelAliasEdited=true});modelForm.elements.upstreamModel.addEventListener('input',()=>{if(!modelAliasEdited)modelForm.elements.alias.value=aliasFor(modelForm.elements.upstreamModel.value)});

    const copyProxyKey=async()=>{try{const result=await api('/api/key/copy',{});toast(result.message||'Proxy key copied.')}catch(error){toast(error.message,true)}};
    document.addEventListener('click',async event=>{
      const trigger=event.target.closest('[data-action]');const action=trigger?.dataset.action;
      if(action==='show-add'){openProviderDialog();return}
      if(action==='open-providers'){selectView('providers');return}
      if(action==='open-bridge'){selectView('bridge');return}
      if(action==='copy-value'){await copy(trigger.dataset.value,trigger.dataset.label);return}
      if(action==='key-copy'){await copyProxyKey();return}
      if(action==='toggle-live'){live=!live;trigger.setAttribute('aria-pressed',String(live));trigger.textContent=live?'Live':'Paused';trigger.title=live?'Pause automatic updates':'Resume automatic updates';if(live)await refresh().catch(error=>say(error.message,'bad'));return}
      if(action==='refresh'){try{await refresh();toast('Status refreshed.')}catch(error){toast(error.message,true)}return}
      if(action==='bridge-restart'){const active=snapshot.runtime?.inFlightRequests||0;if(active){const answer=await ask({title:'Restart bridge',body:active+' active request'+(active===1?' is':'s are')+' still running. Restarting gives them the normal drain window, then may interrupt them.',confirm:'Restart'});if(!answer.ok)return}const previousPid=snapshot.runtime?.pid;trigger.disabled=true;restartPending=true;renderStatus();try{const result=await api('/api/bridge/restart',{});toast(result.message||'Bridge restart requested.');await waitForRestart(previousPid)}catch(error){toast(error.message,true)}finally{trigger.disabled=false;restartPending=false;await refresh().catch(error=>say(error.message,'bad'))}return}
      if(action==='cursor-apply'){const answer=await ask({title:'Repair Cursor',body:'Cursor must quit and reopen to save the active bridge endpoint, models, default, and Max Mode. Save open editors first.',confirm:'Repair and reopen'});if(answer.ok)try{const result=await api('/api/cursor/apply',{});await refresh();toast(result.message||'Cursor repaired.')}catch(error){toast(error.message,true)}return}
    });
    document.querySelector('#providers').addEventListener('click',async event=>{const node=event.target.closest('button[data-action]');if(!node)return;const provider=providerById(node.dataset.provider);try{if(node.dataset.action==='test'){node.disabled=true;const result=await api('/api/provider/test',{provider:node.dataset.provider});toast((result.ok?'Ready. ':result.limitation?'Limited. ':'Unready. ')+result.message,!result.ok&&!result.limitation);node.disabled=false;return}if(node.dataset.action==='edit'){const form=document.querySelector('#provider-edit');form.reset();form.elements.provider.value=provider.id;document.querySelector('[data-edit-provider]').textContent=provider.name;const codex=provider.type==='codex_subscription';for(const field of form.querySelectorAll('[data-codex-edit]'))field.hidden=!codex;for(const field of form.querySelectorAll('[data-openai-edit]'))field.hidden=codex;form.elements.baseUrl.value=codex?'':provider.baseUrl||'';form.elements.codexHome.value=codex?provider.codexHome||'':'';openDialog('#dlg-provider-edit',form);return}if(node.dataset.action==='add-model'){const form=document.querySelector('#model-add');form.reset();modelAliasEdited=false;form.elements.provider.value=provider.id;openDialog('#dlg-model',form);return}if(node.dataset.action==='add-credential'||node.dataset.action==='credential-replace'){const form=document.querySelector('#credential-set');form.reset();form.elements.provider.value=node.dataset.provider;form.elements.credentialId.value=node.dataset.credentialId||'';form.elements.label.value=node.dataset.label||'Primary';document.querySelector('#dlg-credential-title').textContent=node.dataset.credentialId?'Replace credential':'Add credential';openDialog('#dlg-credential',form);return}if(node.dataset.action==='set-default'){const result=await api('/api/default/set',{alias:node.dataset.alias});await done('Default route updated.',result);return}if(node.dataset.action==='model-edit'){const model=modelByAlias(node.dataset.alias);const form=document.querySelector('#model-edit');form.reset();form.elements.alias.value=model.alias;document.querySelector('[data-edit-alias]').textContent=model.alias;form.elements.contextWindowTokens.value=model.capabilities?.contextWindowTokens||'';form.elements.maxOutputTokens.value=model.capabilities?.maxOutputTokens||'';form.elements.cursorMaxMode.checked=model.cursorMaxMode===true;openDialog('#dlg-model-edit',form);return}if(node.dataset.action==='model-remove'){const answer=await ask({title:'Remove model',body:'Remove '+node.dataset.alias+'? Cursor loses this route when it next synchronizes.',confirm:'Remove'});if(answer.ok){const result=await api('/api/model/remove',{alias:node.dataset.alias});await done('Model removed.',result)}return}if(node.dataset.action==='credential-remove'){const answer=await ask({title:'Remove credential',body:'Remove this credential from macOS Keychain?',confirm:'Remove'});if(answer.ok){const result=await api('/api/credential/remove',{provider:node.dataset.provider,credentialId:node.dataset.credentialId});await done('Credential removed.',result)}return}if(node.dataset.action==='remove'){const holdsDefault=provider.models.some(model=>model.alias===snapshot.config.defaultModel);const replacements=holdsDefault?snapshot.config.providers.filter(item=>item.id!==provider.id).flatMap(item=>item.models).map(model=>model.alias):[];if(holdsDefault&&!replacements.length){toast('Add another model before removing the default provider.',true);return}const answer=await ask({title:'Remove provider',body:'Remove '+provider.name+' and its stored credentials?',confirm:'Remove',choices:holdsDefault?replacements:null});if(answer.ok){const body={provider:provider.id};if(holdsDefault)body.replacementDefault=answer.value;const result=await api('/api/provider/remove',body);await done('Provider removed.',result)}return}}catch(error){node.disabled=false;toast(error.message,true)}});

    const toggleRoute=target=>{const row=target.closest('[data-route]');if(!row)return false;openRoute=openRoute===row.dataset.route?null:row.dataset.route;renderActivity();return true};
    document.querySelector('#activity').addEventListener('click',event=>{toggleRoute(event.target)});
    document.querySelector('#activity').addEventListener('keydown',event=>{if(event.key!=='Enter'&&event.key!==' ')return;if(event.target.closest('[data-route]')){event.preventDefault();toggleRoute(event.target)}});
    document.querySelector('#key-actions').addEventListener('click',async event=>{const action=event.target.closest('[data-key]')?.dataset.key;if(!action)return;if(action==='copy'){await copyProxyKey();return}const answer=await ask({title:action==='rotate'?'Rotate proxy key':'Revoke proxy key',body:action==='rotate'?'Existing clients must use the new key. Paste the new key into Cursor afterwards.':'The bridge stops until a new key is created.',confirm:action==='rotate'?'Rotate':'Revoke'});if(!answer.ok)return;try{const result=await api('/api/key/'+action,{});toast(result.message||'Done.');await refresh()}catch(error){toast(error.message,true)}});

    let polling=false;setInterval(()=>{if(polling||!live||document.visibilityState!=='visible'||document.querySelector('dialog[open]'))return;polling=true;poll().catch(error=>say(error.message,'bad')).finally(()=>{polling=false})},1000);
    refresh().catch(error=>say(error.message,'bad'));})();
  </script>
</body>
</html>`;
}
