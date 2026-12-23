# urletc browser extension

Lets the AI chat in [urletc](https://urletc.vercel.app) ask Gemini or ChatGPT with your own
session there and no API key. The question goes to a tab the extension opens beside urletc,
and the reply comes back into the chat, with a Run button on each command.

- It works only on `urletc.vercel.app`, `gemini.google.com` and `chatgpt.com`, and only in chat
  tabs it opened itself. Chats you have open are neither read nor typed into.
- It sends nothing anywhere else and keeps only which tab belongs to which urletc page, until
  the browser closes.
- When a site asks for something first (signing in, its terms, a check), urletc says so and
  shows that tab. The extension presses nothing there for you.
- Each site's own terms apply to what is asked there. Some restrict automated use.

## Install from source

Chrome, Edge or another Chromium browser, 116 or later: open `chrome://extensions`, turn on
Developer mode, choose Load unpacked and pick this folder, then reload urletc.

`npm run extension` writes `urletc-extension.zip` for a store upload. Design and
measurements: [ARCHITECTURE.md](../ARCHITECTURE.md), 4.6. The store texts are in
[STORE.md](STORE.md).
