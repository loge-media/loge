# Household profiles

One profile per person. A profile is a Jellyfin account that Loge makes and keeps, so history, favourites and languages
are kept per person in Loge's player and in every Jellyfin app.

```yaml
profiles:
  - id: miamiamia        # stays when the name changes
    name: Mia
    newTitles: ask       # none | ask (default) | auto
```

- **Accounts.** The step "household profiles" on Jellyfin (`src/wire/household.ts`) makes missing accounts, never as
  administrators, and follows renames. A profile taken out is switched off, not deleted; adding the same name again
  brings the account back. Users Loge did not make are never touched, and a name one of them has is refused.
- **PIN and password** are set on the page Settings → Profiles, work at once and are not in `loge.yaml`:

  | Password | At home | Away |
  |---|---|---|
  | none | opens with one click | no |
  | 4 to 7 characters (PIN) | yes | no |
  | 8 or more | yes | yes |

  "At home" is Jellyfin's rule per user (`EnableRemoteAccess`); the player checks the same before it asks Jellyfin. Both
  need the visitor's real address. With the user's own proxy (access mode "proxy") or an adopted Jellyfin it is not known,
  so everyone needs a password of 8 characters there. After 10 wrong tries in a row Jellyfin locks an account with a PIN; a
  new one opens it again. An account that works from outside has no such lock, or strangers could lock its owner out.
- **New titles** (`newTitles`) sets the person's rights in Loge's own Seerr, and whether films they mark are downloaded
  (only with `auto`). In an adopted Seerr the rights stay as the user set them.
- **TVs and phones** sign in with Quick Connect: the app shows a code, the panel approves it for a profile.
- **The player** shows the profiles as tiles to browsers at home. From outside it shows the ordinary sign-in.

The start page's suggestions follow the same setting: each profile gets them from its own history, and with `none` only
titles it can play (the library, and with streaming everything that streams).

## Known limits

- A tunnel or proxy of the user's own in front of Loge that Loge does not know about makes visitors look as if they were at
  home. The page says so. The player shows no tiles and takes no PIN when it sees the usual headers of such a proxy; Jellyfin itself
  cannot tell.
- Docker's port forwarding for IPv6 can hide the visitor's address behind a private one. Do not open Loge's ports to the
  internet over IPv6 while a profile has no real password.
- No age limits, no pictures, and no profiles in Loge Desktop.
