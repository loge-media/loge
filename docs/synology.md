# Loge Server on a Synology

A short guide for running Loge on the Synology itself, next to its shared folders. What it says about storage, permissions and
Jellyfin comes from an install on a DS920+ with Container Manager (Docker 24.0.2). What nobody has tried on a real Synology
yet is listed [at the end](#not-tried-yet).

## Start Loge

1. Install **Container Manager** from the Package Center.
2. In File Station or under Control Panel → Shared Folder, make a **shared folder** for films and series, for example
   `Media`, unless you have one.
3. Switch on SSH (Control Panel → Terminal & SNMP), sign in as an administrator and run the command from
   [Install](install.md#docker-run), with `sudo` in front of `docker`. Then open `http://<your Synology>:8080`.

## Storage: "Folder on this host"

In the step "Storage", choose **Folder on this host**, not "NAS via SMB". Loge runs on the NAS, so your shared folders are
ordinary folders to it: the shared folder `Media` on the first volume is `/volume1/Media`. That is simpler and faster than
going through the network.

## The folder has to exist first

Pick a folder **inside a shared folder**, with "Browse…" or by typing its path. A Synology's Docker does not create a
missing folder; the test then says that the folder does not exist. Make it in File Station and test again.

## Who the services run as

On a Synology the shared folder's permissions decide who may write there, not the folder's owner, so `chown` does not help.
Run the services as a DSM user who has **Read/Write** on this shared folder (Control Panel → Shared Folder → Edit →
Permissions):

- `id <user>` over SSH shows the user's uid and gid. The first user made on a Synology is often uid 1026, gid 100.
- Enter both under **Advanced** in the step "Storage", then press "Test".

Do not give "Everyone" write access to make the test pass: then every user of the NAS could change and delete your films.

## Jellyfin

You do not need Jellyfin from the Package Center: Loge installs its own. If you already run Jellyfin or other media services
as containers, the step "Existing stack" offers to use them instead.

## The warning about an old Docker

Container Manager brings a Docker older than 28 (24.0.2 in December 2026), and Loge warns about that. What it means: a
device in your home network that knows or guesses a container's internal address may reach a service directly, past
Loge's sign-in. The services still ask for their own login; only the helper FlareSolverr has none. If you do not trust
every device in your network, DSM's firewall (Control Panel → Security → Firewall) is the place to allow only the
ports Loge publishes.

## When a service does not start

Open **Services** in the panel. Each service shows its state there, and "Logs" shows its last lines. **Doctor** checks the
whole installation and has a support report to copy, without your keys and passwords.

## Not tried yet

These have not been checked on a real Synology:

- this guide from top to bottom, including the way to the command line in step 3
- models other than the DS920+, and other versions of DSM
- hardware transcoding
- updating Loge and rolling back
- the firewall rules above
