---
"@vike-io/data-cli": patch
---

`vike-data login` signs in with the browser again. Since 2026-12-07 it ended in HTTP 403 "this server makes no new connections": vike.io's sign-in moved to another server and the CLI still had the old address in its code. It now asks `data.vike.io` which server signs users in. A sign-in saved before the move keeps working until it expires; then run `vike-data login` again.
