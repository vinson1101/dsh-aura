"""Compare two QuickTalk runtime packages without loading model assets."""

import argparse
import importlib.util
import sys
import types
from pathlib import Path

import numpy as np
import torch

from runtime import runtime as optimized


def import_original(runtime_path):
    package_name = "original_runtime"
    package = types.ModuleType(package_name)
    package.__path__ = [str(runtime_path.parent)]
    sys.modules[package_name] = package
    spec = importlib.util.spec_from_file_location(f"{package_name}.runtime", runtime_path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def exercise(original, device):
    dtype = torch.float16 if device.type == "cuda" else torch.float32
    rng = np.random.default_rng(42)
    height, width = 976, 768
    frame = rng.integers(0, 256, (height, width, 3), dtype=np.uint8)
    base = rng.integers(0, 256, frame.shape, dtype=np.uint8)
    face = frame[260:332, 350:414].copy()
    face_h, face_w = face.shape[:2]
    coords = [350, 260, 350 + face_w, 260 + face_h]
    transforms = [
        np.array([[1.0, 0.03, -357.6], [-0.02, 1.0, -252.3]], dtype=np.float32),
        np.array([[1.0, -0.025, -359.1], [0.015, 1.0, -266.8]], dtype=np.float32),
    ]
    patch = torch.from_numpy(rng.random((3, face_h, face_w), dtype=np.float32)).to(device, dtype)
    restorer = types.SimpleNamespace(
        dtype=dtype,
        upscale_factor=1,
        mask=torch.ones((1, 1, face_h, face_w), device=device, dtype=dtype),
        fill_value=torch.full((3,), 127, device=device, dtype=dtype),
    )
    mask = torch.ones((1, 1, face_h, face_w))
    pixels = torch.zeros((1, 3, face_h, face_w))
    image_processor = types.SimpleNamespace(
        restorer=restorer,
        prepare_masks_and_masked_images=lambda *_args, **_kwargs: (pixels, pixels, mask),
    )

    def worker(runtime, neck_fade):
        result = runtime.MultiFaceRealtimeV3Worker.__new__(runtime.MultiFaceRealtimeV3Worker)
        result.v2 = types.SimpleNamespace(image_processor=image_processor, device=device, dtype=dtype, scale_h=1.0, scale_w=1.0)
        result.neck_fade_start, result.neck_fade_end = neck_fade
        result.paste_strength = 0.83
        result.tail_fade_region = "mouth"
        return result

    def assert_same(actual, expected):
        np.testing.assert_array_equal(actual, expected)
        assert actual.shape == (976, 768, 3) and actual.dtype == np.uint8

    checked_cases = 0
    bulky_cache_bytes = 0
    for neck_fade in ((None, None), (0.65, 0.92)):
        old_worker, new_worker = worker(original, neck_fade), worker(optimized, neck_fade)
        old_composited, new_composited = base.copy(), base.copy()
        for transform in transforms:
            old = old_worker._build_fast_restore_context(frame, face, coords, transform)
            new = new_worker._build_fast_restore_context(frame, face, coords, transform)
            assert old.roi == new.roi
            torch.testing.assert_close(old.inv_affine_roi, new.inv_affine_roi, rtol=0, atol=0)
            np.testing.assert_array_equal(old.face_input, new.face_input)
            for field in ("frame_roi_t", "hard_mask_roi_3d", "soft_mask_roi_3d"):
                prior, cached = getattr(old, field), getattr(new, field)
                assert prior.device.type == device.type
                assert cached.device.type == "cpu" and cached.is_contiguous()
                torch.testing.assert_close(cached, prior.cpu(), rtol=0, atol=0)
                bulky_cache_bytes += cached.untyped_storage().nbytes()
            x0, y0, x1, y1 = old.roi
            weight_2d = torch.from_numpy(rng.random((y1 - y0, x1 - x0), dtype=np.float32))
            weight_rgb = torch.stack([weight_2d, weight_2d.flip(0), weight_2d.flip(1)])
            for base_frame, weight in (
                (None, None),
                (base, None),
                (base, weight_2d),
                (base, weight_2d.unsqueeze(0)),
                (base, weight_rgb),
            ):
                before = old_worker.fast_restore_img(old, patch, base_frame, weight)
                after = new_worker.fast_restore_img(new, patch, base_frame, weight)
                assert_same(after, before)
                if weight is not None:
                    assert np.any(after[y0:y1, x0:x1] != base[y0:y1, x0:x1])
                checked_cases += 1

            for alpha in (0.43, 1.0):
                old_weight = old_worker._combined_paste_weight(old, alpha)
                new_weight = new_worker._combined_paste_weight(new, alpha)
                assert new_weight.device.type == device.type
                torch.testing.assert_close(new_weight, old_weight, rtol=0, atol=0)
                old_composited = old_worker.fast_restore_img(old, patch, old_composited, old_weight)
                new_composited = new_worker.fast_restore_img(new, patch, new_composited, new_weight)
                assert_same(new_composited, old_composited)
                checked_cases += 1
            torch.testing.assert_close(
                new_worker._mouth_hold_weight(new), old_worker._mouth_hold_weight(old), rtol=0, atol=0
            )
            np.testing.assert_array_equal(
                new_worker._idle_anchor_mask(new), old_worker._idle_anchor_mask(old)
            )
    print(f"{device} {dtype}: {checked_cases} pixel-identical 768x976 restores; {bulky_cache_bytes} bytes of ROI tensors on CPU")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("original_runtime", type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda", "mps"), default="cpu")
    args = parser.parse_args()
    torch.set_num_threads(2)
    with torch.inference_mode():
        exercise(import_original(args.original_runtime.resolve()), torch.device(args.device))
