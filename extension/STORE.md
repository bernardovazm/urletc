# Store listing

Name and short description come from `_locales/`. Category: Productivity. Languages: English,
Portuguese (Brazil), Spanish.

**Single purpose.** Ask the AI chat site you already use from the AI chat in urletc, and show
its reply there.

**Description.**

> urletc is a free toolbox in the browser: rooms, chat, files, tools and the terminals of your
> own computers. This extension connects its AI chat to Gemini or ChatGPT, with the account you
> already have and no API key. Ask in urletc: the question goes to a tab of its own, and the
> reply comes back into urletc, where each command it suggests has a Run button for the
> computer you pick. The extension only uses tabs it opened, never your other chats, and
> sends nothing anywhere else.

**Permission reasons.**

- `storage`: remembers, until the browser closes, which chat tab belongs to which urletc page.
- `urletc.vercel.app`: receives the question from the AI chat and hands it the reply.
- `gemini.google.com`, `chatgpt.com`: types the question and reads its reply, in tabs the
  extension opened.

**Data use.** Handles website content (the question and its reply), only to pass it between
those two pages. Nothing is collected, sold, or sent to the developer. No remote code.

**Privacy policy URL.** `https://github.com/bernardovazm/urletc/blob/main/extension/README.md`
