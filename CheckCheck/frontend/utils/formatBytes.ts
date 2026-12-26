/** "0 MB", "0.4 MB", "12 MB", "1.5 GB". Units of 1024, as in the server settings. */
export function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  const [value, unit] = mb >= 1024 ? [mb / 1024, "GB"] : [mb, "MB"];
  if (bytes > 0 && mb < 0.1) return "less than 0.1 MB";
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${unit}`;
}
