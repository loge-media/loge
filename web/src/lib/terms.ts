// Short explanations behind the (i) next to a word the wizard cannot avoid (web/src/ui/term.tsx). Plain words, two or three
// sentences, what it means for this server; no product advice.
export const TERMS = {
  debrid: {
    title: "Debrid service",
    text: "A paid service (a few euros a month) that keeps many films and series ready on fast servers. Loge streams from it, or downloads through it, instead of using torrents from your own connection. It is a separate company: you sign up and pay there, not at Loge.",
  },
  accessKey: {
    title: "Access key",
    text: "A long line of letters and numbers that lets Loge use your account without your password. The services call it API key or API token. Anyone who has it can use your account, so do not pass it on.",
  },
  indexer: {
    title: "Indexer",
    text: "A website that lists releases: the files of films and episodes. Loge's download apps search the indexers for what you want to watch.",
  },
  torrent: {
    title: "Public torrent sites",
    text: "Torrents download from other people and share (upload) what you download while they do. Check what is allowed where you live.",
  },
  vpn: {
    title: "VPN",
    text: "A paid service that passes your traffic through its own servers, so others see its address and not yours. Loge uses it only to download torrents: your TV, your apps and the rest of this server stay as they are.",
  },
  streamAddon: {
    title: "Stream add-on",
    text: "A search for streams, as in Stremio: when you press play, the add-ons look for the film at your debrid service or on direct links.",
  },
  directLink: {
    title: "Direct link",
    text: "A free stream straight from a website, without a debrid service. Often slow, missing or gone.",
  },
  transcoding: {
    title: "Transcoding",
    text: "Converting a film while it plays, for a TV or phone that cannot play the original or for a slow connection. Without a graphics chip this takes a lot of processor power.",
  },
  qsv: {
    title: "Intel Quick Sync (QSV)",
    text: "The video engine in most Intel processors, also in the Celerons of many NAS boxes. Converts fast and uses little power.",
  },
  vaapi: {
    title: "VA-API",
    text: "Linux's common way to use a graphics chip for video, on Intel and AMD. On Intel, Quick Sync is usually the better choice; VA-API is the fallback.",
  },
  nvenc: {
    title: "NVIDIA NVENC",
    text: "The video engine on NVIDIA graphics cards. Docker needs the NVIDIA Container Toolkit to hand the card to Jellyfin.",
  },
  toolkit: {
    title: "NVIDIA Container Toolkit",
    text: "NVIDIA's add-on for Docker that lets containers use the graphics card. It is installed on the host by hand, not by Loge.",
  },
  lan: {
    title: "Home network (LAN)",
    text: "The devices connected to the same router or Wi-Fi as this server. TVs, phones and tablets at home reach Jellyfin by this server's address.",
  },
  reverseProxy: {
    title: "Reverse proxy",
    text: "A web server in front of your services, such as Traefik, Caddy, Nginx Proxy Manager or your NAS's own. It answers the HTTPS addresses and passes them on to the services.",
  },
  certificates: {
    title: "Automatic HTTPS",
    text: "Caddy gets free certificates for your domain from Let's Encrypt, so browsers and apps connect securely. Ports 80 and 443 on your router must lead to this server.",
  },
  tailscale: {
    title: "Tailscale",
    text: "A private network across your devices (a tailnet). Phones, tablets and TVs with the Tailscale app reach this server from anywhere, without opening ports on your router.",
  },
  smb: {
    title: "SMB share",
    text: "Windows file sharing. Synology, QNAP and Windows call these shared folders.",
  },
  nfs: {
    title: "NFS export",
    text: "Linux file sharing. On the NAS, allow this server's IP address in the folder's NFS rules.",
  },
  uidgid: {
    title: "UID and GID",
    text: "The user and group number the services write files as (PUID/PGID in other guides). Use the owner of your media folder; on a Synology the first user is often 1026, group 100.",
  },
  hardlink: {
    title: "Hardlink",
    text: "The same file in two folders without taking space twice: a finished download moves into the library at once.",
  },
  apiKey: {
    title: "API key",
    text: "A long password that lets programs talk to a service. You copy it from that service's account or settings page.",
  },
  existing: {
    title: "Existing stack",
    text: "Media apps (Jellyfin, Sonarr, Radarr, …) that already run on this server in Docker. Loge can use yours instead of creating its own.",
  },
  images: {
    title: "Docker images",
    text: "The packages the services are started from. Loge downloads one per service the first time, a few hundred megabytes each.",
  },
} as const;

export type TermId = keyof typeof TERMS;
