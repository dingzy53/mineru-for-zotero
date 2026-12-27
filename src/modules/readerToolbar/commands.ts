import type { FluentMessageId } from "../../../typings/i10n";
import { getString } from "../../utils/locale";
import { emitReaderToolbarDiagnostic, errorMessage } from "./diagnostics";
import type { ReaderMessageId } from "./types";

/** Report a failed command without logging attachment keys or selection data. */
export async function runReaderToolbarCommand(
  reader: _ZoteroTypes.ReaderInstance,
  command: string,
  action: () => void | Promise<unknown>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    emitReaderToolbarDiagnostic("MinerU reader toolbar command failed", {
      command,
      readerInstanceID: reader._instanceID,
      error: errorMessage(error),
    });
  }
}

/** Resolves reader-toolbar Fluent string with optional arguments. */
export function readerString(
  id: ReaderMessageId,
  args?: Record<string, string | number>,
): string {
  if (args) {
    return getString(id as FluentMessageId, { args });
  }
  return getString(id as FluentMessageId);
}
