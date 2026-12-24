// Preferences owned by more than one surface. The auto-OCR mode is written by Settings and by
// the Clipboard card, which reads the images, so the key, the legal values and the default live
// here instead of in two places that have to agree. Writing it dispatches an event so a second
// open surface repaints instead of showing a stale control.
import { getItem, setItem } from './store'

/** off: never read images. show: read, leave the clipboard alone. copy: read and copy. */
export type OcrMode = 'off' | 'show' | 'copy'
export const OCR_MODE_EVENT = 'wt:ocr-mode'

/**
 * Default 'show': the text of an image is there to copy, and the clipboard still holds the image
 * that was copied, or whatever else it held.
 */
export async function getOcrMode(): Promise<OcrMode> {
  try {
    const v = await getItem<string>('image-ocr')
    if (v === 'off' || v === 'copy') return v
    return 'show'
  } catch {
    return 'show'
  }
}

export async function setOcrMode(mode: OcrMode): Promise<void> {
  await setItem('image-ocr', mode)
  window.dispatchEvent(new CustomEvent<OcrMode>(OCR_MODE_EVENT, { detail: mode }))
}

/** Translating text read from images (src/tools/translate.ts). auto: translate when nothing
 *  has to be downloaded first, offer a button otherwise. ask: always wait for a click. */
export type TranslateMode = 'auto' | 'ask' | 'off'

export async function getTranslateMode(): Promise<TranslateMode> {
  try {
    const v = await getItem<string>('ocr-translate')
    return v === 'ask' || v === 'off' ? v : 'auto'
  } catch {
    return 'ask'
  }
}

export async function setTranslateMode(mode: TranslateMode): Promise<void> {
  await setItem('ocr-translate', mode)
}
