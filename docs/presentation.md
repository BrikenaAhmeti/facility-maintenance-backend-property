# Property

Property owns layout nodes, catalog types, assets, coverage and scoped QR reads.
MongoDB keeps the tree and revisioned copies of work-order protection state.

---

# A change to the tree

A client administrator creates an area under a paid location and renames it. A duplicate
name in the same parent returns 409. Archiving records a timestamp.

---

# Repairs protect their places

Maintenance publishes a revisioned protection flag. The Property consumer ignores older
revisions. The integrated smoke checked that an active repair blocks archive and confirmed
work releases protection. See the [demo](demo.md) and [API contract](openapi.json).

Commit `84f8831` by `BrikenaAhmeti` records Property access and audit verification.
