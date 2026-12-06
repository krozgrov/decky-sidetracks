# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them privately through
[GitHub's private vulnerability reporting](https://github.com/krozgrov/decky-sidetracks/security/advisories/new)
(Security tab → **Report a vulnerability**).

Include what you found, how to reproduce it, and which SideTracks version you used. You'll get a
reply within a week. Fixes ship as a new release.

## Supported versions

Only the latest release gets security fixes.

## What SideTracks stores

SideTracks keeps your podcast library, resume points and Apple Music sign-in in Decky's settings
folder on your Steam Deck (`~/homebrew/settings/`), in a file only your user account can read.
Nothing is sent anywhere except Apple's services and the podcast feeds you choose. Phone sign-in listens only on your local network, for
5 minutes, for one sign-in protected by a one-time code. The sign-in token crosses your network
encrypted with a one-time key that only the QR code carries.
