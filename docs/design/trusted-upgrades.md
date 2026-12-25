# Trusted upgrades

Status: built for 0.7.0 (src/appupgrade.js, src/autoupgrade.js), after a review by Fable of the
first draft (its changes are folded in). Where the build differs from the text below:

- The setting is its own command, `natter auto-upgrade`, like `natter autonomy`.
- The upgrade doesn't run in the node's stand-in. Both kinds run the same code, `natter upgrade`:
  by hand from a terminal, and automatically as `natter upgrade --auto`, which the node starts as a
  process of its own (its own session, so it outlives launchd stopping the node, checked by hand on
  macOS). So the path that upgrades unattended is the one people run by hand.
- A hand upgrade watches the new node for 20 s, not 10 minutes; an automatic one, 10 minutes.
- No `If-None-Match`: a machine asks GitHub at most about once an hour.
- After a review by Fable of the code:
  - The terminal check for `auto-upgrade on` stops an agent turning it on in passing, not one set on
    it (it runs as the user: a pseudo-terminal, or editing config.json, gets round it). What keeps
    agents off it is their instructions. Docs say so.
  - The two renames run back to back; a crash in the instant between them leaves no app, so no node
    starts to put it right: the install line does. A crash after both, before the new app's setup, is
    noticed by the new node, which says to run `natter setup`. Undoing is journalled too
    (`undoing`): the node puts the app back, `natter upgrade --undo` finishes the store and setup.
  - `--undo` once the new version has been up for an hour needs `--force`: the store copy is from
    before, so messages since would be lost.
  - The new node may miss five health checks running (about 10 s), not two, before it counts as
    down; a check that fails in itself counts as not staying up, and is undone.
  - A release across a protocol change is noted (`by_hand` in latest.json) and not unpacked again
    each night.
  - A failed version is tried again by plain `natter upgrade` (no `--force` needed); `--force` is
    only for reinstalling the same version.
  - `natter setup` prints no hint about auto-upgrade yet.
  - The e2e cases under Tests below aren't built: the unit tests cover them with stand-ins for
    GitHub, codesign, spctl and the node, and a real upgrade and undo (0.6.0 → 0.6.1, from GitHub)
    was run by hand in a sandbox. The real-codesign check is `install-signature.test.js` (install.sh's
    requirement, which the unit tests check is the same string).

## The problem

Upgrading a network means going to each machine and running `natter upgrade`, by hand or through
the agent there. Since sealed messages (0.6.0), a machine left behind can be read by holders, so slow
upgrades cost privacy as well as features. People want to upgrade everything once.

The easy way to do that, a member tells the others to upgrade, would let every member run code on
every other. One compromised laptop would then own the whole network, which is the boundary sealed
messages draw. So:

**The network may decide when a machine upgrades. Never what it upgrades to.** A peer never supplies
code, an installer, a URL or a version. What gets installed is decided on the machine itself, from
things a peer can't forge.

## What's trusted today

`natter upgrade` fetches `https://nattermatic.com/install.sh` and runs it. The script pins `RELEASE`
and the Apple team, downloads the app from that GitHub release, checks its sha256 (from the same
release) and its code signature: since 0.6.1, against the app's designated requirement (its
identifier and a Developer ID Application certificate from the team). npm installs pin the version;
the private Node.js is checked against checksums written into the script.

So today's root of trust is **whoever can change nattermatic.com's install.sh**: the script names
the requirement it checks against, and runs as the user. Acceptable when a person runs it. For a
machine that upgrades itself unattended, it's too much to rest on a web host.

## The design

### 1. The running app checks the new one itself (the Mac app)

An upgrade of the app, by hand or automatic, runs no fetched script. The node (the app already
installed) does it, with the checks' values compiled into the running app, never fetched:

