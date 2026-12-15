# Report relay

Receives one-click reports from RealTube and files them as issues in the list repo.

## Setup (one time, ~10 minutes)
1. Create a free Cloudflare account, then on your PC: `npm install -g wrangler` and `wrangler login`.
2. The KV namespace `realtube-relay-limits` already exists and its id is in `wrangler.toml`.
3. On GitHub, create a **fine-grained personal access token**: only the `youtube-ai-channel-list` repository,
   permission **Issues: Read and write**, nothing else. Then run `wrangler secret put GITHUB_TOKEN` and paste it there
   (it goes straight to Cloudflare).
4. `wrangler deploy` and note the URL it prints (e.g. `https://ai-channel-list-relay.<you>.workers.dev`).
5. In the list repo, create the labels `report`, `approved` and `rejected`.

## Abuse protection
- Strict input checks (channel and video ID formats only, names cleaned).
- 20 reports per device per day; one report per device per channel; device IDs stored only as hashes.
- Nothing reaches the list without a maintainer adding the `approved` label.
