# bootstrap first: it fixes up stdio, loads .env and sets HF_HOME, all before the engine imports transformers
import bootstrap
import os
import threading
import paths
import replica
import security
from contextlib import asynccontextmanager
from fastapi import FastAPI
from engine import create_model_manager
from indexer import Indexer
from task_queue import TaskQueueManager
from warmup import CacheWarmer
from server_config import ServerConfigStore

# The network listener's settings; read lazily, so a desktop-only start never opens the file
server_config = ServerConfigStore()
# The desktop app's network listener (network_listener.NetworkListener); main.py sets it
network_listener = None
model_manager = create_model_manager()
indexer = Indexer(model_manager)
indexer.warmer = CacheWarmer(indexer)
task_queue = TaskQueueManager(indexer, persistence_path=str(paths.DATA_DIR / "task_queue.json"))

def queue_character_tagging_soon():
    """Queues the searches for anime characters and for faces when pictures need them, without making the caller
    wait."""
    threading.Thread(target=_queue_background_tasks, name="characters-start", daemon=True).start()


def _queue_background_tasks():
    task_queue.queue_character_tagging()  # first: it goes first when both have work
    task_queue.queue_face_finding()


@asynccontextmanager
async def lifespan(app: FastAPI):
    # uvicorn has configured logging by now; keep ?token= out of its access log
    security.install_access_log_redaction()
    # Initialize indexer and models gracefully
    print("Starting API backend...")
    copy = replica.summary()
    if copy is not None:
        print(f"[Replica] Read-only copy of the index exported by {copy['source_host'] or 'another computer'} "
              f"on {copy['exported_at'] or 'an unknown date'}: indexing happens there.")
    active_model = os.getenv("ACTIVE_MODEL", "google/siglip2-base-patch16-224")
    try:
        print(f"Loading last active model: {active_model}")
        model_manager.load_model(active_model, local_files_only=True)
        indexer.switch_collection(model_manager.get_collection_name())
    except Exception as e:
        print(f"[Notice] Active model '{active_model}' not loaded: {e}. Ready for manual download.")
    task_queue.load_from_disk(current_active_model=model_manager.active_model)
    task_queue.start()
    # Load the library caches in the background so the first library view and Filters panel don't wait
    indexer.request_warmup()
    # Pictures that have no anime-character description yet or were not looked through for faces (indexed before the
    # feature was on, or while the app was closed) get a task. In the background: counting them reads the index, and the
    # start never waits
    queue_character_tagging_soon()
    yield
    print("Shutting down API backend...")
    task_queue.stop()
    indexer.warmer.stop()
    indexer.media_registry.close()
    indexer.people.close()
    indexer.characters.close()
