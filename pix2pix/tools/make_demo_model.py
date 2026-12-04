"""Builds models/demo.onnx, the untrained stand-in model.

It is hand-wired, not learned: blur the ink, then map blurred darkness to a colour.
It exists so the page, the runtime and the drawing loop can be tested without weights.
Same I/O contract as a real model: input [1,4,H,W], output [1,3,H,W], both in [-1,1].

    pip install onnx numpy
    python3 pix2pix/tools/make_demo_model.py
"""
import os
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

x = helper.make_tensor_value_info("input", TensorProto.FLOAT, [1, 4, "h", "w"])
y = helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, 3, "h", "w"])

# blur: a 15x15 box filter, so ink spreads into a soft density map
pool = helper.make_node("AveragePool", ["input"], ["blur"], kernel_shape=[15, 15], pads=[7, 7, 7, 7], count_include_pad=0)

# colour map: ink (-1) -> warm orange, paper (+1) -> pale blue; the noise channel tints it a little
wgt = np.zeros((3, 4, 1, 1), dtype=np.float32)
wgt[0, 0, 0, 0] = -0.7   # R rises with ink
wgt[1, 0, 0, 0] = -0.2
wgt[2, 0, 0, 0] = 0.6    # B falls with ink
wgt[:, 3, 0, 0] = [0.15, -0.10, 0.12]
bias = np.array([0.3, 0.5, 0.3], dtype=np.float32)
conv = helper.make_node("Conv", ["blur", "W", "B"], ["mix"], kernel_shape=[1, 1])
tanh = helper.make_node("Tanh", ["mix"], ["output"])

graph = helper.make_graph(
    [pool, conv, tanh], "demo_standin", [x], [y],
    initializer=[numpy_helper.from_array(wgt, "W"), numpy_helper.from_array(bias, "B")],
)
model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
model.ir_version = 8
onnx.checker.check_model(model)
out = os.path.join(os.path.dirname(__file__), "..", "models", "demo.onnx")
onnx.save(model, out)
print("wrote", os.path.normpath(out), os.path.getsize(out), "bytes")
