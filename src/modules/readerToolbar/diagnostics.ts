/** Converts an unknown thrown value into a readable diagnostic message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The local toolkit already writes to Zotero.debug. */
export function emitReaderToolbarDiagnostic(
  message: string,
  payload: Record<string, unknown>,
): void {
  if (typeof ztoolkit !== "undefined") ztoolkit.log(message, payload);
}
