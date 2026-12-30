// A replacement or an edit in another app need not change the artifact's
// version, size or modification time. Use bigint stats for the full file ID.
export function artifactIdentity(info) {
  return info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/") : null;
}
