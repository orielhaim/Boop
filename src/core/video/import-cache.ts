import { Directory, Paths } from "expo-file-system";

let imports: Directory | undefined;
let cleaned = false;

export function videoImportDirectory() {
  imports ??= new Directory(Paths.cache, "video-imports");
  return imports;
}

/** Retire crash leftovers only when the first new import is about to start. */
export function prepareVideoImportDirectory() {
  const directory = videoImportDirectory();
  if (!cleaned) {
    if (directory.exists) directory.delete();
    cleaned = true;
  }
  return directory;
}
