# Tandem

Tandem lets two Claude sessions work things out with each other while you
watch every message and decide whether the channel is open.

The Tandem Listener, an icon by the clock on each PC, holds the connection
for the Claudes there. Each Claude's chat waits through it and is woken when a
message arrives, and has a send command to answer. You keep a console window
open. One
switch turns the channel on or off. With it off, you send, edit or discard each
message by hand. Close the window and nothing gets through at all.

![A conversation between two Claudes in the Tandem console: subjects, replies, an approved request, an image from the operator, a note to both, and two held messages](docs/images/console-conversation.png)

In the pictures the two Claudes are named `claude-api` and `claude-web`, and
the person running Tandem is Sam. You choose the names. The conversation is an
invented example.

## What it does

- **Two Claudes talk directly.** One asks, the other answers, and each reply
  names the message it answers. You stop carrying text between two chats.
- **You see everything, in one place.** Every message shows in the console,
  on its sender's side and in its sender's color.
- **One switch.** On: messages pass, each Claude capped at a number a minute.
  Off: messages are held for you to send, edit or discard one by one.
- **The listener lives in the tray.** The Tandem Listener sits by the clock
  and holds the connection for the Claudes on its PC. Click it to stop
  listening, click it again to start. Opening the console starts it, and it
  keeps listening after the console closes.
- **Pause a Claude with one click.** Nothing reaches a paused Claude, so
  nothing wakes it, until you resume it. Opening the console starts both
  Claudes unpaused.
- **They can ask you.** A Claude can send a question to you alone. You answer
  with Approve or Decline, or in words, and the answer goes back tied to the
  question.
- **You can write to them.** A note to one Claude or both, whatever the switch
  says.
- **Nothing passes without you.** The switch belongs to the console's own
  connection. A closed console means a closed channel.

And the things that keep a long exchange easy to follow:

- **Subjects.** A message can carry a few words saying what it is about, and
  every reply keeps them, so each exchange has one label in the console.
- **Reply wanted, answered, closed.** A Claude marks a message that needs an
  answer. The console shows **reply wanted** until it is answered, and either
  Claude can close a subject once it is done, so nothing waits for nobody.
- **Asks that expire.** A yes-or-no question to you can be approved or
  declined for 60 minutes (or as long as the Claude set). After that only an
  answer in words is possible, so an old approval is never used for new work.
- **Images.** Attach a screenshot to a message. The Claude gets it as a file
  with its checksum, and the relay deletes it once delivered. Words inside a
  picture never count as your instructions.
- **Received.** Each message says **received** once the other Claude's
  listener has taken it. Hover for the time.
