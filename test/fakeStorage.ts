import type { StorageAdapter } from "../src/modules/storage";

export function fakeStorage(): StorageAdapter {
  return {
    getAttachmentDir: () => "",
    hasReadyResult: async () => false,
    hasLiteResult: async () => false,
    readParseStatus: async () => ({ preciseReady: false, liteReady: false }),
    listParseStatuses: async () => new Map(),
    readManifest: async () => {
      throw new Error("not needed");
    },
    readMarkdown: async () => "",
    readPreferredMarkdown: async () => "",
    readBoxes: async () => [],
    getPreferredMarkdownPath: async () => "",
    readImageDataURL: async () => null,
    readResultContentFlags: async () => ({ hasImages: false, hasBoxes: false }),
    deleteResult: async () => {},
    getAttachmentDirSize: async () => 0,
    migrateInlineImages: async () => {},
    readManifestSafe: async () => null,
    readLiteManifestSafe: async () => null,
    writeResult: async () => {},
    writeFailedResult: async () => {},
    writeLiteResult: async () => {},
    countReadyResults: async () => 0,
    openDataFolder: async () => {},
  };
}
