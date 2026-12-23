// Names a peer chose (a device, a file), as rooms and the room log show them. Plain JavaScript,
// without imports, so the Node program reads it as well.

export const MAX_NAME = 40

/** A name with nothing that can start a line, a fence or a control sequence in a transcript, or
 *  turn part of itself around (a file "holidayU+202Egpj.exe" read as "holidayexe.jpg"): control
 *  and format characters, line and paragraph separators and backticks become spaces. */
export const cleanName = (s, max = MAX_NAME) =>
  String(s)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

const MAX_FILE_NAME = 80

/** A file's name cleaned the same way. A long one is cut in the middle and keeps its extension,
 *  which says what the file is and what opens it. */
export const cleanFileName = (s) => {
  const name = cleanName(s, 1000)
  if (name.length <= MAX_FILE_NAME) return name
  const ext = /\.[^.\s]{1,10}$/.exec(name)?.[0] ?? ''
  return `${name.slice(0, MAX_FILE_NAME - ext.length - 1).replace(/[\ud800-\udbff]$/, '')}…${ext}`
}
