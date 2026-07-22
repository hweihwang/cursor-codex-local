export class Logger {
  constructor(private readonly verboseEnabled = false) {}

  info(message: string): void {
    process.stderr.write(`[cursor-codex-local] ${message}\n`);
  }

  warn(message: string): void {
    process.stderr.write(`[cursor-codex-local] warning: ${message}\n`);
  }

  error(message: string): void {
    process.stderr.write(`[cursor-codex-local] error: ${message}\n`);
  }

  verbose(message: string): void {
    if (this.verboseEnabled) process.stderr.write(`[cursor-codex-local] debug: ${message}\n`);
  }

  requestShape(body: Record<string, unknown>): void {
    if (!this.verboseEnabled) return;
    const input = Array.isArray(body.input) ? body.input : [];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const itemTypes = input.map((item) => {
      const value = item as Record<string, unknown>;
      return `${String(value.type ?? "message")}:${String(value.role ?? "-")}`;
    });
    this.verbose(`request model=${String(body.model ?? "-")} input=[${itemTypes.join(",")}] tools=${tools.length}`);
  }
}
