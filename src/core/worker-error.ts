import { t } from './i18n'

/**
 * Error text posted by the model workers, worded on the page where the catalog is loaded.
 * The workers themselves have no catalog; anything not listed here is a message from a
 * dependency and is passed through unchanged.
 */
export function workerError(message: string): string {
  if (message === 'nothing to translate') return t('nothing to translate')
  if (message === 'download not allowed') return t('download not allowed')
  if (message === 'a model file is larger than its pinned size') return t('a model file is larger than its pinned size')
  if (message === 'regex output too large') return t('regex output too large')
  const model = /^model not allowed: (.*)$/.exec(message)
  if (model) return t('model not allowed: {model}', { model: model[1] })
  const token = /^the model has no (.*) token$/.exec(message)
  if (token) return t('the model has no {token} token', { token: token[1] })
  const pinned = /^not a pinned model file: (.*)$/.exec(message)
  if (pinned) return t('not a pinned model file: {url}', { url: pinned[1] })
  const stopped = /^(.*) stopped downloading$/.exec(message)
  if (stopped) return t('{file} stopped downloading', { file: stopped[1] })
  const digest = /^(.*) does not match its pinned SHA-256$/.exec(message)
  if (digest) return t('{file} does not match its pinned SHA-256', { file: digest[1] })
  return message
}
