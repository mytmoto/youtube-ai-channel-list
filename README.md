# YouTube AI channel list

A community-reviewed list of YouTube channels that mainly publish AI-generated content.
Any app, browser extension or blocklist may use it (see License). It is the built-in community list of **RealTube**, an Android TV app based on SmartTube.

- List file: [`list.txt`](list.txt) – one channel per line, by channel ID (exact match, no false hits on look-alike names)
- Raw URL for apps: `https://raw.githubusercontent.com/mytmoto/youtube-ai-channel-list/main/list.txt`
- [`probable.txt`](probable.txt) – channels reported by 3 or more people that are still waiting for review ("probably AI"; RealTube tags these unless you choose to hide them)
- [`allow.txt`](allow.txt) – channels reviewed and found **not** to be AI; apps should always show these, even when another list has them

## What belongs on the list

A channel qualifies when most of its uploads are made with generative AI, for example:
- AI or text-to-speech narration presented as a human, or synthetic singing/voices
- AI-generated video, images or animation (Sora, Veo, Kling, Midjourney and similar)
- AI-written scripts mass-produced with little human input ("content farms")

A channel does **not** qualify if it only discusses or reviews AI, uses AI tools occasionally, or uses AI for light editing (captions, cleanup, translation).

## An ongoing effort: send in what you find

New AI channels appear every day, so this list is never finished. If you come across a channel, or even a single video, that you think is AI-generated, please submit it for review:

1. **From the RealTube app:** "Report channel as AI" in the video's menu. One click, no account needed.
2. **On GitHub:** open an issue with the [*Report AI channel or video*](../../issues/new/choose) form. A channel link, @handle or a single video link is enough.

## How reports are reviewed

Each channel gets one issue; repeated reports are added to it and counted.

**Automatic check.** Within a minute of a report, a bot looks at the example video(s) and posts one summary comment:
- whether YouTube itself shows its **AI / altered content** label on the video,
- whether the description says it was **made with AI** (Sora, Veo, Kling, Suno, ElevenLabs…),
- whether the channel is already on **AiSList** or **DeSlop**, and how many people reported it.

If YouTube labels the video as AI, or the channel is already confirmed on AiSList, the report is **approved automatically**. Everything else gets the `needs-review` label.

**Reviewing by hand.** Open the [issues waiting for review](../../issues?q=is%3Aopen+label%3Aneeds-review), watch the example video, and reply:
- **`/approve`** – adds the channel to `list.txt` and closes the issue (apps pick it up within 12 hours)
- **`/reject`** – closes it without adding

This works from the GitHub mobile app, and adding the `approved` or `rejected` label does the same. Labels like `many-reports` and `ai-in-description` help you pick the clearest cases first.
To turn automatic approval off, add a repository variable `AUTO_APPROVE` = `off` (Settings → Secrets and variables → Actions → Variables).
**"Not AI" requests.** When a RealTube user presses *Not AI* on a hidden or tagged channel, an issue labelled `not-ai` opens (or gets another request). `/approve` there puts the channel on `allow.txt` and takes it off `list.txt` and `probable.txt`; `/reject` closes it.

## License

The list is released under **CC0 1.0** (public domain): copy, use and share it freely, including in other blocklists.