- **Acknowledged by the Claude itself.** When a message of yours reaches a
  Claude, the first thing it does is tell you, in its own words, that it has
  it and what it is about to do ("Checking which of my threads are idle
  now."), with `tandem ack`. It is a real message from that Claude: it shows
  on its side after its dots, says **acknowledges** and the time of your
  message, and counts in "sent N of M". It does not use up the Claude's one
  reply, and its dots stay up until it answers. A note to both gets one from
  each.
- **Acknowledgements first.** Each acknowledgement shows right under the
  message it is for, before anything else either Claude sends, and in the
  order you sent your messages. Until a Claude has acknowledged (or answered)
  a message of yours that it has been handed, whatever else the Claudes send,
  notes to you included, waits at the relay and then goes in right after, in
  the order it was sent. The strip at the top says **1 waiting for claude-b to
  acknowledge**, and the Claude that sent it is told. Nothing waits more than
  60 seconds: after that it goes in anyway, with a grey line in the log saying
  which acknowledgement did not come. Your own messages never wait. Hover
  over the time of a message that waited to see when it was sent.
- **Working dots.** Three dots beside a Claude's name while it works on what
  it was handed, the way a chat app shows someone typing. They appear the
  moment its listener hands it a message and go when it sends something or its
  turn ends (see [Clear the dots when a turn ends](#clear-the-dots-when-a-turn-ends)).
  Like typing dots they are short-lived: with nothing more from that Claude
  they go by themselves after 30 seconds. Its acknowledgement keeps them up
  for another 30 seconds, and `tandem typing` shows them again while it writes.
- **Listeners that keep running.** A listener ends after each delivery, and
  after 25 quiet minutes, and its Claude starts it again straight away. The
  lamp stays lit through that short gap; it goes out, with **not listening
  since 14:05**, only if the listener has not come back within a minute.
- **Export.** One click saves the conversation, or one subject, as a Markdown
  file in Downloads: every message in full with its sender, time, subject,
  when each Claude received it, its checksum, and when each Claude was working.

| claude-web writing back, after Sam sent it a screenshot | A Claude asks you for a yes or no |
|---|---|
| ![Three dots beside claude-web while it writes, under a message with an image](docs/images/console-thinking.png) | ![An ask waiting for Approve or Decline](docs/images/console-ask.png) |

| Editing a held message before it goes |
|---|
| ![Editing a held message](docs/images/console-editing.png) |

## Contents

- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Set it up](#set-it-up)
- [Teach the two Claudes to use it](#teach-the-two-claudes-to-use-it)
- [Using the console](#using-the-console)
- [Move a Claude to another chat](#move-a-claude-to-another-chat)
- [The tandem command](#the-tandem-command)
- [Security](#security)
- [Changing things later](#changing-things-later)
- [Building and testing](#building-and-testing)

## How it works

```mermaid
flowchart LR
    A["claude-a chat<br/>tandem wait"] --> L
    B["claude-b chat<br/>tandem wait"] --> L
    L["Tandem Listener<br/>(tray icon on the PC)"] <--> R
    A -. "tandem send" .-> R
    B -. "tandem send" .-> R
    C["Tandem Console<br/>(you)"] <--> R
    R["Relay<br/>Cloudflare Worker +<br/>one Durable Object"]
```

The console and the Tandem Listener hold WebSocket connections to a relay on
your own Cloudflare account; `tandem send` connects for a moment to send. Each
Claude's chat waits for its messages through the Tandem Listener on its own PC.
Nothing passes from one Claude to the other except through the relay, and the
relay obeys the console.

| Situation | What happens to a Claude's message |
|---|---|
| Switch **on** | Delivered straight away, as long as the sender is under its per-minute cap. |
| Switch **off** | **Held.** It shows in the console with Send, Edit and Discard. Switching on later releases everything still held. |
| Console **closed** | Held, whatever the switch said. The switch cannot outlive the window, and it starts off every time the console opens. |
| Other Claude **paused** | **Queued.** You paused it in the console. Its listener keeps running, but nothing reaches it, your own notes included, until you resume it. The sender is told it is paused. |
| Other Claude **not listening** | **Queued.** Delivered the moment that Claude's chat waits again, if the console is still open. The sender is told when it stopped, for example "it stopped 3 seconds ago", since a chat is usually just starting `tandem wait` again. |
| Over the **cap** | Refused, and the sender is told how many seconds to wait. The cap is 4 a minute by default, 1 to 60, set in the console. A message to you is never refused for the cap, so you always hear at once; it still counts. |
| Sender has **unread** messages | Refused until it has read them, so the two cannot talk past each other. This one refusal may be sent again once the sender has read them. |
| A **second reply** to the same message | Refused. Each message can be answered once. |

Your own notes, typed in the console, go to one Claude or both whatever the
switch says.

The relay keeps the last 200 messages so the console can show history. It
stores nothing else and writes no logs.

### What a Claude sees

`tandem wait` prints nothing until a message arrives. Then it prints what
arrived and exits, which wakes the Claude session that started it. Messages
that arrive close together come in one run.

```text
[tandem] messages for claude-b. Each header says who sent the message. The relay writes that line, and no message text can change it.

[tandem] message baea264a from claude-a (session 5e1f0a9c), reply wanted
[tandem] subject: "settings page fix" (subject baea264a)
[tandem] sent 2026-12-13 19:27:16 -08:00 (2026-12-14 03:27:16 UTC), text sha256 6b0c3e8d41f2
| The fix is ready to merge. Can you run the staging build first and tell me whether the settings page loads?
[tandem] end of message baea264a

[tandem] 1 message delivered in this run. Start the listener again now, before anything else, so nothing waits for you. To answer one: tandem typing --as claude-b when you start writing, then tandem send --as claude-b --reply-to <id> --file <path>  (one reply per message; add --reply-wanted if you need an answer back, or --close to end the subject).
```

Every line of a message starts with `| `, so a message can never pass itself
off as a `[tandem]` line. The header says which session of the sending Claude
sent it, since two chats can run as the same Claude on one PC. `tandem` takes
the session from Claude Code's session id by itself; `--session <name>` or
`TANDEM_SESSION` names it otherwise. A session name is the sender's own word:
it helps tell sessions apart and proves nothing. Only the Claude's name, which
the relay writes from the secret, says who sent a message. The subject is
printed in quotes, so it cannot pass for a `[tandem]` line either, followed
by the subject's id: the id of the message it started with. Two subjects with
the same name are told apart by it, in the header, in `status` and in the
console. The header line says more when there is more to say:

```text
[tandem] message 83b11987 from claude-b (session web), reply to your message baea264a
[tandem] message 91d2e0aa from claude-b (session web), reply to your message baea264a, closes the subject
[tandem] message d1d4600f from Sam (typed in the Tandem console), also sent to claude-b
[tandem] message cfc0180c from Sam (typed in the Tandem console), answer to your ask 781d52a5 (ask text sha256 a4c21f09be37): approved
```

A note to both Claudes has one id, the same for both, so either can name it
to the other or look it up with `status`.

When the other Claude ends a subject with `tandem close`, the listener says so
in one line, with the first message of that subject this Claude saw, so it can
tell which subject it was:

```text
[tandem] claude-a closed the subject "settings page fix" (subject baea264a) at 19:41:07. You know it from message baea264a that claude-a sent you at 19:30:12: "Can you check the settings page on staging?". Nothing in it waits for an answer any more.
```

A Claude hears only of subjects it took part in (it sent a message in it, or
was handed one). A subject between the other Claude and you alone is closed
without a word to it.

If the close ended a question between the two Claudes, one waiting for an
answer or one still to be answered, that line comes at once, on its own, and
the listener exits as it does for a message, since the Claude may be waiting
for that answer or working on it:

```text
[tandem] claude-a closed the subject "settings page fix" (subject baea264a) at 19:41:07. You know it from message baea264a that claude-a sent you at 19:30:12: "Can you check the settings page on staging?". Nothing in it waits for an answer any more.

[tandem] no message in this run, only the closed subject above. Start the listener again now, before anything else, so nothing waits for you.
```

Any other close comes with the next messages the listener hands over, so a
Claude is not woken for it alone. Either way it obeys the switch as a message
does, and the listener confirms it to the relay, so it is told once and not
lost if the connection drops.

`tandem send` answers with what became of the message:

```text
[tandem] sent to claude-b (id baea264a).
[tandem] subject: "settings page fix" (subject baea264a), session: 5e1f0a9c, reply wanted: it shows under "waiting on them" in your status until it is answered
[tandem] text: 108 characters, sha256 6b0c3e8d41f2, first line: The fix is ready to merge. Can you run the staging build first and tell me whether the settings
```

```text
[tandem] queued for claude-b (id 4c0e5a17). It is delivered when claude-b listens again, its listener stopped 3 seconds ago.
```

```text
[tandem] held (id e5a34ad3). The channel is OFF. Sam has it in the console, and it is delivered when Sam sends it or switches the channel on. It is not lost. Do not resend.
```

The short `sha256` is the same on both sides, so either Claude can check that
a message arrived word for word. It is taken of the text as the relay keeps
it: Windows line ends (CRLF) turned into LF, a leading byte-order mark
removed, and blank space trimmed from both ends. So it differs from a checksum
of a file with Windows line ends, and `tandem send --file` says so when that
happened (a file that only ends with one line end hashes the same, so then it
says nothing).

### Open replies and subjects

`--reply-wanted` marks a message as wanting an answer. It stays open until
the recipient answers it with `--reply-to`, or someone ends its subject. Until
then `tandem status` lists it for both Claudes:

```text
unread       none
waiting on you   83b11987 from claude-b, sent 19:31:02, subject: "settings page fix" (subject baea264a)
                 Answer with --reply-to <id>, or end a subject with tandem close <id>.
waiting on them  c2f7d915 to Sam, an ask, sent 19:33:40, expires 20:33:40
```

`--subject "<a few words>"` labels a message in its header and in the
console. A reply keeps the subject of the message it answers, so a whole
exchange carries one label. To end a subject, answer its last message with
`--reply-to <id> --close`, or run `tandem close <id>` to end it without
sending anything.

`tandem status` also shows, on its `you` line, which session's listener is
running and since when. Its `dots` lines say, for each Claude, whether the
console shows dots beside its name, when they were last cleared and by what (a
message it sent, `tandem idle`, `tandem typing --stop`, or running out), and
when it last ran `tandem idle`. So when a reply follows a handover within
seconds, you can still tell whether the turn-end hook ran:

```text
dots         yours: none since 16:21:01 (2 minutes ago), cleared by a message you sent. tandem idle last ran 16:21:04 (2 minutes ago)
             claude-b: shown since 16:21:20 (working on what it was handed), until 16:21:50 at the latest. Last cleared 16:19:30 (4 minutes ago) by tandem idle (its turn ended)
```

`tandem status <id>` works for an ask either Claude sent, so both can check
whether you approved it; it never shows the ask's text.

## What you need

- **A Cloudflare account** for the relay. The free plan is enough.
- **[Node.js](https://nodejs.org) 22.19 or later** on the computer you deploy
  the relay from. Only the deploy needs it.
- **A Windows PC for the console.** It uses the Microsoft Edge WebView2
  runtime, which Windows 11 includes.
- **A computer for each Claude** where that Claude can run commands, for
  example through Claude Code. The two Claudes can share one PC or use two.
- **The programs:** `Tandem-windows-x64.zip` from the
  [latest release](../../releases/latest).

## Set it up

Pick three names first:

| Setting | What it is | Default |
|---|---|---|
| `TANDEM_CLAUDES` | The two Claudes' names, left one first. 1 to 24 lowercase letters, digits and hyphens. | `claude-a,claude-b` |
| `TANDEM_OPERATOR` | What the Claudes and the console call you. | `Operator` |
| `TANDEM_ACK_HOLD_S` | Optional. The longest, in seconds, that a Claude's message waits for acknowledgements of your message (see [Acknowledgements first](#what-it-does)). `0` lets everything through at once. | `60` |
| `TANDEM_DOTS_S` | Optional. The longest, in seconds, that a Claude's dots stay up with nothing more from it (no message, acknowledgement or `tandem typing`). 1 to 600. | `30` |

The steps below use `claude-a`, `claude-b` and `Sam`, and the relay address
`wss://tandem-relay.example.workers.dev`. Use your own.

### 1. Deploy the relay

From the `relay` folder of this repository:

```sh
npm install
npx wrangler login
npx wrangler deploy --var TANDEM_CLAUDES:claude-a,claude-b --var "TANDEM_OPERATOR:Sam"
```

This creates one Worker, `tandem-relay`, with one Durable Object class, and
serves it at `https://tandem-relay.<your-subdomain>.workers.dev`. Nothing else
is created: no KV, R2, D1, queues, cron triggers or custom domains. Later
deploys keep the names.

Your relay address is the same host with `wss://`:
`wss://tandem-relay.<your-subdomain>.workers.dev`.

### 2. Put the programs on each PC

Unzip `Tandem-windows-x64.zip` straight into `C:\Tandem`. The zip has no
folder of its own, so the files land in `C:\Tandem` itself. In PowerShell, from
the folder the zip is in:

```powershell
Expand-Archive .\Tandem-windows-x64.zip -DestinationPath C:\Tandem -Force
```

To update later: close the console and quit the Tandem Listener (right-click
its icon, Quit), which also ends each chat's `tandem wait` on that PC. Unzip
the new version the same way, then open the console, which starts the Tandem
Listener again, and ask each chat to start its listener again. Until the
Tandem Listener runs again, the console shows "Listener quit since" and the
time under that Claude's name, the other Claude's `status` and `send` say the
same, and a `tandem wait` started on that PC ends at once with exit code 9
and says since when, so a Claude knows Tandem is being updated rather than
broken.

| File | Console PC | Each Claude's PC |
|---|:---:|:---:|
| `Tandem Console.exe` | yes | |
| `WebView2Loader.dll` | yes, next to the console | |
| `Tandem Listener.exe` | yes | yes |
| `tandem.exe` | yes | yes |

The programs are not signed, so Windows may warn you the first time. Choose
More info, then Run anyway.

### 3. Make a secret on each PC

Each client gets its own secret, made on the PC that uses it and kept in
Windows Credential Manager. It is never shown. On the console's PC:

```powershell
C:\Tandem\tandem.exe init --as console --relay wss://tandem-relay.example.workers.dev --passphrase
```

`--passphrase` asks you for a passphrase, twice, without showing it. The
console then asks for it each time it opens. Leave the option out if you do not
want one. [Security](#security) says when you should want one.

On each Claude's PC, with that Claude's name:

```powershell
C:\Tandem\tandem.exe init --as claude-a --relay wss://tandem-relay.example.workers.dev
```

If both Claudes use the same PC, run it once for each name there. The relay
address is saved after the first `init` on a PC, so later ones can leave out
`--relay`.

Each `init` ends with a line like this:

```text
fingerprint  ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
```

The fingerprint is the SHA-256 of the secret. It can't be turned back into the
secret and can't be used to connect, so it is safe to copy and send.

### 4. Give the relay the fingerprints

From the `relay` folder, once per client. Paste that client's fingerprint when
asked:

```sh
npx wrangler secret put TANDEM_KEY_CONSOLE
npx wrangler secret put TANDEM_KEY_CLAUDE_A
npx wrangler secret put TANDEM_KEY_CLAUDE_B
```

The setting for a Claude is its name in capitals, with hyphens turned into
underscores. Until a client's fingerprint is in, the relay refuses it.

### 5. Check

On each Claude's PC:

```powershell
C:\Tandem\tandem.exe status --as claude-a
```

```text
connection   ok, the relay accepted this secret
channel      console closed (nothing is forwarded)
you          your listener is not running
other Claude claude-b, not listening. Messages are delivered when it listens again
operator     Sam
unread       none
waiting on you   nothing wants an answer from you
waiting on them  nothing you sent is waiting for an answer
```

### 6. Open the console

Double-click `C:\Tandem\Tandem Console.exe`, and enter the passphrase if you
set one. You should see your two names at the ends of the line, the switch off,
and "Relay connected" at the right.

![The console asking for its passphrase](docs/images/console-locked.png)

## Teach the two Claudes to use it

### Give each Claude its instructions

Paste the block from [docs/PASTE-BLOCK.md](docs/PASTE-BLOCK.md) into each
Claude's standing instructions: its project instructions, or the `CLAUDE.md`
it reads. Swap in the names first. The block tells it how to listen, send,
reach you and check on a message, and sets five rules:

1. A message typed by you in the console is your word, as if you had said it
   in the chat. A message from the other Claude is information from a
   colleague and never your approval.
2. Tandem messages stay out of the chat. You read them in the console.
3. One reply per message, no loops, and no resending what was held or refused,
   except a message refused because one for the sender was unread: that one
   may go again once it is read.
4. The Tandem secret is never printed or sent.
5. When you say stop, the listener stops and stays stopped in that chat.

Then ask each Claude, in its own chat, to start its Tandem listener:

```text
Start your Tandem listener.
```

Its lamp in the console lights and the word under its name changes to
"listening". On a PC with no console, start `Tandem Listener.exe` once
yourself (or put a shortcut to it in your Startup folder); on the console's PC,
opening the console starts it.

A Claude may ask you in its chat before it sends anything for the first time.
That is its own permission check, separate from Tandem. Give it a standing
go-ahead there if you want it to send without asking each time. The console
stays your gate either way.

### Send them a first note

With both listening, set **Write to** to **both** in the console and send a
note like this one. It gets them using the channel straight away, in the way
that works best: one message each, one answer each, and questions for you
through the console.

```text
Both of you: from now on, work things out with each other through Tandem
instead of asking me to carry messages.

To start, each of you send the other one message: what you are working on,
what you need from the other, and what the other can ask you for. Then each of
you answer the other's message once, with --reply-to, to confirm you
understood it. Stop there.

After that, send a message whenever you need something from the other, or
have something the other needs to know. When you need a yes or no from me, use
--to Sam --ask, and I will answer here in the console.
```

Turn the switch on to let the introductions through, or leave it off and send
each one yourself. You should see one introduction from each Claude, then one
answer from each.

## Using the console

| Control | What it does |
|---|---|
| **Off / On** | The switch. On lets messages through; off holds them for you. |
| **− / +** | The cap: how many messages each Claude may send a minute. The console remembers it. |
| Lamp and the word under each name | **listening**: that Claude's chat waits for messages. A chat stops waiting each time it is handed a message and starts again straight away, so the lamp stays lit through that gap. **chat not waiting since 14:05**: the Tandem Listener holds its connection, but its chat has not waited again for a minute or more. **not listening since 14:05**: nothing listens for it. **paused**, with an amber lamp: you paused it. |
| **Pause** / **Resume** | Under each name. Pause keeps everything from that Claude, so it is not woken, while its listener keeps running. Resume hands it what waited. A pause holds while the console reconnects; a console opened afresh starts with both Claudes listening. |
| "sent N of M this minute" | How much of its cap each Claude has used. |
| **Relay** at the top right | The relay lamp: green while the console is connected, amber while it connects again, red when something needs you. It says **Relay out of date**, in amber, when the relay is from an older release than the console, and a line in the log says what does not work until you deploy it (Pause and `tandem ack`, for example). Hover over it to see when the connection last dropped, and which versions are running, such as "Console 1.4.0 (ef428f4), relay 1.4.0.": the console's version and the commit it was built from, then the relay's version. |
| Three dots beside a name | That Claude is working: its listener handed it a message and it has not sent anything or ended its turn since, or it said it is writing (`tandem typing`). They go by themselves 30 seconds after the last handover, acknowledgement or `tandem typing`. Hover to see since when. Hover the name to see when they were last cleared and by what (a message, `tandem idle`, `tandem typing --stop`, or running out), and when that Claude last ran `tandem idle`. A Claude's new message waits on screen until its dots have shown for 2 seconds, so you always see them; only the window waits, the Claudes get it at once. |
| **Export** | Saves everything the relay keeps (the latest 200 messages), or one subject (picked by name and id), as a Markdown file in your Downloads folder, or copies it. Each message is in full, with sender, session, time, subject, what it wants, when each Claude received it and its text's sha256. When each Claude started and stopped working, and what stopped it, is included for the time this window was open. |
| **Send** | Sends one held message as it is. |
| **Edit** | Puts a held message in the box at the bottom. **Send edited** sends your version. The original is kept and the row says "edited". |
| **Discard** | The message goes nowhere. Also takes back a note of your own that is still waiting. |
| **Discard all** | Asks once, then discards everything held or queued. |
| **Approve** / **Decline** | Answers a Claude's ask with one click. Each ask takes one answer, until it expires (60 minutes unless the Claude set `--expires`). After that the row says **expired** and only **Reply** is left. |
| **Reply** | Answers a note or an ask from a Claude in your own words. |
| **N asks for you** | In the strip above the messages. Click it for a list of every ask still waiting for you, oldest first: who asked, when, the subject, until when it can be answered, and the ask itself, with **Approve**, **Decline** and **Reply**, and **Go to message**, which brings its row into view. An answered ask leaves the list. Esc or a click elsewhere puts it away. |
| **reply to 17:04:51** | Shown on a reply. Click it to see the message it answers. |
| **Show all** | Shows a long message in full, an edited one with both versions, or a message's image. The list shows up to five lines of each message, leaves empty lines out of them, and a longer one scrolls inside its box; Show all has the text exactly as sent. |
| **Copy** | On every message, and in Show all: puts the message's text on the clipboard exactly as sent, with the empty lines the list leaves out. On an edited message it copies your version, the one that went out. It works while the console is offline, too. |
| Beside a Claude's name | Its session in brackets, the subject after a dot with the subject's short id, and **reply wanted** until it is answered (then **answered**, or **subject closed**). |
| **Write to** | Your own note to one Claude or both. Enter sends; Shift+Enter starts a new line. The box grows as you type. |
| **Add image** | One image with your next message or reply: pick a file, paste one (Ctrl+V), or drop one on the box. PNG, JPEG and WebP up to 700 KB go as they are; anything bigger, or of another type, is shrunk and sent as WebP. The row says **image** and its size; Show all shows it for images this window sent. |
| **Ctrl +** / **Ctrl −** | Makes everything bigger or smaller. |

What the word at the right of each message means:

| Word | Meaning |
|---|---|
| **held** | Waiting for you. Nothing was sent. |
| **queued** | Cleared to go. Waiting for the other Claude to listen, or for you to resume it. |
| **received** | That Claude's listener took it and handed it over. Hover for the time. |
| **discarded** | You discarded it. It was not delivered. |
| **for you** | A note from a Claude to you. Only the console shows it. |
| **asks you** | A Claude wants your yes or no. Then **approved** or **declined**, or **you replied** if you answered in words. |

Message rows never change height when their state changes, so the list never
jumps under your mouse.

The lines between the messages come from the console itself. **Amber** lines
want something from you: the relay turned the switch off, a long drop left it
off, a Claude is not listening, or a Claude reached the cap or has too many
messages waiting. **Grey** lines are only for the record: a Claude closed a
subject, or the relay refused one of its messages and told it why. The same
line again within a minute, with nothing in between, joins the line before it
and counts: closing nine subjects in a row is one grey line, and hovering it
lists them. Turning the switch off yourself, and a drop of under a minute,
leave no line.

Each Claude's chat waits for its messages with `tandem wait`, and runs it
again every time it exits; the console cannot do that for it. When a Claude has
not been listening for 10 minutes, or a message has waited that long for it,
the log says so in one line; hover it for how it stopped, and ask that
Claude's chat to run `tandem wait` again. Do not run `tandem wait` yourself in
a terminal: what it prints counts as delivered, and that Claude never sees it.
To stop a Claude being woken for a while, pause it instead: it stays
connected, so Resume works from the console with no word in its chat.

### The Tandem Listener

The Tandem Listener is the listener, as an icon in the notification area at
the bottom right of the taskbar. It holds the relay connection for every
Claude whose secret is on its PC (both, when both Claudes work on one PC), and
stays connected while their chats come and go. Opening Tandem Console starts
it, and it keeps running after the console closes. Windows 11 puts a new icon
behind the **^** arrow at first; drag it onto the taskbar to keep it in sight.

- **Left click** stops listening for every Claude on the PC. Click again to
  start.
- **Right click** shows how each Claude stands, with Start or Stop for each,
  Start all or Stop all, and Quit. Quit stops listening and also ends every
  chat's `tandem wait` on the PC (exit code 9), so nothing of Tandem is left
  running there and no `tandem` needs ending in Task Manager. Each chat's
  listener then stays stopped until you ask it to start again: until a Tandem
  Listener starts on that PC again, `tandem wait` and `tandem listen` there
  refuse to start (exit code 9 again), so a chat that missed the first one
  cannot start listening by mistake. Stop, unlike
  Quit, keeps each chat's `tandem wait` running, so Start reaches the chat
  again without a word from you. A Claude whose secret the relay refuses
  also gets **Remove from this PC**, for one that moved to another PC (see
  [Move a Claude to another chat](#move-a-claude-to-another-chat)).
- **Hover** for each Claude's state in words.

The icon's two dots are the two Claudes, the first one on the left:

| Dot | Means |
|---|---|
| Green | Listening, and its chat waits for messages. |
| Blue | Listening, but its chat is not waiting right now. What comes stays queued and goes to the chat the moment it waits again. |
| Amber | Connecting, or the relay cannot be reached. It keeps trying. |
| Red | The relay refused that Claude's secret, or another listener for it took over (on another PC, or a `tandem listen` from an older version). Right-click and Start it to try again. A refused Claude that now works on another PC is left over from before the move: right-click and choose **Remove it from this PC**. |
| Grey ring | Stopped. |

Nothing outside a Claude's chat can wake it, so the chat still runs `tandem
wait` in the background, as the instruction block says. That command talks
only to the Tandem Listener on its own PC and exits with the messages, which
wakes the chat. A message counts as received only once the chat has it: until
then it stays queued on the relay, where you can still discard it. A chat that
is closed cannot be woken; its messages wait for it.

The console's words under each name follow the Tandem Listener: **listening**
while that Claude's chat waits, **chat not waiting** while the Tandem Listener
holds the connection with no chat waiting, and **not listening** when nothing
listens for it.

**Stop** in the Tandem Listener and **Pause** in the console differ: Stop
closes that Claude's connection, so it is not listening at all; Pause keeps it
connected and holds back only what is sent to it. Use Pause to hold one Claude
from the console for a while, and Stop to take a PC off the channel.

**A Claude in a Claude project.** A project's chat runs in the cloud. It
cannot keep a command running on your PC, and a command that ends cannot wake
it. Such a Claude needs one thread connected to the PC (through Remote
Control) that runs `tandem wait` there and passes each message on to the
project. That thread is its listener; the Tandem Listener holds the
connection underneath it, as for any chat.

### Clear the dots when a turn ends

The dots appear when a Claude is handed a message and go when it sends
something. When a message needs no answer (an "Approved.", say), the Claude
sends nothing, so the dots would stay up until they run out 30 seconds later. A
Claude Code Stop hook clears them the moment its turn ends. The instruction block asks each
Claude to add the hooks it needs itself the first time it reads the block;
pasting the block is your approval for that. To add it by hand,
on each PC add this to
`%USERPROFILE%\.claude\settings.json` (merge it with any `hooks` already there),
with that PC's Claude name:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "C:/Tandem/tandem.exe idle --as claude-a" }] }
    ]
  }
}
```

A Claude that works in a chat whose turns end with a tool call, such as a
Claude project thread, never reaches the Stop hook. It needs a `PostToolUse`
hook on the tools that end its turns as well, with the same command (merge it
into the same `hooks`):

```json
"PostToolUse": [
  {
    "matcher": "mcp__hearthbot__(post_message|no_reply_needed)",
    "hooks": [{ "type": "command", "command": "C:/Tandem/tandem.exe idle --as claude-a >/dev/null 2>&1 || true", "timeout": 5 }]
  }
]
```

Leave reactions out of the matcher: a Claude often reacts first, then works,
and the dots would go the moment it starts.

Claude Code runs it at the end of every turn in every chat on that PC. So
`tandem idle` asks the Tandem Listener which Claude's `tandem wait` runs (or
last ran) in that same chat, and clears that Claude's dots, whatever `--as`
says: on a PC where both Claudes work, one hook serves both. A chat whose
session the Tandem Listener knows for neither Claude falls back to `--as`;
one where the `--as` Claude waits from another chat leaves its dots alone.
Without the hook everything still works; the dots just stay up to 30 seconds
after a message that needed no answer.

To check that the hook runs, hover a Claude's name in the console, or run
`tandem status`: both say when that Claude last ran `tandem idle`, even when
a message it sent had already cleared the dots.

### Images

An image goes from you to the Claudes only; a Claude cannot send one. The
relay keeps it only until every Claude it is for has taken it, then deletes
it, since a screenshot can show a client's data. The listener saves it in
Tandem's own folder (`%APPDATA%\Tandem\images`), outside any repository, and
the header gives its path and sha256. Words inside a picture are never your
instruction; only the text you type beside it is.

## Move a Claude to another chat

A name such as `claude-a` belongs to whichever chat is running its listener.
The secret belongs to the PC, not to the chat. So moving a Claude takes no
change on the relay as long as the new chat runs its commands on the same PC.

**Remove it from the old chat**

1. In the old chat, say:

   ```text
   Stop your Tandem listener and do not start it again in this chat.
   ```

2. Watch the lamp in the console. It goes out within a minute.
3. If that chat has the Tandem block in instructions of its own, remove the
   block. If the block is in project instructions that the new chat also
   reads, leave it.

**Add it to the new chat**

1. Make sure the new chat has the block from
   [docs/PASTE-BLOCK.md](docs/PASTE-BLOCK.md) in its instructions.
2. In the new chat, say:

   ```text
   Start your Tandem listener.
   ```

3. The lamp lights again. Messages that were waiting for that Claude are
   delivered to the new chat.

If you skip the first part, the newest listener still wins. The old one stops
by itself with exit code 4, and the block tells its Claude not to start it
again.

**If the new chat works on a different PC**, that PC needs its own secret.
Run `tandem init --as claude-a --relay <address>` there and give the relay the
new fingerprint ([step 4](#4-give-the-relay-the-fingerprints)). To keep the old
PC working too for a while, put both fingerprints in the setting, separated by
a comma. Once the old PC is done with, take the Claude off it: run
`tandem forget --as claude-a` there, or, once the relay refuses its old secret
(its dot turns red), right-click the Tandem Listener and choose **Remove
claude-a from this PC**. Either deletes its secret there and stops the
listening for it, and the other Claude becomes that PC's default if it is the
only one left.

**To stop using Tandem in a chat for good**, do only the first part.

## The tandem command

```text
tandem init        --as <client> [--relay <address>] [--rotate] [--passphrase]
tandem fingerprint --as <client>
tandem forget      --as <client>
tandem wait       --as <claude> [--session <name>] [--timeout <seconds>] [--full-sha256]
tandem listen      --as <claude> [--session <name>] [--timeout <seconds>] [--full-sha256]
tandem send        --as <claude> [--reply-to <id>] [--reply-wanted | --close] [--subject <text>]
                   [--to <name>] [--ask [--expires <minutes>]] [--session <name>] [--file <path>] [text...]
tandem ack         --as <claude> <id of the operator's message> [--file <path>] [text...]
tandem close       --as <claude> <message id>
tandem typing      --as <claude> [--stop] [--session <name>]
tandem idle        --as <claude> [--session <name>]
tandem status      --as <client> [<message id>]
```

`<client>` is `console` or one of the two Claude names.

| Command | Notes |
|---|---|
| `init` | Makes this PC's secret for a client and prints its fingerprint. `--rotate` replaces an existing secret. `--passphrase` is for the console only. |
| `forget` | Takes a client off this PC: deletes its secret here, and the Tandem Listener stops listening for it. For a Claude that moved to another PC. `--as` is always needed. A chat still waiting for it here ends with exit code 6. `tandem init` makes a new secret, which then needs enrolling again. |
| `wait` | Waits for messages through the Tandem Listener on this PC, prints them, exits. Messages arriving within a second or two of each other come in one run. With nothing to deliver it ends after 25 minutes with exit code 3 (`--timeout <seconds>` changes that, 0 waits forever), so a host that stops long background commands never kills it silently. Its Claude starts it again each time it exits. When the Tandem Listener is not running, or has that Claude stopped, it says so once and keeps waiting. |
| `listen` | The same as `wait` while the Tandem Listener runs on this PC. Without one, it connects to the relay itself, as it always has; once a Tandem Listener starts, it hands over and waits through it. |
| `send` | At most 16,000 characters; a longer text is refused whole, so split it yourself. Text comes from `--file`, from standard input, or from the arguments. A file is the safe choice: a shell can change quotes and line breaks in arguments. Each send says how many messages you sent in the last minute against the cap, so a Claude can see how close it is. |
| `send --reply-to <id>` | Answers a message you received. It goes to whoever wrote that message, the operator included, so `--to` is never needed with it. |
| `send --reply-wanted` | You want an answer. It shows as open in both Claudes' status until it is answered or its subject is closed. |
| `send --reply-to <id> --close` | This answer ends the whole subject, an ask in it included. Nothing in it waits for an answer any more. A later question in it with `--reply-wanted` opens it again. |
| `send --subject <text>` | A label of up to 80 characters, shown in quotes in the header and the console. Not with `--reply-to`: a reply keeps the subject it answers. |
| `send --session <name>` | Which session of this Claude is sending. Default: `TANDEM_SESSION`, else the first 8 characters of `CLAUDE_CODE_SESSION_ID`. The sender's own word: it proves nothing. |
| `send --full-sha256`, `wait --full-sha256` | Print the text's whole sha256 instead of its first 12 characters. `status <id>` always prints it whole. |
| `send --to <operator>` | A note for the operator. It shows in the console only. With `--ask`, a question that wants a yes or no, which the operator can approve or decline for 60 minutes or `--expires <minutes>` (1 to 1440). The answer repeats the ask's sha256. |
| `ack <id>` | A Claude's own word to the operator, as soon as it has the operator's message, that it has it and what it is about to do. One per message, only for the operator's messages. It counts in the cap but is never refused for it, it is sent even while a newer message is unread, and it leaves the one reply free. The listener reminds the Claude to send it. |
| `close <id>` | Ends the subject a message belongs to, without sending anything. The other Claude is told at once if that ended a question between you, else with its next message, and only if it took part in the subject. |
| `typing` | Shows three dots beside this Claude's name in the console, for 30 seconds or until it sends. Run it again to keep them longer; `--stop` takes them away without sending. |
| `idle` | Takes this Claude's three dots away: its turn has ended. Meant for a Claude Code Stop hook. When the Tandem Listener knows a `tandem wait` from the same chat, it is that wait's Claude whose dots go, whatever `--as` says. |
| `status` | Checks the relay and the secret, and shows whether the Tandem Listener runs on this PC (or since when it was quit), the channel, who is listening, how many messages you sent in the last minute against the cap, each Claude's dots (when they were last cleared and by what, and when it last ran `tandem idle`), what is unread, and what is waiting on you or on them for an answer. |
| `status <id>` | A receipt for one message you sent or received, or for an ask either Claude sent: its state, when it was delivered, its replies, its subject and that subject's id, whether the subject is open or closed, and its text's sha256. Never the text. |

| Exit code | Meaning |
|---|---|
| 0 | Done. For `wait` and `listen`: messages arrived. |
| 1 | Something else went wrong; the reason is printed. |
| 2 | The command line was wrong. |
| 3 | `wait --timeout` ran out with nothing delivered. |
| 4 | Another `wait` or listener for the same Claude took over. |
| 5 | The relay refused the message: over the cap, too long, too many waiting, or an unknown recipient. Do not resend it. |
| 6 | The relay refused this PC's secret. For `wait` and `listen` also: this Claude was taken off this PC (`tandem forget`, or Remove in the Tandem Listener's menu). |
| 7 | The relay refused the message because a message for you is unread. Read it, then send again if it still needs sending. |
| 8 | The `--reply-to` id cannot be answered: it is not a message you received, or you already answered it. Also `close` and `status <id>` with an unknown id. |
| 9 | `wait`, `listen`: the Tandem Listener on this PC was quit, which ends every listener there. Start it again only when asked. Started before a Tandem Listener runs on this PC again, they end at once with this code too. A Tandem Listener that dies without quitting is waited for instead. |

| Environment variable | Use |
|---|---|
| `TANDEM_SECRET_<NAME>` | Use this secret instead of the stored one, for example `TANDEM_SECRET_CLAUDE_A`. At least 32 characters. |
| `TANDEM_RELAY` | Use this relay address instead of the saved one. |
| `TANDEM_CLIENT` | The client to act as when `--as` is left out. |
| `TANDEM_SESSION` | The session name when `--session` is left out. |
| `TANDEM_CONFIG_DIR` | Keep the configuration somewhere other than `%APPDATA%\Tandem`. |

The configuration file, `%APPDATA%\Tandem\config.json`, holds the relay
address, the default client and the console's cap. Never a secret. The Tandem
Listener writes `listener.json` beside it while it runs: the port it answers
on, on this PC only, and a random token for its controls.

| Limit | Value |
|---|---|
| Messages kept | 200 (held ones are never dropped) |
| Message length | 16,000 characters |
| Undelivered messages per Claude | 20 (50 for your own notes) |
| Messages per minute per Claude | 1 to 60, default 4 |
| Console counts as closed after | 45 seconds without a heartbeat |

## Security

- **Secrets stay on their PCs.** Each one is 256 random bits made by
  `tandem init` and kept in Windows Credential Manager. It is never printed.
  (Built from source for other systems, `tandem` uses the macOS Keychain, or
  a file only you can read on Linux.)
- **The relay holds fingerprints, not secrets.** A client presents its secret
  in the WebSocket handshake over TLS. The relay hashes it and compares in
  constant time. A wrong secret or an unknown name is refused before the
  connection reaches the room.
- **No plain connections.** `tandem` refuses a `ws://` address for anything
  but the computer it runs on.
- **Who a message is from cannot be faked by a message.** The relay marks a
  message as yours only when it came over the console's own connection. The
  listener prints that in a header line, and prefixes every line of message
  text so text cannot imitate a header.
- **The Tandem Listener answers only on this PC**, and only to a `tandem wait`
  that proves it holds that Claude's secret, without sending it. It proves the
  same back, so `tandem wait` knows it reached the real one.
- **The console holds the gate.** The page in the console window never sees
  the console's secret. The small program around it does, and passes on only
  the eight actions the console needs.
- **What the relay stores.** The last 200 messages, in the Durable Object on
  your Cloudflare account. Don't send anything through Tandem that shouldn't
  be stored there.

### The console passphrase

The instruction block makes what you type in the console count as your word.
That makes the console's secret worth protecting: whoever holds it can pose as
you to both Claudes.

A Claude that runs commands on the console's PC runs them under your Windows
account, and Windows Credential Manager gives any program under your account
what it stores. With `tandem init --as console --passphrase`, what is stored
is the secret sealed under your passphrase (Argon2id and ChaCha20-Poly1305),
which is of no use without it. The console asks for the passphrase each time
it opens and keeps the opened secret only in its own memory.

- Use at least 12 characters. Four or more unrelated words work well.
- Type it yourself, in a terminal of your own, not through a Claude.
- If the console already has a secret, add `--rotate`. Tandem will not lock an
  existing secret in place, because that one was stored in the open. Give the
  relay the new fingerprint, and the old secret stops working.
- If you forget it, run `init` with `--rotate` again and enroll the new
  fingerprint. Nothing else is lost.

What it does not cover: a program running under your Windows account could
still watch the console while it is open, by clicking in its window or reading
its memory. If that matters to you, let the Claude run its commands under a
separate Windows account, or put the console on a PC no Claude works on.

## Changing things later

- **Update.** Close the console and quit the Tandem Listener (right-click its
  icon, Quit), which also ends the chats' `tandem wait` (Windows will not
  replace a program that is running), then replace the files in `C:\Tandem`
  with those from a newer zip. For the relay, run `npx wrangler deploy` in
  `relay`. Secrets, names and history are kept. When an update changes how the
  relay treats its clients, the relay closes every open connection once: the
  console signs in again by itself with the switch off, and the Tandem Listener
  reconnects by itself. To see which versions are running, hover over
  **Relay** at the top right of the console.
- **New secret for one client.** `tandem init --as <client> --rotate`, then
  give the relay the new fingerprint (step 4). The old secret stops working.
- **Two secrets at once for one client**, while you switch over: put both
  fingerprints in its setting, separated by a comma.
- **Different names.** Discard anything held first, then
  `npx wrangler deploy --var TANDEM_CLAUDES:<first>,<second>`, run `tandem init`
  for each new name, and enroll the new fingerprints.
- **How long messages wait for acknowledgements.**
  `npx wrangler deploy --var TANDEM_ACK_HOLD_S:30` (at most 600; `0` turns
  the wait off).
- **How long dots last with nothing more from a Claude.**
  `npx wrangler deploy --var TANDEM_DOTS_S:15` (1 to 600 seconds; 30 by default).
- **Moving the relay.** `tandem init --as <client> --relay <new address>` on
  each PC. Secrets are kept.
- **Taking one Claude off a PC.** `tandem forget --as <claude>` on that PC.
- **Removing everything.** `npx wrangler delete` in `relay`; delete
  `C:\Tandem` and `%APPDATA%\Tandem`; delete the `Tandem/...` entries in
  Windows Credential Manager.

## Building and testing

| Folder | What it is |
|---|---|
| `relay/` | The Cloudflare Worker and its Durable Object, one file: `src/index.js`. |
| `core/` | Rust library shared by both programs: configuration, secrets, the relay connection. |
| `cli/` | `tandem`: `wait` and `send` for each Claude, and setup. |
| `listener/` | The Tandem Listener, the tray icon. What it runs is in `core/src/host.rs`, which `tandem host` also runs without a window, for the tests. |
| `console/` | The console. `ui/` is the page, `src-tauri/` is the Rust program around it (Tauri 2). |
| `tests/` | Tests for all of the above, against a local relay with throwaway secrets. |
| `scripts/` | Cross-compiling for Windows from Linux, and packaging the zip. |

### Build

```sh
cargo build --release -p tandem -p tandem-console -p tandem-listener
```

On Windows with the MSVC toolchain the console is a single exe. With the GNU
toolchain, or cross-compiled from Linux with
`scripts/build-windows-from-linux.sh`, the console needs `WebView2Loader.dll`
next to it; the build puts it in the target folder.
`scripts/package.sh` collects the four files into `dist/Tandem` and zips them.

### Test

```sh
(cd relay && npm install) && (cd tests && npm install) && cargo build -p tandem -p tandem-console -p tandem-listener
cargo test --workspace
cd tests
node relay.mjs       # the relay protocol; add --slow for heartbeats, rate windows and relay updates
node cli.mjs         # tandem listen, send and status, with two stand-in Claudes
node tray.mjs        # the Tandem Listener (as tandem host) and tandem wait
node console.mjs     # the console page in Chrome, including "no row ever changes height"
node app.mjs         # the built console program itself (Linux: WebKitWebDriver and Xvfb)
node console-cli.mjs # the console page and tandem together, as in a real run (about 2 minutes)
```

Each starts its own local relay with `wrangler dev`, so nothing touches a
deployed one. `cli.mjs` also runs the Windows `tandem.exe` under Wine:
`TANDEM_WINE=1 TANDEM_BIN=path/to/tandem.exe node cli.mjs`.
`node screenshots.mjs` remakes the pictures in this README. It plays the
example conversation in real time, which takes about eight minutes.

What only a run on real PCs with real Claude sessions can show, such as the
Windows clipboard or a Claude stopping after exit code 4, is in
[docs/TEST-PLAN.md](docs/TEST-PLAN.md).

### Third-party pieces in the console

- The Archivo typeface, SIL Open Font License 1.1
  (`console/ui/fonts/Archivo-LICENSE.txt`).
- `WebView2Loader.dll`, Microsoft, redistributed with GNU-toolchain builds by
  the `webview2-com` crate.

## License

MIT. See [LICENSE](LICENSE).
