"""A tiny ONNX graph to check that DirectML really works, before any model is loaded.

The ONNX engine runs it once on a DirectML session: a graph that loads and answers correctly means the adapter,
the driver and this ONNX Runtime build work together. (A DirectML session that fails to start can fall back to
the CPU silently, and a broken driver may only fail when the first real model runs.)

The graph (opset 13): x (1,1,4,4) -> Conv (3x3, identity kernel, pad 1) -> Relu -> Flatten -> Gemm (16 -> 4) -> y.
It is stored as base64 so no .onnx file has to be packaged. api/tools/make_dml_probe.py regenerates it
(needs the `onnx` package, which the export environment has) and writes it between the markers below.
"""
import base64

import numpy as np

INPUT_NAME = "x"
OUTPUT_NAME = "y"

# The Gemm weights of the graph (api/tools/make_dml_probe.py builds the graph from these)
GEMM_WEIGHT = (np.arange(64, dtype=np.float32).reshape(16, 4) / 64.0 - 0.5).astype(np.float32)
GEMM_BIAS = np.array([0.1, -0.2, 0.3, -0.4], dtype=np.float32)

# BEGIN PROBE_MODEL
PROBE_MODEL_B64 = (
    "CAg6tQQKPgoBeAoGY29udl93EgFjIgRDb252KhUKDGtlcm5lbF9zaGFwZUADQAOgAQcqEQoEcGFk"
    "c0ABQAFAAUABoAEHCgwKAWMSAXIiBFJlbHUKHAoBchIBZiIHRmxhdHRlbioLCgRheGlzGAGgAQIK"
    "HAoBZgoGZ2VtbV93CgZnZW1tX2ISAXkiBEdlbW0SCWRtbF9wcm9iZSo4CAEIAQgDCAMQAUIGY29u"
    "dl93SiQAAAAAAAAAAAAAAAAAAAAAAACAPwAAAAAAAAAAAAAAAAAAAAAqkQIIEAgEEAFCBmdlbW1f"
    "d0qAAgAAAL8AAPi+AADwvgAA6L4AAOC+AADYvgAA0L4AAMi+AADAvgAAuL4AALC+AACovgAAoL4A"
    "AJi+AACQvgAAiL4AAIC+AABwvgAAYL4AAFC+AABAvgAAML4AACC+AAAQvgAAAL4AAOC9AADAvQAA"
    "oL0AAIC9AABAvQAAAL0AAIC8AAAAAAAAgDwAAAA9AABAPQAAgD0AAKA9AADAPQAA4D0AAAA+AAAQ"
    "PgAAID4AADA+AABAPgAAUD4AAGA+AABwPgAAgD4AAIg+AACQPgAAmD4AAKA+AACoPgAAsD4AALg+"
    "AADAPgAAyD4AANA+AADYPgAA4D4AAOg+AADwPgAA+D4qHggEEAFCBmdlbW1fYkoQzczMPc3MTL6a"
    "mZk+zczMvlobCgF4EhYKFAgBEhAKAggBCgIIAQoCCAQKAggEYhMKAXkSDgoMCAESCAoCCAEKAggE"
    "QgQKABAN"
)
# END PROBE_MODEL

TOLERANCE = 1e-3


def model_bytes() -> bytes:
    return base64.b64decode(PROBE_MODEL_B64)


def probe_input() -> np.ndarray:
    return np.linspace(-1.0, 1.0, 16, dtype=np.float32).reshape(1, 1, 4, 4)


def expected_output() -> np.ndarray:
    return (np.maximum(probe_input(), 0.0).reshape(1, 16) @ GEMM_WEIGHT + GEMM_BIAS).astype(np.float32)


def check_session(session) -> None:
    """Run the probe on an ONNX Runtime session made from model_bytes(). Raises RuntimeError when the answer
    is wrong (whatever the session raises while running stays as it is)."""
    outputs = session.run(None, {INPUT_NAME: probe_input()})
    answer = np.asarray(outputs[0])
    expected = expected_output()
    if answer.shape != expected.shape or not np.allclose(answer, expected, atol=TOLERANCE, rtol=TOLERANCE):
        raise RuntimeError(f"the DirectML self-test graph returned {answer.reshape(-1).tolist()}, "
                           f"expected {expected.reshape(-1).tolist()}")
