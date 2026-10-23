# Candidate 10 — DocLayout-YOLO

**Source:** https://github.com/opendatalab/DocLayout-YOLO  
**Pinned main commit:** `32a8ec276b3d79bf40561c4bc4b8e21ef32ac6fd` (2025-04-14). GitHub repository metadata shows later pushes, but **do not interpret this as proof the inspected `main` commit changed in 2026**.  
**License:** AGPL-3.0 for repository/package, verified [LICENSE](https://github.com/opendatalab/DocLayout-YOLO/blob/32a8ec276b3d79bf40561c4bc4b8e21ef32ac6fd/LICENSE), [pyproject](https://github.com/opendatalab/DocLayout-YOLO/blob/32a8ec276b3d79bf40561c4bc4b8e21ef32ac6fd/pyproject.toml); pretrained model weights need their own permission check.  
**Decision:** **RESEARCH/OPTIONAL OFFLINE BENCHMARK ONLY UNTIL LICENSING AND ACTUAL MAGAZINE ACCURACY ARE PROVEN.**

## What it offers

YOLO-based segmentation of titles, text, images, tables and other document layout regions. Repository contains model code and a Mesh-candidate BestFit document-layout synthesis research component; the latter can inspire a geometric packing benchmark, **not** native InDesign content fitting.

## FolioWeave applicability

- Cross-check source PDF regions when no IDML or IDML object parsing is incomplete.
- Visual descriptors for approved template retrieval: image occupancy, text blocks, title position, whitespace.
- Weak candidate for a fully local inference worker if licensing and model weights allow.
- Secondary data source for 50-issue visual clustering with human-labeled verification set.

## Why not adopt immediately

- AGPL-3.0: copying/embedding this software into an otherwise closed, network-delivered tool may impose obligations. Even personal use does not grant exemption from other rights restrictions; counsel should assess relevant deployment.
- Torch/GPU footprint and training/inference setup exceed needs of Phase A.6 geometry work.
- Accuracy claims are based on general document-layout data, not our 50 magazine issues.
- Extracts geometric regions, not Adobe style definitions, parent Story links, character/run formatting or editable INDD files.
- Running HURIDOCS and DocLayout-YOLO simultaneously adds redundant visual ML pipeline complexity.

## Benchmark criteria

Same labeled 12–20 representative page images as the HURIDOCS test; compare recall for text/image/heading on artistic spreads, overlapping/z-order, caption pairing, cross-page objects, throughput, RAM/VRAM, privacy and licenses. Only select if HURIDOCS/simpler PDF tools fail in meaningful ways.

**Take:** ideas about document-region detection and bin-packing research; optional benchmark.  
**Not take:** direct AGPL code without clear compliance; model weights assumed redistributable; claims of native typography fidelity.  
**Status:** **LOW PRIORITY / LICENSE GATED**.
