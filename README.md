# Discord to AI Agent

![Discord to AI Agent](assets/banner.svg)

**Your messages. Your agent. Your rules.**

What's the point of paying for real-time trade alerts if you're never there to see them in real time?

This open-source Chrome extension captures new text messages from a selected Discord channel and forwards them to one selected Muse, ChatGPT, Claude or Grok chat. Trading is the flagship use case, but the message-routing concept applies to many AI workflows.

**0.3.6 release candidate · Four provider adapters · Chrome 120+ · MIT license**

> [!WARNING]
> **ChatGPT integration — known issue (December 24, 2026):** Send button selection and automatic submission are currently unreliable. Messages may appear in the composer without being sent. Do not rely on ChatGPT for unattended delivery. Muse is the currently working, recommended destination. Claude and Grok remain experimental and have not been verified on live signed-in sites.

## Upgrade from 0.3.1 / 0.3.2

This is the multi-provider release line for existing 0.3.x installations. Version 0.3.3 adds race-safe pending-text updates, incremental message-list capture, provisional-ID handling, structured diagnostic export, a visible health badge, and the picker expiry fix from 0.3.2. It retains the existing local storage format and the provider adapters. ChatGPT remains experimental and unreliable as described above.

**166 automated tests pass.** Reload the existing unpacked extension, refresh Discord and the destination tab, reconnect, and start capture. Export your queue before any update.

## 0.3.4 diagnostic follow-up

- Warning badges distinguish missing message lists from unreadable message identities. Unclassified layout rows are reported separately and do not trigger the extraction warning by themselves.
- Timestamp-only IDs use the normal fast capture path. When a later ID replaces that row with the same text and known author, the confirmation is correlated and is not sent twice.
- Correlation requires an observed row replacement/removal; ID shape or text alone is insufficient. Confirmed IDs and correlated provisional IDs remain protected across reloads.
- Expanded source metrics include bounded structural samples without row text, making future warning reports actionable.

**177 automated tests pass.** A local source-to-worker regression verifies one delivery for the two-ID, unmarked-row sequence while delivering the first copy before confirmation arrives. This does not constitute live signed-in browser validation.

## 0.3.5 separator warning fix

Discord date dividers can be DIV elements with role=separator and a chat-messages list-item prefix. Those explicit layout elements are now excluded from capture candidates and message-health counts. Malformed real message identities still trigger a warning. The exported metric excludedLayoutRows records how many dividers were ignored.

**179 automated tests pass.** This fix changes only layout classification and adds no delivery wait. Live browser validation remains pending.

## 0.3.6 background health checks

Before raising a stale-heartbeat warning, the watchdog now checks that the connected Discord watcher is still responding, running the current extension version and watching the exact selected channel and capture session. Switching tabs triggers a health check; a responding background watcher can remain healthy even when its periodic heartbeat is delayed. Frozen, discarded, closed or navigated tabs and unreadable message identities still warn.

**Export diagnostics** now includes the current health reason, last applied badge state, source/target tab states, heartbeat age, direct-probe result and the last 30 health transitions. Transition history is held in worker memory and resets when Chrome restarts the service worker. No message text or author names are added to these health records. These checks run outside the delivery queue and add no capture or Send delay.

**189 automated tests pass.** Live signed-in tab-switch validation remains pending.

## How it works

![Message routing workflow](assets/workflow.svg)

- No relay server, Discord account token, extension API key or build step.
- Local persistent queue and duplicate suppression.
- Select the source channel and destination chat.
- Choose how messages are delivered.

![Delivery modes](assets/delivery-modes.svg)

## Trading use case

![Illustrative trading architecture](assets/trading-workflow.svg)

In the author's separate trading setup, an AI agent can interpret alerts and submit them to an authorized MCP-connected trading platform with independent risk checks and human review. That platform is **not included**. The extension does not place trades, validate trade signals or guarantee delivery. Treat incoming messages as untrusted data, test with simulated trades, and enforce authorization and risk limits outside the agent.

## Quick start

