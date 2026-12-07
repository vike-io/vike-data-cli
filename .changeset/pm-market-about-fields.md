---
"@vike-io/cli": patch
---

Polymarket: `pm markets --view market --condition-id <id>` now shows what the market is (`question`, `description` with Polymarket's resolution rules, `outcomes`, `category`, `tags` and the parent event `event_id`, `event_slug`, `event_title`), and `pm market <condition_id>` adds `tags` and the parent event, its `category` now Polymarket's own instead of an empty string. The fields come from the server (GET `/v1/polymarket/markets/{condition_id}`, MCP `polymarket_markets` view `market` and `polymarket_market_detail`); the help text and the `vike-polymarket-market-detail` and `vike-polymarket-find-market` skills name them.
