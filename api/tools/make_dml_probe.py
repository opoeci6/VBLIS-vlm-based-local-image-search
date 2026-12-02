"""Regenerates the embedded self-test graph of api/dml_probe.py (PROBE_MODEL_B64).

Needs the `onnx` package, so run it with the export environment:
    .cache/export-venv/Scripts/python.exe api/tools/make_dml_probe.py          # prints the base64 block
    .cache/export-venv/Scripts/python.exe api/tools/make_dml_probe.py --write  # and writes it into dml_probe.py
"""
import base64
import re
import sys
import textwrap
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

API = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(API))
import dml_probe  # noqa: E402


def build_model() -> onnx.ModelProto:
    kernel = np.zeros((1, 1, 3, 3), dtype=np.float32)
    kernel[0, 0, 1, 1] = 1.0  # identity: the Conv only has to run, the answer stays checkable by hand
    nodes = [
        helper.make_node("Conv", ["x", "conv_w"], ["c"], kernel_shape=[3, 3], pads=[1, 1, 1, 1]),
        helper.make_node("Relu", ["c"], ["r"]),
        helper.make_node("Flatten", ["r"], ["f"], axis=1),
        helper.make_node("Gemm", ["f", "gemm_w", "gemm_b"], ["y"]),
    ]
    graph = helper.make_graph(
        nodes, "dml_probe",
        [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, 1, 4, 4])],
        [helper.make_tensor_value_info("y", TensorProto.FLOAT, [1, 4])],
        initializer=[numpy_helper.from_array(kernel, "conv_w"),
                     numpy_helper.from_array(dml_probe.GEMM_WEIGHT, "gemm_w"),
                     numpy_helper.from_array(dml_probe.GEMM_BIAS, "gemm_b")])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], ir_version=8)
    onnx.checker.check_model(model)
    return model


def main():
    data = build_model().SerializeToString()
    encoded = base64.b64encode(data).decode("ascii")
    lines = textwrap.wrap(encoded, 76)
    block = "PROBE_MODEL_B64 = (\n" + "\n".join(f'    "{line}"' for line in lines) + "\n)"
    print(f"{len(data)} bytes, {len(encoded)} base64 characters")
    if "--write" not in sys.argv:
        print(block)
        return
    target = API / "dml_probe.py"
    raw = target.read_bytes()
    newline = b"\r\n" if b"\r\n" in raw else b"\n"
    text = raw.decode("utf-8").replace("\r\n", "\n")
    text, count = re.subn(r"(# BEGIN PROBE_MODEL\n).*?(\n# END PROBE_MODEL)",
                          lambda m: m.group(1) + block + m.group(2), text, flags=re.S)
    if count != 1:
        raise SystemExit("markers not found in dml_probe.py")
    target.write_bytes(text.replace("\n", newline.decode()).encode("utf-8"))
    print(f"wrote {target}")


if __name__ == "__main__":
    main()
