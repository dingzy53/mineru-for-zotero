/** Zotero builds the HTTP status line using its own reason phrase table.
 * Register these on either entry point, preserving native values. */
export function ensureServerStatusText(
  codes: Record<number, string> = Zotero.Server.responseCodes as Record<
    number,
    string
  >,
): void {
  codes[202] ??= "Accepted";
  codes[401] ??= "Unauthorized";
  codes[405] ??= "Method Not Allowed";
}
