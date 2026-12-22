import sys

if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    # The settings commands run before the backend is imported (which opens the index), so they
    # also work while a server is running
    import cli
    _args = cli.parse(sys.argv[1:])
    if _args.light:
        sys.exit(cli.run_light(_args))
    # The index commands open the index themselves, so they too run before the backend is imported
    if _args.index:
        sys.exit(cli.run_index_command(_args))

from contextlib import asynccontextmanager

from fastapi import FastAPI

# Importing app_state runs bootstrap (env, HF_HOME, data migration) before anything loads transformers
import app_state
import messages
import paths
import replica
import security
import win_asyncio
from bootstrap import API_TOKEN
from network_listener import NetworkListener
from routers import app_updates, characters, export, indexing, media, models, people, queue, search, settings, sharing

# Windows: a browser resetting a connection (a video player does, while it buffers or seeks) no longer
# prints a traceback and leaves the socket open
win_asyncio.install()

# Shares the library on the network next to the desktop app, when the settings say so. The desktop app is
# the owner itself, so viewer accounts alone are enough to share from here.
network_listener = NetworkListener(app_state.server_config, web_dir=paths.WEB_DIR, require_owner=False)
app_state.network_listener = network_listener


@asynccontextmanager
async def desktop_lifespan(app):
    async with app_state.lifespan(app):
        # Sharing is optional: nothing about it may stop the desktop app from starting
        try:
            if app_state.server_config.current().enabled:
                for _code, message in await network_listener.start():
                    print(f"[Network] Not sharing on the network: {message}")
        except Exception as e:  # noqa: BLE001
            print(f"[Network] Not sharing on the network: {e!r}")
        try:
            yield
        finally:
            await network_listener.stop()


app = FastAPI(title="Local Image Search API", lifespan=desktop_lifespan)

# Only clients holding the token (the Electron app passes it via env) may call the API
security.install(app, API_TOKEN)
security.install_validation_errors(app)
messages.install(app)
# A read-only copy of another machine's index answers writes to it with 409
replica.install(app)

for _module in (settings, search, indexing, queue, models, media, sharing, export, characters, people, app_updates):
    app.include_router(_module.router)

if __name__ == "__main__":
    sys.exit(cli.run_backend(_args, app))
