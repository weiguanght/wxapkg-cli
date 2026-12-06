export type FileProgress = {
  phase: 'extract' | 'parse' | 'write' | 'cache'
  completed: number
  total: number
  packageIndex?: number
  packageTotal?: number
}
export type ProgressCallback = (event: FileProgress) => void
export function validProgress(event: any): event is FileProgress {
  return (
    ['extract', 'parse', 'write', 'cache'].includes(event?.phase) &&
    Number.isSafeInteger(event.completed) &&
    Number.isSafeInteger(event.total) &&
    event.completed >= 0 &&
    event.completed <= event.total &&
    event.total <= 1000000 &&
    ['packageIndex', 'packageTotal'].every(
      (k) => event[k] === undefined || (Number.isSafeInteger(event[k]) && event[k] >= 0 && event[k] <= 1000000),
    )
  )
}
export function printFileProgress(event: FileProgress) {
  if (!validProgress(event)) return
  process.stderr.write(
    JSON.stringify({
      schemaVersion: 1,
      event: 'progress',
      command: 'unpack',
      phase: event.phase,
      completed: event.completed,
      total: event.total,
      ...(event.packageIndex !== undefined
        ? { packageIndex: event.packageIndex, packageTotal: event.packageTotal }
        : {}),
    }) + '\n',
  )
}