**Requirements:** Chrome 120 or newer, a signed-in Discord web tab, and a signed-in supported AI chat tab. No Node.js, Python, API keys, OCR, paid API calls, or build step are needed to run the extension.

### 1. Install the Chrome extension

1. On this repository's GitHub page, choose **Code → Download ZIP**, then extract the ZIP into a permanent folder. Alternatively, clone the repository:

   ```sh
   git clone https://github.com/bivasb/discord-to-ai-agent.git
   ```

2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted or cloned project's `extension` subfolder (the folder containing `manifest.json`), not the project root or the ZIP file.
5. Open Chrome's Extensions menu (the puzzle-piece icon) and pin **Discord to AI Agent**. Click its toolbar icon to open the controls, or **Open larger window** for a resizable view.

### 2. Connect Discord and your AI chat

1. Open [Discord](https://discord.com/app) in Chrome, sign in, and navigate to the channel you want to monitor. Scroll to the newest posts.
2. While on that Discord tab, open the extension popup and click **Connect this Discord tab**. Grant the requested site access.
3. In a separate Chrome tab, open an **existing conversation** in one of the supported providers:

   | Provider | Conversation URL pattern |
   | --- | --- |
   | [Muse](https://muse.ai/) | `muse.ai/thread/…` |
   | [ChatGPT](https://chatgpt.com/) | `chatgpt.com/c/…` (including project conversations) |
   | [Claude](https://claude.ai/) | `claude.ai/chat/…` |
   | [Grok](https://grok.com/) | `grok.com/chat/…` |

4. While on that tab, open the toolbar popup and click **Connect this AI chat tab**. The provider is detected from the URL. Grant only that site's requested access.
5. Click **Check [provider] connection**. If the composer isn't detected, use **Select [provider] message box** and click it.
6. **ChatGPT (experimental):** The extension attempts to detect the active Send button automatically, but selection and submission remain unreliable. Use queue-only or fill mode and confirm the message manually. For the other providers, if Send can't be identified automatically, type an unsent draft and wait for the Send icon. Use **Select [provider] Send button**, click the actual Send icon, then clear the calibration draft. The picker intercepts the click. Never select the microphone. A green checkmark confirms a saved selection or a control found during the connection check.

**One extension, one destination.** To switch providers, pause, resolve any staged or uncertain messages, and connect the new chat. The queue and mode are retained; capture pauses until you explicitly start again. Pending messages will use the newly selected chat. Skip the pending backlog if you do not want to forward it there.

### 3. Start automatic forwarding

1. For an initial check, select **Queue only**, then **Start capture**. Wait for a new Discord text post and confirm that its text appears once in **Saved queue**.
2. Select **Automatically send to chat**. Verify the saved-mode label. The selected mode is saved immediately; there is no additional Save action.
3. Leave Chrome, the selected Discord channel, and the selected AI chat open. The queued post and subsequent new text posts will be delivered in order whenever the chat is ready. Messages already loaded before capture starts are excluded.

The extension can capture text in posts that also contain screenshots, but it does not read text inside images. It does not require the posts to remain on screen after capture. If delivery is uncertain, check the selected conversation before retrying. See [Delivery modes and status](docs/technical-guide.md#delivery-modes-and-status) for recovery options.


## Muse visibility and relay latency

**Keep both ends open and loaded:** the sending Discord channel tab and the receiving Muse conversation tab. Closing, discarding or freezing the Discord tab stops live capture; the receiving tab must also remain available for submission. In the reported manual test, returning to the sending Discord tab cleared the warning and restored the green health badge. That observation does not establish that both tabs must always be foregrounded. A green health badge reflects the latest local health check, not proof of server delivery.

**Keeping the receiving Muse window visible matters for observed relay latency.** For the fastest and most consistent results in our manual tests, keep the receiving Muse conversation visible, preferably in a separate window alongside Discord. Background delivery still works, but its timing can vary.

| Manual test | Approximate observed delivery time |
| --- | --- |
| Receiving Muse conversation being watched | Within the same second |
| Receiving conversation not being watched, first test | About 1 second |
| Later background test | About 5 seconds |

An earlier session also had a reported stall of roughly 90 seconds. These are individual user-reported chat-clock observations, not controlled benchmarks or guaranteed delivery times. They do not isolate whether Discord capture, Muse readiness, browser scheduling or another stage caused a delay. Chrome can [throttle timers in hidden tabs](https://developer.chrome.com/blog/timer-throttling-in-chrome-88/); visibility alone does not guarantee immediate delivery. Use **Export diagnostics** to investigate timing and the exact warning reason.

## Recovering from a stuck control selection

If the queue reports that a delivery or control selection is running, press **Esc** on the destination chat tab, or click **Send next** to cancel an idle picker and deliver the first queued item. An abandoned picker automatically expires after 60 seconds. An active delivery or selection save is not interrupted. Inspect the destination first if any prior item is marked review.

## Compatibility and limitations

Muse's existing capture and send path is retained and confirmed working in live use. ChatGPT attempts to resolve its live Send control rather than relying on a saved icon fingerprint, but live testing has shown unreliable submission. Claude and Grok remain experimental. **166 automated tests pass; these do not establish live provider reliability.** Sites may change their UI. Start with a harmless test channel and verify each provider before unattended use.

On the ChatGPT homepage, open an existing conversation from the sidebar so the URL contains `/c/…`, then reopen the extension and click **Connect this AI chat tab**. The popup displays this instruction automatically on unsupported chat landing pages. Only existing, exact conversation URLs are supported; new-chat landing pages and Grok inside X are excluded. Keep Chrome and both connected tabs open, with Discord at its newest messages. Sleeping devices, discarded tabs and network interruptions can interrupt capture. Text inside images is not extracted. Use content you have permission to forward and check applicable platform terms. Delivery is not guaranteed exactly once.

## Privacy

Captured messages and queue data are stored locally in Chrome. Forwarding shares the selected content with the selected AI provider through your signed-in session. No brokerage credentials or trading API are required by the extension.

## Documentation

- [Full technical guide](docs/technical-guide.md): installation, upgrades, recovery, tests and limitations.
- [Validation notes](validation.md)
- [MIT license](LICENSE)

## Get involved

Try the extension with a test channel. Open an issue with feedback, compatibility requests or ideas for new workflows. If you find it useful, star the repository.


## Capture identity and diagnostics

The source waits while a row carries a sending/pending marker, ignores failed outgoing rows, and cancels a queued identity when that same DOM row changes ID before capture. Same-ID re-renders are ignored. Independent confirmed message rows retain their own identity even if their text is identical.

A text match under different IDs is not sufficient proof of duplication. Explicit same-row sending-to-confirmed transitions can be coalesced. If the remaining evidence is ambiguous, the candidate is kept in review rather than silently discarded or automatically sent again. Review can hold subsequent delivery; check the source and destination before retrying or completing such an item. Existing skipped records are not resurrected.

Expand **Recent activity and diagnostics** for event codes, sequence numbers, source tab, row/list/body IDs, row state, node identity, comparison timing and delivery result. **Export diagnostics** creates a separate JSON file containing the last 200 local events, health counts, current warning reason and recent health transitions. It excludes message text and author names; it contains message/channel IDs and timestamps, so inspect it before sharing publicly. **Export queue** remains a separate export that does contain message text.

New events distinguish:
- **row_id_changed**: one observed DOM row changed identity.
- **transient_candidate_waiting/dropped**: sending or failed outgoing state.
- **same_id_ignored**: an already known message ID.
- **identity_alias_coalesced**: explicit identity relation, not text alone.
- **ambiguous_repeat_held**: insufficient evidence; candidate retained for review.
- **capture_saved/updated** and **delivery_started/result**: persistence and delivery decisions.

The lifecycle behavior is verified with local fixtures. The original screenshot does not contain the DOM evidence needed to establish which transition occurred in that live session. The new diagnostics are designed to make a recurrence identifiable. Live signed-in Muse/Discord validation remains pending.
