# Property demo

Use the disposable parent stack with a seeded client admin. Under the client's paid
location, create an area, read it, rename it and archive it. Try a duplicate name under
the same parent to show `409 NODE_NAME_IN_USE`. The archived area is absent from the
active tree. Its `archivedAt` value remains in `layout_nodes`.

In the integrated smoke test, report a covered fixture and attempt to archive its node
after Maintenance publishes the protection update. Show `409 NODE_HAS_OPEN_WORK_ORDERS`.
After confirming the repair and waiting for the newer protection snapshot, archive it.
Use separate disposable fixtures for the two examples.

The [contract](openapi.json) gives the exact request fields and responses.
See the [presentation notes](presentation.md) for the data boundary.
