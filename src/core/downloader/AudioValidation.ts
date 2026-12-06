import path from 'node:path'

// Signature/container checks, not a claim of decoder or full-stream integrity.
export function validateAudio(file: string, data: Buffer) {
  const ext = path.extname(file).toLowerCase()
  let valid = true
  if (ext === '.mp3') {
    let start = 0
    if (data.subarray(0, 3).toString() === 'ID3') {
      if (data.length < 10 || data[3] < 2 || data[3] > 4 || data.subarray(6, 10).some((v) => v > 127)) valid = false
      else
        start =
          10 + ((data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]) + (data[3] === 4 && data[5] & 16 ? 10 : 0)
    }
    let frame = false
    if (valid)
      for (let i = start; i + 4 <= Math.min(data.length, start + 65536); i++) {
        if (
          data[i] === 255 &&
          (data[i + 1] & 224) === 224 &&
          (data[i + 1] & 24) !== 8 &&
          (data[i + 1] & 6) !== 0 &&
          data[i + 2] >> 4 !== 15 &&
          ((data[i + 2] >> 2) & 3) !== 3
        ) {
          const version = (data[i + 1] >> 3) & 3,
            layer = (data[i + 1] >> 1) & 3,
            index = data[i + 2] >> 4,
            padding = (data[i + 2] >> 1) & 1
          const rates =
            version === 3
              ? layer === 3
                ? [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448]
                : layer === 2
                ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384]
                : [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
              : layer === 3
              ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]
              : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
          const sampleRate = [44100, 48000, 32000][(data[i + 2] >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
          const length =
            layer === 3
              ? (Math.floor((12 * rates[index] * 1000) / sampleRate) + padding) * 4
              : Math.floor(((layer === 1 && version !== 3 ? 72 : 144) * rates[index] * 1000) / sampleRate) + padding
          // Free-bitrate streams need a decoder/next-frame analysis; do not
          // accept a bare sync header as a complete audio resource.
          if (index && length >= 4 && i + length <= data.length) {
            frame = true
            break
          }
        }
      }
    valid = valid && frame
  } else if (ext === '.wav')
    valid = data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE'
  else if (ext === '.ogg') valid = data.length >= 27 && data.toString('ascii', 0, 4) === 'OggS' && data[4] === 0
  else if (ext === '.m4a') valid = data.length >= 16 && data.toString('ascii', 4, 8) === 'ftyp'
  else if (ext === '.aac') valid = data.length >= 7 && data[0] === 255 && (data[1] & 246) === 240
  else if (ext === '.flac') valid = data.length >= 8 && data.toString('ascii', 0, 4) === 'fLaC'
  if (!valid) throw new Error(`Invalid ${ext} audio signature/container`)
}
