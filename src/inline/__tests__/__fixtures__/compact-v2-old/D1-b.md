### Review findings

*Reply here and @mention this bot to ask about a finding or to skip it, e.g. "F1 is intended because …". To undo, say "F1 still applies". Without a mention the bot does not answer or change anything.*

#### F1 · HIGH – SQL injection via string concatenation in loadOrder
`src/demo/orders.ts:17` · found in review 1 · 612482d

  loadOrder builds its SQL by concatenating id into the query string instead of binding it as a parameter. Although the TypeScript type is number, any value reaching this function at runtime that is not a plain number, or any caller that passes unvalidated input through, can alter the statement and read or modify the orders table.

#### F3 · HIGH – Null dereference when order has no coupon
`src/demo/orders.ts:32` · found in review 1 · 612482d

  applyCoupon reads order.coupon.percent without checking whether coupon exists, but the Order interface declares coupon as optional. For any order without a coupon, this throws a TypeError, which makes checkout() fail for ordinary uncouponed purchases.

#### F4 · MEDIUM – Unawaited audit query swallows errors
`src/demo/orders.ts:37` · found in review 1 · 612482d

  saveAudit calls pool.query without await or return, so the insert runs detached. Checkout returns before the audit row is written, and any insert failure becomes an unhandled promise rejection that is never surfaced to the caller, so audit records can be silently lost.

#### F5 · MEDIUM – Unbounded cache with no invalidation and missing-row caching
`src/demo/orders.ts:11-19` · found in review 1 · 612482d

  loadOrder stores res.rows[0] in the cache even when the query returns no row, caching undefined for that id. The cache object has no size limit or eviction other than the manual clearCache, so it grows without bound over the process lifetime. Both issues affect long-running services that load many distinct order ids.

**Fixed**

- F2 · HIGH – Off-by-one loop reads past end of items array · `src/demo/orders.ts:25-26` · found in review 1 · fixed in review 2: `for (let i = 0; i < order.items.length; i++) {`

*AI-generated findings; a human reviewer makes the final call.*

<details><summary>Review details</summary>

- Review 1 · 79a82a8 · 5 new · 5 open
- Review 2 · 612482d · no new findings · 1 fixed · 4 open

**Original text of fixed, ignored and parked findings**

- F2: orderTotal loops with i <= order.items.length, so on the final iteration it reads order.items[order.items.length], which is undefined. Accessing .qty on it throws a TypeError, so orderTotal fails for every order that has at least one item and checkout() fails with it.

</details>

[//]: # (inline-state v2 n=2 c=79a82a856874,612482d54fc1 i=5 chk=2c9b47edb76666ef)