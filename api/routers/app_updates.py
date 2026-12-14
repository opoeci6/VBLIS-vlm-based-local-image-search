"""GET /app/updates: is there a newer VBLIS release? For servers: the web interface can't ask GitHub itself, so the
owner's browser asks here. Without check=1 it answers the last result and touches no network; with check=1 it asks
GitHub (app_updates.py). Owner-only on the network (network_app.ROUTE_TABLE).

A plain `def` route: the blocking request runs in the thread pool."""
from fastapi import APIRouter

import app_updates

router = APIRouter()


@router.get("/app/updates")
def app_updates_status(check: bool = False):
    return app_updates.check() if check else app_updates.state()
