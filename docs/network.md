# What Loge loads from the internet

Loge runs at home, but films need posters, and programs need updates. This page lists what goes out and why, as of the code
in this repository. Loge has no server of its own that your installation reports to, collects no usage statistics, and
switches off those of Sonarr, Radarr, Prowlarr and Bazarr.

Whoever is asked sees your internet address, as with any website. When Loge asks about films and series, the question holds a
title, a list, a genre or a search word, never a person or a profile.

## Loge itself

| What | From where | When |
|---|---|---|
| Programs: container images of the services and of Loge | Docker Hub, `ghcr.io`, `lscr.io` | at Apply and at an update |
| "Is there a newer Loge?" On a server the new image is loaded too, to show what changes; installing it is your click | `ghcr.io`, or the registry your image came from | a minute after the start, then once a day |
| The same in Loge Desktop, which has no containers | the releases on GitHub | shortly after the start, then every six hours |
| The Gelato plugin for Jellyfin (streaming) | `raw.githubusercontent.com` and GitHub | at Apply, when it is missing or has a new version |
| Whether your debrid key is valid, and until when | your debrid service | when you enter it, at Apply and once a day |
| The final test: a search for a public-domain film and the first bytes of a stream | the catalogue and your sources | when you run the test, with streaming |
| Whether your own domain is known on the internet | the DNS servers 1.1.1.1 and 9.9.9.9 | when you check it on the page Access |
| A preset of sources, if you import one by its address | the address you entered, and where it redirects to | when you import it |
| Notifications | the address you entered, and nowhere without one | when something fails or is well again |

## Loge's player

The browser and the apps talk to your server only. The server fetches the rest:

- **Popular titles and suggestions**, from the first visit to the start page: lists from TMDB, through the catalogue that
  AIOStreams uses for its search (streaming) or through Seerr (requests). For "Because you watched …" the title's number
  goes out, not who watched it. The lists are kept for twelve hours.
- **Search:** from two letters on, the search word goes to the same places.
- **Posters** from TMDB's image server, directly or through Seerr.

More about it in [player.md](player.md#27a-suggestions-on-the-start-page).

## The services Loge sets up

They are programs of their own and load what they need for their job. Which ones run depends on what you picked under "What
for".

| Service | What it loads |
|---|---|
| Jellyfin | descriptions and pictures from TMDB, for libraries Loge made; its list of plugins |
| Seerr | popular titles, descriptions and pictures from TMDB |
| Sonarr, Radarr | descriptions and pictures of your series and films from their own metadata services; whether there is a new version |
| Prowlarr | its list of known indexers; the indexers you picked |
| FlareSolverr | the pages Prowlarr asks it to open |
| Recyclarr | the TRaSH Guides' quality profiles from GitHub, once a day |
| The download client | what you download, from your debrid service or from other peers |
| AIOStreams | descriptions of titles; lists from GitHub that match a title's numbers in different databases; the add-ons you picked and your debrid service |
| Bazarr | subtitles from the providers you pick in it; whether there is a new version |
| Audiobookshelf | podcasts you subscribe to, book details you look up; whether there is a new version |
| Caddy, with your own domain | certificates from Let's Encrypt, or from the authority you entered |
| Tailscale, if you use it | its own service; it is installed by you, not by Loge |

## Running without the internet

Files you already have play without it: at home, Loge's player and Jellyfin need nothing from outside for that. What is
missing then are new posters and descriptions, suggestions, streaming, new downloads and updates.
