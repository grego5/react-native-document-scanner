# Shared engine

## Boundary and coordinates

- `cpp/include/document_scanner/` defines portable C++20 interfaces. Platform adapters own camera and sensor state, decoding, codecs, inference runtime, file publication and scheduling. OpenCV types stay in the implementation.
- An immutable `PixelLease` pins storage and any platform lock. Calls borrow it synchronously. Pixel views and callback storage cannot escape. A caller allocator can supply writable output for one call. Thread-affine leases release on their owning worker.
- Public corners are normalized to the full upright image in TL/TR/BR/BL order. Geometry distinguishes image edges from pixel centers. Encoded crop, EXIF orientation and sampled decode regions are mapped explicitly before preprocessing or warping. A preview viewport is a separate transform.

## Processing and capture

- An imported original is downscaled to the smallest upright size that still covers the export paper at its dpi, in the image's own orientation. Without a paper size, the cap is the 4096 px render limit. It is never enlarged. A page that fills only part of the image renders below the target dpi. Transparency becomes white paper. Android keeps a fitting JPEG's bytes and EXIF, and re-encodes other images upright. iOS always re-encodes upright through ImageIO.
- Shared geometry and filters render from original pixels. Warp precedes shadow removal and the selected filter. The shared PDF writer owns placement and eligible compressed payload reuse. Platform adapters own fallback encoding and file publication.
- Keep `format: auto` as page policy through filter edits. It resolves to four-bit gray PNG for black-and-white and JPEG otherwise. Explicit PNG requires a grayscale or black-and-white filter.

## Filters and shadow removal

- Shadow removal only lifts uneven light. It estimates the paper's illumination from pixels near the paper's colour, which is the most common bright colour, so printed blocks, photos and highlights keep their tone. A smooth fit grown outward from the brightest paper, so it follows gradual fall-off but not a step down to a panel, plus a coarse-to-fine fill carries that estimate under content. The gain is one factor per pixel for all channels, between 1 and 2, eased toward 1 where little paper was seen. It stops where the brightest channel reaches white, so colours keep their ratios.
- A soft boundary toward lit paper indicates a shadow. Crisp boundaries favor printed content even where the crop cuts through a panel. Hard-edged shadows may therefore stay partly dark.
- An uncropped page can show background that looks like shaded paper. Crisp edges separate dark areas. One counts as shaded paper when it fades softly into lit paper, or when its brightness continues a nearby accepted shadow, as beyond a thick printed rule. The sheet's own shadow is lifted, and background close to its shaded part can brighten with it.
- Enhance shares the same paper estimate. It divides by one paper level per pixel and clips each pixel whole, keeping channel ratios. Contrast, ink deepening and sharpening act on luminance, and colour follows that change only partly, so pastels and colour fills are kept. Neutral pixels stay neutral, so edges get no colour fringes.
- Enhance white balance needs paper whose colour agrees across the page. Warm casts look like cream paper, so only mild ones are removed. The correction range increases gradually as blue rises above both red and green, protecting green and magenta paper.
- Grayscale and Black & White keep their own lighting estimate and tone curves. With shadow removal on, the combined call gives the same pixels as shadow removal followed by the filter.

## Corner model

- Native validation requires one float32 RGB input `[1, H, W, 3]` and one float32 output `[1, 9]`. Preprocessing applies crop and orientation before resizing to the model's dimensions. RGB normalization uses ImageNet mean `(0.485, 0.456, 0.406)` and deviation `(0.229, 0.224, 0.225)`.
- The output contains TL/TR/BR/BL corners normalized to the model input, followed by a score. Geometry must be a clockwise convex quad inside the unit rectangle. Score acceptance is a separate threshold check. Platform model owners serialize inference. See [Host integration](integration.md#corner-detection-model) for model sources and load failures.

## Live guidance and capture

- Shared flow measures regional motion. Missing evidence stays unknown. Platform adapters correlate clocks before combining sensor and camera evidence.
- Shared guide acceptance and platform pacing have separate owners. Reliable flow carries a confirmed outline and can pause inference. Lost tracking, regional loss or scene change requests model revalidation. Clean flow alone cannot clear a pending regional revalidation.
- Live acceptance rejects clearly broken quads, measured in upright pixels: an interior angle outside 40–140° or a mean-side aspect outside 1:4–4:1 is `notRectangle`, and an opposite-side ratio over 2 is `tooTilted`. Flow-carried outlines meet the same bounds. Photo and import analysis keep every convex in-frame prediction.
- On a still scene, a candidate that moves exactly one corner far from the accepted quad, and is not at least 5° more rectangular, is held back for one inference frame as `challenging` with `held` status. That frame keeps the accepted outline, does not extend its deadline, confirm the outline or steer focus to the candidate, and asks the next frame for inference. Unknown or measurable motion, a more rectangular candidate and a repeated jump are accepted at once.
- Adaptive pacing permits early attempts on steady or low-blur evidence and guarantees a retry opportunity after a second of waiting. A held outline also gets a retry opportunity before expiry. A miss on that early retry can preserve the visible outline to its original deadline while clearing capture eligibility.
- Capture gates consume camera evidence and return wait, scan, shoot or reject. Required focus and page evidence precede light and steadiness. Fresh inference can bypass pacing after a capture focus scan. Reacquiring focus restarts the steady window. Motion can delay or reject capture. Focus and document failures use their respective timeout codes.
- Standard still-size ranking, adaptive pacing, torch and capture decisions have [shared parity vectors](development.md#parity-fixtures). Final stream negotiation and readiness evidence are platform-owned.
