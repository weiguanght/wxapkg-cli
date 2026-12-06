import { AUDIO_EXTENSION, assetDestination, discoverRemoteAssets, readAssetManifest } from './RemoteAssets'
export { AUDIO_EXTENSION }
export type MediaFile = { path: string; url: string; sha256?: string; bytes?: number }
export type MediaIssue = { bundle: string; path?: string; reason: string }
export function mediaDestination(input: string): string {
  if (!AUDIO_EXTENSION.test(new URL(input).pathname)) throw new Error('Expected an explicit HTTP(S) audio file URL')
  return assetDestination(input)
}
export function readMediaManifest(file?: string): MediaFile[] {
  return readAssetManifest(file, true)
}
export function discoverScriptMedia(root: string) {
  return discoverRemoteAssets(root, true)
}
