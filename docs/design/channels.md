# Channels: following a line of builds other than the releases

Status: built (private channels only). Written for natterama, the experimental DHT and team-links
branch, but nothing here is particular to it.

## The problem

A build from another line of work, installed beside the release, has to pretend to be newer than
every release: nattermatic hands the node to the newest install on the machine (programs.js), a
client replaces a node older than itself (`nodeAction` in local.js), and upgrades, by hand or
automatic, install the latest release over whatever runs. So natterama was numbered above the
release (0.7.4-natterama.1 beside 0.7.3), rebuilt after every release, and still taken over by the
next one, or by the Mac app upgrading itself.

## What a channel is

- **A build's channel** is compiled in: `CHANNEL` in src/config.js, 'stable' for releases. A natterama
  build says 'natterama'. `natter version --json` and the node's /health and /local/status say it;
  a build from before channels says none, and counts as 'stable'.
- **The machine's channel** is `channel` in config.json, set by `natter channel <name>` (default
  'stable'). Following one other than stable needs a terminal, as turning auto-upgrade on does: an
  agent mustn't move a machine onto builds that aren't releases in passing. Going back to stable
  doesn't. Changing it restarts the node.

## What follows from it

- **Who runs the node** (programs.js `pick`): of the installs with this protocol, one on the
  machine's channel before one on another, then the newest. An install on the channel runs the node
  even where another is newer (or ranks higher: `0.7.3-natterama.1` ranks below `0.7.3`). With none
  on the channel, the newest of any, as before, so a machine is never left without a node.
- **Clients** (`nodeAction`): a node on another channel than the client's is used as it is, never
  replaced for being older. It was chosen to run, not left behind by an upgrade.
- **Upgrades**: releases are the stable channel. On a machine following another, `natter upgrade`
  refuses (and says how to go back), automatic upgrades don't run, and sessions aren't told of
  releases. A build on another channel never upgrades itself either, even on a machine following
  stable. What happens on a machine following stable is unchanged.
- **Doctor**: installs on different channels are side by side, not "installed more than once" (two
  on the same channel still are). It says which channel the machine follows, what else is
  installed, and if the node runs another channel's install or nothing here is on the channel.

## Private for now

There's no release feed for another channel. Its builds are packages installed by hand, beside the
app (`NATTERMATIC_APP=0 NATTERMATIC_PKG=<file> sh install.sh`), then `natter channel natterama`.
Going back is `natter channel stable`. The other install can stay, or go with
`npm uninstall -g nattermatic`.

Public channels would need, on top: signed and notarized builds published as GitHub pre-releases
(`v<version>-<channel>.<n>`), `natter upgrade` and automatic upgrades for a channel finding its
newest release there with the same checks as now (trusted-upgrades.md), an npm dist-tag, and the
"sooner when a machine that joined earlier runs it" rule counting only machines on the same channel.

## Until the app knows channels

A release from before channels, as the Mac app, still replaces a node it thinks is older, and hands
the node to the newest install. So while the app on a machine predates channels, a build on another
channel still has to rank above it. Once the app is a release with channels, natterama builds can
be numbered after the release they're built on (`0.7.3-natterama.N`).
