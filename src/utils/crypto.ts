import * as CryptoJS from 'crypto-js'

export function BufferToWordArray(buffer: Buffer): CryptoJS.lib.WordArray {
  return CryptoJS.lib.WordArray.create(buffer as unknown as number[], buffer.length)
}

export function WordArrayToBuffer(wordArray: CryptoJS.lib.WordArray): Buffer {
  return Buffer.from(wordArray.toString(CryptoJS.enc.Hex), 'hex')
}

export function encryptBuffer(buffer: Buffer, password: string, salt: string, iv: string): Buffer {
  if (buffer.length % 32 !== 0) throw Error('Invalid buffer Length: ' + buffer.length)
  const key = CryptoJS.PBKDF2(password, salt, {
    keySize: 256 / 32,
    iterations: 1000,
    hasher: CryptoJS.algo.SHA1,
  })
  const cipher = CryptoJS.AES.encrypt(BufferToWordArray(buffer), key, {
    iv: CryptoJS.enc.Utf8.parse(iv),
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.NoPadding,
  })
  return WordArrayToBuffer(cipher.ciphertext)
}

export function decryptBuffer(buffer: Buffer, password: string, salt: string, iv: string): Buffer {
  if (buffer.length % 32 !== 0) throw Error('Invalid buffer Length: ' + buffer.length)
  const key = CryptoJS.PBKDF2(password, salt, {
    keySize: 256 / 32,
    iterations: 1000,
    hasher: CryptoJS.algo.SHA1,
  })
  const cipher = CryptoJS.AES.decrypt(BufferToWordArray(buffer).toString(CryptoJS.enc.Base64), key, {
    iv: CryptoJS.enc.Utf8.parse(iv),
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.NoPadding,
  })
  return WordArrayToBuffer(cipher)
}

/** Decrypt the PC WeChat V1MMWX wrapper around a wxapkg buffer. */
export function decryptWxapkgBuffer(
  wxAppId: string,
  encryptedData: Buffer,
  salt = 'saltiest',
  iv = 'the iv: 16 bytes',
): Buffer {
  const encryptedHeader = encryptedData.subarray(6, 6 + 1024)
  const encryptedContents = encryptedData.subarray(6 + 1024)
  if (encryptedData.subarray(0, 6).toString() !== 'V1MMWX' || encryptedHeader.length !== 1024) {
    throw new Error('Invalid V1MMWX wxapkg buffer')
  }

  const header = decryptBuffer(encryptedHeader, wxAppId, salt, iv)
  const xorKey = wxAppId.length < 2 ? 0x66 : wxAppId.charCodeAt(wxAppId.length - 2)
  const contents = Buffer.allocUnsafe(encryptedContents.length)
  for (let i = 0; i < encryptedContents.length; i++) {
    contents[i] = encryptedContents[i] ^ xorKey
  }
  return Buffer.concat([header.subarray(0, 0x3ff), contents])
}
export function md5(b64Str: string, fromBase64: true): string
export function md5(buffer: Buffer): string
export function md5(message: string): string
export function md5(_message: string | Buffer | CryptoJS.lib.WordArray, fromBase64?: boolean): string {
  let message: string | CryptoJS.lib.WordArray
  if (typeof _message === 'string' && fromBase64) {
    message = CryptoJS.enc.Base64.parse(_message)
  } else if (_message instanceof Buffer) {
    message = BufferToWordArray(_message)
  } else message = _message as string | CryptoJS.lib.WordArray
  return CryptoJS.MD5(message).toString(CryptoJS.enc.Hex)
}
