import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };

export const APP_NAME = "cursor-codex-local";
export const APP_VERSION = packageJson.version;
export const APP_DIR = join(homedir(), ".cursor-codex-local");
export const CONFIG_PATH = join(APP_DIR, "config.json");
export const RUNTIME_PATH = join(APP_DIR, "runtime.json");
export const MODE_PATH = join(APP_DIR, "mode");
export const HELPER_STATE_PATH = join(APP_DIR, "helper-windows.json");
export const CURSOR_API_MODE_LOCK_PATH = join(APP_DIR, "cursor-api-mode.lock");
export const CURSOR_STATE_DB_PATH = join(homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
export const INSTALLATION_ID_PATH = join(APP_DIR, "installation-id");
export const PROCESS_LOCK_PATH = join(APP_DIR, "run.lock");
export const LIFECYCLE_LOCK_PATH = join(
  tmpdir(),
  `${APP_NAME}-${process.getuid?.() ?? userInfo().uid}`,
  "lifecycle.lock",
);
export const PROXY_LOG_PATH = join(APP_DIR, "proxy.log");
export const MAX_PROXY_LOG_BYTES = 5 * 1024 * 1024;
export const PROXY_LOG_CHECK_INTERVAL_MS = 60_000;
export const LAUNCH_AGENT_LABEL = "local.cursor-codex-local.session";
export const LAUNCH_AGENT_PATH = join(homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
export const CURSOR_HELPER_EXTENSION_ID = "cursor-codex-local.cursor-codex-local-helper";
export const CLI_SYMLINK_PATH = join(homedir(), ".local", "bin", APP_NAME);
export const CODEX_AUTH_PATH = join(homedir(), ".codex", "auth.json");
export const CODEX_MODELS_CACHE_PATH = join(homedir(), ".codex", "models_cache.json");
export const KEYCHAIN_SERVICE = "CURSOR_CODEX_LOCAL_PROXY_KEY";
export const KEYCHAIN_ACCOUNT = userInfo().username;
export const PROVIDER_CREDENTIAL_KEYCHAIN_SERVICE = "CURSOR_CODEX_LOCAL_PROVIDER_CREDENTIAL";
export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_OAUTH_REFRESH_URL = "https://auth.openai.com/oauth/token";
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const CLINEPASS_BASE_URL = "https://api.cline.bot/api/v1";
export const CLINEPASS_KEYCHAIN_SERVICE = "CLINEPASS_API_KEY";
export const CONVERSATION_MEMORY_TTL_MS = 24 * 60 * 60 * 1_000;
export const TURN_STATE_TTL_MS = 60 * 60 * 1_000;
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_STALE_MS = 8_000;
export const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;
export const UPSTREAM_FIRST_EVENT_TIMEOUT_MS = 60_000;
export const UPSTREAM_IDLE_EVENT_TIMEOUT_MS = 240_000;
export const DRAIN_TIMEOUT_MS = 10_000;
export const LAUNCHD_EXIT_TIMEOUT_SECONDS = 15;
export const DIRECT_PROCESS_STOP_TIMEOUT_MS = 15_000;
export const LAUNCHD_REMOVAL_TIMEOUT_MS = 20_000;
