import { spawn } from "node:child_process";

export interface IsolatedProcessOptions {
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
  const startedAt = Date.now();
  const maximumOutputBytes = options.maximumOutputBytes ?? 8 * 1024 * 1024;
  const isPosix = process.platform !== "win32";

  return new Promise<IsolatedProcessResult>((resolve, reject) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const childProcess = spawn(options.executablePath, options.argumentsList, {
      cwd: options.workingDirectoryPath,
      env: {
        ...process.env,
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
