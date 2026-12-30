# Discord to AI Agent

![Discord to AI Agent](assets/banner.svg)

**Your messages. Your agent. Your rules.**

What's the point of paying for real-time trade alerts if you're never there to see them in real time?

This open-source Chrome extension captures new text messages from a selected Discord channel and forwards them to a selected Muse chat. Trading is the flagship use case, but the message-routing concept applies to many AI workflows.

**0.2.9 release candidate · Muse integration · Chrome 120+ · MIT license**

> [!WARNING]
> **ChatGPT integration — known issue (December 24, 2026):** Send button selection and automatic submission are currently unreliable. Messages may appear in the composer without being sent. Do not rely on ChatGPT for unattended delivery. Muse is the currently working, recommended destination. Claude and Grok remain experimental and have not been verified on live signed-in sites.

## Demo

Watch it work end to end. A message posts in Discord on the left, and the extension relays it into the Muse chat on the right, where it is sent automatically.

- [Watch the 72 second demo on X](https://x.com/asknaksha/status/2136237925121871967)
- [Watch the recording here on GitHub](assets/demo.mp4)

## What's fixed in 0.2.6

- Capture handles provisional sending rows and same-row ID changes before forwarding.
- Identical text in distinct confirmed posts no longer causes silent suppression.
- Ambiguous matches remain visible for review.
- Structured diagnostics and a separate diagnostic export identify capture and delivery decisions.
- The P1 protections from 0.2.5 remain in place.

**177 automated tests pass.** Live signed-in browser validation remains pending.

## Earlier P1 fixes (0.2.5)

- Recovery preserves surviving split-storage sections even when metadata is missing.
- Incomplete delivery history pauses capture and holds unfinished records for manual review. A submitted journal receipt resolves completion only when the attempt and destination match.
- Failed edits leave the previously persisted queue intact; retrying can save the newer text.
- Text and author updates arriving during a capture request survive its acknowledgment and heartbeat ID syncs.

**163 automated tests pass**, including 17 new regression tests for the P1 findings. Live signed-in Muse testing remains pending. After updating, reload the existing extension, refresh Discord and Muse, reconnect both tabs, and start capture. If storage recovery places a message in review, check Muse before marking it complete or retrying.

## Previous improvements (0.2.4)

- ⚡ Faster text capture: 75 ms quiet period for complete messages (plus a short mutation batch), with a 1.8 s cap for changing fragments.
- 🧩 A late fragment or an edit updates a message still waiting in the queue, instead of the complete text being discarded as a duplicate.
- 🧠 Incremental extraction from the Discord message list, fallback identifiers, and a per-batch author cache. The canonical message row outranks a structural fallback element with the same ID.
- 💾 Split local storage, zero routine heartbeat writes, and seen-ID deltas instead of full-list syncs. If a split section is ever lost, the relay preserves surviving data and pauses delivery for review.
- 🚦 Health badge, row-count diagnostics, and optional desktop alerts for stale heartbeat, inaccessible tabs, and blocked delivery.
- 🔍 Optional author and keyword filters flag non-matching captures in the queue for review. They never discard a message, because an author name can be misread or change.
- 🛡️ Durable delivery journal and fresh Send verification. Uncertain clicks still require manual review.
- ✍️ Editor insertion keeps the proven native path first; modern event and Range insertion are fallbacks only when it does nothing, and a partial insertion is never stacked over.

**No OCR, no direct trading path.** Muse remains the destination. The 0.2.5 changes passed automated regression tests, but live signed-in Muse validation is pending. The prior live-tested version remains available at [0.2.2](https://github.com/bivasb/discord-to-ai-agent/tree/15fbadcbd1dc31fe409ac3c00d9e98640c56691c). **Export the queue before upgrading:** on rollback, v0.2.2 reads only the legacy snapshot kept from migration time, not changes made afterwards in the split storage.

## 0.2.7 diagnostic follow-up

- Warning badges distinguish missing message lists from unreadable message identities. Unclassified layout rows are reported separately and do not trigger the extraction warning by themselves.
- Timestamp-only IDs use the normal fast capture path. When a later ID replaces that row with the same text and known author, the confirmation is correlated and is not sent twice.
- Correlation requires an observed row replacement/removal; ID shape or text alone is insufficient. Confirmed IDs and correlated provisional IDs remain protected across reloads.
- Expanded source metrics include bounded structural samples without row text, making future warning reports actionable.

**188 automated tests pass.** A local source-to-worker regression verifies one delivery for the two-ID, unmarked-row sequence while delivering the first copy before confirmation arrives. This does not constitute live signed-in browser validation.

## 0.2.8 separator warning fix

Discord date dividers can be DIV elements with role=separator and a chat-messages list-item prefix. Those explicit layout elements are now excluded from capture candidates and message-health counts. Malformed real message identities still trigger a warning. The exported metric excludedLayoutRows records how many dividers were ignored.

**190 automated tests pass.** This fix changes only layout classification and adds no delivery wait. Live browser validation remains pending.

## 0.2.9 background health checks

Before raising a stale-heartbeat warning, the watchdog now checks that the connected Discord watcher is still responding, running the current extension version and watching the exact selected channel and capture session. Switching tabs triggers a health check; a responding background watcher can remain healthy even when its periodic heartbeat is delayed. Frozen, discarded, closed or navigated tabs and unreadable message identities still warn.

**Export diagnostics** now includes the current health reason, last applied badge state, source/target tab states, heartbeat age, direct-probe result and the last 30 health transitions. Transition history is held in worker memory and resets when Chrome restarts the service worker. No message text or author names are added to these health records. These checks run outside the delivery queue and add no capture or Send delay.

**200 automated tests pass.** Live signed-in tab-switch validation remains pending.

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

**Requirements:** Chrome 120 or newer, a signed-in Discord web tab, and a signed-in Muse web tab. No Node.js, Python, API keys, OCR, paid API calls, or build step are needed to run the extension.

### 1. Install the Chrome extension

1. On this repository's GitHub page, choose **Code → Download ZIP**, then extract the ZIP into a permanent folder. Alternatively, clone the repository:

   ```sh
   git clone https://github.com/bivasb/discord-to-ai-agent.git
   ```

2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted or cloned project's `extension` subfolder (the folder containing `manifest.json`), not the project root or the ZIP file.
5. Open Chrome's Extensions menu (the puzzle-piece icon) and pin **Discord to AI Agent**. Click its toolbar icon to open the controls, or **Open larger window** for a resizable view.

### 2. Connect Discord and Muse

1. Open [Discord](https://discord.com/app) in Chrome, sign in, and navigate to the channel you want to monitor. Scroll to the newest posts.
2. While on that Discord tab, open the extension popup and click **Connect this Discord tab**. Grant the requested site access.
3. In a separate Chrome tab, sign in to [Muse](https://muse.ai/) and open the chat thread you want to receive messages.
4. While on the Muse tab, open the popup and click **Connect this Muse tab**. Grant the requested site access.
5. Still on Muse, click **Select Muse message box**, then click the chat composer.
6. Type a short unsent draft into Muse and wait for the microphone icon to change into the Send icon. Open the popup, click **Select Muse Send button**, and click the actual Send icon in Muse. The picker intercepts the click without sending. Clear the draft and wait for the microphone to return.

**Important:** Do not select the microphone while the composer is empty. Send must be calibrated in its text-ready state. Each time you connect or reconnect a tab, capture pauses; finish setup before starting capture.

### 3. Start automatic forwarding

1. For an initial check, select **Queue only**, then **Start capture**. Wait for a new Discord text post and confirm that its text appears once in **Saved queue**.
2. Select **Automatically send to Muse**. Verify the saved-mode label. The selected mode is saved immediately; there is no additional Save action.
3. Leave Chrome, the selected Discord channel, and the selected Muse thread open. The queued post and subsequent new text posts will be delivered in order whenever Muse is ready. Messages already loaded before capture starts are excluded.

The extension can capture text in posts that also contain screenshots, but it does not read text inside images. It does not require the posts to remain on screen after capture. If delivery is uncertain, check the Muse thread before retrying. See [Delivery modes and status](docs/technical-guide.md#delivery-modes-and-status) for recovery options.


## Optional filters and health monitoring

Open **Capture new messages → Optional capture filters and alerts**. Author names are matched exactly (case-insensitive, comma separated); keywords are literal case-insensitive phrases, any of which can match. When both are configured, both must match for a capture to count as matching. Filters only flag: a non-matching capture, including one whose author could not be read, is still saved and marked in the queue for review. Leave the filters blank to capture without flags.

The toolbar badge shows **ON** (healthy capture), a waiting count, **OFF** (paused), or **!** (degraded). Desktop alerts are optional and require Chrome's notification permission. In the popup, compare mounted message rows with identified rows and extracted text counts. Image-only posts are intentionally excluded, so the text count need not equal the identified count. The watchdog checks for a heartbeat older than 10 seconds and blocked automatic delivery; while Chrome's service worker sleeps, its 30-second alarm is the fallback. Sleeping/discarded tabs or a stopped browser cannot guarantee immediate alerts.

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

Muse is the stable integration. A [multi-provider release candidate](https://github.com/bivasb/discord-to-ai-agent/tree/multi-provider-0.3.0) includes experimental adapters for ChatGPT, Claude and Grok. ChatGPT automatic sending is unreliable in live use; the stable Muse release remains recommended. Keep Chrome and both connected tabs open, with Discord at the newest messages. Sleeping devices, discarded tabs and network interruptions can interrupt capture. Text inside images is not extracted. Use only content you have permission to forward and check applicable platform terms. Delivery is not guaranteed exactly once.

## Privacy

Captured messages and queue data are stored locally in Chrome. Forwarding shares the selected content with Muse through your signed-in session. No brokerage credentials or trading API are required by the extension.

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
