import { spawn } from "node:child_process";
import { guardedProcessSignal } from "./networkGuard.js";

function buildProcessEnvironment(provider?: IsolatedProcessOptions["provider"]): NodeJS.ProcessEnv {
  const permitted = new Set([
    "HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG", "LC_ALL", "TERM", "TMP", "TEMP", "TMPDIR",
    "SYSTEMROOT", "WINDIR", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES",
    "PROGRAMDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "USERNAME", "WSL_DISTRO_NAME", "WSL_INTEROP",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "CODEX_HOME",
    "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  ]);
  // Авторизационные данные одного провайдера не нужны Git и другим рецензентам.
  if (provider === "codex") {
    permitted.add("OPENAI_API_KEY");
    permitted.add("CODEX_API_KEY");
  }
  if (provider === "claude") {
    permitted.add("ANTHROPIC_API_KEY");
    permitted.add("CLAUDE_CODE_OAUTH_TOKEN");
  }
  if (provider === "antigravity") permitted.add("GEMINI_API_KEY");
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => permitted.has(name.toUpperCase())));
}

export interface IsolatedProcessOptions {
  provider?: "codex" | "claude" | "antigravity";
  executablePath: string;
  argumentsList: string[];
  workingDirectoryPath: string;
  standardInputText?: string;
  environmentOverrides?: Record<string, string>;
  timeoutSeconds: number;
  abortSignal?: AbortSignal;
  maximumOutputBytes?: number;
}

export interface IsolatedProcessResult {
  exitCode: number;
  standardOutput: string;
  standardError: string;
  timedOut: boolean;
  aborted: boolean;
  outputTruncated: boolean;
  durationMilliseconds: number;
}

/**
 * Принудительно завершает всё дерево процессов (включая дочерние субшеллы и песочницы CLI):
 * на Windows — через taskkill /T /F, на POSIX — через отрицательный идентификатор группы процессов.
 */
function terminateProcessTree(processIdentifier: number | undefined): void {
  if (!processIdentifier || processIdentifier <= 0) {
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawn(
        "taskkill.exe",
        ["/PID", String(processIdentifier), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.on("error", () => undefined);
      killer.unref();
    } catch {
      // Игнорируем ошибку, если процесс уже завершился
    }
    return;
  }

  try {
    process.kill(-processIdentifier, "SIGKILL");
  } catch {
    try {
      process.kill(processIdentifier, "SIGKILL");
    } catch {
      // Процесс уже мёртв
    }
  }
}

/**
 * Запускает внешний CLI-процесс без риска deadlock буферов ОС:
 * подписка на чтение stdout/stderr активируется до записи в stdin,
 * ранний обрыв пайпа (EPIPE) перехватывается, а таймаут убивает всё дерево процессов.
 */
export async function runIsolatedProcess(
  options: IsolatedProcessOptions,
): Promise<IsolatedProcessResult> {
  options = { ...options, abortSignal: guardedProcessSignal(options.executablePath, options.abortSignal) };
  options.abortSignal?.throwIfAborted();
  const startedAt = Date.now();
  const maximumOutputBytes = options.maximumOutputBytes ?? 8 * 1024 * 1024;
  const isPosix = process.platform !== "win32";

  return new Promise<IsolatedProcessResult>((resolve, reject) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let outputTruncated = false;

    const childProcess = spawn(options.executablePath, options.argumentsList, {
      cwd: options.workingDirectoryPath,
      env: {
        ...buildProcessEnvironment(options.provider),
        ...options.environmentOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: isPosix,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stderrLength = 0;

    // Немедленно начинаем дренировать stdout и stderr до записи промпта в stdin
    childProcess.stdout.on("data", (chunk: Buffer) => {
      if (stdoutLength + chunk.length > maximumOutputBytes) outputTruncated = true;
      if (stdoutLength < maximumOutputBytes) {
        const remaining = maximumOutputBytes - stdoutLength;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutLength += slice.length;
      }
    });

    childProcess.stderr.on("data", (chunk: Buffer) => {
      if (stderrLength < maximumOutputBytes) {
        const remaining = maximumOutputBytes - stderrLength;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrLength += slice.length;
      }
    });

    // Защита от необработанного EPIPE/EOF, если дочерний CLI завершился с ошибкой флагов до чтения stdin
    childProcess.stdin.on("error", () => {
      // Реальная причина падения будет прочитана из stderr и кода возврата
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(childProcess.pid);
    }, Math.max(1, options.timeoutSeconds) * 1000);

    const handleAbort = (): void => {
      aborted = true;
      terminateProcessTree(childProcess.pid);
    };

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        handleAbort();
      } else {
        options.abortSignal.addEventListener("abort", handleAbort, { once: true });
      }
    }

    childProcess.on("error", (spawnError: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener("abort", handleAbort);
      }
      reject(spawnError);
    });

    childProcess.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener("abort", handleAbort);
      }

      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        standardOutput: Buffer.concat(stdoutChunks).toString("utf8"),
        standardError: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        outputTruncated,
        durationMilliseconds: Date.now() - startedAt,
      });
    });

    if (options.standardInputText !== undefined && options.standardInputText.length > 0) {
      childProcess.stdin.write(options.standardInputText, "utf8", () => {
        childProcess.stdin.end();
      });
    } else {
      childProcess.stdin.end();
    }
  });
}
