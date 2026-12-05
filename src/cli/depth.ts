import { InvalidArgumentError } from 'commander'

export function parseDepth(value: string): number {
  const depth = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(depth)) {
    throw new InvalidArgumentError('depth must be a non-negative integer')
  }
  return depth
}
