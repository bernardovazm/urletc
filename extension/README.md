# urletc browser extension

Lets the AI chat in [urletc](https://urletc.vercel.app) ask ChatGPT or Gemini with no API key.
The question goes to a tab the extension opens, and the reply comes back into the chat, with a
Run button on each command.

- Your account is left out by default. With Allow in Incognito on (the extension's Details page
  in the browser), each question goes to a private window. With it off, ChatGPT is asked in a
  temporary chat if you are signed in, which your history does not keep; Gemini has none to
  open, so it is asked as you are there. "Use my account there" in the chat's settings changes
  that.

- It works only on `urletc.vercel.app`, `gemini.google.com` and `chatgpt.com`, and only in chat
  tabs it opened itself. Chats you have open are neither read nor typed into.
- It sends nothing anywhere else and keeps only which tab belongs to which urletc page, until
  the browser closes.
- When a site asks for something first (signing in, its terms, a check), urletc says so and
  shows that tab. The extension presses nothing there for you.
- Each site's own terms apply to what is asked there. Some restrict automated use.

## With urletc on a computer

A computer in the room running urletc (urletc.exe, or `node urletc.mjs`) answers the chat for
every device there, in a Chrome or Edge window of its own with this extension in it, signed in
nowhere. Nothing is then needed in your own browser. "Answer the AI chat" in the menu of its icon
by the clock, or `urletc ai off`, turns that off.

## Install

Chrome, Edge or another Chromium browser, 116 or later:

1. Download [urletc-extension.zip](https://urletc.vercel.app/urletc-extension.zip). Leave it zipped.
2. Open `chrome://extensions` and turn on Developer mode, at the top right.
3. Drop the zip on that page. The open urletc tab finds the extension by itself.

The AI chat's settings show the same steps. Developer mode has to stay on, and nothing updates the extension
by itself: the settings say when there is a newer one, which is dropped the same way.

From a checkout, Load unpacked with this folder works too.

## Stores

`npm run extension` writes `urletc-extension.zip` for the Chrome and Edge stores and
`urletc-extension-firefox.zip` for addons.mozilla.org (Firefox 140 or later). Design and
measurements: [ARCHITECTURE.md](../ARCHITECTURE.md), 4.6. The store texts are in
[STORE.md](STORE.md).
