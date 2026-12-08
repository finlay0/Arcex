import { execFile } from "node:child_process";

/** How a program run went: `ok` when it exited cleanly, `missing` when it isn't installed. */
export type Ran<Out = string> = { ok: boolean; out: Out; err: string; code: number | string | null; missing: boolean };
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; windowsVerbatimArguments?: boolean };

/** Output past `maxBuffer` stops the program and reports this code. */
export const TOO_MUCH_OUTPUT = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

/**
 * Runs a program without a shell and collects its output as bytes. Never throws. Its input is closed at once, so a
 * program that asks a question gets no answer rather than waiting.
 */
export function runBytes(file: string, args: string[], options: RunOptions = {}): Promise<Ran<Buffer>> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { windowsHide: true, maxBuffer: 8_000_000, ...options, encoding: "buffer" }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" || typeof error.code === "string" ? error.code : null) : 0;
      resolve({ ok: !error, out: stdout, err: stderr.toString().trim(), code, missing: code === "ENOENT" });
    });
    child.stdin?.end();
  });
}

/**
 * How to start an installed CLI. An npm `.cmd` shim on Windows only runs through cmd.exe: its path goes in an
 * environment variable, so cmd never parses it, and only plain words may follow it on the command line.
 */
export function cliLaunch(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  if (process.platform !== "win32" || !/\.cmd$/i.test(executable)) return { file: executable, args, options: { env, windowsVerbatimArguments: false } };
  if (args.some((arg) => !/^[\w@./:=-]+$/.test(arg))) throw new Error("That command can't be passed safely to the provider CLI.");
  return {
    file: "cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", `""%ARCEX_CLI%" ${args.join(" ")}"`],
    options: { env: { ...env, ARCEX_CLI: executable }, windowsVerbatimArguments: true },
  };
}

/** Runs a program without a shell and collects its output as text. Never throws. */
export async function runFile(file: string, args: string[], options: RunOptions = {}): Promise<Ran> {
  const ran = await runBytes(file, args, options);
  return { ...ran, out: ran.out.toString() };
}
