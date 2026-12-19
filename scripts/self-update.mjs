#!/usr/bin/env node
// Background update check for a git checkout of BlockHand; the launcher starts it detached.
// Run by hand with --now to check immediately (it prints the result). Details:
// scripts/lib/self-update.mjs. Set BLOCKHAND_AUTO_UPDATE=0 to turn it off.

import { fileURLToPath } from 'node:url';

import { updateInBackground } from './lib/self-update.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const force = process.argv.includes('--now');
const result = updateInBackground(root, { force });
if (force) process.stdout.write(`${JSON.stringify(result ?? { outcome: 'skipped', detail: 'turned off, or another check is running' })}\n`);
