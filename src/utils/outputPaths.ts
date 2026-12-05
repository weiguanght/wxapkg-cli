import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function isWithin(root: string, target: string): boolean {
  const suffix = relative(root, target)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)
}

// Resolve existing parents even when the output directory does not yet exist.
export function resolveOutputDirectory(input: string): string {
  const target = resolve(input)
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isDirectory()) throw new Error(`Output path is not a directory: ${target}`)
    return realpathSync.native(target)
  }
  const missing = [basename(target)]
  let parent = dirname(target)
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    missing.unshift(basename(parent))
    parent = dirname(parent)
  }
  return join(realpathSync.native(parent), ...missing)
}

export function assertOutputFile(root: string, target: string): void {
  if (!isWithin(root, target) || !relative(root, target)) {
    throw new Error(`Refusing to save outside base directory: ${target}`)
  }
  const parts = relative(root, target).split(sep)
  let current = root
  // A retained output tree may contain links or entries of the wrong type.
  for (let i = 0; i <= parts.length; i++) {
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return
    const valid = i === parts.length ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()
    if (!valid) throw new Error(`Refusing to write through an incompatible output path: ${current}`)
    if (i < parts.length) current = join(current, parts[i])
  }
}
