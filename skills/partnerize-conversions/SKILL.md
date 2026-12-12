---
name: partnerize-conversions
description: Use when reconciling Partnerize conversions or screening for disputes by currency.
---

# Review a Partnerize reporting window

Confirm site, publisher, dates, timezone, reporting axis and currency. Use `pz --describe` for CLI discovery. Get totals with `pz_query_analytics_v3` using a bounded interval and few dimensions to limit query cost. For clicks or impressions use `date_time`. Compare like windows only.

Use `pz_get_conversions_and_clicks` or `pz conversions --site demo --start 2026-10-01 --end 2026-10-07 --currency EUR` for detail. Preserve filters across cursors. Stop on a repeated cursor or cap and mark partial coverage. Keep `batchSumByCurrency` separate per currency and distinct batch. Split approved, pending and rejected amounts. Verify billed amounts through `pz_get_financials_and_selfbills` before reporting payment.

For disputed commissions, compare `pz tq:scan` candidates with `pz tq:list` and current terms. Redact customer data. Report evidence, unresolved differences and the next verification for each candidate. Never submit a claim, accept terms or change a site during this review. A separately requested mutation needs a dry run, exact approval and readback.