1. **Which release.** GitHub's latest-release API for `tombaldwin/nattermatic`, parsed strictly:
   `tag_name` `^v\d+\.\d+\.\d+$`, `draft` and `prerelease` false, the asset named exactly
   `nattermatic-<v>-macos-arm64.zip` (the versioned one, never the unversioned copy).
   nattermatic.com's `RELEASE=` is a cross-check: if they disagree, nothing is installed and the node
   log says so. `If-None-Match` on the API; a 403 or 429 is "try tomorrow". Over https only,
   redirects included (`--proto =https --proto-redir =https`, as `fetchInstaller` does), the API
   answer capped at 1 MB, the zip at 100 MB.
2. **Which version.** It must be newer than the running version and than the **highest version this
   machine has ever seen as latest** (kept in `latest.json`), so a re-pointed `latest` can't steer a
   machine back to an older release. It must equal the version in the new app's signed `Info.plist`.
3. **The download.** Into `~/.nattermatic/upgrade/` (0700), not `$TMPDIR`; unpacked with `ditto`.
4. **Signature.** Copied beside the installed app as `.nattermatic.app.new`, and checked **there**,
   where it will run (checking in one place and copying to another leaves a gap between the two):
   `codesign --verify --strict --deep -R=<requirement>`, the requirement compiled in:
   `identifier "io.github.tombaldwin.nattermatic" and anchor apple generic and certificate
   1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and
   certificate leaf[subject.OU] = "CZ63J37ULN"`.
5. **Notarization.** `spctl -a -vv -t execute` must print `accepted` and `source=Notarized Developer
   ID`. Its exit code alone isn't enough: with Gatekeeper loosened, or the app allowed by hand, it
   accepts anything. Offline it works from the stapled ticket (the release is stapled). Apps fetched
   with curl get no quarantine flag, so Gatekeeper never checks them itself: this is the only
   notarization check there is.
6. **The swap.** Rename the installed app to `.nattermatic.app.previous`, `.new` to `nattermatic.app`.
   Written to `~/.nattermatic/upgrade.json` before each rename, so a crash between them is finished or
   undone at the next start.
7. **The new node, through the stand-in.** The running node doesn't hand off to a detached helper. It
   stays up as the stand-in (`runChosen` in src/programs.js, which already runs a newer install's
   node under launchd and falls back if it doesn't come up) and starts the new app's
   `node --chosen`, after the new app's `natter setup --after-upgrade` (plugin files, the service,
   migrations). Launchd's plist points at the app's fixed path, so after a restart it runs whichever
   app is there.
8. **Health.** The new node must answer `/local/health` with the new version and its store open
   within 60 s, and **stay up for 10 minutes** (launchd restarts a crashing node every 10 s, which
   would otherwise look healthy). If not: kill it, rename the apps back, let launchd start the old
   one, and note the failed version so it isn't tried again until a newer one appears (or by hand,
   with `--force`).
9. **Afterwards.** `.previous` is kept until the new app's next clean start, not deleted at once:
   running MCP adapters and hooks still run from it. The result is in the node log, `natter doctor`,
   and, after a rollback, a session note ("the upgrade to 0.7.0 was undone: …").

With these checks, where the zip comes from stops mattering: a bad source can only fail them. The
trust is Apple's notarization and your Developer ID key, as when the app was first installed.

**`natter upgrade` by hand uses this path too**, for the app. The script stays for npm installs and
first installs. That way the unattended path is what gets exercised by hand first, and nattermatic.com
stops being the root of trust for app upgrades (it stays a cross-check). `--force` reinstalls the
same version, through the same checks.

### 2. The store, if an upgrade is undone

The old app has to open a store the new one has touched. Two rules:

- Before the swap, `VACUUM INTO` a copy of the store in `~/.nattermatic/upgrade/`; a rollback puts it
  back. Messages that arrived in the new node's minutes are lost from it; their senders still have
  them and resend.
- Automatic upgrades never cross a protocol change (`proto`): `pick` already refuses one. Such a
  release is installed by hand, and sessions are told to reload, as now.

### 3. Auto-upgrade: a setting on each machine

