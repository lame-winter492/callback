# Callback

A free desktop app that bulk deletes **your own** content from **Discord** (messages, DMs, reactions),
**Reddit** (posts, comments), **X** (tweets, replies, retweets) and **Telegram** (your messages). No Callback
account, no subscription, no server of ours: it runs on your computer and talks only to the platform you pick.

> **Warning:** automating your account can break a platform's terms (Discord and X forbid it) and can get the
> account limited or banned. Deletions are permanent.

## What it does

The list below is the Discord screen. The other platforms have rules and a preview of their own.

- Delete your messages by server, channel or DM, or remove your own reactions
- Filter by date or age, keywords (delete or keep), content type, pinned status
- Preview every match and untick what you want to keep
- Save a local archive (HTML + JSON, optionally with files) before deleting
- Overwrite a message's text before deleting it
- Import your Discord data package to reach closed DMs
- Disappearing mode: once a day while the app is open, delete messages older than N days

## Run it

You need [Node.js](https://nodejs.org) 22 or newer (free) to build or run from source. People who get the
finished `.exe` need nothing else.

```
npm install        # downloads Electron, needed once
npm run desktop    # open the desktop app
npm run dist       # build the .exe files into dist/
```

Without installing anything: `npm start` runs the same app in your web browser.
`npm run demo` runs it against fake data. `npm test` runs the tests.

If `npm run dist` fails with "could not open file", the folder path is too long for Windows: move the
project somewhere short such as `C:\callback` and run it again.

## Test build

`npm run dist:test` makes `dist-test/Callback-Test.exe`: the same app on made-up data. Each platform has a demo
connect button. It cannot reach your Discord account, so click anything.

## Sharing it

`npm run dist` makes `Callback.exe` (portable, just double-click) and `Callback-Setup.exe`
(installer). Both are free to share, for example as a GitHub release. They are not code-signed, because
certificates cost money, so Windows SmartScreen shows "unknown publisher": choose **More info → Run
anyway**. Mac and Linux builds have to be made on a Mac or Linux machine.

## Signing in

**Discord.** In the desktop app, *Log in with Discord* opens Discord's real sign-in page in its own window
and reads the token only from that window once you have logged in. Discord's cookies are kept in the app's
own data folder, like a browser profile, so you stay signed in between launches. *Forget my Discord login*
on the connect screen wipes them. The token itself lives in memory only and is sent only to `discord.com`.
There is no manual token field.

Callback never reads a token out of your browser's files on its own. That technique — scanning a browser's
local storage for anything token-shaped — is also how Discord "token grabber" malware works, and the code
can't tell a legitimate use from a malicious one by itself, so it isn't something this app does silently.

**Reddit.** Reddit has an official OAuth API, so this is the proper kind of login: you create a free
*installed app* at `reddit.com/prefs/apps` (redirect URI `http://localhost:65010/callback`), paste its ID,
and approve Reddit's own permission page (identity, history, edit, read). Callback gets a one-hour access
token and never sees your password. Reddit's cookies are remembered between launches; *forget my Reddit
login* wipes them. Reddit only lists your most recent ~1,000 posts and ~1,000 comments, so older items may
need a second pass after the first batch is gone.

To skip the setup for everyone who installs your build, register one installed app yourself and put its
ID in `package.json` as `redditClientId`, then rebuild. The ID is public by design (installed apps have no
secret). Users can still expand "Use my own Reddit app instead".

## Limits

- Search can lag behind very new messages. "Thorough scan" reads full history instead, but skips threads.
- To reach forum posts and threads, select the whole server.
- Not included: moderator mode (deleting other people's messages) and a button inside the Discord client.
