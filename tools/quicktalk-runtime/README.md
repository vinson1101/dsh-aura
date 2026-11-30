# QuickTalk CPU template cache — deployed 2026-11-30

This is the exact patch deployed with Cue 768×976, not a model or quality change. Large frame ROI and hard/soft mask tensors live on CPU. Only the active frame moves to the model device. Original interpolation, dtype, mask arithmetic and model resolution remain unchanged. This avoids caching the whole clip on a nearly full 5090.

## Reproduce the isolated runtime

Use the existing licensed/installed QuickTalk runtime and dependencies; do not download another model. Original runtime.py SHA256: `c9f7281b6e10e941638f77248d0deca22a086bf96083b484bb06811afd7f492b`; runtime_v2.py: `9cc654272c91d453a836c12cbb251f68bf935b1187ddd7cc399f9d5b19596dae`.

1. Create an isolated release directory containing `runtime/__init__.py`, copies of those two source files under `runtime/`, and the repository's `tools/quicktalk-server.py` as `quicktalk-server.py`. Preserve an untouched original runtime package for the equivalence test.
2. From the isolated release directory apply `patch -p1 < cpu-cache.patch`, then `patch -p1 < isolated-import.patch` (use actual paths to these two patches).
3. Verify file hashes against `deployed-artifact-sha256.json`; the deployed server differs only in its runtime import. The manifest also lists historical test/README files: only runtime and server hashes identify runtime code.
4. Run `test_restore_cache.py ORIGINAL_PACKAGE/runtime.py --device cuda` with the isolated release on PYTHONPATH and the existing environment. The same test supports `cpu` and `mps`.
5. Follow the deployment gate and project runbook. Restart only the owned QuickTalk process, load the approved Cue source, verify health source/engine digests, render short/long audio and cancel/retry before changing Aura's client approval. Never stop vLLM or lower resolution to hide memory failure.

The test covers 28 pixel-identical restore cases per device, alternate base frames, mask weights and multi-face weights. It does not prove identical whole-video model inference across different hardware. Initialization still needs one frame of GPU scratch space. The service still depends on the 5090 and SSH tunnel; this patch does not add process supervision.

See `docs/deployments/20261130-quicktalk-cue-cpu-cache.json` for exact artifacts, configuration, evidence and rollback. New silent Cue source: `assets/runtime/short-hair/speaking-cue-quiet-768x976.mp4`. The old Wan asset remains available.
