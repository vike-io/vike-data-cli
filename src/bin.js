#!/usr/bin/env node
// The installed command. Old syntax and no static import, so a Node too old for the rest gets as far as this message.
const have = process.versions.node;
const [major, minor] = have.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(`vike-data needs Node.js 22.12 or newer, this is ${have}. Update it from https://nodejs.org`);
  process.exit(1);
}
import('./index.js');
