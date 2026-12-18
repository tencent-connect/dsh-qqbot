# Changelog

> [简体中文](./CHANGELOG.md)

This file records significant dsh-qqbot updates from a product perspective, focusing on user-visible changes.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### New Features

- **FAQ and feedback links in settings**: "FAQ" and "Feedback" links now sit next to the version number in the top-right corner of the account card and open the official QQ Bot FAQ and the project's GitHub issues in a new window; the settings section, main panel, and sidebar bind page share the same entries.
- **Support for the dsh 0.3.0-rc.1 host**: the plugin loads and works on 0.3.0-rc.1; 0.2.x hosts are unaffected.
- **Notice when a question wait expires**: after the `ask_user_question` wait runs out (120 seconds by default), QQ gets a one-line notice and the task goes on.
- **Idle session eviction configurable in settings**: a "Evict idle sessions" switch under Basics lets you turn eviction on and choose how long a session may sit idle from a list of presets, with no need to edit the config file by hand.
- **New `/pwd` command**: one command confirms which workspace and session you are in, rendered like the reply header (`**Workspace - Session**`); it still works after the session was evicted for idleness.
- **Switching no longer cancels a running reply**: while the current session is still generating, `/sessions` (and starting a new session) is refused with a hint to `/stop`, so a half-finished answer is not thrown away — matching `/compact` behavior.
- **`/sessions` also works without the workspace service**: on deployments that do not compose it, the list falls back to a flat list of stored sessions (sub-agent sessions excluded) instead of workspace groups.
- **One-tap list actions in DMs**: in private chats the `/sessions` rows, new-session buttons, and `/permission` presets now use enter-command tags (`qqbot-cmd-enter`) — tapping runs the command immediately instead of inserting it for a manual send; group chats keep the insert-into-input interaction because the platform does not support the enter tag there.
- **Switching shows recent conversation**: a `/sessions` switch confirmation now includes the target session's last 5 messages (with an "N earlier" hint), so you preview the context before continuing instead of switching blind.
- **Replies carry a session title header**: every reply starts with a bold `**Workspace - Session**` line, keeping you oriented across long conversations and workspaces; it is omitted until a title exists, survives streaming retries, and `/bot-status` shows the title too.
- **New `/sessions` command**: lists sessions grouped by workspace (mirroring the desktop sidebar's workspace→session tree); click an index to switch sessions or start a new one in a chosen workspace — context and the on-disk working directory follow the switch. Sessions already bound to another QQ user or group are marked and cannot be switched into. Rows show the session title (the host `session/title` projection, falling back to the first user message or the session id) so names match the desktop.
- **New `/permission` command**: view or switch the current session's permission (read-only / workspace-write / danger-full-access); takes effect immediately, survives restarts, and carries over to new sessions started via `/new`; dangerous combinations such as `danger-full-access` come with a prominent warning.

### Fixed

- **Fixed sessions landing under "Ungrouped" after a model switch**: when `/model` has to rebuild the session, the new session is added to the QQBot workspace.
- **Fixed missing option buttons on questions**: they were rejected by the QQ platform and fell back to plain text; they now show in DMs and group chats, and clicking one greys out the others.
- **Button clicks are acknowledged before handling**: a click no longer keeps loading, even if handling fails.
- **Quick-menu clicks no longer hang**: loading stops right away (the menu action is not wired up yet).
- **Fixed idle sessions disappearing from the sidebar**: idle sessions are no longer evicted by default (`sessionIdleTimeout` defaults to `0`) and are managed by the host; eviction can still be enabled to bound memory.
- **Fixed sessions ignoring a `/model` switch**: the model set for a conversation is now recorded in the session, so it is no longer overridden by the model the session used before.
- **A `/model` switch no longer creates a new session**: the model now changes on the current session, as it does in the desktop app. The QQ conversation and the desktop sidebar always refer to the same session, the desktop model display follows the change, and switching no longer leaves an extra old session in the sidebar.
- **Reasoning effort in `/model`**: `/model` lists the reasoning efforts the current model offers, with one-tap switching; `/model provider/model effort` sets both at once. When no effort is given, the session keeps the effort it already had, or falls back to the model default.
- **`/model` checks before switching**: an unavailable model or reasoning effort is reported instead of "switched", and the reply states whether the new model already applies to the current session.
- **Note: once a conversation has a `/model` setting, that setting wins.** Another model picked for the same session in the desktop app is changed back to the `/model` model after the plugin restarts or the session is restored.
- **`qqbot_send_file` only sends to the current conversation**: `target` now has to be the user or group of the current conversation. Before, a regular desktop session could use it to send files to any QQ user or group.
- **Fixed `qqbot_send_file` and `qqbot_describe_image` not being registered**: both tools were skipped when the host `tools` service became available after the plugin had started; they are now registered once the service is ready.

### Internal (developer-facing)

- Interaction handling moved to `src/gateway/interaction-router.ts`: events are sorted by type, and only button clicks and quick-menu callbacks are acknowledged.
- Adapted to host 0.3.0: `buildForkSeed` is read from the `@deepseek-ai/dsh-session` package root, `agentPresets.serviceFor` is resolved on every call, and 0.3.0-rc.1 is declared compatible.
- Client dev dependencies moved to React 19.

## [0.5.6] - 2026-12-07

### New Features

- **Bot connection status in settings**: the status dot comes from the SDK's connection state and distinguishes online, connecting, reconnecting and offline. While something is wrong it shows which reconnect attempt this is and why; online it shows the heartbeat latency; a local network outage is reported at once, and wrong credentials lead to unbinding and binding again by QR code.
- **Upgraded the QQ Bot SDK to 1.1.0**: connection state (startup, session resume, reconnect backoff) is owned by the SDK together with the disconnect reason; the plugin only reads it instead of stitching events together.
- **Configurable vision in settings**: a new "Vision" switch and "Vision model" dropdown pick a model as `provider/model`; candidates are grouped by provider like the model dropdown, with an image-support label on each model. Models outside the catalog can still be typed by hand.
- **Configurable extra send directories in settings**: "Extra allowed directories" is a list you add to one entry at a time (press Enter to append, with inline format errors); directories are absolute or start with `~`, the bot can send files from them, and the remaining `sendFile` settings are left untouched.
- **Editable working directory in settings**: "Agent working directory" can now be edited directly in settings, accepting an absolute path or one starting with `~`; leave it blank to use the default directory.
- **Switchable message handling mode**: a new message handling mode dropdown in settings defaults to **queue** (new messages are handled after the current task finishes); switch to **interrupt** to have new messages injected into the running task immediately instead of queuing.
- **One shared state across surfaces**: the settings section, main panel, and sidebar bind page share a single status poller — multiple open pages no longer issue duplicate requests, phases stay consistent across surfaces during hot-reload windows, and polling pauses while the page is hidden.
- **Pairing codes for allowlists**: generate a 10-minute code in account settings and have users send it to the bot in the matching chat to join the DM/group/command roster; one code admits multiple people, with manual OpenID bulk-adding and copy/export as well. After an identity is removed, codes issued before the removal can no longer re-add it.
- **Independent slash-command access**: new `access.commandMode` (open / allowlist / disabled) checks commands by sender identity, managed separately from the chat admission allowlists.
- **Scope-aware extra prompts**: group/DM prompts load per session and survive session resume; config changes apply on the next message.
- **Turns that did not start in QQ are pushed to QQ**: continuing a bound session from the desktop, or a turn the host starts itself (a schedule, injected context, and the like), delivers the reply to the matching DM or group. It no longer spends the passive-reply quota of the previous QQ message, and it does not attach to that old message. Messages that arrive in QQ stay passive replies, and streaming is unchanged. Proactive messages must be enabled on the QQ Open Platform, or the send fails.
- **Idle eviction can be disabled**: setting `sessionIdleTimeout` to `0` stops proactive eviction (the default stays 30 minutes).
- **Unarchive straight from QQ**: new `/unarchive` (alias `/restore`) restores an archived session without going back to the desktop; the archive notice now uses tappable command tags.

### ⚠️ Behavior Changes

- **In-app surfaces moved onto the host-authenticated channel**: the browser-writable endpoints (binding, config, pairing) no longer serve from self-registered bare routes — everything now mounts on the host `/api` shared channel, where source checks (DNS-rebinding / cross-site defense) and login authentication are enforced by the host and improve automatically with host upgrades. The settings and bind pages now expect a logged-in session (local deployments are unaffected).
- **The bind page no longer opens by itself**: pending binding no longer auto-opens the sidebar page; enter via the Start-page "QQ Bot binding" card or Settings → QQ Bot to scan or fill in credentials. The always-on pending-binding poller is gone with it — the status endpoint is no longer requested while those pages are closed.
- **Minimum host raised to 0.2.0-rc.2**: hosts from 0.1.x are no longer supported (their question-channel protocol is incompatible); installing on an older host is now rejected explicitly.
- **Questions surface on QQ and the desktop at once**: an `ask_user_question` is delivered to both QQ and the desktop/Web, first answer wins — whichever side replies first settles it, and the other side goes inert (a late QQ button press no longer advances; when QQ wins, the stale desktop card disappears).
- **Slash commands open by default**: `/preset`, `/model`, and other admin commands were previously limited to allowlisted users; with `access.commandMode` they are open to everyone by default — set it to `allowlist` and configure the command roster to keep them restricted.
- **Built-in prompt slimmed down**: only a one-line channel declaration is injected by default; scope rules and behavioral instructions are no longer built in — put group-specific guidance (e.g. mention discipline) into `groupPrompt`.

### Fixed

- **Voice messages no longer show the transcript twice**: a QQ voice message used to enter the session as both an `- ASR: …` metadata line and a `[Voice message] …` body line (visible in the desktop UI and to the model); the transcript now appears exactly once in the message body, and voices without a transcript still fall back to a link line.
- **Fixed "session is already owned" failures**: while an idle session was being evicted or the plugin was reloading, there is a short window between unregistering the agent and releasing its write handle. A message arriving in that window hit `already owned by an active write handle` and got the generic "something went wrong" reply. New messages now wait for the previous session to finish releasing before resuming; a session genuinely held by the desktop is retried briefly and then reported as "session in use by another surface, please retry shortly" instead of a generic error, and the same session id is never recreated.
- **Archived sessions no longer go silent**: once a session is archived the host rejects the turn before it starts, so the plugin had nothing to deliver and messages sent in QQ received no reply at all. The plugin now checks the archive state before delivery and replies that the session is archived and the message was not processed, with tappable `/unarchive` and `/new` command tags; `/compact` reports the same condition explicitly. A turn blocked by the archive gate after delivery is reported too instead of staying silent.
- **Fixed the bind page 404 (boot failure)**: in some environments the previous release failed to register the panel routes, leaving the bind page a permanent 404; the root cause was an illegal host-service access and is fixed.
- **Fixed an in-flight request blocking remounts**: closing every bind-related page and reopening it no longer has the first status read wait on a stale request (up to 10 seconds when the server hangs).
- **Settings nav icon follows the theme**: the icon color now tracks the host theme instead of rendering near-black on dark backgrounds.
- **Question channel survives hot reloads**: plugin hot reloads (saving config, QR binding) used to silently disable the QQ question channel — afterwards `ask_user_question` reached no surface at all or failed outright. The channel now hooks in via events and its lifecycle follows the plugin automatically. The full question flow (multi-question stepping, buttons, timeouts, racing the desktop) is regression-tested.
- **Prompts no longer lost after idle eviction**: re-installed when a still-live agent is reused; installation failures only log a warning and never break session creation.

### Internal (developer-facing)

- Browser-side architecture rework: host service contracts are now typed (reading an undeclared service is a compile error), seat wiring and view composition are decoupled, and styles collapse into a single namespaced, reference-counted stylesheet.
- Added an end-to-end regression on the real host package (`@deepseek-ai/dsh-client-connection` 0.2.2-rc.3): envelope protocol, 404 semantics, owner gating, and fiber-unload deregistration.


## [0.5.5] - 2026-10-30

### Fixed

- **Fixed the broken QR code in the in-app binding flow**: qrcode is now loaded via `createRequire`, bypassing the missing-API issue caused by the host's ESM interop. When the QR cannot be produced, the page falls back to a notice offering to restart the app, open the link in a browser, or enter credentials manually.

## [0.5.4] - 2026-10-28

### New Features

- **New `/bot-me` command**: shows the sender's OpenIDs (user openid in DMs; group-member openid and group openid in groups) as a self-service entry for allowlist onboarding — users hand the IDs to an admin to be added to the lists.
- **Admin command authorization**: `/preset` and `/model` work in both DMs and groups, but only allowlisted users may switch the preset or model (a group switch affects that group's session); each command's DM/group availability is shown in `/bot-help`. (#5)

### ⚠️ Behavior Changes (secure defaults)

- **Access control tightened by default**: DMs default to allowlist with an empty list rejecting everyone (previously empty lists silently allowed everyone); groups default to open (guarded by group membership and the @-mention gate). On QR binding, DMs switch to allowlist with the list reset to the scanning user (rebinding swaps the owner) — binding grants access.
- **Isolated default workspace**: the agent working directory now defaults to `~/.dsh-qqbot/workspace` instead of following the DSH process directory; set `cwd` explicitly to override.
- **Approval buttons check permissions**: in allowlist mode, approval buttons only take effect for allowlisted users — clicks by non-authorized members and forwarded DM cards clicked by others are ignored.

### Fixed

- **Saving configuration no longer clobbers other plugins**: binding, saving settings, and unbinding only touch this plugin's own entry; other plugins' content and comments are preserved. (#53)
- **Long prompts can be saved**: the settings-save request body limit is raised from 4KB to 512KB. (#69)
- **Vision-path hazard fixed**: the `qqbot_describe_image` message source now uses the current session format, so future image injection into the main conversation will not fail. (#77)
- **Hardened session ids**: unified `session-` prefix (#81) — community plugins no longer misjudge QQ sessions, multi-process concurrency produces no duplicate ids, and existing sessions keep their original ids.
- **Fixed model switching**: both the `/model` crash and the "history failed to load" error after restarting post-switch are fixed, with conversation history fully preserved.
- **Fixed session-event reads**: `/tokens` showing 0, `/export` producing empty output, and approval buttons not echoing the gated command — all fixed.
- **Fixed compaction**: `/compact` wrongly reporting the service as unavailable or "no active session" — fixed; in the latter case the session is revived from disk before compacting.
- **Fixed config save failure with link installs**: saving from the settings UI kept reporting "profile directory not found" when installed via `dsh plugin add link:` — fixed. With multiple profiles sharing the same source, writes target the profile of the current process. Remaining failures point at manually editing `cordis.patch.yml`. (#78)
- **Fixed allowlist default bypass**: omitting `access` entirely still fell back to open DMs (the outer schema default was not updated with the field defaults) — now aligned to allowlist and pinned by tests. (#94)
- **Approval cards bound to their request and hardened**: buttons now carry the pending approval's unique nonce, so stale cards no longer settle; in allowlist mode a missing clicker identity is rejected too. (#94)
- **File-send path allowlist resolves symlinks**: paths are judged by their real locations; a symlink inside an allowed root pointing outside is rejected. (#94)
- **Image attachments named by their real format**: the QQ gateway labels all images `image/png` (most are actually GIF/JPEG), so saved files carried wrong extensions and extension-based image decoding failed; extensions are now corrected from the file header (magic bytes) — bytes unchanged, no transcoding, unknown formats keep the original behavior. (#76)
- **Unified workspace path resolution**: introduced a single source of truth for the plugin data directory (`~/.dsh-qqbot`), from which the workspace, media, and model-preference paths are uniformly derived; without an explicit `cwd` the host process directory is no longer wrongly used (previously causing workspace file sends to be denied). Missing files now report "file not found" instead of a misleading path denial.
- **Vision config auto-patch no longer clobbers settings.yaml**: the startup fix-up that declares `input` for the vision model now uses fidelity-preserving document editing (comments, anchors, and other settings kept as-is) with atomic writes and conflict-aware retry; the previous full re-serialization wiped all comments and formatting from the file.
- **Concurrent-safe preference file**: `model-prefs.json` (the session-id mapping shared by multi-bot and multi-profile setups) now writes atomically and merges other writers' entries before overwriting, so coexisting bots/profiles no longer clobber each other's mappings; deletions carry tombstones so concurrent writes cannot resurrect them; load/write failures surface as visible warnings (previously debug-only or silent — a lost mapping showed up as "lost context in QQ" with nothing to trace).
- **Fixed an unopenable session list**: when resuming a session fails, a new one is created only after confirming the session is genuinely absent on disk; corrupt logs and backend failures no longer recreate the same session id (which used to write one id into several directories, after which the host refused to load the whole session list). Such failures now fail loudly with a log entry, and the original history is still there once the fault clears.
- **Fixed concurrent messages landing on the wrong session**: the legacy session id derived from the user identity is now only used to migrate existing sessions, never to create new ones; concurrent requests for the same session (a slash command arriving alongside a normal message) are coalesced into one resume/create, so two mutually overwriting, never-reclaimed session instances are no longer produced.
- **Vision config patch keeps numeric precision**: integers are preserved verbatim when the `input` declaration is added, so large integers in the user's `settings.yaml` (install ids, timestamps) are no longer truncated.

### Internal

- Added a host-API adapter layer that uniformly supports both old and new host interface shapes.

## [0.5.3] - 2026-10-27

### Added

- **Streaming replies**: replies stream to QQ in segments while the model generates, and an automatic LLM retry rewrites the same streamed message instead of appending a duplicate. Streaming had never actually worked; it does now.
- **Delivered files reach the chat**: files the model declares as deliverables are automatically sent to the current QQ conversation right after the turn's reply, with a text notice when a file cannot be sent; can be disabled or capped in configuration.

### Fixed

- **Action confirmation restored**: confirmation requests never arrived — sensitive operations kept failing with "no approval channel is available". Fixed. (#51, thanks to [@IrisuM](https://github.com/IrisuM))
- **Settings panel input and copy**: allowlist textareas accept newlines, normalized on save; option labels such as open/disabled read more plainly.

### Metadata

- **Plugin metadata completed**: ships a plugin icon and a bilingual description; the plugin list shows “QQ 机器人 (dsh-qqbot)” / “QQ Bot (dsh-qqbot)” by interface language.
- **Entries and icon**: the sidebar and the plugin detail page gain management-panel entries; the settings panel icon becomes a vector logo.

### Documentation

- README: Desktop installation instructions — add from the Plugins page, connect by scanning in Settings, no command line involved.

## [0.5.2] - 2026-10-12

### Fixed

- **Fixed clean installs failing to activate**: 0.5.1 shipped with the old SDK range (`^1.0.4`), so clean installs resolved 1.0.4 and the disconnect logging feature crashed at startup (`TypeError`), failing plugin activation. The range is now `^1.0.5`.
- **Graceful degradation on stale SDKs**: environments that still carry an older SDK now skip the disconnect listener with an upgrade hint instead of failing activation.

## [0.5.1] - 2026-10-12

### Added

- **In-app QR binding**: bind your bot entirely from the DSH Desktop / Web settings page — scan with your phone's QQ or enter the AppID / AppSecret manually, with live binding status; the sidebar opens a guided page automatically while unbound. Credential rotation and unbinding are one click away.
- **In-app config panel**: no more hand-editing files — c2c/group access control (open, allowlist, disabled), mention-required in groups, streaming, tool-result display, model overrides and extra prompts, all applied automatically on save.

### Improved

- **Upgraded the QQ Bot SDK to 1.0.5**: disconnects are now logged with the reason and whether the bot will recover on its own, and a connection that can never be established fails fast with a clear reason instead of waiting forever.

## [0.5.0] - 2026-09-08

### Added

- **Image understanding**: send images to the bot and it will automatically understand their content (screenshots, photos, charts, etc.), and can analyze them together with text instructions.
- **File sending**: the bot can send local files (documents, images, etc.) directly to you, no longer limited to plain-text replies.
- **Proactive questions**: when the bot encounters uncertain information, it proactively asks you questions, letting you pick an answer with a single tap for smoother interaction.
- **Action confirmation**: before performing sensitive or critical operations, the bot requests confirmation, which you approve or block via "Allow/Deny" buttons.
- **Session compaction**: new `/compact` command to compress the current session history in one step, preserving context while freeing space — ideal for very long conversations.
- **Preset switching**: new `/preset` command to view or switch the bot's persona/behavior preset.
- **Network latency test**: upgraded `/bot-ping` to return network transport time and plugin processing time, making it easier to diagnose connection latency.

### Improved

- Long-task execution timeout extended to 30 minutes, so complex tasks are no longer interrupted mid-way.
- Direct and group chats now receive more context-appropriate system prompts.
- Failed proactive message pushes automatically fall back to passive replies, reducing "the bot didn't respond" situations.
- Media files such as images are automatically cleaned up after use, avoiding long-term disk usage.

### Fixed

- Fixed the `/stop` command not actually aborting in-progress generation (it was previously a no-op).
- Fixed the registration order of the approval channel, ensuring confirmation requests are captured and handled correctly.

### Documentation

- README updated with the new `/preset` and `/compact` commands, plus QR-code upgrade guidance.

## [0.4.0] - 2026-08-16

### Added

- **QR link**: when the QR code renders incorrectly, you can click the link printed in the terminal to complete scanning in a browser.

### Improved

- Supports auto-saving QR credentials on Windows (previously failed due to path issues).
- When auto-saving credentials fails, it now clearly guides manual configuration instead of silently dropping existing config.

### Documentation

- Added QR-code screenshots and upgrade guidance.

## [0.3.0] - 2026-08-15

### Added

- **File understanding**: send a file to the bot and it will automatically download and understand its contents, supporting extract, read, analyze, and more.
- **Streaming replies**: replies are displayed incrementally in real time, no need to wait for full generation — a smoother, more natural experience.
- **Visible progress**: when the bot runs tasks (running commands, reading/writing files), you can see what it is doing — no longer a "black box".
- **Error feedback**: when a task ends abnormally, the bot clearly explains the reason, no more "half replies" or "no response at all".

### Improved

- Correctly displays the speaker's nickname in group chats instead of an unreadable string.
- Automatically clears group chat history after replying to avoid cross-conversation interference.
- Voice messages are recognized and kept as text only, without extra invalid links.
- The bot now "actually gets things done": for requests like "download, extract, install", it executes real tool actions instead of just restating the steps.

### Fixed

- Fixed the bot being unable to read/write files (the working directory was misconfigured).
- Fixed duplicate content and too-few chunks in streaming replies.

## [0.1.0] - 2026-08-14

### Added

- **First release**: QQ bot integrated with an AI assistant, supporting direct and group chats.
- **Model switching**: supports switching between different AI models.
- **Common commands**: built-in help, status query, session management, and more.
- **QR binding**: bind the bot by scanning a QR code on first use, with simple setup.

### Fixed

- Fixed config parsing issues.
