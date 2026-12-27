# Watching away from home

First you need [a way to reach Loge](access.md) from outside: your own domain, your own proxy or Tailscale.

- [Quality on a slow connection](#quality-on-a-slow-connection)
- [Films to take along](#films-to-take-along)
- [Subtitles on streamed titles](#subtitles-on-streamed-titles)
- [A bigger buffer in the app](#a-bigger-buffer-in-the-app)
- [What the server does by itself](#what-the-server-does-by-itself)

## Quality on a slow connection

**In Loge's player,** "Auto" measures the connection before a film starts and picks a quality that fits. It does not change the picture
in the middle of a film; when a film stalls, the player says who is slow and offers a lower quality.
[How it decides](player.md#27e-slow-lines-and-the-quality).

**In Jellyfin's apps,** "Auto" measures the connection for visitors who count as [away from home](access.md#who-counts-as-at-home).
If a film still stalls, pick the quality yourself in the player's menu, for example 5 Mbps. Jellyfin then converts to that
rate, for downloaded and for streamed titles alike.

Measured on a 4-core test install without a graphics chip: converting to 5 Mbps ran at 2 to 5 times real time. On a connection of
6 Mbit/s, a 4K title stalled 16 times in two minutes at full quality and played through at 5 Mbps.

Loge leaves transcoding allowed for its Jellyfin user and sets no remote bitrate limit (Jellyfin's default).

## Films to take along

"Download" on a film or an episode in Loge's player makes a small file to take with you, or gives you the original. 480p is at
most about 460 MB an hour, 720p about twice that.

The server converts one film at a time and pauses while somebody watches something in Loge's player that the server has to
convert. It does not notice Jellyfin's own apps. Finished files are
deleted after a day or three and take 20 GB at most. `player: { downloadsGb: 40 }` in `loge.yaml` changes that, and 0
switches it off.

## Subtitles on streamed titles

The first time a text subtitle inside a streamed file is shown, Jellyfin reads the *whole* file once to get it (a 24 GB file:
24 GB from your debrid service). The video starts meanwhile, and the subtitle appears when the read is done. A player that
burns the subtitle into the picture (some TV apps, ASS subtitles) waits for it, which took 3½ minutes for a 4K film.

Files often mark an English subtitle as "default". Loge sets Jellyfin to show only forced subtitles by themselves; Jellyfin →
Settings → Subtitles → "Subtitle mode" changes it.

## A bigger buffer in the app

Where the app allows it:

- **Jellyfin Media Player** (desktop, mpv): Settings → mpv configuration at the bottom, or an `mpv.conf` in its data folder, for example
  `cache=yes`, `demuxer-max-bytes=500MiB`, `demuxer-readahead-secs=120`. The folder is `~/.local/share/jellyfinmediaplayer/` on
  Linux, `%LOCALAPPDATA%\JellyfinMediaPlayer\` on Windows and `~/Library/Application Support/Jellyfin Media Player/` on macOS.
- **Kodi** with the Jellyfin add-on: Settings → Services → Caching (Kodi 21 and later; before, `advancedsettings.xml`).
- The web player and the official Android, iOS and TV apps have no buffer setting. Android can hand playback to an external
  player such as mpv or VLC, which have cache settings of their own.

## What the server does by itself

Nothing needs tuning. What Jellyfin converts or repacks for a device it writes to the disk first. Loge switches on Jellyfin's
throttle and its deleting of old segments (once; switch them off in Jellyfin and they stay off). With less than 5 GB free it
holds back a conversion that is far ahead of its viewer ([details](player.md#27f-room-for-conversions)).

When the connection to the debrid service drops, Jellyfin starts a new conversion at the next segment the player asks for.
With the player's usual buffer of 30 seconds that was not even noticed.
