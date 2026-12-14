# BrewTrack v13–v14 — Panelist suggestions applied

Recording: panel consultation (Dec 2, 2026). Each suggestion below says what changed in the app and where to find it.

| # | Panelist suggestion | What changed in v13 | Where |
|---|---|---|---|
| 1 | Low-stock alert should not be a flat 20 for every item ("if stock is 100, warn at 50?") | Every item has its **own** alert: an amount, a **% of full stock**, or **N cups left**. The forced minimum of 20 is gone (20 is only the default). | Inventory → Edit → Low-stock alert |
| 2 | Count stock the way it is bought (tea by the bag, powder by the kg, gulaman by the piece) | New **Bought as** field: "1 bag = 1000 ml", "1 sleeve = 50 pcs". Inventory shows "≈ 4.2 bags" next to the amount. Recipes still use ml/scoops. | Inventory → Edit → Bought as |
| 3 | ml amounts are not really accurate ("how did 1,200 ml become 1,100 ml?") | Stock is labelled as an **estimate** from recipes, and Manual adjustment has an **Actual count** box: type what is really on the shelf and the app fills Add/Remove to match. | Inventory note; Restock → Manual adjustment |
| 4 | Track by cups ("ilang baso pa") | **Can still make** column: ≈ M · L · 1L cups left per ingredient. POS product cards show **Only N left** when 10 or fewer can still be made. Alert can be set as "N cups left". | Inventory; POS |
| 5 | Cups/packaging run out too ("wala na pong small") | **Cup (Medium), Cup (Large), Cup (1 Liter), Straw** are inventory items. Each M/L/1L drink uses 1 cup of that size + 1 straw. When Medium cups run out, Medium is blocked but Large can still be sold. | Inventory; size picker |
| 6 | Deliveries counted by the box | Restock has **Count in**: type "2" bags/boxes/sleeves and it saves 2 × the pack size. | Restock → Count in |
| 7 | Return only ONE item, not the whole order | **Waste/Return** page in the POS (v14): type the receipt TIN, the order appears, pick only the product(s) being returned. | POS → Waste/Return |
| 8 | A made product the customer returns is waste → remake it or refund it | Cashier chooses **Remake** (made again for free; ingredients + cup deducted again) or **Refund** (money back, taken off the sale; ingredients were already used). Recorded with reason, time and cashier in the Waste/Return history, kept **separate from spoiled stock** (Restock → Waste). Stock History has its own Waste/Return filter. **Void** is only for a whole order that was not made. | POS → Waste/Return; Stock History filter |
| 9 | Waste should show in the ending inventory | Dashboard **Waste & returns** card (remakes, refunds and reasons; spoiled stock listed separately) and **Inventory movement & ending stock** table: Delivered, Used by sales, Remakes, Spoiled, Adjusted, Ending stock. | Dashboard (Daily/Weekly/Monthly/Yearly) |
| 10 | "Sales by hours" from the client's current POS | Daily chart already had sales by hour; new **Busiest hours** card works for every period (orders per hour, per day average, ₱). | Dashboard |
| 11 | Justify the proposal from the client's current process | See "Proposal justification" below — for Chapter 1/3 of the paper. | Paper |
| 12 | Fix the system flow to match the shop's real flow | See "System flow (v13)" below — use it to update the flowchart/DFD. | Paper |

Not done: one part of the recording (about 24:40) seemed to mention "IP/API" and security, but the audio was too unclear to act on.

## Proposal justification (draft for the paper)

Current process at Anne Tea: orders are taken on a basic counter POS that only records sales (with a sales-by-hour report). Ingredients and supplies are counted by hand or in Excel, separately from sales. Because the two are not connected, the owner only learns that tea, powder or cups ran out when a staff member notices, returned or spilled drinks are not recorded anywhere, and there is no ending inventory that explains where stock went.

What BrewTrack adds:
1. Every sale deducts its recipe and packaging automatically, so stock is always up to date and an order is blocked before an item that cannot be made is sold.
2. Each item warns at its own level (amount, % of full stock, or cups left), counted in the units the shop buys in (bags, boxes, sleeves).
3. Returns, refunds and waste are recorded with who did it and why, and appear in the ending-inventory report.
4. The owner sees sales, busiest hours, waste and stock movement for any day, week, month or year from any device.

## System flow (v13)

```
Customer orders
  → Cashier picks product, size, sugar  ──(size blocked if a recipe ingredient or its cup is out)
  → Payment: Cash (change computed) or GCash (reference + proof photo)
  → Sale saved → recipe + cup + straw deducted from stock → receipts (customer + kitchen)
  → Low-stock / out-of-stock / expiring alerts update

Customer returns a product that was already made
  → Cashier: POS → Waste/Return → type the TIN on the receipt → order appears → pick the item(s)
      → Remake: made again for free, ingredients + cup deducted again
      → Refund: money back, taken off the sale (ingredients were already used)
  → saved with reason, time and cashier in the Waste/Return history
  (Whole order punched by mistake and not made → Void, Owner only)

Supplier delivery
  → Restock → Delivery → count in bags/boxes → expiration date + proof photo → stock added

Physical count
  → Restock → Manual adjustment → Actual count → system corrected (photo + expiry)

Spoilage
  → Restock → Waste → remove quantity (no expiry needed)

Owner reports
  → Dashboard: sales, best sellers, busiest hours, waste & returns, inventory movement & ending stock
```

```mermaid
flowchart LR
  A[Order at POS] --> B{Can every size be made?}
  B -- no --> B1[Size blocked: shows missing item]
  B -- yes --> C[Payment: Cash / GCash]
  C --> D[Sale saved]
  D --> E[Deduct recipe + cup + straw]
  E --> F[Alerts: low / out / expiring]
  D --> R{Customer returns a made product? TIN lookup}
  R -- remake --> W[Make again: deduct ingredients + cup]
  R -- refund --> S[Money back: taken off the sale]
  G[Delivery in bags/boxes] --> E2[Stock added]
  H[Actual count] --> E3[Stock corrected]
  W --> REP[Dashboard: waste/returns, movement, ending stock]
  S --> REP
  D --> REP
  E2 --> REP
```