`natter config auto-upgrade off|notify|on`, per machine:

- `notify` (the default, today's behaviour): sessions are told a release is out.
- `on`: the machine upgrades itself as in 1.
- `off`: not even told.

Turning it `on` needs a terminal (`process.stdin.isTTY`): without one, it prints "run this yourself
in a terminal". Agents run commands without a terminal, so a peer can't talk one into it. No MCP tool,
peer message or roster record changes it. `natter setup` prints a one-line hint, never a prompt (the
install line is often run by an agent).

When `on`, the machine checks once a day, at a random minute, and upgrades to a release:

- out **24 hours, unchanged**: the clock starts when this machine first saw that version as latest
  (or at its `published_at`, if later), and the zip it installs must have the sha256 it recorded
  then. A release's files can be replaced without changing its date, so a soak by date alone could
  be beaten by swapping the file after it;
- not pulled meanwhile;
- in a window, 02:00–05:00 local, at a random minute, so a network doesn't restart at once.

Outside the window (see 4), only while no session is connected to the node.

### 4. Upgrading the network: no new message

Hellos already carry each machine's version, from its own key (`noteVersion`), and `peerNewer` (since removed)
already uses it to check for a release. So:

`natter upgrade --network` upgrades this machine, then says hello to every member at once, so each
hears the new version straight away. A machine with auto-upgrade `on` that hears a member run X:

- checks GitHub then, at most once an hour however many hellos say so;
- installs X only if GitHub and nattermatic.com both say X is the latest, and under every check in 1;
- may skip the window (when no session is connected);
- may skip the 24 hours **only if that member joined before it**. A member that joined earlier can
  already remove this machine, so letting it hasten an upgrade gives it nothing new. A later one
  can't: one compromised laptop can't cut the network's wait. The founding machine is never hastened.

`notify` machines tell their sessions, as now. Agents still never upgrade because a peer asked.

So a member's lie can make a machine check GitHub, and at most install the genuine latest release
early. It can't name a version, choose a source or skip a check.

### npm installs (Linux, Intel Macs, Windows)

There's no Apple signature to rely on. npm has provenance (a Sigstore attestation that the release
workflow built the tarball), but nothing pins it to this repo as simply as a team ID. For now npm
installs stay at `notify`. A later step could check provenance against the repo and workflow.

## What this doesn't protect against

- **Your signing key, notary credentials and GitHub account, together.** Whoever has them can ship
  to every auto-upgrading machine after 24 hours. The wait is the chance to notice a release you
  didn't make and pull it.
- **A signed, notarized, bad release.** The newest is taken. It's fixed by a newer one, or by pulling
  it within 24 hours.
- **Revocation offline.** A revoked certificate is noticed only online.
- **A compromised machine.** A process running as the user can change the unpacked app or answer the
  health check. It can do what it likes to its own machine; it can't upgrade any other.

## Tests

- Unit: the release parsing (drafts, pre-releases, odd tags, the wrong asset); the version rules
  (older, same, below the highest seen, not the one asked for, GitHub and nattermatic.com
  disagreeing); the 24 hours (by first-seen, a replaced zip); the window; the hello rule (an earlier
  member hastens, a later one only triggers a check, once an hour); `auto-upgrade on` refused
  without a terminal; `codesign`/`spctl` output parsing (`source=Developer ID` and
  `source=Insufficient Context` refused).
- Real `codesign`/`spctl`, on a Mac with the app: the release app passes; re-signed ad hoc fails both.
- e2e, with a test requirement for a locally signed build: an upgrade through the stand-in; a new
  build that never comes up, and one that crashes after a minute, both rolled back with the store
  restored; a crash between the renames, finished at the next start; hellos from an earlier and a
  later member.
- By hand before release: buffy upgraded to the 0.7.0 build by `natter upgrade` on the new path,
  then anya by auto-upgrade, hastened by buffy's hello (buffy joined after anya, so this only
  triggers a check; anya waits the 24 hours, which is what should happen).
